import { expect } from 'chai';
import { proof, TapError, tapgarden } from 'doberge';
import type {
	AssetExtensionClose,
	AssetExtensionHistory,
	AssetExtensionInfo,
	AssetExtensionOptions,
	AssetExtensionSwitch,
	AssetExtensionSwitchCheck
} from '../src/extension';
import { DualConversionHost } from '../src/lightning-dual-conversion';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import {
	allRows,
	asset,
	boot,
	type Booted,
	engineFits,
	type FakeChain,
	hostStore,
	knownTx,
	newRows,
	PRIMARY,
	switchPath,
	viewOf,
	wayTo
} from './extension-harness';
import {
	again,
	ASSET,
	DAY,
	holdsNow,
	openWallet,
	quote,
	standInHosts,
	START,
	start,
	status,
	TXID,
	type Wallet
} from './extension-switch-fixture';
import { closing, keptClose } from './lightning-close-service-fixture';
import { single } from './extension-single';

/*
 * What the module says while its chain server does not give what the wallet
 * goes by: headers that prove a block, and new blocks at all.
 */
type Row = AssetExtensionHistory['rows'][number];

describe('a chain server that does not do, by @doberge/beignet/extension', function () {
	this.timeout(60000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	let running: Booted[] = [];
	const undo: (() => void)[] = [];
	const clock = { ms: START };
	beforeEach(() => {
		clock.ms = START;
	});
	afterEach(async () => {
		for (const booted of running) await booted.stop();
		running = [];
		for (const back of undo.splice(0).reverse()) back();
	});
	const settle = (): Promise<void> =>
		new Promise((resolve) => setTimeout(resolve, 60));
	/** A server whose newest block came ten minutes ago. */
	const server = (more: Partial<FakeChain> = {}): FakeChain => ({
		height: 120,
		down: false,
		mined: START - 600_000,
		...more
	});
	const up = async (
		given: NonNullable<Parameters<typeof boot>[1]>,
		options: object = {}
	): Promise<Booted> => {
		const booted = await boot(
			{
				role: 'wallet',
				primaryPeer: () => PRIMARY,
				now: () => clock.ms,
				...options
			} as AssetExtensionOptions,
			given
		);
		running.push(booted);
		await booted.until(async () => (await info(booted)).ready);
		// The cue comes last in a pass, so every step had its turn.
		await booted.until(() =>
			booted.events.some(({ name }) => name === 'assets:state')
		);
		await settle();
		return booted;
	};
	const info = (booted: Booted): Promise<AssetExtensionInfo> =>
		booted.get<AssetExtensionInfo>('/info');
	const failing = async (
		booted: Booted
	): Promise<AssetExtensionInfo['failing']> => (await info(booted)).failing;
	const newest = async (booted: Booted): Promise<Row> =>
		(await booted.get<AssetExtensionHistory>(`/history?unit=${ASSET}`)).rows[0];
	const block = async (booted: Booted): Promise<void> => {
		booted.chain.height++;
		booted.node.emit('block:processed', booted.chain.height);
		await settle();
	};
	const NO_ANSWER = { step: 'blocks', code: 'CHAIN_NO_ANSWER', since: START };

	describe('the headers that prove a block', () => {
		it('are asked for at the start, so that an app can say so before any channel is opened, and until they came once', async () => {
			for (const role of ['wallet', 'primary'] as const) {
				const chain = server({ proves: false });
				const booted = await up(
					{ chain },
					role === 'primary' ? { role, primaryPeer: undefined } : {}
				);
				expect(await failing(booted)).to.deep.equal([NO_ANSWER]);
				expect(await info(booted)).to.include({
					ready: true,
					open: true,
					provesBlocks: true
				});
				expect(booted.events).to.deep.include({
					name: 'assets:error',
					data: { step: 'blocks', code: 'CHAIN_NO_ANSWER' }
				});
				// Of the last hours: its headers are the ones that every other needs.
				expect(new Set(chain.asked)).to.deep.equal(new Set([114]));
				clock.ms += 5_000;
				await block(booted);
				expect(await failing(booted)).to.deep.equal([NO_ANSWER]);
				chain.proves = true;
				await block(booted);
				expect(await failing(booted)).to.deep.equal([]);
				// It gave them once: nothing here waits for a block.
				const { length } = chain.asked!;
				await block(booted);
				expect(chain.asked!.length).to.equal(length);
				clock.ms = START;
			}
		});

		it('are asked for by no wallet whose node proves none, whatever its server is', async () => {
			for (const mined of [START, START - 30 * DAY]) {
				const booted = await up({
					chain: server({ mined }),
					wallet: ({ electrum }) => {
						electrum.getBlockHex = (): never => {
							throw new Error('not reached in this test');
						};
					}
				});
				await block(booted);
				expect(await failing(booted)).to.deep.equal([]);
				expect(await info(booted)).to.include({
					open: true,
					provesBlocks: false
				});
			}
		});

		it('are not known to be asked for before the host has started', async () => {
			const { attach } = DualConversionHost.prototype;
			undo.push(() => {
				DualConversionHost.prototype.attach = attach;
			});
			DualConversionHost.prototype.attach = (): never => {
				throw new Error('down for this test');
			};
			const booted = await boot(
				{ role: 'wallet', primaryPeer: () => PRIMARY, now: () => clock.ms },
				{ chain: server({ proves: true }) }
			);
			running.push(booted);
			await booted.until(async () => (await failing(booted)).length > 0);
			expect(await info(booted)).to.include({
				ready: false,
				open: true,
				provesBlocks: null
			});
			DualConversionHost.prototype.attach = attach;
			await block(booted);
			await booted.until(async () => (await info(booted)).ready);
			expect(await info(booted)).to.include({ provesBlocks: true });
		});
	});

	describe('no new block for a day', () => {
		const silent = { step: 'blocks', code: 'CHAIN_SILENT', since: START };
		it("is said by mainnet's rules, by the time in the newest block that the wallet knows", async () => {
			for (const [mined, down, says] of [
				[START - DAY, false, undefined],
				[START - DAY - 1_000, false, 'CHAIN_SILENT'],
				// A server that is gone altogether, for a moment and for a day.
				[START - 600_000, true, 'CHAIN_NO_ANSWER'],
				[START - DAY - 1_000, true, 'CHAIN_SILENT']
			] as const) {
				const booted = await up({
					chain: server({ mined, down }),
					mainnetRules: true
				});
				const found = (await failing(booted)).find(
					({ step }) => step === 'blocks'
				);
				expect(found?.code, `${START - mined} ${down}`).to.equal(says);
			}
		});

		it('is over with the next block, and begins again a day after it', async () => {
			const chain = server({ mined: START - 2 * DAY });
			const booted = await up({ chain, mainnetRules: true });
			expect(await failing(booted)).to.deep.equal([silent]);
			chain.mined = START;
			await block(booted);
			expect(await failing(booted)).to.deep.equal([]);
			clock.ms += DAY + 1_000;
			booted.node.emit('peer:connect', PRIMARY);
			await settle();
			expect(await failing(booted)).to.deep.equal([
				{ ...silent, since: clock.ms }
			]);
		});

		it('is looked for in a wallet whose own history does not read, and no other step asks for it there', async () => {
			for (const [proves, steps] of [
				[true, ['records', 'freighter']],
				[false, ['blocks', 'records', 'freighter']],
				[undefined, ['records', 'freighter']]
			] as const) {
				const rows = newRows();
				viewOf(rows).set(`app/1/history/${'1'.padStart(16, '0')}`, '{');
				const chain = server({ proves });
				const booted = await up({ rows, chain });
				expect((await failing(booted)).map(({ step }) => step)).to.deep.equal(
					steps
				);
				// It may be an act that waits for blocks, so they are looked at on.
				const before = chain.asked?.length ?? 0;
				await block(booted);
				if (proves) expect(chain.asked!.length).to.be.greaterThan(before);
			}
		});

		it("is not looked for without mainnet's rules, nor where the engine does not know them", async () => {
			for (const mainnetRules of [false, undefined]) {
				const chain = server({ mined: START - 9 * DAY, proves: true });
				const booted = await up({ chain, mainnetRules });
				expect(await failing(booted)).to.deep.equal([]);
			}
		});
	});

	describe('a switch under way', () => {
		beforeEach(() => {
			undo.push(standInHosts());
		});
		const wallet = async (
			chain: FakeChain,
			holds: 'bitcoin' | 'asset' = 'bitcoin'
		): Promise<Wallet> => {
			const opened = await openWallet({ holds, on: { chain } });
			running.push(opened);
			await settle();
			return opened;
		};

		it('says what it waits for, and since when, while its block cannot be proved', async () => {
			for (const word of ['released', 'funded', 'cancelled'] as const) {
				const chain = server({ proves: true, blocks: { [TXID]: 119 } });
				const opened = await wallet(chain);
				const { quoteId } = await quote(opened, ASSET);
				await start(opened, { quoteId });
				opened.standIn.moves({ state: word, txid: TXID });
				await settle();
				const of = async (): Promise<object[]> => {
					const { phase, reason, since } = await status(opened, { quoteId });
					const { conversion } = await single(opened);
					const row = (await newest(opened)) as AssetExtensionSwitch & Row;
					expect(conversion).to.include({ phase, reason, since });
					expect(row).to.include({ phase, reason, since });
					return [{ phase, reason, since }];
				};
				const phase = word === 'cancelled' ? 'cancelling' : 'confirming';
				expect(await of()).to.deep.equal([
					{ phase, reason: null, since: null }
				]);
				chain.proves = false;
				opened.clock.ms += 60_000;
				const said = opened.events.length;
				await block(opened);
				await block(opened);
				const since = START + 60_000;
				expect(await of()).to.deep.equal([
					{ phase, reason: 'CHAIN_NO_ANSWER', since }
				]);
				expect(
					opened.events
						.slice(said)
						.filter(({ name }) => name === 'assets:switch').length
				).to.be.greaterThan(0);
				// It goes on for as long as it lasts, over a restart too.
				opened.clock.ms += 60_000;
				await block(opened);
				expect(await of()).to.deep.equal([
					{ phase, reason: 'CHAIN_NO_ANSWER', since }
				]);
				chain.proves = true;
				await block(opened);
				await block(opened);
				expect(await of()).to.deep.equal([
					{ phase, reason: null, since: null }
				]);
			}
		});

		it('says why nothing was traded once it is over, and not what it waited for', async () => {
			const chain = server({ proves: true });
			const opened = await wallet(chain);
			const { quoteId } = await quote(opened, ASSET);
			await start(opened, { quoteId });
			opened.standIn.moves({ state: 'cancelled', txid: TXID });
			chain.proves = false;
			await block(opened);
			await block(opened);
			expect(await status(opened, { quoteId })).to.include({
				phase: 'cancelling',
				reason: 'CHAIN_NO_ANSWER'
			});
			opened.clock.ms += 1_000;
			opened.standIn.moves({
				state: 'withdrawn',
				traded: 'nothing',
				reasonCode: 'declined'
			});
			expect(await status(opened, { quoteId })).to.include({
				phase: 'returned',
				reason: 'PRIMARY_DECLINED',
				since: START + 1_000
			});
		});

		it('has the rate that it was agreed at, which a row of an earlier version has not', async () => {
			let opened = await wallet(server());
			const { quoteId } = await quote(opened, ASSET);
			await start(opened, { quoteId });
			opened.standIn.moves({ state: 'released', txid: TXID });
			await settle();
			// One and a half times the fast estimate.
			expect(await status(opened, { quoteId })).to.include({ satPerVbyte: 6 });
			expect((await single(opened)).conversion).to.include({ satPerVbyte: 6 });
			expect(await newest(opened)).to.include({ satPerVbyte: 6 });
			const rows = viewOf(opened.rows);
			const [[key, value]] = Object.entries(allRows(opened.rows)).filter(
				([each]) => each.startsWith('app/1/history/')
			);
			const kept = JSON.parse(value) as { row: Record<string, unknown> };
			delete kept.row.satPerVbyte;
			delete kept.row.since;
			rows.set(key, JSON.stringify(kept));
			opened = await again(opened);
			running.push(opened);
			expect(await newest(opened)).to.include({
				satPerVbyte: null,
				since: null
			});
		});
	});

	describe('a new switch', () => {
		beforeEach(() => {
			undo.push(standInHosts());
		});
		const check = (
			opened: Wallet,
			to: string
		): Promise<AssetExtensionSwitchCheck> => opened.get(switchPath(to));

		it('to an asset does not begin while it could not end, and the primary is not asked', async () => {
			for (const [on, code] of [
				[{ chain: server({ proves: false }) }, 'CHAIN_NO_ANSWER'],
				[
					{ chain: server({ mined: START - 2 * DAY }), mainnetRules: true },
					'CHAIN_SILENT'
				]
			] as const) {
				const opened = await openWallet({ on });
				running.push(opened);
				// No more than mainnet's rules let it switch.
				holdsNow(opened, 170_000_000n);
				await settle();
				expect(await check(opened, ASSET)).to.deep.include({
					can: false,
					reason: code,
					warnings: []
				});
				expect(await opened.refused('/switch/quote', wayTo(ASSET))).to.include({
					code,
					status: 502
				});
				expect(opened.standIn.asks).to.deep.equal([]);
			}
		});

		it('to an asset is not quoted either where the server gave its headers once and gives them no more', async () => {
			const chain = server({ proves: true });
			const opened = await openWallet({ on: { chain } });
			running.push(opened);
			await settle();
			chain.proves = false;
			await block(opened);
			expect(await check(opened, ASSET)).to.include({ can: true });
			expect(await opened.refused('/switch/quote', wayTo(ASSET))).to.include({
				code: 'CHAIN_NO_ANSWER'
			});
			expect(opened.standIn.asks).to.deep.equal([]);
			chain.proves = true;
			await block(opened);
			await quote(opened, ASSET);
		});

		it('back to bitcoin goes on, with a warning', async () => {
			const opened = await openWallet({
				holds: 'asset',
				on: { chain: server({ proves: false }) }
			});
			running.push(opened);
			await settle();
			const { can, warnings } = await check(opened, 'bitcoin');
			expect(can).to.equal(true);
			expect(warnings).to.deep.include({ code: 'CHAIN_NO_ANSWER' });
			const { quoteId } = await quote(opened, 'bitcoin');
			await start(opened, { quoteId });
			expect(opened.standIn.starts).to.deep.equal([quoteId]);
		});
	});

	describe('a close', () => {
		/** The engine's word on a channel, in its list and beside it. */
		const says = (booted: Booted, channelId: string, word: string): void => {
			const id = Buffer.from(channelId, 'hex');
			booted.channels.find((row) => row.channelId.equals(id))!.state =
				word as 'CLOSED';
			booted.node.channels.find(({ info: { channelId: each } }) =>
				each.equals(id)
			)!.info.state = word;
		};
		const closeOf = async (booted: Booted): Promise<AssetExtensionClose> =>
			(await single(booted)).close!;
		const both = async (
			booted: Booted,
			expected: Partial<AssetExtensionClose>
		): Promise<void> => {
			expect(await closeOf(booted)).to.include(expected);
			expect(await newest(booted)).to.include(expected);
		};

		it('that both signed says what it waits for beside its blocks, and since when', async () => {
			const chain = server({ proves: true, blocks: {} });
			const booted = await up({ chain });
			const channelId = asset(booted, 2);
			const close = closing([330n, 330n, 8_986n, 9_670n], 1);
			keptClose(hostStore(booted.rows), channelId, close, { seed: 1 });
			says(booted, channelId, 'CLOSED');
			const txid = knownTx(
				proof.decodeTx(Buffer.from(close.transaction, 'base64'))
			);
			chain.blocks![txid] = 121;
			await block(booted);
			await both(booted, {
				phase: 'confirming',
				confirmations: 1,
				reason: null,
				since: null
			});
			chain.proves = false;
			clock.ms += 1_000;
			await block(booted);
			// The server's count goes on, and says no more than that.
			await block(booted);
			await both(booted, {
				phase: 'confirming',
				confirmations: 3,
				reason: 'CHAIN_NO_ANSWER',
				since: START + 1_000
			});
			chain.proves = true;
			await block(booted);
			await block(booted);
			await both(booted, { reason: null, since: null });
		});

		it('by one side alone says so for all that comes back, and for one channel whose payout alone has no answer', async () => {
			const chain = server({ proves: true });
			const booted = await up({ chain });
			const channelId = asset(booted, 2);
			says(booted, channelId, 'FORCE_CLOSED');
			await block(booted);
			await both(booted, { phase: 'forced', reason: null, since: null });
			chain.proves = false;
			await block(booted);
			await block(booted);
			await both(booted, {
				phase: 'forced',
				reason: 'CHAIN_NO_ANSWER',
				since: START
			});
			chain.proves = true;
			await block(booted);
			await block(booted);
			await both(booted, { reason: null, since: null });

			// The host's own look at the payouts, which no step of a pass makes.
			const { failedPayouts } = DualFundingWallet.prototype;
			undo.push(() => {
				DualFundingWallet.prototype.failedPayouts = failedPayouts;
			});
			let failed: ReturnType<typeof failedPayouts> = [];
			DualFundingWallet.prototype.failedPayouts = () => failed;
			const { ChainNoAnswer } = tapgarden.TapgardenErrorCode;
			const silence = new TapError('ERR_BEIGNET_TIMEOUT', 'a wait ended', {
				cause: new TapError(ChainNoAnswer, 'the server is away')
			});
			failed = [{ channelId: '9e'.repeat(32), error: silence }];
			await block(booted);
			expect(await failing(booted)).to.deep.equal([
				{ step: 'payouts', code: 'CHAIN_NO_ANSWER', since: START }
			]);
			await both(booted, { phase: 'forced', reason: null });
			failed = [{ channelId, error: silence }];
			await block(booted);
			await both(booted, { phase: 'forced', reason: 'CHAIN_NO_ANSWER' });
			// Any other fault has its place in `failing` alone.
			failed = [{ channelId, error: new Error('a record does not read') }];
			await block(booted);
			await both(booted, { phase: 'forced', reason: null });
			expect(await failing(booted)).to.deep.equal([
				{ step: 'payouts', code: 'WALLET_ERROR', since: START }
			]);
			failed = [];
			await block(booted);
			expect(await failing(booted)).to.deep.equal([]);
		});

		it("by one side alone says what the engine's own transaction waits for beside its blocks, and since when", async () => {
			const chain = server({ proves: true });
			const booted = await up({ chain, mainnetRules: true });
			const channelId = asset(booted, 2);
			const TEN_MINUTES = 600_000;
			const waits = (waitsFor?: string, ms = TEN_MINUTES): void =>
				void Object.assign(booted.channels[0], {
					exit: waitsFor && { waitsFor, since: clock.ms - ms }
				});
			says(booted, channelId, 'FORCE_CLOSED');
			let last: Pick<AssetExtensionClose, 'reason' | 'since'> | undefined;
			for (const [waitsFor, reason] of [
				['coin', 'EXIT_COIN_SHORT'],
				['fee', 'EXIT_FEES_HIGH'],
				// To a person the same, and so it has gone on since then.
				['package', 'EXIT_FEES_HIGH'],
				['server', 'CHAIN_NO_ANSWER'],
				// Its blocks alone, a word that this version does not know, and an
				// engine that says none.
				['block', null],
				['another', null],
				[undefined, null]
			] as const) {
				clock.ms += 1_000;
				if (last?.reason !== reason)
					last = { reason, since: reason && clock.ms };
				waits(waitsFor);
				await block(booted);
				clock.ms += 1_000;
				await block(booted);
				await both(booted, { phase: 'forced', ...last });
			}
			// The engine says it of a server that only did not show it yet too, as
			// at the start of every such close.
			waits('server', TEN_MINUTES - 1);
			await block(booted);
			await both(booted, { phase: 'forced', reason: null, since: null });
			clock.ms += 1;
			await block(booted);
			await both(booted, {
				phase: 'forced',
				reason: 'CHAIN_NO_ANSWER',
				since: clock.ms
			});
			// Nobody can say how a close stands by a block of the day before.
			waits('coin');
			chain.mined = clock.ms - DAY - 1;
			await block(booted);
			await both(booted, { phase: 'forced', reason: 'CHAIN_SILENT' });
			chain.mined = clock.ms;
			await block(booted);
			await both(booted, { phase: 'forced', reason: 'EXIT_COIN_SHORT' });
			// Of a channel that is open the engine says no such thing.
			says(booted, channelId, 'NORMAL');
			await block(booted);
			expect(await single(booted)).to.include({ close: null });
		});
	});
});
