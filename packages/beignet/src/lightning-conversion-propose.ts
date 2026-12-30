import { Psbt } from 'bitcoinjs-lib';
import {
	asset,
	keychain,
	lightning,
	proof,
	tapgarden,
	tappsbt,
	type tapsend
} from 'doberge';
import {
	bytes,
	derivation,
	hex,
	isP2wpkh,
	normalized,
	ownedScript,
	pack,
	point,
	unbytes,
	unpack,
	type Proposal,
	type Side
} from './lightning-dual-funding-data';
import type { FormatVersion } from './lightning-dual-format';
import { conversionLocalKey } from './lightning-dual-conversion-store';
import { selectAssets } from './lightning-dual-proposal';
import type { IAssetConversionTerms } from './lightning-engine';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';
import type { AssetLightningWallet } from './lightning-service';
import type { JointNetwork } from './network';
import {
	byHistory,
	fewestCoins,
	historyLengths,
	unitCoins,
	unitsOn,
	type CoinChoice,
	type HistoryFits,
	type UnitCoin
} from './lightning-unit-coins';

/*
 * A conversion's proposal (beignet#2151): what each side's host gives the
 * engine at `proposeConversion`. Only the quote's giver brings coins: its
 * anchors to an asset, always one native witness coin, and the fee within
 * the terms' flat budget. The taker adds nothing (its budget is 0).
 */

/**
 * What `proposeConversion` refuses with, beside the ledger texts of the
 * terms.
 */
export const CONVERSION_PROPOSE_TEXTS = {
	context: 'Asset conversion context differs from its record',
	abandoned: 'Asset conversion attempt was abandoned',
	past: 'Asset conversion attempt is past its proposal',
	terms: 'Asset conversion terms differ from the verified terms',
	giver:
		'Asset conversion giver needs sparse signing, reservations and a taproot change address',
	tooFew: 'Asset conversion giver holds too few units to sell',
	reserved: 'Asset conversion giver units were reserved elsewhere',
	history: 'Asset conversion giver units differ from their history or key',
	native: 'Asset conversion giver coin is not a native witness coin',
	coin: 'Asset conversion giver coin differs from its transaction',
	carries: 'Asset conversion giver coin carries assets',
	large: "Asset conversion giver coin's transaction is too large",
	fund: 'Asset conversion giver cannot fund its coin, contribution and fee',
	budget: 'Asset conversion funding does not fit its fee budget',
	proofs: 'Asset conversion proofs would exceed the 4 MiB limit'
} as const;

const P = CONVERSION_PROPOSE_TEXTS;
const no = (text: string): never =>
	refuse(BeignetLightningErrorCode.ConversionRefused, text);

/**
 * The size estimate's room for each proof file's new transition proof and
 * its exclusion proofs. The fee budget keeps the funding under 3,000
 * weight units, so these are a few KiB: 64 KiB is ample.
 */
export const PROOF_MARGIN = 65_536;
/** The engine's bound on a funding's proofs (and on any host answer). */
export const MAX_CONVERSION_PROOFS = 4 * 1024 * 1024;
/** The engine's bound on one input's previous transaction (its check 4). */
const MAX_PREV_TX = 65_535;
/** The engine's bound on one side's previous transactions together. */
const MAX_PREV_TXS = 1024 * 1024;

/**
 * The bytes a conversion's funding proofs come to, from the raw lengths of
 * the histories they carry, never decoded. To bitcoin the core's codec (a
 * 35-byte head, then per receipt 41 bytes, the history and its new proof);
 * to an asset the opening's JSON bundle of base64 files, each output's
 * file repeating every history: two files with an asset change, one
 * without.
 */
export const conversionProofsEstimate = (
	direction: lightning.ConversionDirection,
	historyBytes: readonly number[],
	change = false
): number => {
	if (direction === 'to-bitcoin')
		return historyBytes.reduce((n, h) => n + 41 + h + PROOF_MARGIN, 35);
	const sum = historyBytes.reduce((n, h) => n + h, 0);
	return 1024 + Math.ceil((4 * (change ? 2 : 1) * (sum + PROOF_MARGIN)) / 3);
};

/** Whether the size estimate is within the engine's 4 MiB. */
export const conversionProofsFit = (
	direction: lightning.ConversionDirection,
	historyBytes: readonly number[],
	change = false
): boolean =>
	conversionProofsEstimate(direction, historyBytes, change) <=
	MAX_CONVERSION_PROOFS;

