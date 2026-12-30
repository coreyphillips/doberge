import type { BlockHeader } from '../proof/tx';

/** A block as a proof names it. */
export interface NamedBlock {
	header: BlockHeader;
	height: number;
}

/**
 * What a chain has that proves blocks itself and remembers them. It takes a
 * depth from that proof, where any other counts from the height of the tip.
 */
export interface ProvenBlocks {
	/** How many confirmations the block has. Rejects as `verifyHeader` does. */
	confirmations(header: BlockHeader, height: number): Promise<number>;
	/**
	 * Proves all of `blocks` together, for whoever is about to look at them one
	 * by one. Rejects where nobody can tell of one, as `verifyHeader` would, and
	 * leaves every other refusal to that.
	 */
	ahead(blocks: readonly NamedBlock[]): Promise<void>;
}

/**
 * Chain access for verification, as Go's asset.ChainLookup. The activation
 * check uses the tip height; the VM's lock time checks use the other two.
 */
export interface ChainLookup {
	currentHeight(): Promise<number>;
	/** Height of the block that confirmed a transaction (txid in wire order). */
	txBlockHeight(txid: Buffer): Promise<number>;
	/** Mean timestamp, in unix seconds, of the blocks around a height. */
	meanBlockTimestamp(height: number): Promise<number>;
	/** Set where blocks are proved, and not taken as a server gives them. */
	provenBlocks?: ProvenBlocks;
}
