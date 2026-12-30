import { lightning, rfq, type mssmt, type tapgarden } from 'doberge';
import { peerFormat } from '../../../tests/unit/joint_format';
import { conversionMarkerRecord } from '../src/lightning-conversion-quote';
import type { DualConversionHost } from '../src/lightning-dual-conversion';
import type {
	ConversionChannelInfo,
	IAssetConversionParentFacts,
	IAssetConversionTermsContext,
	IAssetNode
} from '../src/lightning-engine';
import type { AssetProfileChannelView } from '../src/lightning-profile-view';
import { lightningStore, type AssetLightningWallet } from '../src/lightning';
import {
	fakeBackend,
	fakeWallet,
	KEY,
	type FakeBackend
} from './lightning-fakes';
import { dualConversionHost } from './lightning-joint-hosts';
import { profileStore, type ProfileUnits } from './lightning-profile-fixture';

/*
 * The conversion quote kind and terms of #2151 T1b, over fakes: a taker
 * (KEY) that asked a giver (the negation of KEY) for a conversion quote of
 * one channel between them, each side's book holding the same request and
 * accept bytes, the giver's as `'local'` and the taker's as `'peer'`.
 */

export const TAKER = KEY;
export const GIVER = Buffer.from('03' + KEY.subarray(1).toString('hex'), 'hex');
export const TAKER_HEX = TAKER.toString('hex');
export const GIVER_HEX = GIVER.toString('hex');
export const CHANNEL = 'cd'.repeat(32);
/** The asset a conversion trades, and another of no channel. */
export const ASSET = Buffer.alloc(32, 0xa5);
export const ASSET_HEX = ASSET.toString('hex');
export const OTHER_ASSET = Buffer.alloc(32, 0xb6);
/** One asset unit for one satoshi, in units per BTC. */
export const NOMINAL: rfq.FixedPoint = { coefficient: 100_000_000n, scale: 0 };
export const NOW = 1_000n;
/** A txid whose bytes all differ. */
export const TXID = Buffer.from(
	Array.from({ length: 32 }, (_, i) => i)
).toString('hex');

export interface ConversionQuoteOptions {
	seed?: number;
	/** The quote ID in place of the seed's. */
	id?: Buffer;
	toAsset?: boolean;
	asset?: rfq.AssetSpecifier;
	channelId?: string;
	feeratePerKw?: number;
	rate?: rfq.FixedPoint;
	/** The accept's `maxInAsset`: units to an asset, msat to bitcoin. */
	fill?: bigint;
	expiry?: bigint;
	/** The request's own TLV value in place of the marker's. */
	marker?: Buffer;
	/** Leave the TLV out: an ordinary quote. */
	plain?: boolean;
	/**
	 * The most units the request asks the giver to bring beside the sale, or
	 * the record's raw value. Left out, the highest with `room`, else no ask.
	 */
	ask?: bigint | Buffer | false;
	/** The units the accept says the giver brings, or the record's raw value. */
	room?: bigint | Buffer;
}

/** The highest u64: an ask for as many units as the giver offers. */
export const MOST = 0xffff_ffff_ffff_ffffn;
/** The record of 65,539 as the wire has it: version 1 and a u64, or a raw value. */
export const roomRecord = (
	units: bigint | Buffer
): { type: bigint; value: Buffer } => ({
	type: 65_539n,
	value: Buffer.isBuffer(units)
		? units
		: Buffer.from('01' + units.toString(16).padStart(16, '0'), 'hex')
});

/** The conversion request a taker sends. */
export const conversionRequest = (
	options: ConversionQuoteOptions = {}
): rfq.QuoteRequest => {
	const toAsset = options.toAsset ?? true;
	const bitcoin = { assetId: Buffer.alloc(32) };
	const asset = options.asset ?? { assetId: ASSET };
	const ask = options.ask ?? (options.room === undefined ? false : MOST);
	return {
		version: 1,
		id: options.id ?? Buffer.alloc(32, options.seed ?? 0x31),
		transferType: toAsset
			? rfq.TransferType.ReceivePayment
			: rfq.TransferType.PayInvoice,
		expiry: options.expiry ?? NOW + 120n,
		inAsset: toAsset ? asset : bitcoin,
		outAsset: toAsset ? bitcoin : asset,
		maxInAsset: 0xffff_ffff_ffff_ffffn,
		executionPolicy: rfq.ExecutionPolicy.ImmediateOrCancel,
		...(options.plain
			? {}
			: {
					unknownOddTypes: [
						options.marker
							? { type: 65_537n, value: options.marker }
							: conversionMarkerRecord({
									channelId: options.channelId ?? CHANNEL,
									feeratePerKw: options.feeratePerKw ?? 1_000
								}),
						...(ask === false ? [] : [roomRecord(ask)])
					]
				})
	};
};

