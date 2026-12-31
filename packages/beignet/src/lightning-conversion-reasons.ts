import { lightning, TapError, WalletErrorCode } from 'doberge';
import type { ConversionChannelInfo } from './lightning-engine';
import { BeignetLightningErrorCode } from './lightning-errors';

/*
 * Why a conversion was refused, or ended, in one word an app can act on.
 * The sentences stay for people who read logs.
 */

/**
 * Every reason a conversion is refused with (`details.reason`) or ended with
 * (`conversionStatus().reasonCode`), grouped by what the person can do.
 *
 * Pay first:
 * - `below-reserve`: a side holds less bitcoin than the channel's reserve.
 *   `details.needs` says which side, and how much is missing at least.
 * - `nothing`: this side has nothing to convert, or nothing above what the
 *   channel must keep.
 * - `fee-short`: on the way back to bitcoin, this side's units, if it has any,
 *   and its bitcoin above what the channel must keep are worth less than the
 *   fee. `details.needs` says how much bitcoin is missing. Units are as good.
 *
 * Wait, or ask again:
 * - `busy`: a payment, an update, a splice, a funding that is not confirmed,
 *   live quotes, the day's quotes or what the primary trades in a day are in
 *   the way. `details.wait` is `day` for the last two, which begin anew at
 *   midnight UTC.
 * - `in-progress`: a conversion of the channel is running.
 * - `offline`: the peer is not connected.
 * - `expired`: the quote is used or over, or fits the channel no more: ask
 *   for a new one.
 * - `no-price`: the primary gave no price: none is set, it is too old, it
 *   does not trade that way now, or no answer came.
 * - `feerate`: the feerate is not known, out of range, or below the node's
 *   floor.
 * - `changed`: the wallet would give another amount than was confirmed, since
 *   the channel changed after the quote. `details.gives` is what it would give
 *   now.
 * - `failed`: a step on this side failed, or the conversion's transaction was
 *   replaced or never confirmed.
 * - `declined`: it was refused, or ended before both sides had agreed, and
 *   this side cannot say why. When it stays, ask the primary's operator.
 *
 * Never on this channel:
 * - `unfit`: it is closed, too small or of another kind, or holds several
 *   issuances or another asset.
 * - `not-offered`: this node or the peer converts no channels. A wallet that
 *   was restored from a backup converts none.
 * - `proofs-too-big`: the proof files of the units pass the size limit.
 *
 * Pay some in or out first, or choose another asset (the host's or its peer's
 * `limits`, which no conversion back to bitcoin has):
 * - `below-limit`: this side would give less than the least amount for units.
 *   `details.needs` says how much is missing, where this side finds it before
 *   it asks.
 * - `above-limit`: it would give more than the most.
 * - `asset-not-taken`: the asset has a group, or was issued too early.
 *
 * Update first:
 * - `peer-outdated`: the other side does not make transition proofs in the
 *   format that this wallet makes. It has to be updated.
 * - `outdated`: the other side makes the newer format, and this wallet does
 *   not. This wallet has to be updated.
 *
 * Ask the primary's operator:
 * - `primary-short`: it holds too few units or too little bitcoin, or never
 *   trades so many units at once.
 * - `primary-full`: its wallets hold as many units together as it sells them.
 * - `not-named`: it sells units to the wallets that its operator has named, and
 *   this one is not among them.
 *
 * Close the channel:
 * - `held`: the node holds the channel (`hold` says why).
 * - `records`: this wallet's records of the channel do not read or do not fit,
 *   also when asked again.
 *
 * A later version may add a word: read one you do not know as `failed`.
 */
export const ASSET_CONVERSION_REASONS = Object.freeze([
	'below-reserve',
	'nothing',
	'fee-short',
	'busy',
	'in-progress',
	'offline',
	'expired',
	'no-price',
	'feerate',
	'changed',
	'failed',
	'declined',
	'unfit',
	'not-offered',
	'proofs-too-big',
	'below-limit',
	'above-limit',
	'asset-not-taken',
	'peer-outdated',
	'outdated',
	'primary-short',
	'primary-full',
	'not-named',
	'held',
	'records'
] as const);
/** One of `ASSET_CONVERSION_REASONS`. */
export type AssetConversionReason = (typeof ASSET_CONVERSION_REASONS)[number];

/** The bitcoin a side of the channel lacks for a conversion, at least. */
export interface AssetConversionNeeds {
	/** `local` is this wallet's side, `peer` the other one. */
	side: 'local' | 'peer';
	satoshis: bigint;
}

export const isConversionReason = (
	value: unknown
): value is AssetConversionReason =>
	(ASSET_CONVERSION_REASONS as readonly unknown[]).includes(value);

