import { expect } from 'chai';
import type {
	AssetExtensionSwitch,
	AssetExtensionSwitchQuote
} from '../src/extension';
import { conversionAttemptKey } from '../src/lightning-dual-conversion-store';
import { allRows, engineFits, viewOf } from './extension-harness';
import {
	again,
	ASSET,
	cutShort,
	DAY,
	gate,
	openWallet,
	OTHER,
	pass,
	pathOf,
	quote,
	standInHosts,
	start,
	status,
	told,
	TXID,
	WAITS,
	type Attempt,
	type StandIn,
	type Wallet
} from './extension-switch-fixture';

/** How a switch stands when the host has it on record so. */
const PHASES: Partial<Record<Attempt['state'], string>> = {
	pending: 'agreeing',
	released: 'confirming',
	funded: 'confirming',
	cancelled: 'cancelling',
	adopted: 'done',
	withdrawn: 'returned',
	reverted: 'returned'
};
const DONE = { state: 'adopted', traded: 'everything' } as const;
/** One that nobody has on record began nothing, and one that only the engine has taken over is not done. */
const phaseOf = (attempt?: Partial<Attempt>): string | undefined =>
	attempt?.behind
		? 'confirming'
		: attempt?.state
			? PHASES[attempt.state]
			: 'returned';

