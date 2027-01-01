import { EAddressType } from 'beignet';
import { expect } from 'chai';
import { proof } from 'doberge';
import { inFormat } from '../../../tests/unit/joint_format';
import type {
	AssetExtensionClose,
	AssetExtensionCloseCheck,
	AssetExtensionHistory,
	AssetExtensionInfo,
	AssetExtensionOptions
} from '../src/extension';
import { dualRecoveryPrefix } from '../src/lightning-dual-backup';
import { AssetLightningService } from '../src/lightning-service';
import {
	allRows,
	asset,
	boot,
	engineFits,
	features,
	hostStore,
	knownTx,
	newRows,
	plain,
	PRIMARY,
	unnamed,
	viewOf,
	watchFlows,
	type Booted,
	type ChannelRow
} from './extension-harness';
import {
	closing,
	keptClose,
	retainedCloses,
	takenIn
} from './lightning-close-service-fixture';
import { ofFinalWallet } from './lightning-engine-internals';
import { FUNDED_ASSET } from './lightning-fakes';
import { single } from './extension-single';

const ASSET = FUNDED_ASSET.toString('hex');
/** Makes addresses without a server, which the wallet does by itself once it is online. */
interface Addresses {
	addAddresses: (given: object) => Promise<{ isOk: () => boolean }>;
}
const NOW = 1_900_000_000_000;
/** What an engine states whose host closes such a channel together with the other side. */
const CLOSES = 467;
/** A close at 3 sat/vB that pays four outputs, two of them with units. */
const FEE = 684;
/** Where the engine's claims pay to. */
const P2WPKH = Buffer.concat([Buffer.from([0, 20]), Buffer.alloc(20, 7)]);
const P2TR = Buffer.concat([Buffer.from([0x51, 32]), Buffer.alloc(32, 7)]);
/** A payment of three units on its way to this side. */
const htlc = (id: string): object => ({
	id,
	offeredBy: 'peer',
	amountMsat: '355000',
	paymentHash: 'ab'.repeat(32),
	cltvExpiry: 600,
	allocations: [{ assetId: ASSET, units: '3' }]
});