/**
 * The one word a primary's reject of a conversion quote carries as its whole
 * message, and what the asking wallet reads it as. Whether it is short of
 * units or of bitcoin it does not say: its own `onError` does.
 */
export const CONVERSION_REJECT_WORDS = Object.freeze({
	'primary-short': 'primary-short',
	'no-price': 'no-price',
	'live-quote': 'busy',
	'daily-limit': 'busy',
	'below-reserve': 'below-reserve',
	'below-limit': 'below-limit',
	'above-limit': 'above-limit',
	'asset-not-taken': 'asset-not-taken',
	'primary-full': 'primary-full',
	'not-named': 'not-named',
	// Said of the wallet that asks, and of the primary itself.
	outdated: 'outdated',
	'peer-outdated': 'peer-outdated'
} as const satisfies Record<string, AssetConversionReason>);
export type ConversionRejectWord = keyof typeof CONVERSION_REJECT_WORDS;
const REASON_OF_WORD: ReadonlyMap<string, AssetConversionReason> = new Map(
	Object.entries(CONVERSION_REJECT_WORDS)
);
/**
 * The same for the reject of a request to be paid units, and the code the
 * asking wallet refuses with. Both are about what that wallet knows: its
 * amount, and its own channel, quotes and invoices with the primary.
 */
export const RECEIVE_REJECT_WORDS = Object.freeze({
	'rate-too-coarse': BeignetLightningErrorCode.RateTooCoarse,
	'channel-short': BeignetLightningErrorCode.InsufficientInbound
} as const);
/** By the message of a peer, which can be any text. */
export const CODE_OF_RECEIVE_WORD: ReadonlyMap<
	string,
	BeignetLightningErrorCode
> = new Map(Object.entries(RECEIVE_REJECT_WORDS));
/** The same for a request to pay: the units the primary misses are on the wallet's own side. */
export const CODE_OF_PAY_WORD: ReadonlyMap<string, BeignetLightningErrorCode> =
	new Map([['channel-short', BeignetLightningErrorCode.InsufficientOutbound]]);

/** All that the reject of a payment's quote may say: a limit is said as for a conversion. */
export const PAYMENT_REJECT_WORDS = Object.freeze({
	...CONVERSION_REJECT_WORDS,
	...RECEIVE_REJECT_WORDS
});

export type RejectWord = keyof typeof PAYMENT_REJECT_WORDS;
/** Beside the error, which stays as it was thrown for whoever reads the log. */
const WORD_OF_ERROR = new WeakMap<object, RejectWord>();

/** Gives `error` back, noted to travel as `word` when it refuses a quote. */
export const rejecting = (word: RejectWord, error: unknown): unknown => {
	if (typeof error === 'object' && error) WORD_OF_ERROR.set(error, word);
	return error;
};

/**
 * The word a refusal travels as, or undefined for none: only one of `words`,
 * those of what was asked, since an application can throw one error twice.
 */
export const rejectWordOf = (
	error: unknown,
	words: object = CONVERSION_REJECT_WORDS
): RejectWord | undefined => {
	// The book's own: it has no place until a quote it holds is over.
	const full =
		error instanceof TapError &&
		error.code === lightning.LightningErrorCode.TooManyRequests;
	const word = full
		? 'live-quote'
		: typeof error === 'object' && error
			? WORD_OF_ERROR.get(error)
			: undefined;
	return word && word in words ? word : undefined;
};

/**
 * What each sentence of a refusal means: this library's own and the
 * engine's, as it says them. A sentence that is not here is `failed`. The
 * engine's are its own words only until a start has resolved: after that an
 * end may carry the peer's text, which is never looked up here.
 */
