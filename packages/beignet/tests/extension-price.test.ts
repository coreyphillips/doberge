import { expect } from 'chai';
import type { AssetPrice } from '../src/extension';
import { AssetRefusal } from '../src/extension-codes';
import {
	PRICE_MOST_MS,
	pricePoint,
	Prices,
	type AssetPriceSource
} from '../src/extension-price';
import { until } from './extension-harness';

const A = 'a1'.repeat(32);
const B = 'b2'.repeat(32);
const START = 1_700_000_000_000;

describe('the prices of @doberge/beignet/extension', () => {
	it('are handed on by the digits they are written with', () => {
		for (const [rate, coefficient, scale] of [
			[100_000_000, 1_000_000_000_000_000n, 7],
			[1, 1_000_000_000_000_000n, 15],
			[63_250.17, 6_325_017_000_000_000n, 11],
			// One the machine has no exact number for.
			[0.1, 1_000_000_000_000_000n, 16],
			[123_456_789_012_345_680, 1_234_567_890_123_457n * 100n, 0],
			[2.5e20, 250_000_000_000_000_000_000n, 0],
			// No finer than the host prices at: what is below is cut off.
			[0.000_123_456_789_012_345_6, 123_456_789_012_345n, 18],
			[1e-18, 1n, 18]
		] as const)
			expect(pricePoint(rate), String(rate)).to.deep.equal({
				coefficient,
				scale
			});
	});

	it('are none where they are no positive number', () => {
		for (const rate of [
			...[0, -1, -0.5, NaN, Infinity, -Infinity, 9e-19],
			...['100', 100n, null, undefined, {}, [100], true]
		])
			expect(pricePoint(rate), String(rate)).to.equal(undefined);
	});

	describe('as the app answers them', () => {
		const real = {
			set: globalThis.setTimeout,
			clear: globalThis.clearTimeout
		};
		/** The clock of the app, and the steady one of the process. */
		let clock: { now: number; steady: number };
		let assets: string[];
		/** The reason for each time that a change was told, of the first asset. */
		let told: (string | undefined)[];
		let faults: string[];
		/** The waits for an answer: a test ends them itself. */
		let waits: Set<() => void>;
		beforeEach(() => {
			clock = { now: START, steady: 5_000 };
			assets = [A];
			told = [];
			faults = [];
			waits = new Set();
			performance.now = (): number => clock.steady;
			const timers = new Map<unknown, () => void>();
			globalThis.setTimeout = ((run: () => void, ms?: number) => {
				if (ms !== 10_000) return real.set(run, ms);
				const timer = {};
				timers.set(timer, run);
				waits.add(run);
				return timer;
			}) as typeof setTimeout;
			globalThis.clearTimeout = ((timer: NodeJS.Timeout) => {
				waits.delete(timers.get(timer)!);
				if (!timers.has(timer)) real.clear(timer);
			}) as typeof clearTimeout;
		});
		afterEach(() => {
			delete (performance as { now?: unknown }).now;
			globalThis.setTimeout = real.set;
			globalThis.clearTimeout = real.clear;
		});
		const make = (source?: AssetPriceSource): Prices => {
			const prices: Prices = new Prices({
				source,
				now: () => clock.now,
				assets: () => assets,
				changed: (): void => void told.push(prices.gap(A)?.reason),
				fault: (error) => faults.push((error as Error).message)
			});
			return prices;
		};
		const pass = (ms: number): void => {
			clock.now += ms;
			clock.steady += ms;
		};
		/** What a quote is refused with, or the rate it gets. */
		const quote = (prices: Prices, assetId = A): unknown => {
			try {
				const { coefficient, scale } = prices.rate(assetId);
				return Number(coefficient) / 10 ** scale;
			} catch (error) {
				expect(error).to.be.instanceOf(AssetRefusal);
				return (error as AssetRefusal).extensionCode;
			}
		};
		/** An app whose answers a test gives one by one. */
		const byHand = (): {
			source: AssetPriceSource;
			asked: string[];
			answer: ((price: AssetPrice | null) => void)[];
		} => {
			const asked: string[] = [];
			const answer: ((price: AssetPrice | null) => void)[] = [];
			return {
				asked,
				answer,
				source: (assetId) => {
					asked.push(assetId);
					return new Promise((resolve) => answer.push(resolve));
				}
			};
		};

		it('is none without an app to ask, from the first quote on', async () => {
			const prices = make();
			await prices.ask();
			pass(60_000);
			expect(quote(prices)).to.equal('PRICE_MISSING');
			expect(prices.gap(A)).to.deep.equal({
				reason: 'PRICE_MISSING',
				since: START
			});
			expect(prices.last(A)).to.equal(undefined);
			expect(faults).to.deep.equal([]);
		});

		it('counts for 120 seconds from when it was read, and not a moment longer', async () => {
			expect(PRICE_MOST_MS).to.equal(120_000);
			// Read half a minute before the app was asked.
			const time = START - 30_000;
			const prices = make(() => ({ rate: 250, time }));
			await prices.ask();
			expect(quote(prices)).to.equal(250);
			pass(90_000);
			expect(quote(prices)).to.equal(250);
			pass(1);
			expect(quote(prices)).to.equal('PRICE_STALE');
			expect(prices.gap(A)).to.deep.equal({
				reason: 'PRICE_STALE',
				since: time + PRICE_MOST_MS
			});
			// The operator still sees it.
			expect(prices.last(A)).to.include({ rate: 250, time });
			pass(3_600_000);
			expect(prices.gap(A)?.since).to.equal(time + PRICE_MOST_MS);
		});

		it('gets no younger when the clock of the app is set back', async () => {
			const prices = make(() => ({ rate: 250, time: START }));
			await prices.ask();
			pass(100_000);
			clock.now -= 90_000;
			expect(quote(prices)).to.equal(250);
			clock.steady += 20_001;
			expect(quote(prices)).to.equal('PRICE_STALE');
		});

		it('gets no younger either when the app repeats it after that', async () => {
			const prices = make(() => ({ rate: 250, time: START }));
			await prices.ask();
			pass(50_000);
			// To before the price was read.
			clock.now -= 90_000;
			await prices.ask();
			expect(quote(prices)).to.equal('PRICE_MISSING');
			pass(40_000);
			await prices.ask();
			expect(quote(prices)).to.equal(250);
			pass(30_001);
			await prices.ask();
			expect(quote(prices)).to.equal('PRICE_STALE');
		});

		it('gets older with the clock of the app too, as after a sleep of the machine', async () => {
			const prices = make(() => ({ rate: 250, time: START }));
			await prices.ask();
			clock.now += 120_001;
			expect(quote(prices)).to.equal('PRICE_STALE');
		});

		it('is none while it lies ahead of the clock', async () => {
			let time = START + 1;
			const prices = make(() => ({ rate: 250, time }));
			await prices.ask();
			expect(quote(prices)).to.equal('PRICE_MISSING');
			time = START;
			await prices.ask();
			expect(quote(prices)).to.equal(250);
			// The clock is set back to before the price was read.
			clock.now -= 1;
			expect(quote(prices)).to.equal('PRICE_MISSING');
		});

		it('counts for 120 seconds from when it came, when it lay ahead then', async () => {
			// The app says the same each time it is asked.
			const prices = make(() => ({ rate: 250, time: START + 100_000 }));
			await prices.ask();
			pass(99_999);
			await prices.ask();
			expect(quote(prices)).to.equal('PRICE_MISSING');
			pass(1);
			await prices.ask();
			expect(quote(prices)).to.equal(250);
			pass(20_000);
			await prices.ask();
			expect(quote(prices)).to.equal(250);
			pass(1);
			await prices.ask();
			expect(quote(prices)).to.equal('PRICE_STALE');
		});

		it('is dropped at once when the app answers that there is none, or no price', async () => {
			for (const none of [
				null,
				undefined,
				{},
				250,
				{ rate: 250 },
				{ rate: 0, time: START },
				{ rate: '250', time: START },
				{ rate: 250, time: String(START) },
				{ rate: 250, time: NaN }
			]) {
				let price: unknown = { rate: 250, time: START };
				const prices = make(() => price as AssetPrice);
				await prices.ask();
				expect(quote(prices)).to.equal(250);
				price = none;
				// Also as the first answer there is.
				for (const asked of [prices, make(() => none as AssetPrice)]) {
					await asked.ask();
					expect(quote(asked), JSON.stringify(none)).to.equal('PRICE_MISSING');
				}
			}
			expect(faults).to.deep.equal([]);
		});

		it('is kept while the app fails, for as long as it counts', async () => {
			let down = false;
			const prices = make(async () => {
				if (down) throw new Error('no price now');
				return { rate: 250, time: START };
			});
			await prices.ask();
			down = true;
			pass(119_999);
			await prices.ask();
			expect(quote(prices)).to.equal(250);
			expect(faults).to.deep.equal(['no price now']);
			pass(2);
			expect(quote(prices)).to.equal('PRICE_STALE');
		});

		it('is kept too when the app throws without a promise', async () => {
			let down = false;
			const prices = make(() => {
				if (down) throw new Error('no price now');
				return { rate: 250, time: START };
			});
			await prices.ask();
			down = true;
			await prices.ask();
			expect(quote(prices)).to.equal(250);
			expect(faults).to.deep.equal(['no price now']);
		});

		it('is the one that was read last, however the answers come', async () => {
			let time = START;
			let rate = 250;
			const prices = make(() => ({ rate, time }));
			await prices.ask();
			[time, rate] = [START - 1, 999];
			await prices.ask();
			expect(quote(prices)).to.equal(250);
			// The same moment is no older one: the last answer stands.
			[time, rate] = [START, 251];
			await prices.ask();
			expect(quote(prices)).to.equal(251);
		});

		it('is asked for one time at once for each asset, and a late answer is none', async () => {
			assets = [A, B];
			const app = byHand();
			const prices = make(app.source);
			const first = prices.ask();
			void prices.ask();
			expect(app.asked).to.deep.equal([A, B]);
			app.answer[1]({ rate: 7, time: START });
			await until(() => quote(prices, B) === 7);
			// The app takes longer than ten seconds.
			expect(waits.size).to.equal(1);
			for (const end of waits) end();
			await first;
			expect(faults).to.deep.equal(['price() did not answer in time']);
			void prices.ask();
			expect(app.asked).to.deep.equal([A, B, A, B]);
			// What was asked for first comes now, and is a price of long ago.
			app.answer[0]({ rate: 999, time: START });
			await new Promise((resolve) => real.set(resolve, 5));
			expect(quote(prices)).to.equal('PRICE_MISSING');
			app.answer[2]({ rate: 250, time: START });
			await until(() => quote(prices) === 250);
		});

		it('is told of once when it goes, and once when it is back', async () => {
			let price: AssetPrice | null = { rate: 250, time: START };
			const prices = make(() => price);
			await prices.ask();
			await prices.ask();
			expect(told).to.deep.equal([]);
			pass(120_001);
			for (let i = 0; i < 3; i++) quote(prices);
			expect(told).to.deep.equal(['PRICE_STALE']);
			price = null;
			await prices.ask();
			await prices.ask();
			expect(told).to.deep.equal(['PRICE_STALE', 'PRICE_MISSING']);
			// Out of one reason into the other it is still the same gap.
			expect(prices.gap(A)?.since).to.equal(START + PRICE_MOST_MS);
			price = { rate: 260, time: clock.now };
			await prices.ask();
			for (let i = 0; i < 3; i++) quote(prices);
			expect(told).to.deep.equal(['PRICE_STALE', 'PRICE_MISSING', undefined]);
		});

		it('gets no younger by what comes in between, when the clock is then set back', async () => {
			const old: AssetPrice = { rate: 250, time: START };
			let price: AssetPrice | null;
			for (const [what, between] of [
				['nothing', (): void => undefined],
				[
					'no price',
					(prices): Promise<void> => {
						price = null;
						return prices.ask();
					}
				],
				[
					'another price',
					(prices): Promise<void> => {
						price = { rate: 1, time: START + 30_000 };
						return prices.ask();
					}
				],
				['a time off the list', (prices): void => prices.forget([B])]
			] as [string, (prices: Prices) => void | Promise<void>][]) {
				clock = { now: START, steady: 5_000 };
				price = old;
				const prices = make(() => price);
				await prices.ask();
				pass(30_000);
				await between(prices);
				pass(30_000);
				clock.now -= 50_000;
				price = old;
				await prices.ask();
				expect(quote(prices), what).to.equal(250);
				pass(60_000);
				await prices.ask();
				expect(quote(prices), what).to.equal(250);
				pass(1);
				await prices.ask();
				expect(quote(prices), what).to.equal('PRICE_STALE');
			}
		});

		it('gets no younger by an answer of none, or by another price, when it lay ahead', async () => {
			const ahead: AssetPrice = { rate: 250, time: START + 100_000 };
			for (const between of [null, { rate: 1, time: START + 90_000 }]) {
				clock = { now: START, steady: 5_000 };
				let price: AssetPrice | null = ahead;
				const prices = make(() => price);
				await prices.ask();
				pass(90_000);
				price = between;
				await prices.ask();
				expect(quote(prices)).to.equal(between ? 1 : 'PRICE_MISSING');
				price = ahead;
				await prices.ask();
				pass(30_000);
				expect(quote(prices)).to.equal(250);
				pass(1);
				expect(quote(prices)).to.equal('PRICE_STALE');
			}
		});

		it('is asked for anew once the ones before are forgotten, but for those that stay', async () => {
			assets = [A, B];
			let rate = 250;
			const prices = make(() => ({ rate, time: START }));
			await prices.ask();
			prices.forget([B]);
			expect(quote(prices)).to.equal('PRICE_MISSING');
			expect(quote(prices, B)).to.equal(250);
			rate = 260;
			await prices.ask();
			expect(quote(prices)).to.equal(260);
			prices.forget();
			for (const each of assets)
				expect(quote(prices, each)).to.equal('PRICE_MISSING');
		});

		it('is not what the app was asked for before that', async () => {
			assets = [A, B];
			const app = byHand();
			const prices = make(app.source);
			void prices.ask();
			prices.forget([B]);
			void prices.ask();
			// The one that stays is still being asked for.
			expect(app.asked).to.deep.equal([A, B, A]);
			app.answer[0]({ rate: 999, time: START });
			app.answer[1]({ rate: 7, time: START });
			await until(() => quote(prices, B) === 7);
			expect(quote(prices)).to.equal('PRICE_MISSING');
			void prices.ask();
			expect(app.asked).to.deep.equal([A, B, A, B]);
			// It came all the same, and is as old as that.
			clock.steady += 119_999;
			app.answer[2]({ rate: 250, time: START });
			await until(() => quote(prices) === 250);
			clock.steady += 2;
			expect(quote(prices)).to.equal('PRICE_STALE');
		});

		it('is as old as its time says after a restart, when no more is known of it', async () => {
			const source: AssetPriceSource = () => ({ rate: 250, time: START });
			await make(source).ask();
			pass(100_000);
			// The clock is set back while the daemon does not run.
			clock.now -= 90_000;
			const prices = make(source);
			await prices.ask();
			pass(110_000);
			expect(quote(prices)).to.equal(250);
			pass(1);
			expect(quote(prices)).to.equal('PRICE_STALE');
			const next = make(source);
			await next.ask();
			expect(quote(next)).to.equal('PRICE_STALE');
		});

		it('is not told of an asset that is not offered any more', async () => {
			const app = byHand();
			const prices = make(app.source);
			void prices.ask();
			assets = [B];
			app.answer[0](null);
			await new Promise((resolve) => real.set(resolve, 5));
			expect(told).to.deep.equal([]);
		});

		it('is not taken after the stop, and nothing is told', async () => {
			const app = byHand();
			const prices = make(app.source);
			const asked = prices.ask();
			prices.stop();
			app.answer[0]({ rate: 250, time: START });
			await asked;
			expect(prices.last(A)).to.equal(undefined);
			expect(told).to.deep.equal([]);
		});
	});
});
