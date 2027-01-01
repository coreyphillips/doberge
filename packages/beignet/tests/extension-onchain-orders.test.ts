import { expect } from 'chai';
import type { proof } from 'doberge';
import { engineFits } from './extension-harness';
import {
	idOf,
	quiet,
	Sender,
	SendState,
	spent
} from './extension-onchain-fixture';
import { randomOf, type Random } from './extension-units-fixture';

/*
 * Random lives of a wallet that sends its units from the chain. The module,
 * the library and the engine's wallet are the real ones. The chain is a small
 * one that refuses a low fee, forgets what it took, does not say that it took
 * it, hands on what it refused, replaces blocks and goes away, the proof
 * server goes away too, and the daemon is killed at any row that it reads or
 * writes. In half of the lives the wallet is put back once to a copy from the
 * middle of a send, mostly beside a chain server that has not caught up.
 *
 * Whatever the order: an address is paid once at most, a send that failed is
 * nowhere on the chain, and each unit is in one place.
 *
 * Another run: LIVES=400 SEED=7 mocha ... A failure says which life it is, and
 * LIFE=7000021 has that one alone.
 */
const { LIVES = '8', SEED = '1', LIFE } = process.env;
const UNITS = 100;
const OPEN = ['sending', 'confirming', 'uncertain'];
/** What the coins come from, which is nowhere on this chain. */
const OUTSIDE = '77'.repeat(32);

/** What was seen in all lives: a life that never comes to it shows nothing of it. */
const seen = new Map<string, number>();
const note = (what: string): unknown =>
	seen.set(what, (seen.get(what) ?? 0) + 1);

class Life {
	private readonly told: string[] = [];
	/** Each address that a send was asked for, with its units and the quotes of its tries. */
	private readonly asked = new Map<
		string,
		{ units: number; quotes: string[] }
	>();
	/** Each address that there was, with its units. */
	private readonly every = new Map<string, number>();
	private copy?: ReturnType<Sender['copy']>;
	/** The wallet runs on an older copy: what was sent after it is not in its rows. */
	private isOld = false;
	/** What had its block at one time, and what of it the chain has lost since. */
	private readonly had: Set<string>;
	private readonly lost: proof.MsgTx[] = [];
	/** What a server that is behind has not read: its last blocks, and what waits for one. */
	private readonly blocks: proof.MsgTx[][] = [];
	private readonly waiting: proof.MsgTx[] = [];

	private constructor(
		private readonly r: Random,
		private readonly s: Sender,
		/** In this life the wallet is put back to a copy. */
		private readonly isPutBack: boolean
	) {
		this.had = new Set(s.all().map(idOf));
	}

	static async run(seed: number): Promise<void> {
		const r = randomOf(seed);
		const isPutBack = r.chance(0.5);
		const coins = [20_000, 8_000, 3_000].slice(r.below(isPutBack ? 2 : 4));
		const splits = coins.length > 0 && (isPutBack || r.chance(0.5));
		const sender = await Sender.with({
			byRules: r.chance(0.5),
			sats: r.pick([1_000n, 5_550n]),
			coins,
			...(splits && {
				first: async (s: Sender) => {
					await s.split(BigInt(10 + r.below(60)));
					if (!isPutBack) return;
					// One that is younger than the others: a server that is behind lacks its last block.
					await s.coin(4_000);
					await s.split(BigInt(5 + r.below(25)));
				}
			})
		});
		const life = new Life(r, sender, isPutBack);
		sender.minimum = r.pick([0, 3, 3, 6]);
		try {
			for (let moves = 6 + r.below(16); moves; moves--) {
				await life.move();
				await life.isRight();
			}
			await life.end();
		} catch (error) {
			const log = sender.app.log.map(({ message }) => message).join('\n');
			throw new Error(
				`life ${seed}: ${life.told.join('; ')}\n${(error as Error).stack}\n${log}`
			);
		} finally {
			sender.down = false;
			await sender.stop();
		}
	}

