import { expect } from 'chai';
import { mock } from 'node:test';
import { runInNewContext } from 'node:vm';
import { BoundedCache } from '../../src/cache';
import { sha256 } from '@noble/hashes/sha256';
import { TapError } from '../../src/errors';
import { MssmtErrorCode } from '../../src/mssmt/errors';
import {
	BranchNode,
	BranchVersion,
	CompactedLeafNode,
	CompactedTree,
	ComputedNode,
	EMPTY_LEAF_NODE,
	EMPTY_TREE,
	FullTree,
	LeafNode,
	MAX_TREE_LEVELS,
	MemoryTreeStore,
	branchHash,
	branchHashV1,
	verifyMerkleProof
} from '../../src/mssmt';

const U64_MAX = (1n << 64n) - 1n;

const prng = (seed: number): ((n: number) => Buffer) => {
	let counter = 0;
	return (n: number): Buffer => {
		const out: Buffer[] = [];
		while (out.length * 32 < n)
			out.push(Buffer.from(sha256(Buffer.from(`${seed}:${counter++}`))));
		return Buffer.concat(out, n);
	};
};

const u64be = (n: bigint): Buffer => {
	const b = Buffer.alloc(8);
	b.writeBigUInt64BE(n);
	return b;
};

/** Pure uncached V0 branch hash reference. */
const refBranchHash = (
	left: Uint8Array,
	right: Uint8Array,
	sum: bigint
): Buffer => Buffer.from(sha256(Buffer.concat([left, right, u64be(sum)])));

/** Pure uncached V1 branch hash reference. */
const refBranchHashV1 = (
	left: Uint8Array,
	leftSum: bigint,
	right: Uint8Array,
	rightSum: bigint
): Buffer => {
	if (leftSum === 0n && rightSum === 0n && Buffer.compare(left, right) === 0) {
		for (let i = 1; i <= MAX_TREE_LEVELS; i++) {
			if (EMPTY_TREE[i].nodeHash().equals(left)) {
				return Buffer.from(EMPTY_TREE[i - 1].nodeHash());
			}
		}
	}
	return Buffer.from(
		sha256(Buffer.concat([left, u64be(leftSum), right, u64be(rightSum)]))
	);
};

/** Pure uncached compacted leaf hash reference. */
const refCompactedHash = (
	height: number,
	key: Uint8Array,
	leaf: LeafNode,
	version: BranchVersion
): Buffer => {
	let h: Buffer = Buffer.from(leaf.nodeHash());
	const sum = leaf.nodeSum();
	for (let i = MAX_TREE_LEVELS - 1; i >= height; i--) {
		const empty = EMPTY_TREE[i + 1].nodeHash();
		const isLeft = ((key[i >> 3] >> (i & 7)) & 1) === 0;
		if (version === BranchVersion.V1) {
			h = isLeft
				? refBranchHashV1(h, sum, empty, 0n)
				: refBranchHashV1(empty, 0n, h, sum);
		} else {
			h = isLeft ? refBranchHash(h, empty, sum) : refBranchHash(empty, h, sum);
		}
	}
	return h;
};

