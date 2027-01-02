import { crypto, networks, payments } from 'bitcoinjs-lib';
import { expect } from 'chai';
import { address, proof, type courier, tapfreighter, TapError } from 'doberge';
import { unwrap } from '../src';
import type {
	AssetExtensionOffer,
	AssetExtensionPrimary,
	AssetExtensionWarning
} from '../src/extension';
import { conversionWeight } from '../src/lightning-conversion-propose';
import { CONVERSION_FEE_WEIGHT } from '../src/lightning-conversion-terms';
import type { StoredHtlc } from '../src/lightning-dual-update-state';
import type { AssetForwardingTerms } from '../src/lightning-payments';
import {
	asset,
	boot,
	engineFits,
	hostStore,
	newRows,
	plain,
	unnamed,
	viewOf,
	type Booted,
	type ChannelRow
} from './extension-harness';
import { issued } from './extension-payments-fixture';
import {
	ASSET,
	catchLooks,
	claim,
	coinOf,
	coins,
	DAY,
	firstOfTwo,
	NOON,
	offerOf,
	primaryUp,
	put,
	RATE,
	showing,
	storesOf,
	WALLET,
	type Coin,
	type Listed,
	type Primary
} from './extension-primary-fixture';
import { keptClose, takenIn } from './lightning-close-service-fixture';
import {
	closeOnCandidate,
	staged,
	type Staged
} from './lightning-conversion-staging';
import { mintedCoin } from './lightning-conversion-world';

const B = 'b2'.repeat(32);
const DAY_KEY = `app/1/day/${DAY}`;
/** A channel of a million sats, half of them each side's. */
const MILLION: Partial<ChannelRow> = {
	fundingSatoshis: 1_000_000n,
	localBalanceMsat: 500_000_000n,
	remoteBalanceMsat: 500_000_000n,
	isOpener: false
};
/** What one switch takes from a coin at 10 sat/vB. */
const LEAST = 9_046;
const TERMS: AssetForwardingTerms = {
	feeBaseMsat: 1_000,
	feeProportionalMillionths: 1,
	cltvExpiryDelta: 40
};

/** The same coin after so many transfers that its history takes `percent` of what a switch can carry. */
const aged = (coin: Coin, percent: number): Coin => {
	const last = proof.fileLastProof(proof.decodeFile(coin.file));
	const file = (proofs: number): Buffer =>
		proof.encodeFile(proof.newFile(0, Array<proof.Proof>(proofs).fill(last)));
	// 4 MiB of JSON hold it in base64, with 64 KiB to spare.
	const bytes =
		(((percent * 4 * 1024 * 1024) / 100 - 1024) * 3) / 4 - 64 * 1024;
	const [one, two] = [file(1).length, file(2).length];
	return { ...coin, file: file(1 + Math.ceil((bytes - one) / (two - one))) };
};
/** A payment under way that carries so many units. */
const htlc = (id: string, units: string): StoredHtlc => ({
	id,
	offeredBy: 'peer',
	amountMsat: '355000',
	paymentHash: 'ab'.repeat(32),
	cltvExpiry: 600,
	allocations: [{ assetId: ASSET, units }]
});
const PREIMAGE = Buffer.alloc(32, 0x5a);
const paidWith = (preimage: Buffer, payment: StoredHtlc): StoredHtlc => ({
	...payment,
	paymentHash: crypto.sha256(preimage).toString('hex')
});
const freeze = async (
	{ wallet }: Pick<Primary, 'wallet'>,
	{ tx_hash, tx_pos }: Listed
): Promise<void> => {
	unwrap(await wallet.freezeUtxo({ txid: tx_hash, vout: tx_pos }));
};

/** The switch is six blocks deep, its channel is closed on it, and the primary's host takes in what it pays. */
const settle = async (x: Staged): Promise<void> => {
	closeOnCandidate(x);
	x.env.chain.mine(6);
	await x.giver.s.host.closedPass([x.w.attempt.toString('hex')]);
};

/** A primary with all it needs, which has nothing to look after. */
interface Healthy extends Primary {
	/** The spare coins, as the engine counts them. */
	spare: { needed: number; ready: number };
	/** What the daemon charges, by its one ordinary channel. */
	charged: AssetForwardingTerms;
	stock: Coin;
	/** As much in another coin, of a long history: not in the wallet yet. */
	old: Coin;
	/** Of a wallet's that holds the asset, and of one that holds bitcoin. */
	channel: ChannelRow;
	home: ChannelRow;
}

