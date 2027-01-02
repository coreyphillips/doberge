import { lightning, rfq, TapError } from 'doberge';
import { HELD } from './lightning-asset-era';
import { carrierMsat } from './lightning-carrier';
import { importedChannels } from './lightning-close-store';
import { listedClosed } from './lightning-conversion-closed';
import {
	CONVERSION_LIMIT_TEXTS,
	requireAmount,
	type AssetConversionLimits
} from './lightning-conversion-limits';
import {
	CONVERSION_FEERATE_MAX_PER_KW,
	CONVERSION_FEERATE_MIN_PER_KW,
	conversionMarkerOf
} from './lightning-conversion-quote';
import {
	CONVERSION_PROPOSE_TEXTS,
	conversionProofsFit
} from './lightning-conversion-propose';
import {
	conversionHold,
	conversionOutcome,
	endedReason,
	type AssetConversionHold,
	type ConversionOutcome
} from './lightning-conversion-outcome';
import {
	conversionReason,
	listedReason,
	reasonOfText,
	refusalText,
	refuseFor,
	type AssetConversionNeeds,
	type AssetConversionReason
} from './lightning-conversion-reasons';
import {
	CONVERSION_TERMS_TEXTS,
	conversionFeeSats,
	conversionKeepMsat,
	conversionNeedsMsat,
	conversionReserveMsat,
	conversionTermsDigest,
	conversionTermsOf,
	mostGiven,
	unitsWorthMsat,
	type ConversionLedger
} from './lightning-conversion-terms';
import {
	conversionInProgress,
	convertingChannel,
	listedChannel,
	type ConversionStarting,
	type DualConversionHost
} from './lightning-dual-conversion';
import {
	conversionTermsKey,
	readConversionAttempt,
	readLastConversion,
	type ConversionAttemptRecord,
	type ConversionState
} from './lightning-dual-conversion-store';
import type {
	ConversionChannelInfo,
	IAssetConversionParentFacts,
	IAssetConversionTerms,
	IAssetNode,
	IConversionStartResult,
	IConversionStatus,
	OpeningRole
} from './lightning-engine';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';
import type { AssetPayments } from './lightning-payments';

/*
 * The conversion API of the quote's taker (beignet#2151): a quote, a start
 * and a status over the agreed terms. The up-front refusals are a
 * convenience in the engine's own words: the engine and the terms members
 * refuse the same starts later whatever an app does first.
 */

/** A conversion's direction as the wallet names it. */
export type AssetConversionDirection = 'to-asset' | 'to-bitcoin';

/** A conversion's trade, as its taker makes it. */
export interface AssetConversionTrade {
	/** The asset ID the trade moves. */
	assetId: Buffer;
	/** The units the taker buys (to an asset) or sells (to bitcoin). */
	units: bigint;
	/**
	 * What the taker pays (to an asset) or is paid (to bitcoin) in msat:
	 * the units' worth at `rate`, with the flat fee added or taken off. To
	 * bitcoin it is below 0 where the units are worth less than the fee: the
	 * taker's bitcoin in the channel pays the rest.
	 */
	bitcoinMsat: bigint;
	/** The flat fee in sats, within `bitcoinMsat`. */
	feeSats: bigint;
	/** The quote's rate, in units per BTC. */
	rate: rfq.FixedPoint;
	/**
	 * The units the taker can be paid over the channel right after the
	 * conversion: the giver's own on it. 0 when it brings none, and to
	 * bitcoin.
	 */
	receiveUnits: bigint;
}

/** A conversion quote this wallet took (`quoteConversion`). */
export interface AssetConversionQuoteView {
	/** The quote's ID: what `startConversion` names it by. */
	quoteId: Buffer;
	/** The peer that gave it, the channel's. */
	peer: Buffer;
	channelId: Buffer;
	direction: AssetConversionDirection;
	assetId: Buffer;
	/** Firm until `expiresAt`, in units per BTC. */
	rate: rfq.FixedPoint;
	/** The funding's feerate the fee is priced at, in sat/kw. */
	feeratePerKw: number;
	/**
	 * The flat fee in sats: `ceil(feeratePerKw * 3000 / 1000)`, whatever the
	 * funding weighs.
	 */
	feeSats: bigint;
	/** Unix seconds: a start after it is refused. */
	expiresAt: bigint;
	/**
	 * The trade a start would make at the listing's balances now. Only an
	 * estimate: a start converts the whole balance at the facts the engine
	 * reads then. `startConversion` takes what this wallet gives of it as
	 * `gives`: to an asset `(bitcoinMsat + 999n) / 1000n`, to bitcoin `units`,
	 * which can be 0. To bitcoin `bitcoinMsat` can be below 0, as in
	 * `AssetConversionTrade`.
	 */
	estimate: { units: bigint; bitcoinMsat: bigint };
	/**
	 * The units this wallet can be paid over the channel right after the
	 * conversion, before it spends any: those the peer brings beside the
	 * ones it sells. 0 when it brings none, and to bitcoin. A channel too
	 * small for units on both sides gets none. Where the node does not tell the
	 * channel's commitment feerate, this is 0 already where the channel is too
	 * small at the quote's own feerate, and past that the start's trade can
	 * still say 0 for it.
	 */
	receiveUnits: bigint;
}

/**
 * Whether a conversion of a channel could start now (`canConvert`), and if
 * not why. `ok: true` says that nothing this wallet can see stands in the
 * way: what the primary asks for it and can pay, and the node's own fee
 * estimate, only the quote and the start tell.
 */
export type AssetConversionCheck =
	| {
			ok: true;
			/**
			 * To bitcoin: how much of the fee this wallet's own bitcoin can pay, in
			 * sats, since it is not needed on the channel. While the wallet holds
			 * units, what the payment of the last ones takes with it is off already.
			 * The units pay what it does not. A wallet about to spend its last units
			 * can go back only at a fee up to this, until it is paid again:
			 * `ceil(feeratePerKw * 3)` sats.
			 */
			spareSats?: bigint;
	  }
	| {
			ok: false;
			reason: AssetConversionReason;
			/** With `below-reserve`, `below-limit` and `fee-short`, and with `nothing` to an asset: the bitcoin that is missing. */
			needs?: AssetConversionNeeds;
	  };

