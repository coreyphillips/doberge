import { expect } from 'chai';
import { tapfreighter } from 'doberge';
import type {
	AssetExtensionHistory,
	AssetExtensionInfo,
	AssetExtensionOnChain,
	AssetExtensionOptions,
	AssetExtensionReceive,
	AssetExtensionReceiveQuote,
	AssetExtensionSend,
	AssetExtensionSendQuote,
	AssetExtensionState
} from '../src/extension';
import type { StoredHtlc } from '../src/lightning-dual-update-state';
import {
	asset,
	boot,
	engineFits,
	hostStore,
	plain,
	PRIMARY,
	unnamed,
	viewOf,
	type Booted,
	type ChannelRow
} from './extension-harness';
import {
	again,
	cutShort,
	end,
	HELD,
	invoiceFor,
	offerUnits,
	openWallet,
	settle,
	standIns,
	START,
	WAITS,
	type Wallet
} from './extension-payments-fixture';
import {
	claim,
	coinOf,
	put,
	storesOf,
	type Coin
} from './extension-primary-fixture';
import { keptClose, takenIn } from './lightning-close-service-fixture';
import { FUNDED_ASSET } from './lightning-fakes';
import { profileStore } from './lightning-profile-fixture';

/** An invoice of 149 units, whose payment takes 150 with its fee. */
const FACE = 1_499_900n;
/** The tip when the tests begin. */
const TIP = 500;
const UNIT = unnamed(HELD);
const ATTEMPT = 'a1'.repeat(32);

/** Where the units are, as an app adds them up. */
interface Places {
	/** In a channel that still pays. */
	channel: number;
	arriving: number;
	onChain: number;
	/** In the rows of payments that say `sending`. */
	sending: number;
}
const placesOf = async (wallet: Booted): Promise<Places> => {
	const {
		assetBalance,
		arriving = [],
		onChain
	} = await wallet.get<Partial<AssetExtensionState>>('/state');
	const { rows } = await wallet.get<AssetExtensionHistory>('/history');
	const sum = (units: (string | null)[]): number =>
		units.reduce((all, each) => all + Number(each), 0);
	return {
		channel: assetBalance?.countedElsewhere
			? 0
			: Number(assetBalance?.totalUnits ?? 0),
		arriving: sum(arriving.map(({ units }) => units)),
		onChain: sum(onChain!.assets!.map(({ units }) => units)),
		sending: sum(
			rows.flatMap((row) =>
				row.kind === 'send' && row.phase === 'sending'
					? [row.units, row.feeUnits]
					: []
			)
		)
	};
};