const REASON_OF_TEXT: ReadonlyMap<string, AssetConversionReason> = new Map(
	Object.entries({
		// The engine's preconditions of a start.
		'Asset conversion requires a connected peer': 'offline',
		'Asset conversion requires both sides at their channel reserve':
			'below-reserve',
		'Asset conversion requires a feerate estimate': 'feerate',
		'Asset conversion requires an original conversion wallet': 'unfit',
		'Asset conversion requires a confirmed live funding': 'busy',
		'Asset conversion requires no pending splice': 'busy',
		'Asset conversion requires no asset update round in progress': 'busy',
		'Asset conversion requires no settle or fail owed upstream for a forward over the channel':
			'busy',
		'Asset conversion requires a funded ready channel': 'unfit',
		'Asset conversion requires the recovery asset type': 'unfit',
		'Asset conversion requires an open channel': 'unfit',
		'Asset conversion requires a channel with no HTLC': 'busy',
		'Asset conversion requires no pending asset payment change': 'busy',
		'Asset conversion requires every asset update delivered': 'busy',
		'Asset conversion requires a quiescent channel': 'busy',
		'Asset conversion requires channel parameters that fit the asset type':
			'unfit',
		// The engine's start.
		'Asset conversion is not offered by this node': 'not-offered',
		'Asset conversion is not negotiated with this peer': 'not-offered',
		'A conversion of this channel is in progress': 'in-progress',
		'Another conversion of this channel is in progress': 'in-progress',
		'Another conversion of this channel is pending': 'in-progress',
		"Peer's conversion of this channel goes first": 'in-progress',
		'Asset conversion repeats a withdrawn attempt too soon': 'busy',
		'Asset conversion agreement has expired': 'expired',
		'Asset conversion funding feerate is below the local floor': 'feerate',
		'Peer disconnected': 'offline',
		'Asset conversion ended by a close': 'unfit',
		'Asset conversion withdrawn': 'failed',
		'Invalid asset conversion agreement reference': 'failed',
		'Asset conversion host declined the terms': 'failed',
		'Invalid asset conversion terms': 'failed',
		'Unsupported asset conversion terms version': 'failed',
		'Asset conversion terms name a different parent': 'failed',
		'Asset conversion names a different target type': 'failed',
		"Asset conversion channel parameters differ from the channel's": 'failed',
		'Invalid asset conversion units': 'failed',
		'Invalid asset conversion amounts or fees': 'failed',
		"Asset conversion commitment feerate differs from the channel's": 'failed',
		'Asset conversion terms name a different agreement': 'failed',
		'Asset conversion lock depth must be 3 to 6': 'failed',
		'Invalid asset conversion feerate margin': 'failed',
		// The terms, which the quote's estimate and the start build alike.
		'Asset conversion has nothing to trade': 'nothing',
		'Asset conversion has too little to pay its fee': 'fee-short',
		'Asset conversion exceeds its quote': 'expired',
		'Asset conversion parent balances do not add up': 'records',
		"Asset conversion would breach the quote giver's reserve": 'below-reserve',
		'Asset conversion quote and its room to be paid pass the most units an amount holds':
			'failed',
		'Asset conversion of several issuances needs a later version': 'unfit',
		'Asset conversion quote names another asset': 'unfit',
		"Asset conversion host ledger is not at the parent's state": 'records',
		'Asset conversion would give another amount than was confirmed': 'changed',
		'Funding reorganization is awaiting reconciliation': 'held',
		// The quote a start names, as the terms members read it.
		'Asset conversion names no conversion quote of this peer': 'expired',
		'Asset conversion quote names another channel or direction': 'expired',
		'Asset conversion quote was used': 'expired',
		'Asset conversion quote is started only by its taker': 'failed',
		'Asset conversion terms digest differs from the terms': 'failed',
		'Asset conversion terms differ from the quote': 'failed',
		'Asset conversion attempt was abandoned': 'failed',
		'Asset conversion attempt is already recorded': 'failed',
		'A restored payout wallet cannot convert a channel': 'not-offered',
		'Asset conversion requires a peer that makes the newer transition proof format: update the other side':
			'peer-outdated',
		'Asset conversion requires the newer transition proof format, which the peer makes and this wallet was not made to (splitTreeActivationHeight)':
			'outdated',
		'Asset conversion requires a final channel, not an ordinary one': 'unfit',
		// The limits of a host.
		'Asset conversion to an asset gives less than the least that this host takes part in':
			'below-limit',
		'Asset conversion to an asset gives more than the most that this host takes part in':
			'above-limit',
		'Asset conversion is to an asset that this host does not take: one with a group, or one that was issued before those it takes':
			'asset-not-taken',
		// The proposal: the primary's units, coins and fee.
		'Asset conversion giver holds too few units to sell': 'primary-short',
		'Asset conversion giver units were reserved elsewhere': 'primary-short',
		'Asset conversion giver coin is not a native witness coin': 'primary-short',
		'Asset conversion giver coin differs from its transaction': 'primary-short',
		'Asset conversion giver coin carries assets': 'primary-short',
		"Asset conversion giver coin's transaction is too large": 'primary-short',
		'Asset conversion giver cannot fund its coin, contribution and fee':
			'primary-short',
		'Asset conversion funding does not fit its fee budget': 'primary-short',
		'Asset conversion giver needs sparse signing, reservations and a taproot change address':
			'failed',
		'Asset conversion giver units differ from their history or key': 'failed',
		'Asset conversion proofs would exceed the 4 MiB limit': 'proofs-too-big',
		'Asset conversion context differs from its record': 'failed',
		'Asset conversion attempt is past its proposal': 'failed',
		'Asset conversion terms differ from the verified terms': 'failed',
		// The one argument a person may have chosen.
		'feeRate must give a conversion feerate from 253 to 100000 sat/kw':
			'feerate',
		// A primary's answer that this side cannot take.
		'the room to be paid in the conversion quote is no version 1 record of 9 bytes':
			'declined',
		'a conversion quote to bitcoin has no room to be paid': 'declined',
		'the conversion quote gives room to be paid that was not asked for':
			'declined',
		'the conversion quote gives more room to be paid than was asked for':
			'declined'
	} satisfies Record<string, AssetConversionReason>)
);