/**
 * The most anchors a giver counts on for the units it offers beside a sale:
 * with six the flat fee still pays for three wallet coins and both changes.
 */
export const CONVERSION_STOCK_ANCHORS = 6;

/** Whether the histories of a giver's coins fit the engine's 4 MiB, to an asset. */
export const conversionHistoryFits: HistoryFits = (history, change) =>
	conversionProofsFit('to-asset', [history], change);

/** How much of the engine's 4 MiB a coin's history takes when all of it goes to an asset, in percent. */
export const conversionHistoryPercent = (history: number): number =>
	Math.floor(
		(100 * conversionProofsEstimate('to-asset', [history])) /
			MAX_CONVERSION_PROOFS
	);
/** From about this many percent on no change fits beside it: its coin goes only whole. */
export const CONVERSION_HISTORY_CUT = 50;

/** The most units of `coins` that one conversion takes: of six, as far as their histories go together. */
export const mostInOneConversion = (coins: readonly UnitCoin[]): bigint => {
	const taken: UnitCoin[] = [];
	let history = 0;
	for (const coin of [...coins].sort((a, b) => (a.units < b.units ? 1 : -1))) {
		if (taken.length === CONVERSION_STOCK_ANCHORS) break;
		if (!conversionHistoryFits(history + coin.history, false)) continue;
		taken.push(coin);
		history += coin.history;
	}
	return unitsOn(taken);
};

/**
 * How many units a conversion to an asset takes from `coins`: the `sale`, and
 * what the giver brings beside it, from `least` to `most` in all. It names an
 * amount for which `coinsFor` finds the coin meant here, at the quote as at
 * the start. In this order:
 * - all of one coin, so that it comes back as it went, two proofs older;
 * - a piece of a larger one, halfway between the two, so that it still fits
 *   once the price has moved;
 * - all of one with less beside the sale;
 * - all of the fewest that hold the sale. Of more than six, the sale alone.
 *
 * Undefined where the coins do not hold the sale.
 */
export const conversionAmount = (
	coins: readonly UnitCoin[],
	{ sale, least, most }: { sale: bigint; least: bigint; most: bigint }
): bigint | undefined => {
	const sorted = [...coins].sort(byHistory);
	const piece = (least + most) / 2n;
	const whole = (from: bigint): UnitCoin | undefined =>
		sorted.find(
			({ units, history }) =>
				units >= from && units <= most && conversionHistoryFits(history, false)
		);
	const fitting = whole(least);
	if (fitting) return fitting.units;
	if (
		sorted.some(
			({ units, history }) =>
				units > most && conversionHistoryFits(history, true)
		)
	)
		return piece;
	const small = whole(sale);
	if (small) return small.units;
	const joined = fewestCoins(coins, sale, (history, units) =>
		conversionHistoryFits(history, units > most)
	);
	if (!joined) return undefined;
	if (joined.length > CONVERSION_STOCK_ANCHORS) return sale;
	const units = unitsOn(joined);
	return units > most ? piece : units;
};

const varint = (n: number): number => (n < 0xfd ? 1 : n <= 0xffff ? 3 : 5);

/**
 * The candidate's weight with the giver's inputs and outputs, the shared
 * input and the funding output added here: the unsigned weight, 2 for the
 * marker and flag, 66 for the shared input and each P2TR input, and 108
 * for each P2WPKH input. The engine prices P2WPKH at 107; 108 is its
 * witness with the longest low-S signature (72 bytes), so this is never
 * below the engine's estimate or any signed form.
 */
export const conversionWeight = (
	inputs: readonly ('p2tr' | 'p2wpkh')[],
	outputScripts: readonly number[]
): number => {
	const count = inputs.length + 1;
	const scripts = [34, ...outputScripts];
	let size = 4 + varint(count) + 41 * count + varint(scripts.length) + 4;
	for (const script of scripts) size += 8 + varint(script) + script;
	let weight = 4 * size + 2 + 66;
	for (const kind of inputs) weight += kind === 'p2wpkh' ? 108 : 66;
	return weight;
};

