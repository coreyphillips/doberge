import { lightning, rfq, TapError } from 'doberge';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';

/*
 * The conversion quote kind (beignet#2151): an RFQ quote whose request
 * carries one odd TLV the core keeps end to end, so both books hold the
 * same request and accept bytes and the quote's ID is the conversion's
 * agreement reference. A buy quote (`ReceivePayment`) converts to an
 * asset, a sell quote (`PayInvoice`) to bitcoin. No payment may use one.
 */

/** The TLV a conversion request carries: odd, so a peer that knows none keeps it. */
export const CONVERSION_QUOTE_TLV = 65_537n;
/** u8 version, the channel id (32) and the funding feerate in sat/kw (u32). */
const MARKER_BYTES = 37;
const MARKER_VERSION = 1;
/** The least feerate a conversion's funding may name, in sat/kw: the engine's floor. */
export const CONVERSION_FEERATE_MIN_PER_KW = 253;
/** The most feerate a conversion's funding may name, in sat/kw: the engine's ceiling. */
export const CONVERSION_FEERATE_MAX_PER_KW = 100_000;
/** How many conversion quotes a giver gives for one channel in one UTC day. */
export const CONVERSION_QUOTES_PER_DAY = 24;

/** What a conversion request names beside the asset and the direction. */
export interface ConversionMarker {
	/** The channel to convert, 64 lowercase hex. */
	channelId: string;
	/** The funding's feerate in sat/kw, which prices the conversion's fee. */
	feeratePerKw: number;
}

const invalid = (message: string): never => {
	throw new TapError(BeignetLightningErrorCode.Invalid, message);
};

/** The TLV record a conversion request carries for `marker`. */
export const conversionMarkerRecord = (
	marker: ConversionMarker
): { type: bigint; value: Buffer } => {
	if (!/^[0-9a-f]{64}$/.test(marker.channelId))
		invalid('a conversion quote names a channel by its 32-byte id');
	const value = Buffer.alloc(MARKER_BYTES);
	value[0] = MARKER_VERSION;
	Buffer.from(marker.channelId, 'hex').copy(value, 1);
	if (
		!Number.isSafeInteger(marker.feeratePerKw) ||
		marker.feeratePerKw < CONVERSION_FEERATE_MIN_PER_KW ||
		marker.feeratePerKw > CONVERSION_FEERATE_MAX_PER_KW
	)
		invalid('the conversion quote feerate is not from 253 to 100000 sat/kw');
	value.writeUInt32BE(marker.feeratePerKw, 33);
	return { type: CONVERSION_QUOTE_TLV, value };
};

/**
 * Whether `request` is of the conversion kind: it carries the TLV,
 * whatever its value. The value is read apart (`conversionMarkerOf`), so
 * a malformed one is refused as a conversion request and never priced as
 * a payment.
 */
export const isConversionRequest = (request: rfq.QuoteRequest): boolean =>
	request.unknownOddTypes?.some(
		(record) => record.type === CONVERSION_QUOTE_TLV
	) === true;

/** Whether a stored quote is of the conversion kind. */
export const isConversionQuote = (stored: lightning.StoredQuote): boolean =>
	isConversionRequest(rfq.decodeRequest(Buffer.from(stored.request, 'hex')));

/** The channel and feerate a conversion request names, or a throw. */
export const conversionMarkerOf = (
	request: rfq.QuoteRequest
): ConversionMarker => {
	const value = request.unknownOddTypes?.find(
		(record) => record.type === CONVERSION_QUOTE_TLV
	)?.value;
	if (!value) return invalid('the request is no conversion quote');
	if (value.length !== MARKER_BYTES)
		invalid('the conversion quote marker is not 37 bytes');
	if (value[0] !== MARKER_VERSION)
		invalid('the conversion quote marker has an unknown version');
	const marker = {
		channelId: value.subarray(1, 33).toString('hex'),
		feeratePerKw: value.readUInt32BE(33)
	};
	// Refused here as when it is made, so a request no taker of this
	// version sends is never priced.
	conversionMarkerRecord(marker);
	return marker;
};

