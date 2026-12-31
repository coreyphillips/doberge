import { expect } from 'chai';
import { asset, engineFits } from './extension-harness';
import {
	again,
	cutShort,
	end,
	HELD,
	offerUnits,
	settle,
	WAITS
} from './extension-payments-fixture';
import {
	claim,
	coinOf,
	firstOfTwo,
	put,
	showing,
	type Coin
} from './extension-primary-fixture';
import {
	asks,
	openCase,
	over,
	pays,
	phase,
	placesOf,
	preimageOf,
	randomOf,
	round,
	says,
	stored,
	type Case,
	type Random
} from './extension-units-fixture';

/*
 * Random lives of a channel, added up as they go. The module, its history and
 * the host's store are the real ones. The engine, the other side and the chain
 * are a model:
 *
 * - A round has three steps: it is signed for the other side, the host here
 *   writes it down, and the other side revokes the one before. Only the last
 *   ends the payments that the round took out. The close can come at any step.
 * - The chain takes the last commitment of this side, one of the other side's
 *   last ones, or an old one of its. From this side's own the wallet takes a
 *   payment in two transactions.
 * - Blocks go, up to 8 at once, and another commitment can take the place of
 *   the first.
 * - The engine and the host look at a block one after the other, in either
 *   order, and the wallet is asked in between, sends on and starts again.
 *
 * Another run: ORDERS=1200 SEED=11 mocha ... A failure says which life it is.
 */
const { ORDERS = '200', SEED = '1' } = process.env;
/** So many blocks later nothing of a transaction changes any more, for the engine. */
const DEEP = 6;

interface Payment {
	out: boolean;
	/** Its number in the channel. One that comes in gets it with its round. */
	id: number;
	hash: string;
	units: bigint;
	/** The block from which the one that pays can take it back. */
	expiry: number;
	preimage: Buffer;
	/** Of one that comes in. */
	quoteId: string;
	/** Whether the one that it goes to takes it, once he has decided. */
	isTaken?: boolean;
	/** The end that its row in the history says. */
	ended?: 'paid' | 'failed';
	/** The channel closed before any round had it, and the engine lists it no more. */
	isDropped?: true;
}
interface Round {
	/** This side's units, without its payments. */
	local: bigint;
	payments: Payment[];
	/** The number of this side's next payment. */
	next: number;
	/** The payments that it took out. */
	takenOut: Payment[];
}
interface Tx {
	name: string;
	/** What it spends. A commitment has none. */
	parent?: Tx;
	/** How many blocks after that one's. */
	delay: number;
	/** The first block that can have it, whatever it spends. */
	from: number;
	/** The block that has it. */
	height?: number;
	/** It spends a commitment that the chain has no more. */
	isDead?: true;
	/** The payment that it decides. */
	payment?: Payment;
	/** Of one of this wallet's: its number, and what tells it. */
	n?: number;
	lockTime?: number;
	preimage?: Buffer;
	coin?: Coin;
	/** Of a claim, and not the first of two transactions: the units that it brings. */
	units?: bigint;
	/** The block that the host has written down for it. */
	noted?: number;
	/** It spends an old commitment of the other side's, which gives more than was this side's. */
	isOld?: true;
	/** The wallet has sent its units on. */
	isSent?: true;
}

const sum = (all: readonly { units?: bigint }[]): bigint =>
	all.reduce((total, { units = 0n }) => total + units, 0n);
/** The first block that can have it. */
const soonest = ({ parent, delay, from }: Tx): number =>
	parent && parent.height === undefined
		? Infinity
		: Math.max(from, (parent?.height ?? 0) + delay);

/** What the lives came by, so that a change of the model does not make them dull. */
const seen = new Map<string, number>();
const note = (what: string): void => {
	seen.set(what, (seen.get(what) ?? 0) + 1);
};

class Life {
	private readonly trace: string[] = [];
	private readonly payments: Payment[] = [];
	private readonly rounds: Round[];
	/** The rounds that were signed for the other side, that the host here has written down, and that the other side has made its only one. */
	private signed = 0;
	private kept = 0;
	private agreed = 0;
	private isClosed = false;
	private isRecovered = false;
	/** The state that the chain took, and all the transactions of the close. */
	private taken?: Round;
	private isOld = false;
	private readonly txs: Tx[] = [];
	private made = 0;
	private sentOn = 0n;