describe('mssmt hash caches', () => {
	it('shares the results of identical hash inputs and whole paths', () => {
		const record = mock.method(BoundedCache.prototype, 'set');
		try {
			const a = Buffer.alloc(32, 0xa9);
			const b = Buffer.alloc(32, 0xb8);
			const leaf = new LeafNode(a, 214n);
			branchHash(a, b, 3n);
			branchHashV1(a, 2n, b, 1n);
			expect(record.mock.callCount()).to.equal(2);
			branchHash(a, b, 3n);
			branchHashV1(a, 2n, b, 1n);
			expect(record.mock.callCount()).to.equal(2);
			new CompactedLeafNode(255, b, leaf);
			expect(record.mock.callCount()).to.equal(4);
			new CompactedLeafNode(255, b, leaf);
			expect(record.mock.callCount()).to.equal(4);
		} finally {
			record.mock.restore();
		}
	});

	it('matches uncached SHA-256 over random V0 and V1 branches and compacted leaves', () => {
		const rand = prng(101);
		const sums = [0n, 1n, 42n, (1n << 32n) + 7n, U64_MAX];
		for (let i = 0; i < 200; i++) {
			const left = rand(32);
			const right = rand(32);
			const leftSum = sums[i % sums.length];
			const rightSum = sums[(i + 2) % sums.length];
			const total = (leftSum + rightSum) & U64_MAX;

			const gotV0 = branchHash(left, right, total);
			expect(gotV0).to.deep.equal(refBranchHash(left, right, total));
			// Second call hits cache and gives identical bytes.
			expect(branchHash(left, right, total)).to.deep.equal(gotV0);

			const gotV1 = branchHashV1(left, leftSum, right, rightSum);
			expect(gotV1).to.deep.equal(
				refBranchHashV1(left, leftSum, right, rightSum)
			);
			expect(branchHashV1(left, leftSum, right, rightSum)).to.deep.equal(gotV1);
		}

		// CompactedLeafNode across heights 0..256 in both versions.
		const heights = [0, 1, 7, 8, 64, 128, 255, 256];
		for (let i = 0; i < 64; i++) {
			const key = rand(32);
			const leaf =
				i % 7 === 0
					? EMPTY_LEAF_NODE
					: new LeafNode(rand(1 + (i % 32)), sums[i % sums.length]);
			const height = heights[i % heights.length];
			const version = i % 2 === 0 ? BranchVersion.V0 : BranchVersion.V1;
			const expected = refCompactedHash(height, key, leaf, version);
			const a = new CompactedLeafNode(height, key, leaf, version);
			const b = new CompactedLeafNode(height, key, leaf, version);
			expect(a.nodeHash()).to.deep.equal(expected);
			expect(b.nodeHash()).to.deep.equal(expected);
		}
	});

	it('separates keys across version, child order, sums, height, and leaf content', () => {
		const rand = prng(202);
		const a = rand(32);
		const b = rand(32);

		// Child order and sum in V0.
		expect(branchHash(a, b, 5n)).to.deep.equal(refBranchHash(a, b, 5n));
		expect(branchHash(b, a, 5n)).to.deep.equal(refBranchHash(b, a, 5n));
		expect(branchHash(a, b, 6n)).to.deep.equal(refBranchHash(a, b, 6n));
		expect(branchHash(a, b, 5n).equals(branchHash(b, a, 5n))).to.equal(false);
		expect(branchHash(a, b, 5n).equals(branchHash(a, b, 6n))).to.equal(false);

		// V0 vs V1 with same child hashes and same total sum.
		const v0 = branchHash(a, b, 5n);
		const v1a = branchHashV1(a, 5n, b, 0n);
		const v1b = branchHashV1(a, 0n, b, 5n);
		const v1c = branchHashV1(a, 2n, b, 3n);
		expect(branchHashV1(a, 5n, b, 3n)).to.deep.equal(
			refBranchHashV1(a, 5n, b, 3n)
		);
		expect(v1a).to.deep.equal(refBranchHashV1(a, 5n, b, 0n));
		expect(v1b).to.deep.equal(refBranchHashV1(a, 0n, b, 5n));
		expect(v1c).to.deep.equal(refBranchHashV1(a, 2n, b, 3n));
		expect(v0.equals(v1a)).to.equal(false);
		expect(v1a.equals(v1b)).to.equal(false);
		expect(v1a.equals(v1c)).to.equal(false);

		// CompactedLeafNode separation by height, version, sum, key, leaf hash.
		const k1 = rand(32);
		const k2 = Buffer.from(k1);
		k2[31] ^= 0x80;
		const l1 = new LeafNode(Buffer.from('one'), 10n);
		const l2 = new LeafNode(Buffer.from('one'), 11n);
		const l3 = new LeafNode(Buffer.from('two'), 10n);
		// Isolate the sum from the leaf hash in the compacted path's key.
		const l4 = new LeafNode(Buffer.from('two'), 12n);
		l4.nodeHash = (): Buffer => l3.nodeHash();
		const variants: [number, Buffer, LeafNode, BranchVersion][] = [
			[0, k1, l1, BranchVersion.V0],
			[1, k1, l1, BranchVersion.V0],
			[0, k1, l1, BranchVersion.V1],
			[0, k1, l2, BranchVersion.V0],
			[0, k1, l3, BranchVersion.V0],
			[0, k1, l4, BranchVersion.V0],
			[0, k2, l1, BranchVersion.V0]
		];
		const seen = new Set<string>();
		for (const [h, k, l, v] of variants) {
			const got = new CompactedLeafNode(h, k, l, v).nodeHash();
			expect(got).to.deep.equal(refCompactedHash(h, k, l, v));
			seen.add(got.toString('hex'));
		}
		expect(seen.size).to.equal(variants.length);
	});

	it('accepts byte arrays from another JavaScript realm', () => {
		const other: Uint8Array = runInNewContext('new Uint8Array(32).fill(21)');
		expect(other).not.to.be.instanceOf(Uint8Array);
		const local = Buffer.from(other);
		const right = Buffer.alloc(32, 9);
		const leaf = new LeafNode(right, 7n);
		expect(branchHash(other, right, 7n)).to.deep.equal(
			branchHash(local, right, 7n)
		);
		expect(branchHashV1(right, 0n, other, 7n)).to.deep.equal(
			branchHashV1(right, 0n, local, 7n)
		);
		expect(new ComputedNode(other, 7n).nodeHash()).to.deep.equal(local);
		expect(new CompactedLeafNode(50, other, leaf).nodeHash()).to.deep.equal(
			new CompactedLeafNode(50, local, leaf).nodeHash()
		);
	});

	it('handles plain Uint8Array and nonzero-offset subarray slices identically', () => {
		const rand = prng(303);
		const backing = rand(128);
		const leftSlice = new Uint8Array(
			backing.buffer,
			backing.byteOffset + 7,
			32
		);
		const rightSlice = new Uint8Array(
			backing.buffer,
			backing.byteOffset + 41,
			32
		);
		const keySlice = new Uint8Array(
			backing.buffer,
			backing.byteOffset + 75,
			32
		);

		const leftBuf = Buffer.from(leftSlice);
		const rightBuf = Buffer.from(rightSlice);
		const keyBuf = Buffer.from(keySlice);

		const h0a = branchHash(leftSlice, rightSlice, 9n);
		const h0b = branchHash(leftBuf, rightBuf, 9n);
		expect(branchHash(leftSlice, keySlice, 9n)).to.deep.equal(
			refBranchHash(leftBuf, keyBuf, 9n)
		);
		expect(branchHash(keySlice, rightSlice, 9n)).to.deep.equal(
			refBranchHash(keyBuf, rightBuf, 9n)
		);
		expect(h0a).to.deep.equal(refBranchHash(leftBuf, rightBuf, 9n));
		expect(h0b).to.deep.equal(h0a);

		const h1a = branchHashV1(leftSlice, 3n, rightSlice, 6n);
		const h1b = branchHashV1(leftBuf, 3n, rightBuf, 6n);
		expect(h1a).to.deep.equal(refBranchHashV1(leftBuf, 3n, rightBuf, 6n));
		expect(h1b).to.deep.equal(h1a);

		const leaf = new LeafNode(Buffer.from('slice'), 4n);
		const ca = new CompactedLeafNode(12, keySlice, leaf, BranchVersion.V0);
		const cb = new CompactedLeafNode(12, keyBuf, leaf, BranchVersion.V0);
		expect(ca.nodeHash()).to.deep.equal(
			refCompactedHash(12, keyBuf, leaf, BranchVersion.V0)
		);
		expect(cb.nodeHash()).to.deep.equal(ca.nodeHash());
	});

	it('isolates returned and input buffers from caller mutation', () => {
		const rand = prng(404);
		const left = rand(32);
		const right = rand(32);
		const origLeft = Buffer.from(left);
		const origRight = Buffer.from(right);

		// V0 returned buffer mutation does not poison cache.
		const expectedV0 = refBranchHash(left, right, 7n);
		const outV0 = branchHash(left, right, 7n);
		expect(outV0).to.deep.equal(expectedV0);
		outV0.fill(0xaa);
		expect(branchHash(left, right, 7n)).to.deep.equal(expectedV0);
		// Mutating output again on a cache hit still cannot poison cache.
		const hitV0 = branchHash(left, right, 7n);
		hitV0[0] ^= 0xff;
		expect(branchHash(left, right, 7n)).to.deep.equal(expectedV0);

		// V1 returned buffer mutation (normal path).
		const expectedV1 = refBranchHashV1(left, 2n, right, 5n);
		const outV1 = branchHashV1(left, 2n, right, 5n);
		expect(outV1).to.deep.equal(expectedV1);
		outV1.fill(0xbb);
		expect(branchHashV1(left, 2n, right, 5n)).to.deep.equal(expectedV1);

		// V1 emptyAbove fast path must not hand out EMPTY_TREE backing buffer.
		const empty10 = EMPTY_TREE[10].nodeHash();
		const expectedAbove = Buffer.from(EMPTY_TREE[9].nodeHash());
		const gotAbove = branchHashV1(empty10, 0n, empty10, 0n);
		expect(gotAbove).to.deep.equal(expectedAbove);
		gotAbove.fill(0xcc);
		expect(EMPTY_TREE[9].nodeHash()).to.deep.equal(expectedAbove);
		expect(branchHashV1(empty10, 0n, empty10, 0n)).to.deep.equal(expectedAbove);

		// CompactedLeafNode.nodeHash() mutation must not poison instance or cache.
		const key = rand(32);
		const leaf = new LeafNode(Buffer.from('immutable'), 19n);
		const expectedLeaf = refCompactedHash(10, key, leaf, BranchVersion.V0);
		const node = new CompactedLeafNode(10, key, leaf, BranchVersion.V0);
		const firstHash = node.nodeHash();
		expect(firstHash).to.deep.equal(expectedLeaf);
		firstHash.fill(0xdd);
		// Same instance is protected.
		expect(node.nodeHash()).to.deep.equal(expectedLeaf);
		// New instance hitting cache is protected.
		const second = new CompactedLeafNode(10, key, leaf, BranchVersion.V0);
		expect(second.nodeHash()).to.deep.equal(expectedLeaf);
		second.nodeHash().fill(0xee);
		expect(
			new CompactedLeafNode(10, key, leaf, BranchVersion.V0).nodeHash()
		).to.deep.equal(expectedLeaf);

		// Mutating input buffers after caching does not corrupt original entry.
		left.fill(0x11);
		right.fill(0x22);
		expect(branchHash(origLeft, origRight, 7n)).to.deep.equal(expectedV0);
		expect(branchHash(left, right, 7n)).to.deep.equal(
			refBranchHash(left, right, 7n)
		);
	});

	it('validates inputs before cache access', () => {
		const valid = Buffer.alloc(32, 0x33);
		const seeded = branchHash(valid, valid, 1n);
		expect(() => branchHash(valid, valid, 1 as unknown as bigint)).to.throw();

		const badLengths = [Buffer.alloc(0), Buffer.alloc(31), Buffer.alloc(33)];
		for (const bad of badLengths) {
			expect(() => branchHash(bad, valid, 1n))
				.to.throw(TapError)
				.with.property('code', MssmtErrorCode.InvalidHashLength);
			expect(() => branchHash(valid, bad, 1n))
				.to.throw(TapError)
				.with.property('code', MssmtErrorCode.InvalidHashLength);
			expect(() => branchHashV1(bad, 0n, valid, 0n))
				.to.throw(TapError)
				.with.property('code', MssmtErrorCode.InvalidHashLength);
			expect(() => branchHashV1(valid, 0n, bad, 0n))
				.to.throw(TapError)
				.with.property('code', MssmtErrorCode.InvalidHashLength);
			expect(() => new CompactedLeafNode(0, bad, EMPTY_LEAF_NODE))
				.to.throw(TapError)
				.with.property('code', MssmtErrorCode.InvalidHashLength);
		}

		for (const badSum of [-1n, U64_MAX + 1n]) {
			expect(() => branchHash(valid, valid, badSum))
				.to.throw(TapError)
				.with.property('code', MssmtErrorCode.SumOverflow);
			expect(() => branchHashV1(valid, badSum, valid, 0n))
				.to.throw(TapError)
				.with.property('code', MssmtErrorCode.SumOverflow);
			expect(() => branchHashV1(valid, 0n, valid, badSum))
				.to.throw(TapError)
				.with.property('code', MssmtErrorCode.SumOverflow);
		}

		expect(branchHash(valid, valid, 1n)).to.deep.equal(seeded);
	});

	it('gives identical roots and merkle proofs across randomized V0 and V1 trees', () => {
		const rand = prng(505);
		for (const version of [BranchVersion.V0, BranchVersion.V1]) {
			const full = new FullTree(new MemoryTreeStore(), version);
			const compact = new CompactedTree(new MemoryTreeStore(), version);
			const keys: Buffer[] = [];
			for (let i = 0; i < 48; i++) {
				const key = i % 6 === 5 ? Buffer.from(keys[i - 1]) : rand(32);
				if (i % 6 === 5) key[31] ^= 0x80;
				keys.push(key);
				const leaf = new LeafNode(rand(1 + (i % 24)), BigInt(i + 1) * 3n);
				full.insert(key, leaf);
				compact.insert(key, leaf);
			}
			for (const k of keys.slice(0, 12)) {
				full.delete(k);
				compact.delete(k);
			}
			// The same remaining entries must give the same root when rebuilt.
			const cachedRoot = compact.root();
			expect(cachedRoot.nodeHash()).to.deep.equal(full.root().nodeHash());
			const rebuilt = new CompactedTree(new MemoryTreeStore(), version);
			for (const k of keys.slice(12)) {
				rebuilt.insert(k, compact.get(k));
			}
			expect(rebuilt.root().nodeHash()).to.deep.equal(cachedRoot.nodeHash());
			for (const k of keys) {
				const proof = compact.merkleProof(k);
				expect(
					verifyMerkleProof(k, compact.get(k), proof, cachedRoot, version)
				).to.equal(true);
				const branch = new BranchNode(
					EMPTY_TREE[1],
					cachedRoot,
					version
				).nodeHash();
				expect(branch).to.deep.equal(
					version === BranchVersion.V1
						? refBranchHashV1(
								EMPTY_TREE[1].nodeHash(),
								0n,
								cachedRoot.nodeHash(),
								cachedRoot.nodeSum()
							)
						: refBranchHash(
								EMPTY_TREE[1].nodeHash(),
								cachedRoot.nodeHash(),
								cachedRoot.nodeSum()
							)
				);
			}
		}
	});
});