	private tell(what: string): void {
		this.told.push(what);
	}

	private async move(): Promise<void> {
		const { r, s } = this;
		const isRefused = (await s.rowsOf()).some(
			({ phase, reason }) => phase === 'confirming' && reason !== null
		);
		const lacks = this.blocks.length > 0;
		const moves: [number, string, () => unknown][] = [
			[3, 'a new address', () => this.press()],
			[
				this.isOld ? 12 : isRefused ? 8 : 2,
				'an address again',
				() => this.asked.size && this.press([...this.asked.keys()].pop())
			],
			[
				1,
				'one of all addresses again',
				() => this.asked.size && this.press(r.pick([...this.asked.keys()]))
			],
			[1, 'a request again', () => this.repeat()],
			[4, 'a block', () => this.mine()],
			[2, 'some blocks', () => this.mine(2 + r.below(5))],
			[2, 'another least fee', () => (s.minimum = r.pick([0, 3, 6]))],
			[1, 'the chain server goes or comes', () => (s.down = !s.down)],
			[1, 'its next answer is lost', () => (s.silent = 1)],
			[
				1,
				'the proof server goes or comes',
				() => (s.proofs.away = !s.proofs.away)
			],
			[2, 'the daemon is killed', () => this.killed(() => s.goes())],
			[lacks ? 0 : 2, 'other blocks', () => this.reorganise()],
			[lacks ? 0 : 1, 'one is forgotten', () => this.forget()],
			[isRefused ? 4 : 1, 'one is handed on', () => this.handOn()],
			[
				lacks ? 0 : 1,
				'a coin comes',
				() => !s.down && s.coin(5_000 + r.below(20_000))
			],
			[1, 'a pass', () => s.goes()],
			[
				this.copy && !this.isOld ? 90 : 0,
				'an older copy',
				() => this.restore()
			],
			[
				lacks || this.waiting.length ? 12 : 0,
				'the chain server catches up',
				() => this.catchesUp()
			]
		];
		let at = r.below(moves.reduce((sum, [weight]) => sum + weight, 0));
		const [, name, does] = moves.find(([weight]) => (at -= weight) < 0)!;
		this.tell(name);
		await does();
		await quiet();
	}

	/** Sends units to an address, as an app does for a person. */
	private async press(
		to?: string,
		satsPerVbyte = this.r.pick([1, 2, 4, 8])
	): Promise<void> {
		const { r, s } = this;
		const most = this.isPutBack ? 30 : UNITS;
		const units = to ? this.asked.get(to)!.units : 1 + r.below(most);
		to ??= await s.to(BigInt(units));
		this.every.set(to, units);
		const code = (error: { extensionCode?: string }): string => {
			if (!error.extensionCode) throw error;
			return error.extensionCode;
		};
		const quote = await s.quote(to, { satsPerVbyte }).catch(code);
		this.tell(
			`${units} at ${satsPerVbyte}: ${typeof quote === 'string' ? quote : quote.replaces ? 'instead' : 'a quote'}`
		);
		if (typeof quote === 'string') {
			expect(quote).to.not.equal('WALLET_ERROR');
			note(quote);
			if (this.isOld && this.asked.has(to)) note(`${quote} in an older copy`);
			return;
		}
		if (this.isOld && this.asked.has(to)) note('again from an older copy');
		const asked = this.asked.get(to) ?? { units, quotes: [] };
		this.asked.set(to, asked);
		asked.quotes.push(quote.quoteId);
		if (r.chance(0.2)) await this.between();
		if (quote.replaces) note('a second try');
		const keeps = this.isPutBack && !this.copy;
		let answer = 'nothing';
		let isRefused = false;
		const isKilled = await this.killed(
			async () => {
				await s.begin(quote).then(
					({ phase, reason }) => (answer = `${phase} ${reason}`),
					(error) => {
						answer = code(error);
						isRefused = true;
					}
				);
			},
			r.chance(0.25),
			keeps
		);
		this.tell(isKilled ? `${answer}, and killed` : answer);
		note(isKilled ? 'killed while it sends' : answer);
		if (isKilled || !isRefused) return;
		// With one confirmation the block of the units themselves can be replaced.
		if (s.byRules) expect(answer).to.not.equal('WALLET_ERROR');
		// Who was refused can rely on it: that try goes nowhere.
		const row = await s.row(quote.quoteId).catch(code);
		if (typeof row !== 'string' && row.phase !== 'failed')
			expect(row.quoteId).to.not.equal(quote.quoteId);
	}
	/** What can happen between a quote and its send. */
	private async between(): Promise<void> {
		const what = this.r.below(3);
		this.tell(['meanwhile a block', 'meanwhile another fee', 'late'][what]);
		if (what === 0) await this.mine();
		else if (what === 1) this.s.minimum = this.r.pick([0, 3, 6]);
		else await this.handOn();
	}
	private async repeat(): Promise<void> {
		const quotes = [...this.asked.values()].flatMap((each) => each.quotes);
		if (!quotes.length) return;
		const before = this.s.handed;
		const quoteId = this.r.pick(quotes);
		await this.s.begin({ quoteId, feeSats: 50_000 }).catch(() => undefined);
		// A pass can be handing on what is out. Nothing new is made.
		if (this.s.handed > before) note('repeated while something is out');
	}

