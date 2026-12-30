import { sha256 } from '../encoding';
import type { TxMerkleProof } from './merkle';

/** The hash of two nodes of a block's transaction tree. */
export const hashMerkleBranches = (left: Buffer, right: Buffer): Buffer =>
	sha256(sha256(left, right));

/**
 * Whether two hashes read as a transaction of 64 bytes: one input, one output,
 * and 4 bytes of script between the two. Two hashes do by chance in about one
 * of 10^12 proofs.
 */
const readsAsTransaction = (left: Buffer, right: Buffer): boolean => {
	const pair = Buffer.concat([left, right]);
	const script = pair[41];
	return (
		pair.length === 64 &&
		pair[4] === 1 &&
		script <= 4 &&
		pair[46 + script] === 1 &&
		pair.readBigUInt64LE(47 + script) <= 2_100_000_000_000_000n &&
		pair[55 + script] === 4 - script
	);
};

/**
 * The root that the branch `p` leads to from the hash of a transaction, or
 * undefined where the hash is the second of a pair that reads as a
 * transaction: such a pair is no two hashes.
 */
export const merkleBranchRoot = (
	hash: Buffer,
	p: TxMerkleProof
): Buffer | undefined => {
	let current = hash;
	for (const [i, node] of p.nodes.entries()) {
		if (!p.bits[i] && readsAsTransaction(node, current)) return undefined;
		current = p.bits[i]
			? hashMerkleBranches(current, node)
			: hashMerkleBranches(node, current);
	}
	return current;
};
