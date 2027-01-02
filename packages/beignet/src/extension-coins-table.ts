import { conversionFeeSats } from './lightning-conversion-terms';
import type { SponsorStatus } from './lightning-engine';

/*
 * Which coins a primary wants, by nothing but numbers. A switch takes a coin of
 * its own, and so do each channel's way back and the claim of each payment. What
 * an operator pays in is one coin, which can do one of these at a time.
 */

/** What the operator wants coins for: so many asset channels of its wallets, each of so many sats. */
export interface CoinsWish {
	channels: number;
	sats: number;
}
/** The least and the most of each. Ten channels keep a split at 33 coins. */
export const WISHES = {
	channels: [1, 10],
	sats: [100_000, 1_000_000_000]
} as const;
export const isWhole = (
	value: unknown,
	[least, most]: readonly [number, number]
): value is number =>
	Number.isSafeInteger(value) &&
	(value as number) >= least &&
	(value as number) <= most;

/** A free coin, as the table reads it. */
export interface Coin {
	sats: number;
	/** Of P2WPKH: no other pays for the claim of a payment. */
	claims: boolean;
}
export interface Holding<C extends Coin = Coin> {
	coins: readonly C[];
	/** How many more the engine keeps for claims. */
	kept: number;
}
/** One coin made into those that are missing. The last of them has what is left over. */
export interface Split<C extends Coin = Coin> {
	coin: C;
	sats: number[];
	feeSats: number;
}
export interface CoinsTable {
	enoughFor(held: Holding): number;
	/** What one more coin has to have for there to be enough for all, after the splits that follow. */
	missing(held: Holding): number;
	/** The split of the largest coin that makes enough for the most channels, as far as today's fees let it. */
	now<C extends Coin>(held: Holding<C>): Split<C> | undefined;
	/** The same at any fees. */
	later<C extends Coin>(held: Holding<C>): Split<C> | undefined;
}

/** Coins that have to be there, none of them twice. The ways back are among the large ones. */
interface Needs {
	small: number;
	backs: number;
	large: number;
}

/** What a switch takes from a coin beside its fee: an output for units, and the least change. */
export const BESIDE_FEE = 1_546n;
/** What two payments under way take for their claims. */
const FEWEST_SMALL = 4;
/** In sat/vB. Above it only the small coins are made that payments need. */
const HIGH_FEES = 50;
/** Above it nothing is split. */
const HIGHEST_FEES = 200;
/** What splits may cost in 24 hours, in percent of the free bitcoin. */
export const MOST_PERCENT = 3;

export const totalOf = (coins: readonly { sats: number }[]): number =>
	coins.reduce((sum, { sats }) => sum + sats, 0);
const times = (count: number, sats: number): number[] =>
	Array.from({ length: count }, () => sats);
/** Of a transaction that spends one coin, at most. */
const vbytesOf = (outputs: number): number => Math.ceil(78.5 + 31 * outputs);