/** A conversion the engine started (`startConversion`). */
export interface AssetConversionStart {
	/** The engine's attempt ID. */
	attempt: Buffer;
	/** The engine's digest of the terms both sides confirm. */
	termsDigest: Buffer;
	direction: AssetConversionDirection;
	quoteId: Buffer;
	/** The exact trade, from the terms this side confirmed; absent once an abandon took them. */
	trade?: AssetConversionTrade;
}

/** A channel's conversion (`conversionStatus`): the engine's, with this wallet's record beside it. */
export interface AssetConversionStatusView {
	channelId: Buffer;
	state: IConversionStatus['state'];
	attempt?: Buffer;
	direction?: AssetConversionDirection;
	/** The peer's text when the peer ended it: data, never to be trusted. */
	reason?: string;
	/**
	 * Why it ended, one of `ASSET_CONVERSION_REASONS`. Absent while it runs,
	 * for one that converted after all, and for an attempt an earlier version
	 * ended.
	 */
	reasonCode?: AssetConversionReason;
	/**
	 * Whether nothing was converted, or the whole balance. Absent while the
	 * conversion runs, and where it is not known: under a hold, also one of an
	 * earlier conversion, but for a conversion that is `stuck` itself and for a
	 * `late` one that this side has settled; after the close of such a held
	 * channel, until the conversion is deep in the chain; and where the node's
	 * own record does not read.
	 */
	traded?: ConversionOutcome['traded'];
	/**
	 * Only of a channel that closed before its conversion was done, or while
	 * the node held it for the conversion: `open` until it is certain which
	 * side of the conversion came back and, for `asset`, this wallet's units
	 * are in the wallet. `bitcoin` does not say that the bitcoin is back: the
	 * closing transaction can still be unconfirmed, and after a force close
	 * the node sweeps the bitcoin only after the channel's delay.
	 */
	close?: ConversionOutcome['close'];
	/**
	 * The node holds the channel, for this conversion or an earlier one, until
	 * it is closed. `engine` keeps the node's own word after that too.
	 */
	held?: true;
	/** Why, exactly while `held` is set. */
	hold?: AssetConversionHold;
	/** In display order. */
	candidateTxid?: string;
	/**
	 * The engine's status of the newest attempt, unchanged. For an attempt
	 * the engine names no more, the status this wallet's record gives.
	 */
	engine: IConversionStatus;
	/** This wallet's record of the attempt, when it agreed to its terms. */
	host?: {
		state: ConversionState;
		role: 'giver' | 'taker';
		quoteId: Buffer;
		/** The first reason an abandon gave, perhaps the peer's text: data only. */
		reason?: string;
		/**
		 * While the terms this side confirmed are kept (an abandon deletes
		 * them): the record keeps the quote's rate and, to bitcoin, the
		 * taker's units beside them. A record an earlier version wrote has
		 * neither, and shows the trade only while the book still holds the
		 * quote (one to three minutes after the start) and, to bitcoin,
		 * while the ledger is at the parent's state.
		 */
		trade?: AssetConversionTrade;
	};
}

/** What the API refuses with in its own words. */
export const CONVERSION_START_TEXTS = {
	unsupported: 'Asset conversion requires dualFunding.assetConversion',
	channelId: 'a conversion names its channel by a 32-byte ID',
	quoteId: 'a conversion names its quote by a 32-byte ID',
	gives:
		'a conversion gives a whole amount: sats above 0 to an asset, units or none to bitcoin',
	feeRate: 'feeRate must give a conversion feerate from 253 to 100000 sat/kw',
	assetId: 'a conversion quote names an asset ID of 32 bytes',
	asset: 'a conversion to an asset names the asset ID it buys',
	/** The words of the ask's own refusal, given before the channel is read. */
	lifetime: 'a conversion quote lives from 30 to 600 seconds',
	unknownChannel: 'no channel of this node has this channel ID',
	quote: 'the conversion quote is used or expired: ask for a new one',
	engine: 'this engine starts no asset conversion',
	target:
		'a conversion goes to-asset, to-bitcoin, or to an asset ID of 32 bytes'
} as const;

/**
 * The engine's own words the early refusals use, so an app reads the same
 * text early or late, and the decline a start's own reason replaces.
 */
export const CONVERSION_ENGINE_TEXTS = {
	peer: 'Asset conversion requires a connected peer',
	held: 'A conversion of this channel is in progress',
	htlc: 'Asset conversion requires a channel with no HTLC',
	outbox: 'Asset conversion requires no pending asset payment change',
	undelivered: 'Asset conversion requires every asset update delivered',
	round: 'Asset conversion requires no asset update round in progress',
	reserve: 'Asset conversion requires both sides at their channel reserve',
	declined: 'Asset conversion host declined the terms'
} as const;

/** What the three calls read, from the service that runs them. */
export interface ConversionStartContext {
	node: IAssetNode;
	store: lightning.LightningStore;
	payments: Pick<AssetPayments, 'quotes' | 'askConversionQuote'>;
	conversions: DualConversionHost;
	now: () => bigint;
	connected: (peer: Buffer) => boolean;
	onError?: (error: unknown) => void;
}

const DIRECTIONS: readonly string[] = ['to-asset', 'to-bitcoin'];
const T = CONVERSION_START_TEXTS;
const E = CONVERSION_ENGINE_TEXTS;
const X = CONVERSION_TERMS_TEXTS;
const Code = BeignetLightningErrorCode;
const hex = (bytes: Buffer): string => bytes.toString('hex');
const other = (role: OpeningRole): OpeningRole =>
	role === 'opener' ? 'acceptor' : 'opener';
const spelled = (direction: string): AssetConversionDirection =>
	direction === 'to-asset' ? 'to-asset' : 'to-bitcoin';