describe('the units that a close brings home, in @doberge/beignet/extension', function () {
	this.timeout(60000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	const calls = standIns();
	let running: Pick<Booted, 'stop'>[] = [];
	let slow: () => void;
	beforeEach(() => {
		slow = cutShort(WAITS.end);
	});
	afterEach(async () => {
		slow();
		calls.undo();
		for (const wallet of running) await wallet.stop();
		running = [];
	});

	/** A wallet with 600 units in its channel, and what the chain and the engine say of it. */
	interface Case {
		wallet: Wallet;
		channelId: string;
		tip: number;
		/** What the engine says of the end of a payment out, by its number in the channel. */
		ends: Record<string, string>;
		/** The units in the channel, of both sides. */
		total: bigint;
		/** The number of its last round. */
		round: bigint;
	}
	const open = async (units = 600n): Promise<Case> => {
		const wallet = await openWallet({ channel: { units: [units, 400n] } });
		running.push(wallet);
		const c: Case = {
			wallet,
			channelId: wallet.channel.info.channelId.toString('hex'),
			tip: TIP,
			ends: {},
			total: units + 400n,
			round: 1n
		};
		Object.assign(wallet.node, {
			getCurrentBlockHeight: () => c.tip,
			getChannelManager: () => ({
				assetPaymentsOfferedEnd: (_: Buffer, id: bigint) => ({
					end: c.ends[String(id)] ?? 'offered'
				})
			})
		});
		return c;
	};
	/** The places now, and again after the daemon was stopped and started. What is left out is 0. */
	const at = async (
		c: Case,
		step: string,
		places: Partial<Places>
	): Promise<void> => {
		const all = { channel: 0, arriving: 0, onChain: 0, sending: 0, ...places };
		expect(await placesOf(c.wallet), step).to.deep.equal(all);
		c.wallet = await again(c.wallet);
		running.push(c.wallet);
		expect(await placesOf(c.wallet), `${step}, after a restart`).to.deep.equal(
			all
		);
	};
	const says = ({ wallet }: Case, state: string): void => {
		Object.assign(wallet.channel.info, { state });
		Object.assign(wallet.channels[0], { state });
	};
	/** The host has written down a round that leaves this side `local` units, beside these payments. */
	const round = (c: Case, local: bigint, ...htlcs: StoredHtlc[]): void => {
		const { info } = c.wallet.channel;
		const next = (side: string): bigint =>
			BigInt(htlcs.filter(({ offeredBy }) => offeredBy === side).length);
		const inside = htlcs.reduce(
			(all, { allocations }) => all + BigInt(allocations![0].units),
			0n
		);
		c.round += 1n;
		profileStore(hostStore(c.wallet.rows), {
			channelId: info.channelId,
			initiator: true,
			fundingSatoshis: Number(
				(info.localBalanceMsat + info.remoteBalanceMsat) / 1000n
			),
			assets: [{ assetId: FUNDED_ASSET, local: 1n, peer: c.total - 1n }],
			head: {
				stateNumber: c.round,
				balances: [
					{ assetId: FUNDED_ASSET, local, peer: c.total - local - inside }
				],
				htlcs,
				next: { local: next('local'), peer: next('peer') }
			}
		});
	};
	const stored = (
		offeredBy: 'local' | 'peer',
		id: number,
		paymentHash: string,
		units: bigint
	): StoredHtlc => ({
		id: String(id),
		offeredBy,
		amountMsat: '355000',
		paymentHash,
		cltvExpiry: 600,
		allocations: [{ assetId: HELD, units: String(units) }]
	});

	/** Sends 150 units, the fee included: the payment of that number in the channel. */
	const pays = async (c: Case, id = 0): Promise<StoredHtlc> => {
		const { bolt11, paymentHash } = invoiceFor(c.wallet, FACE, 0x41 + id);
		const { quoteId, totalUnits } =
			await c.wallet.post<AssetExtensionSendQuote>('/send/quote', {
				request: bolt11
			});
		const { phase } = await c.wallet.post<AssetExtensionSend>('/send', {
			quoteId,
			maxUnits: totalUnits
		});
		expect([phase, totalUnits]).to.deep.equal(['sending', '150']);
		return stored('local', id, paymentHash, 150n);
	};
	/** The primary offers 40 units for an invoice. `arrive` makes them the wallet's for good. */
	const paidIn = async (
		c: Case
	): Promise<{ htlc: StoredHtlc; arrive(): Promise<void> }> => {
		const quote = await c.wallet.post<AssetExtensionReceiveQuote>(
			'/receive/quote',
			{ assetId: HELD, amountUnits: '40' }
		);
		const { paymentHash } = await c.wallet.post<AssetExtensionReceive>(
			'/receive',
			{ quoteId: quote.quoteId }
		);
		const asked = { quoteId: quote.quoteId, paymentHash };
		const [id] = offerUnits(c.wallet, asked, [40n]);
		return {
			htlc: stored('peer', Number(id), paymentHash, 40n),
			async arrive(): Promise<void> {
				settle(c.wallet, asked, id, 40n);
				await phase(c, paymentHash, 'paid');
			}
		};
	};
	/** Waits until the row of a payment says so. */
	const phase = ({ wallet }: Case, hash: string, word: string): Promise<void> =>
		wallet.until(async () => {
			const { rows } = await wallet.get<AssetExtensionHistory>('/history');
			return rows.some(
				(row) =>
					'paymentHash' in row && row.paymentHash === hash && row.phase === word
			);
		}, `a payment that is ${word}`);
	/** The chain has given a payment out back, as deep as the engine wants it. */
	const fails = async (c: Case, htlc: StoredHtlc): Promise<void> => {
		end(c.wallet, undefined, [BigInt(htlc.id)]);
		c.ends[htlc.id] = 'timed-out';
		await phase(c, htlc.paymentHash, 'failed');
	};
	/** The first confirmation of a claim: the host makes the record of its output, and then writes down the block. */
	const home = async (
		c: Case,
		index: number,
		coin: Coin,
		height = c.tip
	): Promise<void> => {
		await put(c.wallet, coin, { spentExternally: false });
		claim(c.wallet, c.channelId, index, coin, height);
	};
	/** Its block goes: the host marks the record, and the claim is in none. */
	const gone = async (c: Case, index: number, coin: Coin): Promise<void> => {
		moved(c, index, coin);
		await put(c.wallet, coin, { spentExternally: true });
	};
	/** Another block is at its height, and nobody can tell more: where a node proves blocks the host leaves the record. */
	const moved = (c: Case, index: number, coin: Coin): void =>
		claim(c.wallet, c.channelId, index, coin);

	describe('are in the channel, on their way or home, and in the row of a payment while the chain decides it', () => {
		it('where this wallet closes alone, with a payment out under way', async () => {
			const c = await open();
			await at(c, 'open', { channel: 600 });
			const htlc = await pays(c);
			await at(c, 'sent', { channel: 450, sending: 150 });
			round(c, 450n, htlc);
			await at(c, 'in a round', { channel: 450, sending: 150 });
			says(c, 'FORCE_CLOSED');
			await at(c, 'closed', { arriving: 450, sending: 150 });
			// Its time is up, and the first of its two transactions is deep enough.
			// The engine says so before the row does.
			c.ends[htlc.id] = 'timed-out';
			await at(c, 'about to be given back', { arriving: 450, sending: 150 });
			await fails(c, htlc);
			await at(c, 'given back', { arriving: 600 });
			const balance = await coinOf(1, 450n, 5_000n, c.tip);
			const payment = await coinOf(2, 150n, 330n, c.tip);
			claim(c.wallet, c.channelId, 0, balance);
			claim(c.wallet, c.channelId, 1, payment);
			await at(c, 'claimed', { arriving: 600 });
			await put(c.wallet, balance);
			await at(c, 'its block not written down yet', { arriving: 600 });
			await home(c, 0, balance);
			await at(c, 'the balance home', { arriving: 150, onChain: 450 });
			await home(c, 1, payment);
			await at(c, 'both home', { onChain: 600 });
			await gone(c, 0, balance);
			await at(c, 'its block gone', { arriving: 450, onChain: 150 });
			await home(c, 0, balance);
			await at(c, 'in the next block', { onChain: 600 });
			moved(c, 0, balance);
			await at(c, 'its block replaced', { arriving: 450, onChain: 150 });
			await home(c, 0, balance);
			await at(c, 'in another one', { onChain: 600 });
			Object.assign(c.wallet.channel.info, { closeRecovered: true });
			await at(c, 'over', { onChain: 600 });
			// So deep that nobody looks for it, and still it goes.
			await gone(c, 1, payment);
			await at(c, 'gone after that', { arriving: 150, onChain: 450 });
			await home(c, 1, payment);
			await at(c, 'home for good', { onChain: 600 });
			await put(c.wallet, balance, { spent: true });
			await at(c, 'sent on', { onChain: 150 });
		});

		it('where this wallet closes alone, with a payment in under way', async () => {
			const c = await open();
			const { htlc, arrive } = await paidIn(c);
			round(c, 600n, htlc);
			await at(c, 'offered', { channel: 600 });
			says(c, 'FORCE_CLOSED');
			await at(c, 'closed', { arriving: 600 });
			// The transaction that shows its preimage is deep enough.
			await arrive();
			await at(c, 'paid', { arriving: 640 });
			await home(c, 0, await coinOf(1, 600n));
			await at(c, 'the balance home', { arriving: 40, onChain: 600 });
			await home(c, 1, await coinOf(2, 40n));
			await at(c, 'both home', { onChain: 640 });
		});

		it('where the other side closes alone, which pays every claim at once and ends no payment before its claim is deep', async () => {
			const c = await open();
			const out = await pays(c);
			const { htlc, arrive } = await paidIn(c);
			round(c, 450n, out, htlc);
			await at(c, 'open', { channel: 450, sending: 150 });
			says(c, 'FORCE_CLOSED');
			await at(c, 'closed', { arriving: 450, sending: 150 });
			const coins = await Promise.all(
				[450n, 150n, 40n].map((units, i) => coinOf(i + 1, units, 1_000n, TIP))
			);
			for (const [index, coin] of coins.entries()) await home(c, index, coin);
			await at(c, 'all home', { onChain: 450, sending: 150 });
			// Their bitcoin is the wallet's from the first confirmation on.
			const row = async (): Promise<AssetExtensionOnChain> => {
				const { onChain } = await c.wallet.get<AssetExtensionState>('/state');
				expect(onChain.assets).to.have.length(1);
				return onChain.assets![0];
			};
			expect(await row()).to.include({
				units: '450',
				sendableUnits: '450',
				sats: 3_000
			});
			moved(c, 1, coins[1]);
			await at(c, 'one block replaced', { onChain: 450, sending: 150 });
			expect(await row()).to.include({ units: '450', sats: 2_000 });
			await home(c, 1, coins[1]);
			expect(await row()).to.include({ units: '450', sats: 3_000 });
			c.tip = TIP + 5;
			await at(c, 'six confirmations', { onChain: 450, sending: 150 });
			await fails(c, out);
			await arrive();
			await at(c, 'both decided', { onChain: 640 });
		});

		it('and no row hides units for good: past the depth at which a payment ends they show', async () => {
			const c = await open();
			round(c, 450n, await pays(c));
			says(c, 'FORCE_CLOSED');
			const payment = await coinOf(1, 150n, 1_000n, TIP);
			await home(c, 0, payment);
			c.tip = TIP + 5;
			await at(c, 'at that depth', { arriving: 450, sending: 150 });
			c.tip = TIP + 6;
			await at(c, 'past it', { arriving: 450, onChain: 150, sending: 150 });
		});

		it('where the balance and two payments are of one size', async () => {
			const c = await open(450n);
			const first = await pays(c);
			round(c, 300n, first);
			const second = await pays(c, 1);
			round(c, 150n, first, second);
			await at(c, 'open', { channel: 150, sending: 300 });
			says(c, 'FORCE_CLOSED');
			await at(c, 'closed', { arriving: 150, sending: 300 });
			const [a, b, balance] = await Promise.all(
				[1, 2, 3].map((n) => coinOf(n, 150n, 1_000n, TIP))
			);
			await home(c, 1, a);
			await at(c, 'one home', { onChain: 150, sending: 300 });
			await home(c, 2, b);
			await at(c, 'two home', { onChain: 150, sending: 300 });
			await fails(c, first);
			await at(c, 'one decided', { onChain: 300, sending: 150 });
			await fails(c, second);
			await at(c, 'both decided', { arriving: 150, onChain: 300 });
			await home(c, 0, balance);
			await at(c, 'all home', { onChain: 450 });
		});

		it('where a payment under way is on no commitment, and comes home inside the balance', async () => {
			const c = await open();
			const htlc = await pays(c);
			says(c, 'FORCE_CLOSED');
			await at(c, 'closed', { arriving: 450, sending: 150 });
			await home(c, 0, await coinOf(1, 600n, 1_000n, TIP));
			await at(c, 'home', { onChain: 450, sending: 150 });
			await fails(c, htlc);
			await at(c, 'decided', { onChain: 600 });
		});

		it('where a payment that failed is made again elsewhere', async () => {
			const c = await open();
			const htlc = await pays(c);
			round(c, 450n, htlc);
			says(c, 'FORCE_CLOSED');
			await fails(c, htlc);
			c.wallet.node.emit('block:processed', c.tip);
			await c.wallet.until(async () => {
				const { rows } = await c.wallet.get<AssetExtensionHistory>('/history');
				return rows.some(({ kind }) => kind === 'close');
			}, 'the row of the close');
			c.wallet.clock.ms += 60_000;
			const next = Buffer.alloc(32, 0x77);
			asset(c.wallet, 0x77, { units: [500n, 500n] });
			// The primary's channel that pays is the new one.
			c.wallet.node.channels.unshift(...c.wallet.node.channels.splice(-1));
			c.wallet.channels.unshift(...c.wallet.channels.splice(-1));
			expect(c.wallet.channels[0].channelId).to.deep.equal(next);
			const { bolt11 } = invoiceFor({ clock: { ms: START } }, FACE, 0x41);
			const { quoteId, totalUnits } =
				await c.wallet.post<AssetExtensionSendQuote>('/send/quote', {
					request: bolt11
				});
			await c.wallet.post('/send', { quoteId, maxUnits: totalUnits });
			// What the first try took is on its way still.
			await at(c, 'the second try', {
				channel: 350,
				arriving: 600,
				sending: 150
			});
		});

		it('where the other side closes on an old state: what comes home comes off, and it can be more', async () => {
			const c = await open();
			says(c, 'FORCE_CLOSED');
			await home(c, 0, await coinOf(1, 500n));
			await at(c, 'the balance of then', { arriving: 100, onChain: 500 });
			await home(c, 1, await coinOf(2, 400n));
			await at(c, 'and the penalty', { onChain: 900 });
		});

		it('where it does so with a payment under way, whose row stands for no more than came beyond the balance', async () => {
			const c = await open();
			round(c, 450n, await pays(c));
			says(c, 'FORCE_CLOSED');
			await home(c, 0, await coinOf(1, 500n, 1_000n, TIP));
			await at(c, 'the balance of then', { onChain: 450, sending: 150 });
			await home(c, 1, await coinOf(2, 400n, 1_000n, TIP));
			await at(c, 'and the penalty', { onChain: 750, sending: 150 });
		});

		it('where both sides close, from the asking on until the host has taken them in', async () => {
			const c = await open();
			for (const word of ['SHUTTING_DOWN', 'NEGOTIATING_CLOSING']) {
				says(c, word);
				await at(c, word, { arriving: 600 });
			}
			const coin = await coinOf(1, 600n, 330n, TIP);
			const [txid] = coin.record.anchorOutPoint.split(':');
			const attempt = keptClose(
				hostStore(c.wallet.rows),
				c.channelId,
				{
					transaction: Buffer.from(coin.transaction, 'hex').toString('base64'),
					txid
				},
				{
					units: {
						index: 0,
						assetId: HELD,
						key: coin.record.scriptKeyDescriptor!
					}
				}
			);
			says(c, 'CLOSED');
			await at(c, 'signed', { arriving: 600 });
			await put(c.wallet, coin);
			await at(c, 'taken in', { onChain: 600 });
			takenIn(hostStore(c.wallet.rows), c.channelId, attempt, txid);
			await at(c, 'over', { onChain: 600 });
		});

		it('where the last of them comes home, and the channel is over, while the wallet makes its answer', async () => {
			const { prototype } = tapfreighter.Freighter;
			const { listUtxos } = prototype;
			for (const when of ['before', 'after'] as const) {
				const c = await open();
				says(c, 'FORCE_CLOSED');
				const coin = await coinOf(1, 600n);
				const comes = async (): Promise<void> => {
					await home(c, 0, coin);
					Object.assign(c.wallet.channel.info, { closeRecovered: true });
				};
				let asked = 0;
				prototype.listUtxos = async function () {
					if (asked++) return listUtxos.call(this);
					if (when === 'before') await comes();
					const coins = await listUtxos.call(this);
					if (when === 'after') await comes();
					return coins;
				};
				try {
					expect(await placesOf(c.wallet), when).to.deep.equal({
						channel: 0,
						arriving: when === 'before' ? 0 : 600,
						onChain: when === 'before' ? 600 : 0,
						sending: 0
					});
				} finally {
					prototype.listUtxos = listUtxos;
				}
				expect(asked).to.be.above(0);
				await at(c, 'and then', { onChain: 600 });
			}
		});

		it('where another copy of the wallet spends them: until the engine calls the close recovered it looks like a block that is gone', async () => {
			const c = await open();
			says(c, 'FORCE_CLOSED');
			const coin = await coinOf(1, 600n);
			await home(c, 0, coin);
			await put(c.wallet, coin, { spentExternally: true });
			await at(c, 'spent elsewhere', { arriving: 600 });
			Object.assign(c.wallet.channel.info, { closeRecovered: true });
			await at(c, 'over', {});
		});
	});

	/** A wallet over a fake node, without payments. */
	const up = async (
		given: Parameters<typeof boot>[1] = {},
		options: object = {}
	): Promise<Booted> => {
		const chain = given.chain ?? { height: TIP, down: false };
		const booted = await boot(
			{
				role: 'wallet',
				primaryPeer: () => PRIMARY,
				now: () => START,
				...options
			} as AssetExtensionOptions,
			{ ...given, chain }
		);
		running.push(booted);
		Object.assign(booted.node, { getCurrentBlockHeight: () => chain.height });
		await booted.until(
			async () => (await booted.get<AssetExtensionInfo>('/info')).ready
		);
		return booted;
	};
	const state = (booted: Booted): Promise<AssetExtensionState> =>
		booted.get<AssetExtensionState>('/state');
	const FORCED = {
		info: { state: 'FORCE_CLOSED' },
		row: { state: 'FORCE_CLOSED' }
	} as const;

	describe('what arrives', () => {
		it('has a row for each channel of which something is to come, since when, and by which clock', async () => {
			const booted = await up();
			const one = asset(booted, 1, { units: [600n, 400n], ...FORCED });
			// Nothing in it is this side's, and its bitcoin is still to come.
			asset(booted, 2, { units: [0n, 400n], ...FORCED });
			const two = asset(booted, 3, { units: [7n, 0n], ...FORCED });
			asset(booted, 4, { units: [10n, 20n] });
			const row = { assetId: HELD, unit: UNIT, reason: null };
			const { arriving, now, assetBalance } = await state(booted);
			expect(now).to.equal(START);
			expect(arriving).to.deep.equal([
				{ channelId: one, ...row, units: '600', since: null },
				{ channelId: two, ...row, units: '7', since: null }
			]);
			// The channel that is shown is the open one.
			expect(assetBalance).to.include({
				totalUnits: '10',
				countedElsewhere: false
			});
			await booted.rebuild();
			await booted.until(
				async () => (await state(booted)).arriving[1]?.since === START,
				'the rows of the closes'
			);
			expect((await state(booted)).arriving).to.deep.equal([
				{ channelId: one, ...row, units: '600', since: START },
				{ channelId: two, ...row, units: '7', since: START }
			]);
		});

		it('is empty without a close, and leaves the row of the channel as it was', async () => {
			const booted = await up();
			expect((await state(booted)).arriving).to.deep.equal([]);
			asset(booted, 1, FORCED);
			const { assetBalance, close } = await state(booted);
			expect(assetBalance).to.deep.include({
				totalUnits: '600',
				availableUnits: '0',
				countedElsewhere: true
			});
			expect(close).to.include({ phase: 'forced', units: '600' });
		});

		it('is not known where the records do not read, and says so', async () => {
			for (const units of [null, 'several'] as const) {
				const booted = await up();
				const channelId = asset(booted, 1, {
					...(units === null
						? { units }
						: {
								more: [{ assetId: Buffer.alloc(32, 0xc3), local: 5n, peer: 5n }]
							}),
					...FORCED
				});
				expect((await state(booted)).arriving).to.deep.equal([
					{
						channelId,
						assetId: null,
						unit: null,
						units: null,
						since: null,
						reason: 'RECORDS_UNREADABLE'
					}
				]);
			}
			// Nobody can say what is home either.
			const booted = await up();
			asset(booted, 1, FORCED);
			asset(booted, 2, { units: [0n, 400n], ...FORCED });
			await put(booted, await coinOf(1, 600n));
			const view = viewOf(booted.rows);
			for (const { key } of view.list('t/asset/')) view.set(key, '{');
			const { arriving, onChain } = await state(booted);
			expect(arriving).to.have.length(1);
			expect(arriving[0]).to.include({
				assetId: HELD,
				units: null,
				reason: 'RECORDS_UNREADABLE'
			});
			expect(onChain).to.deep.equal({
				assets: null,
				reason: 'RECORDS_UNREADABLE'
			});
		});

		describe('of a switch that the close cut off', () => {
			const TRADE = {
				assetId: FUNDED_ASSET,
				units: 5_000n,
				bitcoinMsat: 70_000_000n,
				feeSats: 900n,
				receiveUnits: 200n
			};
			/** `done`: it was, and then its block left the chain. */
			const cut = (
				booted: Booted,
				direction: 'to-asset' | 'to-plain',
				done = false
			): string => {
				const row: Partial<ChannelRow> = {
					state: 'FORCE_CLOSED',
					conversion: {
						...(done
							? { state: 'adopted', held: true }
							: { state: 'released' }),
						attempt: ATTEMPT,
						direction
					}
				};
				return (direction === 'to-asset') === done
					? asset(booted, 1, { units: [600n, 400n], ...FORCED, row })
					: plain(booted, 1, row);
			};
			const saying = (more: object): void =>
				calls.put('conversionStatus', (real, id: Buffer) => ({
					...(real(id) as object),
					close: 'open',
					...more
				}));
			const host = (role: 'taker' | 'giver'): object => ({
				host: {
					state: 'released',
					role,
					quoteId: Buffer.alloc(32, 0x4e),
					trade: TRADE
				}
			});

			it('is not known until the chain has taken one side of it', async () => {
				for (const [direction, close] of [
					['to-asset', 'open'],
					['to-plain', 'open'],
					// No word of it at all: the channel holds the asset.
					['to-plain', undefined]
				] as const) {
					const booted = await up();
					const channelId = cut(booted, direction);
					saying({ ...host('taker'), close });
					expect((await state(booted)).arriving).to.deep.equal([
						{
							channelId,
							assetId: HELD,
							unit: UNIT,
							units: null,
							since: null,
							reason: 'CHANNEL_CLOSING'
						}
					]);
					calls.undo();
				}
			});

			it('is what that side gives, less what is home, and nothing where it is bitcoin', async () => {
				for (const [direction, traded, role, units, done] of [
					['to-asset', 'everything', 'taker', 5_000n],
					['to-asset', 'everything', 'giver', 200n],
					['to-asset', 'nothing', 'taker', 0n],
					['to-plain', 'nothing', 'taker', 600n],
					['to-plain', 'everything', 'taker', 0n],
					// The primary has the units of both sides.
					['to-plain', 'everything', 'giver', 5_600n],
					// Payments have moved the units since it was done.
					['to-asset', 'everything', 'taker', 600n, true],
					['to-plain', 'nothing', 'taker', 5_000n, true]
				] as const) {
					const name = `${direction}, ${traded}, ${role}, ${done}`;
					const booted = await up();
					const channelId = cut(booted, direction, done);
					saying({ traded, ...host(role) });
					const coming = async (): Promise<(string | null)[]> =>
						(await state(booted)).arriving.map((row) => row.units);
					expect(await coming(), name).to.deep.equal(
						units ? [String(units)] : []
					);
					if (units) {
						const part = await coinOf(1, 100n);
						claim(booted, channelId, 0, part, TIP);
						await put(booted, part);
						expect(await coming(), name).to.deep.equal([String(units - 100n)]);
						const rest = await coinOf(2, units - 100n);
						claim(booted, channelId, 1, rest, TIP);
						await put(booted, rest);
						expect(await coming(), name).to.deep.equal([]);
					}
					calls.undo();
				}
			});

			it('is not known where the payments of the channel do not read', async () => {
				const booted = await up();
				const channelId = cut(booted, 'to-asset');
				saying({ traded: 'everything', ...host('taker') });
				calls.put('profileChannel', () => ({ unreadable: true }));
				expect((await state(booted)).arriving).to.deep.equal([
					{
						channelId,
						assetId: HELD,
						unit: UNIT,
						units: null,
						since: null,
						reason: 'RECORDS_UNREADABLE'
					}
				]);
			});

			it('is nothing any more once the host says that all of it is back, and where nobody will ever say', async () => {
				const booted = await up();
				cut(booted, 'to-asset');
				saying({ close: 'asset', traded: 'everything', ...host('taker') });
				expect((await state(booted)).arriving).to.deep.equal([]);
				calls.undo();
				// It was held for an earlier switch than its newest.
				booted.channels[0].conversion = {
					state: 'reverted',
					attempt: ATTEMPT,
					direction: 'to-asset',
					held: true
				};
				expect((await state(booted)).arriving).to.deep.equal([]);
			});
		});
	});

	describe('what is on chain', () => {
		const rows = async (
			booted: Booted
		): Promise<AssetExtensionState['onChain']['assets']> =>
			(await state(booted)).onChain.assets;

		it('says of each asset what can be sent, its bitcoin, and the confirmations of its youngest output that is not final', async () => {
			// By the rules of mainnet units are final with six confirmations.
			const chain = { height: TIP, down: false };
			const booted = await up({ chain, mainnetRules: true });
			await put(booted, await coinOf(1, 600n, 5_000n, TIP));
			await put(booted, await coinOf(2, 30n, 330n, TIP - 3));
			await put(booted, await coinOf(3, 7n, 1_000n, TIP - 200));
			const row = {
				assetId: HELD,
				unit: UNIT,
				units: '637',
				sats: 6_330,
				reason: null
			};
			for (const [height, sendableUnits, confirmations] of [
				[TIP, '7', 1],
				[TIP + 1, '7', 2],
				[TIP + 2, '37', 3],
				[TIP + 4, '37', 5],
				[TIP + 5, '637', null],
				[TIP + 6, '637', null]
			] as const) {
				chain.height = height;
				expect(await rows(booted), String(height)).to.deep.equal([
					{ ...row, sendableUnits, confirmations }
				]);
			}
		});

		it('takes one confirmation for final on a plain regtest, as the library does', async () => {
			const booted = await up();
			await put(booted, await coinOf(1, 600n, 5_000n, TIP));
			expect(await rows(booted)).to.deep.equal([
				{
					assetId: HELD,
					unit: UNIT,
					units: '600',
					sendableUnits: '600',
					sats: 5_000,
					confirmations: null,
					reason: null
				}
			]);
			// The node may hear of a block later than the wallet's proof has it.
			booted.chain.height = TIP - 1;
			expect((await rows(booted))![0]).to.include({ sendableUnits: '600' });
		});

		it('counts for no sending what a send, a switch or a claim holds, nor what shares its output, and refused units nowhere', async () => {
			const booted = await up();
			const { assets, proofs } = storesOf(booted.rows);
			const other = 'c3'.repeat(32);
			/** Units of another asset on the output of a coin. */
			const beside = async (
				{ record, file }: Coin,
				more: object = {}
			): Promise<void> => {
				const { scriptKey, anchorOutPoint } = record;
				await assets.putAsset({
					...record,
					assetId: other,
					amount: '5',
					...more
				});
				await proofs.putProofFile(other, scriptKey, file, anchorOutPoint);
			};
			const free = await put(booted, await coinOf(1, 600n, 1_000n, TIP - 9));
			await beside(free);
			const byAsset = async (): Promise<unknown[]> =>
				(await rows(booted))!.map(({ assetId, units, sendableUnits, sats }) => [
					assetId,
					units,
					sendableUnits,
					sats
				]);
			// The bitcoin of an output is counted once, whatever lies on it.
			expect(await byAsset()).to.deep.equal([
				[HELD, '600', '600', 1_000],
				[other, '5', '5', 0]
			]);
			const kept = await coinOf(2, 30n, 330n, TIP - 9);
			await put(booted, kept);
			const { anchorOutPoint } = kept.record;
			const listed = await assets.listAssets();
			const reserved = await assets.reserveAssets!(
				'a parcel',
				listed.filter((record) => record.anchorOutPoint === anchorOutPoint)
			);
			expect(reserved).to.equal(true);
			expect(await byAsset()).to.deep.equal([
				[HELD, '630', '600', 1_330],
				[other, '5', '5', 0]
			]);
			// A send moves all that lies on an output, so none takes one with units that nobody takes.
			await beside(free, { refused: 'old-format' });
			expect(await byAsset()).to.deep.equal([[HELD, '630', '0', 1_330]]);
		});

		it('says why a value is not known, and stands by the units', async () => {
			const booted = await up();
			const { record } = await coinOf(1, 600n);
			await storesOf(booted.rows).assets.putAsset(record);
			const unread = {
				assetId: HELD,
				unit: UNIT,
				units: '600',
				sendableUnits: null,
				sats: null,
				confirmations: null
			};
			expect(await rows(booted)).to.deep.equal([
				{ ...unread, reason: 'RECORDS_UNREADABLE' }
			]);
			const coin = await coinOf(1, 600n, 1_000n, TIP);
			await storesOf(booted.rows).proofs.putProofFile(
				HELD,
				coin.record.scriptKey,
				Buffer.from('no proof at all'),
				coin.record.anchorOutPoint
			);
			expect(await rows(booted)).to.deep.equal([
				{ ...unread, reason: 'RECORDS_UNREADABLE' }
			]);
			await put(booted, coin);
			Object.assign(booted.node, { getCurrentBlockHeight: () => 0 });
			expect(await rows(booted)).to.deep.equal([
				{ ...unread, sats: 1_000, reason: 'CHAIN_NO_ANSWER' }
			]);
		});

		it('reads the proof of an output at every look until its block is deep, and then no more while the wallet has it', async () => {
			const booted = await up();
			const coin = await coinOf(1, 600n, 1_000n, TIP);
			const none = { ...coin, file: Buffer.from('no proof at all') };
			const looks = async (): Promise<(number | null)[]> => {
				const [before] = (await rows(booted))!;
				await put(booted, none);
				const [after] = (await rows(booted))!;
				await put(booted, coin);
				return [before.sats, after.sats];
			};
			await put(booted, coin);
			// Another block can have it as long as this one is young.
			for (const height of [TIP, TIP + 5]) {
				booted.chain.height = height;
				expect(await looks(), String(height)).to.deep.equal([1_000, null]);
			}
			booted.chain.height = TIP + 6;
			expect(await looks()).to.deep.equal([1_000, 1_000]);
			// Its block went after all, and it comes back in another.
			await put(booted, coin, { spentExternally: true });
			expect(await rows(booted)).to.deep.equal([]);
			await put(booted, none, { spentExternally: false });
			expect((await rows(booted))![0].sats).to.equal(null);
		});
	});
});