/**
 * The quote as a book takes it from `peer`: the request, and the accept a
 * giver's server builds for it, at `rate` with the fill given.
 */
export const conversionAccepted = (
	peer: Buffer,
	options: ConversionQuoteOptions = {}
): rfq.AcceptedQuote => {
	const request = conversionRequest(options);
	const toAsset = request.transferType === rfq.TransferType.ReceivePayment;
	const rate = options.rate ?? NOMINAL;
	return new rfq.QuoteSession(peer, request, NOW).receive(
		peer,
		rfq.RFQ_ACCEPT_TYPE,
		rfq.encodeAccept({
			version: 1,
			id: request.id,
			expiry: request.expiry,
			signature: Buffer.alloc(64),
			inAssetRate: toAsset ? rate : rfq.BTC_RATE,
			outAssetRate: toAsset ? rfq.BTC_RATE : rate,
			maxInAsset: options.fill ?? (toAsset ? 2_000_000n : 2_000_000_000n),
			...(options.room !== undefined && {
				unknownOddTypes: [roomRecord(options.room)]
			})
		}),
		NOW
	) as rfq.AcceptedQuote;
};

/** A stored quote as `origin`'s book keeps it, without a store. */
export const storedQuote = (
	origin: lightning.QuoteOrigin,
	options: ConversionQuoteOptions = {}
): lightning.StoredQuote =>
	new lightning.QuoteBook(new lightning.MemoryLightningStore(), {
		now: (): bigint => NOW
	}).put(
		conversionAccepted(origin === 'local' ? TAKER : GIVER, options),
		origin
	);

export const facts = (
	over: Partial<IAssetConversionParentFacts> = {}
): IAssetConversionParentFacts => ({
	targetType:
		'0000000000000000000000000000000000000000000000000000000000000400',
	dustLimitSats: { opener: '354', acceptor: '354' },
	maxAcceptedHtlcs: { opener: 483, acceptor: 483 },
	commitmentFeeratePerKw: 253,
	parentValueSats: '1000000',
	balanceMsat: { opener: '600000000', acceptor: '400000000' },
	...over
});

/** The terms context of one side: the taker's by default, opener and initiator. */
export const termsContext = (
	over: Partial<IAssetConversionTermsContext> = {}
): IAssetConversionTermsContext => ({
	channelId: CHANNEL,
	peer: GIVER_HEX,
	attempt: Buffer.alloc(32, 0xa1),
	isInitiator: true,
	isOpener: true,
	parent: {
		txid: TXID,
		outputIndex: 1,
		stateNumber: '7',
		type: 'plain',
		channelType: '00'
	},
	direction: 'to-asset',
	facts: facts(),
	...over
});

/** A ledger of the channel at state 7 as one side's view gives it. */
export const ledgerView = (
	units: { assetId?: Buffer; local: bigint; peer: bigint }[],
	over: Partial<AssetProfileChannelView> = {}
): AssetProfileChannelView => {
	const balances = units.map((u) => ({
		assetId: u.assetId ?? ASSET,
		local: u.local,
		peer: u.peer
	}));
	return {
		channelId: Buffer.from(CHANNEL, 'hex'),
		initiator: true,
		head: { stateNumber: 7n, digest: Buffer.alloc(32, 7) },
		fundings: [
			{
				outpoint: TXID + ':1',
				balances,
				htlcs: [],
				next: { local: 0n, peer: 0n }
			}
		],
		issuances: balances.map((b) => b.assetId),
		free: balances.map((b) => ({ assetId: b.assetId, units: b.local })),
		peer: balances.map((b) => ({ assetId: b.assetId, units: b.peer })),
		...over
	};
};

/** Spendable records of `units` of `assetId` in the wallet, in two coins. */
export const ownedRecords = (
	units: bigint,
	assetId: Buffer = ASSET,
	groupKey?: Buffer
): tapgarden.OwnedAssetRecord[] => {
	const half = units / 2n;
	return [half, units - half].map((amount, i) => ({
		assetId: assetId.toString('hex'),
		scriptKey: '02' + String(i + 1).repeat(64),
		name: 'conversion',
		type: 0,
		amount: amount.toString(),
		...(groupKey ? { groupKey: groupKey.toString('hex') } : {}),
		anchorOutPoint: 'ee'.repeat(32) + ':' + i,
		scriptKeyDescriptor: { family: 212, index: i, pubKey: KEY.toString('hex') },
		anchorKeyDescriptor: { family: 212, index: i, pubKey: KEY.toString('hex') },
		asset: ''
	})) as unknown as tapgarden.OwnedAssetRecord[];
};