/**
 * The dust limit the estimate takes for both sides: the engine converts no
 * channel with another one to an asset, and to bitcoin it moves nothing.
 */
const ESTIMATE_DUST = '354';

const report = (c: ConversionStartContext, error: unknown): void => {
	try {
		c.onError?.(error);
	} catch {
		// A reporter that fails changes no answer.
	}
};

const channelIdOf = (value: unknown): Buffer =>
	Buffer.isBuffer(value) && value.length === 32
		? Buffer.from(value)
		: refuse(Code.Invalid, T.channelId);

/** The channel's row, refused where the node lists none or no start could ever convert it. */
const channelOf = (
	c: ConversionStartContext,
	channelId: Buffer
): { row: ConversionChannelInfo; peer: Buffer; toAsset: boolean } => {
	const row = convertingChannel(c.node, channelId, c.store);
	if (!row) return refuse(Code.UnknownChannel, T.unknownChannel);
	c.conversions.requireConvertible(channelId);
	return {
		row,
		peer: Buffer.from(row.peerPubkey, 'hex'),
		// The engine converts an asset channel to bitcoin and any other to an asset.
		toAsset: row.auxiliary !== true
	};
};

/** A peer that is here, and makes this wallet's transition proof format. */
const requirePeer = (c: ConversionStartContext, peer: Buffer): void => {
	if (!c.connected(peer)) refuse(Code.PeerOffline, E.peer);
	c.conversions.requirePeerFormat(hex(peer));
};

/**
 * The asset ID of a quote this side may start for the channel: of the
 * conversion kind, of the channel's peer, for this channel and direction,
 * taken here (`'peer'`), unused, unspent and unexpired; else one refusal
 * for all. A quote is spent here by its start's verify, which also writes
 * its use row, or by a refusal after its ask (#251).
 */
const startableQuote = (
	c: ConversionStartContext,
	peer: Buffer,
	quoteId: Buffer,
	channelId: string,
	toAsset: boolean
): Buffer => {
	let asset: Buffer | undefined;
	try {
		const stored = c.payments.quotes.get(peer, quoteId);
		if (stored?.origin === 'peer') {
			const request = rfq.decodeRequest(Buffer.from(stored.request, 'hex'));
			const buys = request.transferType === rfq.TransferType.ReceivePayment;
			// A request without the conversion marker throws here: a payment
			// quote starts nothing.
			if (
				!stored.spent &&
				conversionMarkerOf(request).channelId === channelId &&
				buys === toAsset &&
				!c.conversions.quoteUsed(hex(peer), stored.id) &&
				rfq.decodeAccept(Buffer.from(stored.accept, 'hex')).expiry > c.now()
			)
				asset = buys ? request.inAsset.assetId : request.outAsset.assetId;
		}
	} catch {
		// A quote or a use row that does not read starts nothing.
		asset = undefined;
	}
	return asset ?? refuse(Code.QuoteExpired, T.quote);
};

/**
 * The engine's own preconditions, refused early in its words: no
 * conversion holding the channel, no HTLC, and on a channel of the
 * profile no pending asset change, undelivered update or round in
 * progress. To bitcoin, the ledger the builder reads, whose one issuance
 * must be `assetId` when given: the ledger and the asset it holds.
 */
const preconditions = (
	c: ConversionStartContext,
	row: ConversionChannelInfo,
	toAsset: boolean,
	assetId?: Buffer
): { ledger: ConversionLedger; assetId: Buffer } | undefined => {
	const R = Code.ConversionRefused;
	if (conversionInProgress(row.conversion))
		refuseFor(
			listedReason(row) === 'unfit'
				? 'unfit'
				: row.conversion?.held
					? 'held'
					: 'in-progress',
			R,
			E.held
		);
	const info = c.node.getAuxiliaryChannelInfo(row.channelId);
	const profile = info?.kind === 'profile' ? info : undefined;
	if ((row.htlcCount ?? 0) > 0 || (profile?.htlcs?.length ?? 0) > 0)
		refuse(R, E.htlc);
	if ((profile?.outbox ?? 0) > 0) refuse(R, E.outbox);
	if ((profile?.undelivered ?? 0) > 0) refuse(R, E.undelivered);
	if (profile?.roundInProgress) refuse(R, E.round);
	if (toAsset) return undefined;
	// The builder's checks in its order, but the parent's state, which
	// only the engine's facts give: the current era's ledger, then a held
	// one refused, as the builder refuses it.
	const ledger = c.conversions.conversionLedger(hex(row.channelId));
	const view = ledger.view;
	// A splice lists the funding it spends and the new one until that locks.
	if (view && !view.unreadable && view.fundings.length > 1)
		refuseFor('busy', R, X.ledger);
	// An asset channel of the other kind has no such ledger at all.
	if (!view || view.unreadable || view.fundings.length !== 1)
		return refuseFor(info && !profile ? 'unfit' : 'records', R, X.ledger);
	if (view.held) refuse(R, HELD);
	if (view.issuances.length > 1) refuse(R, X.several);
	if (
		view.issuances.length !== 1 ||
		(assetId && !view.issuances[0].equals(assetId))
	)
		refuse(R, X.another);
	return { ledger, assetId: Buffer.from(view.issuances[0]) };
};

/**
 * To bitcoin, the proofs' size after the ledger checks: the withdrawal's
 * proofs carry the histories of the records at the listing row's funding
 * outpoint, and past 4 MiB the engine refuses them only once the funding
 * is built.
 */
const proofsFit = async (
	c: ConversionStartContext,
	row: ConversionChannelInfo
): Promise<void> => {
	const sizes = row.fundingTxid
		? await c.conversions.parentHistoryBytes(
				row.fundingTxid + ':' + (row.fundingOutputIndex ?? 0)
			)
		: [];
	if (!conversionProofsFit('to-bitcoin', sizes))
		refuse(Code.ConversionRefused, CONVERSION_PROPOSE_TEXTS.proofs);
};

