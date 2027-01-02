import { lightning, tapgarden } from 'doberge';
import { BeignetErrorCode } from './keys';
import type { AssetConversionReason } from './lightning-conversion-reasons';
import { BeignetLightningErrorCode } from './lightning-errors';
import { isUnreadable } from './lightning-store';

/**
 * Every code the module answers with, whether a route refuses with it or an
 * answer names it as a `reason`: its HTTP status, and what it means for a
 * person. An app may show its own words for a code instead.
 */
export const ASSET_EXTENSION_CODES = {
	// The module as a whole.
	ASSETS_STARTING: {
		status: 503,
		message: 'The assets of this wallet are still starting: try again soon.'
	},
	WALLET_ERROR: {
		status: 502,
		message: 'Something went wrong in the wallet, and its log says what.'
	},
	ENGINE_UNSUPPORTED: {
		status: 503,
		message: 'The assets do not run on this Beignet.'
	},
	NETWORK_UNSUPPORTED: {
		status: 503,
		message: 'The assets do not run on this network.'
	},
	WALLET_UNSUPPORTED: {
		status: 503,
		message: 'This wallet is not set up for assets yet.'
	},
	OLDER_RECORDS: {
		status: 503,
		message:
			'The wallet still has asset channels of an older kind: close them first.'
	},
	INVALID_PARAMS: {
		status: 400,
		message: 'The request is not one this route takes, so nothing was done.'
	},
	NOT_FOUND: { status: 404, message: 'There is nothing here by that name.' },
	SERVICE_DRAINING: {
		status: 409,
		message: 'The wallet is shutting down, so it takes on nothing new.'
	},
	// The primary and its prices.
	NO_PRIMARY: {
		status: 409,
		message: 'This wallet has no primary, so there is nobody to ask.'
	},
	PEER_UNREACHABLE: {
		status: 502,
		message:
			'The other side is not connected or does not answer: try again soon.'
	},
	PRIMARY_UNSUPPORTED: {
		status: 409,
		message:
			'The primary has no assets: it runs an older version, or has them switched off.'
	},
	PEER_GAVE_NO_PRICE: {
		status: 502,
		message: 'The primary gave no price, so nothing was done.'
	},
	PRIMARY_LIMIT: {
		status: 409,
		message:
			'That is more than the primary trades at a time, so nothing was done.'
	},
	QUOTE_EXPIRED: {
		status: 410,
		message: 'That quote is over: ask for a new one.'
	},
	QUOTE_CHANGED: {
		status: 409,
		message: 'More would leave than was agreed to, so nothing was done.'
	},
	RATE_TOO_COARSE: {
		status: 409,
		message:
			'At this price that amount cannot be named exactly, or is too small.'
	},
	// The chain server.
	CHAIN_NO_ANSWER: {
		status: 502,
		message:
			'The chain server does not do what the wallet needs of it: if this stays, name another server.'
	},
	CHAIN_SILENT: {
		status: 502,
		message:
			'The newest block that the wallet knows is more than a day old: if this stays, name another server.'
	},
	// The asset that is named, and its channel.
	ASSET_UNKNOWN: {
		status: 400,
		message: 'That is no asset that this wallet holds or its primary offers.'
	},
	NO_CHANNEL: { status: 409, message: 'The wallet has no channel for that.' },
	CHANNEL_CLOSING: {
		status: 409,
		message: 'The channel is closing, and what it held comes back on chain.'
	},
	CHANNEL_FAILED: {
		status: 409,
		message: 'The channel has failed and carries no payment.'
	},
	CHANNEL_HELD: {
		status: 409,
		message: 'The channel is held because of a switch, and carries no payment.'
	},
	CHANNEL_SETTLING: {
		status: 409,
		message: 'The channel is getting ready: try again soon.'
	},
	CHANNEL_PAYMENTS_FULL: {
		status: 409,
		message:
			'The channel carries as many payments as it can until one has ended.'
	},
	RECORDS_UNREADABLE: {
		status: 500,
		message: 'The wallet has asset records that this version cannot read.'
	},
	// Being paid, and paying.
	INSUFFICIENT_INBOUND: {
		status: 409,
		message: 'The channel cannot receive that much.'
	},
	PEER_CHANNEL_BITCOIN_SHORT: {
		status: 409,
		message:
			'The other side of the channel has too little bitcoin left to carry a payment.'
	},
	INSUFFICIENT_OUTBOUND: {
		status: 409,
		message: 'The channel cannot send that much.'
	},
	CHANNEL_BITCOIN_SHORT: {
		status: 409,
		message:
			'This side of the channel has too little bitcoin left to carry a payment.'
	},
	PAYMENT_UNSUPPORTED: {
		status: 409,
		message: 'This wallet pays Lightning invoices only.'
	},
	BAD_INVOICE: {
		status: 400,
		message: 'That is not a Lightning invoice this wallet can read.'
	},
	INVOICE_EXPIRED: {
		status: 400,
		message: 'That invoice has expired: ask for a new one.'
	},
	AMOUNT_REQUIRED: {
		status: 400,
		message: 'The invoice names no amount, so one is needed.'
	},
	ALREADY_PAID: {
		status: 409,
		message: 'This wallet has paid that invoice, or is paying it now.'
	},
	SPENDING_LIMIT: {
		status: 409,
		message: "The wallet's own spending limit refused it, so nothing was paid."
	},
	PAYMENT_NOT_ADMITTED: {
		status: 409,
		message:
			'The channel did not take the payment for now, so nothing was paid.'
	},
	OUTCOMES_UNDELIVERED: {
		status: 409,
		message:
			'The wallet has not taken in how earlier payments ended, so nothing was paid.'
	},
	NO_ROUTE: {
		status: 409,
		message:
			'No way to the receiver was found within the fee limit, so nothing was paid.'
	},
	OWN_INVOICE: {
		status: 409,
		message: "The invoice is this wallet's own, so it cannot be paid from here."
	},
	PAYMENT_NOT_SENT: {
		status: 502,
		message: 'The payment could not be made, so nothing was paid.'
	},
	// Switching the channel between bitcoin and an asset.
	SWITCH_IN_PROGRESS: {
		status: 409,
		message: 'The channel is being switched, and takes no payment until it is.'
	},
	SWITCH_NOTHING: {
		status: 409,
		message:
			'There is nothing to switch: the channel is empty, or the asset has one already.'
	},
	SWITCH_FEE_SHORT: {
		status: 409,
		message:
			'What the wallet has in the channel does not pay the fee of a switch back to bitcoin.'
	},
	SWITCH_BELOW_RESERVE: {
		status: 409,
		message: 'A side of the channel is below its reserve, so it cannot switch.'
	},
	SWITCH_BELOW_LIMIT: {
		status: 409,
		message:
			'The wallet has less bitcoin in the channel than a switch to an asset takes now.'
	},
	SWITCH_ABOVE_LIMIT: {
		status: 409,
		message: 'That is more than one switch to an asset takes on this network.'
	},
	ASSET_NOT_TAKEN: {
		status: 409,
		message:
			'This network takes no asset that has a group, or that was issued before those it takes.'
	},
	SWITCH_BUSY: {
		status: 409,
		message: 'The channel is busy with something else: try again soon.'
	},
	SWITCH_UNFIT: { status: 409, message: 'This channel cannot be switched.' },
	SWITCH_RECORDS: {
		status: 409,
		message: 'The records of the channel do not add up.'
	},
	SWITCH_PROOFS_TOO_BIG: {
		status: 409,
		message: 'The history of the units is too long to send in a switch.'
	},
	SWITCH_NOT_OFFERED: {
		status: 409,
		message: 'This wallet or its primary does not offer the switch.'
	},
	PRIMARY_OUTDATED: {
		status: 409,
		message: 'The primary has to be updated before it can do that.'
	},
	WALLET_OUTDATED: {
		status: 409,
		message: 'This wallet has to be updated before its channel can switch.'
	},
	SWITCH_FEERATE: {
		status: 409,
		message: 'There is no usable fee rate for the switch.'
	},
	SWITCH_CHANGED: {
		status: 409,
		message:
			'The balance to switch has changed since the quote, so nothing was done.'
	},
	SWITCH_FAILED: {
		status: 502,
		message: 'Something went wrong with the switch.'
	},
	PRIMARY_SHORT: {
		status: 409,
		message: 'The primary has too little for that now.'
	},
	PRIMARY_FULL: {
		status: 409,
		message:
			'The wallets of the primary hold about as much together as they may for now.'
	},
	WALLET_NOT_NAMED: {
		status: 409,
		message:
			'The primary sells the asset only to the wallets that its operator has named.'
	},
	PRIMARY_DAILY_LIMIT: {
		status: 409,
		message:
			'The primary has reached a limit for the day, so nothing was done: a new day begins at 00:00 UTC.'
	},
	PRIMARY_DECLINED: {
		status: 409,
		message: 'The wallet and its primary did not agree on the switch.'
	},
	UNPAID_INVOICES: {
		status: 409,
		message:
			'Invoices in the unit of the channel are not paid yet, and cannot be after this.'
	},
	// Holding an asset that has no channel yet.
	ASSET_HELD: {
		status: 409,
		message: 'The wallet has a channel for that asset already.'
	},
	HOLD_IN_PROGRESS: {
		status: 409,
		message: 'The asset is still being set up.'
	},
	BITCOIN_CHANNEL_MISSING: {
		status: 409,
		message:
			'It takes a bitcoin channel with the primary, and this wallet has none.'
	},
	BITCOIN_CHANNEL_SHORT: {
		status: 409,
		message:
			'The bitcoin channel of the wallet has too little to spend for that.'
	},
	HOLD_COSTS_MORE: {
		status: 409,
		message:
			'It costs more now than was agreed to, so nothing was paid: try again.'
	},
	HOLD_FAILED: {
		status: 502,
		message:
			'The asset could not be set up, and its bitcoin is still in the wallet: try again.'
	},
	// Closing the channel together with the other side.
	CLOSE_NOT_OFFERED: {
		status: 409,
		message:
			'This wallet or the other side cannot close the channel together with the other.'
	},
	CLOSE_FEE_SHORT: {
		status: 409,
		message:
			'The side that opened the channel has too little bitcoin in it to pay for closing it.'
	},
	PAYMENTS_UNDER_WAY: {
		status: 409,
		message:
			'Payments are under way in the channel, and the close waits for them.'
	},
	UNITS_ON_CHAIN: {
		status: 409,
		message:
			'The units of the channel would lie on chain, where they can only be sent to an address.'
	},
	// What the close of one side alone waits for.
	EXIT_COIN_SHORT: {
		status: 409,
		message:
			'The close needs a confirmed coin that pays more for it: send some bitcoin to this wallet.'
	},
	EXIT_FEES_HIGH: {
		status: 409,
		message: 'Fees are high now, so the close goes on once they fall.'
	},
	// What a primary offers, and what its operator has to look after.
	PRICE_MISSING: {
		status: 409,
		message: 'The asset has no price, so it is not offered.'
	},
	PRICE_STALE: {
		status: 409,
		message: 'The price of the asset is too old to quote by.'
	},
	CAP_MISSING: {
		status: 409,
		message: 'The asset has no daily limit, so it is not offered.'
	},
	CAP_NEAR: {
		status: 409,
		message: 'Most of what the asset may trade in a day is used.'
	},
	LIMIT_LOW: {
		status: 409,
		message: 'A limit of the asset is below what the largest channel needs.'
	},
	OFFER_MISSING: {
		status: 409,
		message:
			'The primary does not trade the asset that way: a wallet cannot switch back from one that it does not buy.'
	},
	UNITS_SHORT: {
		status: 409,
		message: 'One switch can take fewer units than the largest channel needs.'
	},
	QUOTES_OUT: {
		status: 409,
		message:
			'Quotes that are out hold all that may be traded now: they end within minutes.'
	},
	HISTORY_LONG: {
		status: 409,
		message:
			'The history of these units is long, so before long no wallet can switch to the asset.'
	},
	BITCOIN_SHORT: {
		status: 409,
		message:
			'The free coins do not pay for the way back of every wallet: add bitcoin, or join small coins, as one takes only eight.'
	},
	NO_FREE_COIN: {
		status: 409,
		message: 'No free coin is large enough to pay for a switch.'
	},
	SPARE_COINS_LOW: {
		status: 409,
		message:
			'Few spare coins are left for claims, and without them payments stop.'
	},
	// Why no coin is split now, though coins of the right size are missing.
	COINS_SHORT: {
		status: 409,
		message:
			'There is no coin large enough to make what is missing: add that in one payment, or wait until fees fall.'
	},
	COINS_UNCONFIRMED: {
		status: 409,
		message:
			'The bitcoin that came in has no block yet, and is split once it has one.'
	},
	SPLIT_AFTER_SWITCH: {
		status: 409,
		message:
			'A wallet is switching its channel or may start to, and coins are split after that.'
	},
	SPLIT_AFTER_PAYMENT: {
		status: 409,
		message:
			'Payments under way need the coins that are there, and coins are split after that.'
	},
	SPLIT_FEES_HIGH: {
		status: 409,
		message: 'Fees are high now, so coins are split once they fall.'
	},
	SPLIT_DAY_LIMIT: {
		status: 409,
		message:
			'Coins were split as often or as dearly as they may be in 24 hours, so the next split waits.'
	},
	PRIMARY_STOPPED: {
		status: 409,
		message: 'The primary is stopped, and begins nothing until it is resumed.'
	},
	ROUTING_TERMS_LOW: {
		status: 409,
		message:
			'The forwarding terms stated to wallets are below what the node charges, so nothing is quoted.'
	},
	TERMS_UNCHECKED: {
		status: 409,
		message: 'No ordinary channel shows yet what the node charges.'
	},
	COURIER_MISSING: {
		status: 409,
		message: 'The app has set no proof courier, so there is no address to give.'
	},
	COURIER_UNREACHABLE: {
		status: 502,
		message: 'The proof courier gave no usable answer: try again soon.'
	},
	// Units on chain that are sent to an address.
	BAD_ADDRESS: {
		status: 400,
		message: 'That is not an address for units that this wallet can read.'
	},
	ADDRESS_NETWORK: {
		status: 400,
		message: 'That address is for another network.'
	},
	ADDRESS_UNSUPPORTED: {
		status: 409,
		message:
			'This wallet cannot send to that kind of address: ask for one of version 1 with an exact amount.'
	},
	ADDRESS_ASSET: {
		status: 409,
		message:
			'That address asks for another asset, or for one of which the wallet has no units on chain.'
	},
	COURIER_UNKNOWN: {
		status: 409,
		message:
			'The address names a proof server that this app does not know, so nothing was sent.'
	},
	ONCHAIN_UNITS_SHORT: {
		status: 409,
		message: 'The wallet cannot send that many units from the chain now.'
	},
	ALREADY_SENT: {
		status: 409,
		message:
			'This wallet has paid that address, or is paying it now: to pay again, ask for a new address.'
	},
	SEND_BUSY: {
		status: 409,
		message:
			'Another send has no confirmations yet, and the next one waits for it.'
	},
	SEND_FEERATE: {
		status: 409,
		message: 'There is no usable fee rate for the send.'
	},
	SEND_FEE_LOW: {
		status: 409,
		message:
			'The network does not take the send at its fee now: send it again to the same address at a higher rate.'
	},
	SEND_INPUT_GONE: {
		status: 409,
		message:
			'A coin that pays for the send is gone: send it again to the same address.'
	},
	SEND_STOPPED: {
		status: 409,
		message: 'The wallet stopped before the send went out, so nothing left it.'
	},
	SEND_UNKNOWN: {
		status: 409,
		message:
			'The units of the send were spent by a transaction that this copy of the wallet does not know.'
	},
	PROOF_MISSING: {
		status: 409,
		message:
			'The wallet has no proof of the send: it is made once the send has its confirmations.'
	},
	// Swaps over toItself, and hold cancellation.
	SWAP_NOT_SENT: {
		status: 502,
		message: 'Nothing was sent, so the swap did not start.'
	},
	SWAP_DECLINED: {
		status: 409,
		message: 'The primary declined this swap, so ask for a new quote.'
	},
	SWAP_REJECTED: {
		status: 409,
		message: 'This wallet refused the units on the way back, so nothing moved.'
	},
	SWAP_FAILED: {
		status: 502,
		message: 'The swap failed before it finished, so nothing moved.'
	},
	SWAP_LOST: {
		status: 502,
		message:
			'The peer took the units back on the chain and kept the outgoing payment.'
	},
	SWAP_TAKEN_UNPAID: {
		status: 502,
		message: 'The other side took it and sent nothing back.'
	},
	HOLD_CANNOT_CANCEL: {
		status: 409,
		message:
			'This hold can only be cancelled while asking for or opening a channel.'
	}
} satisfies Record<string, { status: number; message: string }>;