/** R: the fee at `feeratePerKw` for `weight`, rounded up. */
export const conversionFeeAt = (feeratePerKw: number, weight: number): bigint =>
	(BigInt(feeratePerKw) * BigInt(weight) + 999n) / 1000n;

/** An output of the asset tree: the giver's asset change, or to bitcoin its withdrawal. */
export interface ConversionAssetOutput {
	role: 'asset-change' | 'withdrawal';
	serial: string;
	sats: string;
	/** The anchor's internal key, 33 bytes in hex. */
	key: string;
	/** The asset script key, 33 bytes in hex. */
	script: string;
	/** A withdrawal's units: the terms' issuance. */
	amounts?: { assetId: string; amount: string }[];
}
/** The giver's bitcoin change, to its wallet's own taproot key. */
export interface ConversionBitcoinOutput {
	role: 'bitcoin';
	serial: string;
	sats: string;
	/** The output script in hex. */
	script: string;
	/** Its BIP 86 internal key, 33 bytes in hex. */
	key: string;
}

/**
 * One side's half of a conversion, packed as an opening's proposal is
 * (at most 4 MiB). `termsDigest` binds it to the verified terms; `owner`
 * is the side's splice role and `role` its part in the quote. Serials,
 * plus 1 at the acceptor: shared input 0 and funding output 2 (built at
 * describe), asset change 4, withdrawal 6, bitcoin change 8, anchors
 * from 1000 and wallet coins from 3000, by twos.
 */
export interface ConversionProposal {
	/** The version of its split trees (`versionOfTree`). */
	version: FormatVersion;
	attempt: string;
	channelId: string;
	termsDigest: string;
	owner: Side;
	role: 'giver' | 'taker';
	/** A fresh x-only key: consents, and to an asset the candidate's joint key. */
	jointKey: string;
	/** To an asset only: the candidate's exits pay to it. */
	payoutKey?: string;
	/** The giver's group to an asset, when its records carry one. */
	group?: string;
	/** The giver's anchors with their proofs and histories, then its wallet coins. */
	inputs: Proposal['inputs'];
	outputs: (ConversionAssetOutput | ConversionBitcoinOutput)[];
}

/** What a side keeps of its proposal (`attempt/<id>/local`), packed and in base64. */
export interface ConversionLocalPlan {
	version: 1;
	attempt: string;
	channelId: string;
	peer: string;
	owner: Side;
	role: 'giver' | 'taker';
	direction: lightning.ConversionDirection;
	proposal: ConversionProposal;
	joint: tapgarden.KeyRecord;
	payout?: tapgarden.KeyRecord;
	changeScript?: tapgarden.KeyRecord;
	changeAnchor?: tapgarden.KeyRecord;
	withdrawalScript?: tapgarden.KeyRecord;
	withdrawalAnchor?: tapgarden.KeyRecord;
	/** The bitcoin change's key, 33 bytes in hex, when there is one. */
	changeKey?: string;
	/** The asset records reserved under the attempt's tag. */
	selected: tapgarden.OwnedAssetRecord[];
	/** The giver's funded PSBT, whose input data its signature reads. */
	psbt?: string;
	/** The giver's fee in sats. */
	fee?: string;
}

/** The stored plan of an attempt, or a throw when it does not read. */
export const storedConversionLocal = (
	tx: lightning.LightningStoreTransaction,
	attempt: string
): ConversionLocalPlan => {
	const raw = tx.get(conversionLocalKey(attempt));
	let local: Partial<ConversionLocalPlan> | undefined;
	try {
		local =
			raw === undefined ? undefined : unpack<ConversionLocalPlan>(unbytes(raw));
	} catch {
		local = undefined;
	}
	if (
		!local ||
		local.version !== 1 ||
		local.attempt !== attempt ||
		!local.proposal ||
		typeof local.proposal !== 'object'
	)
		throw Error('Unreadable asset conversion local plan');
	return local as ConversionLocalPlan;
};

/** The stored proposal's bytes of an attempt, or a throw when its plan does not read. */
export const storedConversionProposal = (
	tx: lightning.LightningStoreTransaction,
	attempt: string
): Buffer => pack(storedConversionLocal(tx, attempt).proposal);

/**
 * A BIP 86 output script of `key`: the giver's change, and its cancel's
 * output.
 */
