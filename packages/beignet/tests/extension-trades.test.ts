import { expect } from 'chai';
import { lightning, rfq } from 'doberge';
import { Trades, type Direction } from '../src/extension-trades';
import {
	conversionTermsDigest,
	conversionTermsOf
} from '../src/lightning-conversion-terms';
import {
	conversionAttemptKey,
	conversionRevertKey
} from '../src/lightning-dual-conversion-store';
import { hex } from '../src/lightning-dual-funding-data';
import type { LightningStoreBackend } from '../src/lightning-store';
import { engineFits, newSqliteRows, viewOf } from './extension-harness';
import {
	ASSET,
	CHANNEL,
	conversionAccepted,
	conversionSide,
	NOW,
	ownedRecords,
	TAKER,
	TAKER_HEX,
	termsContext,
	type ConversionSide,
	type KeptIn
} from './lightning-conversion-fixture';
import {
	COINS,
	ctxOf,
	retained,
	sign,
	type Retained
} from './lightning-conversion-signing';
import { staged, type Staged } from './lightning-conversion-staging';

const A = ASSET.toString('hex');
const B = 'b2'.repeat(32);
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** Of the fixtures' clock, which counts seconds. */
const START = Number(NOW) * 1000;
const FIRST = '1970-01-01';
const SECOND = '1970-01-02';
const dayKey = (date: string): string => `app/1/day/${date}`;
const STOPPED = 'app/1/stopped';

const decodedAccept = ({ accept }: lightning.StoredQuote): rfq.QuoteAccept =>
	rfq.decodeAccept(Buffer.from(accept, 'hex'));
/** The text of a refusal. */
const rejected = async (work: Promise<unknown>): Promise<string> => {
	try {
		await work;
	} catch (error) {
		return (error as Error).message;
	}
	throw new Error('it was not refused');
};

