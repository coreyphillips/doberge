import { expect } from 'chai';
import type { tapgarden } from 'doberge';
import {
	conversionAmount,
	conversionHistoryFits as fits,
	mostInOneConversion
} from '../src/lightning-conversion-propose';
import { selectAssets } from '../src/lightning-dual-proposal';
import {
	coinsFor,
	historyLengths,
	unitCoins,
	type UnitCoin
} from '../src/lightning-unit-coins';

const KIB = 1024;
/** What a history gains with each conversion or withdrawal. */
const STEP = 4 * KIB;
const coin = (
	units: number | bigint,
	kib = 10,
	outpoint = `${units}/${kib}`
): UnitCoin => ({ outpoint, units: BigInt(units), history: kib * KIB });
const names = (coins: readonly UnitCoin[] | undefined): string[] | undefined =>
	coins?.map(({ outpoint }) => outpoint);
const total = (coins: readonly UnitCoin[]): bigint =>
	coins.reduce((sum, { units }) => sum + units, 0n);
/** Numbers from 0 to 1, the same for the same seed. */
const seeded = (seed: number): (() => number) => {
	let state = seed;
	return () => {
		state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
		return state / 2_147_483_648;
	};
};

describe('the coins that an amount of units is taken from', () => {
	const taken = (coins: UnitCoin[], amount: number): string[] | undefined =>
		names(coinsFor(coins, BigInt(amount), fits));

	it('are one of exactly that amount, whatever its history, and of several the one with the shortest', () => {
		const coins = [
			coin(500, 5),
			coin(100, 900, 'old'),
			coin(100, 800, 'younger'),
			coin(101, 1)
		];
		expect(taken(coins, 100)).to.deep.equal(['younger']);
		expect(taken(coins.slice(0, 2), 100)).to.deep.equal(['old']);
	});

	it('are else the one with the shortest history of those that hold it: of two alike the smaller, then the first', () => {
		expect(taken([coin(900, 7), coin(200, 9), coin(99, 1)], 100)).to.deep.equal(
			['900/7']
		);
		expect(taken([coin(900, 7), coin(200, 7)], 100)).to.deep.equal(['200/7']);
		expect(taken([coin(200, 7, 'b'), coin(200, 7, 'a')], 100)).to.deep.equal([
			'a'
		]);
	});

	it('are several only where none holds it alone: as few as possible, the largest first', () => {
		const coins = [coin(10, 1), coin(60, 50), coin(20, 1), coin(50, 90)];
		expect(taken(coins, 100)).to.deep.equal(['60/50', '50/90']);
		expect(taken(coins, 111)).to.deep.equal(['60/50', '50/90', '20/1']);
		expect(taken(coins, 140)).to.have.length(4);
		expect(taken(coins, 141)).to.equal(undefined);
		expect(taken([], 1)).to.equal(undefined);
	});

	it('leave out one whose history would pass the limit', () => {
		// 3,071 KiB with their margin for all that go whole, half of it with a change.
		expect(taken([coin(100, 3_000), coin(200, 1_500)], 100)).to.deep.equal([
			'100/3000'
		]);
		expect(taken([coin(100, 3_010), coin(200, 1_400)], 100)).to.deep.equal([
			'200/1400'
		]);
		expect(taken([coin(100, 3_010), coin(200, 1_480)], 100)).to.equal(
			undefined
		);
		// Of those joined it is passed over, and the largest itself if need be.
		expect(
			taken([coin(60, 1_000), coin(50, 700), coin(45, 400)], 100)
		).to.deep.equal(['60/1000', '45/400']);
		expect(
			taken([coin(60, 1_400), coin(50, 200), coin(51, 200)], 100)
		).to.deep.equal(['51/200', '50/200']);
	});

	it('are the same in whatever order they are listed', () => {
		const random = seeded(7);
		for (let run = 0; run < 300; run++) {
			const coins = Array.from(
				{ length: 1 + Math.floor(random() * 9) },
				(_, n) =>
					coin(
						1 + Math.floor(random() * 40),
						1 + Math.floor(random() * 3),
						String(n)
					)
			);
			const amount = 1 + Math.floor(random() * 90);
			const mixed = [...coins].sort(() => random() - 0.5);
			expect(taken(mixed, amount)).to.deep.equal(taken(coins, amount));
		}
	});
});