	/** Runs something, and ends the daemon at any row that it reads or writes, or not at all. */
	private async killed(
		work: () => Promise<unknown>,
		really = true,
		keeps = false
	): Promise<boolean> {
		const { r, s } = this;
		let rows = r.below(r.pick([30, 400, 2_000]));
		// Most sends are out after some 90 of them.
		let until = r.below(110);
		s.endsWhen = (): boolean => {
			if (keeps && !until--) {
				this.copy = s.copy();
				this.tell('a copy is kept');
			}
			return really && !rows--;
		};
		await work().catch((error) => {
			if (!s.gone) throw error;
		});
		await quiet();
		const isGone = s.gone;
		s.endsWhen = undefined;
		if (isGone) await s.up();
		return isGone;
	}
	private async restore(): Promise<void> {
		const { down } = this.s;
		// What was asked for after the copy is not known to it.
		this.isOld = true;
		this.s.down = false;
		if (this.r.chance(0.85)) this.fallsBehind();
		await this.s.restore(this.copy!);
		this.s.down = down;
		for (const [to, { quotes }] of this.asked) {
			const rows = await Promise.all(
				quotes.map((id) => this.s.row(id).catch(() => undefined))
			);
			if (!rows.some(Boolean)) this.asked.delete(to);
		}
		note('an older copy');
	}

	// The chain.