export const bip86Script = (key: Buffer): Buffer =>
	Buffer.concat([
		Buffer.of(0x51, 32),
		proof.taprootOutputKey(key, Buffer.alloc(0)).subarray(-32)
	]);

/** What the giver's coin is chosen from, inside the wallet lock. */
export interface GiverCoinRequest {
	wallet: AssetLightningWallet;
	network: JointNetwork;
	/** The wallet's asset records: the one read selection and the anchor check use. */
	listAssets(): Promise<tapgarden.OwnedAssetRecord[]>;
	direction: lightning.ConversionDirection;
	owner: Side;
	/** The attempt's reservation tag. */
	tag: string;
	terms: IAssetConversionTerms;
	/** The coins of units that other live quotes count on: left alone while others do. */
	quoted: ReadonlySet<string>;
	/** The asset change's keys to an asset, the withdrawal's to bitcoin. */
	script: tapgarden.KeyRecord;
	anchor: tapgarden.KeyRecord;
	/** Set once this call reserved under the tag: the caller's catch releases only then. */
	held: { reserved: boolean };
}

/** The giver's half, as `giverCoin` chose it. */
export interface GiverCoin {
	group?: string;
	inputs: Proposal['inputs'];
	outputs: ConversionProposal['outputs'];
	selected: tapgarden.OwnedAssetRecord[];
	psbt: string;
	fee: bigint;
	changeKey?: string;
}

/**
 * To an asset, the units the giver sells and brings, and their raw histories:
 * chosen by `selectAssets`, but never from the coins `except`, and estimated
 * before any history is decoded or any unit reserved.
 */
const giverUnits = async (
	wallet: AssetLightningWallet,
	records: tapgarden.OwnedAssetRecord[],
	terms: IAssetConversionTerms,
	tag: string,
	except: ReadonlySet<string>
): Promise<{
	group: string | undefined;
	selected: tapgarden.OwnedAssetRecord[];
	histories: Buffer[];
	/** Whether some of the units stay the giver's. */
	change: boolean;
}> => {
	const issuance = terms.units.issuances[0];
	const units = BigInt(issuance.amount);
	const group = records.find(
		(rec) => rec.assetId === issuance.assetId
	)?.groupKey;
	const free = (choice: CoinChoice): bigint =>
		unitsOn(unitCoins(records, issuance.assetId, tag, { except, ...choice }));
	if (free({}) < units) no(P.tooFew);
	const history = await historyLengths(wallet.stores.proofs, records, [
		issuance.assetId
	]);
	let selected: tapgarden.OwnedAssetRecord[] = [];
	try {
		selected = selectAssets(
			records,
			[{ assetId: Buffer.from(issuance.assetId, 'hex'), amount: units }],
			group === undefined ? undefined : Buffer.from(group, 'hex'),
			tag,
			{ history, fits: conversionHistoryFits, except }
		);
	} catch {
		no(free({ history }) < units ? P.history : P.proofs);
	}
	const histories: Buffer[] = [];
	for (const rec of selected) {
		const raw = await wallet.stores.proofs.getProofFile(
			rec.assetId,
			rec.scriptKey,
			rec.anchorOutPoint
		);
		histories.push(raw ?? no(P.history));
	}
	const change =
		selected.reduce((n, rec) => n + BigInt(rec.amount), 0n) > units;
	return { group, selected, histories, change };
};

/** The least a wallet output of the candidate holds. */
const outputFloor = (terms: IAssetConversionTerms): bigint =>
	[
		BigInt(terms.candidate.dustLimitSats.opener),
		BigInt(terms.candidate.dustLimitSats.acceptor)
	].reduce((a, b) => (a > b ? a : b), 546n);
/** What each asset output of the giver holds. */
const assetOutputSats = (terms: IAssetConversionTerms): bigint => {
	const floor = outputFloor(terms);
	return floor > 1000n ? floor : 1000n;
};
/**
 * The stand-in: the wallet funds the fixed outputs and this, so its coins
 * cover the contribution and the shared input's fee too. Its value and the
 * wallet's own change come back in the giver's change.
 */
