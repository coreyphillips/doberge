import { proof, type tapgarden } from 'doberge';
import {
	refuseFor,
	type AssetConversionReason
} from './lightning-conversion-reasons';
import { BeignetLightningErrorCode } from './lightning-errors';

/**
 * Which conversions to an asset a host takes part in, on either side of one.
 * Whatever a channel holds goes back to bitcoin, however much it is and of
 * whichever asset.
 */
export interface AssetConversionLimits {
	/**
	 * The least that a wallet gives for units at once, the fee included, in
	 * sats. With 0 it is what the channel itself needs for a trade.
	 */
	leastSats: number;
	/** The most. With 0 no conversion to an asset is made any more. */
	mostSats: number;
	/**
	 * The first block in which an asset may have been issued: its height, and
	 * the time in its header, in seconds. A block counts only where it is past
	 * both. An asset with a group is not taken at all.
	 */
	issuedFrom: { height: number; time: number };
}

/** What the limits refuse with. */
export const CONVERSION_LIMIT_TEXTS = {
	below:
		'Asset conversion to an asset gives less than the least that this host takes part in',
	above:
		'Asset conversion to an asset gives more than the most that this host takes part in',
	asset:
		'Asset conversion is to an asset that this host does not take: one with a group, or one that was issued before those it takes'
} as const;

const isCount = (value: unknown): value is number =>
	Number.isSafeInteger(value) && (value as number) >= 0;
/** Whether `value` is limits as an application may give them. */
export const areLimits = (value: unknown): value is AssetConversionLimits => {
	if (typeof value !== 'object' || value === null) return false;
	const { leastSats, mostSats, issuedFrom } =
		value as Partial<AssetConversionLimits>;
	return (
		isCount(leastSats) &&
		isCount(mostSats) &&
		leastSats <= mostSats &&
		isCount(issuedFrom?.height) &&
		isCount(issuedFrom.time)
	);
};

/** The word for what the taker of a conversion to an asset gives, in sats, where a limit refuses it. */
export const amountRefused = (
	{ leastSats, mostSats }: AssetConversionLimits,
	gives: bigint
): Extract<AssetConversionReason, 'below-limit' | 'above-limit'> | undefined =>
	gives < BigInt(leastSats)
		? 'below-limit'
		: gives > BigInt(mostSats)
			? 'above-limit'
			: undefined;
export const amountText = (
	word: NonNullable<ReturnType<typeof amountRefused>>
): string =>
	word === 'below-limit'
		? CONVERSION_LIMIT_TEXTS.below
		: CONVERSION_LIMIT_TEXTS.above;
/** Refuses it. */
export const requireAmount = (
	limits: AssetConversionLimits | undefined,
	gives: bigint
): void => {
	const word = limits && amountRefused(limits, gives);
	if (word)
		refuseFor(
			word,
			BeignetLightningErrorCode.ConversionRefused,
			amountText(word)
		);
};

/** Whether the asset of a history is one that the limits take. Its first proof is the one of its issuance. */
const takesHistory = (
	{ issuedFrom }: AssetConversionLimits,
	history: proof.File
): boolean => {
	const { asset, blockHeight, blockHeader } = proof.fileProofAt(history, 0);
	return (
		!asset.groupKey &&
		blockHeight >= issuedFrom.height &&
		blockHeader.timestamp >= issuedFrom.time
	);
};
/** Refuses units by their histories, whose blocks were checked before this. */
export const requireIssuance = (
	limits: AssetConversionLimits | undefined,
	histories: readonly proof.File[]
): void => {
	if (limits && !histories.every((history) => takesHistory(limits, history)))
		refuseFor(
			'asset-not-taken',
			BeignetLightningErrorCode.ConversionRefused,
			CONVERSION_LIMIT_TEXTS.asset
		);
};

/** By a wallet's proofs, the assets that were found to be taken, each with the block it is taken from. */
const taken = new WeakMap<object, Map<string, string>>();
/**
 * The same by the units that this wallet holds, or held: an asset's ID names
 * its one issuance. True for an asset it never had any of, since it can sell
 * none either.
 */
export const takesAsset = async (
	limits: AssetConversionLimits | undefined,
	proofs: Pick<tapgarden.ProofStore, 'getProofFile'>,
	records: readonly tapgarden.OwnedAssetRecord[],
	assetId: string
): Promise<boolean> => {
	if (!limits) return true;
	const known = taken.get(proofs) ?? new Map<string, string>();
	taken.set(proofs, known);
	const from = JSON.stringify(limits.issuedFrom);
	if (known.get(assetId) === from) return true;
	for (const record of records) {
		if (record.assetId !== assetId) continue;
		const file = await proofs.getProofFile(
			assetId,
			record.scriptKey,
			record.anchorOutPoint
		);
		if (!file) continue;
		if (!takesHistory(limits, proof.decodeFile(file))) return false;
		known.set(assetId, from);
		return true;
	}
	return true;
};
