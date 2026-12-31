import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { asset as assets, store } from 'doberge';
import type {
	AssetExtensionAssets,
	AssetExtensionInfo,
	AssetExtensionOptions,
	AssetExtensionState,
	AssetExtensionSwitch
} from '../src/extension';
import { assetBackend } from '../src/extension-rows';
import type { IAuxiliaryChannelConfig } from '../src/lightning-engine';
import { AssetLightningService } from '../src/lightning-service';
import {
	asset,
	boot,
	engineFits,
	features,
	hostStore,
	plain,
	PRIMARY,
	unnamed,
	viewOf,
	watchFlows,
	type Booted,
	type ChannelRow
} from './extension-harness';
import { takenIn } from './lightning-close-service-fixture';
import { fakeNode, FUNDED, FUNDED_ASSET, GROUP } from './lightning-fakes';
import { relayDiscovery } from './lightning-profile-fixture';

const ASSET = FUNDED_ASSET.toString('hex');
/** Nobody has named it. */
const UNIT = unnamed(ASSET);
const OTHER = Buffer.alloc(32, 0xc3);
const STRANGER = '02' + 'ab'.repeat(32);
const TXID = '7d'.repeat(32);
const NOW = 1_900_000_000_000;
const NOTHING = { maxUnits: '0', reason: 'NO_CHANNEL' };
const none = (reason: string): object => ({ maxUnits: '0', reason });
const both = (limit: object): object => ({ send: limit, receive: limit });