/** Whether the row's balances make up the channel: no HTLC, and nothing lost. */
const addsUp = (row: ConversionChannelInfo): boolean =>
	BigInt(row.localBalanceMsat) + BigInt(row.remoteBalanceMsat) ===
	1000n * BigInt(row.fundingSatoshis);

/**
 * What each side holds of its reserve, in msat, less than 0 when it lacks
 * some. Where the row names no commitment feerate the opener's fee is counted
 * at the least one, and more may be missing.
 */
const aboveReserve = (
	row: ConversionChannelInfo
): { local: bigint; peer: bigint } => {
	const facts = listingFacts(row);
	const capacity = BigInt(row.fundingSatoshis);
	const opener = row.isOpener === true;
	return {
		local:
			BigInt(row.localBalanceMsat) -
			conversionReserveMsat(opener, capacity, facts),
		peer:
			BigInt(row.remoteBalanceMsat) -
			conversionReserveMsat(!opener, capacity, facts)
	};
};

/**
 * Whether a side of an open channel is below the reserve both engines ask of
 * a conversion's start. What the listing says is over or not open yet, and
 * balances that do not add up, are left to the engine.
 */
export const belowReserve = (row: ConversionChannelInfo): boolean => {
	if (listedReason(row) || !addsUp(row)) return false;
	const { local, peer } = aboveReserve(row);
	return local < 0n || peer < 0n;
};

/**
 * What this side's bitcoin can pay of a fee to bitcoin, in msat: all above
 * what the builder keeps on a bitcoin channel. Below 0 where it lacks some.
 */
const spareMsat = (row: ConversionChannelInfo): bigint =>
	BigInt(row.localBalanceMsat) -
	conversionKeepMsat(
		row.isOpener === true,
		BigInt(row.fundingSatoshis),
		listingFacts(row)
	);

/** The units this side holds in the channel it converts to bitcoin. */
const ownUnits = ({
	ledger,
	assetId
}: NonNullable<ReturnType<typeof preconditions>>): bigint =>
	ledger.view?.fundings[0].balances.find((b) => b.assetId.equals(assetId))
		?.local ?? 0n;

/**
 * Refuses a trade the channel's balances leave no room for, whatever the
 * rate. Both sides must be at their reserve, as both engines ask of a start.
 * To an asset this side must also hold more than its keep, its units' carrier
 * and the room for its asset payments included as the builder keeps them,
 * and the fee, and enough above them to give the least that `limits` take; to
 * bitcoin the fee, where it holds no unit that could pay any of it.
 *
 * The sentence is the one the step that would refuse next says: the engine's
 * at a start, whose reserve check goes first, and the builder's at a quote.
 * The reason and what is missing are the same at both.
 */
const tradeable = (
	row: ConversionChannelInfo,
	bitcoin: ReturnType<typeof preconditions>,
	feeratePerKw: number,
	step: 'quote' | 'start',
	limits?: AssetConversionLimits
): void => {
	// Balances that do not add up are left to the builder, which refuses them
	// first, and a channel that is over or not open yet to the engine.
	if (!addsUp(row) || (step === 'start' && listedReason(row))) return;
	const code = Code.ConversionRefused;
	const under = belowReserve(row);
	const above = aboveReserve(row);
	// What this side lacks of what the trade must leave it; the other lacks
	// what it is below its reserve.
	const lacks = bitcoin
		? under
			? -above.local
			: 0n
		: conversionNeedsMsat(
				row.isOpener === true,
				BigInt(row.fundingSatoshis),
				listingFacts(row),
				feeratePerKw,
				limits && BigInt(limits.leastSats)
			) +
			// To hold no more than that leaves nothing to trade.
			(limits?.leastSats ? 0n : 1n) -
			BigInt(row.localBalanceMsat);
	if (bitcoin && !under) {
		const short = 1000n * conversionFeeSats(feeratePerKw) - spareMsat(row);
		if (!ownUnits(bitcoin) && short > 0n)
			refuseFor('fee-short', code, X.feeShort, {
				side: 'local',
				satoshis: (short + 999n) / 1000n
			});
	}
	if (!under && lacks <= 0n) return;
	const nothing = !bitcoin && lacks > 0n && (step === 'quote' || !under);
	const [little, tooLittle] = limits?.leastSats
		? (['below-limit', CONVERSION_LIMIT_TEXTS.below] as const)
		: (['nothing', X.nothing] as const);
	const text = nothing ? tooLittle : E.reserve;
	// What one side lacks only the other can pay it: where that would put the
	// other below its reserve, the channel is too small.
	if (lacks > above.peer) refuseFor('unfit', code, text);
	const msat = lacks > 0n ? lacks : -above.peer;
	refuseFor(under ? 'below-reserve' : little, code, text, {
		side: lacks > 0n ? 'local' : 'peer',
		satoshis: (msat + 999n) / 1000n
	});
};

/**
 * Everything a start is refused for before the engine is asked, but for its
 * quote: the engine's preconditions as this side sees them, to bitcoin the
 * size of the proofs, and the balances. `startConversion` and `canConvert`
 * run it alike.
 */
const startChecks = async (
	c: ConversionStartContext,
	row: ConversionChannelInfo,
	toAsset: boolean,
	assetId?: Buffer
): Promise<ReturnType<typeof preconditions>> => {
	const bitcoin = preconditions(c, row, toAsset, assetId);
	if (bitcoin) await proofsFit(c, row);
	const { limits } = c.conversions.policy;
	tradeable(row, bitcoin, CONVERSION_FEERATE_MIN_PER_KW, 'start', limits);
	return bitcoin;
};

/**
 * The trade `terms` make at `rate`, as its taker makes it: to an asset the
 * units the terms give the taker, to bitcoin `taken` when the record kept
 * them, else the units the taker holds in this side's ledger at the
 * parent's state (the terms carry their sum with the giver's). Undefined
 * when that ledger has moved on.
 */
