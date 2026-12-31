import { Transaction, type Psbt } from 'bitcoinjs-lib';

/** Witness bytes of a signed input, item count included, by what it spends. */
const KEY_SPEND_WITNESS = 1 + 1 + 64;
const P2WPKH_WITNESS = 1 + 1 + 73 + 1 + 33;
/** scriptSig bytes of a signed P2PKH input: a signature and a public key. */
const P2PKH_SCRIPT_SIG = 1 + 73 + 1 + 33;
/** scriptSig bytes of a P2SH-P2WPKH input: one push of the witness program. */
const NESTED_SCRIPT_SIG = 1 + 22;

/**
 * The virtual size a transaction will have once every input is signed, from
 * its size without signatures and what each input spends. An ECDSA signature
 * is counted at its longest, so the estimate is never below the real size and
 * little above it: at most a vbyte for a native witness input.
 */
const signedVsize = (
	base: number,
	spent: readonly (Buffer | undefined)[]
): number => {
	let scriptSigs = 0;
	let witnesses = 0;
	for (const script of spent) {
		if (script?.length === 34 && script[0] === 0x51)
			witnesses += KEY_SPEND_WITNESS;
		else if (script?.length === 22 && script[0] === 0)
			witnesses += P2WPKH_WITNESS;
		else if (script?.length === 23 && script[0] === 0xa9) {
			scriptSigs += NESTED_SCRIPT_SIG;
			witnesses += P2WPKH_WITNESS;
		} else {
			scriptSigs += P2PKH_SCRIPT_SIG;
			// An input without a witness still has an item count.
			witnesses += 1;
		}
	}
	// The marker and flag bytes come with the first witness.
	return Math.ceil(((base + scriptSigs) * 4 + 2 + witnesses) / 4);
};
export const estimateVsize = (psbt: Psbt): number =>
	signedVsize(
		(
			psbt.data.globalMap.unsignedTx as unknown as { toBuffer(): Buffer }
		).toBuffer().length,
		psbt.data.inputs.map(
			({ witnessUtxo, nonWitnessUtxo }, i) =>
				witnessUtxo?.script ??
				(nonWitnessUtxo &&
					Transaction.fromBuffer(nonWitnessUtxo).outs[psbt.txInputs[i].index]
						?.script)
		)
	);

export interface Coin {
	value: number;
	script: Buffer;
}
/** A transfer that nothing pays the fee of yet. */
export interface UnpaidTransfer {
	/** What its asset anchors hold beyond its outputs, less than 0 where those hold more. */
	over: number;
	/** The scripts of its asset anchors, and of its outputs. */
	anchors: readonly Buffer[];
	outputs: readonly Buffer[];
	/** Where change goes, and the least that can go there. */
	change: Buffer;
	dust: number;
	/** sat/vB. */
	feeRate: number;
}

const sum = (coins: readonly Coin[]): number =>
	coins.reduce((total, { value }) => total + value, 0);

/** What is left with `coins` once outputs and fee are paid, less than 0 where they are short. */
const left = (
	{ over, anchors, outputs, feeRate }: UnpaidTransfer,
	coins: readonly Coin[],
	change: readonly Buffer[] = [],
	vbytes = 0
): number => {
	const spent = [...anchors, ...coins.map(({ script }) => script)];
	const tx = new Transaction();
	spent.forEach(() => tx.addInput(Buffer.alloc(32), 0));
	for (const script of [...outputs, ...change]) tx.addOutput(script, 0);
	const size = Math.max(vbytes, signedVsize(tx.toBuffer().length, spent));
	return over + sum(coins) - Math.ceil(size * feeRate);
};
/** Those that bring more than their input costs, and are not dust themselves. */
const useful = <C extends Coin>(
	transfer: UnpaidTransfer,
	coins: readonly C[]
): C[] =>
	coins.filter(
		(coin) =>
			coin.value > transfer.dust && left(transfer, [coin]) > left(transfer, [])
	);

/**
 * Who pays for a transfer: its asset anchors, and of `coins` only what they
 * leave short. That is the smallest one that does it alone, or else the
 * largest first. Undefined where they all do not do.
 *
 * What is left over is change, unless it is dust. Below 2 sat/vB Beignet
 * prices a transaction as one of 256 vbytes at least, and so does this, but
 * only out of the change.
 */
export const payTransfer = <C extends Coin>(
	transfer: UnpaidTransfer,
	coins: readonly C[]
): { coins: C[]; change: number; fee: number } | undefined => {
	const isEnough = (some: readonly C[]): boolean => left(transfer, some) >= 0;
	const largest = useful(transfer, coins).sort((a, b) => b.value - a.value);
	const alone = largest.filter((coin) => isEnough([coin])).slice(-1);
	const together = (): C[] =>
		largest.slice(
			0,
			1 + largest.findIndex((_, i) => isEnough(largest.slice(0, i + 1)))
		);
	const taken = isEnough([]) ? [] : alone.length ? alone : together();
	if (!isEnough(taken)) return undefined;
	const { change: to, dust, feeRate, over } = transfer;
	const change =
		left(transfer, taken, [to]) < dust
			? 0
			: Math.max(dust, left(transfer, taken, [to], feeRate < 2 ? 256 : 0));
	return { coins: taken, change, fee: over + sum(taken) - change };
};
/** The least that one more coin, on an address as the change goes to, has to hold for `payTransfer` to do. */
export const missingFor = (
	transfer: UnpaidTransfer,
	coins: readonly Coin[]
): number => {
	const more = { value: 0, script: transfer.change };
	return Math.max(
		-left(transfer, [...useful(transfer, coins), more]),
		left(transfer, []) - left(transfer, [more]) + 1,
		transfer.dust + 1
	);
};
