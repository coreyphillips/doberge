import { expect } from 'chai';
import type { Coin, CoinsTable, Holding } from '../src/extension-coins-table';
import type { Wish } from './extension-coins-fixture';

/** The sizes in the documentation, in sats: what is made, and from what on a coin counts as that. */
const sizesOf = (
	{ sats }: Wish,
	rate: number
): Record<'small' | 'spare' | 'back' | 'stand' | 'large', number> => {
	const spare = 370 * rate + 330;
	const back = Math.max(Math.ceil((sats * 100) / 198), 750 * rate) + 1_546;
	return {
		spare,
		small: 3 * spare,
		back,
		stand: Math.min(3_000 * rate, back),
		large: Math.min(1_500 * rate, back)
	};
};

/** Whether every need of so many channels has a coin of its own, by trying: no count of the module's. */
const enough = (
	{ coins, kept }: Holding,
	wish: Wish,
	rate: number,
	channels = wish.channels
): boolean => {
	const { spare, back, large } = sizesOf(wish, rate);
	const times = <T>(count: number, each: T): T[] =>
		Array.from({ length: Math.max(0, count) }, () => each);
	const needs = [
		(coin: Coin): boolean => coin.sats >= large,
		...times(channels, (coin: Coin) => coin.sats >= back),
		...times(
			2 * channels + 2 - kept,
			(coin: Coin) => coin.claims && coin.sats >= spare
		)
	];
	const need = new Map<Coin, number>();
	const place = (which: number, seen: Set<Coin>): boolean =>
		coins.some((coin) => {
			if (seen.has(coin) || !needs[which](coin)) return false;
			seen.add(coin);
			const other = need.get(coin);
			if (other !== undefined && !place(other, seen)) return false;
			need.set(coin, which);
			return true;
		});
	return needs.every((_, which) => place(which, new Set()));
};

