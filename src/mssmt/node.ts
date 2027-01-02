import { sha256 as nobleSha256 } from '@noble/hashes/sha256';
import { isBytes } from '@noble/hashes/utils';
import { TapError } from '../errors';
import { BoundedCache } from '../cache';
import { MssmtErrorCode } from './errors';

export const HASH_SIZE = 32;
/** One level per key bit. */
export const MAX_TREE_LEVELS = HASH_SIZE * 8;
export const LAST_BIT_INDEX = MAX_TREE_LEVELS - 1;

const U64_MAX = (1n << 64n) - 1n;

/** Adds two sums, throwing instead of wrapping past uint64. */
export const checkedAdd = (a: bigint, b: bigint): bigint => {
	const s = a + b;
	if (s > U64_MAX) {
		throw new TapError(MssmtErrorCode.SumOverflow, 'integer overflow');
	}
	return s;
};

const checkSum = (sum: bigint): bigint => {
	if (typeof sum !== 'bigint' || sum < 0n || sum > U64_MAX) {
		throw new TapError(MssmtErrorCode.SumOverflow, `${sum} is not a uint64`);
	}
	return sum;
};

const requireHashLength = (b: Uint8Array, what = 'hash'): void => {
	if (!isBytes(b) || b.length !== HASH_SIZE) {
		throw new TapError(
			MssmtErrorCode.InvalidHashLength,
			`${what}: expected ${HASH_SIZE} bytes, got ${b.length}`
		);
	}
};

export const checkHash = (b: Uint8Array, what = 'hash'): Buffer => {
	requireHashLength(b, what);
	return Buffer.from(b);
};

/**
 * How a branch hashes its children, tapd's BranchVersion: V0 by `branchHash`,
 * V1 by `branchHashV1`. Only split commitment trees have V1 branches.
 */
export const BranchVersion = {
	V0: 0,
	V1: 1
} as const;
export type BranchVersion = (typeof BranchVersion)[keyof typeof BranchVersion];

// Reused input buffers for branch hashing, which dominates tree updates.
const branchBuf = Buffer.alloc(HASH_SIZE * 2 + 8);
const branchView = new DataView(branchBuf.buffer, branchBuf.byteOffset);
const branchBufV1 = Buffer.alloc(HASH_SIZE * 2 + 16);
const branchViewV1 = new DataView(branchBufV1.buffer, branchBufV1.byteOffset);

const branches = new BoundedCache<Uint8Array>(30_000);
const compacted = new BoundedCache<Uint8Array>(8192);

// The exact bytes to be hashed identify a branch, including its version
// (72 bytes for V0, 80 for V1). Keep the digest private even on a miss.
const digest = (bytes: Buffer): Buffer => {
	const key = bytes.toString('hex');
	let hash = branches.get(key);
	if (!hash) {
		hash = nobleSha256(bytes);
		branches.set(key, hash);
	}
	return Buffer.from(hash);
};

/** The hash of a V0 branch. */
export const branchHash = (
	left: Uint8Array,
	right: Uint8Array,
	sum: bigint
): Buffer => {
	requireHashLength(left, 'left');
	requireHashLength(right, 'right');
	checkSum(sum);
	branchBuf.set(left, 0);
	branchBuf.set(right, HASH_SIZE);
	branchView.setBigUint64(HASH_SIZE * 2, sum, false);
	return digest(branchBuf);
};

/**
 * The hash of a V1 branch. Two equal empty subtrees make the empty subtree of
 * the height above, as in V0.
 */
export const branchHashV1 = (
	left: Uint8Array,
	leftSum: bigint,
	right: Uint8Array,
	rightSum: bigint
): Buffer => {
	requireHashLength(left, 'left');
	requireHashLength(right, 'right');
	checkSum(leftSum);
	checkSum(rightSum);
	if (leftSum === 0n && rightSum === 0n) {
		const above = emptyAbove(left, right);
		if (above) return Buffer.from(above);
	}
	branchBufV1.set(left, 0);
	branchViewV1.setBigUint64(HASH_SIZE, leftSum, false);
	branchBufV1.set(right, HASH_SIZE + 8);
	branchViewV1.setBigUint64(HASH_SIZE * 2 + 8, rightSum, false);
	return digest(branchBufV1);
};

/** Any node of the tree: everything a parent needs is its hash and sum. */
export interface Node {
	nodeHash(): Buffer;
	nodeSum(): bigint;
}

export const isEqualNode = (
	a: Node | undefined,
	b: Node | undefined
): boolean => {
	if (!a || !b) return a === b;
	return a.nodeSum() === b.nodeSum() && a.nodeHash().equals(b.nodeHash());
};

/** A leaf: sha256(value || sum). */
export class LeafNode implements Node {
	readonly value: Buffer;
	private readonly sum: bigint;
	private hash?: Buffer;

	constructor(value: Uint8Array, sum: bigint) {
		this.value = Buffer.from(value);
		this.sum = checkSum(sum);
	}

	nodeHash(): Buffer {
		if (!this.hash) {
			const s = Buffer.alloc(8);
			s.writeBigUInt64BE(this.sum);
			const d = nobleSha256(Buffer.concat([this.value, s]));
			this.hash = Buffer.from(d.buffer, d.byteOffset, d.byteLength);
		}
		return this.hash;
	}

	nodeSum(): bigint {
		return this.sum;
	}

	isEmpty(): boolean {
		return this.value.length === 0 && this.sum === 0n;
	}
}

/** A branch, either built from its children or known only by hash and sum. */
export class BranchNode implements Node {
	readonly left?: Node;
	readonly right?: Node;
	private readonly version: BranchVersion;
	private readonly sum: bigint;
	private hash?: Buffer;