const standInSats = (terms: IAssetConversionTerms): bigint => {
	const sats =
		BigInt(terms.contributions[terms.giver]) +
		BigInt(Math.ceil((terms.fees.feeratePerKw * 230) / 1000));
	return sats > 546n ? sats : 546n;
};
/** Refuses a coin that is the anchor of another unspent record: spending it would burn its units. */
const checkCarriesNothing = (
	records: readonly tapgarden.OwnedAssetRecord[],
	coins: readonly string[]
): void => {
	const carrying = new Set(
		records
			.filter((rec) => !rec.spent && !rec.spentExternally)
			.map((rec) => rec.anchorOutPoint)
	);
	if (coins.some((op) => carrying.has(op))) no(P.carries);
};
/**
 * The BIP 86 key a wallet coin is spent by, or undefined for a P2WPKH one;
 * a coin of any other kind is refused, since neither the signing here nor
 * the engine takes one.
 */
const coinKey = (script: Buffer, internal?: Buffer): Buffer | undefined => {
	const key =
		internal && script.equals(bip86Script(normalized(internal)))
			? normalized(internal)
			: undefined;
	if (!isP2wpkh(script) && !key) no(P.native);
	return key;
};
/**
 * What the giver pays in fee and gets as change, at the candidate's own
 * weight: a change below the dust floor is folded into the fee, which must
 * still pay that weight, and the whole fee must fit the terms' budget.
 */
const giverChange = (
	terms: IAssetConversionTerms,
	kinds: readonly ('p2tr' | 'p2wpkh')[],
	inputSats: bigint,
	/** The asset outputs: each holds `assetOutputSats`. */
	assetOutputs: number
): { paid: bigint; changeSats?: bigint } => {
	const fee = (change: boolean): bigint =>
		conversionFeeAt(
			terms.fees.feeratePerKw,
			conversionWeight(kinds, [
				...Array<number>(assetOutputs).fill(34),
				...(change ? [34] : [])
			])
		);
	const left =
		inputSats -
		BigInt(terms.contributions[terms.giver]) -
		BigInt(assetOutputs) * assetOutputSats(terms);
	const changeSats = left - fee(true);
	const kept = changeSats >= outputFloor(terms);
	const paid = kept ? fee(true) : left;
	if (!kept && paid < fee(false)) no(P.fund);
	if (paid > BigInt(terms.fees.budgets[terms.giver])) no(P.budget);
	return kept ? { paid, changeSats } : { paid };
};

/**
 * Refuses when the giver could not fund the conversion of `terms` now without
 * the coins of units `except`, by what `giverCoin` would choose: its units and
 * their histories, then, where the wallet can say what it would spend, its
 * coins and the fee. Nothing is reserved, signed or written, so the conversion
 * can still be refused later.
 */
export async function giverCovers(
	wallet: AssetLightningWallet,
	records: tapgarden.OwnedAssetRecord[],
	terms: IAssetConversionTerms,
	except: ReadonlySet<string>
): Promise<void> {
	const units =
		terms.direction === 'to-asset'
			? await giverUnits(wallet, records, terms, '', except)
			: undefined;
	const { anchor } = wallet;
	if (typeof anchor.previewFunding !== 'function') return;
	const internalKey = normalized(await anchor.taprootInternalKey());
	/** The sats of each anchor the units are on. */
	const anchors = new Map<string, bigint>();
	for (const [n, rec] of units?.selected.entries() ?? []) {
		if (anchors.has(rec.anchorOutPoint)) continue;
		const tip = proof.fileLastProof(proof.decodeFile(units!.histories[n]));
		const spent = tip.anchorTx.txOut[tip.inclusionProof.outputIndex];
		anchors.set(rec.anchorOutPoint, (spent ?? no(P.history)).value);
	}
	const assetOutputs = units && !units.change ? 0 : 1;
	const coins = await anchor.previewFunding(
		// The outputs' own keys are not derived yet: any taproot key weighs the same.
		[
			...Array<bigint>(assetOutputs).fill(assetOutputSats(terms)),
			standInSats(terms)
		].map((value) => ({ value, pkScript: bip86Script(internalKey) })),
		[...anchors.values()],
		terms.fees.feeratePerKw / 250,
		{
			nativeWitnessOnly: true,
			maxFee: BigInt(terms.fees.budgets[terms.giver])
		}
	);
	checkCarriesNothing(
		records,
		coins.map((coin) => point(coin.prevOut))
	);
	giverChange(
		terms,
		[
			...[...anchors].map(() => 'p2tr' as const),
			...coins.map((coin) =>
				coinKey(coin.script, coin.internalKey) ? 'p2tr' : 'p2wpkh'
			)
		],
		[...anchors.values(), ...coins.map((coin) => coin.value)].reduce(
			(sum, value) => sum + value,
			0n
		),
		assetOutputs
	);
}

