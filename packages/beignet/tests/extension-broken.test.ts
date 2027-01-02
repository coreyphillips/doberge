import { expect } from 'chai';
import type { AssetExtensionInfo } from '../src/extension';
import {
	allRows,
	asset,
	boot,
	engineFits,
	plain,
	PRIMARY,
	viewOf,
	type Booted,
	type Rows
} from './extension-harness';
import {
	cutShort,
	end,
	invoiceFor,
	offerUnits,
	out,
	payIn,
	settle,
	START,
	WAITS,
	type Asked
} from './extension-payments-fixture';
import {
	ASSET,
	catchLooks,
	coinOf,
	coins,
	offerOf,
	primaryUp,
	put,
	RATE,
	WALLET,
	type Primary
} from './extension-primary-fixture';
import {
	A,
	again,
	B,
	C,
	listedBy,
	openSeveral,
	passOf,
	quoteOf,
	startOf,
	stateOf,
	type Several
} from './extension-several-fixture';
import { standInHosts } from './extension-switch-fixture';
import { OTHER } from './lightning-profile-fixture';

/*
 * A start with one thing broken. The engine does not start a node that has an
 * asset channel without this module, so nothing of the module's own may end its
 * start: it says what is wrong, and goes on with all the rest.
 */

/** A row's key with a star for each of its IDs. */
const kindOf = (key: string): string =>
	key
		.replace(/[0-9a-f]{16,}/g, '*')
		.replace(/\d{16}|\d{4}-\d\d-\d\d/g, '*')
		.replace(/(\*(%3A)?)+\d?$/, '*')
		.replace(/\*%3A\d\//, '*/');
/** Breaks a row of a kind: the one that has this ID in its key, or that of the channel's opening, where one does. */
const breaks = (rows: Rows, kind: string, id: string): void => {
	const all = allRows(rows);
	const opening = all[`ln/dual-opening/v1/channel/${id}`];
	const ids = opening
		? [id, Buffer.from(JSON.parse(opening), 'base64').toString('hex')]
		: [id];
	const keys = Object.keys(all).filter((key) => kindOf(key) === kind);
	const key =
		keys.find((each) => ids.some((one) => each.includes(one))) ?? keys[0];
	if (!key) throw new Error(`there is no row of the kind ${kind}`);
	viewOf(rows).set(key, '{');
};
/** The kinds of rows there are, without those that the stand-ins of a test keep. */
const kindsOf = (rows: Rows): string[] => [
	...new Set(
		Object.keys(allRows(rows))
			.filter((key) => /^(app|ln|t)\//.test(key))
			.map(kindOf)
	)
];
const failing = async (booted: Pick<Booted, 'get'>): Promise<string[]> =>
	(await booted.get<AssetExtensionInfo>('/info')).failing.map(
		({ step, code }) => `${step} ${code}`
	);
const UNREAD = 'records RECORDS_UNREADABLE';

describe('a start of @doberge/beignet/extension with one thing broken', function () {
	this.timeout(30_000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	const undo: (() => void)[] = [];
	const running: Pick<Booted, 'stop'>[] = [];
	afterEach(async () => {
		for (const each of running.splice(0)) await each.stop();
		for (const back of undo.splice(0).reverse()) back();
	});

	describe('a row that does not read, in a wallet with two assets', () => {
		beforeEach(() => {
			undo.push(standInHosts(), cutShort(WAITS.end));
		});
		let seed = 0x60;
		const asks = async (
			several: Several,
			assetId: string
		): Promise<Asked & { paymentHash: string }> => {
			const { quoteId } = await several.post<{ quoteId: string }>(
				'/receive/quote',
				{ assetId, amountUnits: '25' }
			);
			const asked = await several.post<Asked>('/receive', { quoteId });
			return { ...asked, over: several.over(assetId) };
		};
		const isPaid = async (several: Several, assetId: string): Promise<void> => {
			const asked = await asks(several, assetId);
			payIn(several, asked, 25n);
			expect(
				await several.get(`/receive?paymentHash=${asked.paymentHash}`)
			).to.include({ phase: 'paid', receivedUnits: '25' });
		};
		const pays = async (several: Several, assetId: string): Promise<void> => {
			const { bolt11, preimage, paymentHash } = invoiceFor(
				several,
				1_000_000n,
				++seed
			);
			const quote = await several.post<{ quoteId: string; totalUnits: string }>(
				'/send/quote',
				{ assetId, request: bolt11 }
			);
			const { channel } = several.over(assetId);
			await several.post('/send', {
				quoteId: quote.quoteId,
				maxUnits: quote.totalUnits
			});
			const over = { ...several, channel };
			await several.until(() => out(over).length > 0, 'the payment');
			end(over, preimage);
			expect(await several.get(`/send?paymentHash=${paymentHash}`)).to.include({
				phase: 'paid'
			});
		};
		/** A wallet that has done all there is, in each of its assets. */
		const lived = async (): Promise<Several> => {
			const several = await openSeveral();
			running.push(several);
			await listedBy(several);
			for (const assetId of [A, B]) {
				await isPaid(several, assetId);
				await pays(several, assetId);
			}
			await startOf(several, await quoteOf(several, 'bitcoin', C));
			return several;
		};
		const broken = async (kind: string): Promise<Several> => {
			const several = await lived();
			breaks(several.rows, kind, several.ids.a);
			const next = await again(several);
			running.push(next);
			await listedBy(next);
			return next;
		};

		/** What is left out for each kind: a record of no channel's stops nothing. */
		const KINDS: Record<string, 'its channel' | 'nothing, and says so' | ''> = {
			'app/1/history/*': 'nothing, and says so',
			'app/1/offers': '',
			'app/1/switch/quote/*': '',
			'ln/dual-conversion/v1/attempt/*': '',
			'ln/dual-opening/v1/channel/*': 'its channel',
			'ln/dual-opening/v1/final/*': 'its channel',
			'ln/dual-opening/v1/local/*': 'its channel',
			'ln/dual-opening/v1/paired/*': 'its channel',
			'ln/dual-splice/v1/update/*/1/agreement': 'its channel',
			'ln/dual-splice/v1/update/*/1/*/retained': 'its channel',
			'ln/lightning/invoice/*': 'nothing, and says so',
			'ln/tap/channel/v1/received/*': '',
			'ln/tap/channel/v1/sent/*': '',
			'ln/tap/quotes/*/*': 'nothing, and says so'
		};
		it('is tried with each kind of row that there is', async () => {
			const several = await lived();
			expect(kindsOf(several.rows)).to.have.members(Object.keys(KINDS));
		});
		for (const [kind, stops] of Object.entries(KINDS))
			it(`stops ${stops || 'nothing'}: ${kind}`, async () => {
				const next = await broken(kind);
				expect(await next.get('/info')).to.include({ ready: true });
				expect((await failing(next)).includes(UNREAD)).to.equal(
					stops === 'nothing, and says so'
				);
				const { unknown } = await stateOf(next);
				const isAway = stops === 'its channel';
				expect(unknown.map(({ channelId }) => channelId)).to.deep.equal(
					isAway ? [next.ids.a] : []
				);
				for (const assetId of isAway ? [B] : [A, B]) {
					await isPaid(next, assetId);
					await pays(next, assetId);
					expect(await quoteOf(next, assetId, 'bitcoin')).to.include({
						from: assetId,
						to: 'bitcoin'
					});
				}
				if (isAway)
					expect(
						await next.refused('/receive/quote', {
							assetId: A,
							amountUnits: '25'
						})
					).to.include({ code: 'NO_CHANNEL' });
				await passOf(next);
				expect(
					(await next.get<{ rows: unknown[] }>(`/history?unit=${B}`)).rows
				).to.have.length(4);
			});

		it('has every other payment under way end, and its own is taken without it', async () => {
			for (const kind of ['ln/lightning/invoice/*', 'ln/tap/quotes/*/*']) {
				const several = await openSeveral();
				running.push(several);
				await listedBy(several);
				const [mine, other] = [await asks(several, A), await asks(several, B)];
				const [[own], [others]] = [mine, other].map((asked) =>
					offerUnits(several, asked, [25n])
				);
				const id = kind.includes('invoice') ? mine.paymentHash : mine.quoteId;
				breaks(several.rows, kind, id);
				const next = await again(several);
				running.push(next);
				const at = (assetId: string, asked: Asked): Asked => ({
					...asked,
					over: next.over(assetId)
				});
				// The engine delivers the end of one again for as long as this throws.
				expect(() => settle(next, at(A, mine), own, 25n), kind).not.to.throw();
				settle(next, at(B, other), others, 25n);
				expect(
					await next.get(`/receive?paymentHash=${other.paymentHash}`)
				).to.include({ phase: 'paid', receivedUnits: '25' });
				await isPaid(next, A);
			}
		});

		it('of the history names no act that it may be, and starts no switch a second time', async () => {
			const several = await lived();
			const { quoteId } = await quoteOf(several, A, 'bitcoin');
			await startOf(several, { quoteId });
			const last = Object.keys(allRows(several.rows))
				.filter((key) => key.startsWith('app/1/history/'))
				.sort()
				.pop()!;
			viewOf(several.rows).set(last, '{');
			const next = await again(several);
			running.push(next);
			const unread = { code: 'RECORDS_UNREADABLE', status: 500 };
			expect(await next.refused('/switch/start', { quoteId })).to.include(
				unread
			);
			expect(await next.refused(`/switch/status?id=${quoteId}`)).to.include(
				unread
			);
			expect(next.switching.a.starts).to.have.length(1);
			expect(allRows(next.rows)[last]).to.equal('{');
		});
	});

	describe('a row that does not read, in a primary that sells two assets', () => {
		beforeEach(() => {
			undo.push(catchLooks());
		});
		const another = OTHER.toString('hex');
		const SIDES = {
			a: { assetId: ASSET, wallet: WALLET, held: 0x41, free: 0x51 },
			b: { assetId: B, wallet: another, held: 0x42, free: 0x52 }
		};
		const idOf = (seed: number): string =>
			Buffer.alloc(32, seed).toString('hex');
		const million = (peerPubkey: string): object => ({
			fundingSatoshis: 1_000_000n,
			localBalanceMsat: 500_000_000n,
			remoteBalanceMsat: 500_000_000n,
			peerPubkey
		});
		const lived = async (): Promise<Primary> => {
			const primary = await primaryUp();
			running.push(primary);
			primary.node.peers.push({ pubkey: another, remoteInit: {} });
			for (const n of [1, 2]) {
				await put(primary, await coinOf(n, 9_000_000n));
				await put(primary, await coinOf(0x20 + n, 9_000_000n), { assetId: B });
			}
			await coins(primary, [9_000_000]);
			primary.prices.set(B, { rate: RATE, time: primary.clock.now });
			await primary.offer(offerOf(), offerOf({ assetId: B }));
			await primary.post('/primary/wallets', { wallets: [WALLET, another] });
			await primary.post('/primary/coins', {
				keep: { channels: 2, sats: 300_000 }
			});
			for (const { assetId, wallet, held, free } of Object.values(SIDES)) {
				const channel = asset(primary, held, {
					assetId: Buffer.from(assetId, 'hex'),
					units: [60_000n, 40_000n],
					info: { peerPubkey: wallet },
					row: million(wallet)
				});
				const quote = await primary.ask(
					primary.toBePaid(1_000, assetId),
					wallet
				);
				primary.paid(quote!, 1_000, channel).fulfil();
				plain(primary, free, million(wallet));
				await primary.ask(primary.toAsset(idOf(free), assetId), wallet);
			}
			return primary;
		};
		const restarted = async (primary: Primary): Promise<Primary> => {
			await primary.stop();
			const { clock, prices, rows, channels, node } = primary;
			const next = await primaryUp({ clock, prices, rows, channels, node });
			running.push(next);
			await next.until(
				async () => (await next.get<AssetExtensionInfo>('/info')).ready,
				'the start'
			);
			await next.look();
			return next;
		};

		/** Whose payments stop for each kind: the first wallet's, everybody's or nobody's. */
		const KINDS: Record<string, readonly ('a' | 'b')[]> = {
			'app/1/coins/keep': [],
			// What was sold today nobody can say then, so nothing more is.
			'app/1/day/*': ['a', 'b'],
			'app/1/offer/*': ['a'],
			'app/1/wallets': [],
			'ln/dual-conversion/v1/coins/*': [],
			'ln/dual-conversion/v1/quota/*': [],
			'ln/dual-opening/v1/channel/*': ['a'],
			'ln/dual-opening/v1/final/*': ['a'],
			'ln/dual-opening/v1/local/*': ['a'],
			'ln/dual-opening/v1/paired/*': ['a'],
			'ln/dual-splice/v1/update/*/1/agreement': ['a'],
			'ln/dual-splice/v1/update/*/1/*/retained': ['a'],
			'ln/tap/quotes/*/*': [],
			't/asset.anchor/*/*': [],
			't/asset.unspent/*': [],
			't/asset/*': [],
			't/proof/*': []
		};
		it('is tried with each kind of row that there is', async () => {
			expect(kindsOf((await lived()).rows)).to.have.members(Object.keys(KINDS));
		});
		for (const [kind, stops] of Object.entries(KINDS))
			it(`stops ${stops.length === 2 ? 'every sale' : stops.length ? 'its own sale alone' : 'no sale'}: ${kind}`, async () => {
				const primary = await lived();
				breaks(
					primary.rows,
					kind,
					kind.includes('/offer/') ? ASSET : idOf(0x41)
				);
				const next = await restarted(primary);
				for (const [name, { assetId, wallet }] of Object.entries(SIDES))
					for (const request of [
						next.toBePaid(1_000, assetId),
						next.toPay(1_000, assetId)
					]) {
						const word = await next.word(request, wallet);
						expect(word === undefined, `${name} ${word}`).to.equal(
							!stops.includes(name as 'a' | 'b')
						);
					}
				const { assets } = await next.view();
				expect(assets.map(({ assetId }) => assetId)).to.have.members([
					ASSET,
					B
				]);
				// What its other quotes hold is counted all the same.
				for (const { quoted } of assets) expect(quoted).to.not.equal(null);
				expect((await failing(next)).includes(UNREAD)).to.equal(
					kind === 'ln/tap/quotes/*/*'
				);
			});
	});

	describe('something of the app\u{2019}s own that is down', () => {
		const throws = (): never => {
			throw new Error('down for this test');
		};
		const waits = (): Promise<never> => new Promise(() => undefined);
		const endpoint = 'https://proofs.example';
		const courier = {
			address: 'universerpc://proofs.example:443',
			endpoint
		};
		for (const [how, gives] of [
			['fails at once', throws],
			['never answers', waits]
		] as const)
			for (const options of [
				{
					role: 'wallet',
					primaryPeer: gives,
					reconnect: gives,
					lock: gives,
					fetch: gives,
					courier
				},
				{ role: 'wallet', primaryPeer: () => PRIMARY, reconnect: gives },
				{ role: 'primary', price: gives, lock: gives, fetch: gives, courier }
			] as const)
				it(`is waited for by no start: ${Object.keys(options).slice(1).join(', ')} of a ${options.role}, where each ${how}`, async () => {
					undo.push(catchLooks());
					const channels: Booted['channels'] = [];
					const booted = await boot({ ...options, now: () => START } as never, {
						channels,
						online: false
					});
					running.push(booted);
					asset(booted, 2);
					expect(booted.host.describe()[0].state).to.equal('ready');
					await booted.until(
						async () => (await booted.get<AssetExtensionInfo>('/info')).ready,
						'the start'
					);
					if (options.role === 'primary')
						expect(await booted.get('/primary')).to.have.property('assets');
					else
						expect(
							(await booted.get<{ assets: unknown[] }>('/state')).assets
						).to.have.length(1);
				});
	});
});
