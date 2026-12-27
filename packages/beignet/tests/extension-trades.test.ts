import { expect } from 'chai';
import { lightning, rfq } from 'ts-tap';
import { Trades, type Direction } from '../src/extension-trades';
import {
	conversionTermsDigest,
	conversionTermsOf
} from '../src/lightning-conversion-terms';
import { conversionAttemptKey } from '../src/lightning-dual-conversion-store';
import { hex } from '../src/lightning-dual-funding-data';
import type { LightningStoreBackend } from '../src/lightning-store';
import { engineFits, newSqliteRows, viewOf } from './extension-harness';
import {
	ASSET,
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
	let clock: { ms: number };
	let trades: Trades;
	let book: lightning.QuoteBook;
	/** The module starts, over the rows there are. */
	const start = (): void => {
		trades = new Trades(rows, () => clock.ms);
		book = new lightning.QuoteBook(trades.counted(), {
			now: () => BigInt(Math.floor(clock.ms / 1000))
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
		clock = { ms: START };
		start();
	});

	const today = (): Record<string, Record<Direction, bigint>> =>
		Object.fromEntries(trades.today());
	/**
	 * A quote for at most 1,000 units, one a satoshi, that lives for two days:
	 * one to be paid in units, which the primary sells, or one to pay with them.
	 */
	const quote = (
		seed: number,
		direction: Direction,
		origin: lightning.QuoteOrigin = 'local',
		assetId = ASSET
	): lightning.StoredQuote =>
		book.put(
			conversionAccepted(TAKER, {
				plain: true,
				toAsset: direction === 'out',
				seed,
				asset: { assetId },
				fill: direction === 'out' ? 1_000n : 1_000_000n,
				expiry: NOW + 172_800n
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
			quote(3, 'out', 'local', Buffer.from(B, 'hex'));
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
			clock.ms = DAY_MS - 1;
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
				expect(() => reserve(2, 'x', 100)).to.throw('The primary is stopped');
				expect(() => reserve(1, 'two', 100)).to.throw('The primary is stopped');
				start();
			}
			expect(book.list().length).to.equal(3);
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

		it('ends with the quotes from before it, which take no payment any more', () => {
			quote(1, 'out');
			reserve(1, 'one', 100);
			quote(2, 'in');
			quote(3, 'out', 'peer');
			trades.stop();
			trades.resume();
			expect(trades.stoppedAt()).to.equal(null);
			expect(() => reserve(1, 'two', 100)).to.throw('quote is spent');
			expect(() => reserve(2, 'x', 100)).to.throw('quote is spent');
			reserve(3, 'x', 100);
			settle(1, 'one');
			expect(today()[A].out).to.equal(100n);
			quote(4, 'out');
			reserve(4, 'x', 100);
		});

		it('goes on while the quotes cannot all be ended', () => {
			quote(1, 'out');
			quote(2, 'in');
			trades.stop();
			const second = `ln/tap/quotes/${TAKER_HEX}/${'02'.repeat(32)}`;
			for (const place of [second, 'app/1/ended', STOPPED]) {
				broken = [place];
				expect(() => trades.resume(), place).to.throw();
				expect(trades.stoppedAt(), place).to.equal(START);
				expect(book.list().some(({ spent }) => spent)).to.equal(false);
			}
			broken = [];
			const kept = rows.get(second)!;
			rows.set(second, '{}');
			expect(() => trades.resume()).to.throw();
			expect(trades.stoppedAt()).to.equal(START);
			rows.set(second, kept);
			trades.resume();
			expect(trades.stoppedAt()).to.equal(null);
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
		/** The giver of a switch keeps its records as the host of a primary does. */
		const keptIn: KeptIn = (given) => {
			given.transaction((tx) => {
				for (const key of tx.keys('')) rows.set(`ln/${key}`, tx.get(key)!);
			});
			return trades.counted();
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
			['opener', true, undefined, '582', '582'],
			['acceptor', true, 10n, '383', '393'],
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
			expect(count()).to.deep.equal({ out: 582n, in: 0n });
		});

		it('are none any more when the switch is given up, on the day that counts them', async () => {
			const x = await agreed();
			await sign(x.giver);
			await x.w.giver.host.abandonConversion(ctxOf(x.w.giver), 'gone');
			expect(stateOfSwitch(x)).to.equal('abandoned');
			expect(today()).to.deep.equal({});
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
			expect(count()).to.deep.equal({ out: 582n, in: 0n });
		});

		it('are not signed once the quote has run out, which holds no room any more', async () => {
			const x = await agreed();
			const { expiry } = decodedAccept(x.w.giver.book.list()[0]);
			clock.ms = Number(expiry) * 1000;
			expect(await rejected(sign(x.giver))).to.contain('ran out');
			expect(stateOfSwitch(x)).to.equal('retained');
			expect(today()).to.deep.equal({});
			clock.ms -= 1;
			await sign(x.giver);
			expect(count()).to.deep.equal({ out: 582n, in: 0n });
		});

		it('are not signed after a stop, nor once it is lifted: the price is from before', async () => {
			const x = await agreed();
			trades.stop();
			expect(await rejected(sign(x.giver))).to.contain('is stopped');
			// Lifted twice, with a restart between.
			for (let i = 0; i < 2; i++) {
				trades.resume();
				expect(await rejected(sign(x.giver))).to.contain('before the stop');
				start();
				trades.stop();
			}
			expect(stateOfSwitch(x)).to.equal('retained');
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
			expect(count()).to.deep.equal({ out: 582n, in: 0n });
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
				toAsset ? { out: 582n, in: 0n } : { out: 0n, in: 410n };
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
			/** The host of the primary, and what it answers a wallet that starts on a quote. */
			const giver = async (): Promise<{
				side: ConversionSide;
				begin(seed: number): Promise<boolean>;
			}> => {
				const side = await conversionSide({ keptIn });
				side.records = ownedRecords(1_000_000n);
				return {
					side,
					begin: (seed): Promise<boolean> => {
						const ctx = termsContext({
							peer: TAKER_HEX,
							isOpener: false,
							isInitiator: false,
							attempt: idOf(seed)
						});
						const terms = conversionTermsOf(
							ctx,
							ctx.facts,
							side.book.get(TAKER, idOf(seed))!
						);
						return side.host.verifyConversionTerms(
							ctx,
							terms,
							conversionTermsDigest(JSON.stringify(terms))
						);
					}
				};
			};

			it('are refused while the primary is stopped, and on a quote from before that', async () => {
				const { side, begin } = await giver();
				side.book.put(conversionAccepted(TAKER, { seed: 1 }), 'local');
				trades.stop();
				expect(await rejected(begin(1))).to.contain('is stopped');
				trades.resume();
				expect(await rejected(begin(1))).to.contain('has ended');
				side.book.put(conversionAccepted(TAKER, { seed: 2 }), 'local');
				expect(await begin(2)).to.equal(true);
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