/**
 * The TLV for the units a giver brings beside those it sells, so that the
 * taker can be paid as soon as it converted: in a request to an asset the
 * most the taker wants, in the accept what the giver brings. Odd, and never
 * sent unasked, so a peer that knows none of it converts as before.
 */
export const CONVERSION_ROOM_TLV = 65_539n;
/** u8 version and the units (u64). */
const ROOM_BYTES = 9;
const ROOM_VERSION = 1;
/** The longest a conversion quote lives, in seconds: it keeps coins of the giver from other wallets. */
export const CONVERSION_QUOTE_MAX_LIFETIME_SECONDS = 600;
/** An ask for as many units as the giver offers. */
export const CONVERSION_ROOM_MOST = 0xffff_ffff_ffff_ffffn;

/** What the room records of a conversion quote are refused with. */
export const CONVERSION_ROOM_TEXTS = {
	malformed:
		'the room to be paid in the conversion quote is no version 1 record of 9 bytes',
	toBitcoin: 'a conversion quote to bitcoin has no room to be paid',
	unasked: 'the conversion quote gives room to be paid that was not asked for',
	above: 'the conversion quote gives more room to be paid than was asked for'
} as const;

/** The room record for `units`: the highest u64 in a request asks for as many as are offered. */
export const conversionRoomRecord = (
	units: bigint
): { type: bigint; value: Buffer } => {
	const value = Buffer.alloc(ROOM_BYTES);
	value[0] = ROOM_VERSION;
	value.writeBigUInt64BE(units, 1);
	return { type: CONVERSION_ROOM_TLV, value };
};

/** The units the room record of `message`, the request itself or its accept, names; undefined without one. */
const roomIn = (
	request: rfq.QuoteRequest,
	message: Pick<rfq.QuoteAccept, 'unknownOddTypes'>
): bigint | undefined => {
	const value = message.unknownOddTypes?.find(
		(record) => record.type === CONVERSION_ROOM_TLV
	)?.value;
	if (!value) return undefined;
	if (request.transferType !== rfq.TransferType.ReceivePayment)
		refuse(
			BeignetLightningErrorCode.ConversionRefused,
			CONVERSION_ROOM_TEXTS.toBitcoin
		);
	if (value.length !== ROOM_BYTES || value[0] !== ROOM_VERSION)
		refuse(
			BeignetLightningErrorCode.ConversionRefused,
			CONVERSION_ROOM_TEXTS.malformed
		);
	return value.readBigUInt64BE(1);
};

/** The most units a conversion request asks the giver to bring, undefined when it asks for none. */
export const conversionRoomAsked = (
	request: rfq.QuoteRequest
): bigint | undefined => roomIn(request, request);

/**
 * The units of its own the giver brings under a conversion quote: what the
 * accept names, never more than the request asked for, and 0 where it names
 * none. The one reader of it for the terms at both sides.
 */
export const conversionRoomOf = (
	request: rfq.QuoteRequest,
	accept: rfq.QuoteAccept
): bigint => {
	const code = BeignetLightningErrorCode.ConversionRefused;
	const given = roomIn(request, accept);
	if (given === undefined) return 0n;
	const asked = conversionRoomAsked(request);
	if (asked === undefined) return refuse(code, CONVERSION_ROOM_TEXTS.unasked);
	if (given > asked) refuse(code, CONVERSION_ROOM_TEXTS.above);
	return given;
};

/** The refusal of a conversion request by a node that gives none. */
export const NO_CONVERSION_QUOTE = 'this node gives no conversion quote';
/** The refusal of a payment named under a conversion quote. */
export const CONVERSION_PRICES_NO_PAYMENT =
	'a conversion quote prices no payment';