export type AssetExtensionCode = keyof typeof ASSET_EXTENSION_CODES;

/** A refusal in the shape Beignet answers a route's caller with. */
export class AssetRefusal extends Error {
	readonly status: number;

	constructor(
		readonly extensionCode: AssetExtensionCode,
		more?: string,
		readonly details?: Record<string, unknown>
	) {
		const { status, message } = ASSET_EXTENSION_CODES[extensionCode];
		super(more ? `${message.slice(0, -1)}: ${more}.` : message);
		this.name = 'AssetRefusal';
		this.status = status;
	}
}

/** The host's codes that say more to a caller than that something went wrong. */
const CODES = new Map<string, AssetExtensionCode>([
	[BeignetLightningErrorCode.NotReady, 'ASSETS_STARTING'],
	[BeignetLightningErrorCode.Unsupported, 'ENGINE_UNSUPPORTED'],
	[BeignetLightningErrorCode.ServiceDraining, 'SERVICE_DRAINING'],
	[BeignetLightningErrorCode.PeerOffline, 'PEER_UNREACHABLE'],
	[BeignetLightningErrorCode.Timeout, 'PEER_UNREACHABLE'],
	// So many asks of a peer wait only while it does not answer.
	[lightning.LightningErrorCode.TooManyRequests, 'PEER_UNREACHABLE'],
	[BeignetLightningErrorCode.NoQuote, 'PEER_GAVE_NO_PRICE'],
	[BeignetLightningErrorCode.QuoteExpired, 'QUOTE_EXPIRED'],
	[BeignetLightningErrorCode.PriceBound, 'QUOTE_CHANGED'],
	[BeignetLightningErrorCode.RateTooCoarse, 'RATE_TOO_COARSE'],
	[BeignetLightningErrorCode.UnknownChannel, 'NO_CHANNEL'],
	[BeignetLightningErrorCode.OldChannel, 'NO_CHANNEL'],
	[BeignetLightningErrorCode.ChannelSettling, 'CHANNEL_SETTLING'],
	[BeignetLightningErrorCode.HtlcLimit, 'CHANNEL_PAYMENTS_FULL'],
	[BeignetLightningErrorCode.InsufficientInbound, 'INSUFFICIENT_INBOUND'],
	[BeignetLightningErrorCode.PeerCarrierUnfunded, 'PEER_CHANNEL_BITCOIN_SHORT'],
	[BeignetLightningErrorCode.InsufficientOutbound, 'INSUFFICIENT_OUTBOUND'],
	[BeignetLightningErrorCode.CarrierUnfunded, 'CHANNEL_BITCOIN_SHORT'],
	[BeignetLightningErrorCode.BadInvoice, 'BAD_INVOICE'],
	[BeignetLightningErrorCode.InvoiceExpired, 'INVOICE_EXPIRED'],
	[BeignetLightningErrorCode.AmountRequired, 'AMOUNT_REQUIRED'],
	[BeignetLightningErrorCode.AlreadyPaid, 'ALREADY_PAID'],
	[BeignetLightningErrorCode.SpendingLimit, 'SPENDING_LIMIT'],
	[BeignetLightningErrorCode.HtlcNotAdmitted, 'PAYMENT_NOT_ADMITTED'],
	[BeignetLightningErrorCode.OutcomesUndelivered, 'OUTCOMES_UNDELIVERED'],
	[BeignetLightningErrorCode.PaymentUnsupported, 'PAYMENT_NOT_SENT'],
	[BeignetLightningErrorCode.Payment, 'PAYMENT_NOT_SENT']
]);

