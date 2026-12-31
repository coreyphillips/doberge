import { isTapError, TapError } from '../errors';
import type { ChainLookup } from '../asset/chain';
import { hasSplitCommitmentWitness, isGenesisAsset } from '../asset/predicates';
import { BranchVersion } from '../mssmt/node';
import { VmErrorCode } from '../vm/errors';
import { splitTreeVersions } from '../vm/vm';
import { ProofErrorCode } from './errors';
import { TransitionVersion, type Proof } from './proof';
import type { TaprootProof } from './taproot';
import type { VerifierContext } from './verifier';

/**
 * Block heights from which the activation rules apply to transition proofs.
 * Regtest has none.
 */
export const ACTIVATION_HEIGHTS = {
	mainnet: 971_750,
	signet: 326_200,
	testnet3: 5_183_000,
	testnet4: 157_000
} as const;

/**
 * Block heights from which the split tree of a transfer must have V1
 * branches. Regtest has none.
 */
export const SPLIT_TREE_ACTIVATION_HEIGHTS = {
	mainnet: 978_493,
	signet: 331_000,
	testnet3: 5_360_000,
	testnet4: 164_500
} as const;

/**
 * The time in the header of the first block at each of mainnet's heights.
 * Every block after it has a later time and every one before it an earlier
 * one, so a header tells which rules its proof is under, as its height does.
 */
const ACTIVATION_TIMES: ReadonlyMap<number, number> = new Map([
	[ACTIVATION_HEIGHTS.mainnet, 1_792_174_529],
	[SPLIT_TREE_ACTIVATION_HEIGHTS.mainnet, 1_796_229_686]
]);

export type ActivationNetwork = keyof typeof ACTIVATION_HEIGHTS;

const heightOf = (
	heights: Readonly<Record<ActivationNetwork, number>>,
	network: string
): number | undefined =>
	Object.prototype.hasOwnProperty.call(heights, network)
		? heights[network as ActivationNetwork]
		: undefined;

/** The activation height of a network, or undefined if it has none. */
export const networkActivationHeight = (network: string): number | undefined =>
	heightOf(ACTIVATION_HEIGHTS, network);

/** The split tree activation height of a network, or undefined if it has none. */
export const networkSplitTreeActivationHeight = (
	network: string
): number | undefined => heightOf(SPLIT_TREE_ACTIVATION_HEIGHTS, network);

/**
 * The time in the header of the first block at a network's split tree
 * activation height, in seconds, or undefined for a network without one here.
 */
export const networkSplitTreeActivationTime = (
	network: string
): number | undefined => {
	const height = networkSplitTreeActivationHeight(network);
	return height === undefined ? undefined : ACTIVATION_TIMES.get(height);
};

/** The heights from which a chain's proof rules apply. */
export interface ActivationHeights {
	/**
	 * Height from which the activation rules apply. Unset turns them off; see
	 * {@link ACTIVATION_HEIGHTS} for the network values.
	 */
	activationHeight?: number;
	/**
	 * Height from which a transfer's split tree must have V1 branches, on the
	 * same terms. Unset takes V0 and V1 at every height; see
	 * {@link SPLIT_TREE_ACTIVATION_HEIGHTS} for the network values.
	 */
	splitTreeActivationHeight?: number;
}

/** The heights of `network`, each replaced by the one `own` names, if any. */
export const networkActivationHeights = (
	network: string,
	own: ActivationHeights = {}
): ActivationHeights => ({
	activationHeight: own.activationHeight ?? networkActivationHeight(network),
	splitTreeActivationHeight:
		own.splitTreeActivationHeight ?? networkSplitTreeActivationHeight(network)
});

/** Every height a verification depends on, for the key of a verified file. */
export const activationKey = (heights: ActivationHeights): string =>
	`${heights.activationHeight ?? '-'}:${heights.splitTreeActivationHeight ?? '-'}`;

/**
 * The version of the split trees a wallet makes. Where there is a split tree
 * activation height that is V1 at every height, as in tapd 0.8.9: below it
 * both versions verify, and a transfer may confirm later than it was made.
 * Elsewhere it is V0, which every wallet takes.
 */
export const splitTreeToMake = (
	splitTreeActivationHeight: number | undefined
): BranchVersion =>
	splitTreeActivationHeight === undefined ? BranchVersion.V0 : BranchVersion.V1;

export type { ChainLookup };

const hasCommitmentProofs = (
	p: TaprootProof | undefined,
	field: 'stxoProofs' | 'spenderProofs'
): boolean => (p?.commitmentProof?.[field].size ?? 0) > 0;

/** Whether the split root proof carries the STXO proofs of the root's inputs. */
export const hasSplitRootStxoProofs = (p: Proof): boolean =>
	hasCommitmentProofs(p.splitRootProof, 'stxoProofs');

/**
 * Whether the proof carries the spender proofs of its transfer root: on the
 * inclusion proof for a root asset, or on the split root proof for a split.
 */
export const hasSpenderProofs = (p: Proof): boolean =>
	hasCommitmentProofs(
		hasSplitCommitmentWitness(p.asset) ? p.splitRootProof : p.inclusionProof,
		'spenderProofs'
	);

/**
 * Returns the code of the first activation rule the proof does not satisfy,
 * or undefined if it satisfies them all. This checks presence only; the
 * integrity checks verify what is present. An issuance spends no inputs, so
 * no rule applies to it.
 */
