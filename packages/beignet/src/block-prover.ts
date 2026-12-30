import { proof, type asset } from 'doberge';
import type { AssetLightningWallet } from './lightning-service';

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
	/** The height of its tip. */
	getCurrentBlockHeight?(): number;
}

type Chain = AssetLightningWallet['chain'];
/**
 * Whether `transaction` is in a block now that is proved, and `depth` deep by
 * that proof: what ends something for good. Always so, without a question,
 * where no blocks are proved: what the caller read of the chain counts there.
 */
export const isProven = async (
	chain: Chain,
	transaction: proof.MsgTx,
	depth: number
): Promise<boolean> =>
	!chain.provenBlocks || !!(await chain.confirmed?.(transaction, depth));
/** Whether what spent `outPoint` is, on the same terms. */
export const isSpendProven = async (
	chain: Chain,
	outPoint: asset.OutPoint,
	depth = 1
): Promise<boolean> => {
	if (!chain.provenBlocks) return true;
	const spend = await chain.spender?.(outPoint);
	return !!spend && isProven(chain, spend.transaction, depth);
};