/** By shape: a report of the host's carries the code and text of an error without being one. */
const read = (
	error: unknown
): {
	code?: unknown;
	message?: unknown;
	details?: Record<string, unknown>;
	cause?: unknown;
} => (error ?? {}) as object;

/** What the details of an error say, or those of its cause, where its code says less. */
const detailed = (error: unknown): AssetExtensionCode | undefined => {
	const { details, cause } = read(error);
	if (details?.noRoute) return 'NO_ROUTE';
	if (details?.wait === 'day') return 'PRIMARY_DAILY_LIMIT';
	if (details?.peerMessage === 'primary-short') return 'PRIMARY_LIMIT';
	return (details ?? read(cause).details)?.tooSmall
		? 'RATE_TOO_COARSE'
		: undefined;
};

/**
 * The code for an error. One with no place in the list is WALLET_ERROR, unless
 * all that went wrong is that the chain server gave no answer.
 */
export const codeFor = (error: unknown): AssetExtensionCode =>
	error instanceof AssetRefusal
		? error.extensionCode
		: // The daemon that comes back has the database again.
			isFenced(error)
			? 'ASSETS_STARTING'
			: isUnreadable(error)
				? 'RECORDS_UNREADABLE'
				: (detailed(error) ??
					CODES.get(String(read(error).code)) ??
					(tapgarden.isNoAnswer(error) ? 'CHAIN_NO_ANSWER' : 'WALLET_ERROR'));
