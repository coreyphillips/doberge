import { TapError } from '../errors';
import { BranchVersion } from '../mssmt/node';
import { LightningErrorCode as E } from './errors';

export const AUXILIARY_FEATURES_RECORD = 65545n;
/**
 * Require negotiated initial channel parameters; offer STXO and spender
 * proofs, and split trees with V1 branches (bit 11) where `splitTree` says
 * this side makes them.
 */
export const nativeAssetFeatures = (
	splitTree: BranchVersion
): Map<bigint, Buffer> =>
	new Map([
		[
			AUXILIARY_FEATURES_RECORD,
			Buffer.from(
				splitTree === BranchVersion.V1 ? [0, 2, 0x08, 0x68] : [0, 1, 0x68]
			)
		]
	]);
export interface AssetChannelFeatures {
	stxo: boolean;
	spender: boolean;
	/** The split trees the peer makes: V1 where it signals bit 10 or 11. */
	splitTree: BranchVersion;
	/**
	 * Whether the peer requires STXO or spender proofs (bits 2 and 4), as
	 * tapd does from 0.8.9 on, and does not only offer them.
	 */
	requiresProofs: boolean;
	negotiatedChannelConfig: true;
}
export interface AssetFeatureNegotiationOptions {
	/**
	 * Takes a peer that signals neither bit 6 nor bit 7 as one that derives
	 * the first commitment from the negotiated channel configs, as this
	 * side does. Lightning Terminal v0.17.11 (taproot-assets v0.8.8 on lnd
	 * v0.21.8) derives it so and signals neither bit. A tapd on lnd
	 * v0.21.3 or older signals neither too and derives it from zeroed
	 * configs, and nothing on the wire tells the two apart: only the one
	 * who knows the peer's build can say. Every other check stands.
	 */
	assumeNegotiatedChannelConfig?: boolean;
}
/** The bits a peer's record of its asset channel features sets, in order. */
const featureBits = (records: ReadonlyMap<bigint, Buffer>): Set<number> => {
	const bytes = records.get(AUXILIARY_FEATURES_RECORD);
	if (
		!bytes ||
		bytes.length < 2 ||
		bytes.length > 258 ||
		bytes.readUInt16BE(0) !== bytes.length - 2
	)
		throw new TapError(
			E.InvalidRecord,
			'missing or invalid asset channel features'
		);
	const bits = new Set<number>();
	for (let bit = 0; bit < (bytes.length - 2) * 8; bit++)
		if (bytes[bytes.length - 1 - (bit >> 3)] & (1 << (bit & 7))) bits.add(bit);
	return bits;
};
const splitTreeOf = (bits: ReadonlySet<number>): BranchVersion =>
	bits.has(10) || bits.has(11) ? BranchVersion.V1 : BranchVersion.V0;
/**
 * The split trees a peer says it makes, whatever else its features ask:
 * V0 for one whose record is missing or cannot be read.
 */
export const peerSplitTree = (
	records: ReadonlyMap<bigint, Buffer>
): BranchVersion => {
	try {
		return splitTreeOf(featureBits(records));
	} catch {
		return BranchVersion.V0;
	}
};
export const negotiateAssetFeatures = (
	records: ReadonlyMap<bigint, Buffer>,
	options: AssetFeatureNegotiationOptions = {}
): AssetChannelFeatures => {
	const bits = featureBits(records);
	const has = (bit: number): boolean => bits.has(bit);
	for (const bit of bits)
		if (bit % 2 === 0 && ![2, 4, 6, 10].includes(bit))
			throw new TapError(
				E.UnsupportedHost,
				`unsupported required asset feature ${bit}`
			);
	if (!has(6) && !has(7) && options.assumeNegotiatedChannelConfig !== true)
		throw new TapError(
			E.UnsupportedHost,
			'peer requires legacy initial asset commitment parameters'
		);
	const stxo = has(2) || has(3);
	const spender = has(4) || has(5);
	if (spender && !stxo)
		throw new TapError(E.InvalidRecord, 'spender feature requires STXO');
	return {
		stxo,
		spender,
		splitTree: splitTreeOf(bits),
		requiresProofs: has(2) || has(4),
		negotiatedChannelConfig: true
	};
};