	/** Builds a branch from its children. Throws if the sums overflow. */
	constructor(
		left: Node,
		right: Node,
		version: BranchVersion = BranchVersion.V0
	) {
		this.left = left;
		this.right = right;
		this.version = version;
		this.sum = checkedAdd(left.nodeSum(), right.nodeSum());
	}

	/** A branch whose children are not known. */
	static computed(hash: Uint8Array, sum: bigint): BranchNode {
		const b = Object.create(BranchNode.prototype) as {
			hash: Buffer;
			sum: bigint;
		};
		b.hash = checkHash(hash);
		b.sum = checkSum(sum);
		return b as unknown as BranchNode;
	}

	nodeHash(): Buffer {
		if (!this.hash) {
			const [left, right] = [this.left!, this.right!];
			this.hash =
				this.version === BranchVersion.V1
					? branchHashV1(
							left.nodeHash(),
							left.nodeSum(),
							right.nodeHash(),
							right.nodeSum()
						)
					: branchHash(left.nodeHash(), right.nodeHash(), this.sum);
		}
		return this.hash;
	}

	nodeSum(): bigint {
		return this.sum;
	}
}

/** A node known only by hash and sum, as carried in proofs. */
export class ComputedNode implements Node {
	private readonly hash: Buffer;
	private readonly sum: bigint;

	constructor(hash: Uint8Array, sum: bigint) {
		this.hash = checkHash(hash);
		this.sum = checkSum(sum);
	}

	nodeHash(): Buffer {
		return this.hash;
	}

	nodeSum(): bigint {
		return this.sum;
	}
}

/** Bit `idx` of `key`, least significant bit of each byte first. */
export const bitIndex = (idx: number, key: Uint8Array): number =>
	(key[idx >> 3] >> (idx & 7)) & 1;

export const EMPTY_LEAF_NODE = new LeafNode(Buffer.alloc(0), 0n);

/**
 * EMPTY_TREE[h] is the root of an empty subtree whose root sits at height h:
 * EMPTY_TREE[0] is the empty tree root and EMPTY_TREE[256] the empty leaf.
 */
export const EMPTY_TREE: readonly Node[] = ((): Node[] => {
	const t: Node[] = new Array(MAX_TREE_LEVELS + 1);
	t[MAX_TREE_LEVELS] = EMPTY_LEAF_NODE;
	EMPTY_LEAF_NODE.nodeHash();
	for (let i = LAST_BIT_INDEX; i >= 0; i--) {
		const b = new BranchNode(t[i + 1], t[i + 1]);
		b.nodeHash();
		t[i] = b;
	}
	return t;
})();

export const EMPTY_TREE_ROOT_HASH: Buffer = EMPTY_TREE[0].nodeHash();

/** The hash above two equal empty subtrees, by the hash of one of them. */
const EMPTY_ABOVE: ReadonlyMap<string, Buffer> = new Map(
	EMPTY_TREE.slice(1).map((node, i) => [
		node.nodeHash().toString('hex'),
		EMPTY_TREE[i].nodeHash()
	])
);
const emptyAbove = (left: Uint8Array, right: Uint8Array): Buffer | undefined =>
	Buffer.compare(left, right) === 0
		? EMPTY_ABOVE.get(Buffer.from(left).toString('hex'))
		: undefined;

/**
 * A leaf stored at `height` instead of at the bottom of the tree. Its hash is
 * that of the branch at `height` whose only non-empty descendant is the leaf.
 */
export class CompactedLeafNode implements Node {
	readonly leaf: LeafNode;
	readonly key: Buffer;
	private readonly version: BranchVersion;
	private readonly hash: Buffer;

	constructor(
		height: number,
		key: Uint8Array,
		leaf: LeafNode,
		version: BranchVersion = BranchVersion.V0
	) {
		this.leaf = leaf;
		this.key = checkHash(key, 'key');
		this.version = version;
		let h = leaf.nodeHash();
		const sum = leaf.nodeSum();
		requireHashLength(h, 'leaf');
		checkSum(sum);
		const cacheable =
			Number.isInteger(height) &&
			height >= 0 &&
			height <= MAX_TREE_LEVELS &&
			(version === BranchVersion.V0 || version === BranchVersion.V1);
		const cacheKey = cacheable
			? `${height}/${version}/${sum}/${h.toString('hex')}/${this.key.toString('hex')}`
			: undefined;
		if (cacheKey !== undefined) {
			const cached = compacted.get(cacheKey);
			if (cached) {
				this.hash = Buffer.from(cached);
				return;
			}
		}
		for (let i = LAST_BIT_INDEX; i >= height; i--) {
			const empty = EMPTY_TREE[i + 1].nodeHash();
			const isLeft = bitIndex(i, this.key) === 0;
			if (version === BranchVersion.V1)
				h = isLeft
					? branchHashV1(h, sum, empty, 0n)
					: branchHashV1(empty, 0n, h, sum);
			else h = isLeft ? branchHash(h, empty, sum) : branchHash(empty, h, sum);
		}
		if (cacheKey !== undefined) compacted.set(cacheKey, new Uint8Array(h));
		this.hash = Buffer.from(h);
	}

	nodeHash(): Buffer {
		return Buffer.from(this.hash);
	}

	nodeSum(): bigint {
		return this.leaf.nodeSum();
	}

	/** Expands the leaf into the branch path it stands for, rooted at `height`. */
	extract(height: number): Node {
		let current: Node = this.leaf;
		for (let j = MAX_TREE_LEVELS; j > height + 1; j--) {
			current =
				bitIndex(j - 1, this.key) === 0
					? new BranchNode(current, EMPTY_TREE[j], this.version)
					: new BranchNode(EMPTY_TREE[j], current, this.version);
		}
		return current;
	}
}
