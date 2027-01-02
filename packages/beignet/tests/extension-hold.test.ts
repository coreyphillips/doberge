import * as native from 'beignet/lightning';
import { expect } from 'chai';
import type {
	AssetExtensionHistory,
	AssetExtensionHold
} from '../src/extension';
import { allRows, engineFits, plain, viewOf } from './extension-harness';
import {
	A,
	B,
	type Opened,
	ORDINARY,
	WALLET,
	World
} from './extension-hold-fixture';
import {
	catchLooks,
	coins,
	DAY as TODAY,
	offerOf
} from './extension-primary-fixture';
import { DAY, standInHosts } from './extension-switch-fixture';

/** What a channel of 300,000 sats keeps of the wallet's: its reserve, and ten payments. */
const KEEPS = 6_550;
/** The fee of a switch at six sats a vbyte, one and a half times the fast estimate. */
const SWITCH = 4_500;
const OVER = ['done', 'failed'];
const OTHER_WALLET = '03' + '5e'.repeat(32);

describe('holding an asset with @doberge/beignet/extension', function () {
	this.timeout(60_000);
	let hosts: (() => void) | undefined;
	before(function () {
		if (!engineFits()) this.skip();
		hosts = standInHosts();
	});
	after(() => hosts?.());
	let undo: () => void;
	let worlds: World[];
	beforeEach(() => {
		undo = catchLooks();
		worlds = [];
	});
	afterEach(async () => {
		for (const world of worlds) await world.stop();
		undo();
	});
	const up = async (
		given: Parameters<World['open']>[0] = {}
	): Promise<World> => {
		const world = new World();
		worlds.push(world);
		return world.open(given);
	};
	const historyOf = async (
		{ wallet }: World,
		unit: string
	): Promise<AssetExtensionHistory['rows']> =>
		(await wallet.get<AssetExtensionHistory>(`/history?unit=${unit}`)).rows;
	/** One channel was opened for one hold, one payment went into it, and the asset is there. */
	const holdsOnce = async (
		world: World,
		act: AssetExtensionHold,
		assetId = A
	): Promise<Opened> => {
		expect(act, act.reason ?? '').to.include({ phase: 'done', assetId });
		const row = await world.row(assetId);
		expect(row).to.include({ stage: 'ready', reason: null, progress: null });
		expect(row.channels.map(({ channelId }) => channelId)).to.deep.equal([
			act.channelId
		]);
		expect((await world.state()).bitcoinChannels).to.deep.equal([]);
		return world.find(act.channelId!);
	};

	describe('POST /hold/quote', () => {
		it('says what goes across, what it costs and what stays, and begins nothing', async () => {
			const world = await up();
			const before = [allRows(world.wallet.rows), allRows(world.primary.rows)];
			const quote = await world.quote();
			expect(quote).to.deep.include({
				assetId: A,
				keepsSats: KEEPS,
				// The switch, and the primary's fee of the payment: a sat and a bit.
				feeSats: SWITCH + 2,
				receiveUnits: '262499',
				blocks: 6,
				now: world.clock.ms,
				expiresAt: world.clock.ms + 600_000
			});
			// What buys a unit of a sat comes beside these two, and little more.
			expect(quote.movesSats).to.be.within(
				KEEPS + SWITCH + 1,
				KEEPS + SWITCH + 5
			);
			expect(quote.quoteId).to.match(/^[0-9a-f]{64}$/);
			expect(Object.keys(quote)).to.have.members([
				'quoteId',
				'assetId',
				'movesSats',
				'feeSats',
				'keepsSats',
				'buysSats',
				'receiveUnits',
				'blocks',
				'expiresAt',
				'now'
			]);
			expect(quote.buysSats).to.equal(
				Math.max(0, quote.movesSats - KEEPS - SWITCH)
			);
			expect(quote.buysSats).to.be.within(1, 5);
			expect([
				allRows(world.wallet.rows),
				allRows(world.primary.rows)
			]).to.deep.equal(before);
			expect(world.opens).to.deep.equal([]);
		});

		it('asks for a channel in which so many units can be received', async () => {
			const world = await up();
			const quote = await world.quote(A, { receiveUnits: '400000' });
			expect(Number(quote.receiveUnits)).to.be.within(400_000, 410_000);
			// A hundredth of 460,000 and ten payments.
			expect(quote.keepsSats).to.equal(4_600 + 3_550);
			const { id } = await world.hold(quote);
			await world.reaches(id, ['opening']);
			expect(world.opens).to.deep.equal([
				{ peer: WALLET, fundingSatoshis: 460_000n, announce: false }
			]);
			for (const [receiveUnits, code] of [
				['6000000', 'PRIMARY_SHORT'],
				['0', 'INVALID_PARAMS'],
				[5, 'INVALID_PARAMS']
			])
				expect(
					(
						await world.wallet.refused('/hold/quote', {
							assetId: B,
							receiveUnits
						})
					).code
				).to.equal(code);
		});

		it('counts the blocks that the engine asks of the opening, where it says so', async () => {
			const world = await up();
			const asked: bigint[] = [];
			Object.assign(world.wallet.node, {
				finalOpeningDepth: (sats: bigint): number => {
					asked.push(sats);
					return 1;
				}
			});
			const quote = await world.quote();
			expect(quote.blocks).to.equal(1 + 3);
			const { id } = await world.hold(quote);
			const opening = await world.reaches(id, ['opening']);
			// The wallet brings nothing to it.
			expect(new Set(asked)).to.deep.equal(new Set([0n]));
			expect(opening.needed).to.equal(1);
			// What the channel itself says counts before that.
			const [row] = world.rowsOf(world.opened[0]);
			Object.assign(row, { minimumDepth: 2 });
			world.sign();
			await world.pass();
			expect((await world.row()).progress).to.include({
				step: 'opening',
				needed: 2
			});
		});

		it('is refused with what is missing, and on whose side', async () => {
			const world = await up({ ordinary: 9_000 });
			const { movesSats, feeSats } = { movesSats: 11_052, feeSats: 2 };
			const short = await world.wallet.refused('/hold/quote', { assetId: A });
			expect(short.code).to.equal('BITCOIN_CHANNEL_SHORT');
			const { side, sats } = short.details!.needs as {
				side: string;
				sats: number;
			};
			expect(side).to.equal('wallet');
			expect(sats).to.be.within(
				movesSats + feeSats - 9_000 - 3,
				movesSats + feeSats - 9_000 + 3
			);
			// With what is missing, and no sat more, it is given.
			world.ordinary.spendableOutboundMsat = 1000n * BigInt(9_000 + sats) - 1n;
			expect(
				(await world.wallet.refused('/hold/quote', { assetId: A })).details
			).to.deep.include({ needs: { side: 'wallet', sats: 1 } });
			world.ordinary.spendableOutboundMsat = 1000n * BigInt(9_000 + sats);
			await world.quote();
		});

		it('is refused without a bitcoin channel that could pay', async () => {
			const world = await up({ ordinary: null });
			const refused = async (): Promise<string> =>
				(await world.wallet.refused('/hold/quote', { assetId: A })).code;
			expect(await refused()).to.equal('BITCOIN_CHANNEL_MISSING');
			// One that can switch is not one that pays into another.
			world.addPlain(200_000);
			expect(await refused()).to.equal('BITCOIN_CHANNEL_MISSING');
			world.addOrdinary(ORDINARY);
			world.ordinary.state = 'AWAITING_REESTABLISH';
			expect(await refused()).to.equal('CHANNEL_SETTLING');
		});

		it('is refused by the word of the primary, in the order that it looks', async () => {
			const world = await up();
			const { primary } = world;
			const refused = async (assetId = A): Promise<string> =>
				(await world.wallet.refused('/hold/quote', { assetId })).code;
			expect(await refused('ee'.repeat(32))).to.equal('ASSET_UNKNOWN');
			expect(await refused('no ID')).to.equal('ASSET_UNKNOWN');
			await primary.post('/primary/stop', {});
			expect(await refused()).to.equal('PRIMARY_STOPPED');
			await primary.post('/primary/wallets', { wallets: [OTHER_WALLET] });
			expect(await refused()).to.equal('WALLET_NOT_NAMED');
			await primary.post('/primary/wallets', {
				wallets: [OTHER_WALLET, WALLET]
			});
			await primary.post('/primary/resume', {});
			await world.quote();
			// Of this one it has units, and may sell none of them today.
			await primary.offer(
				offerOf({
					room: { sharePpm: 500_000, maxUnits: '5000000' },
					maxUnitsOut: '299999'
				})
			);
			expect(await refused()).to.equal('PRIMARY_LIMIT');
			// Nobody could be paid in a channel that it brings no units to.
			await primary.offer(offerOf());
			expect(await refused()).to.equal('PRIMARY_SHORT');
		});

		it('tells a primary that is away from one that is too old', async () => {
			const world = await up();
			world.deaf = [4];
			expect(
				(await world.wallet.refused('/hold/quote', { assetId: A })).code
			).to.equal('PRIMARY_OUTDATED');
			world.deaf = [1, 2, 3, 4];
			expect(
				(await world.wallet.refused('/hold/quote', { assetId: A })).code
			).to.equal('PEER_UNREACHABLE');
			world.connect(false);
			expect(
				(await world.wallet.refused('/hold/quote', { assetId: A })).code
			).to.equal('PEER_UNREACHABLE');
		});

		it('leaves the coins alone that the primary keeps for claims', async () => {
			const few = Array.from({ length: 5 }, () => 20_000);
			const world = await up({ coins: [400_000, ...few] });
			const claims = (ready: number, needed: number): void => {
				Object.assign(world.primary.node, {
					getFinalSponsorStatus: () => ({
						ready,
						needed,
						coinSatoshis: 20_000n,
						ratePerVbyte: 4
					})
				});
			};
			const refused = async (): Promise<string> =>
				(await world.wallet.refused('/hold/quote', { assetId: A })).code;
			claims(6, 5);
			await world.quote();
			// The largest goes, and its change is no claim before its block.
			claims(6, 6);
			expect(await refused()).to.equal('PRIMARY_SHORT');
			// A node that is short of them gets no shorter.
			claims(6, 7);
			expect(await refused()).to.equal('PRIMARY_SHORT');
			// The operator wants coins for the way back of one channel, and has them.
			claims(6, 0);
			await world.primary.post('/primary/coins', {
				keep: { channels: 1, sats: 300_000 }
			});
			const enough = async (): Promise<number | null | undefined> =>
				(await world.primary.view()).coins.keep?.enoughFor;
			expect(await enough()).to.equal(1);
			expect(await refused()).to.equal('PRIMARY_SHORT');
			// Another coin does what the one that goes did.
			await coins(world.primary, [400_000, 350_000, ...few]);
			await world.quote();
			await coins(world.primary, [400_000, ...few]);
			expect(await refused()).to.equal('PRIMARY_SHORT');
			await world.primary.post('/primary/coins', { keep: null });
			await world.quote();
		});
	});

	describe('the act', () => {
		it('is one from its first step to its last, and one channel, one payment and one switch', async () => {
			const world = await up();
			const before = world.sats();
			const quote = await world.quote();
			const begun = await world.hold(quote);
			expect(begun).to.include({
				id: quote.quoteId,
				assetId: A,
				phase: 'asking',
				movesSats: quote.movesSats,
				feeSats: quote.feeSats,
				keepsSats: KEEPS,
				channelId: null,
				reason: null
			});
			const seen: string[] = [];
			const look = async (act: AssetExtensionHold): Promise<void> => {
				const state = await world.state();
				const row = state.assets.find(({ assetId }) => assetId === A)!;
				if (act.phase === 'done') return;
				const { stage, progress, reason, channels, balance } = row;
				expect({ stage, reason }).to.deep.equal({
					stage: 'setting-up',
					reason: null
				});
				expect(balance).to.include({ units: '0', reason: null });
				expect(channels.map(({ channelId }) => channelId)).to.deep.equal(
					act.channelId ? [act.channelId] : []
				);
				expect(state.bitcoinChannels).to.deep.equal([]);
				if (seen.at(-1) !== progress!.step) seen.push(progress!.step);
			};
			await look(begun);
			for (let n = 0; n < 40 && !seen.includes('done'); n++) {
				const act = await world.reaches(quote.quoteId, [
					'opening',
					'filling',
					'switching',
					'done'
				]);
				await look(act);
				if (act.phase === 'done') break;
				world.step();
				await world.pass();
			}
			expect(seen[0]).to.equal('asking');
			expect(seen).to.include.members(['opening', 'switching']);
			const act = await world.hold(quote);
			const opened = await holdsOnce(world, act);
			expect(world.opens).to.deep.equal([
				{ peer: WALLET, fundingSatoshis: 300_000n, announce: false }
			]);
			expect(world.pays).to.have.length(1);
			const [{ fromChannelId, toChannelId, amountSats, maxFeeSats }] =
				world.pays;
			expect(fromChannelId.equals(world.ordinary.channelId)).to.equal(true);
			expect(toChannelId.toString('hex')).to.equal(opened.id);
			expect(Number(amountSats)).to.equal(quote.movesSats);
			// What is left of a tenth more than all fees together were to be.
			expect(Number(maxFeeSats)).to.equal(
				Math.floor(quote.feeSats * 1.1) - SWITCH
			);
			expect(world.standIn(opened).starts).to.have.length(1);
			// The switch costs its fee, and the payment a sat.
			expect(world.sats()).to.equal(before - SWITCH - 1);
			expect(
				world
					.holdEvents()
					.filter(({ phase }, n, all) => phase !== all[n - 1]?.phase)
			).to.have.length(5);
		});

		it('is one row of the history of both, and its switch is no act of its own', async () => {
			const world = await up();
			const { id } = await world.begin();
			const { channelId } = await world.reaches(id, OVER);
			for (const unit of [A, 'bitcoin']) {
				const rows = await historyOf(world, unit);
				expect(rows.map(({ kind }) => kind)).to.deep.equal(['hold']);
				expect(rows[0]).to.include({
					id,
					kind: 'hold',
					phase: 'done',
					assetId: A,
					channelId,
					txid: world.find(channelId!).txid
				});
			}
			expect(
				world.wallet.events.filter(({ name }) => name === 'assets:switch')
			).to.deep.equal([]);
		});

		it('is begun once by a quote, however often it is asked for', async () => {
			const world = await up();
			const quote = await world.quote();
			const [one, other] = await Promise.all([
				world.hold(quote),
				world.hold(quote)
			]);
			expect({ ...other, now: 0 }).to.deep.equal({ ...one, now: 0 });
			await world.restart('wallet');
			expect((await world.hold(quote)).id).to.equal(quote.quoteId);
			const act = await world.reaches(quote.quoteId, OVER);
			await holdsOnce(world, act);
			expect((await world.hold(quote)).phase).to.equal('done');
			expect(
				(await world.wallet.refused('/hold', { quoteId: 'ab'.repeat(32) })).code
			).to.equal('QUOTE_EXPIRED');
			expect(
				(await world.wallet.refused('/hold', { quoteId: 'ab' })).code
			).to.equal('INVALID_PARAMS');
		});

		it('needs a quote that is still good, and an asset that has no channel and no act', async () => {
			const world = await up();
			const [late, good, twin] = [
				await world.quote(),
				await world.quote(),
				await world.quote()
			];
			world.clock.ms += 600_000;
			expect(
				(await world.wallet.refused('/hold', { quoteId: late.quoteId })).code
			).to.equal('QUOTE_EXPIRED');
			world.clock.ms -= 600_000;
			await world.hold(good);
			expect(
				(await world.wallet.refused('/hold', { quoteId: twin.quoteId })).code
			).to.equal('HOLD_IN_PROGRESS');
			expect(
				(await world.wallet.refused('/hold/quote', { assetId: A })).code
			).to.equal('HOLD_IN_PROGRESS');
			await holdsOnce(world, await world.reaches(good.quoteId, OVER));
			expect(
				(await world.wallet.refused('/hold/quote', { assetId: A })).code
			).to.equal('ASSET_HELD');
			expect(
				(await world.wallet.refused('/hold', { quoteId: twin.quoteId })).code
			).to.equal('ASSET_HELD');
		});
	});

	describe('a stop', () => {
		it('of the wallet after any write of its own leaves one channel and one payment', async () => {
			let died = true;
			let after = 0;
			while (died) {
				after++;
				died = false;
				const world = await up();
				const quote = await world.quote();
				const { life } = world.wallet;
				life.commits = 0;
				life.endsAfter = after;
				const restarts = async (): Promise<void> => {
					if (!life.over) return;
					died = true;
					await world.restart('wallet');
				};
				const begun = await world.hold(quote).catch(() => undefined);
				await restarts();
				if (!begun)
					// The answer was lost, and the act may be there all the same.
					await world.hold(quote).catch(async () => world.begin());
				const [{ id }] = (await historyOf(world, A)).filter(
					({ kind }) => kind === 'hold'
				);
				for (let n = 0; n < 60; n++) {
					try {
						const act = await world.reaches(id, OVER);
						expect(act.phase, `${after}: ${act.reason}`).to.equal('done');
						break;
					} catch (error) {
						if (life.over) await restarts();
						// The wallet lost a quote that its primary still holds to.
						else if ((await world.row()).progress?.reason === 'SWITCH_BUSY')
							await world.later(120_000);
						else
							throw new Error(`stopped after write ${after}`, { cause: error });
					}
				}
				await restarts();
				const act = await world.reaches(id, OVER);
				await holdsOnce(world, act);
				const open = world.opened.filter(({ at }) => at !== 'gone');
				expect(open, `${after}`).to.have.length(1);
				const paid = [...world.wallet.node.payments.values()] as {
					status: string;
				}[];
				expect(
					paid.filter(({ status }) => status === 'COMPLETED'),
					`${after}`
				).to.have.length(1);
				await world.stop();
				worlds.pop();
			}
			// Every write of the whole act had its turn.
			expect(after).to.be.above(15);
		}).timeout(600_000);

		it('of the primary after any write of its own leaves one channel', async () => {
			let died = true;
			let after = 0;
			while (died) {
				after++;
				died = false;
				const world = await up();
				const quote = await world.quote();
				const { life } = world.primary;
				life.commits = 0;
				life.endsAfter = after;
				await world.hold(quote);
				let act = await world.hold(quote);
				for (let n = 0; n < 40 && !OVER.includes(act.phase); n++) {
					if (life.over) {
						died = true;
						world.connect(false);
						await world.restart('primary');
						world.connect(true);
					}
					world.step();
					await world.pass();
					await new Promise((resolve) => setTimeout(resolve, 5));
					act = await world.hold(quote);
				}
				if (life.over) {
					died = true;
					await world.restart('primary');
				}
				await holdsOnce(world, act);
				expect(
					world.opened.filter(({ at }) => at !== 'gone'),
					`${after}`
				).to.have.length(1);
				await world.stop();
				worlds.pop();
			}
			expect(after).to.be.above(5);
		}).timeout(600_000);

		it('of the primary between two writes, in any step, is waited for', async () => {
			for (const step of ['opening', 'filling', 'switching']) {
				const world = await up();
				world.endings = ['hangs'];
				const { id } = await world.begin();
				await world.reaches(id, ['opening']);
				world.sign();
				if (step !== 'opening') {
					await world.reaches(id, ['filling']);
					await until(world, () => world.pays.length === 1);
				}
				if (step === 'switching') {
					world.settle!(true);
					await world.reaches(id, ['switching']);
				}
				world.connect(false);
				await world.restart('primary');
				await world.pass();
				const { stage, progress } = await world.row();
				expect([stage, progress?.step], step).to.deep.equal([
					'setting-up',
					step
				]);
				world.connect(true);
				if (step === 'opening') await world.reaches(id, ['filling']);
				if (step !== 'switching') {
					await until(world, () => world.pays.length === 1);
					world.settle!(true);
				}
				await holdsOnce(world, await world.reaches(id, OVER));
				expect(world.opens, step).to.have.length(1);
				expect(world.pays, step).to.have.length(1);
			}
		});

		it('while an opening is only talked of has it opened anew, by the same act', async () => {
			for (const side of ['wallet', 'primary'] as const) {
				const world = await up();
				const { id } = await world.begin();
				await world.reaches(id, ['opening'], true);
				await world.restart(side);
				await holdsOnce(world, await world.reaches(id, OVER));
				expect(world.opens).to.have.length(2);
				expect(world.opened.map(({ at }) => at)).to.deep.equal([
					'gone',
					'switched'
				]);
				expect(await historyOf(world, A)).to.have.length(1);
			}
		});

		it('that leaves the opening with the primary alone has it given up, and another one opened', async () => {
			for (const side of ['wallet', 'primary'] as const) {
				const world = await up();
				const { id } = await world.begin();
				await world.reaches(id, ['opening'], true);
				world.half();
				await world.restart(side);
				await holdsOnce(world, await world.reaches(id, OVER));
				const [first, second] = world.opened;
				expect(world.forced).to.deep.equal([first.id]);
				expect([first.at, second.at]).to.deep.equal(['gone', 'switched']);
				expect(world.opens).to.have.length(2);
				expect(await historyOf(world, A)).to.have.length(1);
			}
		});

		it('while the payment is out waits for its end, and pays again only where it failed', async () => {
			for (const paid of [true, false])
				for (const ending of ['hangs', 'gives-up'] as const) {
					const world = await up();
					world.endings = [ending];
					const { id } = await world.begin();
					await world.reaches(id, ['filling']);
					await until(world, () => world.pays.length === 1);
					// It is out as well where the engine's call alone is over.
					if (ending === 'hangs') await world.restart('wallet');
					for (let n = 0; n < 3; n++) {
						world.step();
						await world.pass();
					}
					expect(world.pays).to.have.length(1);
					expect((await world.row()).progress).to.include({ step: 'filling' });
					world.settle!(paid);
					await holdsOnce(world, await world.reaches(id, OVER));
					expect(world.pays).to.have.length(paid ? 1 : 2);
				}
		});

		it('before the payment is sent has it made anew, however often that comes', async () => {
			const world = await up();
			const { id } = await world.begin();
			await world.reaches(id, ['opening']);
			world.endings = ['dies', 'dies', 'dies', 'dies'];
			for (let stops = 1; stops <= 4; stops++) {
				for (let n = 0; n < 20 && !world.wallet.life.over; n++) {
					world.step();
					await world.pass().catch(() => undefined);
				}
				expect(world.pays).to.have.length(stops);
				await world.restart('wallet');
			}
			await holdsOnce(world, await world.reaches(id, OVER));
			expect(world.pays).to.have.length(5);
		});

		it('after the payment goes by what is in the channel, where the engine has no record of it', async () => {
			const world = await up();
			world.endings = ['hangs'];
			const { id } = await world.begin();
			await world.reaches(id, ['filling']);
			await until(world, () => world.pays.length === 1);
			world.settle!(true);
			world.wallet.node.payments.clear();
			await world.restart('wallet');
			await holdsOnce(world, await world.reaches(id, OVER));
			expect(world.pays).to.have.length(1);
		});
	});

	describe('the payment', () => {
		it('is not sent where its hash cannot be written down', async () => {
			const world = await up();
			world.endings = ['full'];
			const { id } = await world.begin();
			await holdsOnce(world, await world.reaches(id, OVER));
			expect(world.pays).to.have.length(2);
			const sent = [...world.wallet.node.payments.values()].filter(
				(record) =>
					(record as { direction: string }).direction ===
					native.node.PaymentDirection.OUTGOING
			);
			expect(sent).to.have.length(1);
		});

		it('that is over is not made again before its sats have had time to come', async () => {
			const world = await up();
			world.endings = ['hangs'];
			const { id } = await world.begin();
			await world.reaches(id, ['filling']);
			await until(world, () => world.pays.length === 1);
			const [record] = [...world.wallet.node.payments.values()] as {
				status: string;
			}[];
			record.status = native.node.PaymentStatus.COMPLETED;
			await world.restart('wallet');
			await world.pass();
			expect((await world.row()).progress).to.include({
				step: 'filling',
				reason: 'CHANNEL_SETTLING'
			});
			expect(world.pays).to.have.length(1);
			world.settle!(true);
			await holdsOnce(world, await world.reaches(id, OVER));
			expect(world.pays).to.have.length(1);
		});

		it('is made three times at the most, and then the act is over', async () => {
			for (const isStopped of [false, true]) {
				const world = await up();
				world.endings = isStopped
					? ['hangs', 'hangs', 'hangs']
					: ['no-route', 'fails', 'unsent'];
				const before = world.sats();
				const { id } = await world.begin();
				if (isStopped) await world.reaches(id, ['filling']);
				// Each has failed while the wallet was not there to see it.
				for (let tries = 1; isStopped && tries <= 3; tries++) {
					await until(world, () => world.pays.length === tries);
					world.wallet.life.over = true;
					world.settle!(false);
					await world.restart('wallet');
				}
				const act = await world.reaches(id, OVER);
				expect(act).to.include({ phase: 'failed', reason: 'HOLD_FAILED' });
				expect(world.pays).to.have.length(3);
				expect(world.sats()).to.equal(before);
				expect(await world.row()).to.include({
					stage: 'wrong',
					reason: 'HOLD_FAILED',
					progress: null
				});
			}
		});

		it('waits for what another payment holds, and for ten minutes at the most', async () => {
			for (const isLong of [false, true]) {
				const world = await up();
				const { id } = await world.begin();
				await world.reaches(id, ['opening']);
				// A payment that runs holds nearly all of the ordinary channel.
				world.ordinary.spendableOutboundMsat = 5_000_000n;
				await world.reaches(id, ['filling']);
				await world.pass();
				expect((await world.row()).progress).to.deep.include({
					step: 'filling',
					reason: 'BITCOIN_CHANNEL_SHORT',
					since: world.clock.ms
				});
				expect(world.pays).to.deep.equal([]);
				if (isLong) await world.later(600_000);
				else world.ordinary.spendableOutboundMsat = 50_000_000n;
				const act = await world.reaches(id, OVER);
				if (!isLong) {
					await holdsOnce(world, act);
					continue;
				}
				expect(act).to.include({
					phase: 'failed',
					reason: 'BITCOIN_CHANNEL_SHORT'
				});
				expect(world.pays).to.deep.equal([]);
			}
		});
	});

	describe('the price', () => {
		it('may have risen by a tenth when the sats go, and no more', async () => {
			// 4.3 is a good seven percent more than 4, and 4.5 more than a tenth.
			for (const [fast, phase] of [
				[4.3, 'done'],
				[4.5, 'failed']
			] as const) {
				const world = await up();
				const { id } = await world.begin();
				await world.reaches(id, ['opening']);
				world.fees(fast);
				const act = await world.reaches(id, OVER);
				expect(act.phase, String(act.reason)).to.equal(phase);
				if (phase === 'done') {
					await holdsOnce(world, act);
					continue;
				}
				expect(act.reason).to.equal('HOLD_COSTS_MORE');
				expect(world.pays).to.deep.equal([]);
			}
		});

		it('of a unit counts too: it is in what has to go over', async () => {
			const world = await up();
			const { id } = await world.begin();
			await world.reaches(id, ['opening']);
			// 50,000 units are a bitcoin, and one of them 2,000 sats.
			await world.primary.price(50_000);
			expect(await world.reaches(id, OVER)).to.include({
				phase: 'failed',
				reason: 'HOLD_COSTS_MORE'
			});
			expect(world.pays).to.deep.equal([]);
		});

		it('is that of the payment in the switch too', async () => {
			const world = await up();
			world.endings = ['hangs'];
			const { id } = await world.begin();
			await world.reaches(id, ['filling']);
			await until(world, () => world.pays.length === 1);
			world.fees(40);
			world.settle!(true);
			await holdsOnce(world, await world.reaches(id, OVER));
			expect(
				world.standIn(world.opened[0]).asks.map(({ feeRate }) => feeRate)
			).to.deep.equal([6]);
		});
	});

	describe('a late refusal', () => {
		it('costs nothing, and its channel serves the next asset', async () => {
			const world = await up();
			const before = world.sats();
			const { id } = await world.begin();
			await world.reaches(id, ['opening']);
			await world.primary.post('/primary/stop', {});
			const act = await world.reaches(id, OVER);
			expect(act).to.include({ phase: 'failed', reason: 'PRIMARY_STOPPED' });
			expect(world.pays).to.deep.equal([]);
			expect(world.sats()).to.equal(before);
			expect(await world.row()).to.include({
				stage: 'wrong',
				reason: 'PRIMARY_STOPPED'
			});
			const [{ id: channelId }] = world.opened;
			const free = (await world.state()).bitcoinChannels;
			expect(free.map((each) => each.channelId)).to.deep.equal([channelId]);
			await world.primary.post('/primary/resume', {});
			const quote = await world.quote(B);
			expect(quote).to.include({ blocks: 3, keepsSats: KEEPS });
			const next = await world.hold(quote);
			expect((await world.state()).bitcoinChannels).to.deep.equal([]);
			const done = await world.reaches(next.id, OVER);
			expect(done.channelId).to.equal(channelId);
			await holdsOnce(world, done, B);
			expect(world.opens).to.have.length(1);
			// A day later nobody is told of it any more.
			world.clock.ms += DAY;
			expect(await world.row()).to.include({ stage: 'none', reason: null });
		});

		it('is over with the next act for the asset', async () => {
			const world = await up();
			world.refusesOpening = Object.assign(new Error('no coins'), {
				name: 'ChannelFundingUnavailableError'
			});
			const first = await world.begin();
			// A block may bring some.
			await until(
				world,
				async () => (await world.row()).progress?.reason === 'PRIMARY_SHORT'
			);
			world.refusesOpening = new Error('something else');
			expect(await world.reaches(first.id, OVER)).to.include({
				phase: 'failed',
				reason: 'HOLD_FAILED'
			});
			expect((await world.row()).stage).to.equal('wrong');
			world.refusesOpening = undefined;
			const next = await world.begin();
			expect((await world.row()).stage).to.equal('setting-up');
			await holdsOnce(world, await world.reaches(next.id, OVER));
		});
	});

	describe('a primary that is away', () => {
		it('is waited for, and said so', async () => {
			const world = await up();
			const quote = await world.quote();
			world.connect(false);
			const { id } = await world.hold(quote);
			await world.pass();
			expect((await world.row()).progress).to.deep.include({
				step: 'asking',
				reason: 'PEER_UNREACHABLE',
				since: world.clock.ms
			});
			world.connect(true);
			await holdsOnce(world, await world.reaches(id, OVER));
		});

		it('is not waited for longer than two days', async () => {
			const world = await up();
			const quote = await world.quote();
			world.connect(false);
			const { id } = await world.hold(quote);
			world.clock.ms += 2 * DAY + 1;
			await world.pass();
			expect(await world.hold({ quoteId: id })).to.include({
				phase: 'failed',
				reason: 'PEER_UNREACHABLE'
			});
		});
	});

	describe('a channel that is there', () => {
		it('is taken where the wallet has no more in it than goes across', async () => {
			const world = await up();
			const left = world.addPlain(3_000);
			const quote = await world.quote();
			expect(quote.blocks).to.equal(3);
			expect(quote.movesSats).to.be.within(8_050, 8_060);
			await world.hold(quote);
			const act = await world.reaches(quote.quoteId, OVER);
			expect(act.channelId).to.equal(left.id);
			await holdsOnce(world, act);
			expect(world.opens).to.deep.equal([]);
			expect(Number(world.pays[0].amountSats)).to.equal(quote.movesSats);
		});

		it('is left alone where the person has bitcoin in it', async () => {
			const world = await up();
			const own = world.addPlain(100_000);
			const quote = await world.quote();
			expect(quote.blocks).to.equal(6);
			await world.hold(quote);
			const act = await world.reaches(quote.quoteId, OVER);
			expect(act.phase).to.equal('done');
			expect(act.channelId).to.not.equal(own.id);
			const { bitcoinChannels } = await world.state();
			expect(bitcoinChannels.map(({ channelId }) => channelId)).to.deep.equal([
				own.id
			]);
		});

		it('goes to one act, and the quote of another one is over', async () => {
			const world = await up();
			const left = world.addPlain(3_000);
			const [one, other] = [await world.quote(A), await world.quote(B)];
			await world.hold(one);
			const refused = await world.wallet.refused('/hold', {
				quoteId: other.quoteId
			});
			expect(refused.code).to.equal('QUOTE_EXPIRED');
			const act = await world.reaches(one.quoteId, OVER);
			expect(act.channelId).to.equal(left.id);
			const next = await world.begin(B);
			await world.reaches(next.id, OVER);
			expect(world.opens).to.have.length(1);
		});

		it('and that cannot switch is paid into for no word of the primary\u{2019}s', async () => {
			const world = await up();
			const quote = await world.quote();
			world.hears = world.ordinary.channelId;
			const { id } = await world.hold(quote);
			expect(await world.reaches(id, OVER)).to.include({
				phase: 'failed',
				reason: 'PRIMARY_DECLINED'
			});
			expect(world.pays).to.deep.equal([]);
		});

		it('of another wallet is taken for nobody', async () => {
			const world = await up();
			// The wallet names one that its primary does not have.
			plain(world.wallet, 0x77, {
				isOpener: false,
				fundingSatoshis: 300_000n,
				localBalanceMsat: 0n,
				remoteBalanceMsat: 300_000_000n,
				feeratePerKw: 253
			});
			expect((await world.quote()).blocks).to.equal(6);
		});
	});

	describe('two assets at once', () => {
		it('have a channel, a payment and a row each', async () => {
			const world = await up();
			const [one, other] = [await world.begin(A), await world.begin(B)];
			for (const assetId of [A, B])
				expect((await world.row(assetId)).stage).to.equal('setting-up');
			const acts = [
				await world.reaches(one.id, OVER),
				await world.reaches(other.id, OVER)
			];
			await holdsOnce(world, acts[0], A);
			await holdsOnce(world, acts[1], B);
			expect(acts[0].channelId).to.not.equal(acts[1].channelId);
			expect(world.opens).to.have.length(2);
			expect(world.pays).to.have.length(2);
		});

		it('take turns where the primary has one coin for both', async () => {
			const world = await up({ coins: [2_000_000] });
			const one = await world.begin(A);
			await world.reaches(one.id, ['opening']);
			// What is left of it has no block yet, and the wallet may not list it either.
			await coins(world.primary, []);
			await world.quote(B);
			world.sign();
			await coins(world.primary, [], [{ value: 1_699_000, height: 0 }]);
			const other = await world.begin(B);
			await until(
				world,
				async () => (await world.row(B)).progress?.reason === 'PRIMARY_SHORT'
			);
			expect((await world.row(B)).stage).to.equal('setting-up');
			expect(world.opens).to.have.length(1);
			await coins(world.primary, [1_699_000]);
			await holdsOnce(world, await world.reaches(one.id, OVER), A);
			await holdsOnce(world, await world.reaches(other.id, OVER), B);
			expect(world.opens).to.have.length(2);
			expect(world.pays).to.have.length(2);
		});

		it('are not promised the same sats', async () => {
			const world = await up({ ordinary: 20_000 });
			const { quoteId } = await world.quote(B);
			await world.begin(A);
			for (const [route, body] of [
				['/hold/quote', { assetId: B }],
				// This one was given when nothing was under way yet.
				['/hold', { quoteId }]
			] as const)
				expect((await world.wallet.refused(route, body)).code).to.equal(
					'BITCOIN_CHANNEL_SHORT'
				);
		});
	});

	describe('the switch', () => {
		for (const reasonCode of ['offline', 'primary-short'] as const)
			it(`that came to nothing for a passing reason is made again, without a payment: ${reasonCode}`, async () => {
				const world = await up();
				const { id } = await world.begin();
				await world.reaches(id, ['switching']);
				const standIn = world.standIn(world.opened[0]);
				await until(world, () => standIn.newest?.state === 'pending');
				standIn.moves({ state: 'withdrawn', traded: 'nothing', reasonCode });
				world.clock.ms += 200_000;
				await holdsOnce(world, await world.reaches(id, OVER));
				expect(world.pays).to.have.length(1);
				expect(standIn.starts).to.have.length(2);
				expect(await historyOf(world, 'bitcoin')).to.have.length(1);
			});

		it('that fails without a reason is made ten times at the most', async () => {
			const world = await up();
			const { id } = await world.begin();
			await world.reaches(id, ['switching']);
			const standIn = world.standIn(world.opened[0]);
			// So ends one that either side was stopped in, which comes to pass more than once.
			for (let starts = 1; starts <= 10; starts++) {
				await until(
					world,
					() =>
						standIn.starts.length === starts &&
						standIn.newest?.state === 'pending'
				);
				standIn.moves({
					state: 'withdrawn',
					traded: 'nothing',
					reasonCode: 'failed'
				});
				world.clock.ms += 200_000;
			}
			expect(await world.reaches(id, OVER)).to.include({
				phase: 'failed',
				reason: 'SWITCH_FAILED'
			});
			expect(standIn.starts).to.have.length(10);
			expect(world.pays).to.have.length(1);
		});

		it('takes no more than the act brought', async () => {
			const world = await up();
			world.endings = ['hangs'];
			const { id } = await world.begin();
			await world.reaches(id, ['filling']);
			await until(world, () => world.pays.length === 1);
			world.settle!(true);
			// Somebody has paid the wallet over it in the same moment.
			const [opened] = world.opened;
			const [{ localBalanceMsat }] = world.rowsOf(opened);
			world.changes(opened, 'NORMAL', localBalanceMsat! / 1000n + 50_000n);
			expect(await world.reaches(id, OVER)).to.include({
				phase: 'failed',
				reason: 'SWITCH_CHANGED'
			});
			expect(world.standIn(opened).starts).to.deep.equal([]);
			expect((await world.state()).bitcoinChannels).to.have.length(1);
		});

		it('that the primary refuses for good ends the act, and the sats stay the wallet\u{2019}s', async () => {
			const world = await up();
			world.readies = (standIn): void => {
				standIn.declines = { reason: 'asset-not-taken' };
			};
			const { id } = await world.begin();
			const act = await world.reaches(id, OVER);
			expect(act).to.include({ phase: 'failed', reason: 'ASSET_NOT_TAKEN' });
			const { bitcoinChannels } = await world.state();
			expect(bitcoinChannels[0].sats).to.equal(
				Number(world.pays[0].amountSats)
			);
			// The next one has it there already.
			world.standIn(world.opened[0]).declines = undefined;
			const again = await world.quote();
			expect(again).to.include({ movesSats: 0, blocks: 3 });
			await world.hold(again);
			await holdsOnce(world, await world.reaches(again.quoteId, OVER));
			expect(world.pays).to.have.length(1);
		});
	});

	describe('a channel that the primary alone has', () => {
		it('is asked for ever less often, and opened once', async () => {
			const world = await up();
			const { id } = await world.begin();
			await world.reaches(id, ['opening']);
			world.sign();
			world.loses(world.opened[0]);
			await world.pass();
			await world.reaches(id, ['asking'], true);
			const asks = (): number =>
				world.pages.filter((kind) => kind === 4).length;
			// Each turn of an act that changes nothing waits as long as it has waited.
			world.clock.ms += 30_000;
			await new Promise((resolve) => setTimeout(resolve, 1_500));
			const before = asks();
			await new Promise((resolve) => setTimeout(resolve, 2_500));
			expect(asks()).to.equal(before);
			expect(await world.hold({ quoteId: id })).to.include({
				phase: 'asking',
				channelId: world.opened[0].id
			});
			expect(world.opens).to.have.length(1);
		});
	});

	describe('a channel that nobody fills', () => {
		/** How long the wallet can fill it before it is closed. */
		const MINUTES = 300_000;
		const closing = async (world: World, later: number): Promise<string[]> => {
			world.clock.ms += later;
			for (const node of [world.primary.node]) node.emit('block:processed');
			await new Promise((resolve) => setTimeout(resolve, 60));
			await world.primary.view();
			return world.closes;
		};
		const unfilled = async (): Promise<World> => {
			const world = await up();
			const { id } = await world.begin();
			await world.reaches(id, ['opening']);
			await world.primary.post('/primary/stop', {});
			await world.reaches(id, OVER);
			return world;
		};
		/** How many acts the primary still keeps. */
		const kept = ({ primary }: World): number =>
			viewOf(primary.rows).list('app/1/hold/').length;
		it('is closed by the primary a day after it was last asked about, once the wallet had some minutes', async () => {
			const world = await unfilled();
			expect(await closing(world, DAY - 1_000)).to.deep.equal([]);
			expect(await closing(world, 2_000)).to.deep.equal([]);
			expect(await closing(world, MINUTES - 1_000)).to.deep.equal([]);
			expect(await closing(world, 1_000)).to.deep.equal([world.opened[0].id]);
			expect(await closing(world, 1)).to.have.length(1);
			expect(kept(world)).to.equal(0);
			expect(await closing(world, DAY)).to.have.length(1);
		});

		it('is not where its act goes on, however long its blocks took or the wallet was away', async () => {
			for (const isAway of [false, true]) {
				const world = await up();
				const { id } = await world.begin();
				await world.reaches(id, ['opening']);
				world.sign();
				world.connect(!isAway);
				await world.later(25 * (DAY / 24));
				world.connect(true);
				world.mine(3);
				await holdsOnce(world, await world.reaches(id, OVER));
				expect(world.closes).to.deep.equal([]);
				expect(world.opens).to.have.length(1);
			}
		});

		it('is not where the operator opened it, and an act only used it', async () => {
			const world = await up();
			const { id } = world.addPlain(0);
			await world.pass();
			world.endings.push('fails', 'fails', 'fails');
			const act = await world.begin();
			expect(await world.reaches(act.id, OVER)).to.include({
				phase: 'failed',
				channelId: id
			});
			for (const later of [2 * DAY, MINUTES, MINUTES])
				expect(await closing(world, later)).to.deep.equal([]);
			expect(kept(world)).to.equal(0);
		});

		it('is closed also where the engine does not close another one', async () => {
			const world = await up();
			for (const act of [1, 2])
				await world.ask(act, { assetId: act === 1 ? A : B });
			world.sign();
			world.mine(3);
			const node = world.primary.node as unknown as {
				closeChannel(id: Buffer, ...rest: unknown[]): unknown;
			};
			const close = node.closeChannel.bind(node);
			let held: string | undefined;
			node.closeChannel = (id, ...rest): unknown => {
				held ??= id.toString('hex');
				return held === id.toString('hex')
					? { ok: false, error: 'it has a payment in it' }
					: close(id, ...rest);
			};
			await closing(world, 2 * DAY);
			const closes = await closing(world, MINUTES);
			expect(closes).to.deep.equal(
				world.opened.map(({ id }) => id).filter((id) => id !== held)
			);
			expect(closes).to.have.length(1);
		});

		it('is not with a sat of the wallet in it', async () => {
			const world = await unfilled();
			world.changes(world.opened[0], 'NORMAL', 1n);
			expect(await closing(world, 2 * DAY)).to.deep.equal([]);
		});

		it('is given up where the wallet never signed it, also while that is away', async () => {
			const world = await up();
			const { id } = await world.begin();
			await world.reaches(id, ['opening'], true);
			world.half();
			world.connect(false);
			expect(await closing(world, DAY - 1_000)).to.deep.equal([]);
			expect(world.forced).to.deep.equal([]);
			expect(await closing(world, 2_000)).to.deep.equal([]);
			expect(world.forced).to.deep.equal([world.opened[0].id]);
		});

		it('is not while the wallet is away', async () => {
			const world = await unfilled();
			world.connect(false);
			expect(await closing(world, 2 * DAY)).to.deep.equal([]);
			world.connect(true);
			expect(await closing(world, 1)).to.deep.equal([]);
			expect(await closing(world, MINUTES)).to.deep.equal([world.opened[0].id]);
		});
	});

	describe('what the primary opens', () => {
		const more = { units: 3_000_000n };
		const most = { units: 6_000_000n };
		it('is one channel for an act, however often that asks', async () => {
			const world = await up();
			// The first ones come all at once, before there is anything to find again.
			const all = await Promise.all([1, 2, 3, 4, 5].map(() => world.ask(1)));
			const first = { sats: 300_000, channelId: world.opened[0].id };
			expect(all).to.deep.equal(all.map(() => first));
			expect(await world.ask(1)).to.deep.equal(first);
			expect(world.opens).to.have.length(1);
			world.sign();
			await world.restart('primary');
			expect(await world.ask(1)).to.deep.equal(first);
			expect(world.opens).to.have.length(1);
			// Without an act it only says what there would be.
			expect(await world.ask(undefined, { assetId: B })).to.deep.equal({
				sats: 300_000
			});
			expect(world.opens).to.have.length(1);
		});

		it('is given up only by its own act, and not once both have signed it', async () => {
			const world = await up();
			const { channelId } = await world.ask(1);
			world.half();
			// Another act that names it takes it over.
			expect((await world.ask(2, { channelId })).channelId).to.equal(channelId);
			expect(world.forced).to.deep.equal([]);
			const anew = await world.ask(2, { channelId });
			expect(world.forced).to.deep.equal([channelId]);
			expect(anew.channelId).to.equal(world.opened[1].id);
			world.sign();
			expect(await world.ask(2, { channelId: anew.channelId })).to.deep.equal(
				anew
			);
			expect(world.forced).to.have.length(1);
		});

		it('is found again where the primary ended before it knew which channel it is', async () => {
			const world = await up();
			world.diesOnceOpened = true;
			void world.ask(1);
			await until(world, () => world.primary.life.over);
			await world.restart('primary');
			expect(await world.ask(1)).to.deep.equal({
				sats: 300_000,
				channelId: world.opened[0].id
			});
			expect(world.opens).to.have.length(1);
			// What another act asks for is not taken for it.
			expect(await world.ask(2, { assetId: B })).to.deep.equal({
				sats: 300_000,
				channelId: world.opened[1].id
			});
		});

		it('is nothing where that cannot be written down', async () => {
			const world = await up();
			world.primary.life.full = true;
			expect(await world.ask(1)).to.deep.equal({ refusal: 'PEER_UNREACHABLE' });
			world.primary.life.full = false;
			expect(world.opens).to.deep.equal([]);
		});

		it('is no second channel while an older act left one that is large enough', async () => {
			const world = await up();
			const { channelId } = await world.ask(1);
			world.sign();
			expect(await world.ask(2)).to.include({ channelId });
			// That act is over, and its channel another one's.
			const larger = await world.ask(3, more);
			expect(larger.sats).to.be.above(300_000);
			expect(larger.channelId).to.not.equal(channelId);
			world.sign();
			// At most two wait for one wallet and asset.
			expect(await world.ask(4, most)).to.deep.equal({
				refusal: 'PRIMARY_FULL'
			});
			expect(world.opens).to.have.length(2);
			expect((await world.ask(5, { assetId: B })).sats).to.equal(300_000);
		});

		it('is a new one where the wallet has sats in the other, or that is no one to switch', async () => {
			const world = await up();
			await world.ask(1);
			world.sign();
			world.changes(world.opened[0], 'NORMAL', 1n);
			const second = await world.ask(2);
			expect(second.channelId).to.equal(world.opened[1].id);
			const ordinary = world.ordinary.channelId.toString('hex');
			plain(world.primary, 0x66, {
				peerPubkey: OTHER_WALLET,
				isOpener: true,
				fundingSatoshis: 300_000n,
				localBalanceMsat: 300_000_000n,
				remoteBalanceMsat: 0n,
				feeratePerKw: 253
			});
			const others = Buffer.alloc(32, 0x66).toString('hex');
			for (const [act, channelId] of [
				[3, ordinary],
				[4, others]
			] as const) {
				const given = { assetId: B, channelId };
				const { channelId: got } = await world.ask(act, given);
				expect(world.opened.map(({ id }) => id)).to.include(got);
			}
		});

		it('is at most ten channels for one act, where none of them comes to be', async () => {
			const world = await up();
			for (let n = 1; n <= 10; n++) {
				expect((await world.ask(1)).sats).to.equal(300_000);
				expect(world.opens).to.have.length(n);
				world.connect(false);
				world.connect(true);
			}
			expect(await world.ask(1)).to.deep.equal({ refusal: 'HOLD_FAILED' });
			expect(world.opens).to.have.length(10);
		});

		it('takes no coin twice, also one that both sides have still to sign for', async () => {
			const world = await up({ coins: [400_000] });
			expect((await world.ask(1)).sats).to.equal(300_000);
			expect(await world.ask(2, { assetId: B })).to.deep.equal({
				refusal: 'PRIMARY_SHORT'
			});
			const both = await up({ coins: [400_000, 400_000] });
			const all = await Promise.all([
				both.ask(1),
				both.ask(2, { assetId: B }),
				both.ask(3, more)
			]);
			expect(all.map(({ refusal }) => refusal)).to.deep.equal([
				undefined,
				undefined,
				'PRIMARY_SHORT'
			]);
			expect(both.opens).to.have.length(2);
		});

		it('keeps to what the operator sells in a day', async () => {
			const world = await up({
				offers: [
					offerOf({
						dailyUnits: { out: '4000000', in: '4000000' },
						room: { sharePpm: 500_000, maxUnits: '5000000' }
					})
				]
			});
			expect((await world.ask(1)).sats).to.equal(300_000);
			const day = { version: 1, paid: { [A]: { out: '3800000', in: '0' } } };
			viewOf(world.primary.rows).set(
				`app/1/day/${TODAY}`,
				JSON.stringify({ ...day, switched: {} })
			);
			expect(await world.ask(1)).to.deep.equal({
				refusal: 'PRIMARY_DAILY_LIMIT'
			});
		});

		it('ignores AWAITING_REESTABLISH channels when counting existing openings for a wallet', async () => {
			const world = await up();
			const first = await world.ask(1);
			world.sign();
			const second = await world.ask(2, more);
			world.sign();
			expect(world.opens).to.have.length(2);
			// Mark both channels AWAITING_REESTABLISH (e.g. a wallet restored without them):
			// primary must not count them toward the two-opening cap or reuse them.
			world.changes(world.find(first.channelId!), 'AWAITING_REESTABLISH');
			world.changes(world.find(second.channelId!), 'AWAITING_REESTABLISH');
			const third = await world.ask(3);
			expect(third.refusal).to.equal(undefined);
			expect(third.channelId).to.not.equal(first.channelId);
			expect(third.channelId).to.not.equal(second.channelId);
			expect(world.opens).to.have.length(3);
		});
	});

	describe('buysSats and POST /hold/cancel', () => {
		it('reports buysSats on quote, hold act, and history (including when a plain channel holds sats already)', async () => {
			const world = await up();
			const quote1 = await world.quote();
			expect(quote1.buysSats).to.equal(
				Math.max(0, quote1.movesSats - quote1.keepsSats - SWITCH)
			);
			expect(quote1.buysSats).to.be.within(1, 5);
			const begun = await world.hold(quote1);
			expect(begun.buysSats).to.equal(quote1.buysSats);
			const done = await world.reaches(begun.id, OVER);
			expect(done.phase).to.equal('done');
			expect(done.buysSats).to.equal(quote1.buysSats);

			// With a plain channel already holding 15,000 sats, buysSats reflects inside + movesSats - keepsSats - switchFee.
			const world2 = await up();
			world2.addPlain(15_000);
			await world2.pass();
			const quote2 = await world2.quote(B);
			expect(quote2.movesSats).to.equal(0);
			expect(quote2.buysSats).to.equal(15_000 - KEEPS - SWITCH);
			const begun2 = await world2.hold(quote2);
			expect(begun2.buysSats).to.equal(quote2.buysSats);
		});

		it('cancels a hold in asking by id, clears setting-up from GET /state, emits hold and state, and is idempotent', async () => {
			const world = await up();
			const quote = await world.quote();
			world.connect(false);
			const begun = await world.hold(quote);
			expect(begun.phase).to.equal('asking');
			expect((await world.row()).stage).to.equal('setting-up');

			const eventsBefore = world.wallet.events.length;
			const cancelled = await world.cancel({ id: begun.id });
			expect(cancelled).to.include({
				id: begun.id,
				assetId: A,
				phase: 'cancelled',
				reason: null
			});
			expect((await world.row()).stage).to.equal('none');
			expect((await world.row()).progress).to.equal(null);

			const newEvents = world.wallet.events
				.slice(eventsBefore)
				.map(({ name }) => name);
			expect(newEvents).to.include('assets:hold');
			expect(newEvents).to.include('assets:state');

			// Idempotent repeat by id returns the same cancelled act.
			expect(await world.cancel({ id: begun.id })).to.deep.equal(cancelled);
			// And a new hold for the same asset can start right after.
			world.connect(true);
			const again = await world.begin();
			expect(again.id).to.not.equal(begun.id);
			await holdsOnce(world, await world.reaches(again.id, OVER));
		});

		it('cancels a hold in opening by assetId, leaves the channel alone for the primary to reclaim, and does not advance on mine', async () => {
			const world = await up();
			const begun = await world.begin();
			const opening = await world.reaches(begun.id, ['opening'], true);
			expect(opening.channelId).to.be.a('string');

			const cancelled = await world.cancel({ assetId: A });
			expect(cancelled).to.include({
				id: begun.id,
				assetId: A,
				phase: 'cancelled',
				channelId: opening.channelId
			});
			expect((await world.row()).stage).to.equal('none');
			expect(world.closes).to.deep.equal([]);
			expect(world.forced).to.deep.equal([]);

			expect(await world.cancel({ assetId: A })).to.deep.equal(cancelled);
			// Even after signing & mining the channel, the cancelled hold never fills or switches.
			world.sign();
			world.mine(3);
			await world.pass();
			expect((await world.hold({ quoteId: begun.id })).phase).to.equal(
				'cancelled'
			);
			expect(world.pays).to.deep.equal([]);
			expect(await historyOf(world, A)).to.have.length(1);
			expect((await historyOf(world, A))[0]).to.include({
				kind: 'hold',
				phase: 'cancelled'
			});
		});

		it('refuses POST /hold/cancel in filling, switching, done, or failed, and validates body params', async () => {
			const world = await up();
			// Missing or both id and assetId -> INVALID_PARAMS.
			expect((await world.wallet.refused('/hold/cancel', {})).code).to.equal(
				'INVALID_PARAMS'
			);
			expect(
				(
					await world.wallet.refused('/hold/cancel', {
						id: 'aa'.repeat(32),
						assetId: A
					})
				).code
			).to.equal('INVALID_PARAMS');
			// Unknown id or assetId with no open hold -> NOT_FOUND.
			expect(
				(await world.wallet.refused('/hold/cancel', { id: 'aa'.repeat(32) }))
					.code
			).to.equal('NOT_FOUND');
			expect(
				(await world.wallet.refused('/hold/cancel', { assetId: A })).code
			).to.equal('NOT_FOUND');

			// Filling -> HOLD_CANNOT_CANCEL (409).
			world.endings.push('hangs');
			const begun = await world.begin();
			await world.reaches(begun.id, ['filling']);
			const inFilling = await world.wallet.refused('/hold/cancel', {
				id: begun.id
			});
			expect(inFilling).to.include({
				code: 'HOLD_CANNOT_CANCEL',
				status: 409
			});
			const byAssetFilling = await world.wallet.refused('/hold/cancel', {
				assetId: A
			});
			expect(byAssetFilling.code).to.equal('HOLD_CANNOT_CANCEL');
			world.settle!(true);

			// Switching -> HOLD_CANNOT_CANCEL (409).
			await world.reaches(begun.id, ['switching'], true);
			expect(
				(await world.wallet.refused('/hold/cancel', { id: begun.id })).code
			).to.equal('HOLD_CANNOT_CANCEL');

			// Done -> HOLD_CANNOT_CANCEL (409).
			await holdsOnce(world, await world.reaches(begun.id, OVER));
			expect(
				(await world.wallet.refused('/hold/cancel', { id: begun.id })).code
			).to.equal('HOLD_CANNOT_CANCEL');

			// Failed -> HOLD_CANNOT_CANCEL (409).
			const world2 = await up();
			world2.endings.push('fails', 'fails', 'fails');
			const failAct = await world2.begin(B);
			expect((await world2.reaches(failAct.id, OVER)).phase).to.equal('failed');
			expect(
				(await world2.wallet.refused('/hold/cancel', { id: failAct.id })).code
			).to.equal('HOLD_CANNOT_CANCEL');
		});

		it('wins the race when cancelled while asking is already in flight', async () => {
			const world = await up();
			const quote = await world.quote();
			// Delay primary custom message response by holding page 4 briefly.
			world.deaf = [4];
			const begun = await world.hold(quote);
			expect(begun.phase).to.equal('asking');
			// Kick a pass (which begins asking) and cancel immediately while in flight.
			const passing = world.pass();
			const cancelled = await world.cancel({ id: begun.id });
			expect(cancelled.phase).to.equal('cancelled');
			world.deaf = [];
			await passing;
			expect((await world.hold({ quoteId: begun.id })).phase).to.equal(
				'cancelled'
			);
		});
	});
});

/** Waits for the wallet, while nothing else of the world moves. */
const until = (
	{ wallet }: World,
	what: () => boolean | Promise<boolean>
): Promise<void> => wallet.until(what, 'the world');