/** Whether a code leaves open what went wrong, so that only the log can say it. */
export const isOpenQuestion = (code: AssetExtensionCode): boolean =>
	code === 'WALLET_ERROR' || code === 'CHAIN_NO_ANSWER';

/** The code for each reason the host names for a switch that it refused, or that ended. */
export const SWITCH_CODES: Readonly<
	Record<AssetConversionReason, AssetExtensionCode>
> = {
	'below-reserve': 'SWITCH_BELOW_RESERVE',
	nothing: 'SWITCH_NOTHING',
	'fee-short': 'SWITCH_FEE_SHORT',
	busy: 'SWITCH_BUSY',
	'in-progress': 'SWITCH_IN_PROGRESS',
	offline: 'PEER_UNREACHABLE',
	expired: 'QUOTE_EXPIRED',
	'no-price': 'PEER_GAVE_NO_PRICE',
	feerate: 'SWITCH_FEERATE',
	changed: 'SWITCH_CHANGED',
	failed: 'SWITCH_FAILED',
	declined: 'PRIMARY_DECLINED',
	unfit: 'SWITCH_UNFIT',
	'not-offered': 'SWITCH_NOT_OFFERED',
	'proofs-too-big': 'SWITCH_PROOFS_TOO_BIG',
	'below-limit': 'SWITCH_BELOW_LIMIT',
	'above-limit': 'SWITCH_ABOVE_LIMIT',
	'asset-not-taken': 'ASSET_NOT_TAKEN',
	'peer-outdated': 'PRIMARY_OUTDATED',
	outdated: 'WALLET_OUTDATED',
	'primary-short': 'PRIMARY_SHORT',
	'primary-full': 'PRIMARY_FULL',
	'not-named': 'WALLET_NOT_NAMED',
	held: 'CHANNEL_HELD',
	records: 'SWITCH_RECORDS'
};
/** The code for a refusal of a switch: by its reason, and where that says no more than that it failed, by its code. */
export const switchCodeFor = (error: unknown): AssetExtensionCode => {
	const code = codeFor(error);
	const said = SWITCH_CODES[
		read(error).details?.reason as AssetConversionReason
	] as AssetExtensionCode | undefined;
	return said && (said !== 'SWITCH_FAILED' || code === 'WALLET_ERROR')
		? said
		: code;
};