describe('closing a channel together, by @doberge/beignet/extension', function () {
	this.timeout(60000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	let running: Booted[] = [];
	let undo: (() => void)[] = [];
	afterEach(async () => {
		for (const booted of running) await booted.stop();
		for (const step of undo) step();
		running = [];
		undo = [];
	});

	const clock = { ms: NOW };
	beforeEach(() => {
		clock.ms = NOW;
	});
	/** The engine's word on a channel, in its list and beside it. */
	const says = (booted: Booted, channelId: string, state: string): void => {
		const id = Buffer.from(channelId, 'hex');
		Object.assign(
			booted.channels.find((row) => row.channelId.equals(id))!,
			{ state: state === 'NORMAL' ? 'CHANNEL_READY' : state }
		);
		const channel = booted.node.channels.find(({ info }) =>
			info.channelId.equals(id)
		);
		if (channel) channel.info.state = state;
	};
	/** Two nodes that close a channel together, three sats a vbyte by the wallet's. */
	const up = async (
		options: object = {},
		given: Parameters<typeof boot>[1] = {}
	): Promise<Booted> => {
		const booted = await boot(
			{
				role: 'wallet',
				primaryPeer: () => PRIMARY,
				now: () => clock.ms,
				...options
			} as AssetExtensionOptions,
			given
		);
		running.push(booted);
		// A wallet that has been online has addresses of its own.
		const added = await (booted.wallet as unknown as Addresses).addAddresses({
			addressType: EAddressType.p2tr,
			addressAmount: 0,
			changeAddressAmount: 1
		});
		expect(added.isOk()).to.equal(true);
		const { node } = booted;
		node.getLocalFeatures = (): object => features(CLOSES);
		node.getFeeSnapshot = (): { currentSatPerVbyte: number } => ({
			currentSatPerVbyte: 3
		});
		for (const peer of node.peers)
			peer.remoteInit = { features: features(CLOSES) };
		node.closeChannel = (id: unknown, ...more: unknown[]): { ok: boolean } => {
			node.closed.push(['close', id, ...more]);
			says(booted, (id as Buffer).toString('hex'), 'SHUTTING_DOWN');
			return { ok: true };
		};
		await booted.until(
			async () => (await booted.get<AssetExtensionInfo>('/info')).ready
		);
		return booted;
	};
	const check = (
		booted: Booted,
		channelId: string
	): Promise<AssetExtensionCloseCheck> =>
		booted.get<AssetExtensionCloseCheck>(`/close?channelId=${channelId}`);
	const start = (
		booted: Booted,
		channelId: string
	): Promise<AssetExtensionClose> =>
		booted.post<AssetExtensionClose>('/close', { channelId });
	const history = async (
		booted: Booted
	): Promise<AssetExtensionHistory['rows']> =>
		(await booted.get<AssetExtensionHistory>(`/history?unit=${ASSET}`)).rows;
	/** The last row that a pass wrote. No route is asked: that alone would write it. */
	const kept = (booted: Booted): Partial<AssetExtensionClose> => {
		const rows = Object.entries(allRows(booted.rows))
			.filter(([key]) => key.includes('history/'))
			.sort(([a], [b]) => (a < b ? 1 : -1));
		return rows.length
			? (JSON.parse(rows[0][1]) as { row: Partial<AssetExtensionClose> }).row
			: {};
	};
	/** Each write to a row of the history from here on. */
	const written = ({ rows }: Booted): Partial<AssetExtensionClose>[] => {
		const all: Partial<AssetExtensionClose>[] = [];
		const { saveMetadata } = rows;
		rows.saveMetadata = (key: string, value: string): void => {
			if (key.includes('history/'))
				all.push(
					(JSON.parse(value) as { row: Partial<AssetExtensionClose> }).row
				);
			saveMetadata.call(rows, key, value);
		};
		return all;
	};
	/** The host of each module that is started from here on, which nothing hands out. */
	const hosts = (): AssetLightningService[] => {
		const all: AssetLightningService[] = [];
		const { resume } = AssetLightningService.prototype;
		undo.push(() => {
			AssetLightningService.prototype.resume = resume;
		});
		AssetLightningService.prototype.resume = function (): Promise<void> {
			all.push(this);
			return resume.call(this);
		};
		return all;
	};
	/** What the host says of its invoices of the asset, by how each stands. */
	const withInvoices = (...statuses: string[]): void => {
		const { invoices } = AssetLightningService.prototype;
		undo.push(() => {
			AssetLightningService.prototype.invoices = invoices;
		});
		AssetLightningService.prototype.invoices = (): never[] =>
			statuses.map((status, index) => ({
				paymentHash: Buffer.alloc(32, index),
				assetId: Buffer.from(ASSET, 'hex'),
				status
			})) as never[];
	};
	const warned = (booted: Booted): string[] =>
		booted.log
			.filter(({ level }) => level === 'warn')
			.map(({ message }) => message);
	/** A new block, and whatever the module does by it. */
	/** Long enough for a pass to run. */
	const settle = (): Promise<void> =>
		new Promise((resolve) => setTimeout(resolve, 60));
	const block = async (booted: Booted, height: number): Promise<void> => {
		booted.chain.height = height;
		booted.node.emit('block:processed', height);
		await settle();
	};
	const waiting = (
		channelId: string,
		more: Partial<AssetExtensionClose> = {}
	): AssetExtensionClose => ({
		channelId,
		phase: 'waiting',
		assetId: ASSET,
		units: '600',
		sats: null,
		feeSats: null,
		txid: null,
		confirmations: null,
		needed: 7,
		reason: null,
		since: more.reason ? NOW : null,
		at: NOW,
		now: NOW,
		...more
	});
	/** Both have signed: the wallet's node has the transaction, and its host the proofs. */
	const bothSign = (
		booted: Booted,
		channelId: string,
		values: readonly bigint[] = [330n, 330n, 8_986n, 9_670n],
		seed = 1
	): { txid: string; attempt: string } => {
		const close = closing(values, seed);
		const attempt = keptClose(hostStore(booted.rows), channelId, close, {
			seed
		});
		says(booted, channelId, 'CLOSED');
		const tx = proof.decodeTx(Buffer.from(close.transaction, 'base64'));
		return { txid: knownTx(tx), attempt };
	};

	describe('GET /close', () => {
		const NOTHING = {
			can: false,
			reason: 'NO_CHANNEL',
			gets: null,
			feeSats: null,
			warnings: [],
			close: null,
			now: NOW
		};

		it('says what comes back, and what the side that opened the channel pays for it', async () => {
			for (const [given, gets, feeSats] of [
				[
					{},
					{ sats: 10_000 - 330 - FEE, units: '600', withUnitsSats: 330 },
					FEE
				],
				[
					{ theirs: true },
					{ sats: 9_670, units: '600', withUnitsSats: 330 },
					0
				],
				// The other side alone has units: one output less, and all the
				// bitcoin of this one in its own.
				[
					{ units: [0n, 1000n] },
					{ sats: 10_000 - 555, units: '0', withUnitsSats: 0 },
					555
				],
				[
					{ units: [0n, 1000n], theirs: true },
					{ sats: 10_000, units: '0', withUnitsSats: 0 },
					0
				],
				// Too little for an output of its own lies with the units.
				[
					{ msat: [600_999n, 10_000_000n], theirs: true },
					{ sats: 0, units: '600', withUnitsSats: 600 },
					0
				],
				// The side that opened it lifts the other's units to 330 sats.
				[
					{ msat: [10_000_000n, 100_000n] },
					{
						sats: 10_000 - 330 - 591 - 230,
						units: '600',
						withUnitsSats: 330
					},
					591 + 230
				],
				// And of its own to 330 sats, by the other one that opened it.
				[
					{ msat: [100_000n, 10_000_000n], theirs: true },
					{ sats: 0, units: '600', withUnitsSats: 330 },
					0
				],
				[
					{ units: [0n, 1000n], msat: [99_000n, 10_000_000n], theirs: true },
					{ sats: 0, units: '0', withUnitsSats: 0 },
					99
				]
			] as const) {
				const booted = await up();
				const channelId = asset(
					booted,
					2,
					given as Parameters<typeof asset>[2]
				);
				expect(await check(booted, channelId)).to.deep.equal({
					can: true,
					reason: null,
					gets: { assetId: ASSET, ...gets },
					feeSats,
					warnings: gets.units === '0' ? [] : [{ code: 'UNITS_ON_CHAIN' }],
					close: null,
					now: NOW
				});
				expect(booted.node.closed).to.deep.equal([]);
			}
		});

		it('goes by the feerate the node closes at, also before its first estimate, and never below the least or above the most', async () => {
			const booted = await up();
			const channelId = asset(booted, 2, { msat: [200_000_000n, 1_000_000n] });
			const paid = async (rate?: number): Promise<number | null> => {
				booted.node.getFeeSnapshot = (): {
					currentSatPerVbyte: number;
				} | null => (rate === undefined ? null : { currentSatPerVbyte: rate });
				return (await check(booted, channelId)).feeSats;
			};
			expect(await paid()).to.equal(912);
			expect(await paid(0.1)).to.equal(231);
			expect(await paid(4)).to.equal(912);
			expect(await paid(20)).to.equal(4_560);
			expect(await paid(20.001)).to.equal(4_561);
			expect(await paid(4_000)).to.equal(91_200);
			delete booted.node.getFeeSnapshot;
			expect((await check(booted, channelId)).feeSats).to.equal(912);
		});

		it('names what else a close does, and lets it stand in the way of nothing', async () => {
			const booted = await up();
			const channelId = asset(booted, 2, {
				htlcs: [htlc('0'), htlc('1')] as never
			});
			const [{ state: engine }] = booted.node.channels;
			for (const id of [0n, 1n])
				(engine.htlcs as Map<string, object>).set(`received-${id}`, {
					id,
					direction: 'received',
					paymentHash: Buffer.alloc(32, 0xab),
					amountMsat: 355_000n
				});
			withInvoices('open', 'paid', 'open', 'expired');
			expect(await check(booted, channelId)).to.deep.include({
				can: true,
				reason: null,
				warnings: [
					{ code: 'UNITS_ON_CHAIN' },
					{ code: 'UNPAID_INVOICES', count: 2 },
					{ code: 'PAYMENTS_UNDER_WAY', count: 2 }
				]
			});
			expect(await start(booted, channelId)).to.deep.equal(
				waiting(channelId, { reason: 'PAYMENTS_UNDER_WAY' })
			);
		});

		it('warns where the fee of now is more than the opener has, and counts by the least there is', async () => {
			const booted = await up();
			const channelId = asset(booted, 2, {
				units: [0n, 1000n],
				msat: [400_000n, 10_000_000n]
			});
			expect(await check(booted, channelId)).to.deep.include({
				can: true,
				gets: { sats: 0, assetId: ASSET, units: '0', withUnitsSats: 0 },
				feeSats: 400,
				warnings: [{ code: 'CLOSE_FEE_SHORT' }]
			});
		});

		it('leaves it to the payments under way, where the opener has not even the least without them', async () => {
			const booted = await up();
			const channelId = asset(booted, 2, {
				units: [0n, 1000n],
				msat: [50_000n, 10_000_000n]
			});
			expect(await check(booted, channelId)).to.include({
				can: false,
				reason: 'CLOSE_FEE_SHORT'
			});
			Object.assign(booted.node.channels[0].info, { undelivered: true });
			expect(await check(booted, channelId)).to.deep.include({
				can: true,
				reason: null,
				gets: null,
				feeSats: null,
				warnings: [{ code: 'CLOSE_FEE_SHORT' }]
			});
			expect(await start(booted, channelId)).to.include({
				phase: 'waiting',
				reason: 'PAYMENTS_UNDER_WAY'
			});
		});

		it('has nothing to say of a bitcoin channel, of one it does not know, or of one that was over before anybody asked', async () => {
			const booted = await up();
			for (const channelId of [
				plain(booted, 1),
				plain(booted, 4, { peerPubkey: '02' + 'cc'.repeat(32) }),
				'0f'.repeat(32),
				asset(booted, 3, {
					units: [0n, 1000n],
					info: { state: 'FORCE_CLOSED', closeRecovered: true },
					row: { state: 'FORCE_CLOSED' }
				})
			]) {
				expect(await check(booted, channelId)).to.deep.equal(NOTHING);
				expect(await booted.refused('/close', { channelId })).to.deep.include({
					code: 'NO_CHANNEL',
					details: { started: false }
				});
			}
			for (const channelId of ['', 'ab', 7, undefined])
				expect(await booted.refused('/close', { channelId })).to.include({
					code: 'INVALID_PARAMS'
				});
			expect(await booted.refused('/close')).to.include({
				code: 'INVALID_PARAMS'
			});
		});
	});

	describe('what stands in its way', () => {
		type Given = Parameters<typeof asset>[2];
		const ATTEMPT = '5b'.repeat(32);
		const table: [
			string,
			string,
			Given,
			((booted: Booted, channelId: string) => void)?
		][] = [
			[
				'the other side away',
				'PEER_UNREACHABLE',
				{},
				(booted): void => void booted.node.peers.splice(0)
			],
			[
				'a switch under way',
				'SWITCH_IN_PROGRESS',
				{
					row: {
						conversion: {
							state: 'released',
							attempt: ATTEMPT,
							direction: 'to-plain',
							candidateTxid: '7d'.repeat(32)
						}
					}
				}
			],
			[
				'a switch that holds the channel',
				'CHANNEL_HELD',
				{ row: { conversion: { state: 'adopted', held: true } } }
			],
			[
				'a channel that has failed',
				'CHANNEL_FAILED',
				{ info: { state: 'ERRORED' }, row: { state: 'ERRORED' } }
			],
			[
				'the two still agreeing where they are',
				'CHANNEL_SETTLING',
				{ info: { state: 'AWAITING_REESTABLISH' } }
			],
			[
				'an engine of its own that does not do it',
				'CLOSE_NOT_OFFERED',
				{},
				(booted): void => {
					booted.node.getLocalFeatures = (): object => features(463);
				}
			],
			[
				'the other side not doing it',
				'CLOSE_NOT_OFFERED',
				{},
				(booted): void => {
					booted.node.peers[0].remoteInit = { features: features(463) };
				}
			],
			[
				'the other side saying nothing of itself',
				'CLOSE_NOT_OFFERED',
				{},
				(booted): void => {
					booted.node.peers[0].remoteInit = {};
				}
			],
			[
				'a wallet that was restored',
				'CLOSE_NOT_OFFERED',
				{},
				(booted): void =>
					hostStore(booted.rows).transaction((tx) => {
						tx.put('tap/channel/v1/restored', '1');
						tx.put(dualRecoveryPrefix + 'x', '{}');
					})
			],
			[
				'an opener without the least fee',
				'CLOSE_FEE_SHORT',
				{ msat: [300_000n, 10_000_000n] }
			],
			[
				'an opener without it on the other side',
				'CLOSE_FEE_SHORT',
				{ msat: [10_000_000n, 300_000n], theirs: true }
			],
			['a ledger that does not read', 'RECORDS_UNREADABLE', { units: null }],
			[
				'too many closes that never came to an end',
				'RECORDS_UNREADABLE',
				{},
				(booted, channelId): void =>
					retainedCloses(
						{ store: hostStore(booted.rows) } as never,
						channelId,
						16
					)
			]
		];
		for (const [name, code, given, change] of table)
			it(`${name}: ${code}, and nothing has begun`, async () => {
				const booted = await up();
				const channelId = asset(booted, 2, given);
				change?.(booted, channelId);
				const before = allRows(booted.rows);
				const said = await check(booted, channelId);
				expect(said).to.include({ can: false, reason: code, close: null });
				expect(said.warnings).to.deep.equal([]);
				expect(await booted.refused('/close', { channelId })).to.deep.include({
					code,
					details: { started: false }
				});
				expect(booted.node.closed).to.deep.equal([]);
				expect(allRows(booted.rows)).to.deep.equal(before);
				expect((await single(booted)).close).to.equal(null);
				// Which record it is only the log says.
				expect(warned(booted).length > 0).to.equal(
					code === 'RECORDS_UNREADABLE'
				);
			});

		it('a switch of a bitcoin channel too, which nobody closes until it is over', async () => {
			const booted = await up();
			const channelId = plain(booted, 1, {
				state: 'ERRORED',
				conversion: {
					state: 'released',
					attempt: ATTEMPT,
					direction: 'to-asset'
				}
			});
			const held = plain(booted, 2, {
				state: 'ERRORED',
				conversion: { state: 'adopted', held: true }
			});
			for (const [id, reason] of [
				[channelId, 'SWITCH_IN_PROGRESS'],
				[held, 'CHANNEL_HELD']
			]) {
				expect(await check(booted, id)).to.deep.include({
					can: false,
					reason,
					gets: null,
					feeSats: null,
					warnings: [],
					close: null
				});
				expect(
					await booted.refused('/close', { channelId: id })
				).to.deep.include({ code: reason, details: { started: false } });
			}
			// Over again, it is the daemon's to close.
			Object.assign(booted.channels[0], {
				state: 'NORMAL',
				conversion: undefined
			});
			expect((await check(booted, channelId)).reason).to.equal('NO_CHANNEL');
		});

		it('the engine, after the check: the channel goes on, and nothing is on record', async () => {
			const booted = await up();
			const channelId = asset(booted, 2);
			booted.node.closeChannel = (): never =>
				({ ok: false, error: 'a splice is in flight' }) as never;
			const before = allRows(booted.rows);
			expect(await booted.refused('/close', { channelId })).to.deep.include({
				code: 'CHANNEL_SETTLING',
				details: { started: false }
			});
			expect(allRows(booted.rows)).to.deep.equal(before);
			expect(await single(booted)).to.deep.include({
				send: { maxUnits: '600', reason: null },
				close: null
			});
			// The way is open once it is over.
			booted.node.closeChannel = (): { ok: boolean } => {
				says(booted, channelId, 'SHUTTING_DOWN');
				return { ok: true };
			};
			expect(await start(booted, channelId)).to.deep.equal(waiting(channelId));
		});

		it('a wallet with no key for the address it is paid at', async () => {
			const booted = await up();
			const channelId = asset(booted, 2);
			const { wallet } = booted as unknown as {
				wallet: { getChangeAddress: () => Promise<unknown> };
			};
			wallet.getChangeAddress = async (): Promise<never> => {
				throw new Error('no address');
			};
			expect(await booted.refused('/close', { channelId })).to.deep.include({
				code: 'WALLET_ERROR',
				details: { started: false }
			});
			expect(booted.node.closed).to.deep.equal([]);
			expect(warned(booted).join()).to.include('no address');
		});
	});

	describe('POST /close', () => {
		it('asks the engine once, however often it is asked for, and says how it stands', async () => {
			const booted = await up();
			const channelId = asset(booted, 2);
			const answers = await Promise.all([
				start(booted, channelId),
				start(booted, channelId.toUpperCase())
			]);
			answers.push(await start(booted, channelId));
			for (const answer of answers)
				expect(answer).to.deep.equal(waiting(channelId));
			expect(booted.node.closed.map(([kind]) => kind)).to.deep.equal(['close']);
			expect((await single(booted)).close).to.deep.equal(waiting(channelId));
			// What comes back is told meanwhile, and nothing more can begin.
			expect(await check(booted, channelId)).to.deep.equal({
				can: false,
				reason: 'CHANNEL_CLOSING',
				gets: {
					sats: 10_000 - 330 - FEE,
					assetId: ASSET,
					units: '600',
					withUnitsSats: 330
				},
				feeSats: FEE,
				warnings: [],
				close: waiting(channelId),
				now: NOW
			});
			const { channelId: _channel, now: _now, ...row } = waiting(channelId);
			expect(await history(booted)).to.deep.equal([
				{
					...row,
					kind: 'close',
					id: channelId,
					updatedAt: NOW,
					unit: unnamed(ASSET)
				}
			]);
			await booted.until(() =>
				booted.events.some(({ name }) => name === 'assets:state')
			);
		});

		it("closes a channel whatever it holds, by mainnet's rules too, for a wallet and for its primary", () =>
			inFormat('newer', async () => {
				for (const options of [
					{},
					{
						role: 'primary',
						primaryPeer: undefined,
						price: () => ({ unitsPerBitcoin: 100_000_000, time: NOW })
					}
				]) {
					const booted = await up(options, { mainnetRules: true });
					// Each side has more than all the wallets of a primary may.
					const units: [bigint, bigint] = [3_000_000n, 3_000_000n];
					const channelId = asset(booted, 2, { units });
					expect(await check(booted, channelId)).to.include({ can: true });
					expect(await start(booted, channelId)).to.deep.equal(
						waiting(channelId, { units: '3000000' })
					);
				}
			}));

		it("goes by the engine's record, where its answer is lost", async () => {
			const booted = await up();
			const channelId = asset(booted, 2);
			booted.node.closeChannel = (): never => {
				says(booted, channelId, 'SHUTTING_DOWN');
				throw new Error('nobody hears this');
			};
			expect(await start(booted, channelId)).to.deep.equal(waiting(channelId));
		});

		it('is there after a daemon that ended before the module had written anything', async () => {
			const booted = await up();
			const channelId = asset(booted, 2);
			says(booted, channelId, 'SHUTTING_DOWN');
			clock.ms += 5_000;
			await booted.rebuild();
			await booted.until(async () => (await history(booted)).length === 1);
			expect((await single(booted)).close).to.deep.equal(
				waiting(channelId, { at: clock.ms, now: clock.ms })
			);
			expect(await start(booted, channelId)).to.include({ phase: 'waiting' });
			expect(booted.node.closed).to.deep.equal([]);
		});

		it('is written down where an app sees it first, which asks for the other side then', async () => {
			const asked: string[] = [];
			const booted = await up({
				reconnect: async (peer: string) => void asked.push(peer)
			});
			const channelId = asset(booted, 2);
			await settle();
			booted.node.peers.splice(0);
			says(booted, channelId, 'SHUTTING_DOWN');
			expect((await single(booted)).close).to.deep.equal(
				waiting(channelId, { reason: 'PEER_UNREACHABLE' })
			);
			await booted.until(() => asked.length > 0);
		});

		it('says what it waits for, and asks for the other side', async () => {
			const asked: string[] = [];
			const booted = await up({
				reconnect: async (peer: string) => void asked.push(peer)
			});
			const channelId = asset(booted, 2);
			await start(booted, channelId);
			const reason = async (): Promise<unknown> =>
				(await single(booted)).close?.reason;
			expect(await reason()).to.equal(null);
			expect(asked).to.deep.equal([]);
			const [peer] = booted.node.peers.splice(0);
			expect(await reason()).to.equal('PEER_UNREACHABLE');
			await booted.until(() => asked.length > 0);
			expect(new Set(asked)).to.deep.equal(new Set([PRIMARY]));
			booted.node.peers.push(peer);
			expect(await reason()).to.equal(null);
			const { info } = booted.node.channels[0];
			for (const under of ['outbox', 'undelivered', 'roundInProgress']) {
				Object.assign(info, { [under]: true });
				expect(await reason(), under).to.equal('PAYMENTS_UNDER_WAY');
				Object.assign(info, { [under]: undefined });
			}
			// Not enough by the feerate of now, by the least there is, and at all.
			for (const msat of [800_000n, 500_000n, 100_000n]) {
				info.localBalanceMsat = msat;
				info.remoteBalanceMsat = 20_000_000n - msat;
				expect(await reason(), String(msat)).to.equal('CLOSE_FEE_SHORT');
			}
			info.localBalanceMsat = 10_000_000n;
			info.remoteBalanceMsat = 10_000_000n;
			peer.remoteInit = { features: features(463) };
			expect(await reason()).to.equal('CLOSE_NOT_OFFERED');
			await block(booted, 122);
			expect((await history(booted))[0]).to.include({
				phase: 'waiting',
				reason: 'CLOSE_NOT_OFFERED'
			});
			// Once both have signed, the other side is not needed any more.
			bothSign(booted, channelId);
			booted.node.peers.splice(0);
			asked.splice(0);
			await block(booted, 123);
			await block(booted, 124);
			expect(kept(booted).phase).to.equal('confirming');
			expect(asked).to.deep.equal([]);
		});
	});

	describe('once both have signed', () => {
		it('counts its blocks, says exactly what comes back, and is done when all of it is the wallet\u{2019}s', async () => {
			const booted = await up();
			const channelId = asset(booted, 2);
			await start(booted, channelId);
			const { txid, attempt } = bothSign(booted, channelId);
			const said = (more: Partial<AssetExtensionClose>): AssetExtensionClose =>
				waiting(channelId, {
					phase: 'confirming',
					sats: 8_986,
					feeSats: FEE,
					txid,
					...more
				});
			// The other side is not needed any more.
			booted.node.peers.splice(0);
			expect((await single(booted)).close).to.deep.equal(said({}));
			booted.chain.blocks = {};
			await block(booted, 121);
			expect((await single(booted)).close).to.deep.equal(
				said({ confirmations: 0 })
			);
			booted.chain.blocks[txid] = 122;
			await block(booted, 122);
			expect((await single(booted)).close).to.deep.equal(
				said({ confirmations: 1 })
			);
			// Its block is gone, and comes back later.
			booted.chain.blocks[txid] = 0;
			await block(booted, 123);
			expect((await single(booted)).close).to.deep.equal(
				said({ confirmations: 0 })
			);
			booted.chain.blocks[txid] = 124;
			await block(booted, 128);
			expect((await single(booted)).close).to.deep.equal(
				said({ confirmations: 5 })
			);
			booted.chain.blocks[txid] = 0;
			await block(booted, 129);
			expect((await single(booted)).close).to.deep.equal(
				said({ confirmations: 0 })
			);
			booted.chain.blocks[txid] = 130;
			await block(booted, 135);
			expect((await single(booted)).close).to.deep.equal(
				said({ confirmations: 6 })
			);
			// The engine names it to the host with the sixth block above its own.
			for (const height of [136, 137]) {
				await block(booted, height);
				expect(await single(booted)).to.deep.include({
					channel: { channelId, state: 'closing', held: false, closing: true },
					othersClosing: 0,
					close: said({ confirmations: 7 })
				});
			}
			takenIn(hostStore(booted.rows), channelId, attempt, txid);
			await block(booted, 138);
			const over = said({ phase: 'done', confirmations: 7 });
			expect(await single(booted)).to.deep.include({
				unit: null,
				channel: null,
				othersClosing: 0,
				close: null
			});
			expect(await check(booted, channelId)).to.deep.include({
				can: false,
				reason: 'CHANNEL_CLOSING',
				gets: null,
				close: over
			});
			// For good, whatever becomes of the last blocks.
			hostStore(booted.rows).transaction((tx) => {
				for (const key of tx.keys('dual-close/v1/import/')) tx.remove(key);
			});
			await block(booted, 139);
			expect(await start(booted, channelId)).to.deep.equal(over);
			expect((await single(booted)).channel).to.equal(null);
			expect(booted.node.closed).to.have.length(1);
		});

		it('keeps the blocks it has while the chain server fails, which is a fault', async () => {
			const booted = await up();
			const channelId = asset(booted, 2);
			await start(booted, channelId);
			const { txid } = bothSign(booted, channelId);
			booted.chain.blocks = { [txid]: 121 };
			await block(booted, 122);
			expect(kept(booted)).to.include({ confirmations: 2 });
			const failing = async (): Promise<string[]> =>
				(await booted.get<AssetExtensionInfo>('/info')).failing.map(
					({ step }) => step
				);
			// It has the tip, and not the transaction that it had in a block.
			booted.chain.blocks = {};
			await block(booted, 123);
			expect(await failing()).to.deep.equal(['close']);
			expect(kept(booted)).to.include({ confirmations: 2 });
			booted.chain.blocks = { [txid]: 121 };
			booted.chain.down = true;
			await block(booted, 124);
			expect(await failing()).to.include('close');
			expect(kept(booted)).to.include({ confirmations: 2 });
			booted.chain.down = false;
			await block(booted, 124);
			expect(await failing()).to.deep.equal([]);
			expect(kept(booted)).to.include({ confirmations: 4 });
		});

		it('sees it by itself, soon, though nobody tells it and no block comes', async () => {
			const booted = await up();
			const channelId = asset(booted, 2);
			await start(booted, channelId);
			await block(booted, 121);
			expect(kept(booted).phase).to.equal('waiting');
			const { txid, attempt } = bothSign(booted, channelId);
			let begun = Date.now();
			await booted.until(() => kept(booted).phase === 'confirming', 'the row');
			expect(Date.now() - begun).to.be.lessThan(3_000);
			// The host has it a moment after its last block.
			booted.chain.blocks = { [txid]: 121 };
			await block(booted, 127);
			expect(kept(booted)).to.include({
				phase: 'confirming',
				confirmations: 7
			});
			takenIn(hostStore(booted.rows), channelId, attempt, txid);
			begun = Date.now();
			await booted.until(() => kept(booted).phase === 'done', 'its end');
			expect(Date.now() - begun).to.be.lessThan(3_000);
		});

		it('counts its blocks soon, too, where a route is the first to see it', async () => {
			const booted = await up({ role: 'primary', primaryPeer: undefined });
			const channelId = asset(booted, 2);
			booted.chain.blocks = {};
			await block(booted, 121);
			const flows = watchFlows();
			undo.push(flows.undo);
			/** Whether a pass has run since this was asked last. */
			const passed = async (): Promise<boolean> => {
				await settle();
				return flows.calls.splice(0).includes('lightning');
			};
			const first = async (
				phase: string,
				counted: number | null
			): Promise<void> => {
				expect((await check(booted, channelId)).close).to.deep.include({
					phase,
					confirmations: null
				});
				const begun = Date.now();
				await booted.until(
					() => kept(booted).confirmations === counted,
					'its blocks'
				);
				expect(Date.now() - begun).to.be.lessThan(3_000);
			};
			// The other side begins it, and nobody tells of that.
			says(booted, channelId, 'SHUTTING_DOWN');
			await first('waiting', null);
			expect(await passed()).to.equal(true);
			// It has waited for so long that the next pass is a minute away.
			clock.ms += 120_000;
			await block(booted, 122);
			bothSign(booted, channelId);
			await first('confirming', 0);
			expect(await passed()).to.equal(true);
			// What it knows already asks for nothing.
			for (let i = 0; i < 3; i++) await check(booted, channelId);
			expect(await passed()).to.equal(false);
			says(booted, channelId, 'FORCE_CLOSED');
			await check(booted, channelId);
			expect(await passed()).to.equal(true);
		});

		it('sees it at once where the host says that something of the channel has changed', async () => {
			const services = hosts();
			const booted = await up();
			const channelId = asset(booted, 2);
			await start(booted, channelId);
			// Nothing has changed for a while, so nobody looks before the next block.
			clock.ms += 120_000;
			await block(booted, 121);
			const { onEvent } = (
				services[0] as unknown as {
					options: { onEvent(event: object): void };
				}
			).options;
			const { txid, attempt } = bothSign(booted, channelId);
			expect(kept(booted).phase).to.equal('waiting');
			onEvent({ type: 'channel', pendingChannelId: Buffer.alloc(32, 9) });
			await booted.until(() => kept(booted).phase === 'confirming', 'the row');
			takenIn(hostStore(booted.rows), channelId, attempt, txid);
			clock.ms += 120_000;
			onEvent({
				type: 'recovery',
				channelId: Buffer.from(channelId, 'hex'),
				status: 'complete'
			});
			await booted.until(() => kept(booted).phase === 'done', 'its end');
		});

		it('leaves alone what has moved on while the chain was asked for its blocks', async () => {
			const booted = await up();
			const channelId = asset(booted, 2);
			await start(booted, channelId);
			const { txid } = bothSign(booted, channelId);
			booted.chain.blocks = { [txid]: 121 };
			await block(booted, 121);
			expect(kept(booted)).to.include({ confirmations: 1 });
			const { wallet } = booted;
			const { fetchTransactionDetails } = wallet;
			let asked = false;
			let answer = (): void => undefined;
			const late = new Promise<void>((resolve) => {
				answer = resolve;
			});
			wallet.fetchTransactionDetails = async (
				...given
			): ReturnType<typeof fetchTransactionDetails> => {
				asked = true;
				await late;
				return fetchTransactionDetails(...given);
			};
			await block(booted, 122);
			expect(asked).to.equal(true);
			says(booted, channelId, 'FORCE_CLOSED');
			// This route writes it down.
			expect((await check(booted, channelId)).close).to.include({
				phase: 'forced'
			});
			const all = written(booted);
			answer();
			await block(booted, 123);
			for (const row of [...all, kept(booted)])
				expect(row).to.include({
					phase: 'forced',
					sats: 10_000,
					confirmations: null
				});
		});

		it('tells of one that the other side began, or the daemon, from its first sight', async () => {
			const booted = await up();
			const channelId = asset(booted, 2, { theirs: true });
			await block(booted, 121);
			expect(await history(booted)).to.deep.equal([]);
			says(booted, channelId, 'NEGOTIATING_CLOSING');
			clock.ms += 7_000;
			await block(booted, 122);
			expect((await single(booted)).close).to.deep.equal(
				waiting(channelId, { at: clock.ms, now: clock.ms })
			);
			bothSign(booted, channelId, [330n, 330n, 8_986n, 9_670n]);
			expect((await single(booted)).close).to.include({
				phase: 'confirming',
				sats: 9_670,
				feeSats: 0,
				at: clock.ms
			});
		});

		it('is about the one that is in a block, where the two signed several', async () => {
			const booted = await up();
			const channelId = asset(booted, 2);
			await start(booted, channelId);
			const first = bothSign(booted, channelId);
			const second = bothSign(
				booted,
				channelId,
				[330n, 330n, 8_302n, 9_670n],
				2
			);
			booted.chain.blocks = {};
			await block(booted, 121);
			const none = { txid: null, sats: null, feeSats: null };
			expect((await single(booted)).close).to.include({
				phase: 'confirming',
				...none
			});
			booted.chain.blocks[second.txid] = 122;
			await block(booted, 122);
			expect(kept(booted)).to.include({ txid: second.txid, sats: 8_302 });
			expect((await single(booted)).close).to.include({
				txid: second.txid,
				sats: 8_302,
				feeSats: 2 * FEE,
				confirmations: 1
			});
			// The other one takes its place.
			booted.chain.blocks[second.txid] = 0;
			await block(booted, 123);
			expect(kept(booted)).to.include({ txid: second.txid, confirmations: 0 });
			expect(await booted.get('/info')).to.deep.include({ failing: [] });
			booted.chain.blocks[first.txid] = 124;
			await block(booted, 124);
			expect((await single(booted)).close).to.include({
				txid: first.txid,
				sats: 8_986,
				feeSats: FEE,
				confirmations: 1
			});
			takenIn(hostStore(booted.rows), channelId, second.attempt, second.txid);
			await block(booted, 130);
			expect((await check(booted, channelId)).close).to.include({
				phase: 'done',
				txid: second.txid,
				sats: 8_302,
				confirmations: 7
			});
		});

		it('gives a side without units its bitcoin, whichever of the two it is, until the host has it', async () => {
			for (const [given, values, sats, feeSats] of [
				// It opened the channel, and pays the fee.
				[{}, [330n, 9_445n, 9_670n], 9_445, 555],
				[{ theirs: true }, [330n, 9_115n, 10_000n], 10_000, 0],
				// The other one, which opened it, has none left beside its units.
				[
					{ theirs: true, msat: [10_000_000n, 700_000n] },
					[330n, 10_000n],
					10_000,
					0
				],
				// Too little for an output, so it goes to the fee.
				[{ theirs: true, msat: [99_000n, 10_000_000n] }, [330n, 9_115n], 0, 99],
				// Too little for a claim alone, which this close does without.
				[
					{
						theirs: true,
						msat: [1_000_000n, 10_000_000n],
						row: { feeratePerKw: 1_000 }
					},
					[330n, 9_115n, 1_000n],
					1_000,
					0
				]
			] as const) {
				const booted = await up();
				booted.node.getSweepDestinationScript = (): Buffer => P2WPKH;
				const channelId = asset(booted, 2, {
					units: [0n, 1000n],
					...given
				} as Parameters<typeof asset>[2]);
				await start(booted, channelId);
				const { txid, attempt } = bothSign(booted, channelId, values);
				booted.chain.blocks = { [txid]: 121 };
				await block(booted, 127);
				const said = { units: '0', sats, feeSats, txid, confirmations: 7 };
				expect((await single(booted)).close).to.include({
					phase: 'confirming',
					...said
				});
				takenIn(hostStore(booted.rows), channelId, attempt, txid);
				await block(booted, 128);
				expect((await single(booted)).channel).to.equal(null);
				expect((await history(booted))[0]).to.include({
					phase: 'done',
					...said
				});
			}
		});

		it('is told of afterwards too, where it was over before anybody looked', async () => {
			const booted = await up();
			const channelId = asset(booted, 2);
			const { txid, attempt } = bothSign(booted, channelId);
			takenIn(hostStore(booted.rows), channelId, attempt, txid);
			await block(booted, 121);
			expect(kept(booted)).to.include({
				phase: 'done',
				units: '600',
				sats: 8_986,
				feeSats: FEE,
				txid,
				confirmations: 7
			});
			expect(await single(booted)).to.include({ channel: null, close: null });
			await block(booted, 122);
			expect(await history(booted)).to.have.length(1);
		});

		it('leaves out what does not read, says the rest, and the log says why', async () => {
			for (const over of [false, true]) {
				const booted = await up();
				const channelId = asset(booted, 2);
				await start(booted, channelId);
				says(booted, channelId, 'CLOSED');
				expect((await single(booted)).close).to.include({
					phase: 'confirming',
					units: '600',
					sats: null,
					txid: null
				});
				expect(warned(booted)).to.deep.equal([]);
				const { txid, attempt } = bothSign(booted, channelId);
				const store = hostStore(booted.rows);
				store.transaction((tx) =>
					tx.put(`dual-close/v1/part/${attempt}/final`, '{')
				);
				if (over) takenIn(store, channelId, attempt, txid);
				await block(booted, 121);
				expect(kept(booted)).to.include({
					phase: over ? 'done' : 'confirming',
					units: '600',
					sats: null
				});
				expect(warned(booted)).to.not.deep.equal([]);
			}
		});
	});

	it('is looked at again in a minute while the other side or a block is waited for, and not after that', async () => {
		const real = globalThis.setTimeout;
		undo.push(() => {
			globalThis.setTimeout = real;
		});
		let minutes = 0;
		globalThis.setTimeout = ((run: () => void, ms?: number) => {
			if (ms === 60_000) minutes++;
			return real(run, ms);
		}) as typeof setTimeout;
		const booted = await up();
		const channelId = asset(booted, 2);
		let height = 121;
		const looksAgain = async (): Promise<boolean> => {
			await block(booted, height++);
			minutes = 0;
			await block(booted, height++);
			return minutes > 0;
		};
		expect(await looksAgain()).to.equal(false);
		await start(booted, channelId);
		expect(await looksAgain()).to.equal(true);
		// So an app that can connect the other side is asked again.
		booted.node.peers.splice(0);
		expect(await looksAgain()).to.equal(true);
		booted.chain.blocks = {};
		const { txid, attempt } = bothSign(booted, channelId);
		expect(await looksAgain()).to.equal(true);
		takenIn(hostStore(booted.rows), channelId, attempt, txid);
		expect(await looksAgain()).to.equal(false);
		expect(kept(booted)).to.include({ phase: 'done' });
	});

	describe('closed by one side alone', () => {
		const forced = (
			channelId: string,
			more: Partial<AssetExtensionClose> = {}
		): AssetExtensionClose =>
			waiting(channelId, { phase: 'forced', sats: 10_000, ...more });

		it('says so of one that nobody asked to close, until all of it is back', async () => {
			const booted = await up();
			const channelId = asset(booted, 2, { units: [0n, 1000n] });
			says(booted, channelId, 'FORCE_CLOSED');
			await block(booted, 121);
			expect((await single(booted)).close).to.deep.equal(
				forced(channelId, { units: '0' })
			);
			await block(booted, 122);
			expect((await history(booted))[0]).to.include({ phase: 'forced' });
			let payoutSpent = false;
			booted.node.getChannelManager = (): object => ({
				assetOpeningCollateral: (): object => ({ funded: true, payoutSpent })
			});
			expect((await single(booted)).channel).to.include({ closing: true });
			payoutSpent = true;
			await block(booted, 123);
			expect((await single(booted)).channel).to.equal(null);
			expect((await history(booted))[0]).to.include({
				phase: 'done',
				sats: 10_000,
				txid: null,
				confirmations: null
			});
			// A restart has no word of the engine's on it at first.
			payoutSpent = false;
			await booted.rebuild();
			expect((await single(booted)).channel).to.equal(null);
			expect((await history(booted)).length).to.equal(1);
		});

		it('says so of one that was closing together, before and after both had signed', async () => {
			for (const signed of [false, true]) {
				const booted = await up();
				const channelId = asset(booted, 2);
				await start(booted, channelId);
				if (signed) {
					bothSign(booted, channelId);
					await block(booted, 121);
					expect((await history(booted))[0]).to.include({
						phase: 'confirming',
						sats: 8_986
					});
				}
				says(booted, channelId, 'FORCE_CLOSED');
				await block(booted, 122);
				expect((await single(booted)).close).to.deep.equal(forced(channelId));
				expect(await start(booted, channelId)).to.deep.equal(forced(channelId));
				Object.assign(booted.node.channels[0].info, { closeRecovered: true });
				await block(booted, 123);
				expect((await history(booted))[0]).to.include({ phase: 'done' });
				expect(await single(booted)).to.include({ channel: null, close: null });
				// The one close that anybody asked for was one of both sides.
				expect(booted.node.closed.map(([kind]) => kind)).to.deep.equal([
					'close'
				]);
			}
		});

		it('is over with the units of a side that has some, since its bitcoin lies with them, though the engine says nothing yet', async () => {
			const booted = await up();
			const channelId = asset(booted, 2);
			says(booted, channelId, 'FORCE_CLOSED');
			await block(booted, 121);
			expect(kept(booted)).to.include({ phase: 'forced' });
			hostStore(booted.rows).transaction((tx) =>
				tx.put(
					`tap/recovery/v1/job/${channelId}/${'5a'.repeat(32)}`,
					JSON.stringify({ version: 1, status: 'complete', outputs: [] })
				)
			);
			await block(booted, 122);
			expect(kept(booted)).to.include({
				phase: 'done',
				units: '600',
				sats: 10_000
			});
			expect(await single(booted)).to.include({ channel: null, close: null });
		});

		/** Closed alone, with no units at this side and `sats` of bitcoin, and what the wallet says of it at once. */
		const rest = async (
			booted: Booted,
			seed: number,
			sats: number,
			given: Parameters<typeof asset>[2] = {}
		): Promise<Partial<AssetExtensionClose>> => {
			const channelId = asset(booted, seed, {
				units: [0n, 1000n],
				msat: [BigInt(sats) * 1000n, 90_000_000n],
				row: { feeratePerKw: 1_000 },
				...given
			});
			says(booted, channelId, 'FORCE_CLOSED');
			await block(booted, 120 + seed);
			const { phase, sats: back } = (await check(booted, channelId)).close!;
			const shown = await single(booted);
			expect(shown.othersClosing + (shown.channel ? 1 : 0)).to.equal(
				phase === 'done' ? 0 : 1
			);
			booted.channels.splice(0);
			booted.node.channels.splice(0);
			return { phase, sats: back };
		};
		it('is over at once without the bitcoin that is too little to pay for its own claim, and waits for all above it', async () => {
			const booted = await up();
			booted.node.getSweepDestinationScript = (): Buffer => P2WPKH;
			const gone = { phase: 'done', sats: 0 };
			const coming = (sats: number): object => ({ phase: 'forced', sats });
			const theirs = { theirs: true } as const;
			expect(await rest(booted, 2, 1_463, theirs)).to.deep.equal(gone);
			expect(await rest(booted, 3, 1_464, theirs)).to.deep.equal(coming(1_464));
			// The side that opened the channel pays the commitment's fee, and both anchors.
			expect(await rest(booted, 4, 1_463 + 968 + 660)).to.deep.equal(gone);
			expect(await rest(booted, 5, 1_464 + 968 + 660)).to.deep.equal(
				coming(3_092)
			);
			// To a taproot address the claim is larger.
			booted.node.getSweepDestinationScript = (): Buffer => P2TR;
			expect(await rest(booted, 6, 1_643, theirs)).to.deep.equal(gone);
			expect(await rest(booted, 7, 1_644, theirs)).to.deep.equal(coming(1_644));
			expect((await history(booted)).map(({ kind }) => kind)).to.deep.equal(
				Array(6).fill('close')
			);
		});

		it("waits for all that a claim at one satoshi for each vbyte is worth, by mainnet's rules", async () => {
			const booted = await up({}, { mainnetRules: true });
			booted.node.getSweepDestinationScript = (): Buffer => P2WPKH;
			const gone = { phase: 'done', sats: 0 };
			const coming = (sats: number): object => ({ phase: 'forced', sats });
			const theirs = { theirs: true } as const;
			expect(await rest(booted, 2, 410, theirs)).to.deep.equal(gone);
			expect(await rest(booted, 3, 411, theirs)).to.deep.equal(coming(411));
			expect(await rest(booted, 4, 410 + 968 + 660)).to.deep.equal(gone);
			expect(await rest(booted, 5, 411 + 968 + 660)).to.deep.equal(
				coming(2_039)
			);
			// An engine that has them says so of a wallet without them, too.
			const other = await up({}, { mainnetRules: false });
			other.node.getSweepDestinationScript = (): Buffer => P2WPKH;
			expect(await rest(other, 2, 1_463, theirs)).to.deep.equal(gone);
			expect(await rest(other, 3, 1_464, theirs)).to.deep.equal(coming(1_464));
		});

		it("goes by the engine's own rule for the wallet's storage", async () => {
			for (const [mainnetRules, least] of [
				[true, 411],
				[false, 1_464]
			] as const) {
				// The storage alone says which rules hold.
				const rows = ofFinalWallet(newRows(), 'regtest', mainnetRules);
				const booted = await up({}, { rows });
				booted.node.getSweepDestinationScript = (): Buffer => P2WPKH;
				const theirs = { theirs: true } as const;
				expect(await rest(booted, 2, least - 1, theirs)).to.deep.equal({
					phase: 'done',
					sats: 0
				});
				expect(await rest(booted, 3, least, theirs)).to.deep.equal({
					phase: 'forced',
					sats: least
				});
			}
		});

		it('waits for what the engine claims only once blocks cost less', async () => {
			const booted = await up({}, { mainnetRules: true });
			booted.node.getSweepDestinationScript = (): Buffer => P2WPKH;
			// At this feerate it claims nothing below ten times the fee: 72,600 sats.
			booted.node.getFeeSnapshot = (): { currentSatPerVbyte: number } => ({
				currentSatPerVbyte: 60
			});
			for (const [seed, sats] of [
				[2, 411],
				[3, 72_599],
				[4, 72_600]
			] as const)
				expect(await rest(booted, seed, sats, { theirs: true })).to.deep.equal({
					phase: 'forced',
					sats
				});
		});

		it('asks nothing of the storage of an ordinary wallet, which has no asset channel', async () => {
			const booted = await up({}, { ordinary: true });
			booted.node.getSweepDestinationScript = (): Buffer => P2WPKH;
			const states = ['NORMAL', 'SHUTTING_DOWN', 'CLOSED', 'FORCE_CLOSED'];
			for (const [n, each] of (states as ChannelRow['state'][]).entries())
				plain(booted, 2 + n, { state: each });
			await block(booted, 121);
			expect(await single(booted)).to.deep.include({
				unit: 'bitcoin',
				// The one whose close is being agreed.
				othersClosing: 1,
				close: null
			});
			// It never had to do with the asset.
			expect(await booted.refused(`/history?unit=${ASSET}`)).to.include({
				code: 'ASSET_UNKNOWN'
			});
			expect(
				await booted.get<AssetExtensionHistory>('/history?unit=bitcoin')
			).to.deep.include({ rows: [] });
			expect(booted.log).to.deep.equal([]);
		});

		it('is over without it too where the engine does not list the feerate of the last commitment', async () => {
			const booted = await up();
			booted.node.getSweepDestinationScript = (): Buffer => P2WPKH;
			const unlisted = { row: {} } as const;
			const gone = { phase: 'done', sats: 0 };
			const coming = (sats: number): object => ({ phase: 'forced', sats });
			// The side that did not open the channel paid nothing for it.
			const theirs = { ...unlisted, theirs: true } as const;
			expect(await rest(booted, 2, 1_463, theirs)).to.deep.equal(gone);
			expect(await rest(booted, 3, 1_464, theirs)).to.deep.equal(coming(1_464));
			// The one that opened it paid the least fee there is, or more: what
			// may be enough is waited for.
			expect(await rest(booted, 4, 1_463 + 244 + 660, unlisted)).to.deep.equal(
				gone
			);
			expect(await rest(booted, 5, 1_464 + 244 + 660, unlisted)).to.deep.equal(
				coming(2_368)
			);
		});

		it('waits two days for what is too little only after a close of its own', async () => {
			for (const [sats, phase] of [
				[1_553, 'done'],
				[1_554, 'forced']
			] as const) {
				clock.ms = NOW;
				const booted = await up();
				booted.node.getSweepDestinationScript = (): Buffer => P2WPKH;
				const channelId = asset(booted, 2, {
					units: [0n, 1000n],
					msat: [BigInt(sats) * 1000n, 90_000_000n],
					row: { feeratePerKw: 1_000 },
					theirs: true
				});
				says(booted, channelId, 'FORCE_CLOSED');
				await block(booted, 121);
				clock.ms += 2 * 86_400_000;
				await block(booted, 409);
				expect(kept(booted)).to.include({ phase: 'forced', sats });
				clock.ms += 1;
				await block(booted, 410);
				expect(kept(booted)).to.include({
					phase,
					sats: phase === 'done' ? 0 : sats
				});
				expect((await single(booted)).channel === null).to.equal(
					phase === 'done'
				);
			}
		});

		it('counts these two days from the moment one side closed alone, however long the close had waited for both', async () => {
			clock.ms = NOW;
			const booted = await up();
			booted.node.getSweepDestinationScript = (): Buffer => P2WPKH;
			const channelId = asset(booted, 2, {
				units: [0n, 1000n],
				msat: [1_553_000n, 90_000_000n],
				row: { feeratePerKw: 1_000 },
				theirs: true
			});
			await start(booted, channelId);
			await block(booted, 121);
			expect(kept(booted)).to.include({ phase: 'waiting' });
			clock.ms += 3 * 86_400_000;
			says(booted, channelId, 'FORCE_CLOSED');
			for (const height of [553, 554]) {
				await block(booted, height);
				expect(kept(booted)).to.include({ phase: 'forced', sats: 1_553 });
			}
			clock.ms += 2 * 86_400_000 + 1;
			await block(booted, 842);
			expect(kept(booted)).to.include({ phase: 'done', sats: 0 });
		});

		it('keeps to what the engine says of bitcoin that came back, and waits for units in a payment beside it', async () => {
			const booted = await up();
			booted.node.getSweepDestinationScript = (): Buffer => P2WPKH;
			const home = asset(booted, 2, {
				units: [0n, 1000n],
				msat: [1_500_000n, 90_000_000n],
				row: { feeratePerKw: 1_000 },
				theirs: true
			});
			const paying = asset(booted, 3, {
				units: [0n, 990n],
				msat: [1_000_000n, 90_000_000n],
				row: { feeratePerKw: 1_000 },
				theirs: true,
				htlcs: [htlc('0')] as never
			});
			for (const id of [home, paying]) says(booted, id, 'FORCE_CLOSED');
			await block(booted, 121);
			clock.ms += 3 * 86_400_000;
			Object.assign(booted.node.channels[0].info, { closeRecovered: true });
			await block(booted, 122);
			const rows = await history(booted);
			const of = (channelId: string): object =>
				rows.find(({ id }) => id === channelId)!;
			expect(of(home)).to.include({ phase: 'done', sats: 1_500 });
			expect(of(paying)).to.include({ phase: 'forced', sats: 1_000 });
			expect((await single(booted)).channel).to.include({ channelId: paying });
		});

		it('says so too of one that was closing together, and of one that closed before this version looked, once and for good', async () => {
			const booted = await up();
			booted.node.getSweepDestinationScript = (): Buffer => P2WPKH;
			const small = {
				units: [0n, 1000n] as [bigint, bigint],
				msat: [1_000_000n, 90_000_000n] as [bigint, bigint],
				row: { feeratePerKw: 1_000 },
				theirs: true as const
			};
			const asked = asset(booted, 2, small);
			await start(booted, asked);
			says(booted, asked, 'FORCE_CLOSED');
			const before = asset(booted, 3, small);
			says(booted, before, 'FORCE_CLOSED');
			for (const again of [false, true]) {
				if (again) await booted.rebuild();
				await block(booted, again ? 122 : 121);
				const rows = await history(booted);
				expect(rows.map(({ id }) => id)).to.have.members([asked, before]);
				for (const row of rows)
					expect(row).to.include({ phase: 'done', units: '0', sats: 0 });
				expect(await single(booted)).to.include({
					channel: null,
					close: null,
					othersClosing: 0
				});
			}
		});

		it('takes that back for two days, where the forced close goes away or the one of both sides wins', async () => {
			const booted = await up();
			booted.node.getSweepDestinationScript = (): Buffer => P2WPKH;
			const channelId = asset(booted, 2, {
				units: [0n, 1000n],
				msat: [1_000_000n, 10_000_000n],
				row: { feeratePerKw: 1_000 },
				theirs: true
			});
			let height = 120;
			const now = async (
				engine: string
			): Promise<Partial<AssetExtensionClose> | string> => {
				says(booted, channelId, engine);
				await block(booted, ++height);
				const { channel } = await single(booted);
				const { close } = await check(booted, channelId);
				if (!close) return channel!.state;
				expect(channel === null).to.equal(close.phase === 'done');
				return { phase: close.phase, sats: close.sats };
			};
			const gone = { phase: 'done', sats: 0 };
			expect(await now('FORCE_CLOSED')).to.deep.equal(gone);
			expect(await now('NORMAL')).to.equal('open');
			await start(booted, channelId);
			const { txid, attempt } = bothSign(booted, channelId, [
				330n,
				9_115n,
				1_000n
			]);
			expect(await now('FORCE_CLOSED')).to.deep.equal(gone);
			expect(await now('CLOSED')).to.deep.equal({
				phase: 'confirming',
				sats: 1_000
			});
			expect(await now('FORCE_CLOSED')).to.deep.equal(gone);
			clock.ms += 2 * 86_400_000;
			expect(await now('NORMAL')).to.equal('open');
			expect(await now('FORCE_CLOSED')).to.deep.equal(gone);
			clock.ms += 1;
			expect(await now('FORCE_CLOSED')).to.deep.equal(gone);
			expect(await now('NORMAL')).to.deep.equal(gone);
			takenIn(hostStore(booted.rows), channelId, attempt, txid);
			expect(await now('CLOSED')).to.deep.equal(gone);
			expect(await history(booted)).to.have.length(1);
		});

		it('says of what was too little for an output that nothing came back, once the engine is done with it too', async () => {
			const booted = await up();
			booted.node.getSweepDestinationScript = (): Buffer => P2WPKH;
			const channelId = asset(booted, 2, {
				units: [0n, 1000n],
				msat: [200_000n, 90_000_000n],
				row: { feeratePerKw: 1_000 },
				theirs: true
			});
			says(booted, channelId, 'FORCE_CLOSED');
			await block(booted, 121);
			Object.assign(booted.node.channels[0].info, { closeRecovered: true });
			await block(booted, 127);
			expect(kept(booted)).to.include({ phase: 'done', sats: 0 });
			// For good now, whatever a start says at first.
			says(booted, channelId, 'NORMAL');
			await block(booted, 128);
			expect((await single(booted)).channel).to.equal(null);
		});

		it('leaves one that closed during its switch to the switch, however little it held', async () => {
			const booted = await up();
			booted.node.getSweepDestinationScript = (): Buffer => P2WPKH;
			const channelId = asset(booted, 2, {
				units: [0n, 1000n],
				msat: [1_000_000n, 90_000_000n],
				row: {
					feeratePerKw: 1_000,
					conversion: {
						state: 'released',
						attempt: '5b'.repeat(32),
						direction: 'to-plain',
						candidateTxid: '7d'.repeat(32)
					}
				},
				theirs: true
			});
			says(booted, channelId, 'FORCE_CLOSED');
			await block(booted, 121);
			expect(await history(booted)).to.deep.equal([]);
			expect((await single(booted)).channel).to.include({ channelId });
		});

		it('keeps no row of one that was over before this version looked, nor of one that closed during its switch', async () => {
			const booted = await up();
			booted.node.getSweepDestinationScript = (): Buffer => P2WPKH;
			asset(booted, 2, {
				info: { state: 'FORCE_CLOSED', closeRecovered: true },
				row: { state: 'FORCE_CLOSED' }
			});
			// Too little to be claimed, and so for the engine nothing to wait for.
			asset(booted, 4, {
				units: [0n, 1000n],
				msat: [0n, 90_000_000n],
				info: { state: 'FORCE_CLOSED', closeRecovered: true },
				row: { state: 'FORCE_CLOSED', feeratePerKw: 1_000 },
				theirs: true
			});
			asset(booted, 3, {
				info: { state: 'FORCE_CLOSED' },
				row: {
					state: 'FORCE_CLOSED',
					conversion: {
						state: 'released',
						attempt: '5b'.repeat(32),
						direction: 'to-plain',
						candidateTxid: '7d'.repeat(32)
					}
				}
			});
			await block(booted, 121);
			expect(await history(booted)).to.deep.equal([]);
			expect(await single(booted)).to.deep.include({ close: null });
		});
	});

	it('goes on where its own row does not read, in a row of its own, and /info says that one does not', async () => {
		const booted = await up();
		const channelId = asset(booted, 2);
		await start(booted, channelId);
		const [key] = Object.keys(allRows(booted.rows)).filter((each) =>
			each.includes('history/')
		);
		viewOf(booted.rows).set(key, '{');
		await booted.rebuild();
		await booted.until(async () =>
			(await booted.get<AssetExtensionInfo>('/info')).failing.some(
				({ step }) => step === 'records'
			)
		);
		expect((await single(booted)).close).to.deep.equal(waiting(channelId));
		expect(await start(booted, channelId)).to.deep.equal(waiting(channelId));
		expect(
			Object.keys(allRows(booted.rows)).filter((each) =>
				each.includes('history/')
			)
		).to.have.length(2);
		expect(allRows(booted.rows)[key]).to.equal('{');
	});

	it('is in no second row once it is over, where its own does not read', async () => {
		const booted = await up();
		const channelId = asset(booted, 2);
		const { txid, attempt } = bothSign(booted, channelId);
		takenIn(hostStore(booted.rows), channelId, attempt, txid);
		await block(booted, 121);
		const rows = (): string[] =>
			Object.keys(allRows(booted.rows)).filter((each) =>
				each.includes('history/')
			);
		const before = rows();
		expect(before).to.have.length(1);
		viewOf(booted.rows).set(before[0], '{');
		await booted.rebuild();
		await block(booted, 122);
		await single(booted);
		expect(rows()).to.deep.equal(before);
	});

	it('is the same for a primary, one channel at a time, and warns of nothing a wallet alone would lose', async () => {
		const booted = await up({
			role: 'primary',
			primaryPeer: undefined,
			price: () => ({ unitsPerBitcoin: 1, time: NOW })
		});
		withInvoices('open');
		const one = asset(booted, 2, { theirs: true });
		const other = asset(booted, 3, { theirs: true });
		expect(await check(booted, one)).to.deep.include({
			can: true,
			feeSats: 0,
			warnings: []
		});
		expect(await start(booted, one)).to.deep.equal(waiting(one));
		expect(await check(booted, other)).to.include({ can: true, close: null });
		expect(booted.node.closed).to.have.length(1);
	});
});