/**
 * The giver's units, coins and fee, run inside the wallet lock after the
 * record was read there. To an asset its units are selected and their
 * histories estimated before any is reserved; then the wallet's own
 * `fundTransfer` picks native witness coins for the fixed outputs and a
 * stand-in paying its taproot key that covers the contribution and the
 * shared input, which the wallet does not see. The change is priced again
 * at the candidate's own weight (`giverChange`).
 */
export async function giverCoin(r: GiverCoinRequest): Promise<GiverCoin> {
	const { wallet, network, terms, tag, held } = r;
	const anchor = wallet.anchor;
	const assets = wallet.stores.assets;
	if (
		typeof anchor.fundTransfer !== 'function' ||
		typeof anchor.releaseFunding !== 'function' ||
		typeof anchor.signTransferInputs !== 'function' ||
		typeof anchor.taprootInternalKey !== 'function' ||
		typeof assets.reserveAssets !== 'function' ||
		typeof assets.releaseAssets !== 'function' ||
		typeof wallet.chain.getTransaction !== 'function'
	)
		no(P.giver);
	// Before any unit is reserved: a wallet that watches no taproot
	// address refuses here.
	const changeKey = normalized(await anchor.taprootInternalKey());
	const o = r.owner === 'initiator' ? 0 : 1;
	const toAsset = r.direction === 'to-asset';
	const issuance = terms.units.issuances[0];
	const fixedSats = assetOutputSats(terms);
	const records = await r.listAssets();
	const template: tapsend.AnchorTemplate = {
		tx: { version: 2, lockTime: 0, txIn: [], txOut: [] },
		inputs: [],
		outputs: []
	};
	const inputs: Proposal['inputs'] = [];
	const outputs: ConversionProposal['outputs'] = [];
	const kinds: ('p2tr' | 'p2wpkh')[] = [];
	let selected: tapgarden.OwnedAssetRecord[] = [];
	let group: string | undefined;
	let inputSats = 0n;
	const fixed = (role: 'asset-change' | 'withdrawal'): void => {
		const key = tapgarden.keyFromRecord(r.anchor).pubKey;
		outputs.push({
			role,
			serial: String((role === 'asset-change' ? 4 : 6) + o),
			sats: String(fixedSats),
			key: hex(key),
			script: hex(ownedScript(r.script)),
			...(role === 'withdrawal' && {
				amounts: [{ assetId: issuance.assetId, amount: issuance.amount }]
			})
		});
		template.tx.txOut.push({ value: fixedSats, pkScript: bip86Script(key) });
		template.outputs.push({
			internalKey: key,
			bip32Derivation: [],
			trBip32Derivation: []
		});
	};
	if (toAsset) {
		const units = await giverUnits(wallet, records, terms, tag, r.quoted).catch(
			// This one was agreed, and those are only quoted.
			() => giverUnits(wallet, records, terms, tag, new Set())
		);
		const { histories } = units;
		({ group, selected } = units);
		const anchors = new Map<string, Proposal['inputs'][number]>();
		for (const [n, rec] of selected.entries()) {
			const tip = proof.fileLastProof(proof.decodeFile(histories[n]));
			if (
				point(proof.proofOutPoint(tip)) !== rec.anchorOutPoint ||
				hex(tip.asset.scriptKey) !== rec.scriptKey ||
				hex(asset.assetId(tip.asset)) !== rec.assetId ||
				hex(asset.encodeAsset(tip.asset)) !== rec.asset ||
				!(await wallet.keys.isLocalKey(
					tapgarden.keyFromRecord(rec.scriptKeyDescriptor!)
				))
			)
				no(P.history);
			const ownership = await lightning.signFundingOwnershipProof(tip, {
				chainParamsHrp: network.hrp,
				signer: wallet.keys,
				scriptKeyDerivation: derivation(rec)
			});
			let input = anchors.get(rec.anchorOutPoint);
			if (!input) {
				input = {
					prevTx: bytes(proof.encodeTx(tip.anchorTx, false)),
					vout: tip.inclusionProof.outputIndex,
					serial: String(1000 + 2 * anchors.size + o),
					assets: []
				};
				anchors.set(rec.anchorOutPoint, input);
				// The template's input, as an opening's: the wallet keeps
				// it and prices it, and never selects it as a coin.
				const spend = tappsbt.fromProofs([tip], network.hrp, 1).inputs[0];
				const key = tapgarden.keyFromRecord(rec.anchorKeyDescriptor!);
				const [bip, tr] = tappsbt.bip32DerivationFromKeyDesc(
					keychain.toPsbtKeyDescriptor(key),
					tappsbt.hdCoinType(network.hrp)
				);
				template.inputs.push({
					prevOut: spend.prevId.outPoint,
					anchor: {
						...spend.anchor,
						internalKey: key.pubKey,
						bip32Derivation: [bip],
						trBip32Derivation: [tr]
					}
				});
				template.tx.txIn.push({
					prevOut: spend.prevId.outPoint,
					sequence: 0xfffffffd,
					signatureScript: Buffer.alloc(0),
					witness: []
				});
				kinds.push('p2tr');
				inputSats += spend.anchor.value;
			}
			input.assets.push({
				proof: bytes(proof.encodeProof(ownership)),
				history: bytes(histories[n])
			});
		}
		inputs.push(...anchors.values());
		if (!(await assets.reserveAssets!(tag, selected, Date.now())))
			no(P.reserved);
		held.reserved = true;
		if (units.change) fixed('asset-change');
	} else fixed('withdrawal');
	template.tx.txOut.push({
		value: standInSats(terms),
		pkScript: bip86Script(changeKey)
	});
	template.outputs.push({
		internalKey: changeKey,
		bip32Derivation: [],
		trBip32Derivation: []
	});
	// From here the wallet may have frozen coins under the tag.
	held.reserved = true;
	const funded = await anchor.fundTransfer(
		template,
		terms.fees.feeratePerKw / 250,
		tag,
		{
			nativeWitnessOnly: true,
			maxFee: BigInt(terms.fees.budgets[terms.giver])
		}
	);
	const psbt = Psbt.fromBase64(funded.psbt);
	const anchored = new Set(template.inputs.map((i) => point(i.prevOut)));
	const coins = funded.template.tx.txIn
		.map((txIn, i) => ({ txIn, i, op: point(txIn.prevOut) }))
		.filter(({ op }) => !anchored.has(op));
	// The wallet protects only the template's anchors.
	checkCarriesNothing(
		records,
		coins.map(({ op }) => op)
	);
	for (const [n, { txIn, i, op }] of coins.entries()) {
		const tx = await wallet.chain.getTransaction!(op.slice(0, 64));
		const spent = proof.txid(tx).equals(txIn.prevOut.hash)
			? tx.txOut[txIn.prevOut.index]
			: undefined;
		if (!spent) return no(P.coin);
		const bip86 = coinKey(spent.pkScript, psbt.data.inputs[i]?.tapInternalKey);
		inputs.push({
			prevTx: bytes(proof.encodeTx(tx, false)),
			vout: txIn.prevOut.index,
			serial: String(3000 + 2 * n + o),
			...(bip86 && { bip86: hex(bip86) }),
			assets: []
		});
		kinds.push(bip86 ? 'p2tr' : 'p2wpkh');
		inputSats += spent.value;
	}
	// The engine's check 4, named here: the wallet would pick the same
	// coin again at every attempt.
	const sizes = inputs.map((i) => unbytes(i.prevTx).length);
	if (
		sizes.some((size) => size > MAX_PREV_TX) ||
		sizes.reduce((a, b) => a + b, 0) > MAX_PREV_TXS
	)
		no(P.large);
	const { paid, changeSats } = giverChange(
		terms,
		kinds,
		inputSats,
		outputs.length
	);
	if (changeSats !== undefined)
		outputs.push({
			role: 'bitcoin',
			serial: String(8 + o),
			sats: String(changeSats),
			script: hex(bip86Script(changeKey)),
			key: hex(changeKey)
		});
	return {
		...(group !== undefined && { group }),
		inputs,
		outputs,
		selected,
		psbt: funded.psbt,
		fee: paid,
		...(changeSats !== undefined && { changeKey: hex(changeKey) })
	};
}