const tradeOf = (
	terms: IAssetConversionTerms,
	rate: rfq.FixedPoint,
	isOpener: boolean,
	ledger?: ConversionLedger,
	taken?: bigint
): AssetConversionTrade | undefined => {
	const taker = other(terms.giver);
	const feeSats = BigInt(terms.fees.budgets[terms.giver]);
	const assetId = Buffer.from(terms.units.issuances[0].assetId, 'hex');
	let units: bigint;
	let bitcoinMsat: bigint;
	let receiveUnits = 0n;
	if (terms.direction === 'to-asset') {
		const split = terms.firstCommitment.units?.[0];
		if (!split) throw Error('Asset conversion terms give no units');
		units = BigInt(split[taker]);
		receiveUnits = BigInt(split[terms.giver]);
		bitcoinMsat = unitsWorthMsat(units, rate) + 1000n * feeSats;
	} else if (taken !== undefined) {
		units = taken;
		bitcoinMsat = unitsWorthMsat(units, rate) - 1000n * feeSats;
	} else {
		const view = ledger?.view;
		// A held view prices nothing, as one the build would refuse; with no
		// round past the era's seed the ledger is at the seed.
		if (
			!view ||
			view.unreadable ||
			view.held ||
			view.fundings.length !== 1 ||
			(view.head?.stateNumber ?? ledger!.seed) !==
				BigInt(terms.parent.stateNumber)
		)
			return undefined;
		const held = view.fundings[0].balances.find((b) =>
			b.assetId.equals(assetId)
		);
		const mine: OpeningRole = isOpener ? 'opener' : 'acceptor';
		units = (taker === mine ? held?.local : held?.peer) ?? 0n;
		bitcoinMsat = unitsWorthMsat(units, rate) - 1000n * feeSats;
	}
	return {
		assetId,
		units,
		bitcoinMsat,
		feeSats,
		rate: { coefficient: rate.coefficient, scale: rate.scale },
		receiveUnits
	};
};

const rateOf = (stored: lightning.StoredQuote): rfq.FixedPoint =>
	lightning.quoteAssetRate(
		rfq.decodeRequest(Buffer.from(stored.request, 'hex')),
		rfq.decodeAccept(Buffer.from(stored.accept, 'hex'))
	);

/**
 * The trade of a recorded attempt, from the terms its verify wrote and the
 * rate (and, to bitcoin, the taker's units) it kept with them: undefined
 * once an abandon took the terms, a throw when they are not the record's.
 * A record written before it kept them reads the quote's rate while the
 * book holds the quote, and the ledger while it is at the parent's state.
 */
const recordedTrade = (
	c: ConversionStartContext,
	record: ConversionAttemptRecord,
	termsDigest: string | undefined
): AssetConversionTrade | undefined => {
	const bytes = c.store.transaction((tx) =>
		tx.get(conversionTermsKey(record.attempt))
	);
	if (bytes === undefined || !record.reference) return undefined;
	const terms = JSON.parse(bytes) as IAssetConversionTerms;
	if (
		hex(conversionTermsDigest(bytes)) !== termsDigest ||
		terms?.agreement?.reference !== record.reference
	)
		throw Error(
			'Asset conversion terms on record are not those of the attempt'
		);
	let rate: rfq.FixedPoint | undefined = record.rate && {
		coefficient: BigInt(record.rate.coefficient),
		scale: record.rate.scale
	};
	if (!rate) {
		const stored = c.payments.quotes.get(
			Buffer.from(record.peer, 'hex'),
			Buffer.from(record.reference, 'hex')
		);
		if (!stored) return undefined;
		rate = rateOf(stored);
	}
	if (terms.direction === 'to-asset')
		return tradeOf(terms, rate, record.isOpener);
	return record.takerUnits !== undefined
		? tradeOf(
				terms,
				rate,
				record.isOpener,
				undefined,
				BigInt(record.takerUnits)
			)
		: tradeOf(
				terms,
				rate,
				record.isOpener,
				c.conversions.conversionLedger(record.channelId)
			);
};

/** What a refusal says, as `canConvert` answers it. Any other error is thrown again. */
const refusedCheck = (error: unknown): AssetConversionCheck => {
	if (!(error instanceof TapError)) throw error;
	const needs = error.details?.needs as AssetConversionNeeds | undefined;
	return {
		ok: false,
		reason: conversionReason(error),
		...(needs && { needs })
	};
};

/**
 * The facts an estimate takes from the listing row, by opening role, at
 * `feeratePerKw` where the row names no commitment feerate.
 */
export const listingFacts = (
	row: ConversionChannelInfo,
	feeratePerKw = CONVERSION_FEERATE_MIN_PER_KW
): IAssetConversionParentFacts => {
	const local = String(row.localBalanceMsat);
	const remote = String(row.remoteBalanceMsat);
	return {
		targetType: '',
		dustLimitSats: { opener: ESTIMATE_DUST, acceptor: ESTIMATE_DUST },
		maxAcceptedHtlcs: { opener: 483, acceptor: 483 },
		commitmentFeeratePerKw: row.feeratePerKw ?? feeratePerKw,
		parentValueSats: String(row.fundingSatoshis),
		balanceMsat:
			row.isOpener === true
				? { opener: local, acceptor: remote }
				: { opener: remote, acceptor: local }
	};
};

/**
 * About what a conversion to an asset at `feeratePerKw` would take of this
 * side now, in sats, the fee included: at most one unit's worth more than a
 * quote says, which alone knows the price. With whether that is within
 * `limits`.
 */
export const givesAbout = (
	row: ConversionChannelInfo,
	feeratePerKw: number,
	limits?: AssetConversionLimits
): { sats: bigint; check: AssetConversionCheck } => {
	const sats = mostGiven(
		BigInt(row.localBalanceMsat),
		row.isOpener === true,
		BigInt(row.fundingSatoshis),
		listingFacts(row, feeratePerKw),
		feeratePerKw
	);
	try {
		tradeable(row, undefined, feeratePerKw, 'quote', limits);
		requireAmount(limits, sats);
		return { sats, check: { ok: true } };
	} catch (error) {
		return { sats, check: refusedCheck(error) };
	}
};

