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
	INVALID_PARAMS: {
		status: 400,
		message: 'The request is not one this route takes, so nothing was done.'
	},
	NOT_FOUND: { status: 404, message: 'There is nothing here by that name.' },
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
	PEER_GAVE_NO_PRICE: {
		status: 502,
		message: 'The primary gave no price, so nothing was done.'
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
	// Switching the channel between bitcoin and an asset.
	SWITCH_IN_PROGRESS: {
		status: 409,
		message: 'The channel is being switched, and takes no payment until it is.'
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
			'Channels hold an asset that the primary does not buy, so their wallets cannot switch back.'
	},
	UNITS_SHORT: {
		status: 409,
		message: 'One switch can take fewer units than the largest channel buys.'
	},
	BITCOIN_SHORT: {
		status: 409,
		message:
			'The free coins do not buy back the units that the wallets hold: add bitcoin, or put small coins together, since a switch takes eight at most.'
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
