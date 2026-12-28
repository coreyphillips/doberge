import { nativeAssetFeatures } from '../../src/lightning/features';
import { BranchVersion } from '../../src/mssmt';
import type * as proof from '../../src/proof';

/*
 * The transition proof format in which the tests of jointly funded channels
 * run: the older one, or the newer one with JOINT_NEWER_FORMAT=1 in the
 * environment, as on a network where every block is past its activation
 * height. What the tests pin of the older format's bytes is left out then.
 */
export const NEWER_FORMAT = process.env.JOINT_NEWER_FORMAT === '1';
/** The version of the split trees that the tests' transfers have. */
export const SPLIT_TREE = NEWER_FORMAT ? BranchVersion.V1 : BranchVersion.V0;
/** What a wallet of the tests knows of its network. */
export const FORMAT_HEIGHT: Pick<
	proof.VerifierContext,
	'splitTreeActivationHeight'
> = NEWER_FORMAT ? { splitTreeActivationHeight: 1 } : {};
/** What a peer of the tests says of itself in its `init`. */
export const peerFormat = (): Map<bigint, Buffer> =>
	NEWER_FORMAT ? nativeAssetFeatures(SPLIT_TREE) : new Map();