/**
 * The terms a start of the quote `stored` would build over the listing row:
 * to bitcoin with the channel's ledger, whose own state is then the parent's.
 */
export const listingTerms = (
	row: ConversionChannelInfo,
	stored: lightning.StoredQuote,
	ledger?: ConversionLedger,
	facts = listingFacts(row)
): IAssetConversionTerms =>
	conversionTermsOf(
		{
			channelId: hex(row.channelId),
			parent: {
				txid: row.fundingTxid ?? '00'.repeat(32),
				outputIndex: row.fundingOutputIndex ?? 0,
				// To bitcoin the state the build compares with: the round
				// head's, else the era's seed; to an asset 0.
				stateNumber: ledger
					? String(ledger.view?.head?.stateNumber ?? ledger.seed)
					: '0',
				type: ledger ? 'asset' : 'plain',
				channelType: ''
			},
			direction: ledger ? 'to-plain' : 'to-asset',
			isOpener: row.isOpener === true
		},
		facts,
		stored,
		ledger
	);

/**
 * Asks the channel's peer for a conversion quote, after the early
 * refusals, and gives it with an estimate of its trade.
 */
export async function quoteConversion(
	c: ConversionStartContext,
	params: {
		channelId: Buffer;
		asset?: Buffer;
		feeRate: number;
		lifetimeSeconds?: number;
	}
): Promise<AssetConversionQuoteView> {
	const channelId = channelIdOf(params?.channelId);
	const feeRate = params.feeRate;
	const feeratePerKw =
		typeof feeRate === 'number' && Number.isFinite(feeRate)
			? Math.ceil(250 * feeRate)
			: 0;
	if (
		feeratePerKw < CONVERSION_FEERATE_MIN_PER_KW ||
		feeratePerKw > CONVERSION_FEERATE_MAX_PER_KW
	)
		refuse(Code.Invalid, T.feeRate);
	const asked = params.asset;
	if (asked !== undefined && !(Buffer.isBuffer(asked) && asked.length === 32))
		refuse(Code.Invalid, T.assetId);
	const lifetime = params.lifetimeSeconds;
	if (
		lifetime !== undefined &&
		!(Number.isSafeInteger(lifetime) && lifetime >= 30 && lifetime <= 600)
	)
		refuse(Code.Invalid, T.lifetime);
	const { row, peer, toAsset } = channelOf(c, channelId);
	requirePeer(c, peer);
	// The one argument the direction decides, before the engine's
	// preconditions.
	if (toAsset && asked === undefined) refuse(Code.Invalid, T.asset);
	const bitcoin = preconditions(c, row, toAsset, asked);
	if (bitcoin) await proofsFit(c, row);
	const assetId = bitcoin?.assetId ?? asked;
	if (!assetId) return refuse(Code.Invalid, T.asset);
	// Both before the ask, which would spend a quote of the giver's day and
	// hold the channel's one live quote.
	const { limits } = c.conversions.policy;
	tradeable(row, bitcoin, feeratePerKw, 'quote', limits);
	const stored = await c.payments
		.askConversionQuote({
			peer,
			channelId,
			assetId,
			toAsset,
			feeratePerKw,
			lifetimeSeconds: params.lifetimeSeconds
		})
		.catch((error: unknown) => {
			// A primary that gives no word may refuse for what the listing
			// shows here too: a channel that is over, or not open yet.
			const listed =
				conversionReason(error) === 'declined' && listedReason(row);
			if (listed && error instanceof TapError)
				Object.assign(error, {
					details: { ...error.details, reason: listed }
				});
			throw error;
		});
	try {
		const view = quoteView(
			{ channelId, row, peer, toAsset, assetId, bitcoin, feeratePerKw },
			stored
		);
		if (toAsset)
			requireAmount(limits, (view.estimate.bitcoinMsat + 999n) / 1000n);
		return view;
	} catch (error) {
		// A quote refused after the ask is never given: it is over, and
		// spent in this side's book, so no start takes it (#251). A fault
		// there is said, and the refusal stands.
		try {
			c.payments.quotes.spend(peer, Buffer.from(stored.id, 'hex'));
		} catch (fault) {
			report(c, fault);
		}
		throw error;
	}
}

/** The view of a conversion quote `quoteConversion` took, with its estimate; a throw refuses it. */
const quoteView = (
	asked: {
		channelId: Buffer;
		row: ConversionChannelInfo;
		peer: Buffer;
		toAsset: boolean;
		assetId: Buffer;
		bitcoin: ReturnType<typeof preconditions>;
		feeratePerKw: number;
	},
	stored: lightning.StoredQuote
): AssetConversionQuoteView => {
	const { channelId, row, peer, toAsset, assetId, bitcoin, feeratePerKw } =
		asked;
	const rate = rateOf(stored);
	const tradeAt = (
		facts: IAssetConversionParentFacts
	): AssetConversionTrade | undefined =>
		tradeOf(
			listingTerms(row, stored, bitcoin?.ledger, facts),
			rate,
			row.isOpener === true,
			bitcoin?.ledger
		);
	// The ledger read above is at its own head, so a trade always reads.
	const trade =
		tradeAt(listingFacts(row)) ?? refuse(Code.ConversionRefused, X.ledger);
	let { receiveUnits } = trade;
	if (receiveUnits)
		try {
			receiveUnits =
				tradeAt(listingFacts(row, feeratePerKw))?.receiveUnits ?? 0n;
		} catch {
			// At that feerate the channel converts nothing.
			receiveUnits = 0n;
		}
	return {
		quoteId: Buffer.from(stored.id, 'hex'),
		peer,
		channelId,
		direction: toAsset ? 'to-asset' : 'to-bitcoin',
		assetId: Buffer.from(assetId),
		rate: { coefficient: rate.coefficient, scale: rate.scale },
		feeratePerKw,
		feeSats: conversionFeeSats(feeratePerKw),
		expiresAt: rfq.decodeAccept(Buffer.from(stored.accept, 'hex')).expiry,
		estimate: { units: trade.units, bitcoinMsat: trade.bitcoinMsat },
		receiveUnits
	};
};