	private async mine(blocks = 1): Promise<void> {
		const { s } = this;
		for (; blocks; blocks--) {
			// One that the server lacks comes as it was.
			const next = this.blocks.shift();
			for (const tx of next ?? []) this.makesWay(tx);
			s.server.mine(...(next ?? s.server.mempool));
			if (!s.down) await s.scan();
			await s.goes();
		}
	}
	private fallsBehind(): void {
		const { server } = this.s;
		const depth = this.r.below(4);
		this.waiting.push(...server.mempool.splice(0));
		for (let at = depth; at; at--)
			this.blocks.push(server.block(server.tip + 1 - at).slice(1));
		if (depth) server.unmine(depth);
		this.tell(`it lacks ${this.waiting.length} and ${depth} blocks`);
		if (depth) note('the server lacks blocks');
		if (this.waiting.length) note('the server lacks a payment');
	}
	/** It reads the blocks that it lacks, and hears of what others had first. */
	private async catchesUp(): Promise<void> {
		const { s, r } = this;
		await this.mine(this.blocks.length);
		for (const tx of this.waiting.splice(0))
			if (this.fits(tx, true) && this.comes(tx))
				note('the server hears of a payment');
		if (r.chance(0.7)) await this.mine(1 + r.below(7));
		else await s.goes();
	}
	/** Whether what it spends is there, and nothing else has it, or nothing in a block where it comes `instead`. */
	private fits(tx: proof.MsgTx, instead: boolean): boolean {
		const { mempool } = this.s.server;
		const all = this.s.all();
		const known = new Set([OUTSIDE, ...all.map(idOf)]);
		const taken = new Set(
			all.filter((one) => !instead || !mempool.includes(one)).flatMap(spent)
		);
		return (
			!known.has(idOf(tx)) &&
			spent(tx).every((one) => known.has(one.slice(0, 64)) && !taken.has(one))
		);
	}
	/** Another node had it, and hands it on. */
	private comes(tx: proof.MsgTx): boolean {
		this.makesWay(tx);
		if (!this.fits(tx, false)) return false;
		this.s.server.mempool.push(tx);
		return true;
	}
	/** Whatever spends the same leaves the mempool. */
	private makesWay(tx: proof.MsgTx): void {
		const takes = new Set(spent(tx));
		for (const other of [...this.s.server.mempool])
			if (spent(other).some((one) => takes.has(one))) this.evict(other);
	}
	/** One leaves the mempool, and with it whatever spends it. */
	private evict(tx: proof.MsgTx): void {
		const { mempool } = this.s.server;
		const at = mempool.indexOf(tx);
		if (at < 0) return;
		mempool.splice(at, 1);
		const id = idOf(tx);
		if (this.had.has(id)) this.lost.push(tx);
		for (const other of [...mempool])
			if (spent(other).some((one) => one.startsWith(id))) this.evict(other);
	}
	private forget(): void {
		const { mempool } = this.s.server;
		if (mempool.length) this.evict(this.r.pick(mempool));
	}
	/** What had its block and is lost comes back, where nothing else has taken its place. */
	private bringBack(): void {
		let left = this.lost.splice(0);
		for (let before = -1; left.length !== before;) {
			before = left.length;
			left = left.filter((tx) => !this.fits(tx, false) || !this.comes(tx));
			if (left.length < before) note('what was lost comes back');
		}
	}
	/** Another node had kept what this one refused, and it comes out after all. */
	private async handOn(instead = false): Promise<void> {
		const able = this.s.refused.filter((tx) => this.fits(tx, instead));
		if (!able.length || !this.comes(this.r.pick(able))) return;
		this.tell('a refused one is out');
		note(instead ? 'another takes the block' : 'a refused one is out');
	}
	/** The last blocks are replaced. What was in them waits again, or another takes its place. */
	private async reorganise(): Promise<void> {
		const { s, r } = this;
		const depth = 1 + r.below(3);
		const gone = Array.from({ length: depth }, (_, at) =>
			s.server.block(s.server.tip - at).slice(1)
		).reverse();
		s.server.unmine(depth);
		s.server.mempool.unshift(...gone.flat());
		for (const tx of gone.flat()) this.had.add(idOf(tx));
		if (gone.flat().length) note('a block with something in it is replaced');
		if (r.chance(0.3)) await this.handOn(true);
		if (r.chance(0.5)) await this.mine(depth + 1);
		else {
			const kept = s.server.mempool.splice(0);
			for (let n = 0; n <= depth; n++) s.server.mine();
			s.server.mempool.push(...kept);
			if (!s.down) await s.scan();
			await s.goes();
		}
	}

	// What has to be so.

