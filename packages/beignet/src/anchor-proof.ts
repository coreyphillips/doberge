import { proof, type tapgarden } from 'doberge';

/** An output of the wallet's, by its own proof of the units on it. */
export interface ProvenAnchor {
	/** Of its block. */
	height: number;
	/** The bitcoin on it. */
	sats: bigint;
}

/** Undefined where no proof that the wallet has is of this output in a block. */
export const provenAnchor = async (
	proofs: Pick<tapgarden.ProofStore, 'getProofFile'>,
	{ outPoint, assets }: tapgarden.UtxoView
): Promise<ProvenAnchor | undefined> => {
	for (const { assetId, scriptKey } of assets) {
		const file = await proofs.getProofFile(assetId, scriptKey, outPoint);
		if (!file) continue;
		const last = proof.fileLastProof(proof.decodeFile(file));
		const { hash, index } = proof.proofOutPoint(last);
		const out = last.anchorTx.txOut[index];
		if (
			out &&
			`${Buffer.from(hash).reverse().toString('hex')}:${index}` === outPoint
		)
			return { height: last.blockHeight, sats: out.value };
	}
	return undefined;
};
