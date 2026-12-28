import { nativeAssetFeatures } from '../../src/lightning/features';
import { BranchVersion } from '../../src/mssmt';
import type * as proof from '../../src/proof';

/*
 * The transition proof format in which the tests of jointly funded channels
 * run. A wallet that knows an activation height makes the newer split trees
 * in all that it makes, and takes older ones only from blocks below it. The
 * tests run in one of three formats, by JOINT_FORMAT in the environment:
 *
 * - `older`, without it: no wallet knows of a height.
 * - `newer`: every block is past the height, so that nothing older is taken.
 * - `updated`: what a test begins with, its coins and its channel's funding,
 *   is of the older format, and its wallets make the newer.
 */
const { V0, V1 } = BranchVersion;
interface Format {
	/** The version of the split trees of what a test begins with. */
	from: BranchVersion;
	/** The height that its wallets know. */
	height?: number;
}
const FORMATS = {
	older: { from: V0 },
	newer: { from: V1, height: 1 },
	updated: { from: V0, height: 1_000_000 }
} satisfies Record<string, Format>;
export type JointFormat = keyof typeof FORMATS;

const named = process.env.JOINT_FORMAT || 'older';
if (!(named in FORMATS)) throw Error(`JOINT_FORMAT ${named} is not known`);
let current = named as JointFormat;
export const jointFormat = (): JointFormat => current;
/** What `run` makes, made in another format than the rest. */
export const inFormat = async <T>(
	format: JointFormat,
	run: () => Promise<T>
): Promise<T> => {
	const before = current;
	current = format;
	try {
		return await run();
	} finally {
		current = before;
	}
};

const height = (): number | undefined => {
	const format: Format = FORMATS[current];
	return format.height;
};
/** The version of the split trees of what a test begins with. */
export const fromTree = (): BranchVersion => FORMATS[current].from;
/** The version that the wallets of a test make. */
export const madeTree = (): BranchVersion => (height() === undefined ? V0 : V1);
/** The one that they do not make. */
export const otherTree = (): BranchVersion => (madeTree() === V1 ? V0 : V1);
/** The version of the proof bundle that a splice by those wallets ends with. */
export const spliceBundle = (): 2 | 3 => (madeTree() === V1 ? 3 : 2);
/** What a wallet of the tests knows of its network. */
export const formatHeight = (): Pick<
	proof.VerifierContext,
	'splitTreeActivationHeight'
> => {
	const splitTreeActivationHeight = height();
	return splitTreeActivationHeight === undefined
		? {}
		: { splitTreeActivationHeight };
};
/**
 * `wallet` once it makes the other format, as after an update, or without
 * it: what it knows of its network is all that differs.
 */
export const remade = <
	W extends {
		freighter: { verifierContext(): { splitTreeActivationHeight?: number } };
	}
>(
	wallet: W
): W => {
	const { freighter } = wallet;
	const splitTreeActivationHeight = madeTree() === V1 ? undefined : 1_000_000;
	return Object.assign(Object.create(wallet) as W, {
		freighter: Object.assign(Object.create(freighter), {
			splitTree: otherTree(),
			verifierContext: () => ({
				...freighter.verifierContext(),
				splitTreeActivationHeight
			})
		})
	});
};
/** What a peer of the tests says of itself in its `init`. */
export const peerFormat = (): Map<bigint, Buffer> =>
	height() === undefined ? new Map() : nativeAssetFeatures(madeTree());
/** A case that pins what was recorded in the older format. */
export const itOlder = current === 'older' ? it : it.skip;