describe('the units a conversion takes, so that a whole coin goes and comes back', () => {
	/** A sale of 100, with 25 beside it at least and 50 at most. */
	const amount = (
		...coins: UnitCoin[]
	): [bigint | undefined, string[] | undefined] => {
		const units = conversionAmount(coins, {
			sale: 100n,
			least: 125n,
			most: 150n
		});
		return [
			units,
			units === undefined ? undefined : names(coinsFor(coins, units, fits))
		];
	};

	it('are all of a coin that leaves enough beside the sale and not too much, the one with the shortest history', () => {
		expect(amount(coin(125))).to.deep.equal([125n, ['125/10']]);
		expect(amount(coin(150))).to.deep.equal([150n, ['150/10']]);
		expect(
			amount(coin(150, 30), coin(140, 20), coin(900, 1), coin(110, 1))
		).to.deep.equal([140n, ['140/20']]);
	});

	it('are else a piece of a larger one, halfway between the least and the most', () => {
		expect(amount(coin(151, 9), coin(900, 8), coin(124, 1))).to.deep.equal([
			137n,
			['900/8']
		]);
		// One whose history is too long to be cut in two is none.
		expect(amount(coin(900, 1_600), coin(110, 9))).to.deep.equal([
			110n,
			['110/9']
		]);
	});

	it('are else all of a coin with less beside the sale', () => {
		expect(amount(coin(124, 9), coin(101, 8), coin(99, 1))).to.deep.equal([
			101n,
			['101/8']
		]);
		expect(amount(coin(100))).to.deep.equal([100n, ['100/10']]);
	});

	it('are else all of the fewest that hold the sale, or a piece of them where they are too much', () => {
		expect(amount(coin(60), coin(50), coin(45))).to.deep.equal([
			110n,
			['60/10', '50/10']
		]);
		expect(amount(coin(99), coin(98), coin(1))).to.deep.equal([
			137n,
			['99/10', '98/10']
		]);
		expect(amount(coin(50), coin(49))).to.deep.equal([undefined, undefined]);
	});

	it('are the sale alone where more than six are joined for it, or where nothing is brought beside it', () => {
		const small = (count: number): UnitCoin[] =>
			Array.from({ length: count }, (_, n) => coin(17, 10, String(n)));
		// Six are 102. With one of them smaller it takes seven.
		expect(amount(...small(6))[0]).to.equal(102n);
		const seven = [...small(5), coin(14, 10, 'x'), coin(13, 10, 'y')];
		const [units, taken] = amount(...seven);
		expect(units).to.equal(100n);
		expect(taken).to.have.length(7);
		const none = { sale: 100n, least: 100n, most: 100n };
		for (const [coins, first] of [
			[[coin(150, 9), coin(120, 8)], '120/8'],
			[[coin(100, 9), coin(120, 8)], '100/9'],
			[[coin(99, 9), coin(98, 8)], '99/9']
		] as const) {
			expect(conversionAmount(coins, none)).to.equal(100n);
			expect(names(coinsFor(coins, 100n, fits))?.[0]).to.equal(first);
		}
		expect(conversionAmount([coin(99)], none)).to.equal(undefined);
	});

	it('name the very coins that were meant, for any coins there are', () => {
		const random = seeded(11);
		const upTo = (most: number): number => 1 + Math.floor(random() * most);
		for (let run = 0; run < 2_000; run++) {
			const coins = Array.from({ length: upTo(8) }, (_, n) =>
				coin(upTo(random() < 0.2 ? 1_000 : 200), upTo(1_900), String(n))
			);
			const sale = BigInt(upTo(200));
			const least = sale + BigInt(upTo(50) - 1);
			const most = least + BigInt(upTo(80) - 1);
			const units = conversionAmount(coins, { sale, least, most });
			const alone = coins.filter(
				(each) => each.units >= sale && fits(each.history, each.units > most)
			);
			if (units === undefined) {
				expect(alone).to.deep.equal([]);
				continue;
			}
			expect(units >= sale && units <= most).to.equal(true);
			const taken = coinsFor(coins, units, fits);
			if (!taken) throw Error('nothing holds the amount');
			// Nothing is joined while one coin holds the sale, and nothing is
			// left over but of coins that hold more than the most.
			if (alone.length) expect(taken).to.have.length(1);
			const change = total(taken) - units;
			expect(change === 0n || total(taken) > most).to.equal(true);
			const whole = alone.filter(
				(each) => each.units >= least && each.units <= most
			);
			if (whole.length) {
				expect(change).to.equal(0n);
				expect(taken[0].history).to.equal(
					Math.min(...whole.map(({ history }) => history))
				);
			}
		}
	});

	it('let histories grow by one proof a step through hundreds of switches, at prices that move', () => {
		let joined = 0;
		let cut = 0;
		let switches = 0;
		for (let seed = 1; seed <= 20; seed++) {
			const random = seeded(seed);
			const channel = 1_000_000;
			let next = 0;
			let rate = 1;
			const add = (units: bigint, history: number): UnitCoin => ({
				outpoint: String(next++),
				units,
				history
			});
			// Three wallets, a piece for each and two to spare.
			let coins = Array.from({ length: 5 }, () => add(1_500_000n, 9 * KIB));
			const out: UnitCoin[] = [];
			for (let step = 0; step < 300; step++) {
				rate = Math.min(1.3, Math.max(0.8, rate * (0.97 + 0.06 * random())));
				const back = out.length === 3 ? out.shift() : undefined;
				if (back) coins.push(add(back.units, back.history + STEP));
				const fill = Math.floor(channel * rate);
				const sale = BigInt(Math.floor(fill * (0.2 + 0.8 * random())));
				const most = BigInt(Math.floor(1.5 * fill));
				const quarter = sale + BigInt(Math.floor(fill / 4));
				const least = quarter < most ? quarter : most;
				const units = conversionAmount(coins, { sale, least, most });
				const taken = units && coinsFor(coins, units, fits);
				if (!units || !taken) throw Error(`nothing to give at step ${step}`);
				const holds = coins.some((each) => each.units >= sale);
				if (holds) expect(taken).to.have.length(1);
				const history = taken.reduce((sum, each) => sum + each.history, STEP);
				if (taken.length === 1)
					expect(history).to.equal(taken[0].history + STEP);
				joined += taken.length > 1 ? 1 : 0;
				coins = coins.filter((each) => !taken.includes(each));
				const change = total(taken) - units;
				if (change) coins.push(add(change, history));
				cut += change ? 1 : 0;
				switches++;
				out.push(add(units, history));
			}
		}
		expect(switches).to.equal(6_000);
		expect(joined / switches).to.be.lessThan(0.02);
		expect(cut / switches).to.be.lessThan(0.05);
	});

	it('are at most the six largest that go together', () => {
		expect(mostInOneConversion([])).to.equal(0n);
		expect(
			mostInOneConversion([5, 1, 9, 7, 3, 8, 2, 6].map((units) => coin(units)))
		).to.equal(9n + 8n + 7n + 6n + 5n + 3n);
		expect(
			mostInOneConversion([coin(9, 2_000), coin(8, 2_000), coin(7, 900)])
		).to.equal(16n);
		expect(mostInOneConversion([coin(9, 3_100)])).to.equal(0n);
	});
});