	private constructor(
		private readonly r: Random,
		private readonly c: Case,
		local: bigint,
		/** What another channel that closes brings. */
		private readonly other: bigint
	) {
		this.rounds = [{ local, payments: [], next: 0, takenOut: [] }];
		this.tell(`${local} units, and ${other} of another channel`);
		const { node } = c.wallet;
		const read = node.getAuxiliaryChannelInfo as (id: Buffer) => object;
		node.getAuxiliaryChannelInfo = (id: unknown): unknown =>
			(id as Buffer).toString('hex') === c.channelId
				? { ...read(id as Buffer), htlcs: this.listed() }
				: read(id as Buffer);
	}

	static async run(seed: number): Promise<void> {
		const r = randomOf(seed);
		const local = r.pick([600n, 450n, 300n, 150n]);
		const c = await openCase(local);
		const other = r.chance(0.25) ? 60n : 0n;
		if (other)
			asset(c.wallet, 0x55, {
				units: [other, 100n],
				info: { state: 'FORCE_CLOSED' },
				row: { state: 'FORCE_CLOSED' }
			});
		const life = new Life(r, c, local, other);
		try {
			await life.pays();
			await life.closes();
		} catch (error) {
			(error as Error).message += `\n\nlife ${seed}\n${life.trace.join('\n')}`;
			throw error;
		} finally {
			await life.c.wallet.stop();
		}
	}

	private tell(what: string): void {
		this.trace.push(`${this.c.tip}: ${what}`);
	}
	private get live(): Tx[] {
		return this.txs.filter(({ isDead }) => !isDead);
	}
	private isDeep({ height }: Tx): boolean {
		return height !== undefined && this.c.tip - height >= DEEP;
	}
	/** This side's payments that the round does not have yet. */
	private since({ next }: Round): Payment[] {
		return this.payments.filter(
			({ out, id, isDropped }) => out && id >= next && !isDropped
		);
	}
	/** What the engine lists: its last state, and what this side has sent since. A close changes nothing of it. */
	private listed(): object[] {
		const state = this.rounds[this.agreed];
		return [...state.payments, ...this.since(state)].map((each) => ({
			htlcId: BigInt(each.id),
			direction: each.out ? 'offered' : 'received',
			paymentHash: Buffer.from(each.hash, 'hex'),
			wireAmountMsat: 355_000n,
			cltvExpiry: each.expiry,
			auxiliaryAmount: each.units,
			customRecords: new Map(),
			allocations: [{ assetId: HELD, units: each.units }]
		}));
	}

	/** What the wallet has in all, and what of it nobody has decided, where that is sure. */
	private wanted(): { least: bigint; most: bigint; sending?: bigint } {
		const ledger = this.rounds[this.kept];
		const since = this.since(ledger);
		const own = ledger.payments.filter(({ out }) => out);
		const paid = ({ ended }: Payment): boolean => ended === 'paid';
		const paidIn = ledger.payments.filter(({ out }) => !out);
		const has = this.other - this.sentOn;
		const least =
			has +
			ledger.local -
			sum(since.filter(paid)) +
			sum(own.filter((each) => !paid(each))) +
			sum(paidIn.filter(paid));
		// One that comes in is this wallet's as soon as it shows the preimage. Its
		// claim says so before its row does.
		const homes = this.txs.filter(({ noted }) => noted !== undefined);
		const most = homes.some(({ isOld }) => isOld)
			? has + this.c.total
			: least + sum(paidIn.filter((each) => each.isTaken && !each.ended));
		const under = [...own, ...since].filter((each) => !paid(each));
		if (!this.isClosed) return { least, most, sending: sum(under) };
		const undecided = under.filter(
			({ id, ended }) => !ended && !this.c.ends[id]
		);
		const isPlain =
			this.taken === ledger &&
			!since.length &&
			!homes.some(({ isDead }) => isDead) &&
			new Set(under.map(({ units }) => units)).size === under.length;
		if (homes.length && !isPlain) return { least, most };
		return {
			least,
			most,
			sending: sum(
				undecided.filter(
					(each) =>
						!homes.some(
							({ payment, parent }) =>
								payment === each || parent?.payment === each
						)
				)
			)
		};
	}
	private async compare(step: string): Promise<void> {
		const { channel, sending, arriving, onChain } = await placesOf(
			this.c.wallet
		);
		const all = channel + sending + arriving + onChain;
		const wanted = this.wanted();
		const { least, most } = wanted;
		note('looks');
		if (least !== most) note('of them not exact');
		const isRight =
			all >= least &&
			all <= most &&
			(wanted.sending === undefined || BigInt(sending) === wanted.sending);
		if (isRight) return;
		const range = least === most ? String(least) : `${least} to ${most}`;
		throw new Error(
			`${step}: ${channel} in the channel, ${sending} sending, ${arriving} arriving and ${onChain} on chain are ${all}, not ${range}` +
				(wanted.sending === undefined ? '' : ` with ${wanted.sending} sending`)
		);
	}
	private async look(step: string, part = 1): Promise<void> {
		if (!this.r.chance(part)) return;
		await this.compare(step);
		if (!this.r.chance(0.04)) return;
		note('starts');
		this.tell('a new start');
		this.c.wallet = await again(this.c.wallet);
		await this.compare(`${step}, after a new start`);
	}

