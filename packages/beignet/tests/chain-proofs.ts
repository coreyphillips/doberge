import { type asset, type proof, TapError, tapgarden } from 'doberge';
import { provenBlocksOf } from '../../../tests/unit/tapgarden_fixtures';
import { SILENCE } from './chain-silence';

/**
 * Has `chain` prove its blocks from now on, as over an engine that does.
 * `shown` says how many confirmations the proof of a transaction's block
 * shows, or nothing for one that only the chain server has in a block: nobody
 * can prove that. A block that the chain itself holds has its own depth, at
 * most `most`.
 */
export const proving = (
	chain: object,
	shown: (tx: proof.MsgTx) => number | undefined,
	most?: () => number
): void => {
	Object.assign(chain, {
		provenBlocks: provenBlocksOf(
			chain as Parameters<typeof provenBlocksOf>[0],
			most
		),
		confirmed: async (
			tx: proof.MsgTx,
			minConfirmations = 1
		): Promise<object | undefined> => {
			const depth = shown(tx);
			if (depth === undefined)
				throw new TapError(tapgarden.TapgardenErrorCode.ChainNoAnswer, SILENCE);
			return depth >= minConfirmations ? {} : undefined;
		}
	});
};

/** `run` while the proof of each block of `chain` shows `most` confirmations at most. */
export const provenTo = async <V>(
	chain: Parameters<typeof provenBlocksOf>[0] & {
		provenBlocks?: asset.ProvenBlocks;
	},
	most: number,
	run: () => Promise<V>
): Promise<V> => {
	const was = chain.provenBlocks;
	chain.provenBlocks = provenBlocksOf(chain, () => most);
	try {
		return await run();
	} finally {
		chain.provenBlocks = was;
	}
};