const ASSET = 'bb'.repeat(32);
const SECOND = 'cc'.repeat(32);
const KEY = { family: 212, index: 0, pubKey: '02' + '05'.repeat(32) };
const record = (
	at: string,
	amount: number,
	over: Partial<tapgarden.OwnedAssetRecord> = {}
): tapgarden.OwnedAssetRecord => ({
	assetId: ASSET,
	scriptKey: '02' + at.repeat(64),
	name: 'units',
	type: 0,
	amount: String(amount),
	asset: '',
	anchorOutPoint: at.repeat(64) + ':0',
	scriptKeyDescriptor: KEY,
	anchorKeyDescriptor: KEY,
	watchOnly: false,
	...over
});
const wanted = (
	amount: number,
	assetId = ASSET
): { assetId: Buffer; amount: bigint } => ({
	assetId: Buffer.from(assetId, 'hex'),
	amount: BigInt(amount)
});
const NOT_ENOUGH = 'Insufficient available assets for opening';

describe('the records an opening, a splice or a conversion spends', () => {
	/** Their proof files by the first digit of the outpoint, in bytes. */
	const lengths: Record<string, number | undefined> = {
		1: 900,
		2: 300,
		3: 600,
		4: undefined
	};
	const history = (each: tapgarden.OwnedAssetRecord): number | undefined =>
		lengths[each.anchorOutPoint[0]];

	it('are all of one coin where one is enough, by its history, and not the first by its outpoint', () => {
		const records = [record('1', 500), record('2', 500), record('3', 100)];
		expect(
			selectAssets(records, [wanted(90)], undefined, 'me', { history })
		).to.deep.equal([records[1]]);
		expect(
			selectAssets(records, [wanted(100)], undefined, 'me', { history })
		).to.deep.equal([records[2]]);
		// Two records on a coin go together, and so do their histories.
		const both = [
			record('2', 60),
			record('2', 60, { scriptKey: '03' + '2'.repeat(64) }),
			record('3', 200)
		];
		lengths[2] = 301;
		expect(
			selectAssets(both, [wanted(90)], undefined, 'me', { history })
		).to.deep.equal([both[2]]);
		lengths[2] = 299;
		expect(
			selectAssets(both, [wanted(90)], undefined, 'me', { history })
		).to.deep.equal(both.slice(0, 2));
		lengths[2] = 300;
	});

	it('pass over a coin that cannot go whole, and any that they are told to leave', () => {
		const good = record('1', 500);
		for (const [name, over] of [
			['holds another asset too', { assetId: SECOND }],
			['holds one of a group', { groupKey: '02' + 'dd'.repeat(32) }],
			['has a record that is spent', { spent: true }],
			['has one spent elsewhere', { spentExternally: true }],
			['has one that is watched', { watchOnly: true }],
			['has one that another plan holds', { reservedBy: 'another' }],
			['has one without a key', { scriptKeyDescriptor: undefined }]
		] as const) {
			const beside = record('2', 5, {
				scriptKey: '03' + '2'.repeat(64),
				...over
			});
			const records = [record('2', 500), beside, good];
			const pick = (from: typeof records): tapgarden.OwnedAssetRecord[] =>
				selectAssets(from, [wanted(90)], undefined, 'me', { history });
			expect(pick(records), name).to.deep.equal([good]);
			expect(() => pick(records.slice(0, 2)), name).to.throw(NOT_ENOUGH);
		}
		const mine = record('2', 500, { reservedBy: 'me' });
		expect(
			selectAssets([good, mine], [wanted(90)], undefined, 'me', { history })
		).to.deep.equal([mine]);
		// One whose history does not read, unless nobody asks for it.
		const blind = record('4', 500);
		expect(
			selectAssets([blind, good], [wanted(90)], undefined, 'me', { history })
		).to.deep.equal([good]);
		expect(selectAssets([blind], [wanted(90)], undefined, 'me')).to.deep.equal([
			blind
		]);
		const two = record('2', 500);
		expect(
			selectAssets([good, two], [wanted(90)], undefined, 'me', {
				history,
				except: new Set([two.anchorOutPoint])
			})
		).to.deep.equal([good]);
	});

	it('count what a coin taken for one asset holds of the next', () => {
		const shared = [
			record('1', 50),
			record('1', 70, { assetId: SECOND, scriptKey: '03' + '1'.repeat(64) })
		];
		const other = record('2', 30, { assetId: SECOND });
		const pick = (second: number): tapgarden.OwnedAssetRecord[] =>
			selectAssets(
				[...shared, other],
				[wanted(50), wanted(second, SECOND)],
				undefined,
				'me',
				{ history }
			);
		expect(pick(70)).to.deep.equal(shared);
		expect(pick(71)).to.deep.equal([...shared, other]);
		expect(() => pick(101)).to.throw(NOT_ENOUGH);
	});

	it('are found by a conversion as coins, with the length of all that is on them', () => {
		const records = [
			record('1', 50),
			record('1', 7, { scriptKey: '03' + '1'.repeat(64) }),
			record('2', 5),
			record('3', 9, { reservedBy: 'another' }),
			record('4', 500)
		];
		expect(unitCoins(records, ASSET, 'me', { history })).to.deep.equal([
			{ outpoint: '1'.repeat(64) + ':0', units: 57n, history: 1_800 },
			{ outpoint: '2'.repeat(64) + ':0', units: 5n, history: 300 }
		]);
	});
});

