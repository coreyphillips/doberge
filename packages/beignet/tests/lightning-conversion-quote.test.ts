import * as native from 'beignet/lightning';
import { createHash } from 'crypto';
import { expect } from 'chai';
import { lightning, mssmt, rfq, TapError } from 'ts-tap';
import { formatHeight, peerFormat } from '../../../tests/unit/joint_format';
import {
	createAssetLightningHost,
	lightningStore,
	type AssetLightningHost
} from '../src/lightning';
import {
	conversionMarkerOf,
	conversionMarkerRecord
} from '../src/lightning-conversion-quote';
import { rejectWordOf } from '../src/lightning-conversion-reasons';
import {
	conversionTermsDigest,
	conversionTermsOf
} from '../src/lightning-conversion-terms';
import {
	conversionAttemptKey,
	conversionCoinsKey,
	conversionEraKey,
	conversionQuotaKey,
	conversionQuoteUseKey
} from '../src/lightning-dual-conversion-store';
import { dualRecoveryPrefix } from '../src/lightning-dual-backup';
import { DualConversionHost } from '../src/lightning-dual-conversion';
import type {
	IAssetConversionTerms,
	IAssetNode,
	IAuxiliaryChannelConfig
} from '../src/lightning-engine';
import {
	AssetPayments,
	primaryNodePrice,
	type PrimaryAssetPrice
} from '../src/lightning-payments';
import {
	coinAt,
	ASSET,
	CHANNEL,
	conversionAccepted,
	conversionRequest,
	conversionSide,
	facts,
	GIVER,
	MOST,
	NOMINAL,
	NOW,
	OTHER_ASSET,
	ownedCoins,
	ownedRecords,
	roomRecord,
	TAKER,
	TAKER_HEX,
	termsContext,
	TXID,
	type ConversionQuoteOptions,
	type ConversionSide,
	type KeptIn
} from './lightning-conversion-fixture';
import { bip86, mintedCoin } from './lightning-conversion-world';
import {
	ENGINE_API,
	engineStatesItsOwnContract,
	fakeBackend,
	fakeChannel,
	fakeNode,
	fakeWallet,
	FUNDED_ASSET,
	GROUP,
	innards,
	KEY,
	payable,
	peerInvoice,
	quotingPeer,
	startedService,
	tick,
	withAssetEngine,
	type FakeNode,
	type Started
} from './lightning-fakes';
import {
	alias,
	closePrimaries,
	OUT_ID,
	PAY_ID,
	profilePrimary,
	OTHER
} from './lightning-profile-fixture';

const { V0, V1 } = mssmt.BranchVersion;
/** The code of an error (`Error` for one with none) and its text. */
const spoken = (error: unknown): string =>
	`${(error as TapError).code ?? 'Error'} ${(error as Error).message.replace(
		/^ERR_[A-Z_]+: /,
		''
	)}`;
/** The code and text of a refusal, or 'priced'. */
const outcome = async (call: Promise<unknown> | unknown): Promise<string> => {
	try {
		await call;
	} catch (error) {
		return spoken(error);
	}
	return 'priced';
};
/** The same, and the word its reject carries. */
const refusal = async (
	call: Promise<unknown>
): Promise<[string, string | undefined]> => {
	try {
		await call;
	} catch (error) {
		return [spoken(error), rejectWordOf(error)];
	}
	return ['priced', undefined];
};
const worth = (units: bigint, rate: rfq.FixedPoint): bigint =>
	rfq.unitsToMilliSatoshi({ coefficient: units, scale: 0 }, rate);
const REFUSED = 'ERR_BEIGNET_LN_CONVERSION_REFUSED';
const NONE = 'ERR_BEIGNET_LN_NO_QUOTE this node gives no conversion quote';
const PAST_OUT =
	'ERR_BEIGNET_LN_PRICE_BOUND live quotes would commit this node to pay out more of the asset than maxUnitsOut';
const PAST_IN =
	'ERR_BEIGNET_LN_PRICE_BOUND live quotes would commit this node to take in more of the asset than maxUnitsIn';
const PLACES =
	'ERR_LIGHTNING_TOO_MANY_REQUESTS the peer holds as many quotes of this node as one peer may';
/** One percent each side of the mid: the bid 99, the ask 101 units a sat. */
const BID: rfq.FixedPoint = { coefficient: 99_000_000n, scale: 0 };
const ASK: rfq.FixedPoint = { coefficient: 101_000_000n, scale: 0 };

const entry = (over: Partial<PrimaryAssetPrice> = {}): PrimaryAssetPrice => ({
	asset: { assetId: ASSET },
	rate: (): rfq.FixedPoint => NOMINAL,
	spreadPpm: 10_000,
	maxUnitsOut: 10_000_000n,
	maxUnitsIn: 10_000_000n,
	lifetimeSeconds: 600,
	...over
});

/**
 * The wire bytes of a conversion to an asset before a request could ask for
 * units beside the sale: a wallet's request, and a primary's accept of it at
 * `entry()`. Made by the build before that record.
 */
const REQUEST_BEFORE =
	'00010102203131313131313131313131313131313131313131313131313131313131313131040102060800000000000004600920a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a50d2000000000000000000000000000000000000000000000000000000000000000001008ffffffffffffffff1f0100fe000100012501cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd000003e8';
const ACCEPT_BEFORE =
	'000101022031313131313131313131313131313131313131313131313131313131313131310408000000000000046006400000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000008050005e69ec00a0609174876e8000b0800000000000f1b30';
/** The record of 65,539 for `units` as either message carries it, its last. */
const wired = (units: bigint): string =>
	'fe00010003' + '09' + '01' + units.toString(16).padStart(16, '0');
/** The same request as a wallet sends it now. */
const REQUEST_NOW = REQUEST_BEFORE + wired(MOST);

/** A giver's price over a channel with the taker: plain to an asset, the profile's to bitcoin. */
interface Giving {
	side: ConversionSide;
	/** What the price's payment branch reads as the peer's channels. */
	channels: Record<string, unknown>[];
	price: (
		request: rfq.QuoteRequest,
		peer?: Buffer
	) => Promise<lightning.AssetQuotePrice>;
	/** Prices `request` and keeps the quote, as the rfq server does. */
	serve: (
		request: rfq.QuoteRequest,
		peer?: Buffer
	) => Promise<lightning.AssetQuotePrice>;
	request: (options?: ConversionQuoteOptions) => rfq.QuoteRequest;
	/** Marks a quote used by an attempt, as a giver's verify does. */
	use: (request: rfq.QuoteRequest) => void;
}
const giving = async (
	toAsset = true,
	assets: PrimaryAssetPrice[] = [entry()],
	units: { local: bigint; peer: bigint } = { local: 100_000n, peer: 500_000n },
	keptIn?: KeptIn
): Promise<Giving> => {
	const side = await conversionSide({ keptIn });
	side.rows = [
		{
			channelId: Buffer.from(CHANNEL, 'hex'),
			peerPubkey: TAKER_HEX,
			// As the engine lists them open: a plain final channel NORMAL, an
			// asset channel of the splice profile CHANNEL_READY at most (a
			// string: the pin's ChannelState has no such member).
			state: toAsset
				? native.channel.ChannelState.NORMAL
				: ('CHANNEL_READY' as never),
			fundingSatoshis: 1_000_000n,
			localBalanceMsat: 400_000_000n,
			remoteBalanceMsat: 600_000_000n,
			isOpener: false,
			...(toAsset ? {} : { auxiliary: true as const })
		}
	];
	// Units enough for the whole capacity, each coin with its proofs.
	side.records = ownedRecords(20_000_000n);
	side.history = (): number => 1_000;
	if (!toAsset) side.ledger(false, [{ assetId: ASSET, ...units }]);
	const channels: Record<string, unknown>[] = [];
	const price = primaryNodePrice(
		{
			quotes: side.book,
			listChannels: () => [],
			matches: () => true,
			paymentChannels: () => channels as never
		},
		{ assets, now: () => side.clock.now },
		side.host
	);
	const call = async (
		request: rfq.QuoteRequest,
		peer: Buffer = TAKER
	): Promise<lightning.AssetQuotePrice> => price(peer, request);
	return {
		side,
		channels,
		price: call,
		serve: async (
			request,
			peer = TAKER
		): Promise<lightning.AssetQuotePrice> => {
			const priced = await call(request, peer);
			const buy = request.transferType === rfq.TransferType.ReceivePayment;
			side.book.put(
				new rfq.QuoteSession(peer, request, side.clock.now).receive(
					peer,
					rfq.RFQ_ACCEPT_TYPE,
					rfq.encodeAccept({
						version: 1,
						id: request.id,
						expiry: priced.expiry,
						signature: Buffer.alloc(64),
						inAssetRate: buy ? priced.assetRate : rfq.BTC_RATE,
						outAssetRate: buy ? rfq.BTC_RATE : priced.assetRate,
						maxInAsset: priced.maxInAsset,
						unknownOddTypes: priced.unknownOddTypes
					}),
					side.clock.now
				) as rfq.AcceptedQuote,
				'local'
			);
			return priced;
		},
		request: (options = {}): rfq.QuoteRequest =>
			conversionRequest({
				toAsset,
				expiry: side.clock.now + 120n,
				...options
			}),
		use: (request): void =>
			side.store.transaction((tx) => {
				const attempt = 'ef'.repeat(32);
				tx.put(
					conversionQuoteUseKey(TAKER_HEX, request.id.toString('hex')),
					JSON.stringify({ version: 1, attempt })
				);
				tx.put(
					conversionAttemptKey(attempt),
					JSON.stringify({
						version: 1,
						attempt,
						channelId: CHANNEL,
						state: 'verified'
					})
				);
			})
	};
};
/** The giver's wallet was restored from a backup that held another channel's payout. */
const restored = (g: Giving): void =>
	g.side.store.transaction((tx) => {
		tx.put(dualRecoveryPrefix + '9f'.repeat(32), '{}');
		tx.put(
			'tap/channel/v1/restored',
			JSON.stringify({ version: 1, at: '1000' })
		);
	});
/** A payment request of the taker: to be paid `units` of the asset, or to pay `msat` with it. */
const paymentRequest = (
	seed: number,
	options: { sell?: boolean; units?: bigint; msat?: bigint; now?: bigint } = {}
): rfq.QuoteRequest => ({
	version: 1,
	id: Buffer.alloc(32, seed),
	transferType: options.sell
		? rfq.TransferType.PayInvoice
		: rfq.TransferType.ReceivePayment,
	expiry: (options.now ?? 1_000n) + 120n,
	inAsset: options.sell ? { assetId: Buffer.alloc(32) } : { assetId: ASSET },
	outAsset: options.sell ? { assetId: ASSET } : { assetId: Buffer.alloc(32) },
	maxInAsset: options.sell
		? (options.msat ?? 100_000n)
		: (options.units ?? 100n)
});