/** The code for a refusal of a close together. The host's and the engine's come before anything is on record. */
export const closeCodeFor = (error: unknown): AssetExtensionCode => {
	const { code, details } = read(error);
	if (
		code === BeignetLightningErrorCode.Unsupported ||
		code === BeignetLightningErrorCode.Recovery ||
		details?.reason === 'peer-outdated'
	)
		return 'CLOSE_NOT_OFFERED';
	if (details?.reason === 'anchor-unfunded') return 'CLOSE_FEE_SHORT';
	if (details?.reason === 'state') return 'RECORDS_UNREADABLE';
	// The engine is at something else with the channel.
	return code === BeignetLightningErrorCode.Channel
		? 'CHANNEL_SETTLING'
		: codeFor(error);
};

const DAY_MS = 86_400_000;
/** How far the clock of a primary may be behind. */
const CLOCK_MS = 60_000;
/** When the day of a limit is over, in milliseconds. A primary counts it by UTC. */
export const dayEnds = (now: number): number =>
	(Math.floor((now - CLOCK_MS) / DAY_MS) + 1) * DAY_MS;

/**
 * Whether an error says no more than that a confirmation is not there yet. A
 * wait that a failing chain server broke off has the same code, and a cause.
 */
export const isNotYet = (error: unknown): boolean => {
	const { code, cause } = read(error);
	return (
		code === tapgarden.TapgardenErrorCode.NotBuried ||
		(code === BeignetErrorCode.Timeout && !cause)
	);
};

/**
 * Whether an error is Beignet's word for a database it has taken away, or is
 * replacing: this attachment is over, and nothing is wrong.
 */
export const isFenced = (error: unknown): boolean => {
	for (let at = error; at instanceof Error; at = at.cause)
		if (
			/database connection is not open|database is being replaced/.test(
				at.message
			)
		)
			return true;
	return false;
};

/**
 * What the log may say of an error: its text without the long runs of letters
 * and digits, as a key, a preimage, a proof or an address is one. A text can
 * quote one, and can be a peer's. The shortest address has 26 characters.
 */
export const loggable = (error: unknown): string =>
	String(read(error).message ?? error)
		.replace(/[0-9A-Za-z+/=]{26,}/g, '...')
		.replace(/[\p{Cc}\p{Cf}\u{2028}\u{2029}]+/gu, ' ')
		.slice(0, 300);
