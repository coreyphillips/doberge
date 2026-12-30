import { expect } from 'chai';
import { AssetRefusal } from '../src/extension-codes';
import { Pass, within, type PassStep } from '../src/extension-pass';
import { until } from './extension-harness';

const quiet = (): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, 20));

describe('the pass of @doberge/beignet/extension', () => {
	/** What happened, in order: steps that ran, and what was reported. */
	let seen: string[];
	let passes: Pass[];
	beforeEach(() => {
		seen = [];
		passes = [];
	});
	afterEach(async () => {
		for (const pass of passes) await pass.stop();
	});
	const step = (
		name: string,
		run: () => unknown = (): void => undefined,
		once?: true
	): PassStep => ({
		name,
		once,
		run: (): unknown => {
			seen.push(name);
			return run();
		}
	});
	const make = (...steps: PassStep[]): Pass => {
		const pass = new Pass(steps, {
			now: (): number => 1_000,
			failed: ({ step: name, code }, error): void =>
				void seen.push(`${name} failed ${code}: ${(error as Error).message}`),
			mended: (name): void => void seen.push(`${name} works`),
			ended: (): void => void seen.push('.')
		});
		passes.push(pass);
		return pass;
	};
	const ended = (times: number): Promise<void> =>
		until(() => seen.filter((each) => each === '.').length >= times);

	it('runs the steps in order, each after the one before has ended', async () => {
		let open = false;
		const slow = async (): Promise<void> => {
			expect(open).to.equal(false);
			open = true;
			await quiet();
			open = false;
		};
		make(step('a', slow), step('b', slow), step('c', slow)).ask();
		// Not one of them before ask() has returned.
		expect(seen).to.deep.equal([]);
		await ended(1);
		expect(seen).to.deep.equal(['a', 'b', 'c', '.']);
	});

	it('runs once more for all that asked while it ran, a step of its own among them', async () => {
		let asks = 1;
		const pass = make(
			step('a', () => {
				if (asks-- > 0) pass.ask();
			}),
			step('b', quiet)
		);
		pass.ask();
		pass.ask();
		await until(() => seen.includes('b'));
		pass.ask();
		pass.ask();
		await ended(2);
		await quiet();
		expect(seen).to.deep.equal(['a', 'b', '.', 'a', 'b', '.']);
	});

	it('loses no ask, whenever it comes', async () => {
		const pass = make(step('a'));
		let asked = 0;
		// At each turn of the queue around the end of a pass.
		for (let turns = 0; turns < 12; turns++) {
			seen.length = 0;
			pass.ask();
			for (let i = 0; i < turns; i++) await undefined;
			const before = seen.filter((each) => each === 'a').length;
			pass.ask();
			await until(
				() => seen.filter((each) => each === 'a').length > before,
				`the pass asked for after ${turns} turns`
			);
			await quiet();
			asked++;
		}
		expect(asked).to.equal(12);
	});

	it('goes on after a step that fails, which it tells once until it works', async () => {
		let down: Error | undefined = new Error('down');
		const pass = make(
			step('a', () => {
				if (down) throw down;
			}),
			step('b')
		);
		pass.ask();
		await ended(1);
		expect(pass.failing()).to.deep.equal([
			{ step: 'a', code: 'WALLET_ERROR', since: 1_000 }
		]);
		pass.ask();
		await ended(2);
		// Told once, though what it fails with is another thing now.
		down = new AssetRefusal('PEER_UNREACHABLE');
		pass.ask();
		await ended(3);
		expect(pass.failing()).to.deep.equal([
			{ step: 'a', code: 'PEER_UNREACHABLE', since: 1_000 }
		]);
		down = undefined;
		pass.ask();
		await ended(4);
		expect(pass.failing()).to.deep.equal([]);
		expect(seen).to.deep.equal([
			...['a', 'a failed WALLET_ERROR: down', 'b', '.'],
			...['a', 'b', '.'],
			...['a', 'b', '.'],
			...['a', 'a works', 'b', '.']
		]);
	});

	it('runs a once-step again until it worked and left nothing open', async () => {
		const answers: (() => unknown)[] = [
			(): never => {
				throw new Error('down');
			},
			(): boolean => true,
			(): boolean => false
		];
		const pass = make(
			step('a', () => answers.shift()?.(), true),
			step('b')
		);
		for (let each = 1; each <= 5; each++) {
			pass.ask();
			await ended(each);
		}
		expect(seen.filter((each) => each === 'a')).to.have.length(3);
		expect(seen.filter((each) => each === 'b')).to.have.length(5);
	});

	it('takes a database that was taken away for no fault', async () => {
		const pass = make(
			step('a', () => {
				throw new Error('the store failed', {
					cause: new Error('The database connection is not open')
				});
			}),
			step('b', () => {
				throw new Error('The database is being replaced: a restore runs');
			})
		);
		pass.ask();
		await ended(1);
		expect(seen).to.deep.equal(['a', 'b', '.']);
		expect(pass.failing()).to.deep.equal([]);
	});

	describe('its timer', () => {
		const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
		let minutes: Map<unknown, () => void>;
		beforeEach(() => {
			minutes = new Map();
			globalThis.setTimeout = ((run: () => void, ms?: number) => {
				const timer = real.set(run, ms);
				if (ms === 60_000) minutes.set(timer, run);
				return timer;
			}) as typeof setTimeout;
			globalThis.clearTimeout = ((timer: NodeJS.Timeout) => {
				minutes.delete(timer);
				real.clear(timer);
			}) as typeof clearTimeout;
		});
		afterEach(() => {
			globalThis.setTimeout = real.set;
			globalThis.clearTimeout = real.clear;
		});

		it('asks again after a minute while a step fails or left something open, and then no more', async () => {
			const answers: (() => unknown)[] = [
				(): boolean => true,
				(): never => {
					throw new Error('down');
				}
			];
			// The step after it has nothing open.
			const pass = make(
				step('a', () => answers.shift()?.()),
				step('b')
			);
			pass.ask();
			for (const each of [1, 2]) {
				await ended(each);
				expect(minutes.size).to.equal(1);
				[...minutes.values()][0]();
			}
			await ended(3);
			await quiet();
			expect(minutes.size).to.equal(0);
			expect(seen.filter((each) => each === 'a')).to.have.length(3);
		});

		it('asks again after a pass that a report of its own broke off', async () => {
			const others = process.listeners('unhandledRejection');
			process.removeAllListeners('unhandledRejection');
			const thrown: unknown[] = [];
			process.on('unhandledRejection', (error) => thrown.push(error));
			try {
				let down = true;
				const pass = new Pass(
					[
						step('a', () => {
							if (down) throw new Error('down');
						}),
						step('b')
					],
					{
						now: (): number => {
							throw new Error('no clock');
						},
						failed: (): void => undefined,
						mended: (): void => undefined,
						ended: (): void => void seen.push('.')
					}
				);
				passes.push(pass);
				pass.ask();
				await until(() => thrown.length === 1);
				down = false;
				expect(minutes.size).to.equal(1);
				[...minutes.values()][0]();
				await ended(1);
				expect(seen).to.deep.equal(['a', 'a', 'b', '.']);
			} finally {
				process.removeAllListeners('unhandledRejection');
				for (const each of others) process.on('unhandledRejection', each);
			}
		});

		it('is gone once it is stopped', async () => {
			const pass = make(step('a', () => true));
			pass.ask();
			await ended(1);
			expect(minutes.size).to.equal(1);
			await pass.stop();
			expect(minutes.size).to.equal(0);
			pass.ask();
			await quiet();
			expect(seen).to.deep.equal(['a', '.']);
		});
	});

	it('is stopped after the step that runs, which is waited for and told no more', async () => {
		let end = (_: Error): void => undefined;
		const pass = make(
			step(
				'a',
				() =>
					new Promise((_, reject) => {
						end = reject;
					})
			),
			step('b')
		);
		pass.ask();
		await until(() => seen.includes('a'));
		let over = false;
		const stopping = pass.stop().then(() => {
			over = true;
		});
		await quiet();
		expect(over).to.equal(false);
		end(new Error('cut short'));
		await stopping;
		expect(seen).to.deep.equal(['a']);
		expect(pass.failing()).to.deep.equal([]);
	});

	it('is not waited for longer than the stop has', async () => {
		const pass = make(step('a', () => new Promise(() => undefined)));
		pass.ask();
		await until(() => seen.includes('a'));
		const began = Date.now();
		await pass.stop(30);
		expect(Date.now() - began).to.be.within(25, 1_000);
	});

	it('bounds a wait, and leaves no timer behind', async () => {
		const timers = new Set<unknown>();
		const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
		globalThis.setTimeout = ((run: () => void, ms?: number) => {
			const timer = real.set(run, ms);
			timers.add(timer);
			return timer;
		}) as typeof setTimeout;
		globalThis.clearTimeout = ((timer: NodeJS.Timeout) => {
			timers.delete(timer);
			real.clear(timer);
		}) as typeof clearTimeout;
		try {
			expect(await within(Promise.resolve('here'), 10_000, 'late')).to.equal(
				'here'
			);
			expect(await within(new Promise(() => undefined), 5, 'late')).to.equal(
				'late'
			);
			let refused: unknown;
			try {
				await within(Promise.reject(new Error('down')), 10_000, 'late');
			} catch (error) {
				refused = error;
			}
			expect((refused as Error).message).to.equal('down');
			expect(timers.size).to.equal(0);
		} finally {
			globalThis.setTimeout = real.set;
			globalThis.clearTimeout = real.clear;
		}
	});
});