	/** The channel is open: payments, and the steps of their rounds. */
	private async pays(): Promise<void> {
		for (let steps = 3 + this.r.below(16); steps; steps--) {
			if (this.r.chance(0.3)) await this.sends();
			else if (this.r.chance(0.2)) await this.isOffered();
			else if (this.signed === this.agreed) this.signs();
			else if (this.kept < this.signed) this.keeps();
			else await this.agrees();
			await this.look('open', 0.4);
		}
	}
	private add(
		payment: Pick<Payment, 'out' | 'id' | 'hash' | 'units' | 'preimage'>,
		quoteId = ''
	): void {
		this.payments.push({
			...payment,
			quoteId,
			expiry: this.c.tip + 5 + this.r.below(25)
		});
	}
	private async sends(): Promise<void> {
		const units = this.r.pick([150n, 150n, 100n, 50n]);
		const ledger = this.rounds[this.kept];
		if (ledger.local - sum(this.since(ledger)) < units) return;
		const id = this.payments.filter(({ out }) => out).length;
		const { paymentHash: hash } = await pays(this.c, id, units);
		this.add({ out: true, id, hash, units, preimage: preimageOf(id) });
		this.tell(`${units} sent as ${id}`);
		note('payments out');
	}
	private async isOffered(): Promise<void> {
		const units = this.r.pick([150n, 100n, 40n]);
		const coming = sum(this.payments.filter(({ id }) => id < 0));
		// The other side has them by both rounds: the module goes by the one here.
		for (const at of [this.signed, this.kept]) {
			const { local, payments } = this.rounds[at];
			if (this.c.total - local - sum(payments) - coming < units) return;
		}
		const { quoteId, paymentHash, preimage } = await asks(this.c, units);
		this.add(
			{ out: false, id: -1, hash: paymentHash, units, preimage },
			quoteId
		);
		this.tell(`${units} are to come in`);
		note('payments in');
	}
	private signs(): void {
		const { local, payments, next } = this.rounds[this.agreed];
		const made: Round = { local, payments: [...payments], next, takenOut: [] };
		for (const payment of payments) {
			if (payment.out && this.r.chance(0.6))
				payment.isTaken ??= this.r.chance(0.5);
			if (payment.isTaken === undefined || this.r.chance(0.3)) continue;
			made.payments.splice(made.payments.indexOf(payment), 1);
			made.takenOut.push(payment);
			if (payment.out !== payment.isTaken) made.local += payment.units;
		}
		const numbers = this.payments.filter(({ out, id }) => !out && id >= 0);
		for (const payment of this.payments)
			if (!payment.out && payment.id < 0) {
				payment.id = numbers.length;
				numbers.push(payment);
				made.payments.push(payment);
			} else if (payment.out && payment.id === made.next) {
				if (this.r.chance(0.2)) continue;
				made.next++;
				made.local -= payment.units;
				made.payments.push(payment);
			}
		this.rounds.push(made);
		this.signed++;
		const names = (all: Payment[]): string =>
			all.map(({ out, id }) => (out ? 'out ' : 'in ') + id).join(', ') || '-';
		this.tell(
			`round ${this.signed} signed: ${made.local}, with ${names(made.payments)}, without ${names(made.takenOut)}`
		);
	}
	private keeps(): void {
		const { local, payments } = this.rounds[++this.kept];
		round(
			this.c,
			local,
			...payments.map(({ out, id, hash, units }) =>
				stored(out ? 'local' : 'peer', id, hash, units)
			)
		);
		this.tell(`round ${this.kept} written down here`);
	}
	private async agrees(): Promise<void> {
		const { payments, takenOut } = this.rounds[++this.agreed];
		this.tell(`round ${this.agreed} is the only one`);
		for (const payment of takenOut) {
			this.c.ends[payment.out ? payment.id : -1] = payment.isTaken
				? 'fulfilled'
				: 'failed';
			await this.ends(payment, payment.isTaken ? 'paid' : 'failed');
		}
		for (const payment of payments) {
			const { out, isTaken, quoteId, hash, units, id } = payment;
			if (out || isTaken || this.r.chance(0.2)) continue;
			this.c.wallet.life.offered = BigInt(id);
			offerUnits(this.c.wallet, { quoteId, paymentHash: hash }, [units]);
			payment.isTaken = true;
			this.tell(`in ${id} taken`);
		}
	}
	/** The engine says how a payment ended, and its row in the history follows. */
	private async ends(payment: Payment, how: 'paid' | 'failed'): Promise<void> {
		const { out, id, hash, units, quoteId, preimage } = payment;
		const { wallet } = this.c;
		this.tell(`${out ? 'out' : 'in'} ${id} has ${how}`);
		if (out) end(wallet, how === 'paid' ? preimage : undefined, [BigInt(id)]);
		else if (how === 'paid')
			settle(wallet, { quoteId, paymentHash: hash }, BigInt(id), units);
		// The row of one that comes in goes on waiting where nobody took it.
		if (out || how === 'paid') await phase(this.c, hash, how);
		payment.ended = how;
	}