describe('the trades of a primary', function () {
	this.timeout(60000);

	/** The rows of the module. A write under a prefix in `broken` fails, as on a full disk. */
	let rows: LightningStoreBackend;
	let broken: string[];
	/** The clock of the machine, and the steady one that nobody can set. */
	let clock: { ms: number; steady: number };
	let trades: Trades;
	let book: lightning.QuoteBook;
	/** How long a quote may be good here, in seconds: over a midnight, and another. */
	const LONGEST = 172_800;
	/** Whether the network limits what the wallets hold. */
	let limited: boolean;
	/** The module starts, over the rows there are. */
	const start = (): void => {
		trades = new Trades(rows, () => clock.ms, LONGEST, limited);
		book = new lightning.QuoteBook(trades.counted(), {
			now: () => BigInt(Math.floor(trades.clock() / 1000))
		});
	};
	beforeEach(() => {
		const view = viewOf(newSqliteRows());
		const checked = (key: string): void => {
			if (broken.some((prefix) => key.startsWith(prefix)))
				throw new Error('the disk is full');
		};
		rows = {
			...view,
			set: (key, value): void => {
				checked(key);
				view.set(key, value);
			},
			delete: (key): void => {
				checked(key);
				view.delete(key);
			}
		};
		broken = [];
		limited = false;
		clock = { ms: START, steady: 0 };
		performance.now = (): number => clock.steady;
		start();
	});
	afterEach(() => {
		delete (performance as { now?: unknown }).now;
	});

	const today = (): Record<string, Record<Direction, bigint>> =>
		Object.fromEntries(trades.today());
	/**
	 * A quote for at most 1,000 units, one a satoshi, that lives for as long as
	 * one may: one to be paid in units, which the primary sells, or one to pay
	 * with them.
	 */
	const quote = (
		seed: number,
		direction: Direction,
		origin: lightning.QuoteOrigin = 'local',
		{ assetId = ASSET, seconds = LONGEST } = {}
	): lightning.StoredQuote =>
		book.put(
			conversionAccepted(TAKER, {
				plain: true,
				toAsset: direction === 'out',
				seed,
				asset: { assetId },
				fill: direction === 'out' ? 1_000n : 1_000_000n,
				expiry: BigInt(Math.floor(clock.ms / 1000) + seconds)
			}),
			origin
		);
	const idOf = (seed: number): Buffer => Buffer.alloc(32, seed);
	const reserve = (seed: number, circuit: string, units: number): unknown =>
		book.reserve(TAKER, idOf(seed), {
			circuit,
			paymentHash: 'd1'.repeat(32),
			assetAmount: String(units),
			milliSatoshi: String(units * 1000)
		});
	const settle = (seed: number, circuit: string): unknown =>
		book.resolve(TAKER, idOf(seed), circuit, 'settled');
	const fail = (seed: number, circuit: string): unknown =>
		book.resolve(TAKER, idOf(seed), circuit, 'failed');
	const stateOf = (seed: number): string[] =>
		book.get(TAKER, idOf(seed))!.reservations.map(({ state }) => state);

	describe('by payments', () => {
		it('are the units of each one that settled, by asset and direction, and once', () => {
			quote(1, 'out');
			quote(2, 'in');
			quote(3, 'out', 'local', { assetId: Buffer.from(B, 'hex') });
			reserve(1, 'x', 600);
			reserve(2, 'x', 250);
			reserve(3, 'x', 7);
			expect(today()).to.deep.equal({});
			expect(trades.underWay()).to.deep.equal([
				{ assetId: A, direction: 'out', units: 600n, msat: 600_000n },
				{ assetId: A, direction: 'in', units: 250n, msat: 250_000n },
				{ assetId: B, direction: 'out', units: 7n, msat: 7_000n }
			]);
			settle(1, 'x');
			settle(2, 'x');
			settle(3, 'x');
			const moved = { [A]: { out: 600n, in: 250n }, [B]: { out: 7n, in: 0n } };
			expect(today()).to.deep.equal(moved);
			expect(trades.underWay()).to.deep.equal([]);
			// The host says it again, before and after a restart.
			settle(1, 'x');
			start();
			settle(1, 'x');
			expect(today()).to.deep.equal(moved);
			quote(4, 'out');
			reserve(4, 'x', 100);
			settle(4, 'x');
			expect(today()[A]).to.deep.equal({ out: 700n, in: 250n });
		});

		it('are counted on the day that each part settles', () => {
			clock.ms = DAY_MS - 60_000;
			quote(1, 'out');
			reserve(1, 'one', 300);
			reserve(1, 'two', 500);
			clock.ms = DAY_MS - 1;
			settle(1, 'one');
			expect([trades.date(), today()[A]]).to.deep.equal([
				FIRST,
				{ out: 300n, in: 0n }
			]);
			clock.ms = DAY_MS;
			expect([trades.date(), today()]).to.deep.equal([SECOND, {}]);
			settle(1, 'two');
			expect(today()[A]).to.deep.equal({ out: 500n, in: 0n });
		});

		it('are on the day that the clock shows, where it jumps over midnight, and none is lost', () => {
			let seed = 0;
			/** The clock shows this time, and so many units are sold then. */
			const sell = (ms: number, units: number): void => {
				clock.ms = ms;
				quote(++seed, 'out');
				reserve(seed, 'x', units);
				settle(seed, 'x');
			};
			sell(DAY_MS - HOUR_MS, 600);
			// Hours ahead, then back to the time it is, as on a machine that
			// starts with a wrong clock and is told the right one.
			sell(DAY_MS + HOUR_MS, 900);
			sell(DAY_MS - HOUR_MS, 100);
			expect([trades.date(), today()[A].out]).to.deep.equal([FIRST, 700n]);
			// The same the other way round, over a restart.
			start();
			sell(DAY_MS + 2 * HOUR_MS, 50);
			expect([trades.date(), today()[A].out]).to.deep.equal([SECOND, 950n]);
			start();
			sell(DAY_MS - HOUR_MS, 1);
			expect(today()[A].out).to.equal(701n);
			sell(DAY_MS + 3 * HOUR_MS, 1);
			expect(today()[A].out).to.equal(951n);
		});

		it('are on the day in which they settle, where the clock jumps while they are under way', () => {
			quote(1, 'out');
			reserve(1, 'one', 300);
			reserve(1, 'two', 500);
			clock.ms = DAY_MS + HOUR_MS;
			settle(1, 'one');
			clock.ms = START;
			settle(1, 'two');
			expect(today()[A].out).to.equal(500n);
			clock.ms = DAY_MS;
			expect(today()[A].out).to.equal(300n);
		});

		it('are none of those that failed, nor of those this node made itself', () => {
			quote(1, 'out');
			reserve(1, 'x', 600);
			fail(1, 'x');
			quote(2, 'out');
			reserve(2, 'x', 500);
			book.releaseUnadmitted(TAKER, idOf(2), 'x', 'd1'.repeat(32));
			quote(3, 'out', 'peer');
			reserve(3, 'x', 100);
			expect(trades.underWay()).to.deep.equal([]);
			settle(3, 'x');
			expect(rows.list('app/')).to.deep.equal([]);
		});

		it('are counted in the write that ends them, or neither is kept', () => {
			quote(1, 'out');
			reserve(1, 'x', 600);
			for (const place of ['app/1/day/', 'ln/tap/quotes/']) {
				broken = [place];
				expect(() => settle(1, 'x'), place).to.throw();
				expect(today(), place).to.deep.equal({});
				expect(stateOf(1), place).to.deep.equal(['reserved']);
			}
			broken = [];
			start();
			settle(1, 'x');
			expect(today()[A].out).to.equal(600n);
		});

		it('end all the same on a day whose count does not read, which is left as it is', () => {
			for (const [n, row] of [
				'',
				'{',
				'null',
				'{"version":2,"paid":{},"switched":{}}',
				'{"version":1}',
				`{"version":1,"paid":{"${A}":{"out":"-5","in":"0"}},"switched":{}}`,
				`{"version":1,"paid":{"${A}":{"out":"5"}},"switched":{}}`,
				`{"version":1,"paid":{},"switched":{"x":{"assetId":"${A}","direction":"out"}}}`
			].entries()) {
				clock.ms = START;
				rows.set(dayKey(FIRST), row);
				expect(() => trades.today(), row).to.throw();
				quote(n + 1, 'out');
				reserve(n + 1, 'one', 100);
				reserve(n + 1, 'two', 1);
				settle(n + 1, 'one');
				expect(stateOf(n + 1), row).to.deep.equal(['settled', 'reserved']);
				expect(rows.get(dayKey(FIRST))).to.equal(row);
				// The next day has a count of its own.
				clock.ms = DAY_MS;
				settle(n + 1, 'two');
				expect(today()[A].out).to.equal(BigInt(n + 1));
			}
		});
	});

	describe('the quotes they are made under', () => {
		const MINUTES = 600_000;
		/** One that is good for ten minutes. */
		const short = (seed: number): unknown =>
			quote(seed, 'out', 'local', { seconds: MINUTES / 1000 });

		it('end for good: none lives again when the clock is set back', () => {
			for (const [n, back] of [
				...[1, 999, 1_000, 1_001, MINUTES - 1, MINUTES],
				...[MINUTES + 1, 5 * HOUR_MS]
			].entries()) {
				clock.ms = START + 10 * HOUR_MS;
				short(n + 1);
				clock.ms += MINUTES - 1;
				reserve(n + 1, 'x', 1);
				clock.ms += 1;
				expect(() => reserve(n + 1, 'y', 1), String(back)).to.throw(
					'quote expired'
				);
				clock.ms -= back;
				for (let i = 0; i < 2; i++) {
					expect(() => reserve(n + 1, 'y', 1), String(back)).to.throw();
					clock.ms += 1;
				}
			}
		});

		it('are good for no longer than they were given for, when the clock was ahead', () => {
			clock.ms += 3 * HOUR_MS;
			short(1);
			clock.ms -= 3 * HOUR_MS;
			expect(() => reserve(1, 'x', 100)).to.throw('has ended');
			clock.ms += 3 * HOUR_MS;
			expect(() => reserve(1, 'x', 100)).to.throw('not found');
		});

		it('are not given for longer than one may be good, as where the clock is set back while the host prices it', () => {
			expect(() => quote(1, 'out', 'local', { seconds: LONGEST + 1 })).to.throw(
				'was set back'
			);
			expect(book.list()).to.deep.equal([]);
			quote(1, 'out');
			// Another node says how long its own are good.
			quote(2, 'out', 'peer', { seconds: LONGEST + 1 });
		});

		it('are over also when the clock was set back while nobody looked at it', () => {
			for (const [n, [back, ends]] of (
				[
					[1_000, false],
					[1_001, true],
					[MINUTES / 2, true]
				] as const
			).entries()) {
				short(n + 1);
				clock.steady += MINUTES / 2;
				clock.ms += MINUTES / 2 - back;
				const taken = (): unknown => reserve(n + 1, 'x', 1);
				if (ends) expect(taken, String(back)).to.throw('has ended');
				else taken();
			}
		});

		it('live on through a step back of up to a second, which the clock waits out', () => {
			quote(1, 'out');
			clock.ms += 5_000;
			reserve(1, 'one', 100);
			clock.ms -= 1_000;
			expect(trades.clock()).to.equal(START + 5_000);
			reserve(1, 'two', 100);
			clock.ms += 1_500;
			expect(trades.clock()).to.equal(START + 5_500);
			clock.ms -= 1_001;
			expect(trades.clock()).to.equal(START + 4_499);
			expect(() => reserve(1, 'three', 100)).to.throw();
		});

		it('are over with the run that gave them, and what was taken under them goes on', () => {
			quote(1, 'out');
			reserve(1, 'one', 100);
			quote(2, 'in');
			quote(3, 'out', 'peer');
			start();
			expect(() => reserve(1, 'two', 100)).to.throw('quote is spent');
			expect(() => reserve(2, 'x', 100)).to.throw('not found');
			// The host says it again, as it does after a start.
			reserve(1, 'one', 100);
			settle(1, 'one');
			expect(today()[A].out).to.equal(100n);
			// Those that this node was given are no matter of its limits.
			reserve(3, 'x', 100);
		});

		it('hold no room once they are over, and are asked for anew', () => {
			quote(1, 'out');
			quote(2, 'in');
			quote(3, 'out');
			reserve(3, 'x', 100);
			fail(3, 'x');
			start();
			// The one that a payment went by keeps its place until its time is over.
			expect(book.list().map(({ id, spent }) => [id, spent])).to.deep.equal([
				[idOf(3).toString('hex'), true]
			]);
			quote(1, 'in');
			reserve(1, 'x', 100);
		});

		it('are over also where they cannot be taken out of the book, which holds nothing else up', () => {
			quote(1, 'out');
			quote(2, 'out');
			quote(3, 'out', 'peer');
			start();
			const [first, second] = [1, 2].map(
				(n) => `ln/tap/quotes/${TAKER_HEX}/${`0${n}`.repeat(32)}`
			);
			broken = [first];
			rows.set(second, '{');
			reserve(3, 'x', 100);
			expect(rows.get(first)).not.to.equal(null);
			expect(rows.get(second)).to.equal('{');
			expect(() => reserve(1, 'x', 100)).to.throw('has ended');
		});

		it('are what holds room now: those that are good, by all that they may take, and what goes on under one that is over', () => {
			const all = (): unknown[] =>
				trades
					.quoted()
					.filter(({ units }) => units)
					.map(({ assetId, direction, units }) => [assetId, direction, units]);
			quote(1, 'out');
			quote(2, 'in', 'local', { seconds: 600 });
			quote(3, 'out', 'peer');
			reserve(1, 'one', 100);
			expect(all()).to.deep.equal([
				[A, 'out', 1_000n],
				[A, 'in', 1_000n]
			]);
			clock.ms += 600_000;
			expect(all()).to.deep.equal([[A, 'out', 1_000n]]);
			settle(1, 'one');
			expect(all()).to.deep.equal([]);
			quote(4, 'out');
			quote(5, 'in');
			reserve(5, 'five', 70);
			trades.stop();
			expect(all()).to.deep.equal([[A, 'in', 1_000n]]);
			fail(5, 'five');
			expect(all()).to.deep.equal([]);
		});

		it('are ended in a write that is kept, or once more in the next', () => {
			quote(1, 'out');
			start();
			expect(() =>
				trades.counted().transaction(() => {
					throw new Error('the host gave up');
				})
			).to.throw('the host gave up');
			expect(rows.list('ln/tap/quotes/').length).to.equal(1);
			expect(book.list()).to.deep.equal([]);
			expect(rows.list('ln/tap/quotes/')).to.deep.equal([]);
		});
	});

	describe('a stop', () => {
		it('refuses what would begin, and nothing that has begun', () => {
			quote(1, 'out');
			reserve(1, 'one', 100);
			quote(2, 'in');
			quote(3, 'out', 'peer');
			expect(trades.stoppedAt()).to.equal(null);
			trades.stop();
			// Another module over the same rows, as after a restart.
			for (let i = 0; i < 2; i++) {
				expect(trades.stoppedAt()).to.equal(START);
				expect(() => quote(4 + i, 'out')).to.throw('The primary is stopped');
				expect(() => quote(4 + i, 'in')).to.throw('The primary is stopped');
				expect(() => reserve(2, 'x', 100)).to.throw('not found');
				expect(() => reserve(1, 'two', 100)).to.throw('quote is spent');
				start();
			}
			expect(stateOf(1)).to.deep.equal(['reserved']);
			// The host may say again what it said before.
			reserve(1, 'one', 100);
			settle(1, 'one');
			expect(today()[A].out).to.equal(100n);
			// It is no matter of what this node buys for itself.
			reserve(3, 'x', 100);
			quote(6, 'out', 'peer');
		});

		it('keeps the time of the first, and is one also when that does not read', () => {
			trades.stop();
			clock.ms += 5_000;
			trades.stop();
			expect(trades.stoppedAt()).to.equal(START);
			for (const row of ['', 'x', '{}']) {
				rows.set(STOPPED, row);
				expect(trades.stoppedAt(), row).to.equal(0);
				expect(() => quote(1, 'out')).to.throw('The primary is stopped');
			}
		});

		it('ends the quotes from before it for good, and none that comes after it', () => {
			quote(1, 'out');
			reserve(1, 'one', 100);
			quote(2, 'in');
			quote(3, 'out', 'peer');
			trades.stop();
			trades.resume();
			expect(trades.stoppedAt()).to.equal(null);
			expect(() => reserve(1, 'two', 100)).to.throw('quote is spent');
			expect(() => reserve(2, 'x', 100)).to.throw('not found');
			reserve(3, 'x', 100);
			settle(1, 'one');
			expect(today()[A].out).to.equal(100n);
			quote(4, 'out');
			reserve(4, 'x', 100);
		});

		it('is none, or goes on, where that cannot be written', () => {
			broken = [STOPPED];
			expect(() => trades.stop()).to.throw('the disk is full');
			expect(trades.stoppedAt()).to.equal(null);
			broken = [];
			trades.stop();
			broken = [STOPPED];
			expect(() => trades.resume()).to.throw('the disk is full');
			expect(trades.stoppedAt()).to.equal(START);
		});

		it('that is lifted where there was none ends nothing', () => {
			quote(1, 'out');
			trades.resume();
			reserve(1, 'x', 100);
		});
	});

	describe('by switches', () => {
		before(function () {
			if (!engineFits()) this.skip();
		});
		/** The giver of a switch keeps its records as the host of a primary does, also after a restart. */
		const keptIn: KeptIn = (given) => {
			const kept: lightning.LightningStore = {
				transaction: (operation) => trades.counted().transaction(operation)
			};
			given.transaction((from) =>
				kept.transaction((tx) => {
					for (const key of from.keys('')) tx.put(key, from.get(key)!);
				})
			);
			return kept;
		};
		const agreed = async (
			options: Parameters<typeof retained>[0] = { toAsset: true }
		): Promise<Retained> => {
			const x = await retained({ ...options, giverStore: keptIn }, COINS);
			expect(today()).to.deep.equal({});
			return x;
		};
		/** What the day counts of the one asset there is. */
		const count = (): Record<Direction, bigint> | undefined => {
			const all = Object.values(today());
			expect(all.length).to.be.lessThan(2);
			return all[0];
		};
		const stateOfSwitch = ({ w }: Retained): string =>
			JSON.parse(rows.get(`ln/${conversionAttemptKey(hex(w.attempt))}`)!).state;

		// At 1,000 sats a unit, over a channel of 1,000,000 sats. The primary
		// brings 10 units of its own to the switch where it is the opener.
		for (const [takerRole, toAsset, room, units, whole] of [
			['opener', true, undefined, '579', '579'],
			['acceptor', true, 10n, '380', '390'],
			['opener', false, undefined, '410', '660'],
			['acceptor', false, undefined, '250', '660']
		] as const)
			it(`are the ${units} units that the wallet ${toAsset ? 'gets' : 'gives'}, of ${whole} in the channel, from the signature on`, async () => {
				const x = await agreed({ toAsset, takerRole, room });
				await sign(x.giver);
				const moved = toAsset
					? { out: BigInt(units), in: 0n }
					: { out: 0n, in: BigInt(units) };
				const [{ assetId, amount }] = x.w.terms.units.issuances;
				expect(amount).to.equal(whole);
				expect(today()).to.deep.equal({ [assetId]: moved });
				// The engine asks for the signature again, also after a restart.
				await sign(x.giver);
				start();
				expect(count()).to.deep.equal(moved);
			});

		it('are counted in the write that signs them, or neither is kept', async () => {
			const x = await agreed();
			for (const place of ['app/1/day/', `ln/${conversionAttemptKey('')}`]) {
				broken = [place];
				await rejected(sign(x.giver));
				expect(stateOfSwitch(x), place).to.equal('retained');
				expect(today(), place).to.deep.equal({});
			}
			broken = [];
			await sign(x.giver);
			expect(count()).to.deep.equal({ out: 579n, in: 0n });
		});

		it('are none any more when the switch is given up, on the day that counts them', async () => {
			const x = await agreed();
			await sign(x.giver);
			const [{ peer, id }] = x.w.giver.book.list();
			x.w.giver.host.noteCoins(ctxOf(x.w.giver).channelId, peer, id, ['a:0']);
			const quoted = (): [bigint, string[]] => [
				trades.quoted()[0].units,
				[...trades.quotedCoins()]
			];
			expect(quoted()).to.deep.equal([2_000_000n, ['a:0']]);
			await x.w.giver.host.abandonConversion(ctxOf(x.w.giver), 'gone');
			expect(stateOfSwitch(x)).to.equal('abandoned');
			expect(today()).to.deep.equal({});
			// Nor does its quote hold anything for the rest of its time.
			expect(quoted()).to.deep.equal([0n, []]);
		});

		it('leave the day after alone when the switch is given up then', async () => {
			const x = await agreed();
			await sign(x.giver);
			clock.ms = DAY_MS;
			quote(9, 'out');
			reserve(9, 'x', 5);
			settle(9, 'x');
			await x.w.giver.host.abandonConversion(ctxOf(x.w.giver), 'gone');
			expect(today()).to.deep.equal({ [A]: { out: 5n, in: 0n } });
			clock.ms = START;
			expect(count()).to.deep.equal({ out: 579n, in: 0n });
		});

		it('are not signed once the quote has run out, which holds no room any more', async () => {
			const x = await agreed();
			const { expiry } = decodedAccept(x.w.giver.book.list()[0]);
			for (const back of [0, 1, HOUR_MS]) {
				clock.ms = Number(expiry) * 1000 - back;
				expect(await rejected(sign(x.giver)), String(back)).to.match(
					back > 1 ? /has ended/ : /ran out/
				);
			}
			expect(stateOfSwitch(x)).to.equal('retained');
			expect(today()).to.deep.equal({});
		});

		it('are signed until the last moment of the quote', async () => {
			const x = await agreed();
			const { expiry } = decodedAccept(x.w.giver.book.list()[0]);
			clock.ms = Number(expiry) * 1000 - 1;
			await sign(x.giver);
			expect(count()).to.deep.equal({ out: 579n, in: 0n });
		});

		it('are not signed after a stop, nor once it is lifted: the price is from before', async () => {
			const x = await agreed();
			trades.stop();
			expect(await rejected(sign(x.giver))).to.contain('is stopped');
			trades.resume();
			expect(await rejected(sign(x.giver))).to.contain('has ended');
			expect(stateOfSwitch(x)).to.equal('retained');
			expect(today()).to.deep.equal({});
		});

		for (const [what, end] of [
			['a restart', start],
			[
				'a step back of the clock',
				(): void => {
					clock.ms -= 1_001;
				}
			]
		] as [string, () => void][])
			it(`are not signed after ${what} either`, async () => {
				const x = await agreed();
				end();
				expect(await rejected(sign(x.giver))).to.contain('has ended');
				expect(today()).to.deep.equal({});
			});

		it('go on through a stop once they are signed', async () => {
			const x = await agreed();
			await sign(x.giver);
			trades.stop();
			// The engine asks for the signature again.
			await sign(x.giver);
			trades.resume();
			await sign(x.giver);
			expect(count()).to.deep.equal({ out: 579n, in: 0n });
		});

		describe('where the wallets hold no more than a limit together', () => {
			beforeEach(() => {
				limited = true;
				start();
				trades.name([OTHER, TAKER_HEX]);
			});
			/** The quote of the switch was counted with so many units. */
			const counted = (units: bigint, quoteId = '31'.repeat(32)): void =>
				trades.sell({ channelId: CHANNEL, quoteId, assetId: A, units });
			const OTHER = '03' + 'cd'.repeat(32);

			it('go on where they sell no more than their quote was counted with', async () => {
				counted(579n);
				const x = await agreed();
				expect(trades.sales()).to.deep.equal([
					{
						channelId: CHANNEL,
						assetId: x.w.terms.units.issuances[0].assetId,
						units: 579n
					}
				]);
				await sign(x.giver);
				expect(count()).to.deep.equal({ out: 579n, in: 0n });
				// The quote holds nothing for the rest of its time once it is given up.
				await x.w.giver.host.abandonConversion(ctxOf(x.w.giver), 'gone');
				expect(trades.sales()).to.deep.equal([]);
			});

			it('do not begin where they sell more, since the wallet was paid or nobody counted the quote, nor for a wallet that is on the list no more', async () => {
				const more = 'takes more than its quote was counted with';
				for (const [change, refused] of [
					[(): void => counted(578n), more],
					[(): void => counted(579n, '32'.repeat(32)), more],
					[
						(): void => {
							counted(579n);
							trades.name([OTHER]);
						},
						'has not named the wallet'
					]
				] as const) {
					change();
					expect(await rejected(agreed())).to.contain(refused);
					expect(rows.list(`ln/${conversionAttemptKey('')}`)).to.deep.equal([]);
				}
				expect(today()).to.deep.equal({});
			});

			it('are not signed for a wallet that is on the list no more, and go on once they are', async () => {
				counted(579n);
				const x = await agreed();
				for (const names of [[OTHER], null]) {
					trades.name(names);
					expect(await rejected(sign(x.giver))).to.contain(
						'has not named the wallet'
					);
					expect(stateOfSwitch(x)).to.equal('retained');
				}
				trades.name([TAKER_HEX]);
				await sign(x.giver);
				trades.name([OTHER]);
				await sign(x.giver);
				expect(count()).to.deep.equal({ out: 579n, in: 0n });
			});

			it('back to bitcoin are for every wallet, uncounted', async () => {
				trades.name(null);
				const x = await agreed({ toAsset: false });
				await sign(x.giver);
				expect(count()).to.deep.equal({ out: 0n, in: 410n });
			});
		});

		describe('that end after the signature', () => {
			const both = [true, false] as const;
			const DEPTH = 9;
			let attempt = 0x20;
			/** Signed at both sides, its transaction in a block. */
			const mined = async (toAsset: boolean): Promise<Staged> => {
				const x = await staged({
					toAsset,
					attempt: attempt++,
					giverStore: keptIn
				});
				expect(count()).to.deep.equal(countOf(toAsset));
				return x;
			};
			const countOf = (toAsset: boolean): Record<Direction, bigint> =>
				toAsset ? { out: 579n, in: 0n } : { out: 0n, in: 410n };
			/** The engine says that another transaction has ended the switch. */
			const revert = async (
				{ giver: { s }, w, ...x }: Staged,
				cause: 'conflict' | 'parent-close' | 'stuck'
			): Promise<void> => {
				await s.host.revertConversionFunding({
					channelId: s.ctx.channelId,
					peer: s.ctx.peer,
					attempt: Buffer.from(w.attempt),
					cause,
					direction: w.toAsset ? 'to-asset' : 'to-bitcoin',
					finalDigest: x.digest,
					fundingTxid: x.txid,
					fundingOutputIndex: x.index,
					conflictTxid: 'c0'.repeat(32),
					conflictHeight: x.block.height + 2,
					inputIndex: 0,
					localInput: true
				});
				// What follows it runs under the wallet's lock.
				await s.wallet.lock('wallet', async () => undefined);
			};
			const settleLate = async (x: Staged): Promise<void> => {
				await x.giver.s.host.settlePass([x.giver.s.ctx.channelId]);
				await x.giver.s.wallet.lock('wallet', async () => undefined);
			};

			for (const toAsset of both)
				it(`${toAsset ? 'to the asset' : 'to bitcoin'}: are none after a conflict, and count again, once, when its transaction confirms after all`, async () => {
					const x = await mined(toAsset);
					await revert(x, 'conflict');
					expect(today()).to.deep.equal({});
					await revert(x, 'conflict');
					// On a later day it is that day's trade.
					clock.ms = DAY_MS;
					x.env.chain.mine(DEPTH);
					for (let i = 0; i < 2; i++) {
						await settleLate(x);
						expect(count()).to.deep.equal(countOf(toAsset));
						start();
					}
					// Its row is written again as the coins come free, which may be days later.
					clock.ms = 2 * DAY_MS;
					const key = conversionRevertKey(x.digest);
					x.giver.s.store.transaction((tx) => tx.put(key, tx.get(key)!));
					expect(today()).to.deep.equal({});
				});

			it('are none when the channel closed on its old funding', async () => {
				await revert(await mined(true), 'parent-close');
				expect(today()).to.deep.equal({});
			});

			it('stay when nobody can say how it ended', async () => {
				await revert(await mined(true), 'stuck');
				expect(count()).to.deep.equal(countOf(true));
			});
		});

		describe('at their start', () => {
			/** The host of the primary, and a wallet that starts on a quote of it: the call answers whether it may. */
			const giver = async (): Promise<{
				side: ConversionSide;
				begins(seed: number): () => Promise<boolean>;
			}> => {
				const side = await conversionSide({ keptIn });
				side.records = ownedRecords(1_000_000n);
				return {
					side,
					begins: (seed): (() => Promise<boolean>) => {
						const given = side.book.put(
							conversionAccepted(TAKER, { seed }),
							'local'
						);
						const ctx = termsContext({
							peer: TAKER_HEX,
							isOpener: false,
							isInitiator: false,
							attempt: idOf(seed)
						});
						const terms = conversionTermsOf(ctx, ctx.facts, given);
						return () =>
							side.host.verifyConversionTerms(
								ctx,
								terms,
								conversionTermsDigest(JSON.stringify(terms))
							);
					}
				};
			};

			const ENDS: [what: string, end: () => void][] = [
				['a stop', (): void => trades.stop()],
				[
					'a stop that is lifted',
					(): void => {
						trades.stop();
						trades.resume();
					}
				],
				['a restart', start],
				['a clock that is set back', (): void => void (clock.ms -= 1_001)]
			];
			for (const [what, end] of ENDS)
				it(`are refused on a quote from before ${what}, also while it is looked at`, async () => {
					const { side, begins } = await giver();
					const [before, after, during] = [begins(1), begins(2), begins(3)];
					expect(await before()).to.equal(true);
					let goOn = (): void => undefined;
					side.gate = new Promise((resolve) => {
						goOn = resolve;
					});
					const looked = rejected(during());
					await new Promise((resolve) => setImmediate(resolve));
					end();
					goOn();
					expect(await looked).to.match(/has ended|is stopped/);
					expect(await after().catch(() => false)).to.equal(false);
					expect(today()).to.deep.equal({});
				});
		});

		it('are none that this node asked another for', () => {
			trades.stop();
			trades.counted().transaction((tx) => {
				for (const state of ['verified', 'signed'])
					tx.put(
						conversionAttemptKey('a1'.repeat(32)),
						JSON.stringify({ role: 'taker', state })
					);
			});
			expect(today()).to.deep.equal({});
		});
	});
});