export const checkActivationEvidence = (
	p: Proof
): ProofErrorCode | undefined => {
	if (isGenesisAsset(p.asset)) return undefined;
	const isSplitWitness = hasSplitCommitmentWitness(p.asset);
	const isSplit = p.asset.splitCommitmentRoot !== undefined || isSplitWitness;
	if (p.version === TransitionVersion.V0) {
		return ProofErrorCode.TransitionV1Required;
	}
	if (isSplit && !p.rootLocatorProof) {
		return ProofErrorCode.MissingRootLocatorProof;
	}
	if (isSplitWitness && !hasSplitRootStxoProofs(p)) {
		return ProofErrorCode.MissingSplitStxoProofs;
	}
	if (!hasSpenderProofs(p)) return ProofErrorCode.MissingSpenderProofs;
	return undefined;
};

/**
 * Whether the block after the chain tip is at or past `height`, if it is set.
 * Mainnet is past both of its heights, so the tip is not asked for there.
 */
export const appliesToNextBlock = async (
	height: number | undefined,
	chain: Pick<ChainLookup, 'currentHeight'>
): Promise<boolean> =>
	height !== undefined &&
	(ACTIVATION_TIMES.has(height) || (await chain.currentHeight()) + 1 >= height);

/**
 * Whether the rules of `height` apply to a confirmed proof: by the height it
 * gives, or, for one of mainnet's, by the time in its header. A zero height is
 * never exempt because the header verifier does not bind it to the anchor
 * block.
 */
const appliesToBlock = (
	p: Pick<Proof, 'blockHeight'> & Partial<Pick<Proof, 'blockHeader'>>,
	height: number
): boolean =>
	p.blockHeight === 0 ||
	p.blockHeight >= height ||
	(p.blockHeader?.timestamp ?? 0) >= (ACTIVATION_TIMES.get(height) ?? Infinity);

/**
 * Whether the proof must satisfy the activation rules. A confirmed proof is
 * exempt only in a block before the activation height. An unconfirmed one
 * cannot confirm before the block after the chain tip, so that block's height
 * stands in for its own.
 */
export const activationRequired = async (
	p: Proof,
	activationHeight: number | undefined,
	chainLookup: ChainLookup | undefined,
	skipChainVerification: boolean
): Promise<boolean> => {
	if (activationHeight === undefined) return false;
	if (!skipChainVerification) return appliesToBlock(p, activationHeight);
	if (!chainLookup) {
		throw new TapError(
			ProofErrorCode.NoChainLookup,
			'no chain lookup to resolve the activation height of an unconfirmed proof'
		);
	}
	return appliesToNextBlock(activationHeight, chainLookup);
};

/**
 * The versions the split tree of a proof's transfer may have: V1 alone if the
 * split tree activation height applies to it, on the terms of
 * {@link activationRequired}. The chain tip is only consulted for a split.
 */
export const proofSplitTreeVersions = async (
	p: Proof,
	splitTreeActivationHeight: number | undefined,
	chainLookup: ChainLookup | undefined,
	skipChainVerification: boolean
): Promise<readonly BranchVersion[]> => {
	const isSplit =
		p.asset.splitCommitmentRoot !== undefined ||
		hasSplitCommitmentWitness(p.asset);
	return splitTreeVersions(
		isSplit &&
			(await activationRequired(
				p,
				splitTreeActivationHeight,
				chainLookup,
				skipChainVerification
			))
	);
};

/** Whether one of the heights applies to the block of a confirmed proof. */
export const activationApplies = (
	p: Parameters<typeof appliesToBlock>[0],
	heights: ActivationHeights
): boolean =>
	[heights.activationHeight, heights.splitTreeActivationHeight].some(
		(height) => height !== undefined && appliesToBlock(p, height)
	);

/**
 * Why a wallet that follows the rules of the network refuses a proof that is
 * otherwise in order. `old-format`: a transfer in it has a transition proof
 * of the format from before an activation height that applies to its block.
 */
export type ProofRefusal = 'old-format';

const OLD_FORMAT_CODES: readonly string[] = [
	ProofErrorCode.TransitionV1Required,
	ProofErrorCode.MissingRootLocatorProof,
	ProofErrorCode.MissingSplitStxoProofs,
	ProofErrorCode.MissingSpenderProofs,
	VmErrorCode.SplitTreeV1Required
];

/** The refusal behind a failed verification, or undefined for any other failure. */
export const proofRefusal = (error: unknown): ProofRefusal | undefined =>
	isTapError(error) && OLD_FORMAT_CODES.includes(error.code)
		? 'old-format'
		: undefined;

/** `ctx` without its activation heights, for its input files too. */
export const withoutActivation = (ctx: VerifierContext): VerifierContext => ({
	...ctx,
	activationHeight: undefined,
	splitTreeActivationHeight: undefined,
	// One that vouches for files does so under the heights.
	fileVerifier: undefined
});

/**
 * Runs `verify` under `ctx`, and once more without its activation heights
 * when they are why it failed. For what is on the chain already and cannot be
 * made again: a caller keeps it, with the refusal beside it, and counts it
 * nowhere.
 */
export const verifyKept = async <T>(
	ctx: VerifierContext,
	verify: (ctx: VerifierContext) => Promise<T>
): Promise<{ result: T; refused?: ProofRefusal }> => {
	try {
		return { result: await verify(ctx) };
	} catch (error) {
		const refused = proofRefusal(error);
		if (!refused) throw error;
		return { result: await verify(withoutActivation(ctx)), refused };
	}
};

/**
 * Enforces the activation rules. The chain tip is only consulted for a proof
 * that would fail one of them.
 */
export const verifyActivation = async (
	p: Proof,
	activationHeight: number | undefined,
	chainLookup: ChainLookup | undefined,
	skipChainVerification: boolean
): Promise<void> => {
	const missing = checkActivationEvidence(p);
	if (missing === undefined) return;
	const required = await activationRequired(
		p,
		activationHeight,
		chainLookup,
		skipChainVerification
	);
	if (required) {
		throw new TapError(missing, `proof at height ${p.blockHeight}`);
	}
};