	private async closes(): Promise<void> {
		note(
			this.signed === this.agreed
				? 'closes between two rounds'
				: this.kept < this.signed
					? 'closes before the host has the round'
					: 'closes before the other side has revoked'
		);
		says(this.c, 'FORCE_CLOSED');
		this.isClosed = true;
		this.tell('closed');
		await this.look('closed');
		// What no commitment can have is over at once.
		for (const payment of this.since(this.rounds[this.signed])) {
			payment.isDropped = true;
			this.c.ends[payment.id] = 'closed';
			await this.ends(payment, 'failed');
		}
		await this.look('without what no round has', 0.5);
		this.commits();
		for (let blocks = 0; ; blocks++) {
			expect(blocks, 'the blocks until all of it is home').to.be.below(200);
			await this.block();
			const isHome = this.live.every(
				({ units, noted }) => units === undefined || noted !== undefined
			);
			if (this.isRecovered && isHome && this.r.chance(0.3)) break;
		}
		expect(await placesOf(this.c.wallet), 'at the end').to.deep.equal({
			channel: 0,
			sending: 0,
			arriving: Number(this.other),
			onChain: Number(this.wanted()[this.isOld ? 'most' : 'least'] - this.other)
		});
	}
	/** The commitment that the chain is to take, and what spends it. */
	private commits(): void {
		const { r, c } = this;
		for (const tx of this.txs) tx.isDead = true;
		const isOurs = r.chance(0.45);
		this.isOld = !isOurs && this.agreed > 0 && r.chance(0.15);
		const kind = isOurs
			? 'its own'
			: this.isOld
				? 'an old'
				: "the other side's";
		const at = isOurs
			? this.kept
			: this.isOld
				? r.below(this.agreed)
				: r.pick([this.agreed, this.kept, this.signed]);
		note(`the chain takes ${kind} commitment`);
		const { local, payments } = (this.taken = this.rounds[at]);
		const commitment: Tx = {
			name: `${kind} commitment ${at}`,
			delay: 0,
			from: 0
		};
		const add = (tx: Pick<Tx, 'name'> & Partial<Tx>): Tx => {
			const made = { parent: commitment, delay: 1, from: 0, ...tx };
			this.txs.push(made);
			return made;
		};
		/** A transaction of this wallet's. A newer engine signs some for the height of the tip. */
		const own = (tx: Pick<Tx, 'name'> & Partial<Tx>): Tx =>
			add({
				n: ++this.made,
				lockTime: 0,
				...(this.isOld ? { isOld: true } : {}),
				...tx
			});
		const tipOrNone = (): number => r.pick([0, c.tip]);
		this.txs.push(commitment);
		const delay = isOurs ? DEEP + 2 : 1;
		if (local) own({ name: 'the balance', units: local, delay });
		if (this.isOld) {
			const theirs = c.total - local - sum(payments);
			if (theirs)
				own({ name: 'their balance', units: theirs, lockTime: tipOrNone() });
			for (const payment of payments)
				own({
					name: `the penalty for ${payment.id}`,
					units: payment.units,
					lockTime: tipOrNone(),
					payment
				});
			return;
		}
		for (const payment of payments) {
			const { out, id, units, expiry, preimage } = payment;
			if (out) payment.isTaken ??= r.chance(0.4);
			const { isTaken } = payment;
			const from = isTaken ? 0 : expiry;
			const name = `${out ? 'out' : 'in'} ${id}`;
			// Whoever has the preimage takes it at once, the one that paid once it ran out.
			if (out === !!isTaken) {
				add({ name: `the other side's of ${name}`, from, payment });
				continue;
			}
			const tells = out
				? { lockTime: expiry }
				: { preimage, lockTime: isOurs ? 0 : tipOrNone() };
			const more = { name: `the claim of ${name}`, units };
			if (!isOurs) own({ ...more, ...tells, from, payment });
			else {
				const parent = own({
					name: `the first of ${name}`,
					...tells,
					from,
					payment
				});
				own({ ...more, parent, delay });
				note('payments in two transactions');
			}
		}
	}
	private async block(): Promise<void> {
		const { c, r } = this;
		for (const tx of this.live)
			if (tx.n && !tx.coin && tx.parent?.height && c.tip >= tx.from) {
				const coin = await coinOf(
					tx.n,
					tx.units ?? 1n,
					1_000n,
					c.tip,
					tx.lockTime
				);
				tx.coin = tx.preimage ? showing(coin, tx.preimage) : coin;
				if (tx.units === undefined) firstOfTwo(c.wallet, c.channelId, tx.coin);
				else this.writes(tx);
			}
		await this.look('claims signed', 0.2);
		const soon = Math.min(
			...this.live.filter(({ height }) => !height).map(soonest)
		);
		// Nothing can be in the blocks before.
		const jump = soon > c.tip + 1 && r.chance(0.7);
		c.tip = jump ? Math.min(soon, c.tip + DEEP + 1) : c.tip + 1;
		this.mines();
		await this.look('a block', 0.3);
		await this.passes();
		if (this.r.chance(this.isRecovered ? 0.3 : 0.12)) await this.loses();
		if (this.r.chance(0.08)) await this.sendsOn();
	}
	/** Some of what fits is in the block at the tip. */
	private mines(): void {
		for (const tx of this.live)
			if (
				!tx.height &&
				soonest(tx) <= this.c.tip &&
				(!tx.n || tx.coin) &&
				this.r.chance(0.6)
			) {
				tx.height = this.c.tip;
				this.tell(`${tx.name} is in a block`);
			}
	}
	private async passes(): Promise<void> {
		const passes = [
			async (): Promise<void> => this.decides(),
			async (): Promise<void> => this.notes()
		];
		if (this.r.chance(0.5)) passes.reverse();
		for (const pass of passes) {
			await pass();
			await this.look('a pass', 0.4);
		}
	}
	/** The engine goes by the depth of what decides a payment. */
	private async decides(): Promise<void> {
		const { live, c } = this;
		const [commitment] = live;
		const next = this.rounds[this.agreed + 1];
		for (const payment of new Set([
			...this.rounds[this.agreed].payments,
			...(next?.payments ?? [])
		])) {
			const { out, id, isTaken, ended } = payment;
			const tx = live.find((each) => each.payment === payment);
			if (ended || !commitment.height) continue;
			if (this.isOld ? tx && out : tx) {
				// The preimage is known as soon as the other side shows it.
				if (out && isTaken && !this.isOld ? !tx!.height : !this.isDeep(tx!))
					continue;
				if (!out || !isTaken || this.isOld) {
					if (out) c.ends[id] = 'timed-out';
					await this.look('the engine has said it', 0.3);
				}
				await this.ends(payment, isTaken && !this.isOld ? 'paid' : 'failed');
			} else if (isTaken && next?.takenOut.includes(payment) && !this.isOld) {
				if (out || this.isDeep(commitment)) await this.ends(payment, 'paid');
			} else if (this.isDeep(commitment)) {
				if (out) c.ends[id] = 'timed-out';
				await this.ends(payment, 'failed');
			}
		}
		const isAll = live.every(
			(tx) =>
				this.isDeep(tx) && (tx.units === undefined || tx.noted !== undefined)
		);
		if (!isAll || this.isRecovered) return;
		over(c);
		this.isRecovered = true;
		this.tell('recovered');
	}
	private writes({ n, coin, parent, noted }: Tx): void {
		claim(
			this.c.wallet,
			this.c.channelId,
			n!,
			coin!,
			noted,
			parent!.coin?.record.anchorOutPoint.split(':')[0]
		);
	}
	/** The host looks at the block of each of its claims. */
	private async notes(): Promise<void> {
		const { wallet } = this.c;
		for (const tx of this.txs) {
			const { coin, units, n, lockTime, preimage, isSent } = tx;
			const height = tx.isDead ? undefined : tx.height;
			if (!coin || units === undefined || height === tx.noted) continue;
			const sent = isSent ? { spent: true } : {};
			if (height === undefined) {
				tx.noted = undefined;
				this.writes(tx);
				this.tell(`${tx.name} is in no block`);
				await this.look('a claim without its block', 0.2);
				// Where the node proves blocks nobody can say that it is gone.
				if (this.r.chance(0.6))
					await put(wallet, coin, { spentExternally: true, ...sent });
				continue;
			}
			const made = await coinOf(n!, units, 1_000n, height, lockTime);
			tx.coin = preimage ? showing(made, preimage) : made;
			await put(wallet, tx.coin, { spentExternally: false, ...sent });
			await this.look('an output before the block of its claim', 0.2);
			tx.noted = height;
			this.writes(tx);
			this.tell(`${tx.name} is home`);
		}
	}
	/** Some of the last blocks go. */
	private async loses(): Promise<void> {
		const { c, r, live } = this;
		const [commitment] = live;
		if (!commitment.height) return;
		const deepest = this.isRecovered ? c.tip - commitment.height : 8;
		const first = c.tip - r.below(Math.min(deepest, 8));
		for (const tx of live)
			if (tx.height && tx.height >= first) tx.height = undefined;
		this.tell(`the blocks from ${first} on are gone`);
		note(`blocks gone${this.isRecovered ? ' once it was recovered' : ''}`);
		// The other side was paid out of the first one, or a payee was.
		const isUsed =
			this.txs.some(({ isSent }) => isSent) ||
			live.some(
				({ payment }) => payment?.out && payment.isTaken && payment.ended
			);
		if (!commitment.height && !isUsed && r.chance(0.5)) {
			note('another commitment');
			this.commits();
		}
		c.tip += r.below(2);
		this.mines();
		await this.look('blocks gone', 0.5);
		await this.passes();
	}
	private async sendsOn(): Promise<void> {
		const tx = this.live.find(({ noted, isSent }) => noted && !isSent);
		if (!tx) return;
		tx.isSent = true;
		this.sentOn += tx.units!;
		await put(this.c.wallet, tx.coin!, { spent: true });
		this.tell(`${tx.name} is sent on`);
		note('sends on');
		await this.look('sent on');
	}
}

describe('the units of a channel in any order of payments, closes and blocks, in @doberge/beignet/extension', function () {
	this.timeout(0);
	before(function () {
		if (!engineFits()) this.skip();
	});
	let slow: () => void;
	beforeEach(() => {
		slow = cutShort(WAITS.end);
	});
	afterEach(() => slow());

	it(`are in one place each, by one answer: ${ORDERS} lives`, async () => {
		const wrong: string[] = [];
		for (let n = 0; n < Number(ORDERS); n++)
			try {
				await Life.run(Number(SEED) * 1_000_003 + n);
			} catch (error) {
				wrong.push((error as Error).message);
			}
		if (process.env.SEED) console.log(Object.fromEntries(seen));
		expect(wrong.length, `${wrong[0]}\n\nlives that are wrong`).to.equal(0);
		for (const what of [
			'closes between two rounds',
			'closes before the host has the round',
			'closes before the other side has revoked',
			'the chain takes its own commitment',
			"the chain takes the other side's commitment",
			'the chain takes an old commitment',
			'payments in two transactions',
			'another commitment',
			'blocks gone',
			'blocks gone once it was recovered',
			'sends on',
			'starts'
		])
			expect(seen.get(what), what).to.be.above(3);
	});
});