describe('the reads of @doberge/beignet/extension', function () {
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
				now: () => NOW,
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

	const state = (booted: Booted): Promise<AssetExtensionState> =>
		booted.get<AssetExtensionState>('/state');
	/** One that this module has not begun: only the host's word is known. */
	const known = (
		more: Partial<AssetExtensionSwitch>
	): AssetExtensionSwitch => ({
		id: null,
		phase: 'confirming',
		to: null,
		gives: null,
		gets: null,
		receiveUnits: null,
		feeSats: null,
		feeFromBalanceSats: null,
		satPerVbyte: null,
		txid: null,
		confirmations: null,
		needed: 3,
		held: false,
		reason: null,
		since: null,
		at: null,
		now: NOW,
		...more
	});
	const balance = (total: string | null, more: object = {}): object => ({
		totalUnits: total,
		availableUnits: total,
		receivableUnits: total === null ? null : '400',
		sendablePayments: null,
		onChainUnits: total === null ? null : '0',
		countedElsewhere: false,
		reason: null,
		...more
	});
	/** What `/state` says of units on chain that the wallet has no proof of. */
	const unproved = (units: string): object => ({
		assetId: ASSET,
		unit: UNIT,
		units,
		sendableUnits: null,
		sats: null,
		confirmations: null,
		reason: 'RECORDS_UNREADABLE'
	});
	/** Units of an asset in the wallet's records on chain, without their proof. */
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
				sending: [],
				arriving: [],
				onChain: { assets: [], reason: null },
				...both(NOTHING),
				othersClosing: 0,
				conversion: null,
				close: null,
				now: NOW
			});
			await onChain(booted, ASSET, 70n);
			expect((await state(booted)).onChain).to.deep.equal({
				assets: [unproved('70')],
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
				sending: [],
				arriving: [],
				onChain: { assets: [], reason: null },
				...both(NOTHING),
				othersClosing: 0,
				conversion: null,
				close: null,
				now: NOW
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
				unit: UNIT,
				channel: { channelId, state: 'open', held: false, closing: false },
				// How many payments its bitcoin carries, the engine does not say.
				assetBalance: balance('600', { onChainUnits: '70' }),
				sending: [],
				arriving: [],
				onChain: { assets: [unproved('70')], reason: null },
				send: { maxUnits: '600', reason: null },
				receive: { maxUnits: '400', reason: null },
				othersClosing: 0,
				conversion: null,
				close: null,
				now: NOW
			});
		});

		it('has them for an asset of a group too', async () => {
			const booted = await up();
			asset(booted, 2, { group: GROUP });
			expect(await state(booted)).to.deep.include({
				unit: UNIT,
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
				expect(answer).to.deep.include({ unit: UNIT });
				expect(answer.send.reason).to.equal(send);
				expect(answer.receive.reason).to.equal(receive);
				expect(answer.assetBalance?.sendablePayments).to.equal(
					send === 'CHANNEL_BITCOIN_SHORT' ? 0 : null
				);
				expect(answer.send.maxUnits === '0').to.equal(send !== null);
				expect(answer.receive.maxUnits === '0').to.equal(receive !== null);
			});

		/** Moves the bitcoin of one payment, out or in. */
		const carried = ({ node }: Booted, out: boolean): void => {
			const { info } = node.channels[0];
			info.localBalanceMsat += out ? -355_000n : 355_000n;
			info.remoteBalanceMsat += out ? 355_000n : -355_000n;
		};
		for (const [who, theirs, count] of [
			['the other side opened', { theirs: true }, 22],
			// It pays for the commitment, and for the place of a payment in it.
			['this side opened', {}, 20]
		] as const)
			it(`counts the payments that its bitcoin carries in a channel that ${who}: one less with each that goes out, one more with each that comes in`, async () => {
				const booted = await up();
				asset(booted, 2, {
					msat: [9_055_000n, 90_945_000n],
					row: { feeratePerKw: 253 },
					...theirs
				});
				const all = { maxUnits: '600', reason: null };
				for (let left = count; left >= 0; left--) {
					const { assetBalance, send, receive } = await state(booted);
					expect(assetBalance).to.include({
						sendablePayments: left,
						availableUnits: '600'
					});
					expect(send).to.deep.equal(
						left ? all : none('CHANNEL_BITCOIN_SHORT')
					);
					expect(receive).to.deep.equal({ maxUnits: '400', reason: null });
					if (left) carried(booted, true);
				}
				carried(booted, false);
				const { assetBalance, send } = await state(booted);
				expect(assetBalance).to.include({ sendablePayments: 1 });
				expect(send).to.deep.equal(all);
			});

		it('says in time too when the bitcoin of the other side carries no payment', async () => {
			for (const [theirs, least] of [
				[{}, 1_355_000n],
				[{ theirs: true }, 1_355_000n + 948_000n]
			] as const)
				for (const short of [0n, 1n]) {
					const booted = await up();
					const has = least - short;
					asset(booted, 2, {
						msat: [100_000_000n - has, has],
						row: { feeratePerKw: 253 },
						...theirs
					});
					expect((await state(booted)).receive, String(has)).to.deep.equal(
						short
							? none('PEER_CHANNEL_BITCOIN_SHORT')
							: { maxUnits: '400', reason: null }
					);
				}
		});

		it('has the side that opened the channel pay for the place of a payment under way', async () => {
			for (const [theirs, left] of [
				[{}, 0],
				[{ theirs: true }, 3]
			] as const) {
				const booted = await up();
				asset(booted, 2, {
					msat: [2_303_000n, 97_697_000n],
					row: { feeratePerKw: 253 },
					...theirs
				});
				const one = theirs.theirs ? 3 : 1;
				const count = async (): Promise<unknown> =>
					(await state(booted)).assetBalance?.sendablePayments;
				expect(await count()).to.equal(one);
				const { htlcs } = booted.node.channels[0].state as {
					htlcs: Map<string, object>;
				};
				htlcs.set('received-0', {
					id: 0n,
					direction: 'received',
					paymentHash: Buffer.alloc(32, 0x41),
					amountMsat: 355_000n
				});
				expect(await count()).to.equal(left);
			}
		});

		it('takes the word of the engine where it says how many there are', async () => {
			const booted = await up();
			asset(booted, 2, { row: { feeratePerKw: 253 } });
			const real = AssetLightningService.prototype.channels;
			const says = { sendablePayments: 3, receivablePayments: 1 };
			AssetLightningService.prototype.channels = function (
				this: never
			): ReturnType<typeof real> {
				return real.call(this).map((view) => ({ ...view, ...says }));
			};
			try {
				const open = await state(booted);
				expect(open.assetBalance).to.include({ sendablePayments: 3 });
				expect(open.send.reason).to.equal(null);
				expect(open.receive.reason).to.equal(null);
				Object.assign(says, { sendablePayments: 0, receivablePayments: 0 });
				expect(await state(booted)).to.deep.include({
					send: none('CHANNEL_BITCOIN_SHORT'),
					receive: none('PEER_CHANNEL_BITCOIN_SHORT')
				});
			} finally {
				AssetLightningService.prototype.channels = real;
			}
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
				unit: UNIT,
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
					unit: UNIT,
					channel: { channelId, state: 'waiting', held: true, closing: false },
					assetBalance: balance('600', {
						availableUnits: '0',
						receivableUnits: '0'
					}),
					sending: [],
					arriving: [],
					onChain: { assets: [], reason: null },
					...both(none('CHANNEL_HELD')),
					othersClosing: 0,
					// Its block has left the chain. The hold stays, also when it is back.
					conversion: known({ phase: 'uncertain', held: true }),
					close: null,
					now: NOW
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
					unit: UNIT,
					channel: { channelId, state: 'closing', held: false, closing: true },
					assetBalance: balance('600', {
						availableUnits: '0',
						receivableUnits: '0',
						countedElsewhere: true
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
				sending: [],
				arriving: [],
				onChain: { assets: [unproved('600')], reason: null },
				...both(NOTHING)
			});
		});

		describe('of a channel without units', () => {
			/** The wallet has spent them all, and then the channel ended as `state`. */
			const ended = (
				booted: Booted,
				word: 'CLOSED' | 'FORCE_CLOSED'
			): { channelId: string; closing: object } => {
				const channelId = asset(booted, 2, {
					units: [0n, 1000n],
					info: { state: word },
					row: { state: word }
				});
				return {
					channelId,
					closing: {
						unit: UNIT,
						channel: {
							channelId,
							state: 'closing',
							held: false,
							closing: true
						},
						assetBalance: balance('0', {
							receivableUnits: '0',
							countedElsewhere: true
						}),
						sending: [],
						arriving: [],
						...both(none('CHANNEL_CLOSING')),
						othersClosing: 0
					}
				};
			};
			const over = { unit: null, channel: null, othersClosing: 0 };

			it('says it closes, until its bitcoin is out of it', async () => {
				const booted = await up();
				const { channelId, closing } = ended(booted, 'FORCE_CLOSED');
				expect(await state(booted)).to.deep.include(closing);
				// The engine's word on the wallet's output of the commitment. It has
				// none after a restart, until it has read the chain again.
				let payoutSpent: boolean | undefined;
				booted.node.getChannelManager = (): object => ({
					assetOpeningCollateral: (id: Buffer): object | undefined =>
						payoutSpent !== undefined && id.toString('hex') === channelId
							? { funded: true, payoutSpent }
							: undefined
				});
				expect(await state(booted)).to.deep.include(closing);
				payoutSpent = false;
				expect(await state(booted)).to.deep.include(closing);
				payoutSpent = true;
				expect(await state(booted)).to.deep.include(over);
				payoutSpent = undefined;
				// What it has on record, six blocks deep.
				Object.assign(booted.node.channels[0].info, { closeRecovered: true });
				expect(await state(booted)).to.deep.include(over);
			});

			it('says one that both sides closed does, until the host has taken the close in', async () => {
				const booted = await up();
				const { channelId, closing } = ended(booted, 'CLOSED');
				expect(await state(booted)).to.deep.include(closing);
				takenIn(hostStore(booted.rows), channelId, '01'.repeat(32), TXID);
				expect(await state(booted)).to.deep.include(over);
			});

			it('is about the open channel beside it, and counts it', async () => {
				const booted = await up();
				ended(booted, 'FORCE_CLOSED');
				const channelId = plain(booted, 3);
				const answer = await state(booted);
				expect(answer.channel).to.include({ channelId, state: 'open' });
				expect(answer).to.include({ unit: 'bitcoin', othersClosing: 1 });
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
				sending: [],
				arriving: [],
				onChain: { assets: [], reason: null },
				...both({ maxUnits: null, reason: 'SEVERAL_CHANNELS' }),
				othersClosing: 0,
				conversion: null,
				close: null,
				now: NOW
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
					sending: [],
					arriving: [],
					onChain: { assets: [], reason: null },
					...both({ maxUnits: null, reason: 'RECORDS_UNREADABLE' }),
					othersClosing: 0,
					conversion: null,
					close: null,
					now: NOW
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
			const ATTEMPT = 'a1'.repeat(32);
			/** Has the host say more of a conversion than these rows let it. */
			const saying = async (
				more: object,
				run: () => Promise<void>
			): Promise<void> => {
				const real = AssetLightningService.prototype.conversionStatus;
				AssetLightningService.prototype.conversionStatus = function (
					this: never,
					id: Buffer
				): ReturnType<typeof real> {
					return { ...real.call(this, id)!, ...more };
				};
				try {
					await run();
				} finally {
					AssetLightningService.prototype.conversionStatus = real;
				}
			};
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
								attempt: ATTEMPT,
								direction: 'to-plain',
								candidateTxid: TXID,
								reason: 'what the peer wrote'
							}
						}
					});
					const answer = await state(booted);
					expect(answer).to.deep.include({
						unit: UNIT,
						channel: { channelId, state: 'open', held: false, closing: false },
						...both(none('SWITCH_IN_PROGRESS')),
						conversion: known({ phase, to: 'bitcoin', txid: TXID })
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
					conversion: {
						state: 'released',
						attempt: ATTEMPT,
						direction: 'to-asset'
					}
				});
				plain(booted, 2);
				expect(await state(booted)).to.deep.include({
					unit: 'bitcoin',
					channel: { channelId, state: 'waiting', held: false, closing: false },
					...both(none('SWITCH_IN_PROGRESS')),
					conversion: known({})
				});
				const trade = {
					assetId: FUNDED_ASSET,
					units: 5_000n,
					bitcoinMsat: 70_000_001n,
					feeSats: 900n,
					receiveUnits: 200n
				};
				const told = { id: quoteId.toString('hex'), to: ASSET };
				for (const [role, sides] of [
					[
						'taker',
						{
							gives: { sats: 70_001 },
							gets: { assetId: ASSET, units: '5000' },
							receiveUnits: '200',
							feeSats: 900,
							feeFromBalanceSats: 0
						}
					],
					// What the wallet behind a primary gives is not what the primary gives.
					['giver', {}]
				] as const)
					await saying(
						{
							host: {
								state: 'released',
								role,
								quoteId,
								reason: 'what the peer wrote',
								trade
							}
						},
						async () => {
							const answer = await state(booted);
							expect(answer.conversion).to.deep.equal(
								known({ ...told, ...sides })
							);
							expect(JSON.stringify(answer)).to.not.include('the peer wrote');
						}
					);
			});

			it('says that it does not know what comes back of a channel that closed first', async () => {
				for (const direction of ['to-asset', 'to-plain'] as const)
					for (const word of ['released', 'funded'] as const)
						for (const closed of ['FORCE_CLOSED', 'CLOSED'] as const) {
							const row: Partial<ChannelRow> = {
								state: closed,
								conversion: {
									state: word,
									attempt: ATTEMPT,
									direction,
									candidateTxid: TXID
								}
							};
							const closes = (wallet: Booted, seed: number): string =>
								direction === 'to-asset'
									? plain(wallet, seed, row)
									: asset(wallet, seed, { info: { state: closed }, row });
							// Until the host says which side of the switch came back. It does so for good.
							for (const close of ['asset', 'bitcoin']) {
								const told = await up();
								closes(told, 1);
								await saying({ close }, async () => {
									expect(await state(told)).to.deep.include({
										unit: null,
										channel: null,
										...both(NOTHING),
										othersClosing: 0,
										conversion: null
									});
								});
							}
							const booted = await up();
							const channelId = closes(booted, 1);
							expect(await state(booted)).to.deep.equal({
								unit: null,
								channel: {
									channelId,
									state: 'closing',
									held: false,
									closing: true
								},
								assetBalance: null,
								sending: [],
								arriving: [
									{
										channelId,
										...(direction === 'to-asset'
											? { assetId: null, unit: null }
											: { assetId: ASSET, unit: UNIT }),
										units: null,
										since: null,
										reason: 'CHANNEL_CLOSING'
									}
								],
								onChain: { assets: [], reason: null },
								...both({ maxUnits: null, reason: 'CHANNEL_CLOSING' }),
								othersClosing: 0,
								conversion: known({
									phase: 'closed',
									to: direction === 'to-asset' ? null : 'bitcoin',
									txid: TXID
								}),
								close: null,
								now: NOW
							});
							// There can be two until the host says what came back.
							closes(booted, 2);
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
							// What comes back from the others is in no amount.
							expect(answer.othersClosing).to.equal(2);
							await saying({ close: 'bitcoin' }, async () => {
								expect((await state(booted)).othersClosing).to.equal(0);
							});
						}
			});

			it('says a channel is held no more once it has closed, and shows the next one in its place', async () => {
				const closed = (
					word: 'adopted' | 'stuck' | 'reverted',
					direction: 'to-asset' | 'to-plain'
				): Partial<ChannelRow> => ({
					state: 'FORCE_CLOSED',
					conversion: {
						state: word,
						attempt: ATTEMPT,
						direction,
						candidateTxid: TXID,
						held: true
					}
				});
				for (const [holds, word, direction, counted] of [
					['bitcoin', 'adopted', 'to-plain', 1],
					// Held for an earlier switch: nobody ever says that it is over.
					['bitcoin', 'reverted', 'to-asset', 0],
					['asset', 'adopted', 'to-asset', 1],
					['asset', 'stuck', 'to-plain', 1]
				] as const) {
					const booted = await up();
					const row = closed(word, direction);
					const channelId =
						holds === 'bitcoin'
							? plain(booted, 1, row)
							: asset(booted, 1, { info: { state: 'FORCE_CLOSED' }, row });
					expect(await state(booted), word).to.deep.include({
						unit: null,
						channel: {
							channelId,
							state: 'closing',
							held: false,
							closing: true
						},
						...both({ maxUnits: null, reason: 'CHANNEL_CLOSING' }),
						conversion: known({
							phase: 'closed',
							to: direction === 'to-plain' ? 'bitcoin' : null,
							txid: TXID
						})
					});
					const next = plain(booted, 2);
					expect(await state(booted), word).to.deep.include({
						unit: 'bitcoin',
						channel: {
							channelId: next,
							state: 'open',
							held: false,
							closing: false
						},
						conversion: null,
						othersClosing: counted
					});
				}
				// One that can never confirm leaves the bitcoin where it was.
				const booted = await up();
				plain(booted, 1, closed('stuck', 'to-asset'));
				expect(await state(booted)).to.deep.include({
					unit: null,
					channel: null,
					...both(NOTHING),
					conversion: null,
					othersClosing: 0
				});
			});

			it('says so when it cannot read what a channel that switches back to bitcoin holds', async () => {
				const booted = await up();
				asset(booted, 2, {
					units: null,
					row: {
						conversion: {
							state: 'released',
							attempt: ATTEMPT,
							direction: 'to-plain',
							candidateTxid: TXID
						}
					}
				});
				expect(await state(booted)).to.deep.include({
					unit: null,
					assetBalance: balance(null, { reason: 'RECORDS_UNREADABLE' }),
					...both({ maxUnits: null, reason: 'RECORDS_UNREADABLE' }),
					conversion: known({
						phase: 'confirming',
						to: 'bitcoin',
						txid: TXID
					})
				});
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
				// It confirmed after all, and the wallet has settled its part.
				booted.channels[0].conversion = { state: 'reverted', held: true };
				await saying({ traded: 'everything' }, async () => {
					expect(await state(booted)).to.deep.include({
						...both(none('CHANNEL_HELD')),
						conversion: null
					});
				});
			});
		});

		it('is cued by a pass that finds it changed, and by no other', async () => {
			const flows = watchFlows();
			try {
				let ms = NOW;
				const booted = await up({ now: () => ms });
				const cues = (): unknown[] =>
					booted.events
						.filter(({ name }) => name === 'assets:state')
						.map(({ data }) => data);
				const pass = async (height: number): Promise<void> => {
					const before = flows.calls.length;
					booted.node.emit('block:processed', height);
					await booted.until(() => flows.calls.length === before + 4);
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
				booted.channels[0].conversion = { state: 'pending' };
				await pass(124);
				expect(cues()).to.have.length(3);
				// Only the phase of the switch is another.
				booted.channels[0].conversion = { state: 'released' };
				await pass(125);
				expect(cues()).to.have.length(4);
				// The wallet's own time beside it is no change of it.
				ms += 60_000;
				await pass(126);
				expect(cues()).to.have.length(4);
				expect((await state(booted)).conversion).to.include({ now: ms });
			} finally {
				flows.undo();
			}
		});
	});

	describe('GET /info', () => {
		const info = (booted: Booted): Promise<AssetExtensionInfo> =>
			booted.get<AssetExtensionInfo>('/info');

		it('says how a wallet is doing', async () => {
			const booted = await up();
			expect(await info(booted)).to.deep.equal({
				role: 'wallet',
				ready: true,
				reason: null,
				network: 'regtest',
				open: true,
				limits: null,
				provesBlocks: false,
				converts: null,
				primary: {
					peer: PRIMARY,
					connected: true,
					converts: null,
					reason: null
				},
				backup: { state: 'missing' },
				failing: [],
				now: NOW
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
			expect((await info(await up({ backup: 'app' }))).backup).to.deep.equal({
				state: 'unknown'
			});
		});
	});

	describe('GET /assets', () => {
		const IDS = [Buffer.alloc(32, 0x1a), Buffer.alloc(32, 0x2b)];
		const rows = IDS.map((id) => ({
			...unnamed(id.toString('hex')),
			bid: null,
			ask: null,
			priceAt: null,
			now: NOW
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
			const { resume } = AssetLightningService.prototype;
			const policies: { assets: object[] }[] = [];
			AssetLightningService.prototype.resume = function (
				this: AssetLightningService
			): Promise<void> {
				const { options } = this as unknown as {
					options: { primary: { assets: object[] } };
				};
				policies.push(options.primary);
				return resume.call(this);
			};
			try {
				const booted = await up({ role: 'primary', primaryPeer: undefined });
				await booted.until(() => policies.length > 0);
				expect(await list(booted)).to.deep.equal([]);
				// No part gives the policy an asset yet.
				policies[0].assets.push(
					{ asset: { assetId: IDS[0] } },
					{ asset: { groupKey: GROUP } },
					{ asset: { assetId: IDS[1] } }
				);
				expect(await list(booted)).to.deep.equal(rows);
			} finally {
				AssetLightningService.prototype.resume = resume;
			}
		});
	});
});
