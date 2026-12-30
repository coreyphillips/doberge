/** What the engine says of a block: `proveBlocks:v1` of Beignet's guide to extensions. */
export type BlockAnswer =
	| { status: 'proved'; confirmations: number; reachesTip: boolean }
	| { status: 'wrong'; reason: string }
	| { status: 'unavailable'; reason: string; otherBlock?: true };
/** A Lightning node, as far as it is asked whether a block is real. */
export interface BlockProver {
	/** Whether it proves blocks on its network, known without a request. */
	canProveBlocks(): boolean;
	/** One answer for each block, in the order asked. */
	proveBlocks(
		blocks: readonly { header: Buffer; height: number }[]
	): Promise<readonly BlockAnswer[]>;
}
