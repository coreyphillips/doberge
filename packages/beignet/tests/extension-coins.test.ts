import { payments, networks } from 'bitcoinjs-lib';
import { expect } from 'chai';
import {
	allRows,
	asset,
	engineFits,
	plain,
	until,
	viewOf,
	type ChannelRow
} from './extension-harness';
import {
	coinsUp,
	PLEDGE,
	watchPasses,
	type CoinsPrimary,
	type Keep,
	type Sent,
	type Wish
} from './extension-coins-fixture';
import { catchLooks, coinOf, NOON, put } from './extension-primary-fixture';

/** Two channels of 200,000 sats each. */
const WISH: Wish = { channels: 2, sats: 200_000 };
/** What is made for them at 10 sat/vB. */
const SMALL = 12_090;
const BACK = 102_557;
const STAND = 30_000;
const NEEDS = 311_234;
const FEE = 3_580;
const MADE = [...Array.from({ length: 6 }, () => SMALL), BACK, BACK, STAND];
/** The least coin that is split for anybody where nothing else is there. */
const LEAST = 111_010;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MILLION: Partial<ChannelRow> = {
	fundingSatoshis: 1_000_000n,
	localBalanceMsat: 500_000_000n,
	remoteBalanceMsat: 500_000_000n,
	isOpener: false
};

