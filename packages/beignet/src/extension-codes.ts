import { lightning, tapgarden } from 'ts-tap';
import { BeignetErrorCode } from './keys';
import { BeignetLightningErrorCode } from './lightning-errors';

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
	INVALID_PARAMS: {
		status: 400,
		message: 'The request is not one this route takes, so nothing was done.'
	},
	NOT_FOUND: { status: 404, message: 'There is nothing here by that name.' },
	WALLET_ERROR: {
		status: 502,
		message: 'Something went wrong in the wallet, and its log says what.'
	},
	ENGINE_UNSUPPORTED: {
		status: 503,
		message: 'This version of Beignet lacks what the assets need.'
	},
	NETWORK_UNSUPPORTED: {
		status: 503,
		message: 'The assets do not run on this network.'
	},
	OLDER_RECORDS: {
		status: 503,
		message:
			'The database holds the records of the older Umbrel host, which this module does not open.'
	},
	FEE_POLICY_REFUSED: {
		status: 409,
		message:
			'The node did not take the fee limits it was given, so it opens no asset channel.'
	},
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
	PEER_NO_ASSET_CHANNELS: {
		status: 409,
		message: 'The primary does not take asset channels.'
	},
	PEER_GAVE_NO_PRICE: {
		status: 502,
		message: 'The primary gave no price, so nothing was done.'
	},
	QUOTE_EXPIRED: {
		status: 410,
		message: 'That quote has expired: ask for a new one.'
	},
	QUOTE_CHANGED: {
		status: 409,
		message: 'The price moved since the quote, so nothing was done.'
	},
	RATE_TOO_COARSE: {
		status: 409,
		message: 'At this price a Lightning invoice cannot name that amount.'
	},
	// The wallet's channel.
	NO_CHANNEL: { status: 409, message: 'This wallet has no asset channel.' },
	SEVERAL_CHANNELS: {
		status: 409,
		message: 'There is more than one such channel, so there is no one balance.'
	},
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
		message:
			'The channel is held: its switch is on chain and could not be taken over yet.'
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
	PAYMENT_UNSUPPORTED: {
		status: 409,
		message: 'This wallet cannot pay that invoice with an asset.'
	},
	OUTCOMES_UNDELIVERED: {
		status: 409,
		message:
			'The wallet has not taken in how earlier payments ended, so nothing was paid.'
	},
	PAYMENT_NOT_SENT: {
		status: 502,
		message: 'The payment could not be made, so nothing was paid.'
	},
	// What a primary offers.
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
	// Switching the channel between bitcoin and an asset.
	SWITCH_NOTHING: {
		status: 409,
		message: 'There is nothing in the channel to switch.'
	},
	SWITCH_BELOW_RESERVE: {
		status: 409,
		message: 'A switch would leave a side of the channel below its reserve.'
	},
	SWITCH_BUSY: {
		status: 409,
		message: 'The channel is busy with something else: try again soon.'
	},
	SWITCH_IN_PROGRESS: {
		status: 409,
		message: 'The channel is being switched, and takes no payment until it is.'
	},
	SWITCH_UNFIT: {
		status: 409,
		message: 'This channel cannot be switched.'
	},
	SWITCH_RECORDS: {
		status: 409,
		message: 'The records of the channel do not add up, so nothing was traded.'
	},
	SWITCH_PROOFS_TOO_BIG: {
		status: 409,
		message: 'The history of the units is too long to send in a switch.'
	},
	PRIMARY_SHORT: {
		status: 409,
		message: 'The primary has too little to make this switch.'
	},
	PRIMARY_DECLINED: {
		status: 409,
		message: 'The primary declined the switch, so nothing was traded.'
	},
	SWITCH_NOT_OFFERED: {
		status: 409,
		message: 'The primary does not offer this switch.'
	},
	SWITCH_FEERATE: {
		status: 409,
		message: 'There is no usable fee rate for the switch.'
	},
	SWITCH_FAILED: {
		status: 502,
		message: 'The switch did not go through, so nothing was traded.'
	},
	BACKUP_MISSING: {
		status: 409,
		message: 'The wallet has no backup, so it does not switch to an asset.'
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
	[BeignetLightningErrorCode.PeerOffline, 'PEER_UNREACHABLE'],
	[BeignetLightningErrorCode.Timeout, 'PEER_UNREACHABLE'],
	// So many asks of a peer wait only while it does not answer.
	[lightning.LightningErrorCode.TooManyRequests, 'PEER_UNREACHABLE']
]);

/** By shape: a report of the host's carries the code and text of an error without being one. */
const read = (error: unknown): { code?: unknown; message?: unknown } =>
	(error ?? {}) as { code?: unknown; message?: unknown };

/** The code for an error. One with no place in the list is WALLET_ERROR. */
export const codeFor = (error: unknown): AssetExtensionCode =>
	error instanceof AssetRefusal
		? error.extensionCode
		: (CODES.get(String(read(error).code)) ?? 'WALLET_ERROR');

const NOT_YET: unknown[] = [
	BeignetErrorCode.Timeout,
	tapgarden.TapgardenErrorCode.NotBuried
];
/** Whether an error says no more than that a confirmation is not there yet. */
export const isNotYet = (error: unknown): boolean =>
	NOT_YET.includes(read(error).code);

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
