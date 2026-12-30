import type { tapgarden } from 'doberge';

type AssetRecord = tapgarden.OwnedAssetRecord;

/** An output on chain with units that can be spent, and how long the proof files of all that is on it are together. */
export interface UnitCoin {
	outpoint: string;
	units: bigint;
	history: number;
}

/** Whether proof files of `history` fit where they go. With a `change` they go there twice. */
export type HistoryFits = (history: number, change: boolean) => boolean;

/** What a choice of coins goes by beside the wallet's records. */
export interface CoinChoice {
	/** The length of a record's proof file. A coin with one that does not read is passed over. */
	history?: (record: AssetRecord) => number | undefined;
	fits?: HistoryFits;
	/** The outpoints of coins to leave alone. */
	except?: ReadonlySet<string>;
}

const compare = (a: bigint, b: bigint): number => (a < b ? -1 : a > b ? 1 : 0);
/** The shortest history first: every spend carries all of it on. */
export const byHistory = (a: UnitCoin, b: UnitCoin): number =>
	a.history - b.history ||
	compare(a.units, b.units) ||
	a.outpoint.localeCompare(b.outpoint);
const largestFirst = (a: UnitCoin, b: UnitCoin): number =>
	compare(b.units, a.units) || byHistory(a, b);
export const unitsOn = (coins: readonly UnitCoin[]): bigint =>
	coins.reduce((sum, { units }) => sum + units, 0n);

/**
 * As few of `coins` as hold `amount`, the largest first. One whose history
 * no longer fits beside the others is passed over, and where that leaves too
 * few units it is tried without the largest.
 */
export const fewestCoins = (
	coins: readonly UnitCoin[],
	amount: bigint,
	fits: (history: number, units: bigint) => boolean
): UnitCoin[] | undefined => {
	const left = [...coins].sort(largestFirst);
	for (let all = unitsOn(left); all >= amount && left.length;) {
		const picked: UnitCoin[] = [];
		let units = 0n;
		let history = 0;
		for (const coin of left) {
			if (!fits(history + coin.history, units + coin.units)) continue;
			picked.push(coin);
			units += coin.units;
			history += coin.history;
			if (units >= amount) return picked;
		}
		all -= left.shift()!.units;
	}
	return undefined;
};

/**
 * The coins that `amount` units are taken from: one of exactly that amount,
 * else the one with the shortest history that holds it, else as few as
 * possible. The same coins give the same choice, in whatever order they come.
 */
export const coinsFor = (
	coins: readonly UnitCoin[],
	amount: bigint,
	fits: HistoryFits = () => true
): UnitCoin[] | undefined => {
	const sorted = [...coins].sort(byHistory);
	const one =
		sorted.find((coin) => coin.units === amount && fits(coin.history, false)) ??
		sorted.find((coin) => coin.units > amount && fits(coin.history, true));
	return one
		? [one]
		: fewestCoins(coins, amount, (history, units) =>
				fits(history, units > amount)
			);
};

/** What a coin that can be spent whole holds of each asset. */
export interface FreeCoin {
	outpoint: string;
	history: number;
	units: Map<string, bigint>;
}

/**
 * The coins that a spend tagged `owner` can take whole: those with nothing
 * on them but units of `assets` that are here, unspent and nobody else's.
 * One with units whose proof the network takes no more (`refused`) is none.
 */
export const freeCoins = (
	records: readonly AssetRecord[],
	assets: ReadonlySet<string>,
	groupKey: string | undefined,
	owner: string,
	{ history = (): number => 0, except }: CoinChoice = {}
): FreeCoin[] => {
	const coins = new Map<string, FreeCoin>();
	const barred = new Set(except);
	for (const record of records) {
		const { anchorOutPoint: outpoint, assetId } = record;
		const length =
			!record.spent &&
			!record.spentExternally &&
			!record.refused &&
			!record.watchOnly &&
			record.anchorKeyDescriptor &&
			record.scriptKeyDescriptor &&
			(!record.reservedBy || record.reservedBy === owner) &&
			assets.has(assetId) &&
			record.groupKey === groupKey
				? history(record)
				: undefined;
		if (length === undefined) {
			barred.add(outpoint);
			continue;
		}
		const coin = coins.get(outpoint) ?? {
			outpoint,
			history: 0,
			units: new Map()
		};
		coin.history += length;
		coin.units.set(
			assetId,
			(coin.units.get(assetId) ?? 0n) + BigInt(record.amount)
		);
		coins.set(outpoint, coin);
	}
	return [...coins.values()].filter(({ outpoint }) => !barred.has(outpoint));
};

/** The coins of one asset that a spend tagged `owner` can take. */
export const unitCoins = (
	records: readonly AssetRecord[],
	assetId: string,
	owner: string,
	choice?: CoinChoice
): UnitCoin[] =>
	freeCoins(
		records,
		new Set([assetId]),
		records.find((record) => record.assetId === assetId)?.groupKey,
		owner,
		choice
	).map(({ outpoint, history, units }) => ({
		outpoint,
		history,
		units: units.get(assetId)!
	}));

/** By wallet, the length of each proof file that was read. */
const known = new WeakMap<object, Map<string, number>>();
const nameOf = (record: AssetRecord): string =>
	`${record.anchorOutPoint}/${record.assetId}/${record.scriptKey}`;

/** The length of a record's proof file as far as `historyLengths` has read it. */
export const knownHistory =
	(proofs: object) =>
	(record: AssetRecord): number | undefined =>
		known.get(proofs)?.get(nameOf(record));

/**
 * How long the proof files of the unspent `records` of `assets` are. Each is
 * read once and its length kept while the wallet lists the coin as unspent:
 * one that a reorganization took out of the chain is read anew when it is
 * back. `records` are all of the wallet's. What it answers also knows what
 * is read later.
 */
export const historyLengths = async (
	proofs: Pick<tapgarden.ProofStore, 'getProofFile'>,
	records: readonly AssetRecord[],
	assets: readonly string[]
): Promise<(record: AssetRecord) => number | undefined> => {
	const lengths = known.get(proofs) ?? new Map<string, number>();
	known.set(proofs, lengths);
	const listed = records.filter(
		(record) => !record.spent && !record.spentExternally
	);
	const names = new Set(listed.map(nameOf));
	for (const name of lengths.keys()) if (!names.has(name)) lengths.delete(name);
	for (const record of listed) {
		if (!assets.includes(record.assetId) || lengths.has(nameOf(record)))
			continue;
		const file = await proofs
			.getProofFile(record.assetId, record.scriptKey, record.anchorOutPoint)
			.catch(() => undefined);
		if (file) lengths.set(nameOf(record), file.length);
	}
	return knownHistory(proofs);
};