	private async isRight(): Promise<void> {
		const { s } = this;
		const rows = await s.rowsOf();
		for (const to of this.every.keys())
			expect(s.paying(to).length, 'an address is paid twice').to.be.at.most(1);
		const phases = rows.map(({ phase }) => phase);
		// With one confirmation the block of what another copy sent can be replaced while the next one is out.
		if (s.byRules || !this.isOld)
			expect(
				phases.filter((phase) => OPEN.includes(phase)).length,
				'two sends at a time'
			).to.be.at.most(1);
		if (this.isOld) return;
		let left = UNITS;
		for (const { address: to, phase, units, txid } of rows) {
			if (phase === 'done' || phase === 'delivering') {
				left -= Number(units);
				// With one confirmation its block can be replaced, and another's come instead.
				if (s.byRules)
					expect(s.paying(to), `${phase}, and not on the chain`).to.deep.equal([
						txid
					]);
			}
			const again = rows.filter((row) => row.address === to);
			if (phase === 'failed' && again.every((row) => row.phase === 'failed'))
				expect(s.paying(to), 'failed, and out').to.deep.equal([]);
		}
		const { sending, onChain } = await s.held();
		this.tell(`[${phases.join()}: ${sending} ${onChain}]`);
		expect(sending + onChain, 'the units of the wallet').to.equal(left);
	}

	/** All is well again: what is open comes to its end, and nothing is held any more. */
	private async end(): Promise<void> {
		const { s } = this;
		this.tell('the end');
		s.down = false;
		s.silent = 0;
		s.minimum = 0;
		s.proofs.away = false;
		await this.catchesUp();
		// Nobody can tell what became of outputs that the chain does not know.
		this.bringBack();
		await s.coin(30_000);
		for (let n = 0; n < 4; n++) {
			await this.mine(8);
			await this.isRight();
			for (const row of await s.rowsOf())
				if (row.phase === 'confirming') {
					expect(row.reason).to.be.oneOf(['SEND_FEE_LOW', 'SEND_INPUT_GONE']);
					await this.press(row.address, 8);
				}
		}
		const rows = await s.rowsOf();
		for (const { phase, reason } of rows)
			expect([phase, reason].join(' ')).to.be.oneOf([
				'done ',
				...(this.isOld ? ['delivering PROOF_MISSING'] : []),
				...[
					'SEND_STOPPED',
					'SEND_UNKNOWN',
					'SEND_INPUT_GONE',
					'CHAIN_NO_ANSWER',
					'COINS_SHORT',
					'QUOTE_CHANGED',
					'QUOTE_EXPIRED',
					...(s.byRules ? [] : ['WALLET_ERROR'])
				].map((why) => `failed ${why}`)
			]);
		for (const { phase } of rows) note(`at the end ${phase}`);
		const { onChain, sendable = 0 } = await s.held();
		if (this.isOld) {
			// What was sent after the copy is in none of its rows, and not among its units.
			const paid = [...this.every].reduce(
				(sum, [to, units]) => sum + units * s.paying(to).length,
				0
			);
			expect(onChain + paid, 'a unit counted twice').to.be.at.most(UNITS);
			return;
		}
		for (const { state, mayBeOut } of s.parcels()) {
			expect(state).to.be.oneOf([SendState.Complete, SendState.Cancelled]);
			expect(mayBeOut).to.equal(undefined);
		}
		expect(s.reserved()).to.equal(0);
		expect(sendable).to.equal(onChain);
		let received = 0;
		for (const { address: to, phase, units } of rows)
			if (phase === 'done') {
				received += Number(units);
				expect(await s.receives(to)).to.equal(BigInt(received));
			}
	}
}

describe('Units on chain that are sent in any order of blocks, refusals and stops', function () {
	this.timeout(0);
	before(function () {
		if (!engineFits()) this.skip();
	});

	it(`are paid once to an address at most, and are in one place each: ${LIFE ?? LIVES} lives`, async () => {
		const wrong: string[] = [];
		const lives = LIFE
			? [Number(LIFE)]
			: Array.from(
					{ length: Number(LIVES) },
					(_, n) => Number(SEED) * 1_000_003 + n
				);
		for (const life of lives)
			await Life.run(life).catch((error: Error) => wrong.push(error.message));
		if (process.env.SEED || LIFE)
			console.log(Object.fromEntries([...seen].sort()), wrong.join('\n\n'));
		expect(wrong.length, `${wrong[0]}\n\nlives that are wrong`).to.equal(0);
	});
});
