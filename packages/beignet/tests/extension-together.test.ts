import { expect } from 'chai';
import type { AssetExtensionOffer } from '../src/extension';
import type { AssetExtensionCode } from '../src/extension-codes';
import {
	asset,
	engineFits,
	plain,
	PRIMARY,
	unnamed,
	viewOf,
	type ChannelRow
} from './extension-harness';
import {
	invoiceFor,
	openWallet,
	type Wallet
} from './extension-payments-fixture';
import {
	ASSET,
	catchLooks,
	coinOf,
	coins,
	DAY,
	MIDNIGHT,
	NOON,
	offerOf,
	primaryUp,
	put,
	RATE,
	WALLET,
	type Coin,
	type Primary
} from './extension-primary-fixture';
import { TXID } from './lightning-conversion-fixture';
import { OTHER, relayDiscovery } from './lightning-profile-fixture';

/*
 * The module of a wallet and that of its primary, each over a host and a
 * database of its own, and between them only what the two send each other.
 */

/** Their one channel: a million sats, half of them each side's. */
const CHANNEL: Partial<ChannelRow> = {
	fundingSatoshis: 1_000_000n,
	localBalanceMsat: 500_000_000n,
	remoteBalanceMsat: 500_000_000n
};
const OPENED = {
	...CHANNEL,
	isOpener: true,
	feeratePerKw: 253,
	htlcCount: 0,
	fundingTxid: TXID,
	fundingOutputIndex: 1
};

interface Pair {
	p: Primary;
	wallet: Wallet;
}
/** Each way to trade: what the channel holds, about how many units it takes, and what the app asks. */
const WAYS: [
	name: string,
	holds: 'bitcoin' | 'asset',
	units: number,
	ask: (pair: Pair) => [route: string, body: object]
][] = [
	[
		'to be paid',
		'asset',
		5_000,
		(): [string, object] => [
			'/receive/quote',
			{ assetId: ASSET, amountUnits: '5000' }
		]
	],
	[
		'to pay',
		'asset',
		5_000,
		({ p }): [string, object] => [
			'/send/quote',
			{
				request: invoiceFor({ clock: { ms: p.clock.now } }, 5_000_000n, 0x41)
					.bolt11
			}
		]
	],
	[
		'to switch to the asset',
		'bitcoin',
		1_000_000,
		(): [string, object] => ['/switch/quote', { to: ASSET }]
	],
	[
		'to switch to bitcoin',
		'asset',
		1_000_000,
		(): [string, object] => ['/switch/quote', { to: 'bitcoin' }]
	]
];

