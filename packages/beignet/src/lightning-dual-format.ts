import { mssmt, proof, TapError, type tapchannelmsg } from 'doberge';
import { BeignetLightningErrorCode } from './lightning-errors';
import type { AssetLightningWallet } from './lightning-service';

const { V0, V1 } = mssmt.BranchVersion;

/*
 * The transition proof format of a jointly funded channel. A division of
 * units has a split tree, whose branches are of one of two versions, and
 * both sides build and sign the same one. So the two agree on it before
 * anything is chosen, reserved or signed: by what each says in its `init`,
 * and by the version of the proposals.
 */

/** The version of the split trees this wallet makes in every new transfer. */
export const madeTree = (
	wallet: Pick<AssetLightningWallet, 'freighter'>
): mssmt.BranchVersion =>
	proof.splitTreeToMake(
		wallet.freighter.verifierContext().splitTreeActivationHeight
	);

/** The version of a proposal: 2 where its transfer's split trees are of the newer version. */
export type FormatVersion = 1 | 2;
export const versionOfTree = (splitTree: mssmt.BranchVersion): FormatVersion =>
	splitTree === V1 ? 2 : 1;
export const treeOfVersion = (version: FormatVersion): mssmt.BranchVersion => {
	if (version !== 1 && version !== 2)
		throw Error('Unknown version of a channel proposal');
	return version === 2 ? V1 : V0;
};

/**
 * The version of a signed commitment's split trees. What is claimed from it
 * goes by these alone, whatever its channel or this wallet makes since.
 */
export const treeOfCommitment = (
	commitment: Pick<tapchannelmsg.Commitment, 'splitTreeV1'>
): mssmt.BranchVersion => (commitment.splitTreeV1 ? V1 : V0);

/** What a connected peer says in its `init` of the split trees it makes. */
export type PeerTree = (peer: string) => mssmt.BranchVersion;

/** Which side has to be updated for the two to agree. */
export interface FormatRefusal {
	/** `outdated` is this wallet, `peer-outdated` the other side. */
	reason: 'peer-outdated' | 'outdated';
	text: string;
}
export const FORMAT_TEXTS = {
	peer: 'the peer does not make the newer transition proof format: update the other side',
	own: 'the peer makes the newer transition proof format, and this wallet was not made to (splitTreeActivationHeight)'
} as const;
export const FORMAT_CHANGED =
	'this attempt was begun in another transition proof format than this wallet makes now: start it again';

/** Why the two sides can build no transfer together, or undefined when they can. */
export const formatRefusal = (
	wallet: Pick<AssetLightningWallet, 'freighter'>,
	peers: mssmt.BranchVersion
): FormatRefusal | undefined => {
	const own = madeTree(wallet);
	if (own === peers) return undefined;
	return own === V1
		? { reason: 'peer-outdated', text: FORMAT_TEXTS.peer }
		: { reason: 'outdated', text: FORMAT_TEXTS.own };
};

/**
 * Refuses `what` with a peer that makes the other format, as a new channel
 * of the other kind is refused: a peer that has to be updated with
 * `ERR_BEIGNET_LN_PEER_UNSUPPORTED`, this wallet with
 * `ERR_BEIGNET_LN_MODE_UNAVAILABLE`.
 */
export const requirePeerFormat = (
	wallet: Pick<AssetLightningWallet, 'freighter'>,
	peers: mssmt.BranchVersion,
	what: string
): void => {
	const refusal = formatRefusal(wallet, peers);
	if (!refusal) return;
	const theirs = refusal.reason === 'peer-outdated';
	throw new TapError(
		theirs
			? BeignetLightningErrorCode.PeerUnsupported
			: BeignetLightningErrorCode.ModeUnavailable,
		`${what}: ${refusal.text}`,
		{
			details: {
				reason: refusal.text,
				...(theirs && { reasonCode: 'peer-outdated' })
			}
		}
	);
};

/**
 * An attempt that has no signature yet keeps the format it began with: where
 * this wallet makes another one now, the two sides start anew.
 */
export const requireMadeFormat = (
	wallet: Pick<AssetLightningWallet, 'freighter'>,
	version: FormatVersion
): void => {
	if (version !== versionOfTree(madeTree(wallet))) throw Error(FORMAT_CHANGED);
};