describe('the coins that a primary wants, of @doberge/beignet/extension', function () {
	this.timeout(120000);

	let tableOf: typeof import('../src/extension-coins-table').tableOf;
	before(async () => {
		({ tableOf } = await import('../src/extension-coins-table'));
	});
	const at = (wish: Wish, rate: number): CoinsTable =>
		tableOf(wish, {
			ratePerVbyte: rate,
			coinSatoshis: BigInt(370 * rate + 330)
		});

	/** The same numbers at every run, by mulberry32: a generator in plain doubles soon repeats itself. */
	let seed: number;
	beforeEach(() => {
		seed = 20_261_230;
	});
	const int = (least: number, most: number): number => {
		seed = (seed + 0x6d2b79f5) | 0;
		let mixed = Math.imul(seed ^ (seed >>> 15), seed | 1);
		mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
		const share = ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
		return least + Math.floor(share * (most - least + 1));
	};
	interface Case {
		wish: Wish;
		rate: number;
		held: Holding;
	}
	/** Any wish, and any coins, most of them near the sizes that count. */
	const caseAt = (rate: number): Case => {
		const wish = {
			channels: int(1, int(1, 3) === 1 ? 10 : 3),
			sats: int(100, 1_000) * 1_000
		};
		const { spare, small, back, stand, large } = sizesOf(wish, rate);
		const sizes = [
			(): number => int(1, 2 * spare),
			(): number => int(spare, 2 * small),
			(): number => int(large >> 1, 2 * stand),
			(): number => int(back - 1_000, 3 * back),
			(): number => int(1, 10 * back),
			(): number => [spare, small, back, stand, large][int(0, 4)] - int(0, 1)
		];
		return {
			wish,
			rate,
			held: {
				coins: Array.from({ length: int(0, 12) }, () => ({
					sats: sizes[int(0, sizes.length - 1)](),
					claims: int(1, 5) > 1
				})),
				kept: int(1, 4) === 1 ? int(1, 6) : 0
			}
		};
	};
	const plus = ({ coins, kept }: Holding, ...sats: number[]): Holding => ({
		coins: [...coins, ...sats.map((each) => ({ sats: each, claims: true }))],
		kept
	});
	/** What is there after each split that follows, and what was there first. */
	const after = (
		held: Holding,
		next: (held: Holding) => ReturnType<CoinsTable['now']>
	): { held: Holding; fee: number }[] => {
		const stages = [{ held, fee: 0 }];
		for (;;) {
			const { held: last } = stages[stages.length - 1];
			const split = next(last);
			if (!split) return stages;
			const { coin, sats, feeSats } = split;
			expect(last.coins).to.include(coin);
			expect(sats.reduce((sum, each) => sum + each, feeSats)).to.equal(
				coin.sats
			);
			stages.push({
				held: plus(
					{ ...last, coins: last.coins.filter((each) => each !== coin) },
					...sats
				),
				fee: feeSats
			});
			expect(stages.length).to.be.below(30);
		}
	};
	/** With those too that wait for lower fees. */
	const stagesOf = (table: CoinsTable, held: Holding): Holding[] =>
		after(held, (last) => table.now(last) ?? table.later(last)).map(
			(stage) => stage.held
		);
	const lastOf = <T>(all: T[]): T => all[all.length - 1];

	it('are those of the table, and all of them out of one payment', () => {
		const nothing = { coins: [], kept: 0 };
		for (const [channels, sats, rate, needs, rest] of [
			[2, 200_000, 10, 311_234, 30_000],
			[2, 200_000, 20, 411_414, 60_000],
			// From 35 on one to stand by is as large as a way back, and no larger.
			[2, 200_000, 35, 559_241, 102_557],
			[2, 200_000, 50, 664_511, 102_557],
			[10, 200_000, 10, 1_332_570, 30_000],
			[1, 100_000, 10, 133_062, 30_000],
			// The fee of its split is 13,250 sats, and that is 3% of it.
			[1, 100_000, 50, 441_667, 150_405]
		]) {
			const table = at({ channels, sats }, rate);
			expect(table.missing(nothing)).to.equal(needs);
			const { small, back } = sizesOf({ channels, sats }, rate);
			expect(table.now(plus(nothing, needs))!.sats).to.deep.equal([
				...Array.from({ length: 2 * channels + 2 }, () => small),
				...Array.from({ length: channels }, () => back),
				rest
			]);
		}
	});

	it('count as enough for as many channels as each need finds a coin of its own', () => {
		for (let i = 0; i < 3_000; i++) {
			const { wish, rate, held } = caseAt(int(10, 200));
			const channels = at(wish, rate).enoughFor(held);
			const most = [...Array(wish.channels + 1).keys()]
				.reverse()
				.find((each) => !each || enough(held, wish, rate, each));
			expect(channels).to.equal(most);
		}
	});

	it('are missing to the sat: one more coin of just that size makes enough, and one sat less does not', () => {
		const seen = { exact: 0, made: 0 };
		for (let i = 0; i < 3_000; i++) {
			const { wish, rate, held } = caseAt(int(10, 200));
			const table = at(wish, rate);
			const does = (before: Holding, sats: number): boolean => {
				const end = lastOf(stagesOf(table, plus(before, sats)));
				const all = enough(end, wish, rate);
				expect(table.enoughFor(end) === wish.channels).to.equal(all);
				expect(table.missing(end) === 0).to.equal(all);
				return all;
			};
			const stages = stagesOf(table, held);
			const sats = table.missing(held);
			// Whether it comes before the splits that are due, or after some of them.
			if (sats)
				for (const stage of stages) expect(does(stage, sats)).to.be.true;
			const rest = lastOf(stages);
			const left = table.missing(rest);
			if (!left) {
				expect(enough(rest, wish, rate)).to.be.true;
				continue;
			}
			// Above that a small coin can be larger than a way back, and be both.
			if (rate <= 50) {
				expect(left).to.be.at.most(sats);
				expect(does(rest, left + int(1, 3 * left))).to.be.true;
			}
			if (!does(rest, left - 1)) {
				seen.exact++;
				continue;
			}
			// What needs no split is asked for in the size that a split makes, for
			// the next rise of the fees not to undo it. A third of a small coin
			// does, and as little as half of one to stand by.
			seen.made++;
			const { spare, small, stand, large } = sizesOf(wish, rate);
			const counts = [
				[small, spare],
				[stand, large]
			].flatMap(([made, least]) => (made === left ? [least] : []));
			expect(
				counts.some((least) => does(rest, least) && !does(rest, least - 1))
			).to.be.true;
		}
		expect(Math.min(seen.exact, seen.made)).to.be.above(50);
	});

	it('are there once fees are back at 50 sat/vB, where all of it was paid while they were higher', () => {
		const nothing = { coins: [], kept: 0 };
		for (let i = 0; i < 500; i++) {
			const { wish, rate } = caseAt(int(51, 400));
			const high = at(wish, rate);
			const paid = plus(nothing, high.missing(nothing));
			const [small] = after(paid, high.now).slice(-1);
			for (const low of [50, 25, 10])
				expect(
					enough(lastOf(after(small.held, at(wish, low).now)).held, wish, low)
				).to.be.true;
		}
	});

	it('are made with one split for each wallet at the most and one more, and with none after that', () => {
		for (let i = 0; i < 3_000; i++) {
			const { wish, rate, held } = caseAt(int(10, 200));
			const { now } = at(wish, rate);
			const splits = after(held, now).length - 1;
			expect(splits).to.be.at.most(rate > 50 ? 1 : wish.channels + 1);
			if (rate > 200) expect(splits).to.equal(0);
		}
	});

	it('are made one out of one where that one pays for no claim, and nowhere else', () => {
		let seen = 0;
		for (let i = 0; i < 20_000; i++) {
			const { wish, rate, held } = caseAt(int(10, 50));
			const split = at(wish, rate).now(held);
			if (split?.sats.length !== 1) continue;
			expect(split.coin.claims).to.be.false;
			seen++;
		}
		expect(seen).to.be.above(10);
	});

	it('are not split without end by a rate that goes up and down', () => {
		for (let i = 0; i < 2_000; i++) {
			const { wish, held } = caseAt(int(1, 2) === 1 ? 10 : 30);
			const rates = [at(wish, 10), at(wish, 30)];
			let last = held;
			let splits = 0;
			// Three days of blocks, with no limit for a day.
			for (let block = 0; block < 432; block++) {
				const table = rates[block % 2];
				const [, next] = after(last, (each) =>
					each === last ? table.now(each) : undefined
				);
				if (!next) continue;
				// Each split is for a wallet more, or else for the first payments.
				const before = table.enoughFor(last);
				if (before) expect(table.enoughFor(next.held)).to.be.above(before);
				last = next.held;
				splits++;
				expect(block).to.be.below(2 * (wish.channels + 1));
			}
			// No more than a rate that stays would make.
			expect(splits).to.be.at.most(wish.channels + 1);
		}
	});

	it('stay enough until the fees have doubled, without another split', () => {
		for (let rate = 10; rate <= 25; rate++)
			for (const channels of [1, 2, 10]) {
				const wish = { channels, sats: 200_000 };
				const table = at(wish, rate);
				const nothing = { coins: [], kept: 0 };
				const paid = plus(nothing, table.missing(nothing));
				const { held } = lastOf(after(paid, table.now));
				for (let next = 10; next <= 2 * rate; next++) {
					const other = at(wish, next);
					expect(other.now(held)).to.equal(undefined);
					expect(other.enoughFor(held)).to.equal(channels);
					expect(other.missing(held)).to.equal(0);
				}
				expect(at(wish, 2 * rate + 1).enoughFor(held)).to.equal(channels - 1);
			}
	});
});