/** The outpoint of the `i`th of `ownedCoins`. */
export const coinAt = (i: number): string => 'ee'.repeat(32) + ':' + i;
/** A coin for each of `units`, with one record on it. */
export const ownedCoins = (
	units: readonly bigint[]
): tapgarden.OwnedAssetRecord[] =>
	units.map((each, i) => ({
		...ownedRecords(each * 2n)[0],
		scriptKey: '02' + String(i).padStart(64, '0'),
		anchorOutPoint: coinAt(i)
	}));

/** One side's host over fakes, linked and attached. */
export interface ConversionSide {
	backend: FakeBackend;
	store: lightning.LightningStore;
	book: lightning.QuoteBook;
	host: DualConversionHost;
	wallet: AssetLightningWallet;
	clock: { now: bigint };
	errors: unknown[];
	/** The node's listing, as the giver's price reads it. */
	rows: Partial<ConversionChannelInfo>[];
	/** The commitment feerate the node tells of its channels, beside the listing. */
	feerate?: number;
	/** The node runs the channels as `Channel`s of its own: they are ordinary ones. */
	ordinary?: boolean;
	/** The wallet's asset records; `listAssets` waits for `gate` while it is set. */
	records: tapgarden.OwnedAssetRecord[];
	gate?: Promise<void>;
	/** The bytes of the proof history of a coin's record, undefined for none, in place of the wallet's store. */
	history?(anchorOutPoint: string): number | undefined;
	/** The version of the split trees that this side makes, and that its peer says it makes. */
	format(own: mssmt.BranchVersion, peers: mssmt.BranchVersion): void;
	/** Every row under `dual-conversion/`, by its key in the store. */
	conversionRows(): Record<string, string>;
	/** Writes the channel's opening and a round at state 7 in this side's store. */
	ledger(initiator: boolean, units: readonly ProfileUnits[]): void;
}

/** What a host keeps its records in, given the store a fixture made for it. */
export type KeptIn = (
	store: lightning.LightningStore
) => lightning.LightningStore;

export const conversionSide = async (
	options: { linked?: boolean; attached?: boolean; keptIn?: KeptIn } = {}
): Promise<ConversionSide> => {
	const backend = fakeBackend();
	const plain = lightningStore(backend, 'tap/ln/');
	const store = options.keptIn?.(plain) ?? plain;
	const clock = { now: NOW };
	const book = new lightning.QuoteBook(store, { now: (): bigint => clock.now });
	const errors: unknown[] = [];
	const host = dualConversionHost(store, { feerateMarginPerKw: 250 }, (error) =>
		errors.push(error)
	);
	const wallet = fakeWallet();
	let peerRecords = peerFormat;
	const side: ConversionSide = {
		backend,
		store,
		book,
		host,
		wallet,
		clock,
		errors,
		rows: [],
		records: [],
		format: (own, peers): void => {
			wallet.freighter = fakeWallet(own).freighter;
			peerRecords = (): Map<bigint, Buffer> =>
				lightning.nativeAssetFeatures(peers);
		},
		conversionRows: (): Record<string, string> =>
			store.transaction((tx) =>
				Object.fromEntries(
					tx.keys('dual-conversion/').map((key) => [key, tx.get(key)!])
				)
			),
		ledger: (initiator, units): void => {
			profileStore(store, {
				channelId: Buffer.from(CHANNEL, 'hex'),
				initiator,
				assets: units,
				head: { stateNumber: 7n, balances: units }
			});
		}
	};
	wallet.stores.assets.listAssets = async (): Promise<
		tapgarden.OwnedAssetRecord[]
	> => {
		if (side.gate) await side.gate;
		return side.records;
	};
	const { proofs } = wallet.stores;
	const stored = proofs.getProofFile.bind(proofs);
	proofs.getProofFile = async (
		assetId,
		scriptKey,
		anchorOutPoint
	): Promise<Buffer | undefined> => {
		if (!side.history) return stored(assetId, scriptKey, anchorOutPoint);
		const bytes = side.history(anchorOutPoint!);
		return bytes === undefined ? undefined : Buffer.alloc(bytes);
	};
	const node = {
		listChannels: (): unknown[] => side.rows,
		getRawChannel: (): unknown => (side.ordinary ? {} : null),
		getAuxiliaryChannelInfo: (): undefined => undefined,
		getPeerCustomRecords: (): Map<bigint, Buffer> => peerRecords(),
		getChannelManager: (): unknown => ({
			finalUpdateStatus: (): unknown =>
				side.feerate === undefined ? null : { feeratePerKw: side.feerate }
		})
	} as unknown as IAssetNode;
	if (options.linked !== false)
		host.link({ quotes: book, node: () => node, now: () => clock.now });
	if (options.attached !== false) await host.attach(wallet);
	return side;
};