/** The word of a sentence, or undefined for one the table does not hold. */
export const reasonOfText = (text: string): AssetConversionReason | undefined =>
	REASON_OF_TEXT.get(text);

const Code = BeignetLightningErrorCode;
/** The codes that say the reason by themselves. */
const REASON_OF_CODE: ReadonlyMap<string, AssetConversionReason> = new Map<
	string,
	AssetConversionReason
>([
	[Code.PeerOffline, 'offline'],
	[Code.UnknownChannel, 'unfit'],
	[Code.Unsupported, 'not-offered'],
	[Code.QuoteExpired, 'expired'],
	[Code.FundingInputs, 'primary-short'],
	[WalletErrorCode.FeeAboveLimit, 'primary-short']
]);

/** The text a refusal or fault carries, without the code a TapError puts before it. */
export const refusalText = (error: unknown): string => {
	if (!(error instanceof Error)) return String(error);
	const coded = error instanceof TapError ? error.code + ': ' : undefined;
	return coded && error.message.startsWith(coded)
		? error.message.slice(coded.length)
		: error.message;
};

/**
 * The reason of a refusal: the word it names itself, a primary's word in its
 * reject, else its code's or its sentence's. Only for what this side or its
 * own engine threw.
 */
export const conversionReason = (error: unknown): AssetConversionReason => {
	if (error instanceof TapError) {
		const { details } = error;
		if (isConversionReason(details?.reason)) return details.reason;
		if (error.code === Code.NoQuote)
			// Without a reject no answer came, or one that names no price.
			return details?.peerCode === undefined
				? 'no-price'
				: (REASON_OF_WORD.get(String(details.peerMessage)) ?? 'declined');
		const reason = REASON_OF_CODE.get(error.code);
		if (reason) return reason;
	}
	return reasonOfText(refusalText(error)) ?? 'failed';
};

/** A refusal that names its own reason, and what is missing when that is known. */
export const refuseFor = (
	reason: AssetConversionReason,
	code: (typeof Code)[keyof typeof Code],
	text: string,
	needs?: AssetConversionNeeds
): never => {
	throw new TapError(code, text, {
		details: { reason, ...(needs && { needs }) }
	});
};

/** The primary's word for what begins anew at midnight UTC, which no short wait changes. */
const DAY_OVER: ConversionRejectWord = 'daily-limit';
/** What a primary's word says of the wait, for the details of the refusal. */
export const waitOf = (word: string): { wait?: 'day' } =>
	word === DAY_OVER ? { wait: 'day' } : {};

/**
 * Runs a call of the conversion API and puts the reason in the `details` of
 * what it refuses with. The code, the sentence, the cause and the rest of the
 * details stay. A fault that is no `TapError` passes as it is.
 */
export const withReason = async <T>(run: () => Promise<T>): Promise<T> => {
	try {
		return await run();
	} catch (error) {
		if (error instanceof TapError)
			Object.assign(error, {
				details: { ...error.details, reason: conversionReason(error) }
			});
		throw error;
	}
};

/**
 * What the listing's `state` says of a start, where only the engine checks
 * it: a channel that is over, one that is not open yet or in a splice, and
 * one whose peer has not taken it up again since it connected.
 */
const REASON_OF_STATE: ReadonlyMap<string, AssetConversionReason> = new Map(
	Object.entries({
		SHUTTING_DOWN: 'unfit',
		NEGOTIATING_CLOSING: 'unfit',
		CLOSED: 'unfit',
		FORCE_CLOSED: 'unfit',
		ERRORED: 'unfit',
		AWAITING_TX_SIGNATURES: 'busy',
		AWAITING_FUNDING_CONFIRMED: 'busy',
		AWAITING_CHANNEL_READY: 'busy',
		SPLICING: 'busy',
		AWAITING_REESTABLISH: 'offline'
	} satisfies Record<string, AssetConversionReason>)
);

/**
 * Why the listing says that no conversion of the channel starts, or
 * undefined. A channel the node holds, which it lists as `ERRORED`, is left
 * to the hold's own refusal.
 */
export const listedReason = (
	row: ConversionChannelInfo
): AssetConversionReason | undefined => {
	const { conversion } = row;
	const state = String(row.state);
	if (state === 'ERRORED') {
		if (conversion?.held) return undefined;
		if (conversion?.state === 'unreadable') return 'records';
	}
	// One that was cancelled is over only once its cancel has confirmed.
	return (
		REASON_OF_STATE.get(state) ??
		(conversion?.state === 'cancelled' ? 'in-progress' : undefined)
	);
};