/** What the wish takes at the rate of now. */
export const tableOf = (
	wish: CoinsWish,
	{
		ratePerVbyte: rate,
		coinSatoshis
	}: Pick<SponsorStatus, 'ratePerVbyte' | 'coinSatoshis'>
): CoinsTable => {
	/** What a switch costs, which the primary's coin pays first. */
	const flat = Number(conversionFeeSats(Math.ceil(250 * rate)));
	const spare = Number(coinSatoshis);
	// It pays for claims until fees are three times as high.
	const small = 3 * spare;
	// Half of a channel comes back at the most, and the reserve is a hundredth of that too.
	const back =
		Math.max(Math.ceil((wish.sats * 100) / 198), flat) + Number(BESIDE_FEE);
	const stand = Math.min(4 * flat, back);
	// At twice the rate it is still two flat fees of a switch, so it can do its work.
	const large = Math.min(2 * flat, back);

	const goals: Needs[] = Array.from({ length: wish.channels }, (_, i) => {
		const backs = wish.channels - i;
		return { small: 2 * backs + 2, backs, large: backs + 1 };
	});
	const least = { small: FEWEST_SMALL, backs: 0, large: 2 };
	const later = [...goals, least];
	const now =
		rate > HIGHEST_FEES
			? []
			: rate > HIGH_FEES
				? [{ ...least, large: 1 }]
				: later;

	/** The sizes of what has to be made beside what is held. */
	const lacking = (needs: Needs, { coins, kept }: Holding): number[] => {
		const count = (from: number, all = coins): number =>
			all.filter(({ sats }) => sats >= from).length;
		const others = coins.filter(({ claims }) => !claims);
		const claims = kept + count(spare) - count(spare, others);
		const backs = Math.max(0, needs.backs - count(back));
		const more = Math.max(0, needs.large - count(large) - backs);
		// A large one is no small one too. Those that pay for no claim are taken
		// for large ones first: any for a way back, and the rest to stand by.
		const taken =
			count(back, others) +
			Math.min(
				needs.large - needs.backs,
				count(large, others) - count(back, others)
			);
		const apart = Math.max(0, needs.large - taken);
		return [
			...times(
				Math.max(0, needs.small - (claims + backs + more - apart)),
				small
			),
			...times(backs, back),
			...times(more, stand)
		];
	};
	const isMet = (needs: Needs, held: Holding): boolean =>
		!lacking(needs, held).length;

	/** Splits the largest coin alone. */
	const splitOf = <C extends Coin>(
		held: Holding<C>,
		wanted: readonly Needs[]
	): Split<C> | undefined => {
		const [coin, ...coins] = [...held.coins].sort((a, b) => b.sats - a.sats);
		for (const needs of wanted) {
			if (!coin || isMet(needs, held)) return undefined;
			const sats = lacking(needs, { ...held, coins });
			const feeSats = Math.ceil(vbytesOf(sats.length) * rate);
			const over = sats.reduce(
				(left, each) => left - each,
				coin.sats - feeSats
			);
			if (over >= 0 && 100 * feeSats <= MOST_PERCENT * totalOf(held.coins)) {
				sats[sats.length - 1] += over;
				return { coin, sats, feeSats };
			}
		}
		return undefined;
	};
	const enoughFor = (held: Holding): number =>
		goals.find((needs) => isMet(needs, held))?.backs ?? 0;

	/** What is held now, and after each split that follows, those too that wait for lower fees. */
	const stagesOf = (held: Holding): Holding[] => {
		const split = splitOf(held, now) ?? splitOf(held, later);
		if (!split) return [held];
		const others = held.coins.filter((coin) => coin !== split.coin);
		const made = split.sats.map((sats) => ({ sats, claims: true }));
		return [held, ...stagesOf({ ...held, coins: [...others, ...made] })];
	};
	/**
	 * Found by trying. The sum of what is lacking is often too little: a coin
	 * that comes before the splits that are due changes which are made.
	 */
	const missing = (held: Holding): number => {
		const stages = stagesOf(held);
		const does = (sats: number): boolean =>
			stages.every((stage) => {
				const coins = [...stage.coins, { sats, claims: true }];
				const last = stagesOf({ ...stage, coins }).pop()!;
				return enoughFor(last) === wish.channels;
			});
		if (does(0)) return 0;
		let low = 0;
		let high = spare;
		while (!does(high)) {
			low = high;
			high *= 2;
		}
		while (high - low > 1) {
			const half = Math.floor((low + high) / 2);
			if (does(half)) high = half;
			else low = half;
		}
		// One that is not split is asked for in the size that a split makes, so
		// that the next rise of the fees does not undo it.
		const made = high === spare ? small : high === large ? stand : high;
		return does(made) ? made : high;
	};
	return {
		enoughFor,
		missing,
		now: (held) => splitOf(held, now),
		later: (held) => splitOf(held, later)
	};
};