describe('the conversion quote kind (#2151 T1b)', () => {
	describe('P1: a giver prices a conversion quote', () => {
		it('to an asset at the bid, its fill the most units the capacity buys, living as long as asked within the entry', async () => {
			const g = await giving();
			const priced = await g.price(g.request());
			expect(priced.assetRate).to.deep.equal(BID);
			expect(priced.maxInAsset).to.equal(990_000n);
			expect(worth(990_000n, BID) <= 1_000_000_000n).to.equal(true);
			expect(worth(990_001n, BID) > 1_000_000_000n).to.equal(true);
			expect(priced.expiry).to.equal(1_120n);
			// A longer request is held to the entry's lifetime.
			g.side.clock.now += 200n;
			const later = await g.price(
				g.request({ seed: 0x32, expiry: g.side.clock.now + 3_000n })
			);
			expect(later.expiry).to.equal(g.side.clock.now + 600n);
			// No payment adjustment: a mid of a fine scale gives the plain bid.
			const fine = await giving(true, [
				entry({ rate: () => ({ coefficient: 123_456_789n, scale: 3 }) })
			]);
			const bid = await fine.price(fine.request());
			expect(bid.assetRate).to.deep.equal({
				coefficient: (123_456_789n * 990_000n) / 1_000_000n,
				scale: 3
			});
		});

		it('lives ten minutes at most, whatever its entry and the request say, and names that end to a wallet that asked for more', async () => {
			for (const toAsset of [true, false])
				for (const [lifetimeSeconds, lives] of [
					[undefined, 600n],
					[3_600, 600n],
					[601, 600n],
					[599, 599n]
				] as [number | undefined, bigint][]) {
					const g = await giving(toAsset, [entry({ lifetimeSeconds })]);
					const { now } = g.side.clock;
					// Kept as the wallet's own session takes it.
					const priced = await g.serve(g.request({ expiry: now + 3_600n }));
					const at = `${toAsset} ${lifetimeSeconds}`;
					expect(priced.expiry, at).to.equal(now + lives);
					const [{ accept }] = g.side.book.list();
					expect(
						rfq.decodeAccept(Buffer.from(accept, 'hex')).expiry,
						at
					).to.equal(now + lives);
				}
		});

		it("holds its units against the terms of the start, at the channel's own commitment feerate, whichever side opened the channel", async () => {
			const sales: string[] = [];
			for (const feerate of [253, 5_000])
				for (const sats of [1_000_000n, 100_000n])
					for (const isOpener of [false, true]) {
						const g = await giving();
						const own = String(400n * sats);
						const wallets = String(600n * sats);
						Object.assign(g.side.rows[0], {
							isOpener,
							fundingSatoshis: sats,
							localBalanceMsat: BigInt(own),
							remoteBalanceMsat: BigInt(wallets),
							fundingTxid: TXID,
							fundingOutputIndex: 1
						});
						g.side.feerate = feerate;
						let quoted: IAssetConversionTerms | undefined;
						const { host } = g.side;
						const covers = host.covers.bind(host);
						host.covers = (records, terms): Promise<void> => {
							quoted = terms;
							return covers(records, terms);
						};
						await g.serve(g.request());
						// The wallet starts it, over the channel as its engine reads it.
						const read = facts({
							commitmentFeeratePerKw: feerate,
							parentValueSats: String(sats),
							balanceMsat: isOpener
								? { opener: own, acceptor: wallets }
								: { opener: wallets, acceptor: own }
						});
						const context = termsContext({ isOpener: !isOpener, facts: read });
						context.parent.stateNumber = '0';
						const started = conversionTermsOf(context, read, {
							...g.side.book.list()[0],
							origin: 'peer'
						});
						const at = `${feerate} ${sats} ${isOpener}`;
						expect(
							{ ...quoted, targetType: read.targetType },
							at
						).to.deep.equal(started);
						const [units] = started.firstCommitment.units!;
						sales.push(`${at} ${isOpener ? units.acceptor : units.opener}`);
					}
			// The feerate moves the sale, in a small channel for either side.
			expect(sales).to.deep.equal([
				'253 1000000 false 573706',
				'253 1000000 true 574645',
				'253 100000 false 48016',
				'253 100000 true 48955',
				'5000 1000000 false 568349',
				'5000 1000000 true 574645',
				'5000 100000 false 40293',
				'5000 100000 true 46589'
			]);
		});

		it('to bitcoin at the ask, rounded up, its fill what every unit of the channel fetches', async () => {
			const g = await giving(false);
			const priced = await g.price(g.request());
			expect(priced.assetRate).to.deep.equal(ASK);
			expect(priced.maxInAsset).to.equal(worth(600_000n, ASK));
			const odd = await giving(false, [
				entry({ rate: () => ({ coefficient: 100_000_001n, scale: 0 }) })
			]);
			expect((await odd.price(odd.request())).assetRate).to.deep.equal({
				coefficient: 101_000_002n,
				scale: 0
			});
		});

		it('to bitcoin from a wallet without a unit whatever is left of the limit, good for the least that an accept can name, and holds none of the limit', async () => {
			const none = { local: 600_000n, peer: 0n };
			const last = { local: 599_999n, peer: 1n };
			// 100 sats that the wallet pays bring the node 101 units.
			for (const [maxUnitsIn, pays] of [
				[0n, PAST_IN],
				[100n, PAST_IN],
				[101n, 'priced']
			] as const)
				for (const kept of [true, false]) {
					const g = await giving(false, [entry({ maxUnitsIn })], none);
					g.channels.push({
						peerPubkey: TAKER_HEX,
						state: native.channel.ChannelState.NORMAL,
						localAssetBalance: 200n,
						remoteAssetBalance: 200n,
						dustLimitSatoshis: 354n
					});
					const row = `${maxUnitsIn} ${kept}`;
					expect(
						await g[kept ? 'serve' : 'price'](g.request()),
						row
					).to.deep.equal({ assetRate: ASK, expiry: 1_120n, maxInAsset: 1n });
					expect(
						await outcome(
							g.price(paymentRequest(0x61, { sell: true, msat: 100_000n }))
						),
						row
					).to.equal(pays);
					// The last unit sells the whole channel, as any does.
					const one = await giving(false, [entry({ maxUnitsIn })], last);
					expect(await outcome(one.price(one.request())), row).to.equal(
						PAST_IN
					);
				}
			const whole = await giving(
				false,
				[entry({ maxUnitsIn: 600_000n })],
				last
			);
			expect((await whole.price(whole.request())).maxInAsset).to.equal(
				worth(600_000n, ASK)
			);
			// Nor is it more than one of the channel's quotes, or without a price.
			const g = await giving(false, [entry()], none);
			await g.serve(g.request());
			expect(await refusal(g.price(g.request({ seed: 0x32 })))).to.deep.equal([
				'ERR_BEIGNET_LN_PRICE_BOUND the channel has a live conversion quote',
				'live-quote'
			]);
			expect(g.side.conversionRows()[conversionQuotaKey(CHANNEL)]).to.equal(
				JSON.stringify({ version: 1, day: 0, count: 1 })
			);
			const stopped = await giving(
				false,
				[
					entry({
						rate: () => {
							throw new Error('it is stopped');
						}
					})
				],
				none
			);
			expect(await refusal(stopped.price(stopped.request()))).to.deep.equal([
				'Error it is stopped',
				'no-price'
			]);
		});

		// TF1 (G-B): the engine lists an asset opening and a converted era to
		// an asset at CHANNEL_READY when open, never NORMAL.
		it('to bitcoin over an asset channel at CHANNEL_READY, as the engine lists the splice profile open, and still at NORMAL, as it lists an overlay channel', async () => {
			const g = await giving(false);
			expect(g.side.rows[0]).to.include({
				state: 'CHANNEL_READY',
				auxiliary: true
			});
			expect(await outcome(g.price(g.request()))).to.equal('priced');
			const overlay = await giving(false);
			overlay.side.rows[0].state = native.channel.ChannelState.NORMAL;
			expect(await outcome(overlay.price(overlay.request()))).to.equal(
				'priced'
			);
			// A bitcoin channel is open at NORMAL, to an asset; at
			// CHANNEL_READY it is refused (the refusal table).
			const plain = await giving();
			expect(plain.side.rows[0].state).to.equal(
				native.channel.ChannelState.NORMAL
			);
			expect(await outcome(plain.price(plain.request()))).to.equal('priced');
		});

		it("counts a live conversion quote against maxUnitsOut and maxUnitsIn, in the book and before it, and never against what the peer's channels hold for payments", async () => {
			for (const kept of [true, false]) {
				// 990,000 units of the conversion and 100 of the payment.
				for (const [bound, answer] of [
					[
						990_099n,
						'ERR_BEIGNET_LN_PRICE_BOUND live quotes would commit this node to pay out more of the asset than maxUnitsOut'
					],
					[990_100n, 'priced']
				] as const) {
					const g = await giving(true, [entry({ maxUnitsOut: bound })]);
					// The peer's channels hold 200 units for payments.
					g.channels.push({
						peerPubkey: TAKER_HEX,
						state: native.channel.ChannelState.NORMAL,
						localAssetBalance: 200n,
						remoteAssetBalance: 200n,
						dustLimitSatoshis: 354n
					});
					const conversion = g.request();
					if (kept) await g.serve(conversion);
					else await g.price(conversion);
					expect(
						await outcome(g.price(paymentRequest(0x61))),
						`${kept ? 'in the book' : 'priced'}, bound ${bound}`
					).to.equal(answer);
				}
			}
			// To bitcoin: 599,999 units of the conversion and 101 of the payment.
			for (const kept of [true, false])
				for (const [bound, answer] of [
					[
						600_099n,
						'ERR_BEIGNET_LN_PRICE_BOUND live quotes would commit this node to take in more of the asset than maxUnitsIn'
					],
					[600_100n, 'priced']
				] as const) {
					const g = await giving(false, [entry({ maxUnitsIn: bound })]);
					g.channels.push({
						peerPubkey: TAKER_HEX,
						state: native.channel.ChannelState.NORMAL,
						localAssetBalance: 200n,
						remoteAssetBalance: 200n,
						dustLimitSatoshis: 354n
					});
					const conversion = g.request();
					if (kept) await g.serve(conversion);
					else await g.price(conversion);
					expect(
						await outcome(g.price(paymentRequest(0x61, { sell: true }))),
						`${kept ? 'in the book' : 'priced'}, bound ${bound}`
					).to.equal(answer);
				}
		});

		it('refuses, before any await and spending nothing, a malformed marker or feerate, a group key, a channel that is not open with the peer, any on a restored wallet, an ordinary one, a type that does not fit, a live conversion, and to bitcoin a ledger it cannot convert', async () => {
			const cases: [
				string,
				string,
				(g: Giving) => rfq.QuoteRequest,
				boolean?
			][] = [
				[
					'marker',
					'ERR_BEIGNET_LN_INVALID the conversion quote marker is not 37 bytes',
					(g): rfq.QuoteRequest => g.request({ marker: Buffer.alloc(36, 1) })
				],
				[
					'feerate',
					'ERR_BEIGNET_LN_INVALID the conversion quote feerate is not from 253 to 100000 sat/kw',
					(g): rfq.QuoteRequest => {
						const value = conversionMarkerRecord({
							channelId: CHANNEL,
							feeratePerKw: 253
						}).value;
						value.writeUInt32BE(252, 33);
						return g.request({ marker: value });
					}
				],
				[
					'group key',
					'ERR_BEIGNET_LN_INVALID a conversion quote names an asset ID, not a group key',
					(g): rfq.QuoteRequest => g.request({ asset: { groupKey: GROUP } })
				],
				[
					'an ask for room of 8 bytes',
					`${REFUSED} the room to be paid in the conversion quote is no version 1 record of 9 bytes`,
					(g): rfq.QuoteRequest => g.request({ ask: Buffer.alloc(8, 1) })
				],
				[
					'an ask for room of another version',
					`${REFUSED} the room to be paid in the conversion quote is no version 1 record of 9 bytes`,
					(g): rfq.QuoteRequest => g.request({ ask: Buffer.alloc(9, 2) })
				],
				[
					'an ask for room to bitcoin',
					`${REFUSED} a conversion quote to bitcoin has no room to be paid`,
					(g): rfq.QuoteRequest => g.request({ ask: MOST }),
					false
				],
				[
					'no row',
					'ERR_BEIGNET_LN_UNKNOWN_CHANNEL the conversion quote names no open channel with the peer',
					(g): rfq.QuoteRequest => {
						g.side.rows = [];
						return g.request();
					}
				],
				[
					'another peer',
					'ERR_BEIGNET_LN_UNKNOWN_CHANNEL the conversion quote names no open channel with the peer',
					(g): rfq.QuoteRequest => {
						g.side.rows[0].peerPubkey = OTHER.toString('hex');
						return g.request();
					}
				],
				[
					'not open',
					'ERR_BEIGNET_LN_UNKNOWN_CHANNEL the conversion quote names no open channel with the peer',
					(g): rfq.QuoteRequest => {
						g.side.rows[0].state = 'AWAITING_REESTABLISH' as never;
						return g.request();
					}
				],
				...[true, false].flatMap(
					(
						toAsset
					): [string, string, (g: Giving) => rfq.QuoteRequest, boolean][] => [
						[
							`a wallet restored from a backup, to ${toAsset ? 'an asset' : 'bitcoin'}`,
							`${REFUSED} A restored payout wallet cannot convert a channel`,
							(g): rfq.QuoteRequest => {
								restored(g);
								return g.request();
							},
							toAsset
						],
						[
							`an ordinary channel, to ${toAsset ? 'an asset' : 'bitcoin'}`,
							`${REFUSED} Asset conversion requires a final channel, not an ordinary one`,
							(g): rfq.QuoteRequest => {
								g.side.ordinary = true;
								return g.request();
							},
							toAsset
						]
					]
				),
				[
					'to an asset over an asset channel',
					`${REFUSED} an asset channel converts to bitcoin, not to an asset`,
					(g): rfq.QuoteRequest => {
						g.side.rows[0].auxiliary = true;
						return g.request();
					}
				],
				[
					'to bitcoin over a bitcoin channel',
					`${REFUSED} a bitcoin channel converts to an asset, not to bitcoin`,
					(g): rfq.QuoteRequest => {
						delete g.side.rows[0].auxiliary;
						// Open as a bitcoin channel, so the kind is what refuses.
						g.side.rows[0].state = native.channel.ChannelState.NORMAL;
						return g.request();
					},
					false
				],
				// TF1 (G-B): an asset channel is open at CHANNEL_READY only, and
				// a bitcoin channel at NORMAL only.
				...(
					[
						'AWAITING_TX_SIGNATURES',
						'SPLICING',
						'AWAITING_FUNDING_CONFIRMED',
						'AWAITING_CHANNEL_READY',
						'AWAITING_REESTABLISH',
						'ERRORED',
						'SHUTTING_DOWN',
						'NEGOTIATING_CLOSING',
						'CLOSED',
						'FORCE_CLOSED'
					] as const
				).map(
					(
						state
					): [string, string, (g: Giving) => rfq.QuoteRequest, boolean] => [
						`an asset channel at ${state}`,
						'ERR_BEIGNET_LN_UNKNOWN_CHANNEL the conversion quote names no open channel with the peer',
						(g): rfq.QuoteRequest => {
							g.side.rows[0].state = state as never;
							return g.request();
						},
						false
					]
				),
				[
					'an asset channel at CHANNEL_READY with another peer',
					'ERR_BEIGNET_LN_UNKNOWN_CHANNEL the conversion quote names no open channel with the peer',
					(g): rfq.QuoteRequest => {
						g.side.rows[0].state = 'CHANNEL_READY' as never;
						g.side.rows[0].peerPubkey = OTHER.toString('hex');
						return g.request();
					},
					false
				],
				[
					'a bitcoin channel at CHANNEL_READY, to an asset',
					'ERR_BEIGNET_LN_UNKNOWN_CHANNEL the conversion quote names no open channel with the peer',
					(g): rfq.QuoteRequest => {
						g.side.rows[0].state = 'CHANNEL_READY' as never;
						return g.request();
					}
				],
				...(['pending', 'released', 'funded'] as const).map(
					(state): [string, string, (g: Giving) => rfq.QuoteRequest] => [
						state,
						`${REFUSED} A conversion of this channel is in progress`,
						(g): rfq.QuoteRequest => {
							g.side.rows[0].conversion = { state };
							return g.request();
						}
					]
				),
				[
					'held',
					`${REFUSED} A conversion of this channel is in progress`,
					(g): rfq.QuoteRequest => {
						g.side.rows[0].conversion = { state: 'adopted', held: true };
						return g.request();
					}
				],
				[
					'no ledger',
					`${REFUSED} the asset ledger of the channel cannot be read`,
					(g): rfq.QuoteRequest => {
						g.side.backend.rows.clear();
						return g.request();
					},
					false
				],
				// An era row that does not read: the current era's view is
				// unreadable (#2151 T5b4c), where any era row refused as converted.
				[
					'an era head that does not read',
					`${REFUSED} the asset ledger of the channel cannot be read`,
					(g): rfq.QuoteRequest => {
						g.side.store.transaction((tx) =>
							tx.put(conversionEraKey(CHANNEL), '"era"')
						);
						return g.request();
					},
					false
				],
				[
					'another asset',
					`${REFUSED} Asset conversion quote names another asset`,
					(g): rfq.QuoteRequest =>
						g.request({ asset: { assetId: OTHER_ASSET } }),
					false
				]
			];
			for (const [name, answer, made, toAsset] of cases) {
				const g = await giving(toAsset ?? true);
				const request = made(g);
				const listed = g.side.records;
				let read = 0;
				g.side.wallet.stores.assets.listAssets = async (): Promise<
					typeof listed
				> => {
					read++;
					return listed;
				};
				const before = g.side.conversionRows();
				expect(await outcome(g.price(request)), name).to.equal(answer);
				expect(read, name).to.equal(0);
				// No quote counted for the day.
				expect(g.side.conversionRows(), name).to.deep.equal(before);
				expect(before, name).not.to.have.property(conversionQuotaKey(CHANNEL));
			}
			// Several issuances, to bitcoin.
			const several = await giving(false);
			several.side.backend.rows.clear();
			several.side.ledger(false, [
				{ assetId: ASSET, local: 1n, peer: 1n },
				{ assetId: OTHER_ASSET, local: 1n, peer: 1n }
			]);
			expect(await outcome(several.price(several.request()))).to.equal(
				`${REFUSED} Asset conversion of several issuances needs a later version`
			);
			// A conversion that ended, or one no attempt holds, leaves the channel free.
			for (const conversion of [
				{ state: 'pending', orphan: true },
				{ state: 'withdrawn' },
				{ state: 'adopted' }
			] as const) {
				const g = await giving();
				g.side.rows[0].conversion = conversion;
				expect(await outcome(g.price(g.request()))).to.equal('priced');
			}
			// What a group-key request spent: nothing, so the next is priced.
			const g = await giving();
			await outcome(g.price(g.request({ asset: { groupKey: GROUP } })));
			expect(await outcome(g.price(g.request({ seed: 0x32 })))).to.equal(
				'priced'
			);
		});

		it('refuses, spending nothing, a request whose accept its own session would refuse: a smaller maximum, fill or kill, a minimum or a rate limit', async () => {
			for (const odd of [
				{ maxInAsset: 1_000n },
				{ executionPolicy: rfq.ExecutionPolicy.FillOrKill },
				{ minInAsset: 10n ** 12n },
				{ assetRateLimit: { coefficient: 10n ** 15n, scale: 0 } }
			]) {
				const g = await giving();
				// As the rfq server does: priced, then kept through its session.
				expect(
					await outcome(g.serve({ ...g.request(), ...odd })),
					Object.keys(odd)[0]
				).to.equal(
					'ERR_BEIGNET_LN_INVALID a conversion request asks the most, immediate or cancel, with no minimum or rate limit'
				);
				expect(g.side.book.list(), Object.keys(odd)[0]).to.deep.equal([]);
				expect(g.side.conversionRows(), Object.keys(odd)[0]).to.deep.equal({});
				expect(
					await outcome(g.price(g.request({ seed: 0x32 }))),
					Object.keys(odd)[0]
				).to.equal('priced');
			}
		});

		it("prices by the entry of the asset ID or its group: to an asset the group of the units the giver holds, to bitcoin the channel's where the giver holds none", async () => {
			const byGroup = [entry({ asset: { groupKey: GROUP } })];
			const toAsset = await giving(true, byGroup);
			expect(await outcome(toAsset.price(toAsset.request()))).to.equal(
				'ERR_BEIGNET_LN_NO_QUOTE this node gives no price for that asset'
			);
			toAsset.side.records = ownedRecords(2_000_000n, ASSET, GROUP);
			expect(
				await outcome(toAsset.price(toAsset.request({ seed: 0x32 })))
			).to.equal('priced');
			// To bitcoin over a channel whose issuance the giver never held.
			const toBitcoin = await giving(false, byGroup);
			toBitcoin.side.backend.rows.clear();
			const { profileStore } = await import('./lightning-profile-fixture');
			profileStore(toBitcoin.side.store, {
				channelId: Buffer.from(CHANNEL, 'hex'),
				initiator: false,
				assets: [{ assetId: ASSET, local: 100_000n, peer: 500_000n }],
				group: GROUP,
				head: {
					stateNumber: 7n,
					balances: [{ assetId: ASSET, local: 100_000n, peer: 500_000n }]
				}
			});
			expect(await outcome(toBitcoin.price(toBitcoin.request()))).to.equal(
				'priced'
			);
			// The entry of the ID first, beside its group's.
			const both = await giving(true, [
				entry({ asset: { groupKey: GROUP }, spreadPpm: 0 }),
				entry()
			]);
			both.side.records = ownedRecords(2_000_000n, ASSET, GROUP);
			expect((await both.price(both.request())).assetRate).to.deep.equal(BID);
			const none = await giving(true, [
				entry({ asset: { assetId: OTHER_ASSET } })
			]);
			expect(await outcome(none.price(none.request()))).to.equal(
				'ERR_BEIGNET_LN_NO_QUOTE this node gives no price for that asset'
			);
		});

		it('refuses an alias another quote has, a second live unused quote for the channel, a fill of nothing and one past the bound', async () => {
			const tail = Buffer.alloc(8, 0x77);
			const id = (head: number): Buffer =>
				Buffer.concat([Buffer.alloc(24, head), tail]);
			// The alias of a quote in the book, and of one priced and not yet kept.
			const g = await giving();
			await g.serve(g.request({ id: id(1) }));
			g.use(g.request({ id: id(1) }));
			expect(await outcome(g.price(g.request({ id: id(2) })))).to.equal(
				'ERR_LIGHTNING_QUOTE_CONFLICT the short channel id of this quote ID is already that of another quote'
			);
			const p = await giving();
			await p.price(p.request({ id: id(1) }));
			expect(await outcome(p.price(p.request({ id: id(2) })))).to.equal(
				'ERR_LIGHTNING_QUOTE_CONFLICT the short channel id of this quote ID is already that of another quote'
			);
			// One live unused conversion quote for the channel, in the book or
			// priced; the next once the first is used, or its time is over.
			const live = await giving();
			const first = live.request();
			await live.serve(first);
			const busy = `ERR_BEIGNET_LN_PRICE_BOUND the channel has a live conversion quote`;
			expect(await outcome(live.price(live.request({ seed: 0x32 })))).to.equal(
				busy
			);
			live.use(first);
			expect(await outcome(live.price(live.request({ seed: 0x33 })))).to.equal(
				'priced'
			);
			expect(await outcome(live.price(live.request({ seed: 0x34 })))).to.equal(
				busy
			);
			live.side.clock.now += 121n;
			expect(await outcome(live.price(live.request({ seed: 0x35 })))).to.equal(
				'priced'
			);
			// A rate that converts no unit.
			const coarse = await giving(true, [
				entry({ rate: () => ({ coefficient: 1n, scale: 0 }) })
			]);
			expect(await outcome(coarse.price(coarse.request()))).to.equal(
				'ERR_BEIGNET_LN_RATE_TOO_COARSE at this rate the channel converts no unit'
			);
			const empty = await giving(false, [entry()], { local: 0n, peer: 0n });
			expect(await outcome(empty.price(empty.request()))).to.equal(
				'ERR_BEIGNET_LN_RATE_TOO_COARSE at this rate the channel converts no unit'
			);
			// Past the bound alone.
			const bound = await giving(true, [entry({ maxUnitsOut: 989_999n })]);
			expect(await outcome(bound.price(bound.request()))).to.equal(
				'ERR_BEIGNET_LN_PRICE_BOUND live quotes would commit this node to pay out more of the asset than maxUnitsOut'
			);
			const fits = await giving(true, [entry({ maxUnitsOut: 990_000n })]);
			expect(await outcome(fits.price(fits.request()))).to.equal('priced');
			// None of these refusals counted a quote for the day.
			for (const refused of [g, p, coarse, empty, bound])
				expect(
					refused.side.conversionRows()[conversionQuotaKey(CHANNEL)]
				).to.equal(
					refused === g || refused === p
						? JSON.stringify({ version: 1, day: 0, count: 1 })
						: undefined
				);
		});

		it("gives a channel 24 conversion quotes a UTC day, the 25th refused and the next day's given", async () => {
			const g = await giving();
			for (let n = 0; n < 24; n++) {
				expect(
					await outcome(g.price(g.request({ seed: 0x40 + n }))),
					`quote ${n + 1}`
				).to.equal('priced');
				// Each one's time over before the next.
				g.side.clock.now += 121n;
			}
			expect(g.side.conversionRows()[conversionQuotaKey(CHANNEL)]).to.equal(
				JSON.stringify({ version: 1, day: 0, count: 24 })
			);
			expect(await outcome(g.price(g.request({ seed: 0x60 })))).to.equal(
				'ERR_BEIGNET_LN_PRICE_BOUND the channel has had its conversion quotes for the day'
			);
			g.side.clock.now = 86_400n + 1_000n;
			expect(await outcome(g.price(g.request({ seed: 0x61 })))).to.equal(
				'priced'
			);
			expect(g.side.conversionRows()[conversionQuotaKey(CHANNEL)]).to.equal(
				JSON.stringify({ version: 1, day: 1, count: 1 })
			);
			// A count that does not read refuses the price, failing closed.
			g.side.store.transaction((tx) =>
				tx.put(conversionQuotaKey(CHANNEL), '{"version":2}')
			);
			g.side.clock.now += 121n;
			expect(await outcome(g.price(g.request({ seed: 0x62 })))).to.equal(
				'Error Unreadable asset conversion quota'
			);
		});

		describe('what a refusal tells the asking wallet', () => {
			const told = (
				g: Giving,
				request: rfq.QuoteRequest = g.request()
			): ReturnType<typeof refusal> => refusal(g.price(request));
			/** Each proof read of `g` from here on. */
			const reads = (g: Giving): string[] => {
				const read: string[] = [];
				const history = g.side.history!;
				g.side.history = (outpoint): number | undefined => {
					read.push(outpoint);
					return history(outpoint);
				};
				return read;
			};
			const counted = (g: Giving): string | undefined =>
				g.side.conversionRows()[conversionQuotaKey(CHANNEL)];
			const quota = (count: number): string =>
				JSON.stringify({ version: 1, day: 0, count });
			const TOO_FEW = `${REFUSED} Asset conversion giver holds too few units to sell`;
			const NO_PROOF = `${REFUSED} Asset conversion giver units differ from their history or key`;
			const RESERVE = `${REFUSED} Asset conversion requires both sides at their channel reserve`;
			/** What the primary says of itself, whose words the wallet reads of the other side. */
			const PEER_OLDER = `${REFUSED} the peer does not make the newer transition proof format: update the other side`;
			const OWN_OLDER = `${REFUSED} the peer makes the newer transition proof format, and this wallet was not made to (splitTreeActivationHeight)`;
			/** `count` quotes to be paid 100 units each, which the wallet has. */
			const quotes = async (g: Giving, count: number): Promise<void> => {
				g.channels.push({
					peerPubkey: TAKER_HEX,
					state: native.channel.ChannelState.NORMAL,
					localAssetBalance: 1_000n,
					remoteAssetBalance: 1_000n,
					dustLimitSatoshis: 354n
				});
				for (let n = 0; n < count; n++) await g.serve(paymentRequest(0x61 + n));
			};

			it('is one word for what a person can act on, and nothing for the rest', async () => {
				const cases: {
					name: string;
					says: string;
					word?: string;
					assets?: PrimaryAssetPrice[];
					toAsset?: false;
					/** Proofs it reads before it answers. */
					reads?: number;
					before?: (g: Giving) => void | Promise<unknown>;
				}[] = [
					{
						name: 'an asset it trades no more',
						says: 'ERR_BEIGNET_LN_NO_QUOTE this node gives no price for that asset',
						word: 'no-price',
						assets: [entry({ asset: { assetId: OTHER_ASSET } })]
					},
					{
						name: 'a price that is too old',
						says: 'Error the last price is 900 seconds old',
						word: 'no-price',
						assets: [
							entry({
								rate: () => {
									throw Error('the last price is 900 seconds old');
								}
							})
						]
					},
					{
						name: 'a price of nothing',
						says: 'ERR_RFQ_RATE rate must be positive',
						word: 'no-price',
						assets: [entry({ rate: () => ({ coefficient: 0n, scale: 0 }) })]
					},
					{
						name: 'a live quote of the channel',
						says: 'ERR_BEIGNET_LN_PRICE_BOUND the channel has a live conversion quote',
						word: 'live-quote',
						before: (g) => g.serve(g.request({ seed: 0x21 }))
					},
					{
						name: 'the quotes of the day given',
						says: 'ERR_BEIGNET_LN_PRICE_BOUND the channel has had its conversion quotes for the day',
						word: 'daily-limit',
						before: (g) =>
							g.side.store.transaction((tx) =>
								tx.put(conversionQuotaKey(CHANNEL), quota(24))
							)
					},
					{
						name: 'a wallet that does not make the newer proof format',
						says: PEER_OLDER,
						word: 'outdated',
						before: (g) => g.side.format(V1, V0)
					},
					{
						name: 'a primary that does not make it',
						says: OWN_OLDER,
						word: 'peer-outdated',
						before: (g) => g.side.format(V0, V1)
					},
					{
						name: "the primary's side below its reserve",
						says: RESERVE,
						word: 'below-reserve',
						before: (g) =>
							void Object.assign(g.side.rows[0], {
								localBalanceMsat: 9_999_999n,
								remoteBalanceMsat: 990_000_001n
							})
					},
					{
						name: "the wallet's side below its reserve and its commitment's cost",
						says: RESERVE,
						word: 'below-reserve',
						before: (g) =>
							void Object.assign(g.side.rows[0], {
								localBalanceMsat: 989_096_001n,
								remoteBalanceMsat: 10_903_999n
							})
					},
					{
						name: "the wallet's side below what its commitment costs at the channel's own feerate",
						says: RESERVE,
						word: 'below-reserve',
						before: (g): void => {
							g.side.feerate = 5_000;
							Object.assign(g.side.rows[0], {
								localBalanceMsat: 985_000_000n,
								remoteBalanceMsat: 15_000_000n
							});
						}
					},
					{
						name: 'more units than the operator ever lets it sell',
						says: PAST_OUT,
						word: 'primary-short',
						assets: [entry({ maxUnitsOut: 989_999n })]
					},
					{
						name: 'more units than it sells on a whole day',
						says: PAST_OUT,
						word: 'primary-short',
						assets: [
							entry({
								maxUnitsOut: 1n,
								startOfDay: { out: 989_999n, in: 990_000n }
							})
						]
					},
					{
						name: 'more units than the day has left to sell',
						says: PAST_OUT,
						word: 'daily-limit',
						assets: [
							entry({
								maxUnitsOut: 989_999n,
								startOfDay: { out: 990_000n, in: 0n }
							})
						]
					},
					{
						name: 'an asset it sells nothing of',
						says: PAST_OUT,
						word: 'no-price',
						assets: [entry({ maxUnitsOut: 0n })]
					},
					{
						name: 'units that another quote holds',
						says: PAST_OUT,
						word: 'live-quote',
						assets: [entry({ maxUnitsOut: 990_099n })],
						before: (g) => quotes(g, 1)
					},
					{
						name: 'as many quotes as one wallet may have',
						says: PLACES,
						word: 'live-quote',
						before: (g) => quotes(g, 8)
					},
					{
						name: 'too few units',
						says: TOO_FEW,
						word: 'primary-short',
						before: (g): void => {
							g.side.records = ownedRecords(2n);
						}
					},
					{
						name: 'units whose proof is gone',
						says: NO_PROOF,
						word: 'primary-short',
						// Both coins, for the quote's choice and for the start's.
						reads: 4,
						before: (g): void => {
							g.side.history = (): undefined => undefined;
						}
					},
					{
						name: 'more units than the operator ever lets it buy',
						says: PAST_IN,
						word: 'primary-short',
						assets: [entry({ maxUnitsIn: 599_998n })],
						toAsset: false
					},
					{
						name: 'more units than the day has left to buy',
						says: PAST_IN,
						word: 'daily-limit',
						assets: [
							entry({
								maxUnitsIn: 599_998n,
								startOfDay: { out: 0n, in: 599_999n }
							})
						],
						toAsset: false
					},
					{
						name: 'an asset it buys nothing of',
						says: PAST_IN,
						word: 'no-price',
						assets: [
							entry({ maxUnitsIn: 0n, startOfDay: { out: 990_000n, in: 0n } })
						],
						toAsset: false
					},
					{
						name: 'a price no unit fits',
						says: 'ERR_BEIGNET_LN_RATE_TOO_COARSE at this rate the channel converts no unit',
						assets: [entry({ rate: () => ({ coefficient: 1n, scale: 0 }) })]
					},
					{
						name: 'no open channel',
						says: 'ERR_BEIGNET_LN_UNKNOWN_CHANNEL the conversion quote names no open channel with the peer',
						before: (g): void => {
							g.side.rows = [];
						}
					},
					{
						name: 'a wallet restored from a backup',
						says: `${REFUSED} A restored payout wallet cannot convert a channel`,
						before: restored
					},
					{
						name: 'an ordinary channel',
						says: `${REFUSED} Asset conversion requires a final channel, not an ordinary one`,
						before: (g): void => {
							g.side.ordinary = true;
						}
					},
					{
						name: 'a conversion in progress',
						says: `${REFUSED} A conversion of this channel is in progress`,
						before: (g): void => {
							g.side.rows[0].conversion = { state: 'released' };
						}
					},
					{
						name: 'a count that does not read',
						says: 'Error Unreadable asset conversion quota',
						before: (g) =>
							g.side.store.transaction((tx) =>
								tx.put(conversionQuotaKey(CHANNEL), '{}')
							)
					}
				];
				for (const { name, says, word, assets, toAsset, ...of } of cases) {
					const g = await giving(toAsset ?? true, assets);
					await of.before?.(g);
					const read = reads(g);
					expect(await told(g), name).to.deep.equal([says, word]);
					expect(read, name).to.have.length(of.reads ?? 0);
				}
			});

			it('spends none of the quotes of the day where a limit is in the way, or the quotes that the wallet has', async () => {
				const full = await giving();
				await quotes(full, 8);
				expect(await told(full)).to.deep.equal([PLACES, 'live-quote']);
				expect(counted(full)).to.equal(undefined);
				// Those are over, and it is given at once.
				full.side.clock.now += 121n;
				expect(await told(full, full.request({ seed: 0x32 }))).to.deep.equal([
					'priced',
					undefined
				]);
				expect(counted(full)).to.equal(quota(1));
				const day = await giving(true, [
					entry({ maxUnitsOut: 0n, startOfDay: { out: 990_000n, in: 0n } })
				]);
				expect(await told(day)).to.deep.equal([PAST_OUT, 'daily-limit']);
				expect(counted(day)).to.equal(undefined);
			});

			it('promises nothing where one of the two has to be updated first: no quote, no coin and none of the quotes of the day, in either direction', async () => {
				for (const toAsset of [true, false])
					for (const [own, peers, says] of [
						[V1, V0, [PEER_OLDER, 'outdated']],
						[V0, V1, [OWN_OLDER, 'peer-outdated']]
					] as const) {
						// The day is over too, the wallet has a quote and the units
						// are gone: this comes before all that is read for a price.
						const g = await giving(toAsset);
						const at = `${toAsset} ${own}`;
						g.side.format(own, peers);
						const rows = new Map(g.side.backend.rows);
						const read = reads(g);
						const listed = g.side.wallet.stores.assets;
						const { listAssets } = listed;
						let lists = 0;
						listed.listAssets = (): ReturnType<typeof listAssets> => {
							lists++;
							return listAssets();
						};
						expect(await told(g), at).to.deep.equal(says);
						expect([read, lists], at).to.deep.equal([[], 0]);
						expect(g.side.backend.rows, at).to.deep.equal(rows);
						expect(g.side.book.list(), at).to.deep.equal([]);
						// Both make the same one, whichever it is.
						for (const [n, tree] of [V1, V0].entries()) {
							g.side.format(tree, tree);
							g.side.clock.now += 86_400n;
							expect(
								await told(g, g.request({ seed: 0x32 + n })),
								`${at} both ${tree}`
							).to.deep.equal(['priced', undefined]);
							expect(counted(g)).to.not.equal(undefined);
						}
					}
			});

			it('comes before the quote where the primary could not pay: it holds nothing, frees the channel at once, and counts as one of the day', async () => {
				for (const [says, spoil] of [
					[
						TOO_FEW,
						(g: Giving): void => {
							g.side.records = ownedRecords(2n);
						}
					],
					[
						NO_PROOF,
						(g: Giving): void => {
							g.side.history = (): undefined => undefined;
						}
					]
				] as const) {
					// Enough to sell this channel's units once.
					const g = await giving(true, [entry({ maxUnitsOut: 990_000n })]);
					const reserved: unknown[] = [];
					g.side.wallet.stores.assets.reserveAssets = async (
						...args
					): Promise<boolean> => {
						reserved.push(args);
						return true;
					};
					const { records, history } = g.side;
					spoil(g);
					const rows = [...g.side.backend.rows.keys()];
					expect(await told(g)).to.deep.equal([says, 'primary-short']);
					expect(reserved).to.deep.equal([]);
					expect(
						[...g.side.backend.rows.keys()].filter((key) => !rows.includes(key))
					).to.have.length(1);
					expect(counted(g)).to.equal(quota(1));
					// The next request finds the units, and no quote in its way.
					Object.assign(g.side, { records, history });
					expect(await told(g, g.request({ seed: 0x32 }))).to.deep.equal([
						'priced',
						undefined
					]);
					expect(counted(g)).to.equal(quota(2));
				}
			});

			it("comes, both ways, from the wallet's own word on the coins it would spend, where its adapter gives one", async () => {
				const { file } = await mintedCoin();
				const POOR = 'the wallet holds 1000 sats on coins that can fund';
				for (const toAsset of [true, false]) {
					const g = await giving(toAsset);
					const { anchor, stores } = g.side.wallet;
					// The size of the units' one anchor is read from their proof.
					stores.proofs.getProofFile = async (): Promise<Buffer> => file;
					const asked: Parameters<NonNullable<typeof anchor.previewFunding>>[] =
						[];
					const spends = {
						prevOut: { hash: Buffer.alloc(32, 7), index: 1 },
						script: Buffer.from('0014' + '22'.repeat(20), 'hex'),
						value: 5_000_000n
					};
					let poor = true;
					anchor.previewFunding = async (
						...args
					): ReturnType<NonNullable<typeof anchor.previewFunding>> => {
						asked.push(args);
						if (poor) throw new TapError('ERR_BEIGNET_LN_FUNDING_INPUTS', POOR);
						return [spends];
					};
					const request = g.request();
					expect(await told(g, request), String(toAsset)).to.deep.equal([
						`ERR_BEIGNET_LN_FUNDING_INPUTS ${POOR}`,
						'primary-short'
					]);
					poor = false;
					expect(
						await told(g, g.request({ seed: 0x32 })),
						String(toAsset)
					).to.deep.equal(['priced', undefined]);
					expect(counted(g)).to.equal(quota(2));
					// One output for units of its own (to an asset, its change), then
					// one for what it brings. To an asset that is nothing: the least an
					// output holds. To bitcoin it owes the wallet 495,049.5 sats for the
					// units, less the fee of 3,000: 92,049.5 more than its side holds,
					// and it keeps 11,030; 230 more pay for the channel's own input.
					expect(asked).to.have.length(2);
					const [outputs, anchors, feeRate, limits] = asked[1];
					expect(outputs.map((out) => out.value)).to.deep.equal([
						1_000n,
						toAsset ? 546n : 92_050n + 11_030n + 230n
					]);
					expect(
						outputs.every((out) => out.pkScript.equals(bip86(KEY)))
					).to.equal(true);
					expect(anchors).to.have.length(toAsset ? 1 : 0);
					expect(feeRate).to.equal(4);
					expect(limits).to.deep.equal({
						nativeWitnessOnly: true,
						maxFee: 3_000n
					});
					// A coin of the wallet's that carries units is none it can spend.
					g.side.clock.now += 121n;
					g.side.records = [
						...g.side.records,
						{
							...ownedRecords(2n, OTHER_ASSET)[0],
							anchorOutPoint: '07'.repeat(32) + ':1'
						}
					];
					expect(
						await told(g, g.request({ seed: 0x33 })),
						String(toAsset)
					).to.deep.equal([
						`${REFUSED} Asset conversion giver coin carries assets`,
						'primary-short'
					]);
				}
			});

			it("leaves terms that do not build to the asking wallet's own check: they are priced, and nothing of the primary's is read", async () => {
				const g = await giving();
				// The wallet's side at its reserve: nothing above it to convert.
				Object.assign(g.side.rows[0], {
					localBalanceMsat: 989_096_000n,
					remoteBalanceMsat: 10_904_000n
				});
				g.side.records = ownedRecords(2n);
				const read = reads(g);
				expect(await told(g)).to.deep.equal(['priced', undefined]);
				expect(read).to.deep.equal([]);
			});
		});

		describe('the units of its own it brings, so that the wallet can be paid', () => {
			const RECEIVER = OTHER;
			const ELSEWHERE = 'ce'.repeat(32);
			/** What the asking wallet sells: its 600,000 sats less what it keeps, at the bid. */
			const SALE = 573_706n;
			/** The least of a whole coin: a quarter of what the capacity buys beside the sale. */
			const LEAST = SALE + 247_500n;
			/** The most of one: half as many units as the capacity buys beside those. */
			const FULL = 1_485_000n;
			/** The room of a larger coin, cut halfway between the two. */
			const CUT = (LEAST + FULL) / 2n - SALE;
			/** A giver of coins of `units` each, its entry offering up to half of what the capacity buys. */
			const holding = async (
				units: readonly bigint[],
				over: Partial<NonNullable<PrimaryAssetPrice['conversionRoom']>> = {},
				price: Partial<PrimaryAssetPrice> = {},
				keptIn?: KeptIn
			): Promise<Giving> => {
				const g = await giving(
					true,
					[
						entry({
							conversionRoom: {
								sharePpm: 500_000,
								maxUnits: 10_000_000n,
								...over
							},
							...price
						})
					],
					undefined,
					keptIn
				);
				g.side.records = ownedCoins(units);
				// A second channel, with another wallet.
				g.side.rows.push({
					...g.side.rows[0],
					channelId: Buffer.from(ELSEWHERE, 'hex'),
					peerPubkey: RECEIVER.toString('hex')
				});
				return g;
			};
			/** The answer for the whole capacity at the bid, as before, with `room` beside it. */
			const answer = (room?: bigint): lightning.AssetQuotePrice => ({
				assetRate: BID,
				expiry: 1_120n,
				maxInAsset: 990_000n,
				...(room !== undefined && { unknownOddTypes: [roomRecord(room)] })
			});
			const asks = (g: Giving, seed = 0x31): rfq.QuoteRequest =>
				g.request({ seed, ask: MOST });
			const theirs = (g: Giving, seed = 0x41): rfq.QuoteRequest =>
				g.request({ seed, channelId: ELSEWHERE, ask: MOST });
			/** The coins that the channel's newest quote counts on. */
			const noted = (g: Giving, channelId = CHANNEL): string[] | undefined => {
				const row = g.side.conversionRows()[conversionCoinsKey(channelId)];
				return row === undefined ? undefined : JSON.parse(row).coins;
			};
			const HELD_BY_OTHERS =
				'ERR_BEIGNET_LN_PRICE_BOUND live quotes hold the units that this conversion would take';

			it('are the rest of a whole coin, up to the least of its share, its cap, the ask and what it takes back on one day; a larger coin is cut halfway', async () => {
				for (const [name, over, price, ask, most] of [
					['a half', {}, {}, MOST, FULL],
					['a third', { sharePpm: 333_333 }, {}, MOST, 1_319_999n],
					['all of it', { sharePpm: 1_000_000 }, {}, MOST, 1_980_000n],
					['the cap', { maxUnits: 300_000n }, {}, MOST, SALE + 300_000n],
					['a low cap', { maxUnits: 7n }, {}, MOST, SALE + 7n],
					['the ask', {}, {}, 300_000n, SALE + 300_000n],
					// The way back counts every unit in the channel.
					['maxUnitsIn', {}, { maxUnitsIn: 1_200_000n }, MOST, 1_200_000n],
					[
						'the day as it began, whatever is left of it',
						{},
						{
							maxUnitsIn: 5n,
							startOfDay: { out: 10_000_000n, in: 1_200_000n }
						},
						MOST,
						1_200_000n
					]
				] as [string, object, object, bigint, bigint][]) {
					const least = LEAST < most ? LEAST : most;
					for (const [coin, room] of [
						[most, most - SALE],
						[most + 1n, (least + most) / 2n - SALE]
					]) {
						const g = await holding([coin], over, price);
						expect(
							await g.price(g.request({ ask })),
							`${name}, a coin of ${coin}`
						).to.deep.equal(answer(room));
						expect(noted(g), name).to.deep.equal([coinAt(0)]);
					}
				}
			});

			it('are none, and the answer is as before, without a setting, a share, a cap or an ask for them, or where the channel could not convert back', async () => {
				for (const [name, over, price, ask] of [
					['no setting', {}, { conversionRoom: undefined }, MOST],
					['no share', { sharePpm: 0 }, {}, MOST],
					['a cap of none', { maxUnits: 0n }, {}, MOST],
					['an ask for none', {}, {}, 0n],
					['no ask', {}, {}, false],
					['no more taken back than it sells', {}, { maxUnitsIn: SALE }, MOST],
					['nothing taken back', {}, { maxUnitsIn: 0n }, MOST]
				] as [string, object, object, bigint | false][])
					for (const stock of [[SALE], [2_000_000n], [SALE - 1n, 1n]]) {
						const g = await holding(stock, over, price);
						expect(
							await g.price(g.request({ ask })),
							`${name}, ${stock}`
						).to.deep.equal(answer());
						// The units it sells are counted on all the same.
						expect(noted(g), name).to.have.length(stock.length);
					}
			});

			it('are what a coin with less, or the coins it joins, hold beside the sale', async () => {
				for (const [stock, room, taken] of [
					[[LEAST], LEAST - SALE, [0]],
					[[LEAST - 1n], LEAST - SALE - 1n, [0]],
					[[SALE + 5n], 5n, [0]],
					[[SALE], undefined, [0]],
					[[SALE - 1n, 9n], 8n, [0, 1]],
					[[400_000n, 100_000n, 450_000n], 850_000n - SALE, [2, 0]]
				] as [bigint[], bigint | undefined, number[]][]) {
					const g = await holding(stock);
					expect(await g.price(asks(g)), String(stock)).to.deep.equal(
						answer(room)
					);
					expect(noted(g), String(stock)).to.deep.equal(taken.map(coinAt));
				}
				const short = await holding([SALE - 1n]);
				expect(await refusal(short.price(asks(short)))).to.deep.equal([
					`${REFUSED} Asset conversion giver holds too few units to sell`,
					'primary-short'
				]);
				expect(noted(short)).to.equal(undefined);
			});

			it('come from the coin with the shortest history of those that fit, past any that cannot go whole or does not read', async () => {
				const [first, second] = ownedCoins([1_000_000n, 1_100_000n]);
				const beside = (over: object): ConversionSide['records'][0] => ({
					...second,
					scriptKey: '03' + '0'.repeat(64),
					...over
				});
				const passed = 1_000_000n - SALE;
				for (const [name, records, second_, room] of [
					['the younger', [first, second], 1_000, 1_100_000n - SALE],
					[
						'the younger of two that leave little room, and not the larger',
						ownedCoins([SALE + 9n, SALE + 5n]),
						1_000,
						5n
					],
					['held', [first, { ...second, reservedBy: 'x' }], 1_000, passed],
					['spent', [first, { ...second, spent: true }], 1_000, passed],
					[
						'spent elsewhere',
						[first, { ...second, spentExternally: true }],
						1_000,
						passed
					],
					['watched', [first, { ...second, watchOnly: true }], 1_000, passed],
					[
						'with a proof that the network takes no more',
						[first, { ...second, refused: 'old-format' }],
						1_000,
						passed
					],
					[
						'with another asset on it',
						[first, second, beside({ assetId: OTHER_ASSET.toString('hex') })],
						1_000,
						passed
					],
					[
						'with a spent record on it',
						[first, second, beside({ spent: true })],
						1_000,
						passed
					],
					['without a proof', [first, second], undefined, passed],
					['with one that cannot be read', [first, second], 'fails', passed]
				] as [
					string,
					ConversionSide['records'],
					number | undefined | 'fails',
					bigint
				][]) {
					const g = await holding([]);
					g.side.records = records;
					g.side.history = (outpoint): number | undefined => {
						if (outpoint === coinAt(0)) return 2_000;
						if (second_ === 'fails') throw Error('no such row');
						return second_;
					};
					expect((await g.price(asks(g))).unknownOddTypes, name).to.deep.equal([
						roomRecord(room)
					]);
				}
			});

			it('are found with the proof of each coin read once, and then only of those that go', async () => {
				const g = await holding([1_000_000n, 1_100_000n, 1_200_000n]);
				const read: string[] = [];
				g.side.history = (outpoint): number => {
					read.push(outpoint);
					return 1_000;
				};
				await g.price(asks(g));
				expect(read).to.deep.equal([
					coinAt(0),
					coinAt(1),
					coinAt(2),
					coinAt(0)
				]);
				g.side.clock.now += 121n;
				await g.price(asks(g, 0x32));
				expect(read.slice(4)).to.deep.equal([coinAt(0)]);
				// A request that is refused before its coins are looked at reads none.
				await g.serve(theirs(g), RECEIVER);
				read.length = 0;
				expect(await outcome(g.price(theirs(g, 0x42), RECEIVER))).to.equal(
					'ERR_BEIGNET_LN_PRICE_BOUND the channel has a live conversion quote'
				);
				expect(read).to.deep.equal([]);
			});

			it('never come from a coin that another live quote counts on, kept or not yet, until that expires', async () => {
				for (const kept of [true, false]) {
					const two = await holding([1_000_000n, 1_000_000n]);
					await (kept ? two.serve : two.price)(theirs(two), RECEIVER);
					expect(noted(two, ELSEWHERE), String(kept)).to.deep.equal([
						coinAt(0)
					]);
					await two.price(asks(two));
					expect(noted(two), String(kept)).to.deep.equal([coinAt(1)]);
					// Of one coin there is one quote. The other wallet waits, and
					// spends none of its own of the day.
					const one = await holding([1_000_000n]);
					await (kept ? one.serve : one.price)(theirs(one), RECEIVER);
					expect(
						await refusal(one.price(asks(one))),
						String(kept)
					).to.deep.equal([HELD_BY_OTHERS, 'live-quote']);
					expect(
						one.side.conversionRows()[conversionQuotaKey(CHANNEL)],
						String(kept)
					).to.equal(undefined);
					one.side.clock.now += 121n;
					expect(await outcome(one.price(asks(one, 0x32)))).to.equal('priced');
					expect(noted(one), String(kept)).to.deep.equal([coinAt(0)]);
				}
			});

			it('stay counted on when a start has used the quote, but never against the same channel', async () => {
				const g = await holding([1_000_000n]);
				await g.serve(asks(g));
				g.use(asks(g));
				expect(await refusal(g.price(theirs(g), RECEIVER))).to.deep.equal([
					HELD_BY_OTHERS,
					'live-quote'
				]);
				// Its attempt ended, and the wallet asks again.
				expect(await outcome(g.price(asks(g, 0x32)))).to.equal('priced');
			});

			it('come from two coins for two that ask at once, and of one coin one is told to wait', async () => {
				const two = await holding([1_000_000n, 1_000_000n]);
				await Promise.all([
					two.price(asks(two)),
					two.price(theirs(two), RECEIVER)
				]);
				expect([noted(two), noted(two, ELSEWHERE)]).to.deep.equal([
					[coinAt(0)],
					[coinAt(1)]
				]);
				const one = await holding([1_000_000n]);
				expect(
					await Promise.all([
						refusal(one.price(asks(one))),
						refusal(one.price(theirs(one), RECEIVER))
					])
				).to.deep.equal([
					['priced', undefined],
					[HELD_BY_OTHERS, 'live-quote']
				]);
				expect(noted(one, ELSEWHERE)).to.equal(undefined);
			});

			it('are counted on by the store: across a restart while the book has the quote, and not once it has let it go', async () => {
				const before = await holding([1_000_000n]);
				await before.serve(theirs(before), RECEIVER);
				const after = (): Promise<Giving> =>
					holding([1_000_000n], {}, {}, () => before.side.store);
				const g = await after();
				expect(await refusal(g.price(asks(g)))).to.deep.equal([
					HELD_BY_OTHERS,
					'live-quote'
				]);
				before.side.store.transaction((tx) => {
					for (const key of tx.keys('tap/quotes/')) tx.remove(key);
				});
				const next = await after();
				expect(await outcome(next.price(asks(next)))).to.equal('priced');
				// A row that does not read holds nothing either.
				before.side.store.transaction((tx) => {
					for (const key of tx.keys(conversionCoinsKey(''))) tx.put(key, '[');
				});
				const last = await after();
				expect(await outcome(last.price(theirs(last), RECEIVER))).to.equal(
					'priced'
				);
			});

			it('are chosen anew where a coin went while the wallet was asked, three times at most', async () => {
				for (const gone of [1, 2, 3]) {
					const g = await holding(Array<bigint>(4).fill(1_000_000n));
					const { host } = g.side;
					const covers = host.covers.bind(host);
					let looks = 0;
					host.covers = async (...args): Promise<void> => {
						await covers(...args);
						if (looks++ < gone) g.side.records = g.side.records.slice(1);
					};
					const said = await refusal(g.price(asks(g)));
					if (gone < 3) {
						expect(said, `${gone}`).to.deep.equal(['priced', undefined]);
						expect(noted(g), `${gone}`).to.deep.equal([coinAt(gone)]);
						expect(looks).to.equal(gone + 1);
						continue;
					}
					expect(said).to.deep.equal([
						'ERR_BEIGNET_LN_PRICE_BOUND the units that this conversion would take were spent while it was priced',
						'live-quote'
					]);
					expect(looks).to.equal(3);
					expect(noted(g)).to.equal(undefined);
					// It holds nothing, and the wallet can ask again at once.
					expect(await outcome(g.price(asks(g, 0x32)))).to.equal('priced');
				}
			});

			it('are looked for again where the proof of a coin did not read, so that no quote counts on a coin without saying so', async () => {
				const g = await holding([1_300_000n]);
				let reads = 0;
				g.side.history = (): number | undefined =>
					reads++ ? 1_000 : undefined;
				expect(await g.price(asks(g))).to.deep.equal(answer(1_300_000n - SALE));
				expect(noted(g)).to.deep.equal([coinAt(0)]);
			});

			it('never take a channel past the most it may hold: a start of a wallet that was paid since its quote is declined there, and the quote stays good', async () => {
				/** What the giver says to a start of `quote` by a wallet with `sats`: the units in the channel, or its refusal. */
				const starts = async (
					g: Giving,
					quote: rfq.QuoteRequest,
					sats: bigint,
					attempt: number
				): Promise<string> => {
					const read = facts({
						balanceMsat: {
							opener: String(1_000n * sats),
							acceptor: String(1_000n * (1_000_000n - sats))
						}
					});
					const context = termsContext({
						peer: TAKER_HEX,
						attempt: Buffer.alloc(32, attempt),
						isInitiator: false,
						isOpener: false,
						facts: read
					});
					const terms = conversionTermsOf(
						context,
						read,
						g.side.book
							.list()
							.find(({ id }) => id === quote.id.toString('hex'))!
					);
					const agreed = await g.side.host.verifyConversionTerms(
						context,
						terms,
						conversionTermsDigest(JSON.stringify(terms))
					);
					return agreed
						? terms.units.issuances[0].amount
						: (g.side.errors.at(-1) as Error).message;
				};
				for (const [name, price, most] of [
					['its share', {}, FULL],
					['maxUnitsIn', { maxUnitsIn: 1_200_000n }, 1_200_000n],
					[
						'the day as it began, whatever is left of it',
						{ maxUnitsIn: 5n, startOfDay: { out: MOST, in: 1_200_000n } },
						1_200_000n
					]
				] as [string, object, bigint][]) {
					// Units to spare for any start.
					const g = await holding([most, 9_000_000n], {}, price);
					const quote = asks(g);
					await g.serve(quote);
					// Two sats more buy a unit more, or two.
					for (const [i, sats] of [600_002n, 990_000n].entries())
						expect(await starts(g, quote, sats, i + 1), name).to.equal(
							'ERR_BEIGNET_LN_CONVERSION_REFUSED: Asset conversion exceeds its quote'
						);
					expect(await starts(g, quote, 600_000n, 9), name).to.equal(
						String(most)
					);
				}
				// Below it a larger sale goes on, here with the other coin.
				const g = await holding([1_000_000n, 9_000_000n]);
				const quote = asks(g);
				await g.serve(quote);
				expect(await starts(g, quote, 800_000n, 1)).to.equal('1198000');
				// Nor does it bind a wallet that is brought none.
				const none = await holding([9_000_000n], {}, { maxUnitsIn: 600_000n });
				const plain = none.request();
				await none.serve(plain);
				expect(await starts(none, plain, 800_000n, 1)).to.equal('771706');
			});

			it('are looked up with the quote counted, which is until the book has it or has refused it', async () => {
				const g = await holding([2_000_000n], {}, { maxUnitsOut: 990_000n });
				const { host } = g.side;
				const look = host.unitStock.bind(host);
				let found = (): void => undefined;
				const looking = new Promise<void>((resolve) => (found = resolve));
				host.unitStock = async (...args): ReturnType<typeof look> => {
					await looking;
					return look(...args);
				};
				const turns = (): Promise<void> =>
					new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
				const another = (): Promise<string> =>
					outcome(
						g.price(g.request({ seed: 0x41, channelId: ELSEWHERE }), RECEIVER)
					);
				// One that was refused under the same ID ends no other.
				const none = outcome(
					g.price(g.request({ channelId: 'ab'.repeat(32) }))
				);
				const first = g.price(asks(g));
				expect(await none).to.contain('no open channel');
				await turns();
				expect(await another()).to.contain('maxUnitsOut');
				found();
				expect(await first).to.deep.equal(answer(CUT));
				expect(await another()).to.contain('maxUnitsOut');
				await turns();
				expect(await another()).to.equal('priced');
			});

			it("are none on a channel too small for units on both sides, at the feerate its listing or the node names, else the quote's own, and the sale is priced", async () => {
				// The channel's feerate prices what both sides keep, the quote's own the
				// fee. Where that is high a smaller wallet has nothing to sell.
				for (const [listed, told, feeratePerKw, smallest, sells] of [
					[253, undefined, 5_000, 20_682n, false],
					[5_000, undefined, 253, 20_867n, true],
					[undefined, 253, 5_000, 20_682n, false],
					[undefined, 5_000, 253, 20_867n, true],
					[undefined, undefined, 253, 9_642n, true],
					[undefined, undefined, 5_000, 20_682n, false]
				] as const)
					for (const short of [0n, 1n]) {
						const g = await holding([2_000_000n]);
						const sats = smallest - short;
						// The primary has its reserve, and the wallet the rest.
						Object.assign(g.side.rows[0], {
							fundingSatoshis: sats,
							localBalanceMsat: 546_000n,
							remoteBalanceMsat: 1000n * sats - 546_000n,
							...(listed !== undefined && { feeratePerKw: listed })
						});
						g.side.feerate = told;
						const priced = await g.price(
							g.request({ feeratePerKw, ask: MOST })
						);
						const name = `${listed} ${told} ${feeratePerKw} short ${short}`;
						expect(priced.maxInAsset, name).to.equal((sats * 99n) / 100n);
						expect(!priced.unknownOddTypes, name).to.equal(short > 0n);
						expect(noted(g), name).to.deep.equal(
							short && !sells ? undefined : [coinAt(0)]
						);
					}
			});

			it("count against no maxUnitsOut: a payment's quote is priced as if the giver brought none", async () => {
				for (const kept of [true, false])
					for (const [maxUnitsOut, said] of [
						[
							990_099n,
							'ERR_BEIGNET_LN_PRICE_BOUND live quotes would commit this node to pay out more of the asset than maxUnitsOut'
						],
						[990_100n, 'priced']
					] as const) {
						const g = await holding([2_000_000n], {}, { maxUnitsOut });
						g.channels.push({
							peerPubkey: TAKER_HEX,
							state: native.channel.ChannelState.NORMAL,
							localAssetBalance: 200n,
							remoteAssetBalance: 200n,
							dustLimitSatoshis: 354n
						});
						const conversion = g.request({ ask: MOST });
						expect(await (kept ? g.serve : g.price)(conversion)).to.deep.equal(
							answer(CUT)
						);
						expect(
							await outcome(g.price(paymentRequest(0x61))),
							`${kept ? 'in the book' : 'priced'}, bound ${maxUnitsOut}`
						).to.equal(said);
					}
			});

			it('versions mix, by their bytes on the wire: only a request that asks, at a primary with the setting, is answered with the record', async () => {
				const served = async (g: Giving, request: string): Promise<string> => {
					const sent: lightning.PeerMessage[] = [];
					const server = new lightning.RfqServer(
						{
							subscribe: () => (): void => {},
							send: (message): void => {
								sent.push(message);
							}
						},
						g.side.book,
						{
							now: (): bigint => g.side.clock.now,
							price: (peer, asked): ReturnType<Giving['price']> =>
								g.price(asked, peer)
						}
					);
					await server.receive({
						peer: TAKER,
						type: rfq.RFQ_REQUEST_TYPE,
						payload: Buffer.from(request, 'hex')
					});
					server.close();
					expect(sent.map((m) => m.type)).to.deep.equal([rfq.RFQ_ACCEPT_TYPE]);
					return sent[0].payload.toString('hex');
				};
				for (const request of [REQUEST_BEFORE, REQUEST_NOW])
					expect(await served(await giving(), request)).to.equal(ACCEPT_BEFORE);
				const setting = (): Promise<Giving> => holding([2_000_000n]);
				expect(await served(await setting(), REQUEST_BEFORE)).to.equal(
					ACCEPT_BEFORE
				);
				expect(await served(await setting(), REQUEST_NOW)).to.equal(
					ACCEPT_BEFORE + wired(CUT)
				);
				// The wallet reads the marker as before, and an answer without
				// the record builds the terms it built before.
				const terms = (request: string, accept: string): string => {
					const asked = rfq.decodeRequest(Buffer.from(request, 'hex'));
					expect(conversionMarkerOf(asked)).to.deep.equal({
						channelId: CHANNEL,
						feeratePerKw: 1_000
					});
					return JSON.stringify(
						conversionTermsOf(
							termsContext(),
							facts(),
							new lightning.QuoteBook(new lightning.MemoryLightningStore(), {
								now: (): bigint => NOW
							}).put(
								new rfq.QuoteSession(GIVER, asked, NOW).receive(
									GIVER,
									rfq.RFQ_ACCEPT_TYPE,
									Buffer.from(accept, 'hex'),
									NOW
								) as rfq.AcceptedQuote,
								'peer'
							)
						)
					);
				};
				const before = terms(REQUEST_BEFORE, ACCEPT_BEFORE);
				expect(JSON.parse(before).firstCommitment.units[0].acceptor).to.equal(
					'0'
				);
				expect(terms(REQUEST_NOW, ACCEPT_BEFORE)).to.equal(before);
				const now = terms(REQUEST_NOW, ACCEPT_BEFORE + wired(495_000n));
				expect(JSON.parse(now).firstCommitment.units[0].acceptor).to.equal(
					'495000'
				);
				// Both sides sign these: they stay the same, byte for byte.
				expect(
					[before, now].map((bytes) =>
						conversionTermsDigest(bytes).toString('hex')
					)
				).to.deep.equal([
					'4b05c2a9591f3eadaf24ee4fb56791a6679cbe7e4200f015377ad340b17e2560',
					'2c5ece7a966f07fa956ee6e6fd3f103aa9e4efa535943b56baaf82b5db26f141'
				]);
			});

			it("are priced from the entry of the asset's group, whose key its records carry", async () => {
				const g = await holding([], {}, { asset: { groupKey: GROUP } });
				g.side.records = ownedRecords(4_000_000n, ASSET, GROUP);
				expect(await g.price(g.request({ ask: MOST }))).to.deep.equal(
					answer(CUT)
				);
			});
		});

		it('refuses a conversion request without the conversion host, whatever its asset', async () => {
			const price = primaryNodePrice(
				{
					quotes: new lightning.QuoteBook(new lightning.MemoryLightningStore()),
					listChannels: () => [],
					matches: () => true
				},
				{ assets: [entry()] }
			);
			// Refused at once, as a payment's price refuses.
			expect(
				await outcome(
					(async (): Promise<unknown> => price(TAKER, conversionRequest()))()
				)
			).to.equal(NONE);
		});
	});

	describe('with an engine with asset channels', () => {
		let undo: () => void;
		beforeEach(() => {
			undo = withAssetEngine();
			ENGINE_API.surfaces.push('prepareForward');
		});
		afterEach(() => {
			ENGINE_API.surfaces.splice(
				ENGINE_API.surfaces.indexOf('prepareForward'),
				1
			);
			closePrimaries();
			undo();
		});

		describe("P2: a taker's ask", () => {
			const payments = (made: Started): AssetPayments =>
				innards(made.service).payments as unknown as AssetPayments;

			it("asks the most it can for an asset ID of the channel, immediate or cancel, with the marker, and keeps the answer as the peer's", async () => {
				const made = startedService();
				const asked = quotingPeer(made, undefined, undefined, () => ({
					rate: NOMINAL,
					fill: 5_000n
				}));
				const stored = await payments(made).askConversionQuote({
					peer: KEY,
					channelId: Buffer.from(CHANNEL, 'hex'),
					assetId: ASSET,
					toAsset: true,
					feeratePerKw: 1_000
				});
				expect(asked).to.have.length(1);
				const request = asked[0];
				expect(request.transferType).to.equal(rfq.TransferType.ReceivePayment);
				expect(request.inAsset).to.deep.equal({ assetId: ASSET });
				expect(request.outAsset).to.deep.equal({ assetId: Buffer.alloc(32) });
				expect(request.maxInAsset).to.equal(0xffff_ffff_ffff_ffffn);
				expect(request.executionPolicy).to.equal(
					rfq.ExecutionPolicy.ImmediateOrCancel
				);
				expect(request.expiry).to.equal(made.clock.now + 120n);
				// Beside the marker, as many units to be paid as the peer offers.
				expect(request.unknownOddTypes).to.deep.equal([
					conversionMarkerRecord({ channelId: CHANNEL, feeratePerKw: 1_000 }),
					roomRecord(MOST)
				]);
				expect(
					rfq
						.encodeRequest({
							...request,
							id: Buffer.alloc(32, 0x31),
							expiry: 1_120n
						})
						.toString('hex')
				).to.equal(REQUEST_NOW);
				expect(stored.origin).to.equal('peer');
				expect(stored.peer).to.equal(KEY.toString('hex'));
				expect(stored.id).to.equal(request.id.toString('hex'));
				expect(
					rfq.decodeAccept(Buffer.from(stored.accept, 'hex')).maxInAsset
				).to.equal(5_000n);
				// To bitcoin, a sell quote, for as long as asked.
				const sold = await payments(made).askConversionQuote({
					peer: KEY,
					channelId: Buffer.from(CHANNEL, 'hex'),
					assetId: ASSET,
					toAsset: false,
					feeratePerKw: 253,
					lifetimeSeconds: 600
				});
				expect(asked[1].transferType).to.equal(rfq.TransferType.PayInvoice);
				expect(asked[1].outAsset).to.deep.equal({ assetId: ASSET });
				expect(asked[1].expiry).to.equal(made.clock.now + 600n);
				expect(asked[1].unknownOddTypes).to.deep.equal([
					conversionMarkerRecord({ channelId: CHANNEL, feeratePerKw: 253 })
				]);
				expect(sold.origin).to.equal('peer');
				made.service.close();
			});

			it('refuses an accept with no fill, a fill of 0 or the maximum, keeping nothing, and a lifetime out of bounds', async () => {
				for (const fill of [undefined, 0n, 0xffff_ffff_ffff_ffffn]) {
					const made = startedService();
					quotingPeer(made, undefined, undefined, () =>
						fill === undefined ? { rate: NOMINAL } : { rate: NOMINAL, fill }
					);
					expect(
						await outcome(
							payments(made).askConversionQuote({
								peer: KEY,
								channelId: Buffer.from(CHANNEL, 'hex'),
								assetId: ASSET,
								toAsset: true,
								feeratePerKw: 1_000
							})
						),
						String(fill)
					).to.equal(
						'ERR_BEIGNET_LN_NO_QUOTE the peer gave no conversion fill'
					);
					expect(payments(made).quotes.list()).to.deep.equal([]);
					made.service.close();
				}
				const made = startedService();
				const asked = quotingPeer(made);
				for (const lifetimeSeconds of [29, 601, 1.5])
					expect(
						await outcome(
							payments(made).askConversionQuote({
								peer: KEY,
								channelId: Buffer.from(CHANNEL, 'hex'),
								assetId: ASSET,
								toAsset: true,
								feeratePerKw: 1_000,
								lifetimeSeconds
							})
						)
					).to.equal(
						'ERR_BEIGNET_LN_INVALID a conversion quote lives from 30 to 600 seconds'
					);
				expect(asked).to.deep.equal([]);
				made.service.close();
			});
		});

		describe('D1: a node that gives no conversion quote', () => {
			/** A bound host over a fake node whose peer KEY asks it for quotes. */
			const hosted = (
				forwards: boolean,
				converts = false
			): {
				host: AssetLightningHost<unknown>;
				node: FakeNode;
				errors: unknown[];
				sent: { type: number; payload: Buffer }[];
				ask(request: rfq.QuoteRequest): Promise<void>;
			} => {
				const errors: unknown[] = [];
				const clock = { now: 1_000n };
				const host = createAssetLightningHost<unknown>({
					store: lightningStore(fakeBackend(), 'tap/ln/'),
					hrp: 'taprt',
					...formatHeight(),
					...(forwards
						? { fixedOutputFees: { budgetSatoshis: 10_000n }, forwards: true }
						: {}),
					...(converts && {
						dualFunding: {
							contribution: (): bigint => 50_000n,
							selectContribution: async (): Promise<never> => {
								throw Error('No fixture opening');
							},
							selectSplice: async (): Promise<never> => {
								throw Error('No fixture splice');
							},
							assetSpliceRecovery: true,
							assetConversion: {}
						}
					}),
					now: (): bigint => clock.now,
					onError: (error): number => errors.push(error)
				});
				const node = fakeNode(
					[{ pubkey: KEY.toString('hex'), remoteInit: {} }],
					() => clock.now
				);
				node.hooks = host.attachment
					.auxiliaryChannels as IAuxiliaryChannelConfig;
				node.channels.push(fakeChannel(1, KEY.toString('hex'), 'NORMAL', 200n));
				host.attachment.bind(node);
				const sent: { type: number; payload: Buffer }[] = [];
				node.sendRawCustomMessage = (
					_peer: string,
					type: number,
					payload: Buffer
				): void => {
					sent.push({ type, payload });
				};
				return {
					host,
					node,
					errors,
					sent,
					ask: async (request): Promise<void> => {
						node.emit('raw-custom-message', {
							peerPubkey: KEY.toString('hex'),
							type: rfq.RFQ_REQUEST_TYPE,
							payload: rfq.encodeRequest(request)
						});
						for (let i = 0; i < 10; i++) await tick();
					}
				};
			};
			const fetchProvenance = async (): Promise<never> => {
				throw Error('not reached');
			};
			const said = (errors: unknown[]): string[] => errors.map(spoken);
			/** The texts of the rejects sent, in order. */
			const rejected = (sent: { type: number; payload: Buffer }[]): string[] =>
				sent
					.filter((m) => m.type === rfq.RFQ_REJECT_TYPE)
					.map((m) => rfq.decodeReject(m.payload).message.toString());
			const USUAL = 'Quote is unavailable';

			it("a wallet refuses one, and so does an application's own price, which is never asked", async () => {
				const wallet = hosted(false);
				wallet.host.start(fakeWallet(), { fetchProvenance });
				await wallet.ask(
					conversionRequest({ asset: { assetId: FUNDED_ASSET } })
				);
				expect(said(wallet.errors)).to.deep.equal([NONE]);
				expect(wallet.sent.map((m) => m.type)).to.deep.equal([
					rfq.RFQ_REJECT_TYPE
				]);
				wallet.host.close();
				const own = hosted(false);
				const asked: rfq.QuoteRequest[] = [];
				own.host.start(fakeWallet(), {
					fetchProvenance,
					price: (_peer, request) => {
						asked.push(request);
						return { assetRate: NOMINAL, expiry: request.expiry };
					}
				});
				await own.ask(conversionRequest({ asset: { assetId: FUNDED_ASSET } }));
				expect(asked).to.deep.equal([]);
				expect(said(own.errors)).to.deep.equal([NONE]);
				// It still answers a payment's request.
				await own.ask(paymentRequest(0x61, { units: 10n }));
				expect(asked).to.have.length(1);
				expect(own.sent.map((m) => m.type)).to.deep.equal([
					rfq.RFQ_REJECT_TYPE,
					rfq.RFQ_ACCEPT_TYPE
				]);
				own.host.close();
			});

			it('a primary without the opt-in refuses one, and otherwise prices as before', async () => {
				const primary = hosted(true);
				primary.host.start(fakeWallet(), {
					fetchProvenance,
					forwarding: true,
					primary: {
						assets: [entry({ asset: { assetId: FUNDED_ASSET } })]
					}
				});
				await primary.ask(
					conversionRequest({ asset: { assetId: FUNDED_ASSET } })
				);
				expect(said(primary.errors)).to.deep.equal([NONE]);
				expect(primary.sent.map((m) => m.type)).to.deep.equal([
					rfq.RFQ_REJECT_TYPE
				]);
				await primary.ask({
					...paymentRequest(0x61, { units: 10n }),
					inAsset: { assetId: FUNDED_ASSET }
				});
				expect(primary.sent.map((m) => m.type)).to.deep.equal([
					rfq.RFQ_REJECT_TYPE,
					rfq.RFQ_ACCEPT_TYPE
				]);
				expect(said(primary.errors)).to.deep.equal([NONE]);
				primary.host.close();
			});

			it('says no more than before in its reject, nor does an own price of the application', async () => {
				const wallet = hosted(false);
				wallet.host.start(fakeWallet(), {
					fetchProvenance,
					price: () => {
						throw Error('no rate');
					}
				});
				await wallet.ask(
					conversionRequest({ asset: { assetId: FUNDED_ASSET } })
				);
				await wallet.ask(paymentRequest(0x61, { units: 10n }));
				expect(said(wallet.errors)).to.deep.equal([NONE, 'Error no rate']);
				expect(rejected(wallet.sent)).to.deep.equal([USUAL, USUAL]);
				wallet.host.close();
			});

			it('says of a payment in a word which limit is in the way, and nothing of what else is', async () => {
				const asset = { assetId: FUNDED_ASSET };
				/** The words of what `ask` is refused with, by a primary with `limits`. */
				const words = async (
					limits: Partial<PrimaryAssetPrice>,
					...requests: rfq.QuoteRequest[]
				): Promise<string[]> => {
					const primary = hosted(true);
					primary.host.start(fakeWallet(), {
						fetchProvenance,
						forwarding: true,
						primary: { assets: [entry({ asset, ...limits })] }
					});
					for (const request of requests) await primary.ask(request);
					primary.host.close();
					return rejected(primary.sent);
				};
				const toBePaid = (seed: number): rfq.QuoteRequest => ({
					...paymentRequest(seed, { units: 10n }),
					inAsset: asset
				});
				const toPay = (seed: number): rfq.QuoteRequest => ({
					...paymentRequest(seed, { sell: true, msat: 9_000n }),
					outAsset: asset
				});
				for (const [ask, limit, way] of [
					[toBePaid, 'maxUnitsOut', 'out'],
					[toPay, 'maxUnitsIn', 'in']
				] as const) {
					const startOfDay = { out: 0n, in: 0n, [way]: 10n };
					for (const [limits, word] of [
						[{ [limit]: 9n }, 'primary-short'],
						[{ [limit]: 9n, startOfDay }, 'daily-limit'],
						[{ [limit]: 0n, startOfDay }, 'daily-limit'],
						[{ [limit]: 0n }, 'no-price']
					] as const)
						expect(
							await words(limits, ask(0x61)),
							`${way} ${word}`
						).to.deep.equal([word]);
					expect(
						await words({ [limit]: 19n }, ask(0x61), ask(0x62)),
						way
					).to.deep.equal(['live-quote']);
					// The ninth that the wallet has.
					const nine = Array.from({ length: 9 }, (_, n) => ask(0x61 + n));
					expect(await words({}, ...nine), way).to.deep.equal(['live-quote']);
				}
				expect(
					await words(
						{
							rate: (): never => {
								throw Error('no rate');
							}
						},
						toBePaid(0x61)
					)
				).to.deep.equal([USUAL]);
			});

			it('one that converts channels says the word, also while it sets no price', async function () {
				const { AUXILIARY_CHANNELS_API: stated } = native.channel as {
					AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
				};
				if (
					!engineStatesItsOwnContract() ||
					!stated!.surfaces.includes('assetConversion:v1')
				)
					return this.skip();
				const asset = { assetId: FUNDED_ASSET };
				// Before its wallet is there, and as a wallet that is no primary.
				const wallet = hosted(false, true);
				await wallet.ask(conversionRequest({ asset }));
				wallet.host.start(fakeWallet(), { fetchProvenance });
				await wallet.ask(conversionRequest({ asset, seed: 0x32 }));
				expect(rejected(wallet.sent)).to.deep.equal(['no-price', 'no-price']);
				expect(said(wallet.errors)).to.deep.equal([NONE, NONE]);
				wallet.host.close();
				// A primary: what its price notes for a conversion, and nothing for
				// what no person can act on or for a payment.
				const primary = hosted(true, true);
				const service = primary.host.start(fakeWallet(), {
					fetchProvenance,
					forwarding: true,
					primary: { assets: [entry({ asset: { assetId: OTHER_ASSET } })] }
				});
				Object.assign(primary.node, {
					listChannels: (): unknown[] => [
						{
							channelId: Buffer.from(CHANNEL, 'hex'),
							peerPubkey: KEY.toString('hex'),
							state: native.channel.ChannelState.NORMAL,
							fundingSatoshis: 1_000_000n,
							localBalanceMsat: 400_000_000n,
							remoteBalanceMsat: 600_000_000n,
							isOpener: false
						}
					]
				});
				await primary.ask(conversionRequest({ asset }));
				await primary.ask(
					conversionRequest({ asset, seed: 0x32, channelId: 'ce'.repeat(32) })
				);
				await primary.ask({
					...paymentRequest(0x61, { units: 10n }),
					inAsset: asset
				});
				expect(said(primary.errors)).to.deep.equal([
					'ERR_BEIGNET_LN_NO_QUOTE this node gives no price for that asset',
					'ERR_BEIGNET_LN_UNKNOWN_CHANNEL the conversion quote names no open channel with the peer',
					'ERR_BEIGNET_LN_NO_QUOTE this node gives no price for that asset'
				]);
				expect(rejected(primary.sent)).to.deep.equal([
					'no-price',
					USUAL,
					USUAL
				]);
				// Stopped, while its node still runs.
				service.close();
				await primary.ask(conversionRequest({ asset, seed: 0x33 }));
				expect(rejected(primary.sent).slice(3)).to.deep.equal(['no-price']);
				primary.host.close();
				return undefined;
			});
		});

		describe('X1: no payment takes a conversion quote', () => {
			/** A 'local' conversion quote of `from`, of the asset FUNDED_ASSET, in `book`. */
			const given = (
				book: lightning.QuoteBook,
				from: Buffer,
				options: ConversionQuoteOptions = {}
			): Buffer =>
				Buffer.from(
					book.put(
						conversionAccepted(from, {
							asset: { assetId: FUNDED_ASSET },
							seed: 0x41,
							expiry: 1_600n,
							...options
						}),
						'local'
					).id,
					'hex'
				);

			it('a primary forwards to no conversion alias, and values no incoming leg under one', () => {
				const p = profilePrimary();
				const conversion = given(p.payments.quotes, KEY);
				expect(p.payments.prepareForward(p.btcIn({}, conversion))).to.equal(
					undefined
				);
				// An asset leg in to the conversion's alias: no quote of this node.
				expect(
					outcomeSync(() =>
						p.payments.prepareForward(
							p.profileIn(
								50n,
								{},
								{
									outgoing: undefined,
									shortChannelId: alias(conversion)
								}
							)
						)
					)
				).to.equal(
					'ERR_BEIGNET_LN_PAYMENT the short channel id is no quote of this node'
				);
				// A to-bitcoin conversion quote A was given is no quote its HTLC pays.
				const sold = given(p.payments.quotes, OTHER, {
					toAsset: false,
					seed: 0x42
				});
				expect(
					outcomeSync(() =>
						p.payments.prepareForward(
							p.profileIn(50n, { hostRecord: Buffer.from(sold) })
						)
					)
				).to.equal(
					'ERR_BEIGNET_LN_PAYMENT the incoming HTLC names no quote this node gave its peer'
				);
				// The wallets' own quotes are served as before.
				expect(p.payments.prepareForward(p.btcIn())).not.to.equal(undefined);
				expect(PAY_ID.length).to.equal(32);
			});

			it("a forward by alias to a wallet whose quote's alias a conversion request named is still served", async () => {
				const p = profilePrimary();
				p.switch.policy = {
					assets: [entry({ asset: { assetId: FUNDED_ASSET } })]
				};
				const host = new DualConversionHost(p.store, {
					feerateMarginPerKw: 250
				});
				const rows = [
					{
						channelId: Buffer.from(CHANNEL, 'hex'),
						peerPubkey: KEY.toString('hex'),
						state: native.channel.ChannelState.NORMAL,
						fundingSatoshis: 1_000_000n,
						localBalanceMsat: 400_000_000n,
						remoteBalanceMsat: 600_000_000n
					}
				];
				host.link({
					quotes: p.payments.quotes,
					node: () =>
						({
							listChannels: () => rows,
							getRawChannel: () => null,
							getAuxiliaryChannelInfo: () => undefined,
							getPeerCustomRecords: () => peerFormat()
						}) as unknown as IAssetNode,
					now: () => p.clock.now
				});
				const wallet = fakeWallet();
				wallet.stores.assets.listAssets = async (): Promise<
					ReturnType<typeof ownedRecords>
				> => ownedRecords(10n, FUNDED_ASSET);
				await host.attach(wallet);
				const price = primaryNodePrice(p.payments, p.switch.policy, host);
				const sameAlias = Buffer.concat([
					Buffer.alloc(24, 0x99),
					OUT_ID.subarray(24)
				]);
				expect(
					await outcome(
						price(
							KEY,
							conversionRequest({
								id: sameAlias,
								asset: { assetId: FUNDED_ASSET },
								expiry: p.clock.now + 120n
							})
						)
					)
				).to.equal(
					'ERR_LIGHTNING_QUOTE_CONFLICT the short channel id of this quote ID is already that of another quote'
				);
				expect(
					p.payments.quotes.findByScid(rfq.quoteIdToScid(OUT_ID))?.id
				).to.equal(OUT_ID.toString('hex'));
				expect(p.payments.prepareForward(p.btcIn())).not.to.equal(undefined);
			});

			it("a wallet's payment takes no route hint's conversion alias, and createInvoice, payOnce and payParts refuse a conversion quote named to them", async () => {
				const made = startedService();
				const peer = KEY.toString('hex');
				const channel = fakeChannel(1, peer, 'NORMAL', 50n);
				made.node.channels.push(channel);
				const asked = quotingPeer(made);
				const pay = innards(made.service).payments as unknown as AssetPayments;
				const book = new lightning.QuoteBook(made.store, {
					now: (): bigint => made.clock.now
				});
				// A conversion quote this wallet gave, whose alias an invoice names.
				const conversion = given(book, KEY);
				const theirs = peerInvoice(made, conversion, 2n, 0x41);
				const quoted = await pay.quotePayment({
					channelId: channel.info.channelId,
					invoice: theirs.invoice,
					asset: { assetId: FUNDED_ASSET }
				});
				expect(quoted.quoteId.equals(conversion)).to.equal(false);
				expect(asked).to.have.length(1);
				// Conversion quotes this wallet took, named as a payment's quote.
				const NAMED =
					'ERR_BEIGNET_LN_PAYMENT a conversion quote prices no payment';
				const taken = (seed: number, toAsset: boolean): Buffer =>
					Buffer.from(
						book.put(
							conversionAccepted(KEY, {
								asset: { assetId: FUNDED_ASSET },
								seed,
								toAsset,
								expiry: 1_600n
							}),
							'peer'
						).id,
						'hex'
					);
				expect(
					await outcome(
						pay.createInvoice({
							peer: KEY,
							asset: { assetId: FUNDED_ASSET },
							amount: 25n,
							quoteId: taken(0x43, true)
						})
					)
				).to.equal(NAMED);
				const payable25 = payable(made, 25n, 0x44);
				const sold = taken(0x45, false);
				expect(
					await outcome(
						pay.payInvoice({
							channelId: payable25.channel.info.channelId,
							invoice: payable25.invoice,
							asset: { assetId: FUNDED_ASSET },
							quoteId: sold,
							maxAssetAmount: 1_000_000n
						})
					)
				).to.equal(NAMED);
				const { Feature, FeatureFlags } = native.features;
				const bits = FeatureFlags.empty();
				bits.setCompulsory(Feature.TLV_ONION);
				bits.setCompulsory(Feature.PAYMENT_SECRET);
				bits.setOptional(Feature.BASIC_MPP);
				const parts = native.invoice.encode({
					network: native.invoice.Network.REGTEST,
					amountMsat: 50_000n,
					timestamp: Number(made.clock.now),
					paymentHash: createHash('sha256')
						.update(Buffer.alloc(32, 0x46))
						.digest(),
					paymentSecret: Buffer.alloc(32, 7),
					description: 'in parts',
					expiry: 3600,
					minFinalCltvExpiry: 18,
					featureBits: bits,
					privateKey: Buffer.from('00'.repeat(31) + '01', 'hex')
				});
				expect(
					await outcome(
						pay.payInvoice({
							channelId: channel.info.channelId,
							invoice: parts,
							asset: { assetId: FUNDED_ASSET },
							quoteId: sold,
							maxAssetAmount: 1_000_000n,
							parts: [
								{ channelId: channel.info.channelId, valueMsat: 25_000n },
								{ channelId: channel.info.channelId, valueMsat: 25_000n }
							]
						})
					)
				).to.equal(NAMED);
				expect(made.node.sends).to.deep.equal([]);
				made.service.close();
			});
		});
	});
});

/** The code and text of a synchronous refusal, or 'answered'. */
const outcomeSync = (run: () => unknown): string => {
	try {
		run();
	} catch (error) {
		return spoken(error);
	}
	return 'answered';
};
