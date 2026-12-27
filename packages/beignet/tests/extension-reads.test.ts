import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { asset as assets, store } from 'ts-tap';
import type {
	AssetExtensionAssets,
	AssetExtensionInfo,
	AssetExtensionOptions,
	AssetExtensionState
} from '../src/extension';
import { reads } from '../src/extension-reads';
import { assetBackend } from '../src/extension-rows';
import type { ExtensionCore } from '../src/extension-types';
import type { IAuxiliaryChannelConfig } from '../src/lightning-engine';
import { AssetLightningService } from '../src/lightning-service';
import {
	boot,
	engineFits,
	hostStore,
	PRIMARY,
	viewOf,
	watchFlows,
	type Booted,
	type ChannelRow
} from './extension-harness';
import {
	fakeNode,
	fakeProfileChannel,
	FUNDED,
	FUNDED_ASSET,
	GROUP
} from './lightning-fakes';
import {
	profileStore,
	relayDiscovery,
	type ProfileUnits
} from './lightning-profile-fixture';

const ASSET = FUNDED_ASSET.toString('hex');
const OTHER = Buffer.alloc(32, 0xc3);
const STRANGER = '02' + 'ab'.repeat(32);
const TXID = '7d'.repeat(32);
const NOTHING = { maxUnits: '0', reason: 'NO_CHANNEL' };
const none = (reason: string): object => ({ maxUnits: '0', reason });
const both = (limit: object): object => ({ send: limit, receive: limit });