describe('GET /primary of @doberge/beignet/extension', function () {
	this.timeout(60000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	let undo: () => void;
	let running: Pick<Booted, 'stop'>[];
	beforeEach(() => {
		undo = catchLooks();
		running = [];
	});
	afterEach(async () => {
		for (const primary of running) await primary.stop();
		undo();
	});
	const up = async (
		given: Parameters<typeof primaryUp>[0] = {}
	): Promise<Primary> => {
		const primary = await primaryUp(given);
		running.push(primary);
		return primary;
	};
	type Asset = AssetExtensionPrimary['assets'][0];
	const assetOf = async (
		p: Pick<Primary, 'view'>,
		assetId = ASSET
	): Promise<Asset> =>
		(await p.view()).assets.find((each) => each.assetId === assetId)!;
	/** Where the units of the asset are. */
	const places = async (
		p: Pick<Primary, 'view'>,
		assetId?: string
	): Promise<string[]> => {
		const { units } = await assetOf(p, assetId);
		return [units.inChannels!, units.coming!, units.onChain!];
	};

	const COURIER = 'universerpc://courier:10029';
	const answer = (
		status: number,
		body: object
	): Promise<courier.FetchResponse> =>
		Promise.resolve({
			ok: status === 200,
			status,
			json: () => Promise.resolve(body)
		});
	/** A primary with a proof courier, which knows the one asset that is named beside it. */
	const stocking = async (
		fetch?: courier.CourierFetch
	): Promise<Primary & { assetId: string }> => {
		const { file, assetId } = await mintedCoin();
		const [{ proofBytes }] = proof.decodeFile(file).proofs;
		const knows: courier.CourierFetch = (url) =>
			url.includes('/leaves/')
				? answer(200, { leaves: [{ proof: proofBytes.toString('hex') }] })
				: answer(404, {});
		const p = await up({
			options: {
				courier: { address: COURIER, endpoint: 'https://courier.test:8089' },
				fetch: fetch ?? knows
			}
		});
		return Object.assign(p, { assetId: assetId.toString('hex') });
	};
	// No chain server of a test shows the block of the issuance.
	const { prototype } = tapfreighter.Freighter as unknown as {
		prototype: { verifyFiles: unknown };
	};
	const { verifyFiles } = prototype;
	before(() => {
		prototype.verifyFiles = (): Promise<object> =>
			Promise.resolve({ groups: [], snapshots: [] });
	});
	after(() => {
		prototype.verifyFiles = verifyFiles;
	});

	const healthy = async (): Promise<Healthy> => {
		const p = await up();
		const more = {
			spare: { needed: 2, ready: 6 },
			charged: { ...TERMS },
			stock: await coinOf(1, 2_000_000n),
			old: aged(await coinOf(2, 2_000_000n), 50)
		};
		const street = plain(p, 1);
		Object.assign(p.node, {
			getFinalSponsorStatus: () => ({
				...more.spare,
				shortfall: 0,
				coinSatoshis: 1_200n,
				ratePerVbyte: 10
			}),
			getRawChannel: (id: Buffer) =>
				id.toString('hex') === street ? {} : undefined,
			getChannelPolicy: () => ({ ...more.charged, source: 'default' })
		});
		asset(p, 2, { units: [600_000n, 400_000n], row: { ...MILLION } });
		plain(p, 3, { ...MILLION });
		await put(p, more.stock);
		await coins(p, [50_000]);
		await p.offer(offerOf());
		return Object.assign(p, more, {
			channel: p.channels[1],
			home: p.channels[2]
		});
	};
	const warning = (
		code: AssetExtensionWarning['code'],
		more: Partial<AssetExtensionWarning> = {}
	): AssetExtensionWarning => ({
		code,
		assetId: ASSET,
		direction: null,
		since: null,
		has: null,
		needs: null,
		...more
	});
	const cues = ({ events }: Pick<Primary, 'events'>): number =>
		events.filter(({ name }) => name === 'assets:primary').length;

	describe('what it warns of', () => {
		const offering =
			(more: Partial<AssetExtensionOffer>) =>
			async (p: Healthy): Promise<void> => {
				await p.offer(offerOf(more));
			};
		const again = offering({});
		const DAILY = 10_000_000;
		/** The count of the day says so much. */
		const used =
			(out: number) =>
			({ rows }: Healthy): void =>
				viewOf(rows).set(
					DAY_KEY,
					JSON.stringify({
						version: 1,
						paid: { [ASSET]: { out: String(out), in: '0' } },
						switched: {}
					})
				);
		const CASES: [
			name: string,
			wrong: (p: Healthy) => unknown,
			right: (p: Healthy) => unknown,
			warnings: AssetExtensionWarning[]
		][] = [
			[
				'a price that the app has not',
				(p) => p.prices.set(ASSET, null),
				(p) => p.prices.set(ASSET, { rate: RATE, time: p.clock.now }),
				[warning('PRICE_MISSING', { since: NOON })]
			],
			[
				'a price that is too old',
				(p) => (p.clock.now += 120_001),
				(p) => p.prices.set(ASSET, { rate: RATE, time: p.clock.now }),
				[warning('PRICE_STALE', { since: NOON + 120_000 })]
			],
			[
				'few spare coins',
				(p) => (p.spare.ready = 5),
				(p) => (p.spare.ready = 6),
				[warning('SPARE_COINS_LOW', { assetId: null, has: 3, needs: 4 })]
			],
			[
				'fewer spare coins than claims need',
				(p) => (p.spare.ready = 1),
				(p) => (p.spare.ready = 6),
				[warning('SPARE_COINS_LOW', { assetId: null, has: 0, needs: 4 })]
			],
			[
				'no coin that pays for a switch',
				(p) => coins(p, [LEAST - 1, LEAST - 1]),
				(p) => coins(p, [LEAST]),
				[
					warning('NO_FREE_COIN', {
						assetId: null,
						has: LEAST - 1,
						needs: LEAST
					})
				]
			],
			[
				'too little bitcoin to buy back what a wallet holds',
				async (p): Promise<void> => {
					p.channel.localBalanceMsat = 100_000_000n;
					await coins(p, [314_676]);
				},
				(p) => coins(p, [314_677]),
				[
					warning('BITCOIN_SHORT', {
						assetId: null,
						direction: 'in',
						has: 314_676,
						needs: 314_677
					})
				]
			],
			[
				'too little bitcoin for that in the eight coins that one switch can take',
				async (p): Promise<void> => {
					p.channel.localBalanceMsat = 100_000_000n;
					await coins(p, [...Array(8).fill(39_334), 39_333]);
				},
				(p) => coins(p, [...Array(7).fill(39_334), 39_339, 39_333]),
				[
					warning('BITCOIN_SHORT', {
						assetId: null,
						direction: 'in',
						has: 314_672,
						needs: 314_677
					})
				]
			],
			[
				'too little bitcoin to switch back a wallet without a unit beside one with units',
				(p) => {
					asset(p, 4, { units: [1_000_000n, 0n], row: { ...MILLION } });
					return coins(p, [2 * LEAST - 1]);
				},
				(p) => coins(p, [LEAST, LEAST]),
				[
					warning('BITCOIN_SHORT', {
						assetId: null,
						direction: 'in',
						has: 2 * LEAST - 1,
						needs: 2 * LEAST
					})
				]
			],
			[
				'fewer units than the largest channel buys',
				(p) => put(p, p.stock, { amount: '999999' }),
				(p) => put(p, p.stock, { amount: '1000000' }),
				[
					warning('UNITS_SHORT', {
						direction: 'out',
						has: '999999',
						needs: '1000000'
					})
				]
			],
			[
				'fewer units than that and those of its own that it brings beside them',
				async (p): Promise<void> => {
					await put(p, p.stock, { amount: '1299999' });
					await p.offer(
						offerOf({ room: { sharePpm: 500_000, maxUnits: '300000' } })
					);
				},
				(p) => put(p, p.stock, { amount: '1300000' }),
				[
					warning('UNITS_SHORT', {
						direction: 'out',
						has: '1299999',
						needs: '1300000'
					})
				]
			],
			[
				'only units whose history is so long that they go no more in part',
				async (p): Promise<void> => {
					await put(p, p.stock, { spentExternally: true });
					await put(p, p.old);
				},
				(p) => put(p, p.stock),
				[warning('HISTORY_LONG', { direction: 'out', has: 50, needs: 50 })]
			],
			[
				'units with a short history that hold less than the largest channel buys',
				async (p): Promise<void> => {
					await put(p, p.stock, { amount: '999999' });
					await put(p, p.old);
				},
				(p) => put(p, p.stock, { amount: '1000000' }),
				[warning('HISTORY_LONG', { direction: 'out', has: 50, needs: 50 })]
			],
			[
				'a limit for sales below what the largest channel buys',
				offering({ maxUnitsOut: '999999' }),
				offering({ maxUnitsOut: '1000000' }),
				[
					warning('LIMIT_LOW', {
						direction: 'out',
						has: '999999',
						needs: '1000000'
					})
				]
			],
			[
				'a cap for purchases below what the fullest channel holds',
				offering({ dailyUnits: { out: '10000000', in: '999999' } }),
				again,
				[
					warning('LIMIT_LOW', {
						direction: 'in',
						has: '999999',
						needs: '1000000'
					})
				]
			],
			[
				'a limit for purchases below what a channel can come to hold',
				offering({
					maxUnitsIn: '1299999',
					room: { sharePpm: 300_000, maxUnits: '500000' }
				}),
				offering({
					maxUnitsIn: '1300000',
					room: { sharePpm: 300_000, maxUnits: '500000' }
				}),
				[
					warning('LIMIT_LOW', {
						direction: 'in',
						has: '1299999',
						needs: '1300000'
					})
				]
			],
			[
				'a cap of which four fifths are used',
				used(0.8 * DAILY),
				used(0.8 * DAILY - 1),
				[
					warning('CAP_NEAR', {
						direction: 'out',
						has: '2000000',
						needs: '1000000'
					})
				]
			],
			[
				'a cap that leaves less than the largest channel buys',
				async (p): Promise<void> => {
					used(200_001)(p);
					await p.offer(
						offerOf({ dailyUnits: { out: '1200000', in: '10000000' } })
					);
				},
				used(200_000),
				[
					warning('CAP_NEAR', {
						direction: 'out',
						has: '999999',
						needs: '1000000'
					})
				]
			],
			[
				'forwarding terms below what the node charges',
				(p) => (p.charged.feeBaseMsat = 1_001),
				(p) => (p.charged.feeBaseMsat = 1_000),
				[warning('ROUTING_TERMS_LOW', { assetId: null })]
			],
			[
				'an asset that wallets hold and it does not offer',
				(p) => p.offer(),
				again,
				[warning('OFFER_MISSING', { direction: 'in' })]
			],
			[
				'an asset that wallets hold and it does not buy',
				offering({ maxUnitsIn: '0' }),
				again,
				[warning('OFFER_MISSING', { direction: 'in' })]
			],
			[
				'a count of the day that does not read',
				({ rows }) => viewOf(rows).set(DAY_KEY, '{'),
				({ rows }) => viewOf(rows).delete(DAY_KEY),
				[warning('RECORDS_UNREADABLE', { assetId: null })]
			]
		];
		for (const [name, wrong, right, warnings] of CASES)
			it(`is ${name}, told once as it comes and once as it goes`, async () => {
				const p = await healthy();
				expect((await p.view()).warnings).to.deep.equal([]);
				const before = cues(p);
				await wrong(p);
				for (let i = 0; i < 2; i++) {
					await p.look();
					expect((await p.view()).warnings).to.deep.equal(warnings);
					expect(cues(p)).to.equal(before + 1);
				}
				await right(p);
				await p.look();
				expect((await p.view()).warnings).to.deep.equal([]);
				expect(cues(p)).to.equal(before + 2);
				expect(p.events.map(({ data }) => data)).not.to.deep.include({
					code: warnings[0].code
				});
			});

		it('is a limit or a stock that leaves less than the half channel which is brought where no room is named', async () => {
			const p = await healthy();
			const { room: _half, ...offer } = offerOf();
			const told = async (
				maxUnitsIn: string,
				amount: string
			): Promise<unknown[]> => {
				await put(p, p.stock, { amount });
				await p.offer({ ...offer, maxUnitsIn } as AssetExtensionOffer);
				return (await p.view()).warnings;
			};
			for (const has of ['1000000', '1200000', '1499999']) {
				const needs = '1500000';
				expect(await told(has, '2000000')).to.deep.equal([
					warning('LIMIT_LOW', { direction: 'in', has, needs })
				]);
				expect(await told('5000000', has)).to.deep.equal([
					warning('UNITS_SHORT', { direction: 'out', has, needs })
				]);
			}
			expect(await told('1500000', '1500000')).to.deep.equal([]);
		});

		it('is no zero that the operator chose, and still what the way back needs', async () => {
			const p = await healthy();
			await put(p, p.stock, { spent: true });
			for (const [more, expected] of [
				[{ maxUnitsOut: '0' }, []],
				[{ dailyUnits: { out: '0', in: '10000000' } }, []],
				[
					{ maxUnitsOut: '0', maxUnitsIn: '999999' },
					[
						warning('LIMIT_LOW', {
							direction: 'in',
							has: '999999',
							needs: '1000000'
						})
					]
				]
			] as [Partial<AssetExtensionOffer>, AssetExtensionWarning[]][])
				expect(
					(await p.offer(offerOf(more))).warnings,
					JSON.stringify(more)
				).to.deep.equal(expected);
			// It buys none: no coin is needed for that, and the wallets are stuck.
			p.channel.localBalanceMsat = 0n;
			expect(
				(await p.offer(offerOf({ maxUnitsOut: '0', maxUnitsIn: '0' }))).warnings
			).to.deep.equal([warning('OFFER_MISSING', { direction: 'in' })]);
			await p.offer(offerOf({ maxUnitsOut: '0' }));
			expect((await p.view()).warnings.map(({ code }) => code)).to.deep.equal([
				'BITCOIN_SHORT'
			]);
		});

		it('is told of when the operator stops it and lets it go on', async () => {
			const p = await healthy();
			const before = cues(p);
			await p.post('/primary/stop', {});
			await p.post('/primary/stop', {});
			expect(cues(p)).to.equal(before + 1);
			await p.post('/primary/resume', {});
			await p.look();
			expect(cues(p)).to.equal(before + 2);
			expect(
				p.events.filter(({ name }) => name === 'assets:primary')
			).to.satisfy((all: { data: unknown }[]) =>
				all.every(({ data }) => JSON.stringify(data) === '{}')
			);
		});

		it('is a price that went stale before a quote was asked, at that quote', async () => {
			const p = await healthy();
			const before = cues(p);
			p.clock.now += 120_001;
			expect(await p.ask(p.toBePaid(1_000))).to.equal(undefined);
			await p.until(() => cues(p) === before + 1, 'the cue');
		});
	});

	describe('what it shows', () => {
		it('is null with a reason before the module has started', async () => {
			const rows = newRows();
			viewOf(rows).set(`app/1/offer/${ASSET}`, JSON.stringify(offerOf()));
			const booted = await boot(
				{ role: 'primary', now: () => NOON, price: () => null },
				{ rows, attachOnly: true }
			);
			running.push(booted);
			const view = await booted.get<AssetExtensionPrimary>('/primary');
			expect(view).to.deep.include({ now: NOON, stopped: null, day: DAY });
			const zero = { used: '0', left: '10000000' };
			expect(view.assets).to.deep.equal([
				{
					assetId: ASSET,
					unit: unnamed(ASSET),
					offer: offerOf(),
					price: {
						rate: null,
						time: null,
						reason: 'PRICE_MISSING',
						since: NOON
					},
					units: {
						inChannels: null,
						coming: null,
						onChain: '0',
						total: null,
						inUse: null,
						free: '0',
						pieces: [],
						histories: [],
						quotedPieces: 0,
						switchable: '0',
						reason: 'ASSETS_STARTING'
					},
					channels: null,
					today: { out: zero, in: zero, reason: null },
					quoted: { out: '0', in: '0' },
					underWay: null,
					can: {
						out: { units: '0', reason: 'PRICE_MISSING' },
						in: { units: '0', reason: 'PRICE_MISSING' }
					}
				}
			]);
			expect(view.held).to.deep.equal({ sats: null, mostSats: null });
			expect(view.terms).to.deep.equal({
				stated: TERMS,
				charged: null,
				reason: 'TERMS_UNCHECKED'
			});
			expect(view.coins.spare).to.equal(null);
		});

		it('is each unit in one place, and what of them a switch can take', async () => {
			const p = await up();
			await p.offer(offerOf());
			await put(p, await coinOf(1, 300n, 1_001n));
			await put(p, await coinOf(2, 2_000n, 1_002n));
			// Set aside for a send, without its key, watched only, gone, and with a
			// proof that the network takes no more.
			const { record } = await put(p, await coinOf(3, 500n, 1_003n));
			await storesOf(p.rows).assets.reserveAssets!('a send', [record]);
			await put(p, await coinOf(4, 60n, 1_004n), {
				anchorKeyDescriptor: undefined
			});
			await put(p, await coinOf(5, 7_000n), { watchOnly: true });
			await put(p, await coinOf(6, 8_000n), { spent: true });
			await put(p, await coinOf(7, 9_000n), { spentExternally: true });
			await put(p, await coinOf(9, 10_000n), { refused: 'old-format' });
			asset(p, 1, { units: [600n, 400n], row: MILLION });
			asset(p, 2, { units: [70n, 30n], row: MILLION });
			const units = {
				inChannels: '670',
				coming: '0',
				onChain: '2860',
				total: '3530',
				inUse: '430',
				free: '2300',
				pieces: ['2000', '300'],
				histories: [2, 2],
				quotedPieces: 0,
				switchable: '2300',
				reason: null
			};
			expect((await assetOf(p)).units).to.deep.equal(units);
			// A coin with another asset beside it goes into no switch.
			const both = await coinOf(8, 40n, 1_005n);
			await put(p, both);
			await put(p, both, { assetId: B, amount: '4' });
			expect((await assetOf(p)).units).to.deep.include({
				onChain: '2900',
				total: '3570',
				free: '2300',
				pieces: units.pieces
			});
			const other = await assetOf(p, B);
			expect(other).to.deep.include({ offer: null, price: null });
			expect(other.units).to.deep.include({ onChain: '4', pieces: [] });
			expect(other.today.out).to.deep.equal({ used: '0', left: null });
			// The bitcoin that lies with them, and is in no balance: also with
			// those that the network takes no more.
			expect((await p.view()).coins.withUnits).to.deep.equal({
				count: 6,
				sats: 6_015
			});
		});

		it('is what each channel holds, and what of that is its own', async () => {
			const p = await up();
			await p.offer(offerOf());
			expect((await assetOf(p)).channels).to.deep.equal([]);
			const nodeId = (n: number): string => '02' + `${n}`.repeat(64);
			const of = (
				n: number,
				more: Partial<ChannelRow> = {}
			): Partial<ChannelRow> => ({
				...MILLION,
				peerPubkey: nodeId(n),
				...more
			});
			plain(p, 1, of(1));
			const quiet = asset(p, 2, { row: of(2) });
			// Two payments carry units, which are still in the channel.
			const paying = asset(p, 3, {
				units: [0n, 63n],
				htlcs: [htlc('0', '30'), htlc('1', '7')],
				row: of(3)
			});
			const leaving = asset(p, 4, {
				units: [70n, 30n],
				row: of(4, {
					conversion: { state: 'released', direction: 'to-plain' }
				} as Partial<ChannelRow>)
			});
			asset(p, 5, {
				info: { state: 'FORCE_CLOSED' },
				row: of(5, { state: 'FORCE_CLOSED' })
			});
			const other = asset(p, 6, {
				assetId: Buffer.from(B, 'hex'),
				row: of(6)
			});
			const shown = await assetOf(p);
			expect(shown.channels).to.deep.equal([
				{ channelId: quiet, peer: nodeId(2), units: '1000', own: '600' },
				{ channelId: paying, peer: nodeId(3), units: '100', own: '0' },
				{ channelId: leaving, peer: nodeId(4), units: '100', own: '70' }
			]);
			// What payments carry is the wallets' still.
			expect(shown.units).to.include({ inChannels: '670', inUse: '530' });
			expect((await assetOf(p, B)).channels).to.deep.equal([
				{ channelId: other, peer: nodeId(6), units: '1000', own: '600' }
			]);
			// One whose units do not read is in no list, and is told of.
			asset(p, 7, { units: null, row: of(7) });
			const { assets, warnings } = await p.view();
			expect(assets.map(({ channels }) => channels!.length)).to.deep.equal([
				3, 1
			]);
			expect(warnings.map(({ code }) => code)).to.include('RECORDS_UNREADABLE');
		});

		it('is of many small pieces what one switch can take: the six largest', async () => {
			const p = await up();
			for (let n = 1; n <= 8; n++) await put(p, await coinOf(n, BigInt(n)));
			expect((await assetOf(p)).units).to.deep.include({
				free: '36',
				pieces: ['8', '7', '6', '5', '4', '3', '2', '1'],
				switchable: String(8 + 7 + 6 + 5 + 4 + 3)
			});
		});

		it('is how much of what a switch can carry the history of each piece takes, and how many of them quotes count on', async () => {
			const p = await up();
			await p.offer(offerOf());
			const [first, second, third, last] = [
				aged(await coinOf(1, 4_000_000n), 60),
				aged(await coinOf(2, 3_000_000n), 50),
				await coinOf(3, 2_000_000n),
				aged(await coinOf(4, 1_000_000n), 100)
			];
			for (const coin of [first, second, third, last]) await put(p, coin);
			const units = {
				free: '10000000',
				pieces: ['4000000', '3000000', '2000000', '1000000'],
				histories: [60, 50, 2, 100],
				quotedPieces: 0,
				// Beside the first the second does not fit, and the last fits nowhere.
				switchable: '6000000'
			};
			expect((await assetOf(p)).units).to.deep.include(units);
			await coins(p, [9_000_000]);
			// The first two would go whole, and are too large for that.
			const switching = (n: number): Promise<string | undefined> =>
				p.word(p.toAsset(plain(p, n, { ...MILLION })));
			expect(await switching(1)).to.equal(undefined);
			for (let looks = 0; looks < 2; looks++) {
				expect((await assetOf(p)).units).to.deep.include({
					...units,
					quotedPieces: 1
				});
				expect(await switching(2)).to.equal('live-quote');
			}
			p.clock.now += 600_000;
			expect((await assetOf(p)).units).to.deep.include(units);
			// One without a proof is no piece, and still units on chain.
			const { record } = await coinOf(5, 500_000n);
			await storesOf(p.rows).assets.putAsset(record);
			expect((await assetOf(p)).units).to.deep.include({
				...units,
				onChain: '10500000'
			});
		});

		it('is what was sent here and is not in yet, and not once more when it is', async () => {
			const p = await stocking();
			const { assetId } = p;
			const { receives } = storesOf(p.rows);
			const paid = await coinOf(1, 50n);
			const receiveOf = async (
				units: string,
				state: tapfreighter.ReceiveState,
				anchorOutPoint?: string
			): Promise<void> => {
				const { address: id } = await p.post<{ address: string }>(
					'/primary/address',
					{ assetId, units }
				);
				await receives.putReceive({
					...(await receives.getReceive(id))!,
					state,
					...(anchorOutPoint && {
						locator: {
							assetId,
							scriptKey: paid.record.scriptKey,
							anchorOutPoint
						}
					})
				});
			};
			const { Registered, Located, Verified, Complete } =
				tapfreighter.ReceiveState;
			await receiveOf('1', Registered);
			await receiveOf('40', Located, 'dd'.repeat(32) + ':1');
			await receiveOf('50', Verified, paid.record.anchorOutPoint);
			await receiveOf('6', Complete, 'ee'.repeat(32) + ':0');
			expect(await places(p, assetId)).to.deep.equal(['0', '90', '0']);
			// Its coin is in the wallet a moment before the address is done.
			await put(p, paid, { assetId });
			expect(await places(p, assetId)).to.deep.equal(['0', '40', '50']);
		});

		it('is what each coin of the wallet is good for', async () => {
			const p = await up();
			const units = await put(p, await coinOf(1, 50n, 194_450n));
			const nested = payments.p2sh({
				hash: Buffer.alloc(20, 1),
				network: networks.regtest
			}).address!;
			const [first, second] = await coins(
				p,
				[LEAST, 40_000, LEAST - 1],
				[
					{ value: 7_000, height: 0 },
					{ value: 500, address: nested },
					// The one with the units, which the wallet lists and keeps apart.
					{
						value: 194_450,
						tx_hash: units.record.anchorOutPoint.slice(0, 64)
					}
				]
			);
			expect((await p.view()).coins).to.deep.equal({
				free: { count: 3, sats: 2 * LEAST - 1 + 40_000 },
				kept: { count: 1, sats: 500 },
				unconfirmed: { count: 1, sats: 7_000 },
				withUnits: { count: 1, sats: 194_450 },
				forSwitch: { count: 2, leastSats: LEAST },
				spare: null,
				reason: null,
				keep: null
			});
			await freeze(p, second);
			await freeze(p, first);
			expect((await p.view()).coins).to.deep.include({
				free: { count: 1, sats: LEAST - 1 },
				kept: { count: 3, sats: LEAST + 40_500 },
				forSwitch: { count: 0, leastSats: LEAST }
			});
		});

		it('goes by eight coins for a switch to bitcoin, as the flat fee does', () => {
			// Its other outputs are the units that come home and the change.
			const fits = (count: number): boolean =>
				conversionWeight(Array(count).fill('p2wpkh'), [34, 34]) <=
				CONVERSION_FEE_WEIGHT;
			expect([fits(8), fits(9)]).to.deep.equal([true, false]);
		});

		it('says of the spare coins what the engine does, and pays its rate for a switch', async () => {
			const p = await healthy();
			expect((await p.view()).coins.spare).to.deep.equal({
				ready: 6,
				needed: 2,
				coinSats: 1_200
			});
			Object.assign(p.node, {
				getFinalSponsorStatus: () => ({
					...p.spare,
					shortfall: 0,
					coinSatoshis: 2_400n,
					ratePerVbyte: 20
				})
			});
			expect((await p.view()).coins.forSwitch.leastSats).to.equal(16_546);
		});

		it('leaves out what does not read, says so, and shows the rest', async () => {
			const p = await healthy();
			const { record } = await coinOf(9, 5n);
			await storesOf(p.rows).assets.putAsset(record);
			const { coins: shown, warnings } = await p.view();
			expect(shown).to.deep.include({
				free: { count: 1, sats: 50_000 },
				withUnits: null,
				reason: 'RECORDS_UNREADABLE'
			});
			expect(warnings).to.deep.include(
				warning('RECORDS_UNREADABLE', { assetId: null })
			);
			expect((await assetOf(p)).units.onChain).to.equal('2000005');
			// Nor does what the engine fails to say end the answer.
			const failing = (): never => {
				throw new Error('not now');
			};
			Object.assign(p.node, {
				getFinalSponsorStatus: failing,
				getChannelPolicy: failing
			});
			const without = await p.view();
			expect(without.coins.spare).to.equal(null);
			expect(without.terms).to.include({
				charged: null,
				reason: 'TERMS_UNCHECKED'
			});
			// A channel whose units do not read is in no number, and is told of.
			const q = await up();
			asset(q, 1, { units: null, row: MILLION });
			expect((await q.view()).warnings.map(({ code }) => code)).to.include(
				'RECORDS_UNREADABLE'
			);
		});
	});

	describe('what it trades of an asset in one go', () => {
		const RULES = { mainnetRules: true };
		/** One with four million free units of each of two assets, and a wallet that it sells them to. */
		const selling = async (
			given: Parameters<typeof primaryUp>[0] = {}
		): Promise<Primary> => {
			const p = await up(given);
			for (const [n, assetId] of [ASSET, ASSET, B, B].entries())
				await put(p, await coinOf(n + 1, 2_000_000n), { assetId });
			await coins(p, [5_000_000]);
			if (given.mainnetRules)
				await p.post('/primary/wallets', { wallets: [WALLET] });
			p.prices.set(B, { rate: RATE, time: p.clock.now });
			await p.offer(offerOf(), offerOf({ assetId: B }));
			return p;
		};
		const can = async (p: Primary, assetId = ASSET): Promise<Asset['can']> =>
			(await assetOf(p, assetId)).can;
		const nothing = (reason: string): object => ({ units: '0', reason });
		/** As it is where nothing is in the way. */
		const FREE = {
			out: { units: '4000000', reason: null },
			in: { units: '5000000', reason: null }
		};

		it('is the least of the offer, of the day, of the quotes that are out and of the free units, for each asset', async () => {
			const p = await selling();
			expect([await can(p), await can(p, B)]).to.deep.equal([FREE, FREE]);
			await p.offer(
				offerOf({ maxUnitsOut: '300000', maxUnitsIn: '200000' }),
				offerOf({ assetId: B, dailyUnits: { out: '90000', in: '80000' } })
			);
			expect([await can(p), await can(p, B)]).to.deep.equal([
				{
					out: { units: '300000', reason: null },
					in: { units: '200000', reason: null }
				},
				{
					out: { units: '90000', reason: null },
					in: { units: '80000', reason: null }
				}
			]);
			// A quote that is out holds the coin that it counts on.
			await p.offer(offerOf(), offerOf({ assetId: B }));
			const channel = plain(p, 9, { ...MILLION });
			expect(await p.word(p.toAsset(channel))).to.equal(undefined);
			expect((await assetOf(p)).units.quotedPieces).to.equal(1);
			expect([await can(p), await can(p, B)]).to.deep.equal([
				{ out: { units: '2000000', reason: null }, in: FREE.in },
				FREE
			]);
		});

		it('is nothing with the first reason there is, and the other asset goes on', async () => {
			const p = await selling();
			const other = async (): Promise<void> => {
				expect(await can(p, B)).to.deep.equal(FREE);
			};

			p.prices.set(ASSET, null);
			await p.look();
			expect(await can(p)).to.deep.equal({
				out: nothing('PRICE_MISSING'),
				in: nothing('PRICE_MISSING')
			});
			await other();
			await p.price();

			await p.offer(offerOf({ maxUnitsOut: '0' }), offerOf({ assetId: B }));
			expect(await can(p)).to.deep.equal({
				out: nothing('OFFER_MISSING'),
				in: FREE.in
			});
			await other();

			viewOf(p.rows).set(
				DAY_KEY,
				JSON.stringify({
					version: 1,
					paid: { [ASSET]: { out: '0', in: '10000000' } },
					switched: {}
				})
			);
			await p.offer(offerOf(), offerOf({ assetId: B }));
			expect(await can(p)).to.deep.equal({
				out: FREE.out,
				in: nothing('PRIMARY_DAILY_LIMIT')
			});
			await other();

			// The quote for a switch counts all that its channel buys.
			await p.offer(
				offerOf({ maxUnitsOut: '1000000' }),
				offerOf({ assetId: B })
			);
			const channel = plain(p, 9, { ...MILLION });
			expect(await p.word(p.toAsset(channel))).to.equal(undefined);
			expect((await can(p)).out).to.deep.equal(nothing('QUOTES_OUT'));
			await other();
			p.clock.now += 600_000;
			p.prices.set(B, { rate: RATE, time: p.clock.now });
			await p.price();
			expect((await can(p)).out).to.deep.equal({
				units: '1000000',
				reason: null
			});

			const { assets } = storesOf(p.rows);
			for (const coin of await assets.listAssets())
				if (coin.assetId === ASSET)
					await assets.putAsset({ ...coin, spent: true });
			expect((await can(p)).out).to.deep.equal(nothing('UNITS_SHORT'));
			await other();

			await p.post('/primary/stop', {});
			for (const assetId of [ASSET, B])
				expect(await can(p, assetId)).to.deep.equal({
					out: nothing('PRIMARY_STOPPED'),
					in: nothing('PRIMARY_STOPPED')
				});
		});

		it('is within the limits of a network too, and nothing where no wallet is named', async () => {
			const p = await selling(RULES);
			// One switch moves a million sats at the most.
			expect(await can(p)).to.deep.equal({
				out: { units: '1000000', reason: null },
				in: FREE.in
			});
			asset(p, 2, {
				assetId: Buffer.from(B, 'hex'),
				units: [0n, 4_400_000n],
				row: { ...MILLION }
			});
			expect((await p.view()).held).to.deep.equal({
				sats: 4_400_000,
				mostSats: 5_000_000
			});
			for (const assetId of [ASSET, B])
				expect((await can(p, assetId)).out).to.deep.equal({
					units: '600000',
					reason: null
				});
			asset(p, 3, { units: [0n, 600_000n], row: { ...MILLION } });
			for (const assetId of [ASSET, B])
				expect(await can(p, assetId)).to.deep.equal({
					out: nothing('PRIMARY_FULL'),
					in: FREE.in
				});
			for (const wallets of [null, []]) {
				await p.post('/primary/wallets', { wallets });
				expect((await can(p)).out).to.deep.equal(nothing('WALLET_NOT_NAMED'));
			}
		});

		it('is not known where a record that it goes by does not read, and says all the same what stops it', async () => {
			const p = await selling();
			viewOf(p.rows).set(DAY_KEY, '{');
			const unknown = { units: null, reason: 'RECORDS_UNREADABLE' };
			expect(await can(p)).to.deep.equal({ out: unknown, in: unknown });
			await p.post('/primary/stop', {});
			expect((await can(p)).in).to.deep.equal(nothing('PRIMARY_STOPPED'));
		});

		it('is nothing of an asset that it holds and does not offer', async () => {
			const p = await up();
			await put(p, await coinOf(1, 500n));
			expect(await can(p)).to.deep.equal({
				out: nothing('OFFER_MISSING'),
				in: nothing('OFFER_MISSING')
			});
		});
	});

	describe('the units of a channel that closes', () => {
		/** A channel that was closed by force, with 600 units of the primary's. */
		const closed = async (
			more: Parameters<typeof asset>[2] = {}
		): Promise<Primary & { channelId: string }> => {
			const p = await up();
			const channelId = asset(p, 1, {
				units: [600n, 400n],
				info: { state: 'FORCE_CLOSED' },
				row: { ...MILLION, state: 'FORCE_CLOSED' },
				...more
			});
			return Object.assign(p, { channelId });
		};
		/** The first confirmation of a claim: the host makes the record of its output, and then writes down the block. */
		const home = async (
			p: Primary,
			channelId: string,
			index: number,
			coin: Coin
		): Promise<void> => {
			await put(p, coin);
			claim(p, channelId, index, coin, 1);
		};

		it('are coming until their claim is in a block, again while that block is gone, and once spent are home for good', async () => {
			const p = await closed();
			expect(await places(p)).to.deep.equal(['0', '600', '0']);
			const paid = await coinOf(1, 600n, 194_450n);
			claim(p, p.channelId, 0, paid);
			expect(await places(p)).to.deep.equal(['0', '600', '0']);
			expect((await assetOf(p)).units.pieces).to.deep.equal([]);
			await put(p, paid);
			expect(await places(p)).to.deep.equal(['0', '600', '0']);
			await home(p, p.channelId, 0, paid);
			expect(await places(p)).to.deep.equal(['0', '0', '600']);
			expect((await assetOf(p)).units.pieces).to.deep.equal(['600']);
			expect((await p.view()).coins.withUnits).to.deep.equal({
				count: 1,
				sats: 194_450
			});
			// Its block goes: the host marks the record, and unmarks it.
			await put(p, paid, { spentExternally: true });
			expect(await places(p)).to.deep.equal(['0', '600', '0']);
			await put(p, paid, { spentExternally: false });
			expect(await places(p)).to.deep.equal(['0', '0', '600']);
			// Where a node proves blocks the host leaves the record, while nobody
			// can tell whether the claim is in another one.
			claim(p, p.channelId, 0, paid);
			expect(await places(p)).to.deep.equal(['0', '600', '0']);
			expect((await assetOf(p)).units).to.deep.include({
				free: '0',
				pieces: [],
				switchable: '0'
			});
			expect((await p.view()).coins.withUnits).to.deep.equal({
				count: 0,
				sats: 0
			});
			await home(p, p.channelId, 0, paid);
			expect(await places(p)).to.deep.equal(['0', '0', '600']);
			// A switch took them: they are in a channel, or a wallet has them.
			await put(p, paid, { spent: true });
			expect(await places(p)).to.deep.equal(['0', '0', '0']);
		});

		it('are not taken for home when it is a payment that came home', async () => {
			const p = await closed({
				htlcs: [paidWith(PREIMAGE, htlc('0', '30')), htlc('1', '7')]
			});
			expect(await places(p)).to.deep.equal(['0', '600', '0']);
			const received = showing(await coinOf(1, 30n), PREIMAGE);
			await home(p, p.channelId, 2, received);
			expect(await places(p)).to.deep.equal(['0', '600', '30']);
			await home(p, p.channelId, 0, await coinOf(2, 600n));
			expect(await places(p)).to.deep.equal(['0', '0', '630']);
		});

		it('are not those of a claim whose block is gone for good, nor is its bitcoin counted', async () => {
			const p = await closed();
			const first = await coinOf(1, 600n);
			await home(p, p.channelId, 0, first);
			// Another transaction closes the channel, and its claim is the one that counts.
			claim(p, p.channelId, 0, first);
			await home(p, p.channelId, 1, await coinOf(2, 600n, 2_000n));
			for (const closeRecovered of [false, true]) {
				Object.assign(p.node.channels[0].info, { closeRecovered });
				expect(await places(p)).to.deep.equal(['0', '0', '600']);
				expect((await assetOf(p)).units.pieces).to.deep.equal(['600']);
				expect((await p.view()).coins.withUnits).to.deep.equal({
					count: 1,
					sats: 2_000
				});
			}
		});

		it('are counted once where the last of them comes home, and the channel is over, while the answer is made', async () => {
			const freighter = tapfreighter.Freighter.prototype;
			const { listUtxos } = freighter;
			for (const when of ['before', 'after'] as const) {
				const p = await closed();
				const paid = await coinOf(1, 600n);
				const comes = async (): Promise<void> => {
					await home(p, p.channelId, 0, paid);
					Object.assign(p.node.channels[0].info, { closeRecovered: true });
				};
				let asked = 0;
				freighter.listUtxos = async function (): ReturnType<typeof listUtxos> {
					if (asked++) return listUtxos.call(this);
					if (when === 'before') await comes();
					const listed = await listUtxos.call(this);
					if (when === 'after') await comes();
					return listed;
				};
				try {
					expect(await places(p), when).to.deep.equal(
						when === 'before' ? ['0', '0', '600'] : ['0', '600', '0']
					);
				} finally {
					freighter.listUtxos = listUtxos;
				}
				expect(asked).to.be.above(0);
				expect(await places(p)).to.deep.equal(['0', '0', '600']);
			}
		});

		it('have those of a payment that went out from its end on, and of one that came in once a signed claim shows its preimage', async () => {
			const received = showing(await coinOf(2, 7n), PREIMAGE);
			const into = paidWith(PREIMAGE, htlc('0', '7'));
			const p = await closed({
				htlcs: [{ ...htlc('0', '30'), offeredBy: 'local' }, into]
			});
			let end = '';
			Object.assign(p.node, {
				getChannelManager: () => ({
					assetPaymentsOfferedEnd: () => ({ end })
				})
			});
			for (end of ['offered', 'fulfil-undelivered', 'fulfilled', 'none'])
				expect(await places(p), end).to.deep.equal(['0', '600', '0']);
			for (end of ['failed', 'closed', 'timed-out'])
				expect(await places(p), end).to.deep.equal(['0', '630', '0']);
			await home(p, p.channelId, 1, await coinOf(1, 30n, 1_000n, 0, 600));
			expect(await places(p)).to.deep.equal(['0', '600', '30']);
			// Of the other side's commitment the claim itself shows it.
			claim(p, p.channelId, 2, received);
			expect(await places(p)).to.deep.equal(['0', '607', '30']);
			await home(p, p.channelId, 2, received);
			expect(await places(p)).to.deep.equal(['0', '600', '37']);
			// Of this side's own the first of two transactions does.
			const q = await closed({ htlcs: [into] });
			expect(await places(q)).to.deep.equal(['0', '600', '0']);
			firstOfTwo(q, q.channelId, received);
			expect(await places(q)).to.deep.equal(['0', '607', '0']);
		});

		it('are of that channel alone', async () => {
			const p = await closed();
			const other = asset(p, 2, {
				units: [600n, 0n],
				info: { state: 'FORCE_CLOSED' },
				row: { ...MILLION, state: 'FORCE_CLOSED' }
			});
			asset(p, 3, { units: [5n, 0n], row: MILLION });
			await home(p, other, 0, await coinOf(1, 600n));
			expect(await places(p)).to.deep.equal(['5', '600', '600']);
		});

		it('come back by the close that both sides signed, of several by the one in a block, and are counted once before the host has written down that it is in', async () => {
			const p = await closed({
				info: { state: 'CLOSED' },
				row: { ...MILLION, state: 'CLOSED' }
			});
			const store = hostStore(p.rows);
			const signed = await Promise.all(
				[1, 2].map(async (seed) => {
					const coin = await coinOf(seed, 600n, 330n);
					const [txid] = coin.record.anchorOutPoint.split(':');
					const transaction = Buffer.from(coin.transaction, 'hex');
					const attempt = keptClose(
						store,
						p.channelId,
						{ transaction: transaction.toString('base64'), txid },
						{
							seed,
							units: {
								index: 0,
								assetId: ASSET,
								key: coin.record.scriptKeyDescriptor!
							}
						}
					);
					return { coin, txid, attempt };
				})
			);
			expect(await places(p)).to.deep.equal(['0', '600', '0']);
			const [, { coin, txid, attempt }] = signed;
			await put(p, coin);
			expect(await places(p)).to.deep.equal(['0', '0', '600']);
			takenIn(store, p.channelId, attempt, txid);
			expect(await places(p)).to.deep.equal(['0', '0', '600']);
		});

		it('come back by the switch, where the channel closed on it', async () => {
			// The two hosts of the package's own fixtures: the primary's keeps
			// its records where the module does.
			const p = await up({ prices: new Map() });
			const x = await staged({
				toAsset: false,
				attempt: 0x43,
				giverStore: (made) => {
					made.transaction((tx) => {
						for (const key of tx.keys(''))
							viewOf(p.rows).set(`ln/${key}`, tx.get(key)!);
					});
					return hostStore(p.rows);
				}
			});
			const [{ assetId, amount }] = x.w.terms.units.issuances;
			const attempt = x.w.attempt.toString('hex');
			asset(p, 0x51, {
				assetId: Buffer.from(assetId, 'hex'),
				units: [250n, BigInt(amount) - 250n],
				info: { state: 'FORCE_CLOSED' },
				row: {
					...MILLION,
					state: 'FORCE_CLOSED',
					conversion: { state: 'released', attempt, direction: 'to-plain' }
				}
			});
			expect(await places(p, assetId)).to.deep.equal(['0', '250', '0']);
			// The switch confirms, and the host takes in all that it pays: the
			// units of both sides.
			await settle(x);
			const { assets, proofs } = x.giver.s.wallet.stores;
			for (const record of await assets.listAssets()) {
				const { scriptKey, anchorOutPoint } = record;
				const file = await proofs.getProofFile(
					assetId,
					scriptKey,
					anchorOutPoint
				);
				await put(p, { record, file: file!, transaction: '' });
			}
			expect(await places(p, assetId)).to.deep.equal(['0', '0', amount]);
		});
	});

	describe('the forwarding terms', () => {
		it('are not checked yet without an ordinary channel, which stops nothing', async () => {
			const p = await healthy();
			p.channels.shift();
			const { terms, warnings } = await p.view();
			expect(terms).to.deep.equal({
				stated: TERMS,
				charged: null,
				reason: 'TERMS_UNCHECKED'
			});
			expect(warnings).to.deep.equal([]);
			expect(await p.ask(p.toBePaid(1_000))).not.to.equal(undefined);
		});

		it('stop every new quote while the node charges more, and show both', async () => {
			const p = await healthy();
			const kinds = async (): Promise<boolean[]> => {
				const got: boolean[] = [];
				for (const request of [
					p.toBePaid(1_000),
					p.toPay(1_000),
					p.toAsset(plain(p, 0x60 + p.channels.length, { ...MILLION })),
					p.toBitcoin(
						asset(p, 0x60 + p.channels.length, {
							units: [600n, 400n],
							row: { ...MILLION }
						})
					)
				])
					got.push(!!(await p.ask(request)));
				return got;
			};
			expect((await p.view()).terms).to.deep.equal({
				stated: TERMS,
				charged: TERMS,
				reason: null
			});
			for (const field of Object.keys(
				TERMS
			) as (keyof AssetForwardingTerms)[]) {
				Object.assign(p.charged, TERMS, { [field]: TERMS[field] + 1 });
				expect(await kinds(), field).to.deep.equal(Array(4).fill(false));
				expect((await p.view()).terms).to.deep.equal({
					stated: TERMS,
					charged: { ...TERMS, [field]: TERMS[field] + 1 },
					reason: 'ROUTING_TERMS_LOW'
				});
			}
			Object.assign(p.charged, TERMS);
			expect(await kinds()).to.deep.equal(Array(4).fill(true));
		});
	});

	describe('what an asset is called', () => {
		it('is what the proofs of its units say, and is known from then on', async () => {
			let p = await up();
			const dollar = issued('Test dollar', { ticker: 'TUSD' }, 2);
			const { genesis, meta } = dollar;
			const assetId = dollar.assetId.toString('hex');
			const unit = async (): Promise<object> =>
				(await assetOf(p, assetId)).unit;
			await p.offer(offerOf({ assetId }));
			expect(await unit()).to.deep.equal(unnamed(assetId));
			const { file } = await mintedCoin();
			const first = proof.fileProofAt(proof.decodeFile(file), 0);
			const dollars: Coin = {
				...(await coinOf(1, 50n)),
				file: proof.encodeFile(
					proof.newFile(0, [
						{ ...first, asset: { ...first.asset, genesis }, metaReveal: meta }
					])
				)
			};
			await put(p, dollars, { assetId });
			p.node.emit('block:processed', ++p.chain.height);
			const named = {
				...unnamed(assetId),
				name: 'Test dollar',
				ticker: 'TUSD',
				decimals: 2,
				source: 'issuer'
			};
			await p.until(
				async () => JSON.stringify(await unit()) === JSON.stringify(named),
				'its name'
			);
			expect(await p.get('/assets')).to.deep.equal([
				{ ...named, bid: null, ask: null, priceAt: null, now: NOON }
			]);
			// All of them sold, and the daemon started again.
			await put(p, dollars, { assetId, spent: true });
			await p.stop();
			p = await up({ rows: p.rows });
			expect(await unit()).to.deep.equal(named);
		});

		it('is known with the first address, before any unit is there', async () => {
			const p = await stocking();
			const { assetId } = p;
			await p.offer(offerOf({ assetId }));
			await p.post('/primary/address', { assetId, units: '1' });
			expect((await assetOf(p, assetId)).unit).to.include({
				name: (await mintedCoin()).record.name,
				source: 'issuer'
			});
		});
	});

	describe('an address for units', () => {
		it('is a version 1 address for so many, of an asset that is not offered yet', async () => {
			const p = await stocking();
			const { assetId } = p;
			const given = await p.post<{ address: string }>('/primary/address', {
				assetId: assetId.toUpperCase(),
				units: '1500000'
			});
			expect(Object.keys(given)).to.deep.equal(['address']);
			const read = address.decodeAddress(given.address);
			expect(read.version).to.equal(address.AddressVersion.V1);
			expect(read.assetId.toString('hex')).to.equal(assetId);
			expect(read.amount).to.equal(1_500_000n);
			expect(read.proofCourierAddr).to.equal(COURIER);
			expect((await p.view()).assets).to.deep.equal([]);
		});

		it('is refused with a code, and nothing of what a courier said', async () => {
			const wanted = { assetId: ASSET, units: '1' };
			for (const [fetch, code, status] of [
				[() => answer(404, { message: 'its own words' }), 'NOT_FOUND', 404],
				[() => answer(200, { leaves: [] }), 'NOT_FOUND', 404],
				[() => answer(503, {}), 'COURIER_UNREACHABLE', 502],
				[() => answer(200, { its: 'own words' }), 'COURIER_UNREACHABLE', 502],
				[
					() => Promise.reject(new Error('its own words')),
					'COURIER_UNREACHABLE',
					502
				]
			] as [courier.CourierFetch, string, number][]) {
				const p = await stocking(fetch);
				const refused = await p.refused('/primary/address', wanted);
				expect(refused).to.include({ code, status });
				expect(JSON.stringify(refused)).not.to.contain('own words');
			}
			expect(await (await up()).refused('/primary/address', wanted)).to.include(
				{ code: 'COURIER_MISSING', status: 409 }
			);
		});

		it('is refused for what is no asset or no number of units', async () => {
			const p = await stocking();
			for (const [body, name] of [
				[{ units: '1' }, 'assetId'],
				[{ assetId: ASSET }, 'units'],
				[{ assetId: ASSET, units: '0' }, 'units'],
				[{ assetId: ASSET, units: 5 }, 'units'],
				[{ assetId: ASSET, units: '18446744073709551616' }, 'units'],
				[{ assetId: ASSET, units: '1', memo: 'x' }, 'no fields but']
			] as [object, string][]) {
				const refused = await p.refused('/primary/address', body);
				expect(refused.code).to.equal('INVALID_PARAMS');
				expect(refused.message).to.contain(name);
			}
		});

		it('is looked for in every pass, twenty at a time, until it is paid', async () => {
			const p = await stocking();
			const wanted: string[] = [];
			for (let i = 1; i <= 25; i++)
				wanted.push(
					(
						await p.post<{ address: string }>('/primary/address', {
							assetId: p.assetId,
							units: String(i)
						})
					).address
				);
			const real = tapfreighter.Freighter.prototype.receive;
			const asked: string[] = [];
			tapfreighter.Freighter.prototype.receive = (async (
				each: address.TapAddress
			): Promise<never> => {
				asked.push(address.encodeAddress(each));
				throw new TapError('ERR_BEIGNET_TIMEOUT', 'nobody has paid it yet');
			}) as never;
			const pass = async (): Promise<string[]> => {
				asked.length = 0;
				p.node.emit('block:processed', ++p.chain.height);
				await p.until(() => asked.length > 0, 'a look at the addresses');
				return [...asked];
			};
			try {
				const passes = [await pass(), await pass(), await pass()];
				for (const each of passes) expect(each.length).to.be.at.most(20);
				expect(new Set(passes.flat())).to.deep.equal(new Set(wanted));
				expect(
					(await p.get<{ failing: unknown[] }>('/info')).failing
				).to.deep.equal([]);
			} finally {
				tapfreighter.Freighter.prototype.receive = real;
			}
		});
	});

	describe('a cancel that the engine asks for before the start', () => {
		type Cancel = (context: object) => Promise<unknown>;
		const cancelOf = (booted: Pick<Booted, 'supply'>): Cancel =>
			booted.supply()!.auxiliaryChannels.dualFunding
				.signConversionCancel as Cancel;
		const codeOf = (work: Promise<unknown>): Promise<string> =>
			work.then(
				() => 'answered',
				(error: { code: string }) => error.code
			);
		const REFUSED = 'ERR_BEIGNET_LN_CONVERSION_REFUSED';
		const attached = async (): Promise<Booted> => {
			const booted = await boot({ role: 'primary' }, { attachOnly: true });
			running.push(booted);
			return booted;
		};
		const start = async ({ host, node }: Booted): Promise<void> => {
			host.bindNode(node, 'assets');
			host.startInBackground();
			await host.started;
		};

		it('waits for it, and then the host answers', async () => {
			const booted = await attached();
			let code: string | undefined;
			const asked = codeOf(cancelOf(booted)({})).then((said) => {
				code = said;
			});
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(code).to.equal(undefined);
			await start(booted);
			await asked;
			expect(code).to.equal(REFUSED);
			expect(await codeOf(cancelOf(booted)({}))).to.equal(REFUSED);
		});

		it('is answered by the host in time where the start takes longer than ten seconds', async () => {
			const booted = await attached();
			const real = globalThis.setTimeout;
			const waits: (number | undefined)[] = [];
			globalThis.setTimeout = ((run: () => void, ms?: number) => {
				waits.push(ms);
				return real(run, ms === 10_000 ? 5 : ms);
			}) as typeof setTimeout;
			try {
				expect(await codeOf(cancelOf(booted)({}))).to.equal(
					'ERR_BEIGNET_LN_NOT_READY'
				);
			} finally {
				globalThis.setTimeout = real;
			}
			// The engine gives up after 15 seconds.
			expect(waits).to.include(10_000);
			await start(booted);
		});
	});
});