/**
 * Starts a conversion under a quote this side took, after the early
 * refusals: the node's start, with any text a terms member kept during
 * it in place of the engine's decline, then the trade the terms on record
 * give. With `gives`, the terms are refused when they give another amount.
 */
export async function startConversion(
	c: ConversionStartContext,
	params: { channelId: Buffer; quoteId: Buffer; gives?: bigint }
): Promise<AssetConversionStart> {
	const channelId = channelIdOf(params?.channelId);
	const { quoteId, gives } = params;
	if (!Buffer.isBuffer(quoteId) || quoteId.length !== 32)
		refuse(Code.Invalid, T.quoteId);
	if (gives !== undefined && !(typeof gives === 'bigint' && gives >= 0n))
		refuse(Code.Invalid, T.gives);
	const { row, peer, toAsset } = channelOf(c, channelId);
	if (toAsset && gives === 0n) refuse(Code.Invalid, T.gives);
	requirePeer(c, peer);
	const channel = hex(channelId);
	const assetId = startableQuote(c, peer, quoteId, channel, toAsset);
	await startChecks(c, row, toAsset, assetId);
	if (typeof c.node.startConversion !== 'function')
		refuse(Code.Unsupported, T.engine);
	const { starts } = c.conversions;
	const quote = hex(quoteId);
	const start: ConversionStarting = { gives };
	// An amount holds for its own start alone, and the engine, which takes one
	// of a channel at a time, does not say which one it asks the terms for: a
	// second start of the quote takes no amount, and leaves the first one its own.
	const first = !starts.has(quote);
	if (!first && gives !== undefined) refuse(Code.ConversionRefused, E.held);
	// Only a text a member keeps during this start replaces the engine's
	// decline: an earlier one, at either side, is not this start's reason.
	c.conversions.clearKept(channel);
	let started: IConversionStartResult | undefined;
	let failure: { error: unknown } | undefined;
	if (first) starts.set(quote, start);
	try {
		started = await c.node.startConversion!(Buffer.from(channelId), {
			reference: Buffer.from(quoteId)
		});
	} catch (error) {
		failure = { error };
	} finally {
		if (first) starts.delete(quote);
	}
	if (failure) {
		const said = refusalText(failure.error);
		// Taken for a decline alone: a second start, which the engine refuses in
		// its own words, leaves the first one its text.
		const text =
			said === E.declined ? (c.conversions.takeKept(channel) ?? said) : said;
		// Until a start resolves its refusal is this side's or its engine's
		// own, never the peer's text, so its sentence names the reason; the
		// listing tells a channel that is not open yet from one of another kind.
		const reason = reasonOfText(text) ?? 'failed';
		throw new TapError(Code.ConversionRefused, text, {
			cause: failure.error,
			details: {
				reason: reason === 'unfit' ? (listedReason(row) ?? reason) : reason,
				...(reason === 'changed' && { gives: start.exact }),
				...(start.needs && { needs: start.needs })
			}
		});
	}
	const attempt = String(started!.attempt);
	const result: AssetConversionStart = {
		attempt: Buffer.from(attempt, 'hex'),
		termsDigest: Buffer.from(String(started!.termsDigest), 'hex'),
		direction: spelled(started!.direction),
		quoteId: Buffer.from(quoteId)
	};
	// Read once the start resolved: its verify wrote the terms before they
	// were sent. The conversion runs whatever this read finds.
	try {
		const record = c.store.transaction((tx) =>
			readConversionAttempt(tx, attempt)
		);
		if (record && record.reference !== hex(quoteId))
			throw Error('Asset conversion attempt on record names another quote');
		const trade =
			record && recordedTrade(c, record, String(started!.termsDigest));
		if (trade) result.trade = trade;
	} catch (error) {
		report(c, error);
	}
	return result;
}

/**
 * Whether a start could pass now, from what this side sees without asking
 * the peer, writing or reserving anything: the start's own checks
 * (`startChecks`), and for what only the engine checks there, the state the
 * node lists the channel in. `target` is a direction, or the asset ID to
 * convert to; one the channel already has leaves nothing to convert.
 */
export async function canConvert(
	c: ConversionStartContext,
	id: Buffer,
	target: AssetConversionDirection | Buffer
): Promise<AssetConversionCheck> {
	const channelId = channelIdOf(id);
	const asset = Buffer.isBuffer(target) ? target : undefined;
	if (asset ? asset.length !== 32 : !DIRECTIONS.includes(target as string))
		refuse(Code.Invalid, T.target);
	const no = (reason: AssetConversionReason): AssetConversionCheck => ({
		ok: false,
		reason
	});
	try {
		const { row, peer, toAsset } = channelOf(c, channelId);
		// Before the peer is looked for: a channel that is over stays so.
		const listed = listedReason(row);
		if (listed === 'unfit' || listed === 'records') return no(listed);
		requirePeer(c, peer);
		if (toAsset ? target === 'to-bitcoin' : target !== 'to-bitcoin') {
			if (!asset) return no('nothing');
			// The asset the channel holds, or another one, for which it has to
			// become a bitcoin channel first.
			const { view } = c.conversions.conversionLedger(hex(channelId));
			if (!view || view.unreadable) return no('records');
			return no(
				view.issuances.some((held) => held.equals(asset)) ? 'nothing' : 'unfit'
			);
		}
		const bitcoin = await startChecks(c, row, toAsset);
		if (listed) return no(listed);
		if (!bitcoin) return { ok: true };
		// The payment that spends the last units takes a carrier with them.
		const last = ownUnits(bitcoin) ? carrierMsat(BigInt(ESTIMATE_DUST)) : 0n;
		const spare = (spareMsat(row) - last) / 1000n;
		return { ok: true, spareSats: spare > 0n ? spare : 0n };
	} catch (error) {
		return refusedCheck(error);
	}
}