describe('a switch that is cut off, in @doberge/beignet/extension', function () {
	this.timeout(120000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	let running: Wallet[] = [];
	const undo: (() => void)[] = [];
	/** With an app in the same process that asks for a switch in the moment it is told of it. */
	const read = (wallet: Wallet): Wallet => {
		running.push(wallet);
		wallet.host.onEvent((name, data) => {
			if (name === 'assets:switch')
				status(wallet, { quoteId: (data as { id: string }).id }).catch(
					() => undefined
				);
		});
		return wallet;
	};
	const up = async (holds: 'bitcoin' | 'asset' = 'bitcoin'): Promise<Wallet> =>
		read(await openWallet({ holds }));
	const restarted = async (wallet: Wallet): Promise<Wallet> =>
		read(await again(wallet));
	beforeEach(() => {
		undo.push(standInHosts());
	});
	afterEach(async () => {
		for (const wallet of running) await wallet.stop();
		running = [];
		for (const back of undo.splice(0).reverse()) back();
	});

	/** What the wallet says of a switch: undefined where it says that there is none. */
	const found = async (
		wallet: Wallet,
		of: { quoteId: string }
	): Promise<AssetExtensionSwitch | undefined> => {
		const answer = await status(wallet, of).catch((error: Error) => error);
		if (!(answer instanceof Error)) return answer;
		expect(await wallet.refused(pathOf(of))).to.include({ code: 'NOT_FOUND' });
		return undefined;
	};
	const phaseIs = (
		wallet: Wallet,
		of: { quoteId: string },
		phase: string
	): Promise<void> =>
		wallet.until(
			async () =>
				wallet.life.over || (await status(wallet, of)).phase === phase,
			phase
		);

	/** The rest of a switch that both sides have agreed to, as far as the daemon gets. */
	const goesOn = async (
		wallet: Wallet,
		of: { quoteId: string }
	): Promise<void> => {
		const { standIn, chain, life } = wallet;
		const steps: (() => void | Promise<void>)[] = [
			(): Promise<void> => {
				chain.blocks = { [TXID]: 0 };
				standIn.moves({ state: 'released', txid: TXID });
				return phaseIs(wallet, of, 'confirming');
			},
			...[1, 2, 3].map((depth) => (): Promise<void> => {
				chain.blocks = { [TXID]: 121 };
				chain.height = Math.max(chain.height, 120 + depth);
				return pass(wallet);
			}),
			// The engine first, and the host after it, which tells nobody.
			(): Promise<void> => {
				standIn.moves({ ...DONE, behind: true });
				return pass(wallet);
			},
			(): Promise<void> => {
				standIn.moves({ behind: undefined }, false);
				return phaseIs(wallet, of, 'done');
			}
		];
		for (const step of steps) {
			if (life.over) return;
			await step();
		}
	};
	const stopped = (error: unknown): undefined => {
		expect(error).to.be.instanceOf(Error);
		return undefined;
	};

	for (const [name, holds, to] of [
		['an asset', 'bitcoin', ASSET],
		['bitcoin', 'asset', 'bitcoin']
	] as const)
		it(`is found again and never started twice, at any write of one to ${name}`, async () => {
			const first = await up(holds);
			const at = first.life.commits;
			const whole = await quote(first, to);
			await start(first, whole);
			await goesOn(first, whole);
			const writes = first.life.commits - at;
			// The quote, the row, the host's three, and what the row saw of them.
			expect(writes).to.be.greaterThan(9);
			const ends: Record<string, number> = {};
			for (let n = 1; n <= writes; n++) {
				const wallet = await up(holds);
				const { standIn, life } = wallet;
				life.endsAfter = life.commits + n;
				let given = await quote(wallet, to).catch(stopped);
				if (given && !life.over) await start(wallet, given).catch(stopped);
				if (given && !life.over) await goesOn(wallet, given);
				await wallet.until(() => life.over, `write ${n} of ${writes}`);

				const next = await restarted(wallet);
				// Whoever has not heard the quote gets the same one.
				given ??= await quote(next, to);
				expect(standIn.asks, `at ${n}`).to.have.length(1);
				const { quoteId } = given;
				const { newest } = standIn;
				const row = await found(next, given);
				// There is no row only where the host was never called.
				if (!row) expect(standIn.starts, `at ${n}`).to.deep.equal([]);
				else expect(row.phase, `at ${n}`).to.equal(phaseOf(newest));
				const end = row?.phase ?? 'none';
				ends[end] = (ends[end] ?? 0) + 1;

				// A quote that has a row is given to nobody again.
				const asked = await quote(next, to).catch(stopped);
				if (row) expect(asked?.quoteId).to.not.equal(quoteId);
				else expect(asked?.quoteId).to.equal(quoteId);
				const once = await start(next, given);
				expect(once.phase).to.equal(row ? row.phase : 'agreeing');
				if (['agreeing', 'confirming'].includes(once.phase))
					await goesOn(next, given);
				const last = await status(next, given);
				expect(last.phase).to.equal(
					once.phase === 'returned' ? 'returned' : 'done'
				);
				expect(last.confirmations).to.equal(last.phase === 'done' ? 3 : null);

				// Nothing was told twice, over both lives of the daemon.
				const said = [...told(wallet), ...told(next)].map((data) =>
					JSON.stringify(data)
				);
				expect(new Set(said).size, said.join()).to.equal(said.length);
				// It goes on answering, and nothing begins it again.
				next.clock.ms += 400 * DAY;
				expect(await start(next, given)).to.deep.equal({
					...last,
					now: next.clock.ms
				});
				expect(standIn.starts.length, `at ${n}`).to.be.at.most(1);
			}
			// Each place to stop in is among them: before the row, between it and
			// the host's record, before anything could trade, after it, and done.
			expect(Object.keys(ends).sort()).to.deep.equal([
				'confirming',
				'done',
				'none',
				'returned'
			]);
			expect(ends.returned).to.be.greaterThan(1);
		});

	it('is never begun after the end of its quote, at whichever write the daemon stopped', async () => {
		// None, the row, the host's record, and what the row saw of it.
		for (let n = 0; n <= 3; n++) {
			const wallet = await up();
			const { standIn, life } = wallet;
			const given = await quote(wallet, ASSET);
			life.over = !n;
			life.endsAfter = life.commits + n;
			await start(wallet, given).catch(stopped);
			expect(life.over).to.equal(true);
			wallet.clock.ms = given.expiresAt;
			const calls = standIn.starts.length;
			const next = await restarted(wallet);
			const row = await found(next, given);
			expect(!row).to.equal(!n);
			if (row)
				expect(await start(next, given)).to.include({ phase: 'returned' });
			else
				expect(await next.refused('/switch/start', given)).to.deep.include({
					code: 'QUOTE_EXPIRED',
					details: { started: false }
				});
			expect(standIn.starts).to.have.length(calls);
		}
	});

	it('has not begun where the engine names an older one again after the stop', async () => {
		const wallet = await up();
		const { standIn, life } = wallet;
		// Two of somebody else's: one is done, and the next was refused at once.
		const theirs = '97'.repeat(32);
		standIn.moves(
			{ attempt: theirs, quoteId: OTHER, to: ASSET, agreed: true, ...DONE },
			false
		);
		standIn.moves(
			{
				attempt: '98'.repeat(32),
				quoteId: '4e'.repeat(32),
				agreed: false,
				state: 'withdrawn',
				traded: 'nothing'
			},
			false
		);
		const given = await quote(wallet, ASSET);
		life.endsAfter = life.commits + 1;
		await start(wallet, given).catch(stopped);
		const next = await restarted(wallet);
		expect(standIn.newest).to.include({ attempt: theirs });
		expect(await status(next, given)).to.include({
			phase: 'returned',
			reason: 'SWITCH_FAILED'
		});
		// Nor does it keep the next one from starting.
		next.clock.ms = given.expiresAt;
		expect(await start(next, await quote(next, ASSET))).to.include({
			phase: 'agreeing'
		});
	});

	it('is not said to be over while the record of the host does not read', async () => {
		const wallet = await up();
		const { life } = wallet;
		const given = await quote(wallet, ASSET);
		life.endsAfter = life.commits + 1;
		await start(wallet, given).catch(stopped);
		const next = await restarted(wallet);
		const rows = viewOf(next.rows);
		const key = `ln/${conversionAttemptKey('99'.repeat(32))}`;
		rows.set(key, '{');
		expect(await status(next, given)).to.include({
			phase: 'uncertain',
			reason: null
		});
		rows.delete(key);
		expect(await status(next, given)).to.include({ phase: 'returned' });
	});

	it('is right after the next pass when the event of the host was lost', async () => {
		const wallet = await up();
		const { standIn } = wallet;
		const given = await quote(wallet, ASSET);
		await start(wallet, given);
		const phases = (): unknown[] =>
			told(wallet).map((data) => (data as { phase: string }).phase);
		// Nobody asks for it meanwhile: a route would look as well.
		standIn.moves({ state: 'released', txid: TXID }, false);
		await pass(wallet);
		expect(phases()).to.include('confirming');
		standIn.moves(DONE, false);
		await pass(wallet);
		expect(phases().at(-1)).to.equal('done');
		expect(
			Object.values(allRows(wallet.rows)).some((row) =>
				row.includes('"phase":"done"')
			)
		).to.equal(true);
		// Nor when the daemon stopped between the host's write and its event.
		wallet.clock.ms += 120_000;
		const second = await quote(wallet, ASSET);
		await start(wallet, second);
		wallet.life.endsAfter = wallet.life.commits + 1;
		standIn.moves({ state: 'released', txid: TXID });
		const next = await restarted(wallet);
		await next.until(() => told(next).length > 0);
		expect(told(next)[0]).to.include({
			id: second.quoteId,
			phase: 'confirming'
		});
	});

	it('is not begun by a node that was built again meanwhile, and nobody is told that it never was', async () => {
		const wallet = await up();
		const given = await quote(wallet, ASSET);
		const { waits, open } = gate();
		wallet.standIn.waits.check = waits;
		const refused = wallet.refused('/switch/start', given);
		await wallet.until(() => wallet.standIn.checks.length === 2);
		await wallet.rebuild();
		delete wallet.standIn.waits.check;
		// Whoever asks the new one may have been quicker.
		expect(await start(wallet, given)).to.include({ phase: 'agreeing' });
		open();
		const { code, details } = await refused;
		expect(code).to.equal('ASSETS_STARTING');
		expect(details ?? {}).to.not.have.property('started');
		expect(wallet.standIn.starts).to.have.length(1);
		expect(await status(wallet, given)).to.include({ phase: 'agreeing' });
	});

	it('is not taken for one that never was by a look while the host is still at it', async () => {
		undo.push(cutShort(WAITS.start));
		const wallet = await up();
		const given = await quote(wallet, ASSET);
		const { waits, open } = gate();
		wallet.standIn.waits.start = waits;
		expect(await start(wallet, given)).to.include({ phase: 'starting' });
		// The daemon stops, and what waited goes on in nobody's name.
		wallet.life.over = true;
		const next = await restarted(wallet);
		expect(await status(next, given)).to.include({ phase: 'returned' });
		expect(next.standIn.newest).to.equal(undefined);
		next.life.over = true;
		open();
		const last = await restarted(next);
		expect(await status(last, given)).to.include({ phase: 'returned' });
	});

	it('holds all of this in any order of stops, repeats, lost replies and ends', async () => {
		const GOES: StandIn['goes'][] = [
			'agreed',
			'agreed',
			'agreed',
			'refused',
			'reserved',
			'ended',
			'unsaid'
		];
		/** What can come of a switch, by what it is now. */
		const NEXT: Partial<Record<Attempt['state'], Partial<Attempt>[]>> = {
			pending: [
				{ state: 'released', txid: TXID },
				{ state: 'released', txid: TXID },
				{ state: 'withdrawn', traded: 'nothing', reasonCode: 'declined' }
			],
			released: [{ state: 'funded' }, { ...DONE, behind: true }],
			funded: [{ ...DONE, behind: true }, { state: 'cancelled' }],
			cancelled: [{ state: 'reverted', traded: 'nothing' }, { ...DONE }]
		};
		const phases = new Set<string>();
		for (let seed = 1; seed <= 20; seed++) {
			let random = seed * 0x9e3779b1;
			/** A whole number below `limit`, the same ones for a seed each time. */
			const pick = (limit: number): number => {
				random =
					(Math.imul(random ^ (random >>> 15), 0x2c1b3c6d) + 0x1b873593) | 0;
				return ((random ^ (random >>> 13)) >>> 0) % limit;
			};
			let wallet = await up();
			const { standIn, life, clock } = wallet;
			const quotes: AssetExtensionSwitchQuote[] = [];
			/** How each switch the host had on record ended, or stands. */
			const states = new Map<string, Attempt>();
			const steps: string[] = [];
			const check = async (): Promise<void> => {
				const said = `seed ${seed}: ${steps.join(', ')}`;
				const { newest } = standIn;
				if (newest?.agreed) states.set(newest.quoteId, newest);
				expect(new Set(standIn.starts).size, said).to.equal(
					standIn.starts.length
				);
				let open = 0;
				for (const given of quotes) {
					const row = await found(wallet, given);
					const { quoteId } = given;
					if (!row) expect(standIn.starts, said).to.not.include(quoteId);
					else {
						phases.add(row.phase);
						expect(row.phase, said).to.equal(phaseOf(states.get(quoteId)));
						if (!['done', 'returned'].includes(row.phase)) open++;
					}
				}
				expect(open, said).to.be.at.most(1);
			};
			for (let i = 0; i < 24; i++) {
				if (!pick(4)) life.endsAfter = life.commits + 1 + pick(4);
				switch (pick(7)) {
					case 0:
					case 1: {
						const to = pick(4) ? ASSET : OTHER;
						steps.push(`quote ${to.slice(0, 2)}`);
						const answer = await quote(wallet, to).catch(stopped);
						if (answer && quotes.at(-1)?.quoteId !== answer.quoteId)
							quotes.push(answer);
						break;
					}
					case 2:
					case 3: {
						const given = quotes[quotes.length - 1 - pick(2)] ?? quotes[0];
						if (!given) break;
						standIn.goes = GOES[pick(GOES.length)];
						steps.push(`start ${given.quoteId.slice(-1)} ${standIn.goes}`);
						const before = standIn.starts.length;
						const answer = await wallet
							.refused('/switch/start', given)
							.catch(() => undefined);
						// What is said not to have begun has no switch, now or later.
						if (answer?.details?.started === false)
							expect(
								standIn.newest?.quoteId === given.quoteId &&
									standIn.newest.state !== 'withdrawn',
								steps.join()
							).to.equal(false);
						if (before < standIn.starts.length) steps.push('called');
						break;
					}
					case 4:
					case 5: {
						const { newest } = standIn;
						const next = newest?.behind
							? [{ behind: undefined }]
							: NEXT[newest?.state ?? 'adopted'];
						if (!next || !newest?.agreed || life.over) break;
						const change = next[pick(next.length)];
						steps.push(change.state ?? 'taken over');
						standIn.moves(change, pick(2) > 0);
						break;
					}
					default:
						steps.push('time');
						clock.ms += pick(2) ? 30_000 : 130_000;
				}
				if (life.over) {
					steps.push('a stop');
					wallet = await restarted(wallet);
				}
				delete life.endsAfter;
				await check();
			}
		}
		expect([...phases].sort()).to.deep.equal([
			'agreeing',
			'cancelling',
			'confirming',
			'done',
			'returned'
		]);
	});
});
