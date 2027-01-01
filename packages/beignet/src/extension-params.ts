import { AssetRefusal } from './extension-codes';

/*
 * What a route's caller sent. A mistake is refused with the name of the
 * field, before anybody is asked anything.
 */

const wrong = (name: string, must: string): never => {
	throw new AssetRefusal('INVALID_PARAMS', `${name} must be ${must}`);
};

const ID = /^[0-9a-f]{64}$/i;
/** An asset ID, a quote ID or a payment hash. */
export const idOf = (name: string, value: unknown): string =>
	typeof value === 'string' && ID.test(value)
		? value.toLowerCase()
		: wrong(name, '64 hex characters');

/** The asset that an act is about. What is missing or no ID is refused as an asset that nobody knows is. */
export const assetIdOf = (value: unknown): string => {
	if (typeof value !== 'string' || !ID.test(value))
		throw new AssetRefusal('ASSET_UNKNOWN');
	return value.toLowerCase();
};

/** What the wallet can hold: an asset, or bitcoin. */
export const unitOf = (value: unknown): string =>
	value === 'bitcoin' ? value : assetIdOf(value);
/** What is turned into what: bitcoin on one side, and an asset on the other. */
export interface Way {
	from: string;
	to: string;
	assetId: string;
}
export const wayOf = (left: unknown, right: unknown): Way => {
	const from = unitOf(left);
	const to = unitOf(right);
	if ((from === 'bitcoin') === (to === 'bitcoin'))
		throw new AssetRefusal(
			'INVALID_PARAMS',
			"one of from and to must be 'bitcoin', and the other an asset ID"
		);
	return { from, to, assetId: from === 'bitcoin' ? to : from };
};

/** A feerate in sat/vB. Undefined when none is named. */
export const feeRateOf = (
	name: string,
	value: unknown,
	most: number,
	least = 0
): number | undefined =>
	value === undefined
		? undefined
		: typeof value === 'number' && value > 0 && value >= least && value <= most
			? value
			: wrong(
					name,
					least
						? `a number from ${least} to ${most}`
						: `a number above 0, and ${most} at most`
				);

/** A whole number of sats above 0. */
export const satsOf = (name: string, value: unknown): number =>
	Number.isSafeInteger(value) && (value as number) > 0
		? (value as number)
		: wrong(name, 'a whole number of sats above 0');

const UNITS = /^[1-9][0-9]{0,19}$/;
const MOST_UNITS = 2n ** 64n - 1n;
/** A number of whole base units above 0. */
export const unitsOf = (name: string, value: unknown): bigint =>
	typeof value === 'string' && UNITS.test(value) && BigInt(value) <= MOST_UNITS
		? BigInt(value)
		: wrong(name, 'a whole number of units above 0, as text');

/** A whole number above 0 in a query. Undefined when it is not there. */
export const numberOf = (
	query: URLSearchParams,
	name: string,
	most: number
): number | undefined => {
	const value = query.get(name);
	if (value === null) return undefined;
	return /^[1-9][0-9]*$/.test(value) && Number(value) <= most
		? Number(value)
		: wrong(name, `a whole number from 1 to ${most}`);
};

/** A text with something in it. */
export const textOf = (name: string, value: unknown): string =>
	(typeof value === 'string' && value.trim()) || wrong(name, 'a text');

/** What BOLT 11 has room for, and BOLT 1 allows in a text. */
const DESCRIPTION_BYTES = 639;
const UNSHOWN = /[\p{C}\u{2028}\u{2029}]/u;
/** The words an invoice of the wallet's carries. None is an empty text. */
export const descriptionOf = (value: unknown): string =>
	value === undefined
		? ''
		: typeof value === 'string' &&
			  Buffer.byteLength(value) <= DESCRIPTION_BYTES &&
			  !UNSHOWN.test(value)
			? value
			: wrong(
					'description',
					`a text of at most ${DESCRIPTION_BYTES} bytes without control characters`
				);