describe('a wallet and its primary, both by @doberge/beignet/extension', function () {
	this.timeout(60000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	let stock: Coin;
	before(async () => {
		stock = await coinOf(1, 9_000_000n);
	});
	let undo: () => void;
	let running: { stop(): Promise<void> }[];
	beforeEach(() => {
		undo = catchLooks();
		running = [];
	});
	afterEach(async () => {
		for (const each of running.reverse()) await each.stop();
		undo();
	});

	const pair = async (holds: 'bitcoin' | 'asset'): Promise<Pair> => {
		const p = await primaryUp();
		running.push(p);
		await put(p, stock);
		await coins(p, [9_000_000]);
		const wallet = await openWallet({
			options: { now: () => p.clock.now },
			channel:
				holds === 'asset' ? { units: [400_000n, 600_000n], row: OPENED } : null
		});
		running.push(wallet);
		const { feeEstimates } = wallet.wallet;
		wallet.wallet.feeEstimates = { ...feeEstimates, timestamp: Date.now() };
		if (holds === 'asset')
			asset(p, 2, { units: [600_000n, 400_000n], row: CHANNEL });
		else {
			plain(p, 2, { ...CHANNEL, isOpener: false });
			plain(wallet, 2, OPENED);
		}
		return { p, wallet };
	};
	/** What the two send each other goes across from here on. */
	const joined = ({ p, wallet }: Pair): void => {
		relayDiscovery(
			{ node: wallet.node, key: WALLET },
			{ node: p.node, key: PRIMARY }
		);
	};
	const limits = (
		most: number,
		daily = 10_000_000
	): Partial<AssetExtensionOffer> => ({
		maxUnitsOut: String(most),
		maxUnitsIn: String(most),
		dailyUnits: { out: String(daily), in: String(daily) }
	});

	it('trade in each way, and each side says the same of it', async () => {
		for (const [name, holds, units, ask] of WAYS) {
			const both = await pair(holds);
			const { p, wallet } = both;
			await p.offer(offerOf());
			joined(both);
			expect(await wallet.get('/assets'), name).to.deep.equal([
				{
					...unnamed(ASSET),
					bid: String(RATE),
					ask: String(RATE),
					priceAt: NOON,
					now: NOON
				}
			]);
			const quote = await wallet.post<{ quoteId: string }>(...ask(both));
			expect(quote.quoteId, name).to.match(/^[0-9a-f]{64}$/);
			const [{ quoted }] = (await p.view()).assets;
			const [held, ...none] = [quoted!.out, quoted!.in]
				.map(Number)
				.sort((a, b) => b - a);
			expect(held, name).to.be.within(units, units * 1.02);
			expect(none, name).to.deep.equal([0]);
		}
	});

	it('agree on why one of them gets no quote', async () => {
		for (const [name, holds, units, ask] of WAYS) {
			const both = await pair(holds);
			const { p, wallet } = both;
			// Of `enough`, `some` leaves less than the wallet asks for.
			const enough = units * 1.2;
			const some = units * 0.3;
			const refused = async (
				payment: AssetExtensionCode,
				conversion: AssetExtensionCode = payment,
				details?: object
			): Promise<void> => {
				joined(both);
				const { code, details: told } = await wallet.refused(...ask(both));
				expect(code, name).to.equal(units === 5_000 ? payment : conversion);
				expect(told, `${name}: ${code}`).to.deep.equal(details);
			};
			const quotes = async (): Promise<void> => {
				joined(both);
				expect(await wallet.post(...ask(both)), name).to.have.property(
					'quoteId'
				);
			};

			await p.offer(offerOf(limits(units - 1)));
			await refused('PRIMARY_LIMIT', 'PRIMARY_SHORT');
			// More than the wallet has goes before any limit of the primary's.
			if (name === 'to pay') {
				joined(both);
				const { code } = await wallet.refused('/send/quote', {
					request: invoiceFor(
						{ clock: { ms: p.clock.now } },
						500_000_000n,
						0x42
					).bolt11
				});
				expect(code).to.equal('INSUFFICIENT_OUTBOUND');
			}

			await p.offer(offerOf(limits(0)));
			await refused('PEER_GAVE_NO_PRICE');

			await p.offer(offerOf());
			await p.post('/primary/stop', {});
			await refused('PEER_GAVE_NO_PRICE');
			await p.post('/primary/resume', {});

			// Another wallet has a quote for what is left.
			await p.offer(offerOf(limits(enough)));
			const another = OTHER.toString('hex');
			asset(p, 3, {
				units: [600_000n, 400_000n],
				info: { peerPubkey: another },
				row: { ...CHANNEL, peerPubkey: another }
			});
			for (const request of [p.toBePaid(some), p.toPay(some)])
				expect(await p.ask(request, another), name).to.not.equal(undefined);
			await refused('PEER_GAVE_NO_PRICE', 'SWITCH_BUSY');

			// The day's trades leave too little of its cap.
			p.clock.now += 600_000;
			await p.price();
			const traded = { out: String(some), in: String(some) };
			viewOf(p.rows).set(
				`app/1/day/${DAY}`,
				JSON.stringify({ paid: { [ASSET]: traded }, switched: {} })
			);
			await p.offer(offerOf(limits(enough, enough)));
			await refused('PRIMARY_DAILY_LIMIT', 'PRIMARY_DAILY_LIMIT', {
				retryAt: MIDNIGHT,
				now: p.clock.now
			});
			p.clock.now = MIDNIGHT + 60_000;
			await p.price();
			await quotes();
		}
	});
});