describe('the length of a history', () => {
	it('is read once while its coin is listed, and anew when it is back', async () => {
		const reads: string[] = [];
		const files: Record<string, number | undefined> = { 1: 10, 2: 20 };
		const proofs = {
			getProofFile: async (
				_asset: string,
				_script: string,
				outpoint: string
			): Promise<Buffer | undefined> => {
				reads.push(outpoint[0]);
				const length = files[outpoint[0]];
				if (length === 0) throw Error('no file');
				return length === undefined ? undefined : Buffer.alloc(length);
			}
		} as unknown as tapgarden.ProofStore;
		const one = record('1', 5);
		const two = record('2', 5);
		const look = async (
			...records: tapgarden.OwnedAssetRecord[]
		): Promise<(number | undefined)[]> => {
			const lengths = await historyLengths(proofs, records, [ASSET]);
			return records.map(lengths);
		};
		expect(await look(one, two)).to.deep.equal([10, 20]);
		expect(await look(one, two)).to.deep.equal([10, 20]);
		expect(reads.splice(0)).to.deep.equal(['1', '2']);
		// Out of the chain, then back in another block.
		expect(await look(one, { ...two, spentExternally: true })).to.deep.equal([
			10,
			undefined
		]);
		files[2] = 22;
		expect(await look(one, two)).to.deep.equal([10, 22]);
		expect(reads.splice(0)).to.deep.equal(['2']);
		expect(await look(two)).to.deep.equal([22]);
		expect(await look(one, two)).to.deep.equal([10, 22]);
		expect(reads.splice(0)).to.deep.equal(['1']);
		// What does not read is asked for again, and stops no other.
		const three = record('3', 5);
		expect(await look(three, one)).to.deep.equal([undefined, 10]);
		files[3] = 0;
		expect(await look(three, one)).to.deep.equal([undefined, 10]);
		files[3] = 30;
		expect(await look(three, one)).to.deep.equal([30, 10]);
		expect(reads.splice(0)).to.deep.equal(['3', '3', '3']);
		// Of another asset none is read.
		await look(record('5', 5, { assetId: SECOND }));
		expect(reads).to.deep.equal([]);
	});
});