/** What the engine said of an attempt it names no more, from this side's record of it. */
const statusOf = (record: ConversionAttemptRecord): IConversionStatus => ({
	state: 'withdrawn',
	attempt: record.attempt,
	direction: record.direction === 'to-asset' ? 'to-asset' : 'to-plain',
	giver: (record.role === 'giver') === record.isOpener ? 'opener' : 'acceptor',
	isInitiator: record.isInitiator,
	...(record.reason !== undefined && { reason: record.reason })
});

/** A record of an attempt this side agreed to: a tombstone of another names no quote. */
const agreed = (
	record: ConversionAttemptRecord | undefined,
	channelId: string
): record is ConversionAttemptRecord &
	Required<Pick<ConversionAttemptRecord, 'role' | 'reference'>> =>
	record?.channelId === channelId && !!record.role && !!record.reference;

/** The states of an attempt after which the channel starts none on the same funding. */
const TOOK_FUNDING: readonly string[] = ['adopted', 'stuck', 'parent-closed'];
const sameFunding = (
	a: ConversionAttemptRecord,
	b: ConversionAttemptRecord
): boolean =>
	a.parent.txid === b.parent.txid &&
	a.parent.outputIndex === b.parent.outputIndex;

/**
 * This side's last ended attempt, when it is newer than the one the engine
 * names: that one is over, and none was agreed since the last ended. A start
 * this side refused itself is newer still, and shown unless only what this
 * side agreed to is asked for. An earlier version leaves the row behind when
 * it agrees to the next one, which is newer once it took the funding that both
 * were to spend.
 */
const lastEnded = (
	c: ConversionStartContext,
	channelId: string,
	listed: IConversionStatus | undefined,
	agreedOnly: boolean
): ConversionAttemptRecord | undefined => {
	if (
		listed &&
		(listed.state === 'unreadable' ||
			listed.state === 'cancelled' ||
			conversionInProgress(listed))
	)
		return undefined;
	return c.store.transaction((tx) => {
		const last = readLastConversion(tx, channelId);
		if (!agreed(last, channelId) || last.attempt === listed?.attempt)
			return undefined;
		if (!listed) return last;
		const named = readConversionAttempt(tx, listed.attempt!);
		if (
			named &&
			TOOK_FUNDING.includes(listed.state) &&
			sameFunding(named, last)
		)
			return undefined;
		const refused = listed.state === 'withdrawn' && !agreed(named, channelId);
		return refused && !agreedOnly ? undefined : last;
	});
};

/** Whether the units of a closed asset channel are in the wallet, as `channels()` reads it: after a cooperative close or a force close. */
const unitsBack = (c: ConversionStartContext, channelId: Buffer): boolean => {
	const info = c.node.getAuxiliaryChannelInfo(channelId);
	return (
		(info?.kind === 'profile' && info.closeRecovered === true) ||
		importedChannels(c.store).has(hex(channelId))
	);
};

/**
 * The channel's conversion: undefined while there was none; else the
 * engine's status of the newest attempt, with this wallet's record of it when
 * it agreed to its terms, and what became of it. The engine names an attempt
 * that ended early only while it runs: this side's own record of its last one
 * takes its place then.
 *
 * With `read`, the listing row the events' look has just read, a start this
 * side refused is left out: no event is about one.
 */
export function conversionStatus(
	c: ConversionStartContext,
	channelId: Buffer,
	read?: ConversionChannelInfo
): AssetConversionStatusView | undefined {
	const id = channelIdOf(channelId);
	const row = read ?? listedChannel(c.node, id);
	if (!row) return undefined;
	const channel = hex(id);
	let last: ConversionAttemptRecord | undefined;
	try {
		last = lastEnded(c, channel, row.conversion, !!read);
	} catch (error) {
		report(c, error);
	}
	const engine = last ? statusOf(last) : row.conversion;
	if (!engine) return undefined;
	const closed = listedClosed(row);
	const hold = closed ? undefined : conversionHold(c.store, channel, engine);
	const view: AssetConversionStatusView = {
		channelId: id,
		state: engine.state,
		...(engine.attempt !== undefined && {
			attempt: Buffer.from(engine.attempt, 'hex')
		}),
		...(engine.direction !== undefined && {
			direction: spelled(engine.direction)
		}),
		...(engine.reason !== undefined && { reason: engine.reason }),
		...(hold && { held: true as const, hold }),
		...(engine.candidateTxid !== undefined && {
			candidateTxid: engine.candidateTxid
		}),
		engine: { ...engine }
	};
	if (engine.attempt === undefined) return view;
	let record = last;
	try {
		record ??= c.store.transaction((tx) =>
			readConversionAttempt(tx, engine.attempt!)
		);
	} catch (error) {
		report(c, error);
	}
	const ours = agreed(record, channel) ? record : undefined;
	try {
		const recovered =
			(engine.state === 'parent-closed' ||
				(engine.state === 'adopted' && !!engine.held && closed)) &&
			unitsBack(c, id);
		Object.assign(
			view,
			c.store.transaction((tx) =>
				conversionOutcome(tx, row, engine, ours, recovered)
			)
		);
	} catch (error) {
		report(c, error);
	}
	const reasonCode = endedReason(engine, ours, closed);
	// One that confirmed after it had ended did not fail in the end.
	if (reasonCode && view.traded !== 'everything') view.reasonCode = reasonCode;
	if (!ours) return view;
	let trade: AssetConversionTrade | undefined;
	try {
		trade = recordedTrade(c, ours, ours.termsDigest);
	} catch (error) {
		report(c, error);
	}
	view.host = {
		state: ours.state,
		role: ours.role,
		quoteId: Buffer.from(ours.reference, 'hex'),
		...(ours.reason !== undefined && { reason: ours.reason }),
		...(trade && { trade })
	};
	return view;
}
