import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { asset as assets, store } from 'doberge';
import type {
	AssetExtensionAssets,
	AssetExtensionInfo,
	AssetExtensionOptions,
	AssetExtensionRow,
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
	ordinary,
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

	/** Without what the primary offers: it gives no answer here, which takes the module a while to know. */
	const state = async (
		booted: Booted
	): Promise<Omit<AssetExtensionState, 'offers'>> => {
		const { offers: _, ...answer } =
			await booted.get<AssetExtensionState>('/state');
		return answer;
	};
	const EMPTY = { assets: [], bitcoinChannels: [], unknown: [], now: NOW };
	/** The one row there is. */
	const row = async (booted: Booted): Promise<AssetExtensionRow> => {
		const { assets: rows, unknown } = await state(booted);
		expect(unknown).to.deep.equal([]);
		expect(rows.map(({ assetId }) => assetId)).to.deep.equal([ASSET]);
		return rows[0];
	};
	/** An open channel with 600 units of this side's and 400 of the other's, as it is shown. */
	const channelOf = (channelId: string, more: object = {}): object => ({
		channelId,
		peer: PRIMARY,
		state: 'open',
		held: false,
		closing: false,
		sats: null,
		units: '600',
		receivableUnits: '400',
		sendablePayments: null,
		arriving: null,
		switch: null,
		close: null,
		...more
	});
	const balance = (units: string | null): object => ({
		units,
		inChannels: units,
		arriving: '0',
		onChain: '0',
		sending: '0',
		reason: null
	});
	/** The row of an asset that is ready, with its channels. */
	const rowOf = (channels: object[], more: object = {}): object => ({
		assetId: ASSET,
		unit: UNIT,
		offered: null,
		stage: 'ready',
		reason: null,
		progress: null,
		balance: balance('600'),
		send: { maxUnits: '600', reason: null },
		receive: { maxUnits: '400', reason: null },
		onChain: null,
		channels,
		...more
	});
	/** This side's bitcoin in a channel of 300,000 sats. */
	const sats = (own: number): Partial<ChannelRow> => ({
		localBalanceMsat: 1_000n * BigInt(own),
		remoteBalanceMsat: 300_000_000n - 1_000n * BigInt(own)
	});
	/** A switch that this module has not begun: only the host's word is known. */
	const known = (
		channelId: string,
		more: Partial<AssetExtensionSwitch>
	): AssetExtensionSwitch => ({
		id: null,
		channelId,
		phase: 'confirming',
		assetId: null,
		from: null,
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
		it('has no row without a channel, and one for what lies on chain', async () => {
			const booted = await up();
			expect(await state(booted)).to.deep.equal(EMPTY);
			await onChain(booted, ASSET, 70n);
			expect(await row(booted)).to.deep.equal({
				assetId: ASSET,
				unit: UNIT,
				offered: null,
				stage: 'none',
				reason: null,
				progress: null,
				balance: { ...balance('70'), inChannels: '0', onChain: '70' },
				...both(none('NO_CHANNEL')),
				// The wallet has no proof of it.
				onChain: {
					sendableUnits: null,
					sats: null,
					confirmations: null,
					reason: 'RECORDS_UNREADABLE'
				},
				channels: []
			});
		});

		it('has the bitcoin channels with the primary that can switch, the one with the most first, and no other', async () => {
			const booted = await up();
			plain(booted, 1, { peerPubkey: STRANGER });
			ordinary(booted, 2);
			expect(await state(booted)).to.deep.equal(EMPTY);
			const few = plain(booted, 3, sats(10_000));
			const most = plain(booted, 4, sats(20_000));
			const bitcoin = (channelId: string, own: number): object =>
				channelOf(channelId, {
					sats: own,
					units: null,
					receivableUnits: null
				});
			expect(await state(booted)).to.deep.equal({
				...EMPTY,
				bitcoinChannels: [bitcoin(most, 20_000), bitcoin(few, 10_000)]
			});
			// One that closes can switch no more, and is gone once it has closed:
			// the wallet shows by itself what it gave back.
			booted.channels[3].state = 'NEGOTIATING_CLOSING';
			expect((await state(booted)).bitcoinChannels).to.deep.equal([
				bitcoin(few, 10_000),
				{ ...bitcoin(most, 20_000), state: 'closing', closing: true }
			]);
			booted.channels[3].state = 'CLOSED';
			booted.channels[2].state = 'FORCE_CLOSED';
			expect(await state(booted)).to.deep.equal(EMPTY);
		});

		it("has the units of an asset's channel, and what one payment can carry", async () => {
			const booted = await up();
			// The bitcoin channel beside it is none of its own.
			const beside = plain(booted, 1);
			const channelId = asset(booted, 2, { row: sats(6_550) });
			await onChain(booted, ASSET, 70n);
			const { assets: rows, bitcoinChannels } = await state(booted);
			expect(rows).to.deep.equal([
				{
					assetId: ASSET,
					unit: UNIT,
					offered: null,
					stage: 'ready',
					reason: null,
					progress: null,
					balance: { ...balance('670'), inChannels: '600', onChain: '70' },
					send: { maxUnits: '600', reason: null },
					receive: { maxUnits: '400', reason: null },
					onChain: {
						sendableUnits: null,
						sats: null,
						confirmations: null,
						reason: 'RECORDS_UNREADABLE'
					},
					// How many payments its bitcoin carries, the engine does not say.
					channels: [channelOf(channelId, { sats: 6_550 })]
				}
			]);
			expect(bitcoinChannels.map((each) => each.channelId)).to.deep.equal([
				beside
			]);
		});

		it('has them for an asset of a group too', async () => {
			const booted = await up();
			asset(booted, 2, { group: GROUP });
			expect(await row(booted)).to.deep.include({
				unit: UNIT,
				send: { maxUnits: '600', reason: null },
				receive: { maxUnits: '400', reason: null }
			});
		});

		it('sends nothing of what payments have set aside', async () => {
			const booted = await up();
			asset(booted, 2);
			const real = AssetLightningService.prototype.channels;
			AssetLightningService.prototype.channels = function (
				this: never
			): ReturnType<typeof real> {
				return real.call(this).map((view) => ({ ...view, reserved: 600n }));
			};
			try {
				expect(await row(booted)).to.deep.include({
					balance: balance('600'),
					send: none('INSUFFICIENT_OUTBOUND')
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
				const answer = await row(booted);
				expect(answer).to.include({ stage: 'ready', reason: null });
				expect(answer.send.reason).to.equal(send);
				expect(answer.receive.reason).to.equal(receive);
				expect(answer.channels[0].sendablePayments).to.equal(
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
					const { channels, send, receive } = await row(booted);
					expect(channels[0]).to.include({
						sendablePayments: left,
						units: '600'
					});
					expect(send).to.deep.equal(
						left ? all : none('CHANNEL_BITCOIN_SHORT')
					);
					expect(receive).to.deep.equal({ maxUnits: '400', reason: null });
					if (left) carried(booted, true);
				}
				carried(booted, false);
				const { channels, send } = await row(booted);
				expect(channels[0]).to.include({ sendablePayments: 1 });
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
					expect((await row(booted)).receive, String(has)).to.deep.equal(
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
					(await row(booted)).channels[0].sendablePayments;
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
				const open = await row(booted);
				expect(open.channels[0]).to.include({ sendablePayments: 3 });
				expect(open.send.reason).to.equal(null);
				expect(open.receive.reason).to.equal(null);
				Object.assign(says, { sendablePayments: 0, receivablePayments: 0 });
				expect(await row(booted)).to.deep.include({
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
				expect((await row(booted)).send).to.deep.equal(
					none('CHANNEL_PAYMENTS_FULL')
				);
			} finally {
				AssetLightningService.prototype.paymentLimits = real;
			}
		});

		it('keeps an asset ready, with its units, while the primary is away or the channel gets ready', async () => {
			const booted = await up({}, { online: false });
			const channelId = asset(booted, 2);
			const ready = { stage: 'ready', reason: null, balance: balance('600') };
			expect(await row(booted)).to.deep.include({
				...ready,
				...both(none('PEER_UNREACHABLE')),
				channels: [channelOf(channelId)]
			});
			booted.node.peers.push({ pubkey: PRIMARY, remoteInit: {} } as never);
			for (const word of [
				'CHANNEL_READY',
				'AWAITING_REESTABLISH',
				'SPLICING'
			]) {
				Object.assign(booted.node.channels[0].info, { state: word });
				expect(await row(booted)).to.deep.include({
					...ready,
					...both(none('CHANNEL_SETTLING')),
					channels: [channelOf(channelId, { state: 'waiting' })]
				});
			}
			// Open by its state, and not one the host makes a payment over.
			Object.assign(booted.node.channels[0].info, { state: 'NORMAL' });
			const { paymentLimits } = AssetLightningService.prototype;
			AssetLightningService.prototype.paymentLimits = (): never[] => [];
			try {
				expect(await row(booted)).to.deep.include({
					...ready,
					...both(none('CHANNEL_SETTLING')),
					channels: [channelOf(channelId)]
				});
			} finally {
				AssetLightningService.prototype.paymentLimits = paymentLimits;
			}
		});

		it('takes no channel for one with the primary while nobody says who that is, and shows those of an asset', async () => {
			for (const primaryPeer of [
				undefined,
				(): never => {
					throw new Error('not now');
				}
			]) {
				const booted = await up({ primaryPeer });
				plain(booted, 1);
				expect(await booted.get('/state')).to.deep.equal({
					...EMPTY,
					offers: { at: null, reason: 'NO_PRIMARY' }
				});
				asset(booted, 2);
				expect(await row(booted)).to.include({ stage: 'ready' });
			}
		});

		it('has the channels of all the wallets of a primary', async () => {
			const booted = await up({ role: 'primary', primaryPeer: undefined });
			const ids = [
				plain(booted, 1, { ...sats(20_000), peerPubkey: STRANGER }),
				plain(booted, 2, sats(10_000))
			];
			asset(booted, 3, { info: { peerPubkey: STRANGER } });
			asset(booted, 4, { units: [1n, 2n] });
			const answer = await booted.get<AssetExtensionState>('/state');
			expect(answer.offers).to.equal(null);
			expect(
				answer.bitcoinChannels.map(({ channelId }) => channelId)
			).to.deep.equal(ids);
			const [{ balance: sum, channels }, ...more] = answer.assets;
			expect(more).to.deep.equal([]);
			expect(sum).to.deep.equal(balance('601'));
			expect(channels).to.have.length(2);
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
				const [channel] = (await state(booted)).bitcoinChannels;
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
				expect(await row(booted)).to.deep.equal(
					rowOf(
						[
							channelOf(channelId, {
								state: 'waiting',
								held: true,
								receivableUnits: '0',
								// Its block has left the chain. The hold stays, also when it is
								// back. Without a direction nobody knows what it held before.
								switch: known(channelId, {
									phase: 'uncertain',
									assetId: ASSET,
									held: true
								})
							})
						],
						{
							stage: 'wrong',
							reason: 'CHANNEL_HELD',
							...both(none('CHANNEL_HELD'))
						}
					)
				);
			}
			// One that holds bitcoin can be held as well: its row alone says so.
			const booted = await up();
			plain(booted, 1, {
				state: 'ERRORED',
				conversion: { state: 'adopted', held: true }
			});
			const { unknown, ...others } = await state(booted);
			expect(others).to.deep.equal({
				assets: [],
				bitcoinChannels: [],
				now: NOW
			});
			expect(unknown).to.have.nested.property('0.held', true);
		});

		it('says a channel has failed, and not that it has no bitcoin', async () => {
			const booted = await up();
			// The engine lists no bitcoin of a channel whose data it lost.
			const channelId = asset(booted, 2, {
				info: { state: 'ERRORED', localBalanceMsat: 0n },
				row: { localBalanceMsat: 0n, remoteBalanceMsat: 0n }
			});
			expect(await row(booted)).to.deep.equal(
				rowOf(
					[channelOf(channelId, { state: 'failed', receivableUnits: '0' })],
					{
						stage: 'wrong',
						reason: 'CHANNEL_FAILED',
						...both(none('CHANNEL_FAILED'))
					}
				)
			);
		});

		it('says that an asset closes, until its units are all back on chain', async () => {
			const booted = await up();
			const channelId = asset(booted, 2);
			const { info } = booted.node.channels[0];
			const closing = {
				stage: 'closing',
				reason: null,
				...both(none('CHANNEL_CLOSING'))
			};
			for (const word of [
				'SHUTTING_DOWN',
				'NEGOTIATING_CLOSING',
				'FORCE_CLOSED'
			] as const) {
				Object.assign(info, { state: word });
				booted.channels[0].state = word;
				const answer = await row(booted);
				expect(answer, word).to.deep.include(closing);
				expect(answer.progress).to.include({ step: 'closing' });
				expect(answer.balance).to.include({ units: '600', arriving: '600' });
				expect(answer.channels).to.have.length(1);
				expect(answer.channels[0]).to.include({
					channelId,
					state: 'closing',
					closing: true,
					// What it had.
					units: '600',
					receivableUnits: '0'
				});
			}
			// The engine keeps the row of a closed channel for good.
			Object.assign(info, { closeRecovered: true });
			await onChain(booted, ASSET, 600n);
			expect(await row(booted)).to.deep.include({
				stage: 'none',
				progress: null,
				balance: { ...balance('600'), inChannels: '0', onChain: '600' },
				...both(none('NO_CHANNEL')),
				channels: []
			});
		});

		describe('of a channel without units', () => {
			/** The wallet has spent them all, and then the channel ended as `state`. */
			const ended = (booted: Booted, word: 'CLOSED' | 'FORCE_CLOSED'): string =>
				asset(booted, 2, {
					units: [0n, 1000n],
					info: { state: word },
					row: { state: word }
				});
			const closes = async (booted: Booted): Promise<void> => {
				const answer = await row(booted);
				expect(answer).to.deep.include({
					stage: 'closing',
					...both(none('CHANNEL_CLOSING'))
				});
				expect(answer.balance).to.include({ units: '0', arriving: '0' });
				expect(answer.channels[0]).to.include({ units: '0', arriving: null });
			};

			it('says it closes, until its bitcoin is out of it', async () => {
				const booted = await up();
				const channelId = ended(booted, 'FORCE_CLOSED');
				await closes(booted);
				// The engine's word on the wallet's output of the commitment. It has
				// none after a restart, until it has read the chain again.
				let payoutSpent: boolean | undefined;
				booted.node.getChannelManager = (): object => ({
					assetOpeningCollateral: (id: Buffer): object | undefined =>
						payoutSpent !== undefined && id.toString('hex') === channelId
							? { funded: true, payoutSpent }
							: undefined
				});
				await closes(booted);
				payoutSpent = false;
				await closes(booted);
				payoutSpent = true;
				expect(await state(booted)).to.deep.equal(EMPTY);
				payoutSpent = undefined;
				// What it has on record, six blocks deep.
				Object.assign(booted.node.channels[0].info, { closeRecovered: true });
				expect(await state(booted)).to.deep.equal(EMPTY);
			});

			it('says one that both sides closed does, until the host has taken the close in', async () => {
				const booted = await up();
				const channelId = ended(booted, 'CLOSED');
				await closes(booted);
				takenIn(hostStore(booted.rows), channelId, '01'.repeat(32), TXID);
				expect(await state(booted)).to.deep.equal(EMPTY);
			});
		});

		it('goes by the live channel of an asset while another one closes, and has both', async () => {
			const booted = await up();
			const old = asset(booted, 2, { info: { state: 'FORCE_CLOSED' } });
			const live = asset(booted, 3, { units: [10n, 20n] });
			const answer = await row(booted);
			expect(answer).to.deep.include({
				stage: 'ready',
				progress: null,
				send: { maxUnits: '10', reason: null },
				receive: { maxUnits: '20', reason: null }
			});
			expect(answer.balance).to.include({
				units: '610',
				inChannels: '10',
				arriving: '600'
			});
			expect(answer.channels.map(({ channelId }) => channelId)).to.deep.equal([
				live,
				old
			]);
		});

		it('adds up two channels of one asset', async () => {
			const booted = await up();
			asset(booted, 2, { row: sats(1_000) });
			asset(booted, 3, { units: [10n, 20n], row: sats(2_000) });
			const answer = await row(booted);
			expect(answer).to.deep.include({
				stage: 'ready',
				balance: balance('610'),
				// One payment goes out over both, and comes in over one of them.
				send: { maxUnits: '610', reason: null },
				receive: { maxUnits: '400', reason: null }
			});
			expect(answer.channels.map(({ sats: own }) => own)).to.deep.equal([
				2_000, 1_000
			]);
			for (const { info } of booted.node.channels)
				Object.assign(info, { state: 'FORCE_CLOSED' });
			const closed = await row(booted);
			expect(closed).to.include({ stage: 'closing' });
			expect(closed.balance).to.include({ units: '610', arriving: '610' });
		});

		it('goes by whichever of two channels has something to send, or room', async () => {
			const booted = await up();
			asset(booted, 2, { units: [0n, 400n], row: sats(2_000) });
			asset(booted, 3, { units: [600n, 0n], row: sats(1_000) });
			const answer = await row(booted);
			expect(answer).to.deep.include({
				balance: balance('600'),
				send: { maxUnits: '600', reason: null },
				receive: { maxUnits: '400', reason: null }
			});
			expect(answer.channels.map(({ units }) => units)).to.deep.equal([
				'0',
				'600'
			]);
		});

		it('says so when it cannot read what a channel holds, and never bitcoin or 0', async () => {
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
					...EMPTY,
					unknown: [
						channelOf(channelId, { units: null, receivableUnits: null })
					]
				});
			}
		});

		it('says so when it cannot read what lies on chain', async () => {
			const booted = await up();
			asset(booted, 2);
			await onChain(booted, ASSET, 70n);
			const rows = viewOf(booted.rows);
			for (const { key } of rows.list('t/asset/')) rows.set(key, '{');
			const reason = 'RECORDS_UNREADABLE';
			expect(await row(booted)).to.deep.include({
				stage: 'ready',
				balance: {
					...balance('600'),
					units: null,
					onChain: null,
					reason
				},
				onChain: {
					sendableUnits: null,
					sats: null,
					confirmations: null,
					reason
				},
				send: { maxUnits: '600', reason: null }
			});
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
			const progress = (step: string, more: object = {}): object => ({
				step,
				confirmations: null,
				needed: 3,
				reason: null,
				since: null,
				...more
			});
			const wrong = (reason: string): object => ({
				stage: 'wrong',
				reason,
				progress: null
			});
			const back = {
				stage: 'closing',
				reason: null,
				progress: progress('switching-back')
			};

			it('back to bitcoin has the units still, says how far it is, and that no payment runs', async () => {
				for (const [word, phase, stage] of [
					['pending', 'agreeing', back],
					['released', 'confirming', back],
					['funded', 'confirming', back],
					['cancelled', 'cancelling', back],
					['stuck', 'stuck', wrong('SWITCH_FAILED')],
					['unreadable', 'uncertain', wrong('RECORDS_UNREADABLE')],
					['a later one' as 'pending', 'uncertain', wrong('RECORDS_UNREADABLE')]
				] as const) {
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
					const answer = await row(booted);
					expect(answer, word).to.deep.equal(
						rowOf(
							[
								channelOf(channelId, {
									receivableUnits: '0',
									switch: known(channelId, {
										phase,
										assetId: ASSET,
										from: ASSET,
										to: 'bitcoin',
										txid: TXID
									})
								})
							],
							{ ...stage, ...both(none('SWITCH_IN_PROGRESS')) }
						)
					);
					expect(JSON.stringify(answer)).to.not.include('the peer wrote');
				}
			});

			it('to an asset stands in the row of that asset, and not among the bitcoin channels', async () => {
				const booted = await up({ primaryPeer: undefined });
				const quoteId = Buffer.alloc(32, 0x4e);
				const channelId = plain(booted, 1, {
					state: 'ERRORED',
					...sats(10_000),
					conversion: {
						state: 'released',
						attempt: ATTEMPT,
						direction: 'to-asset'
					}
				});
				// Nobody says of which one: there is bitcoin in it all the same.
				expect((await state(booted)).unknown).to.deep.equal([
					channelOf(channelId, {
						state: 'waiting',
						sats: 10_000,
						units: '0',
						receivableUnits: '0',
						switch: known(channelId, { from: 'bitcoin' })
					})
				]);
				const trade = {
					assetId: FUNDED_ASSET,
					units: 5_000n,
					bitcoinMsat: 70_000_001n,
					feeSats: 900n,
					receiveUnits: 200n
				};
				const told = {
					id: quoteId.toString('hex'),
					assetId: ASSET,
					from: 'bitcoin',
					to: ASSET
				};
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
							expect(answer).to.deep.include({
								bitcoinChannels: [],
								unknown: []
							});
							expect(answer.assets).to.deep.equal([
								rowOf(
									[
										channelOf(channelId, {
											state: 'waiting',
											sats: 10_000,
											units: '0',
											receivableUnits: '0',
											switch: known(channelId, { ...told, ...sides })
										})
									],
									{
										stage: 'setting-up',
										progress: progress('switching'),
										balance: balance('0'),
										...both(none('SWITCH_IN_PROGRESS'))
									}
								)
							]);
							expect(JSON.stringify(answer)).to.not.include('the peer wrote');
						}
					);
			});

			it('says that it does not know what comes back of a channel that closed first', async () => {
				for (const direction of ['to-asset', 'to-plain'] as const)
					for (const word of ['released', 'funded'] as const)
						for (const closed of ['FORCE_CLOSED', 'CLOSED'] as const) {
							const made: Partial<ChannelRow> = {
								state: closed,
								conversion: {
									state: word,
									attempt: ATTEMPT,
									direction,
									candidateTxid: TXID
								}
							};
							const isBack = direction === 'to-plain';
							const closes = (wallet: Booted, seed: number): string =>
								isBack
									? asset(wallet, seed, { info: { state: closed }, row: made })
									: plain(wallet, seed, made);
							// Until the host says which side of the switch came back. It does so for good.
							for (const close of ['asset', 'bitcoin']) {
								const told = await up();
								closes(told, 1);
								await saying({ close }, async () => {
									expect(await state(told)).to.deep.equal(EMPTY);
								});
							}
							const booted = await up();
							const channelId = closes(booted, 1);
							const shown = channelOf(channelId, {
								state: 'closing',
								closing: true,
								// What it had, of one that held the asset.
								units: isBack ? '600' : null,
								receivableUnits: isBack ? '0' : null,
								arriving: {
									units: null,
									since: null,
									reason: 'CHANNEL_CLOSING'
								},
								switch: known(channelId, {
									phase: 'closed',
									...(isBack
										? { assetId: ASSET, from: ASSET, to: 'bitcoin' }
										: { from: 'bitcoin' }),
									txid: TXID
								})
							});
							const answer = await state(booted);
							if (isBack) {
								expect(answer.assets).to.deep.equal([
									rowOf([shown], {
										stage: 'closing',
										progress: progress('closing', { needed: 7 }),
										balance: {
											...balance(null),
											inChannels: '0',
											arriving: null,
											reason: 'CHANNEL_CLOSING'
										},
										...both(none('CHANNEL_CLOSING'))
									})
								]);
								expect(answer.unknown).to.deep.equal([]);
							} else {
								// Nor of which asset.
								expect(answer.assets).to.deep.equal([]);
								expect(answer.unknown).to.deep.equal([shown]);
							}
							// A new one beside it is the one that a switch takes.
							const next = plain(booted, 3);
							expect(
								(await state(booted)).bitcoinChannels.map(
									(each) => each.channelId
								)
							).to.deep.equal([next]);
							await saying({ close: 'bitcoin' }, async () => {
								const last = await state(booted);
								expect([...last.assets, ...last.unknown]).to.deep.equal([]);
							});
						}
			});

			it('says a channel is held no more once it has closed', async () => {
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
				for (const [holds, word, direction] of [
					['bitcoin', 'adopted', 'to-plain'],
					// Held for an earlier switch: nobody ever says that it is over.
					['bitcoin', 'reverted', 'to-asset'],
					['asset', 'adopted', 'to-asset'],
					['asset', 'stuck', 'to-plain']
				] as const) {
					const booted = await up();
					const made = closed(word, direction);
					const channelId =
						holds === 'bitcoin'
							? plain(booted, 1, made)
							: asset(booted, 1, {
									info: { state: 'FORCE_CLOSED' },
									row: made
								});
					const answer = await state(booted);
					const [channel, ...more] = [
						...answer.assets.flatMap(({ channels }) => channels),
						...answer.unknown,
						...answer.bitcoinChannels
					];
					expect(more).to.deep.equal([]);
					expect(channel, word).to.include({
						channelId,
						state: 'closing',
						held: false,
						closing: true
					});
					expect(channel.switch, word).to.include({
						phase: 'closed',
						txid: TXID
					});
				}
				// One that can never confirm leaves the bitcoin where it was.
				const booted = await up();
				plain(booted, 1, closed('stuck', 'to-asset'));
				expect(await state(booted)).to.deep.equal(EMPTY);
			});

			it('says so when it cannot read what a channel that switches back to bitcoin holds', async () => {
				const booted = await up();
				const channelId = asset(booted, 2, {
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
				expect(await state(booted)).to.deep.equal({
					...EMPTY,
					unknown: [
						channelOf(channelId, {
							units: null,
							receivableUnits: null,
							switch: known(channelId, {
								phase: 'confirming',
								to: 'bitcoin',
								txid: TXID
							})
						})
					]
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
					const { stage, send, channels } = await row(booted);
					expect(stage).to.equal('ready');
					expect(send).to.deep.equal({ maxUnits: '600', reason: null });
					expect(channels[0].switch).to.equal(null);
				}
				// It confirmed after all, and the wallet has settled its part.
				booted.channels[0].conversion = { state: 'reverted', held: true };
				await saying({ traded: 'everything' }, async () => {
					const { send, channels } = await row(booted);
					expect(send).to.deep.equal(none('CHANNEL_HELD'));
					expect(channels[0].switch).to.equal(null);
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
				const [channel] = (await row(booted)).channels;
				expect(channel.switch).to.include({ now: ms });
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