describe('the reads of @ts-tap/beignet/extension', function () {
	this.timeout(60000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	let running: Booted[] = [];
	const up = async (
		options: object = {},
		given: Parameters<typeof boot>[1] = {}
	): Promise<Booted> => {
		const booted = await boot(
			{
				role: 'wallet',
				primaryPeer: () => PRIMARY,
				...options
			} as AssetExtensionOptions,
			given
		);
		running.push(booted);
		await booted.until(
			async () => (await booted.get<AssetExtensionInfo>('/info')).ready
		);
		return booted;
	};
	afterEach(async () => {
		for (const booted of running) await booted.stop();
		running = [];
	});

	/** A bitcoin channel of the wallet's, as the engine lists it. */
	const plain = (
		booted: Booted,
		seed: number,
		row: Partial<ChannelRow> = {}
	): string => {
		const channelId = Buffer.alloc(32, seed);
		booted.channels.push({
			channelId,
			peerPubkey: PRIMARY,
			state: 'NORMAL',
			...row
		});
		return channelId.toString('hex');
	};
	/** A channel that holds units: the engine's row and info, and the host's ledger. */
	const asset = (
		booted: Booted,
		seed: number,
		given: {
			/** This side's units and the other's. Null leaves the ledger out. */
			units?: [bigint, bigint] | null;
			more?: ProfileUnits[];
			group?: Buffer;
			/** Of the channel's info, `NORMAL` while the channel takes payments. */
			info?: object;
			row?: Partial<ChannelRow>;
			/** The bitcoin of each side. */
			msat?: [bigint, bigint];
		} = {}
	): string => {
		const { units = [600n, 400n], more = [], group } = given;
		const channel = fakeProfileChannel(seed, PRIMARY, ...(given.msat ?? []));
		Object.assign(channel.info, given.info);
		booted.node.channels.push(channel);
		if (units)
			profileStore(hostStore(booted.rows), {
				channelId: channel.info.channelId,
				initiator: true,
				assets: [
					// The opening gave both sides units: a round has moved them since.
					{ assetId: FUNDED_ASSET, local: 1n, peer: units[0] + units[1] - 1n },
					...more
				],
				...(group ? { group } : {}),
				head: {
					stateNumber: 1n,
					balances: [
						{ assetId: FUNDED_ASSET, local: units[0], peer: units[1] },
						...more
					]
				}
			});
		return plain(booted, seed, {
			state: 'CHANNEL_READY',
			auxiliary: true,
			...given.row
		});
	};
	const state = (booted: Booted): Promise<AssetExtensionState> =>
		booted.get<AssetExtensionState>('/state');
	const balance = (total: string | null, more: object = {}): object => ({
		totalUnits: total,
		availableUnits: total,
		receivableUnits: total === null ? null : '400',
		sendablePayments: null,
		onChainUnits: total === null ? null : '0',
		reason: null,
		...more
	});
	/** Units of an asset in the wallet's records on chain. */
	const onChain = async (
		booted: Booted,
		assetId: string,
		units: bigint
	): Promise<void> => {
		const { stores } = store.keyValueStores(assetBackend(viewOf(booted.rows)));
		await stores.assets.putAsset({
			assetId,
			scriptKey: '02' + '1a'.repeat(32),
			name: 'units',
			type: 0,
			amount: String(units),
			anchorOutPoint: `${'2b'.repeat(32)}:0`,
			asset: assets.encodeAsset(FUNDED.asset).toString('hex')
		});
	};

	describe('GET /state', () => {
		it('says there is no channel, and what lies on chain apart', async () => {
			const booted = await up();
			expect(await state(booted)).to.deep.equal({
				unit: null,
				channel: null,
				assetBalance: null,
				onChain: { assets: [], reason: null },
				...both(NOTHING),
				othersClosing: 0,
				conversion: null
			});
			await onChain(booted, ASSET, 70n);
			expect((await state(booted)).onChain).to.deep.equal({
				assets: [{ assetId: ASSET, units: '70' }],
				reason: null
			});
		});

		it('says bitcoin of the bitcoin channel with the primary, and of no other', async () => {
			const booted = await up();
			plain(booted, 1, { peerPubkey: STRANGER });
			expect(await state(booted)).to.deep.include({
				unit: null,
				channel: null,
				...both(NOTHING)
			});
			const channelId = plain(booted, 2);
			const single = {
				unit: 'bitcoin',
				channel: { channelId, state: 'open', held: false, closing: false },
				assetBalance: null,
				onChain: { assets: [], reason: null },
				...both(NOTHING),
				othersClosing: 0,
				conversion: null
			};
			expect(await state(booted)).to.deep.equal(single);
			// One of two is not picked by a guess, unless the other closes.
			plain(booted, 3);
			expect(await state(booted)).to.deep.equal({ ...single, channel: null });
			booted.channels[2].state = 'NEGOTIATING_CLOSING';
			expect(await state(booted)).to.deep.equal(single);
			booted.channels[1].state = 'CLOSED';
			expect((await state(booted)).channel).to.include({ state: 'closing' });
			booted.channels[2].state = 'CLOSED';
			expect(await state(booted)).to.include({ unit: null, channel: null });
		});

		it('has the units of the asset channel, and what one payment can carry', async () => {
			const booted = await up();
			// The bitcoin channel beside it does not count.
			plain(booted, 1);
			const channelId = asset(booted, 2);
			await onChain(booted, ASSET, 70n);
			expect(await state(booted)).to.deep.equal({
				unit: ASSET,
				channel: { channelId, state: 'open', held: false, closing: false },
				// How many payments its bitcoin carries, the engine does not say.
				assetBalance: balance('600', { onChainUnits: '70' }),
				onChain: { assets: [{ assetId: ASSET, units: '70' }], reason: null },
				send: { maxUnits: '600', reason: null },
				receive: { maxUnits: '400', reason: null },
				othersClosing: 0,
				conversion: null
			});
		});

		it('has them for an asset of a group too', async () => {
			const booted = await up();
			asset(booted, 2, { group: GROUP });
			expect(await state(booted)).to.deep.include({
				unit: ASSET,
				send: { maxUnits: '600', reason: null },
				receive: { maxUnits: '400', reason: null }
			});
		});

		it('takes off what payments have set aside', async () => {
			const booted = await up();
			asset(booted, 2);
			const real = AssetLightningService.prototype.channels;
			AssetLightningService.prototype.channels = function (
				this: never
			): ReturnType<typeof real> {
				return real.call(this).map((view) => ({ ...view, reserved: 250n }));
			};
			try {
				expect((await state(booted)).assetBalance).to.include({
					totalUnits: '600',
					availableUnits: '350'
				});
			} finally {
				AssetLightningService.prototype.channels = real;
			}
		});

		for (const [name, given, send, receive] of [
			[
				'this side has paid all its units away',
				{ units: [0n, 1000n] },
				'INSUFFICIENT_OUTBOUND',
				null
			],
			[
				'the other side has no units',
				{ units: [1000n, 0n] },
				null,
				'INSUFFICIENT_INBOUND'
			],
			[
				'this side has no bitcoin to carry a payment',
				{ msat: [1_000n, 10_000_000n] },
				'CHANNEL_BITCOIN_SHORT',
				null
			],
			[
				'the other side has none',
				{ msat: [10_000_000n, 1_000n] },
				null,
				'PEER_CHANNEL_BITCOIN_SHORT'
			]
		] as const)
			it(`says why nothing can move when ${name}`, async () => {
				const booted = await up();
				asset(booted, 2, given as never);
				const answer = await state(booted);
				expect(answer).to.include({ unit: ASSET });
				expect(answer.send.reason).to.equal(send);
				expect(answer.receive.reason).to.equal(receive);
				expect(answer.assetBalance?.sendablePayments).to.equal(
					send === 'CHANNEL_BITCOIN_SHORT' ? 0 : null
				);
				expect(answer.send.maxUnits === '0').to.equal(send !== null);
				expect(answer.receive.maxUnits === '0').to.equal(receive !== null);
			});

		it('says when the channel is full of payments', async () => {
			const booted = await up();
			asset(booted, 2, { units: [600n, 400n] });
			const real = AssetLightningService.prototype.paymentLimits;
			AssetLightningService.prototype.paymentLimits = function (
				this: never
			): ReturnType<typeof real> {
				return real.call(this).map((limit) => ({ ...limit, maxSend: 0n }));
			};
			try {
				expect((await state(booted)).send).to.deep.equal(
					none('CHANNEL_PAYMENTS_FULL')
				);
			} finally {
				AssetLightningService.prototype.paymentLimits = real;
			}
		});

		it('keeps the units in sight while the primary is away or the channel gets ready', async () => {
			const booted = await up({}, { online: false });
			const channelId = asset(booted, 2);
			expect(await state(booted)).to.deep.include({
				unit: ASSET,
				...both(none('PEER_UNREACHABLE'))
			});
			expect((await state(booted)).assetBalance).to.include({
				totalUnits: '600',
				availableUnits: '600'
			});
			booted.node.peers.push({ pubkey: PRIMARY, remoteInit: {} } as never);
			for (const word of [
				'CHANNEL_READY',
				'AWAITING_REESTABLISH',
				'SPLICING'
			]) {
				Object.assign(booted.node.channels[0].info, { state: word });
				expect(await state(booted)).to.deep.include({
					channel: { channelId, state: 'waiting', held: false, closing: false },
					assetBalance: balance('600'),
					...both(none('CHANNEL_SETTLING'))
				});
			}
			// Open by its state, and not one the host makes a payment over.
			Object.assign(booted.node.channels[0].info, { state: 'NORMAL' });
			const { paymentLimits } = AssetLightningService.prototype;
			AssetLightningService.prototype.paymentLimits = (): never[] => [];
			try {
				expect(await state(booted)).to.deep.include({
					channel: { channelId, state: 'open', held: false, closing: false },
					...both(none('CHANNEL_SETTLING'))
				});
			} finally {
				AssetLightningService.prototype.paymentLimits = paymentLimits;
			}
		});

		it('does not say there is no channel when it cannot tell which one is meant', async () => {
			for (const primaryPeer of [
				undefined,
				(): never => {
					throw new Error('not now');
				}
			]) {
				const booted = await up({ primaryPeer });
				expect(await state(booted)).to.deep.include(both(NOTHING));
				plain(booted, 1);
				expect(await state(booted)).to.deep.include({
					unit: null,
					channel: null,
					...both({ maxUnits: null, reason: 'NO_PRIMARY' })
				});
				booted.channels[0].state = 'SHUTTING_DOWN';
				expect(await state(booted)).to.deep.include(both(NOTHING));
			}
			// A primary has many, and none of them is its one channel.
			const booted = await up({ role: 'primary', primaryPeer: undefined });
			plain(booted, 1);
			expect(await state(booted)).to.deep.include({
				unit: null,
				...both(NOTHING)
			});
		});

		it("has a word for each of the engine's channel states", async () => {
			const booted = await up();
			plain(booted, 1);
			const said: Record<string, string[]> = {};
			for (const word of [
				...new Set([
					...Object.values(native.channel.ChannelState),
					'CHANNEL_READY',
					'A_LATER_ONE'
				])
			].sort()) {
				booted.channels[0].state = word as ChannelRow['state'];
				const { channel } = await state(booted);
				(said[channel?.state ?? 'none'] ??= []).push(word);
			}
			expect(said).to.deep.equal({
				opening: [
					'AWAITING_CHANNEL_READY',
					'AWAITING_FUNDING_CONFIRMED',
					'AWAITING_TX_SIGNATURES',
					'DUAL_FUNDING_V2',
					'NONE',
					'SENT_ACCEPT',
					'SENT_FUNDING_CREATED',
					'SENT_FUNDING_SIGNED',
					'SENT_OPEN'
				],
				waiting: [
					'AWAITING_REESTABLISH',
					'A_LATER_ONE',
					'CHANNEL_READY',
					'SPLICING'
				],
				open: ['NORMAL'],
				closing: ['NEGOTIATING_CLOSING', 'SHUTTING_DOWN'],
				// The wallet shows what a bitcoin channel gave back by itself.
				none: ['CLOSED', 'FORCE_CLOSED'],
				failed: ['ERRORED']
			});
		});

		it('says a channel is held, however the engine lists it', async () => {
			for (const word of ['CHANNEL_READY', 'ERRORED'] as const) {
				const booted = await up();
				const channelId = asset(booted, 2, {
					info: { state: word },
					row: { state: word, conversion: { state: 'adopted', held: true } }
				});
				expect(await state(booted)).to.deep.equal({
					unit: ASSET,
					channel: { channelId, state: 'waiting', held: true, closing: false },
					assetBalance: balance('600', {
						availableUnits: '0',
						receivableUnits: '0'
					}),
					onChain: { assets: [], reason: null },
					...both(none('CHANNEL_HELD')),
					othersClosing: 0,
					conversion: null
				});
			}
			// A bitcoin channel can be held as well: its row alone says so.
			const booted = await up();
			plain(booted, 1, {
				state: 'ERRORED',
				conversion: { state: 'adopted', held: true }
			});
			expect(await state(booted)).to.deep.include({
				unit: 'bitcoin',
				...both(none('CHANNEL_HELD'))
			});
		});

		it('says a channel has failed, and not that it has no bitcoin', async () => {
			const booted = await up();
			// The engine lists no bitcoin of a channel whose data it lost.
			asset(booted, 2, { info: { state: 'ERRORED', localBalanceMsat: 0n } });
			const answer = await state(booted);
			expect(answer.channel).to.include({ state: 'failed', held: false });
			expect(answer.assetBalance).to.deep.equal(
				balance('600', { availableUnits: '0', receivableUnits: '0' })
			);
			expect(answer).to.deep.include(both(none('CHANNEL_FAILED')));
		});

		it('says a channel closes, until its units are all back on chain', async () => {
			const booted = await up();
			const channelId = asset(booted, 2);
			const { info } = booted.node.channels[0];
			for (const word of [
				'SHUTTING_DOWN',
				'NEGOTIATING_CLOSING',
				'FORCE_CLOSED'
			] as const) {
				Object.assign(info, { state: word });
				booted.channels[0].state = word;
				expect(await state(booted)).to.deep.include({
					unit: ASSET,
					channel: { channelId, state: 'closing', held: false, closing: true },
					assetBalance: balance('600', {
						availableUnits: '0',
						receivableUnits: '0'
					}),
					...both(none('CHANNEL_CLOSING')),
					othersClosing: 0
				});
			}
			// A bitcoin channel beside it is not what holds the wallet's units.
			plain(booted, 1);
			expect((await state(booted)).channel).to.include({ channelId });
			booted.channels.pop();
			// The engine keeps the row of a closed channel for good.
			Object.assign(info, { closeRecovered: true });
			await onChain(booted, ASSET, 600n);
			expect(await state(booted)).to.deep.include({
				unit: null,
				channel: null,
				assetBalance: null,
				onChain: { assets: [{ assetId: ASSET, units: '600' }], reason: null },
				...both(NOTHING)
			});
		});

		it('is about the live channel while another one closes', async () => {
			const booted = await up();
			asset(booted, 2, { info: { state: 'FORCE_CLOSED' } });
			const channelId = asset(booted, 3, { units: [10n, 20n] });
			const answer = await state(booted);
			expect(answer.channel).to.include({ channelId, state: 'open' });
			expect(answer.assetBalance).to.include({ totalUnits: '10' });
			// The units of the other one are not in it, so that there is one is said.
			expect(answer.othersClosing).to.equal(1);
		});

		it('gives no sum of several asset channels', async () => {
			const booted = await up();
			asset(booted, 2);
			asset(booted, 3);
			expect(await state(booted)).to.deep.equal({
				unit: null,
				channel: null,
				assetBalance: null,
				onChain: { assets: [], reason: null },
				...both({ maxUnits: null, reason: 'SEVERAL_CHANNELS' }),
				othersClosing: 0,
				conversion: null
			});
			for (const { info } of booted.node.channels)
				Object.assign(info, { state: 'FORCE_CLOSED' });
			expect(await state(booted)).to.deep.include({
				channel: null,
				...both({ maxUnits: null, reason: 'SEVERAL_CHANNELS' }),
				othersClosing: 2
			});
		});

		it('says so when it cannot read what the channel holds, and never bitcoin or 0', async () => {
			for (const make of [
				(booted: Booted): string => asset(booted, 2, { units: null }),
				(booted: Booted): string =>
					asset(booted, 2, {
						more: [{ assetId: OTHER, local: 5n, peer: 5n }]
					}),
				// One the engine has, and the host does not list.
				(booted: Booted): string => plain(booted, 2, { auxiliary: true })
			]) {
				const booted = await up();
				const channelId = make(booted);
				expect(await state(booted)).to.deep.equal({
					unit: null,
					channel: { channelId, state: 'open', held: false, closing: false },
					assetBalance: balance(null, { reason: 'RECORDS_UNREADABLE' }),
					onChain: { assets: [], reason: null },
					...both({ maxUnits: null, reason: 'RECORDS_UNREADABLE' }),
					othersClosing: 0,
					conversion: null
				});
			}
		});

		it('says so when it cannot read what lies on chain', async () => {
			const booted = await up();
			asset(booted, 2);
			await onChain(booted, ASSET, 70n);
			const rows = viewOf(booted.rows);
			for (const { key } of rows.list('t/asset/')) rows.set(key, '{');
			const answer = await state(booted);
			expect(answer.onChain).to.deep.equal({
				assets: null,
				reason: 'RECORDS_UNREADABLE'
			});
			expect(answer.assetBalance).to.include({
				totalUnits: '600',
				onChainUnits: null,
				reason: 'RECORDS_UNREADABLE'
			});
			expect(answer.send).to.deep.equal({ maxUnits: '600', reason: null });
		});

		describe('in the middle of a switch', () => {
			const open = [
				['pending', 'agreeing'],
				['released', 'confirming'],
				['funded', 'confirming'],
				['cancelled', 'cancelling'],
				['stuck', 'stuck'],
				['unreadable', 'uncertain'],
				['a later one' as 'pending', 'uncertain']
			] as const;
			it('says the unit it holds now, its phase, and that no payment runs', async () => {
				for (const [word, phase] of open) {
					const booted = await up();
					const channelId = asset(booted, 2, {
						row: {
							conversion: {
								state: word,
								attempt: 'a1'.repeat(32),
								direction: 'to-plain',
								candidateTxid: TXID,
								reason: 'what the peer wrote'
							}
						}
					});
					const answer = await state(booted);
					expect(answer).to.deep.include({
						unit: ASSET,
						channel: { channelId, state: 'open', held: false, closing: false },
						...both(none('SWITCH_IN_PROGRESS')),
						conversion: { id: null, phase, to: 'bitcoin', txid: TXID }
					});
					expect(answer.assetBalance).to.include({
						totalUnits: '600',
						availableUnits: '0',
						receivableUnits: '0'
					});
					expect(JSON.stringify(answer)).to.not.include('the peer wrote');
				}
			});

			it('is about the bitcoin channel that is switched, whoever the primary is', async () => {
				const booted = await up({ primaryPeer: undefined });
				const quoteId = Buffer.alloc(32, 0x4e);
				const channelId = plain(booted, 1, {
					state: 'ERRORED',
					conversion: { state: 'released', direction: 'to-asset' }
				});
				plain(booted, 2);
				expect(await state(booted)).to.deep.include({
					unit: 'bitcoin',
					channel: { channelId, state: 'waiting', held: false, closing: false },
					...both(none('SWITCH_IN_PROGRESS')),
					conversion: { id: null, phase: 'confirming', to: null, txid: null }
				});
				const real = AssetLightningService.prototype.conversionStatus;
				AssetLightningService.prototype.conversionStatus = function (
					this: never,
					id: Buffer
				): ReturnType<typeof real> {
					return {
						...real.call(this, id)!,
						host: {
							state: 'released',
							role: 'taker',
							quoteId,
							reason: 'what the peer wrote',
							trade: { assetId: FUNDED_ASSET }
						} as never
					};
				};
				try {
					const answer = await state(booted);
					expect(answer.conversion).to.deep.equal({
						id: quoteId.toString('hex'),
						phase: 'confirming',
						to: ASSET,
						txid: null
					});
					expect(JSON.stringify(answer)).to.not.include('the peer wrote');
				} finally {
					AssetLightningService.prototype.conversionStatus = real;
				}
			});

			it('says that it does not know what comes back of a channel that closed first', async () => {
				for (const direction of ['to-asset', 'to-plain'] as const)
					for (const word of ['released', 'funded'] as const)
						for (const closed of ['FORCE_CLOSED', 'CLOSED'] as const) {
							const booted = await up();
							const row: Partial<ChannelRow> = {
								state: closed,
								conversion: { state: word, direction, candidateTxid: TXID }
							};
							const channelId =
								direction === 'to-asset'
									? plain(booted, 1, row)
									: asset(booted, 1, { info: { state: closed }, row });
							expect(await state(booted)).to.deep.equal({
								unit: null,
								channel: {
									channelId,
									state: 'closing',
									held: false,
									closing: true
								},
								assetBalance: null,
								onChain: { assets: [], reason: null },
								...both({ maxUnits: null, reason: 'CHANNEL_CLOSING' }),
								othersClosing: 0,
								conversion: {
									id: null,
									phase: 'confirming',
									to: direction === 'to-asset' ? null : 'bitcoin',
									txid: TXID
								}
							});
							if (direction === 'to-plain') continue;
							// The engine never ends such a switch, so there can be two.
							plain(booted, 2, row);
							expect(await state(booted)).to.deep.include({
								unit: null,
								channel: null,
								...both({ maxUnits: null, reason: 'SEVERAL_CHANNELS' })
							});
							// And a new channel is the one to show.
							const next = plain(booted, 3);
							const answer = await state(booted);
							expect(answer.channel).to.include({
								channelId: next,
								state: 'open'
							});
							expect(answer.othersClosing).to.equal(0);
						}
			});

			it('says nothing of one that is over', async () => {
				const booted = await up();
				asset(booted, 2, { row: { conversion: { state: 'adopted' } } });
				for (const word of [
					'adopted',
					'withdrawn',
					'reverted',
					'parent-closed'
				] as const) {
					booted.channels[0].conversion = { state: word };
					expect(await state(booted)).to.deep.include({
						send: { maxUnits: '600', reason: null },
						conversion: null
					});
				}
			});
		});

		it('is cued by a pass that finds it changed, and by no other', async () => {
			const flows = watchFlows();
			try {
				const booted = await up();
				const cues = (): unknown[] =>
					booted.events
						.filter(({ name }) => name === 'assets:state')
						.map(({ data }) => data);
				const pass = async (height: number): Promise<void> => {
					const before = flows.calls.length;
					booted.node.emit('block:processed', height);
					await booted.until(() => flows.calls.length === before + 5);
					await new Promise((resolve) => setTimeout(resolve, 20));
				};
				await booted.until(() => cues().length === 1);
				await pass(121);
				expect(cues()).to.deep.equal([{}]);
				asset(booted, 2);
				await pass(122);
				expect(cues()).to.deep.equal([{}, {}]);
				await pass(123);
				expect(cues()).to.deep.equal([{}, {}]);
			} finally {
				flows.undo();
			}
		});
	});

	describe('GET /info', () => {
		const features = (...bits: number[]): object => ({
			hasFeature: (bit: number): boolean =>
				bits.some((each) => each - (each % 2) === bit)
		});
		const info = (booted: Booted): Promise<AssetExtensionInfo> =>
			booted.get<AssetExtensionInfo>('/info');
		const UNKNOWN_BUDGET = {
			totalSats: null,
			reservedSats: null,
			spentSats: null,
			remainingSats: null
		};

		it('says how a wallet is doing', async () => {
			const booted = await up();
			expect(await info(booted)).to.deep.equal({
				role: 'wallet',
				ready: true,
				reason: null,
				network: 'regtest',
				converts: null,
				primary: {
					peer: PRIMARY,
					connected: true,
					converts: null,
					reason: null
				},
				backup: { state: 'missing', dueSince: null, movesWallet: false },
				feeBudget: { ...UNKNOWN_BUDGET, reason: 'ASSETS_STARTING' },
				failing: []
			});
		});

		it('says whether each side can switch, by the features they state', async () => {
			const booted = await up();
			const node = booted.node as unknown as Record<string, unknown>;
			for (const [bits, can] of [
				[[463], true],
				[[462], true],
				[[461, 465], false]
			] as const) {
				node.getLocalFeatures = (): object => features(...bits);
				booted.node.peers[0].remoteInit = { features: features(...bits) };
				const answer = await info(booted);
				expect(answer.converts).to.equal(can);
				expect(answer.primary?.converts).to.equal(can);
			}
		});

		it('says why there is no primary to speak to', async () => {
			for (const [options, given, primary] of [
				[
					{},
					{ online: false },
					{ peer: PRIMARY, connected: false, reason: 'PEER_UNREACHABLE' }
				],
				[
					{ primaryPeer: (): undefined => undefined },
					{},
					{ peer: null, connected: false, reason: 'NO_PRIMARY' }
				],
				[
					{ primaryPeer: (): string => PRIMARY.toUpperCase() },
					{},
					{ peer: PRIMARY, connected: true, reason: null }
				]
			] as const) {
				const booted = await up(options, given);
				expect((await info(booted)).primary).to.deep.equal({
					...primary,
					converts: null
				});
				expect(
					booted.log.filter(({ level }) => level === 'warn')
				).to.deep.equal([]);
			}
			const booted = await up({ role: 'primary', primaryPeer: undefined });
			expect(await info(booted)).to.deep.include({
				role: 'primary',
				primary: null
			});
		});

		it('says that the app keeps a backup, and not that none is due', async () => {
			for (const backup of ['app', (): void => undefined])
				expect((await info(await up({ backup }))).backup).to.deep.equal({
					state: 'unknown',
					dueSince: null,
					movesWallet: false
				});
		});

		it('has what is left of the fee limits, or why that is not known', async () => {
			const booted = await up();
			const node = booted.node as unknown as Record<string, unknown>;
			node.getFixedOutputFeeStatus = (): unknown => ({
				available: true,
				budget: {
					totalSatoshis: 250_000n,
					reservedSatoshis: 20_000n,
					spentSatoshis: 5_000n,
					remainingSatoshis: 225_000n
				}
			});
			expect((await info(booted)).feeBudget).to.deep.equal({
				totalSats: 250_000,
				reservedSats: 20_000,
				spentSats: 5_000,
				remainingSats: 225_000,
				reason: null
			});
			node.getFixedOutputFeeStatus = (): unknown => ({ available: false });
			expect((await info(booted)).feeBudget).to.deep.equal({
				...UNKNOWN_BUDGET,
				reason: 'FEE_POLICY_REFUSED'
			});
			node.getFixedOutputFeeStatus = (): unknown => {
				throw new Error('Invalid fixed-output fee journal');
			};
			expect((await info(booted)).feeBudget).to.deep.equal({
				...UNKNOWN_BUDGET,
				reason: 'RECORDS_UNREADABLE'
			});
			expect(booted.log.map(({ message }) => message)).to.include(
				'[assets] Invalid fixed-output fee journal'
			);
		});
	});

	describe('GET /assets', () => {
		const IDS = [Buffer.alloc(32, 0x1a), Buffer.alloc(32, 0x2b)];
		const rows = IDS.map((id) => ({
			assetId: id.toString('hex'),
			shortId: id.toString('hex', 0, 4)
		}));
		const list = (booted: Booted): Promise<AssetExtensionAssets> =>
			booted.get<never>('/assets');

		it('asks the primary, over the connection there is', async () => {
			const booted = await up();
			const other = fakeNode([{ pubkey: STRANGER, remoteInit: {} }]);
			relayDiscovery(
				{ node: booted.node, key: STRANGER },
				{ node: other, key: PRIMARY }
			);
			other.hooks = undefined as unknown as IAuxiliaryChannelConfig;
			// The primary's answer, a page of 32-byte IDs.
			(other as unknown as { on: (...args: unknown[]) => void }).on(
				'raw-custom-message',
				({ payload }: { payload: Buffer }) =>
					booted.node.emit('raw-custom-message', {
						peerPubkey: PRIMARY,
						type: 54993,
						payload: Buffer.concat([payload.subarray(0, 17), ...IDS])
					})
			);
			expect(await list(booted)).to.deep.equal(rows);
		});

		it('refuses with a code where there is nobody to ask', async () => {
			for (const [options, given, code, status] of [
				[{ primaryPeer: undefined }, {}, 'NO_PRIMARY', 409],
				[{}, { online: false }, 'PEER_UNREACHABLE', 502]
			] as const) {
				const booted = await up(options, given);
				expect(await booted.refused('/assets')).to.include({ code, status });
			}
		});

		it('passes nothing on of an answer that does not read', async () => {
			const booted = await up();
			booted.node.sendRawCustomMessage = (
				peerPubkey: string,
				_type: number,
				payload: Buffer
			): void =>
				booted.node.emit('raw-custom-message', {
					peerPubkey,
					type: 54993,
					payload: Buffer.concat([
						payload.subarray(0, 17),
						Buffer.from('what the peer wrote')
					])
				});
			const refused = await booted.refused('/assets');
			expect(refused).to.deep.equal({
				code: 'WALLET_ERROR',
				status: 502,
				message: 'Something went wrong in the wallet, and its log says what.'
			});
			expect(booted.log.filter(({ level }) => level === 'warn')).to.have.length(
				1
			);
		});

		it('is what a primary offers, by its price policy', async () => {
			const booted = await up({ role: 'primary', primaryPeer: undefined });
			expect(await list(booted)).to.deep.equal([]);
			// No part gives the policy an asset yet.
			const { handlers } = reads.attach({
				service: () => ({}),
				policy: {
					assets: [
						{ asset: { assetId: IDS[0] } },
						{ asset: { groupKey: GROUP } },
						{ asset: { assetId: IDS[1] } }
					]
				}
			} as unknown as ExtensionCore);
			expect(await handlers['GET /assets']({} as never)).to.deep.equal(rows);
		});
	});
});