describe('the coins of a primary of @doberge/beignet/extension', function () {
	this.timeout(60000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	let undo: (() => void)[];
	let running: CoinsPrimary[];
	beforeEach(() => {
		undo = [catchLooks(), watchPasses()];
		running = [];
	});
	afterEach(async () => {
		for (const primary of running) await primary.stop();
		for (const back of undo) back();
	});
	const up = async (
		given: Parameters<typeof coinsUp>[0] = {}
	): Promise<CoinsPrimary> => {
		const primary = await coinsUp(given);
		running.push(primary);
		return primary;
	};
	/** The daemon starts again, over what the last one left. */
	const again = async (
		after: CoinsPrimary,
		given: Parameters<typeof coinsUp>[0] = {}
	): Promise<CoinsPrimary> => {
		await after.stop();
		running = running.filter((each) => each !== after);
		return up({ ...given, after });
	};
	/** A primary that wants coins for two channels, and was paid so much in one confirmed coin. */
	const paid = async (
		sats: number,
		wish = WISH,
		given: Parameters<typeof coinsUp>[0] = {}
	): Promise<CoinsPrimary> => {
		const p = await up(given);
		await p.receives(sats);
		await p.keep(wish);
		return p;
	};
	/** One whose first split is six blocks deep. */
	const settled = async (
		sats: number,
		wish = WISH,
		given: Parameters<typeof coinsUp>[0] = {}
	): Promise<CoinsPrimary> => {
		const p = await paid(sats, wish, given);
		await p.mine(6);
		expect(p.splits()).to.have.length(1);
		expect(p.coinRows()).to.not.have.property('split');
		return p;
	};
	/** The free coins of the wallet of just these sats, by their outpoints. */
	const pointsOf = (p: CoinsPrimary, sats: number): string[] =>
		p.wallet
			.listUtxos()
			.filter(({ value }) => value === sats)
			.map(({ tx_hash, tx_pos }) => `${tx_hash}:${tx_pos}`);
	/** So many small coins pay for the claims of payments, and nothing of them comes back. */
	const claimed = async (p: CoinsPrimary, count: number): Promise<void> => {
		for (const point of pointsOf(p, SMALL).slice(0, count))
			p.server.spend(point, p.chain.height);
		await p.refresh();
	};
	const freeze = async (
		p: CoinsPrimary,
		point: string,
		tag?: string
	): Promise<void> => {
		const [txid, vout] = point.split(':');
		const frozen = await p.wallet.freezeUtxoIfUnfrozen({
			txid,
			vout: Number(vout),
			tag
		} as never);
		expect(frozen.isOk()).to.be.true;
	};
	/** As the daemon's `POST /utxo/unfreeze` does. */
	const unfreeze = async (p: CoinsPrimary, point: string): Promise<void> => {
		const [txid, vout] = point.split(':');
		const free = await p.wallet.unfreezeUtxo({ txid, vout: Number(vout) });
		expect(free.isOk()).to.be.true;
	};
	const frozen = (p: CoinsPrimary): unknown[] =>
		p.wallet.listFrozenUtxos().map(({ freezeTag }) => freezeTag);
	/** The claim of the split that is under way. */
	const claimOf = (p: CoinsPrimary): string =>
		`ts-tap-fee:coins/${(JSON.parse(p.coinRows().split) as { id: string }).id}`;

	describe('are left as they are until the operator asks', () => {
		it('without a row, a claim or a question to the chain', async () => {
			const p = await up();
			await p.receives(5_000_000);
			await p.mine(3);
			expect((await p.view()).coins.keep).to.equal(null);
			expect(p.coinRows()).to.deep.equal({});
			expect(frozen(p)).to.deep.equal([]);
			expect([...p.server.asked]).to.deep.equal([]);
			expect(p.server.sent).to.deep.equal([]);
			expect((await p.view()).coins.free).to.deep.equal({
				count: 1,
				sats: 5_000_000
			});
		});

		it('and takes no wish but a whole one, naming what is wrong', async () => {
			const p = await up();
			await p.keep(WISH);
			for (const [body, named] of [
				[{}, 'keep'],
				[{ keep: 2 }, 'keep'],
				[{ keep: [WISH] }, 'keep'],
				[{ keep: WISH, more: 1 }, 'the body'],
				[{ keep: { ...WISH, small: 6 } }, 'keep'],
				[{ keep: { sats: 200_000 } }, 'keep.channels'],
				[{ keep: { ...WISH, channels: 0 } }, 'keep.channels'],
				[{ keep: { ...WISH, channels: 11 } }, 'keep.channels'],
				[{ keep: { ...WISH, channels: 1.5 } }, 'keep.channels'],
				[{ keep: { ...WISH, channels: '2' } }, 'keep.channels'],
				[{ keep: { channels: 2 } }, 'keep.sats'],
				[{ keep: { ...WISH, sats: 99_999 } }, 'keep.sats'],
				[{ keep: { ...WISH, sats: 1_000_000_001 } }, 'keep.sats']
			] as const) {
				const { code, message, status } = await p.refused(
					'/primary/coins',
					body
				);
				expect([code, status]).to.deep.equal(['INVALID_PARAMS', 400]);
				expect(message).to.include(`: ${named} `);
			}
			expect(await p.kept()).to.deep.include(WISH);
			for (const wish of [
				{ channels: 1, sats: 100_000 },
				{ channels: 10, sats: 1_000_000_000 }
			])
				expect((await p.keep(wish)).coins.keep).to.deep.include(wish);
		});

		it('and are as many as the release before was told, which counted wallets', async () => {
			let p = await up();
			viewOf(p.rows).set(
				'app/1/coins/keep',
				JSON.stringify({ version: 1, wallets: 3, sats: 200_000 })
			);
			p = await again(p);
			expect(await p.kept()).to.deep.include({ channels: 3, sats: 200_000 });
			// And so they are kept once the operator says it anew.
			await p.keep(WISH);
			p = await again(p);
			expect(await p.kept()).to.deep.include(WISH);
			expect(await p.kept()).to.not.have.property('wallets');
		});

		it('and are again once it is taken back, also after a restart', async () => {
			let p = await up();
			const answer = await p.keep(WISH);
			expect(answer.coins.keep).to.deep.include(WISH);
			p = await again(p);
			expect(await p.kept()).to.deep.include(WISH);
			expect((await p.keep(null)).coins.keep).to.equal(null);
			expect(p.coinRows()).to.deep.equal({});
			await p.receives(5_000_000);
			await p.mine();
			p = await again(p);
			await p.mine();
			expect((await p.view()).coins.keep).to.equal(null);
			expect(p.server.sent).to.deep.equal([]);
		});
	});

	describe('are made out of one payment', () => {
		it('once it has a block, in one transaction to an address of the change side', async () => {
			const p = await up();
			const nothing: Keep = {
				...WISH,
				satPerVbyte: 10,
				needsSats: NEEDS,
				missingSats: NEEDS,
				enoughFor: 0,
				split: null,
				reason: 'COINS_SHORT',
				lastDay: { splits: 0, feeSats: 0 }
			};
			expect((await p.keep(WISH)).coins.keep).to.deep.equal(nothing);

			const point = await p.receives(NEEDS, { height: 0 });
			await p.pass();
			expect(await p.kept()).to.deep.equal({
				...nothing,
				missingSats: 0,
				reason: 'COINS_UNCONFIRMED'
			});
			expect(p.server.sent).to.deep.equal([]);

			await p.mine();
			// It holds the split to one coin and one address too.
			const [split, ...more] = p.splits();
			expect(more).to.deep.equal([]);
			expect(split.coin).to.equal(point);
			expect(split.sats).to.deep.equal(MADE);
			expect(split.fee).to.equal(FEE);
			// At today's rate, and hardly more.
			expect(split.fee / split.size).to.be.within(10, 10.1);
			expect(p.scripts.change.equals(p.scripts.home)).to.be.false;
			const under = {
				...nothing,
				missingSats: 0,
				enoughFor: 2,
				reason: null,
				split: {
					txid: split.txid,
					feeSats: FEE,
					at: p.clock.now,
					confirmations: 0,
					needed: 6
				},
				lastDay: { splits: 1, feeSats: FEE }
			};
			// The wallet has not looked since, so it lists none of the new coins.
			expect((await p.view()).coins.free).to.deep.equal({ count: 0, sats: 0 });
			expect(await p.kept()).to.deep.equal(under);
			await p.refresh();
			expect(await p.kept()).to.deep.equal(under);

			for (let confirmations = 1; confirmations < 6; confirmations++) {
				await p.mine();
				expect(await p.kept()).to.deep.equal({
					...under,
					split: { ...under.split, confirmations }
				});
			}
			expect(frozen(p)).to.deep.equal([claimOf(p)]);
			await p.mine();
			expect(await p.kept()).to.deep.equal({ ...under, split: null });
			expect(frozen(p)).to.deep.equal([]);
			expect((await p.view()).coins.free).to.deep.equal({
				count: 9,
				sats: NEEDS - FEE
			});
			await p.mine(10);
			expect(p.splits()).to.deep.equal([split]);
			expect(p.server.sent).to.have.length(1);
		});

		it('from the coin of 111,010 sats on that makes a primary work for payments, and from none below', async () => {
			const p = await paid(LEAST - 1);
			await p.mine(2);
			expect(p.server.sent).to.deep.equal([]);
			expect(await p.kept()).to.deep.include({
				enoughFor: 0,
				reason: 'COINS_SHORT'
			});
			const other = await paid(LEAST);
			expect(other.splits()[0].sats).to.deep.equal([
				...MADE.slice(0, 4),
				STAND,
				STAND
			]);
			expect(await other.kept()).to.deep.include({ enoughFor: 0 });
		});

		it('for as many channels as it holds, and says what the others take', async () => {
			// Four small ones, one way back, one to stand by, and 90,000 sats beside them.
			const p = await paid(273_567);
			expect(p.splits()[0].sats).to.deep.equal([
				...MADE.slice(0, 4),
				BACK,
				STAND + 90_000
			]);
			const { enoughFor, missingSats, reason } = await p.kept();
			expect([enoughFor, reason]).to.deep.equal([1, null]);
			await p.mine(6);
			expect(await p.kept()).to.deep.include({
				enoughFor: 1,
				missingSats,
				reason: 'COINS_SHORT'
			});
			await p.receives(missingSats! - 1);
			await p.mine();
			const kept = await p.kept();
			expect(kept.enoughFor).to.equal(1);
			expect(kept.missingSats).to.be.above(0);
		});

		it('and what one more payment has to bring is no more than it says', async () => {
			const p = await settled(273_567);
			const { missingSats } = await p.kept();
			await p.receives(missingSats!, { height: 0 });
			expect(await p.kept()).to.deep.include({ missingSats: 0, enoughFor: 1 });
			await p.mine();
			expect(await p.kept()).to.deep.include({ missingSats: 0, enoughFor: 2 });
			await p.mine(6);
			expect(await p.kept()).to.deep.include({
				missingSats: 0,
				enoughFor: 2,
				reason: null
			});
		});

		it('also of taproot, for more channels than before, and out of the rest of an earlier split', async () => {
			const p = await up();
			await p.receives(2_000_000, { to: p.scripts.taproot });
			await p.keep(WISH);
			await p.mine(6);
			await p.keep({ ...WISH, channels: 4 });
			const [first, second] = p.splits();
			expect(second.coin.slice(0, 64)).to.equal(first.txid);
			expect(second.sats.slice(0, -1)).to.deep.equal([
				...MADE.slice(0, 4),
				BACK,
				BACK
			]);
			expect(await p.kept()).to.deep.include({ channels: 4, enoughFor: 4 });
			// Fewer ask for nothing.
			await p.mine(6);
			await p.keep({ ...WISH, channels: 1 });
			await p.mine(3);
			expect(p.splits()).to.have.length(2);
		});
	});

	describe('are not known', () => {
		const NOT_KNOWN = { missingSats: null, enoughFor: null };

		it('while the engine says nothing of the fees', async () => {
			const p = await paid(LEAST - 1);
			p.claims = undefined;
			await p.mine();
			expect(await p.kept()).to.deep.include({
				...NOT_KNOWN,
				satPerVbyte: null,
				needsSats: null,
				reason: 'ASSETS_STARTING'
			});
		});

		it('while the coins with units do not read, and none is split', async () => {
			const p = await up({ units: [await coinOf(1, 50n)] });
			await p.receives(5_000_000);
			const rows = viewOf(p.rows);
			const [key] = Object.keys(allRows(p.rows)).filter((each) =>
				each.startsWith('t/asset/')
			);
			const row = rows.get(key)!;
			rows.set(key, '{');
			await p.keep(WISH);
			expect(await p.kept()).to.deep.include({
				...NOT_KNOWN,
				needsSats: NEEDS,
				reason: 'RECORDS_UNREADABLE'
			});
			expect(p.server.sent).to.deep.equal([]);
			rows.set(key, row);
			await p.mine();
			expect(p.splits()).to.have.length(1);
		});

		it('while what the module keeps of them does not read, and that is left as it is', async () => {
			for (const row of ['split', 'day', 'keep']) {
				const p = await up();
				await p.receives(5_000_000);
				viewOf(p.rows).set(`app/1/coins/${row}`, '{');
				if (row !== 'keep') await p.keep(WISH);
				await p.mine(2);
				expect(p.server.sent).to.deep.equal([]);
				expect(p.coinRows()[row]).to.equal('{');
				const { coins, warnings } = await p.view();
				if (row !== 'keep')
					expect(coins.keep!.reason).to.equal('RECORDS_UNREADABLE');
				else {
					expect(coins.keep).to.equal(null);
					expect(warnings.map(({ code }) => code)).to.include(
						'RECORDS_UNREADABLE'
					);
				}
			}
		});
	});

	describe('are split again', () => {
		it('by no block, while enough of them are there, also where fees are high', async () => {
			for (const rate of [10, 35, 50]) {
				const claims = { rate, needed: 0 };
				const p = await up({ claims });
				await p.receives((await p.keep(WISH)).coins.keep!.needsSats!);
				await p.mine(25);
				expect(p.splits()).to.have.length(1);
				expect(await p.kept()).to.deep.include({ enoughFor: 2, reason: null });
			}
		});

		it('by no fees that rise by less than half again', async () => {
			const p = await settled(NEEDS);
			for (let rate = 10; rate <= 14; rate++) {
				p.claims = { rate, needed: 0 };
				await p.mine(2);
				expect(await p.kept()).to.deep.include({
					satPerVbyte: rate,
					missingSats: 0,
					enoughFor: 2,
					reason: null
				});
			}
			expect(p.splits()).to.have.length(1);
		});

		it('by no payment that is under way, but once its claims have used them up', async () => {
			const p = await settled(5_000_000, { channels: 1, sats: 200_000 });
			for (const point of pointsOf(p, SMALL).slice(0, 2))
				await freeze(p, point, PLEDGE);
			await p.mine(3);
			expect(p.splits()).to.have.length(1);
			await claimed(p, 2);
			await p.pass();
			const [, second] = p.splits();
			expect(second.sats).to.have.length(3);
			expect(second.sats.slice(0, 2)).to.deep.equal([SMALL, SMALL]);
		});

		it('once a way back is used, where a coin is left that makes another', async () => {
			const p = await settled(5_000_000);
			p.server.spend(pointsOf(p, BACK)[0], p.chain.height);
			await p.refresh();
			await p.pass();
			const [first, second] = p.splits();
			expect(second.coin).to.equal(`${first.txid}:8`);
			expect(second.sats[0]).to.equal(BACK);
			expect(second.sats).to.have.length(2);
		});

		it('only when the one before is six blocks deep', async () => {
			const p = await paid(5_000_000);
			await p.mine();
			await claimed(p, 4);
			await p.mine(4);
			await p.pass();
			expect(p.splits()).to.have.length(1);
			await p.mine();
			await p.pass();
			expect(p.splits()).to.have.length(2);
		});
	});

	describe('are split within limits', () => {
		it('three times in 24 hours, by the clock of the module', async () => {
			const p = await settled(5_000_000, { channels: 1, sats: 200_000 });
			for (const count of [2, 3]) {
				await claimed(p, 2);
				p.clock.now += HOUR;
				await p.mine(6);
				expect(p.splits()).to.have.length(count);
			}
			await claimed(p, 2);
			await p.mine(6);
			expect(p.splits()).to.have.length(3);
			const held = await p.kept();
			expect(held).to.deep.include({
				reason: 'SPLIT_DAY_LIMIT',
				missingSats: 0,
				enoughFor: 0
			});
			expect(held.lastDay!.splits).to.equal(3);
			p.clock.now = NOON + DAY - 1;
			await p.mine();
			expect(p.splits()).to.have.length(3);
			p.clock.now = NOON + DAY;
			await p.mine();
			expect(p.splits()).to.have.length(4);
			expect((await p.kept()).lastDay!.splits).to.equal(3);
		});

		it('and what was split by a clock that was ahead counts too, but holds up none for years', async () => {
			for (const [ahead, splits] of [
				[DAY - 1, 3],
				[800 * DAY, 4]
			]) {
				const p = await up();
				await p.receives(5_000_000);
				p.clock.now = NOON + ahead;
				await p.keep({ channels: 1, sats: 200_000 });
				for (let i = 0; i < 2; i++) {
					await p.mine(6);
					await claimed(p, 2);
					await p.pass();
				}
				await p.mine(6);
				expect(p.splits()).to.have.length(3);
				p.clock.now = NOON;
				await claimed(p, 2);
				await p.pass();
				expect(p.splits()).to.have.length(splits);
			}
		});

		it('for 3% of the free bitcoin in 24 hours', async () => {
			const claims = { rate: 40, needed: 0 };
			const wish = { channels: 1, sats: 1_000_000 };
			const p = await settled(1_000_000, wish, { claims });
			// 10,600 sats of fees, and 6,880 for each of the next.
			const small = 45_390;
			const use = async (): Promise<void> => {
				for (const point of pointsOf(p, small).slice(0, 2))
					p.server.spend(point, p.chain.height);
				await p.mine(6);
			};
			await use();
			expect(p.splits()).to.have.length(2);
			await use();
			expect(p.splits()).to.have.length(2);
			expect(await p.kept()).to.deep.include({
				reason: 'SPLIT_DAY_LIMIT',
				lastDay: { splits: 2, feeSats: 17_480 }
			});
			p.clock.now += DAY;
			await p.mine();
			expect(p.splits()).to.have.length(3);
		});

		it('where fees are high, only for the small ones, and not at all above 200 sat/vB', async () => {
			const claims = { rate: 201, needed: 0 };
			const p = await paid(5_000_000, WISH, { claims });
			await p.mine(2);
			expect(p.server.sent).to.deep.equal([]);
			expect(await p.kept()).to.deep.include({
				missingSats: 0,
				enoughFor: 0,
				reason: 'SPLIT_FEES_HIGH'
			});
			p.claims = { rate: 200, needed: 0 };
			await p.mine(6);
			const small = 3 * (370 * 200 + 330);
			const [first, ...none] = p.splits();
			expect(none).to.deep.equal([]);
			expect(first.sats.slice(0, -1)).to.deep.equal([
				small,
				small,
				small,
				small
			]);
			p.claims = { rate: 51, needed: 0 };
			await p.mine(2);
			expect(p.splits()).to.have.length(1);
			expect(await p.kept()).to.deep.include({ reason: 'SPLIT_FEES_HIGH' });
			p.claims = { rate: 50, needed: 0 };
			await p.mine();
			expect(p.splits()).to.have.length(2);
			expect(await p.kept()).to.deep.include({ enoughFor: 2, reason: null });
		});
	});

	describe('wait', () => {
		let seed = 0x40;
		const switching = (p: CoinsPrimary, conversion: object): string =>
			plain(p, ++seed, {
				...MILLION,
				conversion: {
					attempt: 'ab'.repeat(32),
					direction: 'to-asset',
					...conversion
				} as ChannelRow['conversion']
			});

		it('for a switch that is under way, and for none that may never end', async () => {
			for (const [conversion, waits] of [
				[{ state: 'pending' }, true],
				[{ state: 'released' }, true],
				[{ state: 'funded' }, true],
				[{ state: 'cancelled' }, true],
				[{ state: 'pending', orphan: true }, false],
				[{ state: 'withdrawn' }, false],
				[{ state: 'adopted' }, false],
				[{ state: 'reverted' }, false],
				[{ state: 'parent-closed' }, false],
				[{ state: 'stuck' }, false],
				[{ state: 'unreadable' }, false]
			] as [object, boolean][]) {
				const p = await up();
				switching(p, conversion);
				await p.receives(NEEDS);
				await p.keep(WISH);
				const name = JSON.stringify(conversion);
				expect(p.splits(), name).to.have.length(waits ? 0 : 1);
				if (!waits) continue;
				// Its change comes back: what will be missing then is not known.
				expect(await p.kept(), name).to.deep.include({
					missingSats: null,
					enoughFor: 0,
					reason: 'SPLIT_AFTER_SWITCH'
				});
				p.channels.pop();
				await p.mine();
				expect(p.splits(), name).to.have.length(1);
			}
		});

		it('for a wallet that has a quote for a switch, an hour at the most', async () => {
			const units = await Promise.all(
				Array.from({ length: 9 }, (_, n) => coinOf(n + 1, 9_000_000n))
			);
			const p = await up({ units });
			await p.receives(5_000_000);
			const quote = async (): Promise<void> => {
				const answer = await p.ask(p.toAsset(plain(p, ++seed, MILLION)));
				expect(answer).not.to.equal(undefined);
			};
			await quote();
			await p.keep(WISH);
			expect(p.server.sent).to.deep.equal([]);
			expect(await p.kept()).to.deep.include({
				missingSats: 0,
				reason: 'SPLIT_AFTER_SWITCH'
			});
			// It is used by nobody, and is over after ten minutes.
			p.clock.now += 600_000;
			await p.price();
			await p.mine();
			expect(p.splits()).to.have.length(1);
			// One wallet after the other asks, and the next split waits as long again,
			// though it is due as soon as this one is over.
			for (const splits of [1, 2]) {
				await p.mine();
				await claimed(p, 6);
				await p.mine(5);
				const next = async (): Promise<void> => {
					await p.price();
					await quote();
					await p.pass();
				};
				for (let minutes = 0; minutes < 60; minutes += 8) {
					await next();
					expect(p.splits()).to.have.length(splits);
					p.clock.now += 8 * 60_000;
				}
				await next();
				expect(p.splits()).to.have.length(splits + 1);
			}
		});

		it('for quotes an hour at the most, whatever other looks find in between', async () => {
			const units = await Promise.all(
				Array.from({ length: 9 }, (_, n) => coinOf(n + 1, 9_000_000n))
			);
			const p = await up({ units });
			await p.receives(5_000_000);
			await p.keep(null);
			for (let minutes = 0; minutes < 66; minutes += 11) {
				// The last quote is over, which the app sees and the module as it asks for prices.
				await p.price();
				expect((await p.view()).coins.free!.count).to.equal(1);
				expect(await p.ask(p.toAsset(plain(p, ++seed, MILLION)))).not.to.equal(
					undefined
				);
				if (minutes) await p.pass();
				else await p.keep(WISH);
				expect(p.splits(), `${minutes} minutes`).to.deep.equal([]);
				expect((await p.kept()).reason).to.equal('SPLIT_AFTER_SWITCH');
				p.clock.now += 11 * 60_000;
			}
			await p.price();
			await p.ask(p.toAsset(plain(p, ++seed, MILLION)));
			await p.pass();
			expect(p.splits()).to.have.length(1);
		});

		it('for a later quote as long as for the first, where something else held it up in between', async () => {
			const p = await up({
				units: [await coinOf(1, 9_000_000n), await coinOf(2, 9_000_000n)]
			});
			const quote = async (): Promise<unknown> =>
				p.ask(p.toAsset(plain(p, ++seed, MILLION)));
			await p.receives(5_000_000);
			expect(await quote()).not.to.equal(undefined);
			await p.keep(WISH);
			p.claims = { rate: 10, needed: 1 };
			p.clock.now += 600_000;
			await p.price();
			await p.mine();
			expect((await p.kept()).reason).to.equal('SPLIT_AFTER_PAYMENT');
			p.clock.now += 2 * HOUR;
			await p.price();
			expect(await quote()).not.to.equal(undefined);
			p.claims = { rate: 10, needed: 0 };
			await p.mine();
			expect((await p.kept()).reason).to.equal('SPLIT_AFTER_SWITCH');
			expect(p.splits()).to.deep.equal([]);
		});

		it('for a quote an hour from when a split is due, however long there were quotes before', async () => {
			const units = await Promise.all(
				Array.from({ length: 9 }, (_, n) => coinOf(n + 1, 9_000_000n))
			);
			const p = await up({ units });
			await p.receives(5_000_000);
			await p.keep(WISH);
			await p.mine(6);
			const next = async (): Promise<void> => {
				p.clock.now += 11 * 60_000;
				await p.price();
				await p.ask(p.toAsset(plain(p, ++seed, MILLION)));
				await p.pass();
			};
			for (let looks = 0; looks < 7; looks++) await next();
			await claimed(p, 6);
			await next();
			expect(p.splits()).to.have.length(1);
			expect((await p.kept()).reason).to.equal('SPLIT_AFTER_SWITCH');
			for (let looks = 0; looks < 6; looks++) await next();
			expect(p.splits()).to.have.length(2);
		});

		it('for no wallet that has a quote for a payment', async () => {
			const p = await up({ units: [await coinOf(1, 9_000_000n)] });
			asset(p, ++seed, { units: [600_000n, 400_000n], row: MILLION });
			await p.receives(5_000_000);
			expect(await p.ask(p.toBePaid(1_000))).not.to.equal(undefined);
			await p.keep(WISH);
			expect(p.splits()).to.have.length(1);
		});

		it('while payments need the coin', async () => {
			const p = await up({ claims: { rate: 10, needed: 1 } });
			await p.receives(5_000_000);
			await p.keep(WISH);
			await p.mine(3);
			expect(p.server.sent).to.deep.equal([]);
			expect(await p.kept()).to.deep.include({
				enoughFor: 0,
				missingSats: 0,
				reason: 'SPLIT_AFTER_PAYMENT'
			});
			p.claims!.needed = 0;
			await p.mine();
			expect(p.splits()).to.have.length(1);
		});

		it('for no payment where the coin is of taproot, which pays for none', async () => {
			const p = await up({ claims: { rate: 10, needed: 2 } });
			await p.receives(4_100);
			await p.receives(5_000_000, { to: p.scripts.taproot });
			await p.keep(WISH);
			expect(p.splits()).to.have.length(1);
		});

		it('and are looked at again in a minute where no block says that the wait is over', async () => {
			const p = await up({ claims: { rate: 10, needed: 1 } });
			const looksAgain = async (): Promise<boolean> => {
				const { setTimeout } = globalThis;
				let soon = false;
				globalThis.setTimeout = ((run: () => void, ms?: number) => {
					soon ||= ms === 60_000;
					return setTimeout(run, ms);
				}) as typeof setTimeout;
				await p.pass().finally(() => Object.assign(globalThis, { setTimeout }));
				return soon;
			};
			await p.keep(WISH);
			expect((await p.kept()).reason).to.equal('COINS_SHORT');
			expect(await looksAgain()).to.equal(false);
			await p.receives(NEEDS, { height: 0 });
			expect((await p.kept()).reason).to.equal('COINS_UNCONFIRMED');
			expect(await looksAgain()).to.equal(true);
			p.server.mine();
			await p.refresh();
			expect((await p.kept()).reason).to.equal('SPLIT_AFTER_PAYMENT');
			expect(await looksAgain()).to.equal(true);
			switching(p, { state: 'pending' });
			expect((await p.kept()).reason).to.equal('SPLIT_AFTER_SWITCH');
			expect(await looksAgain()).to.equal(true);
			p.channels.pop();
			p.claims!.needed = 0;
			for (const answers of ['refuses', 'well'] as const) {
				p.server.answers = answers;
				expect(await looksAgain()).to.equal(answers === 'refuses');
				expect((await p.kept()).split).not.to.equal(null);
			}
		});

		it('while the primary is stopped, for as long as that is', async () => {
			const p = await up();
			await p.receives(5_000_000);
			await p.post('/primary/stop', {});
			await p.keep(WISH);
			await p.mine(3);
			expect(p.server.sent).to.deep.equal([]);
			expect(await p.kept()).to.deep.include({
				missingSats: 0,
				reason: 'PRIMARY_STOPPED'
			});
			await p.post('/primary/resume', {});
			await p.mine();
			expect(p.splits()).to.have.length(1);
		});
	});

	describe('are never made out of', () => {
		const nested = payments.p2sh({
			hash: Buffer.alloc(20, 1),
			network: networks.regtest
		});
		/** How to add one, and what is made of the coin beside it where that is not all of it. */
		const KINDS: [
			string,
			(p: CoinsPrimary, sats: number) => Promise<void>,
			number[]?
		][] = [
			[
				'one that the operator froze',
				async (p, sats): Promise<void> => freeze(p, await p.receives(sats))
			],
			[
				'one that a switch holds',
				async (p, sats): Promise<void> =>
					freeze(p, await p.receives(sats), 'ts-tap-fee:ln:ab')
			],
			[
				'one that the engine keeps for a claim',
				async (p, sats): Promise<void> =>
					freeze(p, await p.receives(sats), PLEDGE),
				// It is one of the small ones.
				[...MADE.slice(1, 8), 42_400]
			],
			[
				'one without a block',
				async (p, sats): Promise<void> =>
					void (await p.receives(sats, { height: 0 }))
			],
			[
				'one of a kind that no switch takes',
				async (p, sats): Promise<void> => {
					p.also.push({
						tx_hash: 'cd'.repeat(32),
						tx_pos: 0,
						value: sats,
						height: 1,
						address: nested.address!
					});
					await p.refresh();
				}
			],
			[
				'one that carries units',
				async (p, sats): Promise<void> => {
					const coin = await coinOf(1, 50n, BigInt(sats));
					await p.holds(coin);
					const [tx_hash] = coin.record.anchorOutPoint.split(':');
					p.also.push({ tx_hash, tx_pos: 0, value: sats, height: 1 });
					await p.refresh();
				}
			]
		];
		for (const [name, add, made = MADE] of KINDS)
			it(`${name}, however large it is`, async () => {
				const p = await up();
				await add(p, 5_000_000);
				const point = await p.receives(NEEDS);
				const before = frozen(p);
				await p.keep(WISH);
				const [split, ...more] = p.splits();
				expect(more).to.deep.equal([]);
				expect(split.coin).to.equal(point);
				expect(split.sats).to.deep.equal(made);
				expect(frozen(p)).to.include.members(before);
				const other = await up();
				await add(other, 5_000_000);
				await other.keep(WISH);
				await other.pass();
				expect(other.server.sent).to.deep.equal([]);
			});

		it('several that are too small, though they would do together', async () => {
			const p = await up();
			for (let i = 0; i < 5; i++) await p.receives(LEAST - 1);
			await p.keep({ channels: 1, sats: 1_000_000 });
			await p.mine();
			for (const { sats } of p.splits())
				expect(sats.length).to.be.greaterThan(1);
			expect((await p.kept()).reason).to.not.equal('COINS_UNCONFIRMED');
		});
	});

	describe('are made with one transaction, once', () => {
		/** The wish is met by one split, all of it is let go, and nothing else was ever sent. */
		const isDone = async (p: CoinsPrimary): Promise<void> => {
			await p.mine(8);
			const [split, ...more] = p.splits();
			expect(more).to.deep.equal([]);
			expect(split.sats).to.deep.equal(MADE);
			expect(frozen(p)).to.deep.equal([]);
			expect(Object.keys(p.coinRows()).sort()).to.deep.equal(['day', 'keep']);
			expect(await p.kept()).to.deep.include({
				enoughFor: 2,
				missingSats: 0,
				split: null,
				reason: null,
				lastDay: { splits: 1, feeSats: FEE }
			});
		};
		/** A primary with the wish that ends after so many writes and sends, once the payment has its block. */
		const ending = async (
			endsAfter?: number
		): Promise<{ p: CoinsPrimary; acts: number }> => {
			const p = await up();
			await p.keep(WISH);
			await p.receives(NEEDS, { height: 0 });
			const { commits } = p.life;
			if (endsAfter) p.life.endsAfter = commits + endsAfter;
			await p.mine(7);
			return { p, acts: p.life.commits - commits };
		};

		it('wherever the daemon stops in between', async () => {
			const whole = await ending();
			await isDone(whole.p);
			expect(whole.acts).to.be.above(6);
			for (let stop = 1; stop <= whole.acts; stop++) {
				const { p } = await ending(stop);
				expect(p.life.over, `stop ${stop}`).to.be.true;
				await isDone(await again(p));
			}
		});

		it('where the answer to it is lost', async () => {
			const p = await up();
			p.server.answers = 'loses';
			await p.receives(NEEDS);
			await p.keep(WISH);
			await p.pass();
			await p.pass();
			expect(new Set(p.server.sent).size).to.equal(1);
			expect(await p.kept()).to.deep.include({ enoughFor: 2, reason: null });
			p.server.answers = 'well';
			await isDone(p);
		});

		it('where the server takes it only later, which is no fault of the module', async () => {
			let p = await up();
			p.server.answers = 'refuses';
			await p.receives(NEEDS);
			await p.keep(WISH);
			await p.mine(3);
			expect(p.server.sent.length).to.be.above(3);
			expect(new Set(p.server.sent).size).to.equal(1);
			const { split, reason } = await p.kept();
			expect(split!.confirmations).to.equal(0);
			expect(reason).to.equal(null);
			const { failing } = await p.get<{ failing: unknown[] }>('/info');
			expect(failing).to.deep.equal([]);
			// Nothing else gets the coin meanwhile, also after a restart.
			p = await again(p);
			expect(frozen(p)).to.have.length(1);
			p.server.answers = 'well';
			await isDone(p);
		});

		/** Has a server know less of a split than it did. Answers what ends that. */
		const LESS: [
			string,
			(p: CoinsPrimary, split: Sent) => Promise<() => void>
		][] = [
			[
				'is too slow for a look',
				async (p): Promise<() => void> => {
					p.server.slow = true;
					await p.pass();
					return () => void (p.server.slow = false);
				}
			],
			[
				'is five blocks behind',
				async (p, { txid, coin }): Promise<() => void> => {
					const back = p.server.lacks(txid, coin.slice(0, 64));
					await p.mine(5);
					return back;
				}
			],
			[
				'is another that catches up from ten blocks behind',
				async (p, { txid, coin }): Promise<() => void> => {
					const back = p.server.lacks(txid, coin.slice(0, 64));
					p.chain.height -= 10;
					await p.mine(9);
					return back;
				}
			]
		];
		for (const [server, less] of LESS)
			for (const stands of [
				'refused so far',
				'without a block',
				'two blocks deep',
				'dropped with a switch that rests on it'
			])
				it(`where one is ${stands} and the server ${server}`, async () => {
					const p = await up();
					if (stands === 'refused so far') p.server.answers = 'refuses';
					await p.receives(NEEDS);
					await p.keep(WISH);
					const [split] = p.splits();
					if (stands === 'two blocks deep') await p.mine(2);
					if (stands === 'dropped with a switch that rests on it')
						for (const txid of [p.server.spend(`${split.txid}:8`), split.txid])
							p.server.forget(txid);
					const back = await less(p, split);
					expect(await p.kept()).to.deep.include({
						lastDay: { splits: 1, feeSats: FEE }
					});
					expect((await p.kept()).split!.txid).to.equal(split.txid);
					expect(frozen(p)).to.deep.equal([claimOf(p)]);
					back();
					// Another split would be another transaction now.
					p.server.answers = 'well';
					p.claims = { rate: 30, needed: 0 };
					await p.pass();
					expect(p.splits()).to.deep.equal([split]);
					expect(p.server.blocksOf(split.txid)).not.to.equal(undefined);
					p.claims = { rate: 10, needed: 0 };
					await isDone(p);
				});

		it('where it is there again between two questions of one look', async () => {
			const p = await paid(NEEDS);
			await p.mine(5);
			const back = p.server.lacks(p.splits()[0].txid);
			const { electrum } = p.wallet;
			const ask = electrum.getAddressHistory;
			electrum.getAddressHistory = async (asked): ReturnType<typeof ask> => {
				const answer = await ask(asked);
				back();
				return answer;
			};
			await p.mine();
			expect((await p.kept()).lastDay!.splits).to.equal(1);
			await isDone(p);
		});

		for (const [who, tag] of [
			['a switch', 'ts-tap-fee:ln:77'],
			['the operator', undefined]
		] as const)
			for (const restarts of [false, true])
				it(`and not while ${who} has its coin, which was let go by hand${restarts ? ' under an older version' : ''}`, async () => {
					let p = await up();
					p.server.answers = 'refuses';
					// A second coin of the same payment, which is none of the split's.
					const script = p.scripts.home;
					const outs = [NEEDS, 1_000].map((sats) => ({ script, sats }));
					const point = `${p.server.pay(outs, p.chain.height)}:0`;
					await p.refresh();
					await p.keep(WISH);
					await unfreeze(p, point);
					await freeze(p, point, tag);
					// An older version knows nothing of the split, and left its row.
					if (restarts) p = await again(p);
					p.server.answers = 'well';
					const { length } = p.server.sent;
					await p.mine(3);
					// The switch is out, and the mempool drops it before the wallet looks again.
					const other = p.server.spend(point);
					await p.refresh();
					await p.pass();
					p.server.forget(other);
					await p.pass();
					expect(p.server.sent).to.have.length(length);
					expect(frozen(p)).to.deep.equal([tag]);
					expect((await p.kept()).split!.confirmations).to.equal(0);
					await p.refresh();
					await unfreeze(p, point);
					await p.pass();
					expect(frozen(p)).to.deep.equal([claimOf(p)]);
					await isDone(p);
				});

		it('with a coin that was let go by hand and that nobody has taken', async () => {
			const p = await up();
			p.server.answers = 'refuses';
			const point = await p.receives(NEEDS);
			await p.keep(WISH);
			await unfreeze(p, point);
			// Payments may count on it by now, and never wait for a split.
			p.claims!.needed = 1;
			const { length } = p.server.sent;
			await p.pass();
			expect(frozen(p)).to.deep.equal([]);
			expect(p.server.sent).to.have.length(length);
			p.claims!.needed = 0;
			await p.pass();
			expect(frozen(p)).to.deep.equal([claimOf(p)]);
			p.server.answers = 'well';
			await isDone(p);
		});

		it('where two run over the same rows', async () => {
			const p = await up();
			const other = await up({ beside: p });
			await p.receives(NEEDS);
			await other.refresh();
			await p.keep(WISH);
			await Promise.all([other.pass(), p.pass(), other.pass(), p.pass()]);
			expect(new Set(p.server.sent).size).to.equal(1);
			await other.mine();
			await p.refresh();
			await isDone(p);
			await other.refresh();
			await other.pass();
			expect(new Set(p.server.sent).size).to.equal(1);
		});

		it('where another looks while the first claims the coin or signs, and no claim is left', async () => {
			for (const moment of ['before', 'after'] as const) {
				const p = await up();
				const other = await up({ beside: p });
				await p.receives(NEEDS);
				await other.refresh();
				const { freezeUtxoIfUnfrozen } = p.wallet;
				let done = false;
				const looks = async (when: typeof moment): Promise<void> => {
					if (done || when !== moment) return;
					done = true;
					const { split } = p.coinRows();
					other.node.emit('block:processed', p.chain.height);
					await until(() => p.coinRows().split !== split, 'the other to act');
				};
				p.wallet.freezeUtxoIfUnfrozen = async (
					...args: Parameters<typeof freezeUtxoIfUnfrozen>
				): ReturnType<typeof freezeUtxoIfUnfrozen> => {
					await looks('before');
					const answer = await freezeUtxoIfUnfrozen.apply(p.wallet, args);
					await looks('after');
					return answer;
				};
				await p.keep(WISH);
				expect(done, moment).to.be.true;
				expect(p.server.sent, moment).to.deep.equal([]);
				expect(frozen(p), moment).to.deep.equal([]);
				await p.mine();
				await isDone(p);
			}
		});

		it('where the block that it was in is replaced', async () => {
			const p = await paid(NEEDS);
			await p.mine(3);
			const [{ txid }] = p.splits();
			expect((await p.kept()).split!.confirmations).to.equal(3);
			p.server.unmine(4);
			// Its own block and that of the coin it splits, and the new one has neither.
			p.server.full = true;
			const { length } = p.server.sent;
			await p.mine(2);
			expect((await p.kept()).split).to.deep.include({
				txid,
				confirmations: 0
			});
			expect(p.server.sent.length).to.be.above(length);
			p.server.full = false;
			await isDone(p);
		});

		it('where fees rise above what it pays, however long they stay there', async () => {
			const p = await up();
			await p.receives(NEEDS);
			p.server.full = true;
			await p.keep(WISH);
			for (let block = 0; block < 200; block++) {
				if (block === 20) p.claims = { rate: 45, needed: 0 };
				p.clock.now += 600_000;
				await p.mine();
			}
			expect(new Set(p.server.sent).size).to.equal(1);
			const { split, satPerVbyte } = await p.kept();
			expect(split).to.deep.include({
				feeSats: FEE,
				at: NOON,
				confirmations: 0
			});
			expect(satPerVbyte).to.equal(45);
			// A wish that is taken back does not end it.
			await p.keep(null);
			await p.mine(2);
			expect(p.coinRows()).to.have.property('split');
			p.claims = { rate: 10, needed: 0 };
			p.server.full = false;
			await p.mine(6);
			expect(p.coinRows()).to.not.have.property('split');
			expect(frozen(p)).to.deep.equal([]);
			expect(p.server.blocksOf(split!.txid)).to.equal(6);
		});
	});

	describe('are let go again', () => {
		/**
		 * Has something happen once the module has claimed the coin, as it asks
		 * whether that is still there. A function that comes back is called when
		 * the server has answered.
		 */
		const onceClaimed = (p: CoinsPrimary, then: () => unknown): void => {
			const { electrum } = p.wallet;
			const { listUnspentAddressScriptHashes: list } = electrum;
			let done = false;
			electrum.listUnspentAddressScriptHashes = async (
				...args: Parameters<typeof list>
			): ReturnType<typeof list> => {
				let after: unknown;
				if (!done && frozen(p).some((tag) => String(tag).includes('coins/'))) {
					done = true;
					after = await then();
				}
				const answer = list.apply(electrum, args);
				if (typeof after === 'function') after();
				return answer;
			};
		};
		const isFree = async (p: CoinsPrimary, what?: string): Promise<void> => {
			expect(p.server.sent, what).to.deep.equal([]);
			expect(frozen(p), what).to.deep.equal([]);
			expect(p.coinRows(), what).to.not.have.property('split');
			expect(p.coinRows(), what).to.not.have.property('day');
		};

		it('where a wallet begins a switch, a payment needs the coin, or the operator thinks better of it', async () => {
			for (const [what, then] of [
				[
					'a switch',
					(p: CoinsPrimary): unknown =>
						plain(p, 0x71, {
							...MILLION,
							conversion: { state: 'pending' } as ChannelRow['conversion']
						})
				],
				[
					'a payment',
					(p: CoinsPrimary): unknown => (p.claims = { rate: 10, needed: 2 })
				],
				[
					'a quote for a switch',
					async (p: CoinsPrimary): Promise<void> => {
						const quote = await p.ask(p.toAsset(plain(p, 0x73, MILLION)));
						expect(quote).not.to.equal(undefined);
					}
				],
				[
					'units that turn out to lie on it',
					async (p: CoinsPrimary): Promise<void> => {
						const [anchorOutPoint] = pointsOf(p, NEEDS);
						await put(p, await coinOf(2, 50n), { anchorOutPoint });
					}
				],
				['a stop', (p: CoinsPrimary): unknown => p.post('/primary/stop', {})],
				[
					'no wish',
					(p: CoinsPrimary): unknown => p.post('/primary/coins', { keep: null })
				],
				[
					'another who spends it',
					(p: CoinsPrimary): unknown => p.server.spend(pointsOf(p, NEEDS)[0])
				],
				[
					'a server that does not answer',
					(p: CoinsPrimary): unknown => (p.chain.down = true)
				],
				[
					'a server that does not answer this once',
					(p: CoinsPrimary): unknown => {
						p.chain.down = true;
						return (): unknown => (p.chain.down = false);
					}
				]
			] as const) {
				const p = await up({ units: [await coinOf(1, 9_000_000n)] });
				await p.receives(NEEDS);
				// It is too small to be split, and does for a switch.
				await p.receives(STAND);
				let done = false;
				onceClaimed(p, async () => {
					const after = await then(p);
					done = true;
					return after;
				});
				await p.keep(WISH);
				expect(done, what).to.be.true;
				await isFree(p, what);
			}
		});

		it('where a payment needs more coins than would be left', async () => {
			const p = await up({ claims: { rate: 10, needed: 1 } });
			let claims = 0;
			onceClaimed(p, () => claims++);
			await p.receives(NEEDS);
			await p.keep(WISH);
			await isFree(p);
			expect(claims).to.equal(0);
			// With another coin for it, the large one is split.
			await p.receives(SMALL);
			await p.mine();
			expect(p.splits()).to.have.length(1);
			// An engine that takes no payments in units needs none, and counts none.
			const none = { rate: 10, needed: 0, ready: 0 };
			expect(
				(await paid(NEEDS, WISH, { claims: none })).splits()
			).to.have.length(1);
		});

		it('where somebody else spent the coin, once that is six blocks deep, with its count', async () => {
			const p = await up();
			p.server.answers = 'refuses';
			const point = await p.receives(NEEDS);
			await p.keep(WISH);
			expect(p.coinRows()).to.have.property('split');
			p.server.answers = 'well';
			const { length } = p.server.sent;
			p.server.spend(point);
			await p.pass();
			await p.mine(5);
			expect(p.server.sent).to.have.length(length);
			expect(p.coinRows()).to.have.property('split');
			expect((await p.kept()).lastDay!.splits).to.equal(1);
			await p.mine();
			expect(p.coinRows()).to.not.have.property('split');
			expect(frozen(p)).to.deep.equal([]);
			expect(await p.kept()).to.deep.include({
				split: null,
				missingSats: NEEDS,
				reason: 'COINS_SHORT',
				lastDay: { splits: 0, feeSats: 0 }
			});
		});

		it('where the coin itself is on no chain for six blocks, but by no server that fails', async () => {
			const p = await paid(NEEDS);
			const [{ txid, coin }] = p.splits();
			const its = [txid, coin.slice(0, 64)];
			p.chain.down = true;
			await p.mine(7);
			expect(p.coinRows()).to.have.property('split');
			p.chain.down = false;
			p.server.unmine(7);
			const back = p.server.lacks(...its);
			await p.mine(5);
			// There again for one look, and the six blocks begin anew.
			back();
			await p.pass();
			p.server.lacks(...its);
			await p.mine(5);
			expect(p.coinRows()).to.have.property('split');
			await p.mine();
			expect(p.coinRows()).to.not.have.property('split');
			expect(frozen(p)).to.deep.equal([]);
			expect((await p.kept()).lastDay!.splits).to.equal(0);
		});

		/** A look at which the server answers so many questions, and then no more, or all but one. Answers how many there were. */
		const lookWith = async (
			p: CoinsPrimary,
			answers: number,
			then: 'none' | 'all but one'
		): Promise<number> => {
			const { wallet } = p;
			const { getAddressHistory } = wallet.electrum;
			const { fetchTransactionDetails } = wallet;
			let asked = 0;
			const counted =
				<A extends unknown[], R>(ask: (...args: A) => R) =>
				(...args: A): R => {
					asked++;
					p.chain.down =
						then === 'none' ? asked > answers : asked === answers + 1;
					return ask(...args);
				};
			Object.assign(wallet.electrum, {
				getAddressHistory: counted(getAddressHistory)
			});
			Object.assign(wallet, {
				fetchTransactionDetails: counted(fetchTransactionDetails)
			});
			await p.pass();
			Object.assign(wallet.electrum, { getAddressHistory });
			Object.assign(wallet, { fetchTransactionDetails });
			p.chain.down = false;
			return asked;
		};
		it('by no look in which the server falls silent, or has no answer once, whatever it said before', async () => {
			for (const [what, happens] of [
				['is six blocks deep', async (p): Promise<void> => p.mine(5)],
				[
					'is on no chain, and its coin neither',
					async (p, { txid, coin }): Promise<void> =>
						void p.server.lacks(txid, coin.slice(0, 64))
				],
				[
					'lost its coin six blocks ago',
					async (p, { coin }): Promise<void> => {
						p.server.spend(coin);
						await p.mine(5);
					}
				]
			] as [string, (p: CoinsPrimary, split: Sent) => Promise<void>][]) {
				const p = await paid(NEEDS);
				await happens(p, p.splits()[0]);
				p.server.mine();
				const before = p.coinRows();
				let answers = 0;
				while ((await lookWith(p, answers, 'none')) > answers) {
					expect(p.coinRows(), `${what}, ${answers}`).to.deep.equal(before);
					await lookWith(p, answers, 'all but one');
					expect(p.coinRows(), `${what}, not ${answers}`).to.deep.equal(before);
					answers++;
				}
				expect(answers, what).to.be.above(1);
				expect(p.coinRows(), what).to.not.deep.equal(before);
			}
		});
	});

	it('are there for a wallet that asks for a switch, also before they have a block', async () => {
		const p = await up({ units: [await coinOf(1, 9_000_000n)] });
		await p.receives(NEEDS);
		p.server.full = true;
		await p.keep(WISH);
		await p.refresh();
		expect((await p.kept()).split!.confirmations).to.equal(0);
		expect(await p.ask(p.toAsset(plain(p, 0x72, MILLION)))).not.to.equal(
			undefined
		);
	});

	describe('are told of', () => {
		it('when a split begins or ends, or the reason for none is another, and at no other block', async () => {
			const p = await up();
			const quiet = async (blocks: number): Promise<void> => {
				const before = p.told();
				await p.mine(blocks);
				await p.look();
				expect(p.told()).to.equal(before);
			};
			const tells = async (what: () => Promise<unknown>): Promise<void> => {
				const before = p.told();
				await what();
				await p.look();
				expect(p.told()).to.be.above(before);
			};
			await p.look();
			await quiet(3);
			await tells(() => p.keep(WISH));
			await quiet(10);
			await p.receives(NEEDS, { height: 0 });
			await tells(() => p.kept());
			await tells(() => p.mine());
			await quiet(0);
			// Until its first block the free coins are too few, which is a warning.
			await tells(() => p.mine());
			await quiet(4);
			await tells(() => p.mine());
			await quiet(10);
		});

		it('by a daemon that starts again only where there is something to tell', async () => {
			let p = await again(await settled(NEEDS));
			await p.mine(3);
			await p.look();
			expect(p.told()).to.equal(0);
			expect(await p.kept()).to.deep.include({ enoughFor: 2, reason: null });
			expect(p.splits()).to.have.length(1);
			await p.keep({ ...WISH, channels: 5 });
			p = await again(p);
			await p.look();
			expect(p.told()).to.equal(1);
		});
	});
});
