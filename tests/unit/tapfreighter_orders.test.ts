import { expect } from 'chai';
import type { TapAddress } from '../../src/address';
import {
	AssetType,
	decodeAsset,
	formatOutPoint,
	parseOutPoint,
	type Genesis,
	type OutPoint
} from '../../src/asset';
import { MemoryCourier } from '../../src/courier';
import { sha256 } from '../../src/encoding';
import { isTapError, TapError, WalletErrorCode } from '../../src/errors';
import type { AnchorBlock } from '../../src/proof/create';
import {
	blockHash,
	decodeTx,
	encodeTx,
	txid,
	type BlockHeader,
	type MsgTx
} from '../../src/proof/tx';
import {
	Freighter,
	memoryFreighterStores,
	SendState,
	TapfreighterErrorCode as E,
	type CoinSelection,
	type FreighterConfig,
	type ParcelOutcome,
	type SendParcel,
	type TransferChain,
	type TransferWallet
} from '../../src/tapfreighter';
import { Minter } from '../../src/tapgarden';
import { FakeWallet, TestKeys } from './tapgarden_fixtures';

/*
 * Random orders of events around a transfer that the network refuses for its
 * fee. The freighter runs over its stores, with a wallet that has coins, an app
 * that stops at any write, a host that does what the documents ask of it, and a
 * chain with a mempool, evictions, replacement, blocks and reorganisations. The
 * refused transaction may get out at any time. At the end nothing is held, the
 * balance is what the chain says, no payment was made twice, and whoever was
 * paid has the proof.
 *
 * All is drawn from the seed, in the order in which it happens. One draw more
 * or less, and each seed below is another order.
 */
interface Options {
	/** The minConfirmations of the wallet, 1 unless said. */
	depth?: number;
	/** The deepest reorganisation. None unless said. */
	reorgs?: number;
	/** The app stops now and then, inside a write. */
	kills?: boolean;
	/** The host names the inputs of some payments itself. */
	named?: boolean;
	/** The host cancels a queued transfer that is refused for one that is out. */
	cancels?: boolean;
	/** The app shows or queues a second try before it lets go of the first. */
	ahead?: boolean;
	/** Some payments go to an address that was paid before, on purpose. */
	again?: boolean;
	/** All units are in one output, so each transfer spends what the last left. */
	single?: boolean;
	/** How many payments there are at most, 3 unless said. */
	most?: number;
}

const idOf = (tx: MsgTx): string => txid(tx).toString('hex');
const spentBy = (tx: MsgTx): string[] =>
	tx.txIn.map(({ prevOut }) => formatOutPoint(prevOut));
const madeBy = (tx: MsgTx): string[] =>
	tx.txOut.map((_, index) => formatOutPoint({ hash: txid(tx), index }));
const signed = (p: SendParcel): MsgTx | undefined =>
	p.signedTx === undefined
		? undefined
		: decodeTx(Buffer.from(p.signedTx, 'hex'));
const nameOf = (state: SendState): string =>
	Object.entries(SendState).find(([, value]) => value === state)![0];
/** Somebody else's transaction that makes these outputs. */
const paying = (from: string, txOut: MsgTx['txOut']): MsgTx => ({
	version: 2,
	lockTime: 0,
	txIn: [
		{
			prevOut: { hash: sha256(Buffer.from(from)), index: 0 },
			signatureScript: Buffer.alloc(0),
			witness: [],
			sequence: 0
		}
	],
	txOut
});

/** What is drawn from a seed (mulberry32). */
class Draws {
	constructor(private state: number) {}
	next(): number {
		this.state = (this.state + 0x6d2b79f5) | 0;
		let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
	}
	below(n: number): number {
		return Math.floor(this.next() * n);
	}
	chance(p: number): boolean {
		return this.next() < p;
	}
	pick<T>(from: readonly T[]): T {
		return from[this.below(from.length)];
	}
}

/** The app: it stops at a write, and does nothing more until it starts again. */
class App {
	private isDead = false;
	/** The writes until then, if it stops. */
	private left = -1;

	get isRunning(): boolean {
		return !this.isDead;
	}
	stopsAfter(writes: number): void {
		this.left = writes;
	}
	start(): void {
		this.isDead = false;
		this.left = -1;
	}
	runs(): void {
		if (this.isDead) throw new Error('the app was killed');
	}
	writes(): void {
		if (this.left >= 0 && this.left-- === 0) this.isDead = true;
		this.runs();
	}
}

/** The chain as its one server shows it. */
class Net {
	readonly blocks: { header: BlockHeader; txs: MsgTx[] }[] = [];
	mempool: MsgTx[] = [];
	/** What it asks for in sat/vB, and what each transaction pays. */
	minimum = 0;
	readonly rates = new Map<string, number>();
	/** What it refused for its fee, and can hand on all the same. */
	readonly refused: MsgTx[] = [];
	/** What was in a block that a reorganisation took away. */
	readonly replaced: MsgTx[] = [];
	private readonly outputs = new Set<string>();
	private fillers = 0;

	constructor() {
		for (let i = 0; i < 5; i++) this.mine([]);
	}
	get tip(): number {
		return this.blocks.length - 1;
	}
	/** Has it know the outputs of `tx`: whoever spends one needs `tx`. */
	know(tx: MsgTx, rate = 1): void {
		for (const point of madeBy(tx)) this.outputs.add(point);
		this.rates.set(idOf(tx), rate);
	}
	private rateOf(tx: MsgTx): number {
		return this.rates.get(idOf(tx)) ?? 1;
	}
	confirmed(): MsgTx[] {
		return this.blocks.flatMap(({ txs }) => txs.slice(1));
	}
	all(): MsgTx[] {
		return [...this.confirmed(), ...this.mempool];
	}
	heightOf(id: string): number | undefined {
		const at = this.blocks.findIndex(({ txs }) =>
			txs.some((tx) => idOf(tx) === id)
		);
		return at < 0 ? undefined : at;
	}
	/** The transactions of `txs` that spend what `tx` spends. */
	rivals(txs: MsgTx[], tx: MsgTx): MsgTx[] {
		const points = new Set(spentBy(tx));
		return txs.filter((x) => spentBy(x).some((point) => points.has(point)));
	}
	hasParents(tx: MsgTx, among = this.all()): boolean {
		const made = new Set(among.flatMap(madeBy));
		return spentBy(tx).every(
			(point) => made.has(point) || !this.outputs.has(point)
		);
	}
	mine(txs: MsgTx[]): void {
		const all = [
			paying(`f${this.fillers++}`, [
				{ value: 1n, pkScript: Buffer.from([0x6a]) }
			]),
			...txs
		];
		let layer = all.map((tx) => txid(tx));
		while (layer.length > 1) {
			if (layer.length % 2) layer.push(layer[layer.length - 1]);
			layer = Array.from({ length: layer.length / 2 }, (_, i) =>
				sha256(sha256(Buffer.concat([layer[2 * i], layer[2 * i + 1]])))
			);
		}
		const last = this.blocks[this.blocks.length - 1];
		this.blocks.push({
			txs: all,
			header: {
				version: 0x20000000,
				prevBlock: last ? blockHash(last.header) : Buffer.alloc(32),
				merkleRoot: layer[0],
				timestamp: 1_700_000_000 + this.blocks.length * 600,
				bits: 0x207fffff,
				nonce: this.fillers
			}
		});
		const mined = new Set(txs.map(idOf));
		this.mempool = this.mempool.filter(
			(tx) => !mined.has(idOf(tx)) && !this.rivals(txs, tx).length
		);
		this.prune();
	}
	/** Drops what spends an output that is gone. */
	private prune(): void {
		for (;;) {
			const kept = this.mempool.filter((tx) => this.hasParents(tx));
			if (kept.length === this.mempool.length) return;
			this.mempool = kept;
		}
	}
	/** What it says to `tx`. With `force` its fee does not matter. */
	take(tx: MsgTx, force = false): 'ok' | 'fee' | 'missing' | 'replacement' {
		if (this.all().some((x) => idOf(x) === idOf(tx))) return 'ok';
		if (this.rivals(this.confirmed(), tx).length || !this.hasParents(tx))
			return 'missing';
		if (!force && this.rateOf(tx) < this.minimum) {
			if (!this.refused.some((x) => idOf(x) === idOf(tx)))
				this.refused.push(tx);
			return 'fee';
		}
		const rivals = this.rivals(this.mempool, tx);
		if (rivals.some((x) => this.rateOf(x) >= this.rateOf(tx)))
			return 'replacement';
		if (rivals.length) {
			this.mempool = this.mempool.filter((x) => !rivals.includes(x));
			this.prune();
		}
		this.mempool.push(tx);
		return 'ok';
	}
	/** Its minimum rises or falls, and what pays less is gone. */
	asks(minimum: number): void {
		this.minimum = minimum;
		this.mempool = this.mempool.filter((tx) => this.rateOf(tx) >= minimum);
		this.prune();
	}
	unspent(point: OutPoint, script: Buffer): boolean {
		const all = this.all();
		const from = all.find((tx) => txid(tx).equals(point.hash));
		return (
			!!from?.txOut[point.index]?.pkScript.equals(script) &&
			!all.some((tx) => spentBy(tx).includes(formatOutPoint(point)))
		);
	}
	/** Takes the last `n` blocks away, and gives back what was in them. */
	drop(n: number): MsgTx[] {
		const back = this.blocks.splice(-n).flatMap(({ txs }) => txs.slice(1));
		this.replaced.push(...back);
		return back;
	}
	chain(): TransferChain {
		const block = (tx: MsgTx, depth = 1): AnchorBlock => {
			const height = this.heightOf(idOf(tx));
			if (height === undefined || this.tip - height + 1 < depth)
				throw new Error('not yet');
			const { header, txs } = this.blocks[height];
			return {
				header,
				height,
				transactions: txs,
				txIndex: txs.findIndex((x) => idOf(x) === idOf(tx))
			};
		};
		return {
			currentHeight: async () => this.tip,
			txBlockHeight: async (id): Promise<number> => {
				const height = this.heightOf(id.toString('hex'));
				if (height === undefined) throw new Error('unknown');
				return height;
			},
			meanBlockTimestamp: async () => 1_700_000_000,
			verifyHeader: async (header, height): Promise<void> => {
				const at = this.blocks[height];
				if (!at || !blockHash(at.header).equals(blockHash(header)))
					throw new Error('header not on the best chain');
			},
			waitForConfirmation: async (tx, depth) => block(tx, depth),
			isAnchorUnspent: async (point, script) => this.unspent(point, script),
			waitForOutput: async (
				script
			): ReturnType<TransferChain['waitForOutput']> => {
				for (const tx of this.confirmed()) {
					const outputIndex = tx.txOut.findIndex(({ pkScript }) =>
						pkScript.equals(script)
					);
					if (outputIndex >= 0) return { tx, outputIndex, block: block(tx) };
				}
				throw new Error('output not found');
			}
		};
	}
}

const OWN = Buffer.concat([Buffer.from([0, 20]), Buffer.alloc(20, 9)]);

/** The wallet's bitcoin. By chance the units pay for themselves, or a coin does. */
class Purse extends FakeWallet implements TransferWallet {
	/** Which transfer each frozen coin is kept for. */
	readonly frozen = new Map<string, string>();
	private paid = 0;

	constructor(
		private readonly net: Net,
		private readonly draws: Draws,
		private readonly app: App
	) {
		super();
	}
	/** A block in which somebody pays it. */
	receive(): void {
		const tx = paying(`coin${this.paid++}`, [
			{ value: 10_000n, pkScript: OWN }
		]);
		this.net.know(tx);
		this.net.mine([tx]);
	}
	free(): string[] {
		const spent = new Set(this.net.all().flatMap(spentBy));
		return this.net
			.all()
			.flatMap((tx) =>
				madeBy(tx).filter((_, index) => tx.txOut[index].pkScript.equals(OWN))
			)
			.filter((point) => !spent.has(point) && !this.frozen.has(point));
	}
	/** An ordinary send, which takes every free coin as wallets do by default. */
	spend(points: string[]): MsgTx {
		const tx: MsgTx = {
			version: 2,
			lockTime: 0,
			txIn: points.map((point) => ({
				prevOut: parseOutPoint(point),
				signatureScript: Buffer.alloc(0),
				witness: [],
				sequence: 1
			})),
			txOut: [0, 1, 2].map(() => ({ value: 3_000n, pkScript: OWN }))
		};
		this.net.know(tx, 6);
		return tx;
	}
	async fundTransfer(
		template: Parameters<TransferWallet['fundTransfer']>[0],
		feeRate: number,
		id?: string
	): ReturnType<TransferWallet['fundTransfer']> {
		await this.releaseFunding(id!);
		const funded = {
			...template,
			tx: decodeTx(encodeTx(template.tx)),
			outputs: [...template.outputs]
		};
		if (this.draws.chance(0.6)) {
			const [coin] = this.free();
			if (!coin) throw new TapError(WalletErrorCode.FeeAboveLimit, 'no coin');
			this.app.writes();
			this.frozen.set(coin, id!);
			funded.tx.txIn.push({
				prevOut: parseOutPoint(coin),
				signatureScript: Buffer.alloc(0),
				witness: [],
				sequence: 0xffffffff
			});
			funded.tx.txOut.push({ value: 5_000n, pkScript: OWN });
			funded.outputs.push({
				internalKey: undefined,
				bip32Derivation: [],
				trBip32Derivation: []
			});
		}
		const psbt = { tx: encodeTx(funded.tx).toString('hex'), feeRate };
		return { psbt: JSON.stringify(psbt), template: funded, fee: 1n };
	}
	async signTransfer(psbt: string): Promise<MsgTx> {
		const { tx: hex, feeRate } = JSON.parse(psbt);
		const tx = decodeTx(Buffer.from(hex, 'hex'));
		for (const input of tx.txIn) input.witness = [Buffer.alloc(64, 1)];
		this.net.know(tx, feeRate);
		return tx;
	}
	override async broadcast(tx: MsgTx): Promise<void> {
		this.app.runs();
		if (!this.net.rates.has(idOf(tx))) this.net.know(tx);
		const said = this.net.take(tx);
		if (said === 'fee') throw new TapError(WalletErrorCode.FeeTooLow, said);
		if (said === 'missing') throw new TapError(WalletErrorCode.InputGone, said);
		if (said !== 'ok') throw new Error(said);
	}
	async releaseFunding(id: string): Promise<void> {
		for (const [coin, by] of [...this.frozen])
			if (by === id) {
				this.app.writes();
				this.frozen.delete(coin);
			}
	}
}

/** What the host was asked to pay, or to burn, and what it tried. */
interface Payment {
	amount: bigint;
	kind: number;
	to?: TapAddress;
	tries: string[];
}
/**
 * How it is made: at once, queued and taken some way, shown to its user, who
 * has yet to confirm it, or only queued.
 */
type How = 'sent' | 'queued' | 'shown' | 'waiting';

class Order {
	readonly log: string[] = [];
	private readonly draws: Draws;
	private readonly app = new App();
	private readonly net = new Net();
	private readonly purse: Purse;
	private readonly stores = memoryFreighterStores();
	private readonly courier = new MemoryCourier();
	private readonly cfg: FreighterConfig;
	private readonly receiver: Freighter;
	private freighter: Freighter;
	/** The assets, one or two in the same output at first. */
	private kinds: { assetId: string; genesis: Genesis; issued: bigint }[] = [];
	private readonly payments: Payment[] = [];
	/** What the person has yet to confirm. The app leaves it out of a pass. */
	private readonly shown = new Set<string>();
	/** The wallet's ordinary sends, which it sends again at the end. */
	private readonly ordinary: MsgTx[] = [];
	private readonly names = new Map<string, string>();

	constructor(
		seed: number,
		private readonly options: Options
	) {
		this.draws = new Draws(seed);
		this.purse = new Purse(this.net, this.draws, this.app);
		const keys = new TestKeys();
		this.cfg = {
			keyRing: keys,
			signer: keys,
			wallet: this.purse,
			chain: this.net.chain(),
			stores: this.stores,
			network: 'regtest',
			minConfirmations: this.depth,
			courier: (): MemoryCourier => this.courier
		};
		const other = new TestKeys(Buffer.alloc(32, 33));
		this.receiver = new Freighter({
			...this.cfg,
			keyRing: other,
			signer: other,
			stores: memoryFreighterStores()
		});
		this.freighter = new Freighter(this.cfg);
	}
	private get depth(): number {
		return this.options.depth ?? 1;
	}
	private say(what: string): void {
		this.log.push(what);
	}
	private short(id: string): string {
		if (!this.names.has(id)) this.names.set(id, `P${this.names.size}`);
		return this.names.get(id)!;
	}
	private parcels(): Promise<SendParcel[]> {
		return this.stores.parcels.listParcels();
	}
	private address(
		amount: bigint,
		kind = 0,
		of = this.receiver
	): Promise<TapAddress> {
		return of.createAddress({
			genesis: this.kinds[kind].genesis,
			amount,
			version: 1,
			proofCourierAddr: 'universerpc://localhost:10029'
		});
	}
	private bury(txs: MsgTx[]): void {
		this.net.mine(txs);
		for (let n = 1; n < this.depth; n++) this.net.mine([]);
	}

	/** One to three outputs of units, and in half the orders two assets in them. */
	private async prepare(): Promise<void> {
		const minter = new Minter({
			keyRing: this.cfg.keyRing,
			signer: this.cfg.signer,
			wallet: this.purse,
			chain: this.cfg.chain,
			stores: this.stores,
			network: 'regtest'
		});
		const type = AssetType.Normal;
		await minter.queue({ name: 'units', type, amount: 1000n });
		if (this.draws.chance(0.5))
			await minter.queue({ name: 'others', type, amount: 500n });
		const { batchId } = await minter.finalize({ feeRate: 1 });
		this.bury(this.net.mempool);
		await minter.waitForConfirmation(batchId);
		this.kinds = (await this.freighter.listAssets())
			.sort((a, b) => Number(b.amount) - Number(a.amount))
			.map((a) => ({
				assetId: a.assetId,
				genesis: decodeAsset(Buffer.from(a.asset, 'hex')).genesis,
				issued: BigInt(a.amount)
			}));
		for (let i = 0; i < 6; i++) this.purse.receive();
		const { single, ahead } = this.options;
		// A second try has units of its own only where there are two.
		const outputs = single
			? 1
			: ahead
				? 2 + this.draws.below(2)
				: 1 + this.draws.below(3);
		for (let i = 1; i < outputs; i++) {
			const own = await this.address(BigInt(150 + 100 * i), 0, this.freighter);
			const { id } = await this.freighter.send({
				addresses: [own],
				feeRate: 1
			});
			this.bury(this.net.mempool);
			await this.freighter.waitForConfirmation(id);
			await this.freighter.receive(own);
		}
		for (let i = 0; i < 6; i++) this.net.mine([]);
		// It decides nothing, and goes on being drawn for the seeds' sake.
		this.draws.next();
		if (this.draws.chance(0.5)) await this.freighter.repairProofs();
		for (const [store, names] of [
			[this.stores.parcels, ['putParcel']],
			[this.stores.assets, ['putAsset', 'reserveAssets', 'releaseAssets']],
			[this.stores.proofs, ['putProofFile']]
		] as const) {
			const methods = store as unknown as Record<
				string,
				(...args: unknown[]) => Promise<unknown>
			>;
			for (const name of names) {
				const run = methods[name].bind(store);
				methods[name] = async (...args): Promise<unknown> => {
					this.app.writes();
					return run(...args);
				};
			}
		}
	}

	private async act<T>(
		what: string,
		run: () => Promise<T>
	): Promise<T | undefined> {
		try {
			const result = await run();
			this.say(what);
			return result;
		} catch (error) {
			const { code, details, message } = error as TapError;
			const names = Object.entries(details ?? {})
				.filter(([name]) => name === 'by' || name === 'cancelled')
				.map(([name, id]) => ` ${name} ${this.short(String(id))}`);
			this.say(`${what}: ${code ?? message}${names.join('')}`);
			return undefined;
		}
	}
	private start(): void {
		this.app.start();
		this.freighter = new Freighter(this.cfg);
		this.say('the app starts again');
	}
	/** What the documents ask of a host at each block. */
	private async pass(): Promise<void> {
		await this.act('reconcile', () => this.freighter.reconcile());
		const all = await this.act('resume', () =>
			this.freighter.resume({ filter: ({ id }) => !this.shown.has(id) })
		);
		for (const outcome of all ?? [])
			if (outcome.error !== undefined && this.app.isRunning)
				await this.answer(outcome);
	}
	private async answer({ id, error }: ParcelOutcome): Promise<void> {
		const cancel = (why: string): Promise<unknown> =>
			this.act(`the host cancels ${this.short(id)}, ${why}`, () =>
				this.freighter.cancel(id)
			);
		if (isTapError(error, E.ParcelOvertaken)) await cancel('overtaken');
		else if (isTapError(error, WalletErrorCode.FeeTooLow)) {
			if (this.draws.chance(0.5)) await cancel('refused for its fee');
		} else if (isTapError(error, WalletErrorCode.InputGone))
			await cancel('whose coin is gone');
		else if (
			this.options.cancels &&
			isTapError(error, E.ReservationConflict) &&
			error.details?.by
		)
			await cancel('refused for one that is out');
	}
	/** Runs one that may leave new parcels, and gives back which. */
	private async leaving(
		run: () => Promise<unknown>,
		tries: string[] = []
	): Promise<void> {
		const before = new Set((await this.parcels()).map(({ id }) => id));
		await run();
		for (const { id, state, mayBeOut } of await this.parcels())
			if (!before.has(id)) {
				tries.push(id);
				this.say(
					`  as ${this.short(id)}, now ${nameOf(state)}${mayBeOut ? ' and may be out' : ''}`
				);
			}
	}
	/** One output of each earlier try of the payment, and more where they do not do. */
	private async inputsOf({
		amount,
		kind,
		tries
	}: Payment): Promise<CoinSelection | undefined> {
		const all = await this.parcels();
		const own = (await this.freighter.listAssets()).filter(
			(a) => a.assetId === this.kinds[kind].assetId && !a.spent
		);
		const inputs = new Set<string>();
		for (const id of tries) {
			const spent = all.find((p) => p.id === id)?.inputs ?? [];
			const its = own.find((a) =>
				spent.some((x) => x.anchorOutPoint === a.anchorOutPoint)
			);
			if (its) inputs.add(its.anchorOutPoint);
		}
		const held = (): bigint =>
			own
				.filter((a) => inputs.has(a.anchorOutPoint))
				.reduce((sum, a) => sum + BigInt(a.amount), 0n);
		for (const a of own) if (held() < amount) inputs.add(a.anchorOutPoint);
		return inputs.size ? { inputs: [...inputs] } : undefined;
	}
	private async pay(
		payment: Payment,
		feeRate: number,
		how: How
	): Promise<void> {
		const { amount, kind, to, tries } = payment;
		const selection =
			this.options.named && this.draws.chance(0.5)
				? await this.inputsOf(payment)
				: undefined;
		const assetId = Buffer.from(this.kinds[kind].assetId, 'hex');
		const what = `${to ? 'pay' : 'burn'} ${amount} of ${'XY'[kind]} at ${feeRate}${selection ? ` from ${selection.inputs!.length} named` : ''}`;
		const { freighter } = this;
		if (how === 'sent')
			return this.leaving(
				() =>
					this.act<unknown>(what, () =>
						to
							? freighter.send({ addresses: [to], feeRate, selection })
							: freighter.burn({ assetId, amount, feeRate, selection })
					),
				tries
			);
		const stages = [SendState.AnchorSign, SendState.StorePreBroadcast];
		const target =
			how === 'waiting'
				? SendState.StartHandleAddrParcel
				: this.draws.pick(
						how === 'shown' ? stages : [...stages, SendState.WaitTxConf]
					);
		const run = async (): Promise<void> => {
			const { id } = to
				? await freighter.queueSend({ addresses: [to], feeRate, selection })
				: await freighter.queueBurn({ assetId, amount, feeRate, selection });
			if (how === 'shown') this.shown.add(id);
			try {
				await freighter.advance(id, target);
			} catch (error) {
				if (
					this.options.cancels &&
					this.app.isRunning &&
					(error as TapError).details?.by
				)
					await freighter.cancel(id);
				throw error;
			}
		};
		await this.leaving(
			() => this.act(`${how}: ${what}, up to ${nameOf(target)}`, run),
			tries
		);
	}
	/** The tries of a payment that are not cancelled. */
	private async standing({ tries }: Payment): Promise<SendParcel[]> {
		return (await this.parcels()).filter(
			({ id, state }) => tries.includes(id) && state !== SendState.Cancelled
		);
	}
	/** Those of which each try that stands is one that `may` be let go of. */
	private async open(may: (p: SendParcel) => boolean): Promise<Payment[]> {
		const found: Payment[] = [];
		for (const payment of this.payments)
			if (payment.tries.length < 6 && (await this.standing(payment)).every(may))
				found.push(payment);
		return found;
	}
	private rate(): number {
		return this.draws.pick([1, 2, 4, 8]);
	}
	private letsGoOf(id: string): Promise<unknown> {
		return this.act(`the app lets go of ${this.short(id)}`, () =>
			this.freighter.cancel(id)
		);
	}
	/** What a second try would cost, while the first is refused or only shown. */
	private async show(): Promise<void> {
		const open = await this.open(
			({ id, refusedWith }) => this.shown.has(id) || !!refusedWith
		);
		if (!open.length) return;
		await this.pay(this.draws.pick(open), this.rate(), 'shown');
		if (this.app.isRunning && this.draws.chance(0.5)) await this.confirm();
	}
	/** The person confirms one that is shown. The app lets go of the others first. */
	private async confirm(): Promise<void> {
		const live = (await this.parcels()).filter(
			({ id, state }) => this.shown.has(id) && state < SendState.Broadcast
		);
		if (!live.length) return;
		const { id } = this.draws.pick(live);
		const payment = this.payments.find(({ tries }) => tries.includes(id))!;
		for (const p of await this.standing(payment))
			if (p.id !== id) await this.letsGoOf(p.id);
		if (!this.app.isRunning) return;
		if ((await this.standing(payment)).length > 1) {
			await this.letsGoOf(id);
			return;
		}
		this.shown.delete(id);
		if (this.draws.chance(0.3)) await this.pass();
		await this.act(`the person confirms ${this.short(id)}`, () =>
			this.freighter.advance(id, SendState.WaitTxConf)
		);
	}
	/** The app queues a second try, and then lets go of the first. */
	private async queueAnother(): Promise<void> {
		const found: [Payment, string][] = [];
		for (const payment of await this.open(({ refusedWith }) => !!refusedWith)) {
			const [first, ...more] = await this.standing(payment);
			if (first && !more.length) found.push([payment, first.id]);
		}
		if (!found.length) return;
		const [payment, first] = this.draws.pick(found);
		await this.pay(payment, this.rate(), 'waiting');
		if (!this.app.isRunning) return;
		await this.letsGoOf(first);
		const { state } = (await this.stores.parcels.getParcel(first))!;
		if (this.app.isRunning && state !== SendState.Cancelled)
			await this.letsGoOf(payment.tries[payment.tries.length - 1]);
	}

	/** What can happen, and how often in comparison. */
	private events(): [number, () => Promise<void> | void][] {
		const ahead = this.options.ahead ? 5 : 0;
		return [
			[ahead, (): Promise<void> => this.show()],
			[ahead, (): Promise<void> => this.confirm()],
			[ahead, (): Promise<void> => this.queueAnother()],
			[
				5,
				async (): Promise<void> => {
					const old = this.payments.filter(({ tries }) => tries.length);
					let payment =
						old.length && this.draws.chance(0.6)
							? this.draws.pick(old)
							: undefined;
					// It pays again only where it reads each earlier try as cancelled.
					for (const id of payment?.tries ?? [])
						if (
							(await this.stores.parcels.getParcel(id))?.state !==
							SendState.Cancelled
						)
							payment = undefined;
					if (!payment) {
						if (this.payments.length >= (this.options.most ?? 3)) return;
						payment = await this.newPayment(true);
					}
					await this.pay(
						payment,
						this.rate(),
						this.draws.chance(0.4) ? 'queued' : 'sent'
					);
				}
			],
			[
				2,
				(): void => {
					this.net.asks(this.draws.pick([0, 2, 3, 5]));
					this.say(`the server asks for ${this.net.minimum}`);
				}
			],
			[
				3,
				async (): Promise<void> => {
					const { net } = this;
					const held = net.refused.filter(
						(tx) =>
							net.heightOf(idOf(tx)) === undefined && !net.mempool.includes(tx)
					);
					if (!held.length) return;
					const tx = this.draws.pick(held);
					const [p] = (await this.parcels()).filter(
						({ signedTx }) => signedTx === encodeTx(tx).toString('hex')
					);
					const name = p ? this.short(p.id) : 'one';
					if (this.draws.chance(0.5))
						this.say(`the server hands ${name} on: ${net.take(tx, true)}`);
					else if (
						net.hasParents(tx) &&
						!net.rivals(net.confirmed(), tx).length
					) {
						net.mine([tx]);
						this.say(`a miner has ${name} in a block`);
					}
				}
			],
			[
				4,
				async (): Promise<void> => {
					const { net } = this;
					const left = net.mempool.filter(() => !this.draws.chance(0.9));
					const parents = new Set(left.map(idOf));
					net.mine(
						net.mempool.filter(
							(tx) =>
								!left.includes(tx) &&
								!tx.txIn.some(({ prevOut }) =>
									parents.has(prevOut.hash.toString('hex'))
								)
						)
					);
					this.say(`a block with ${net.blocks[net.tip].txs.length - 1}`);
					if (this.draws.chance(0.7)) await this.pass();
				}
			],
			[3, (): Promise<void> => this.pass()],
			[1, (): Promise<void> => this.repair()],
			[
				this.options.kills ? 2 : 0,
				(): void => {
					this.app.stopsAfter(this.draws.below(12));
				}
			],
			[1, (): void => this.start()],
			[
				1,
				async (): Promise<void> => {
					const kind = this.kind();
					await this.leaving(() =>
						this.act(`consolidate ${'XY'[kind]}`, () =>
							this.freighter.consolidate({
								assetId: Buffer.from(this.kinds[kind].assetId, 'hex'),
								feeRate: this.rate()
							})
						)
					);
				}
			],
			[
				1,
				(): void => {
					const coins = this.purse.free();
					if (!coins.length) return;
					const tx = this.purse.spend(coins);
					this.ordinary.push(tx);
					this.say(
						`an ordinary send of ${coins.length} coins: ${this.net.take(tx)}`
					);
				}
			],
			[
				2,
				async (): Promise<void> => {
					const live = (await this.parcels()).filter(
						({ id, state }) =>
							state < SendState.Broadcast && !this.shown.has(id)
					);
					if (!live.length) return;
					const isOver = this.draws.chance(0.6);
					const { id } = this.draws.pick(live);
					await (isOver
						? this.act(`the person lets go of ${this.short(id)}`, () =>
								this.freighter.cancel(id)
							)
						: this.act(`the person confirms ${this.short(id)}`, () =>
								this.freighter.advance(id, SendState.WaitTxConf)
							));
				}
			],
			[
				this.options.reorgs ? 2 : 0,
				async (): Promise<void> => {
					const { net } = this;
					const n = 1 + this.draws.below(this.options.reorgs!);
					const back = net.drop(n);
					const next: MsgTx[] = [];
					for (const tx of this.draws.chance(0.5)
						? [...net.refused, ...back]
						: back)
						if (
							net.hasParents(tx) &&
							!net.rivals([...net.confirmed(), ...next], tx).length &&
							this.draws.chance(0.8) &&
							!next.some((x) => idOf(x) === idOf(tx))
						)
							next.push(tx);
					for (const tx of back) if (!next.includes(tx)) net.take(tx, true);
					net.mine(next.filter((tx) => net.hasParents(tx)));
					for (let i = 0; i < n; i++) net.mine([]);
					this.say(
						`a reorganisation of ${n}: ${back.length} back, ${next.length} in the new blocks`
					);
					if (this.draws.chance(0.7)) await this.pass();
				}
			]
		];
	}
	private kind(): number {
		return this.kinds.length > 1 && this.draws.chance(0.5) ? 1 : 0;
	}
	private async newPayment(isAlsoBurn: boolean): Promise<Payment> {
		const paid = this.payments.filter(({ to }) => to);
		if (this.options.again && paid.length && this.draws.chance(0.4)) {
			const { amount, kind, to } = this.draws.pick(paid);
			this.payments.push({ amount, kind, to, tries: [] });
			return this.payments[this.payments.length - 1];
		}
		const amount = BigInt(this.draws.pick([30, 120, 260, 400]));
		const kind = this.kind();
		const payment: Payment = { amount, kind, tries: [] };
		if (!isAlsoBurn || !this.draws.chance(0.2))
			payment.to = await this.address(amount, kind);
		this.payments.push(payment);
		return payment;
	}
	private async repair(): Promise<void> {
		await this.act('repairProofs', () => this.freighter.repairProofs());
	}

	/** Runs the order to its end, and says what is wrong there. */
	async run(): Promise<string[]> {
		await this.prepare();
		// The first one is refused.
		this.net.minimum = 5;
		const isShown = this.options.ahead && this.draws.chance(0.7);
		await this.pay(
			await this.newPayment(false),
			this.draws.pick([1, 2, 4]),
			isShown ? 'shown' : this.draws.chance(0.3) ? 'queued' : 'sent'
		);
		if (!this.app.isRunning) this.start();
		const events = this.events();
		const total = events.reduce((sum, [weight]) => sum + weight, 0);
		for (let i = 0; i < 20; i++) {
			let at = this.draws.next() * total;
			await events.find(([weight]) => (at -= weight) < 0)![1]();
			if (!this.app.isRunning) this.start();
		}
		await this.settle();
		return this.faults();
	}
	/** The server takes everything, blocks come, and the host does its passes. */
	private async settle(): Promise<void> {
		this.start();
		this.net.minimum = 0;
		const letGo = async (below: SendState): Promise<void> => {
			for (const { id, state } of await this.parcels())
				if (state < below)
					await this.act(`the person lets go of ${this.short(id)}`, () =>
						this.freighter.cancel(id)
					);
		};
		await letGo(SendState.Broadcast);
		for (let i = 0; i < 9 + this.depth; i++) {
			// The wallet does not send one again that it has finished.
			for (const tx of this.net.replaced) this.net.take(tx, true);
			for (const tx of this.ordinary) this.net.take(tx);
			await this.pass();
			await this.repair();
			this.net.mine(this.net.mempool);
		}
		await this.pass();
		await letGo(SendState.Complete);
		for (let i = 0; i < 8; i++) {
			this.net.mine(this.net.mempool);
			await this.pass();
		}
	}
	private async faults(): Promise<string[]> {
		const found: string[] = [];
		const parcels = await this.parcels();
		const mined = new Set(this.net.confirmed().map(idOf));
		const isPaid = (id: string): boolean => {
			const tx = signed(parcels.find((p) => p.id === id)!);
			return !!tx && mined.has(idOf(tx));
		};
		for (const { id, state } of parcels)
			if (state < SendState.Complete)
				found.push(`${this.short(id)} is stuck at ${nameOf(state)}`);
		for (const {
			amount,
			spent,
			reservedBy
		} of await this.freighter.listAssets())
			if (!spent && reservedBy)
				found.push(`${this.short(reservedBy)} holds ${amount} units`);
		for (const id of this.purse.frozen.values())
			found.push(`a coin is frozen for ${this.short(id.replace('send:', ''))}`);
		const balances = await this.freighter.listBalances();
		for (const [kind, { assetId, issued }] of this.kinds.entries()) {
			const balance = balances
				.filter((b) => b.assetId === assetId)
				.reduce((sum, b) => sum + b.balance, 0n);
			const paid = this.payments
				.filter((payment) => payment.kind === kind)
				.reduce(
					(sum, { amount, tries }) =>
						sum + amount * BigInt(tries.filter(isPaid).length),
					0n
				);
			if (balance !== issued - paid)
				found.push(`the balance is ${balance} and not ${issued - paid}`);
		}
		for (const { amount, to, tries } of this.payments) {
			const paid = tries.filter(isPaid);
			if (paid.length > 1)
				found.push(
					`${amount} are paid ${paid.length} times: ${paid.map((id) => this.short(id)).join()}`
				);
			if (to && paid.length)
				await this.receiver
					.receive(to)
					.catch((error: Error) =>
						found.push(`no proof of ${amount}: ${error.message}`)
					);
		}
		return found;
	}
}

describe('A refused transfer in random orders of events', function () {
	this.timeout(30_000);
	const host = { cancels: true };
	const ahead = { ahead: true };
	const orders: [string, Options, number[]][] = [
		['a second payment that waits in the queue', {}, [25, 62, 91, 143, 173]],
		['the same over a stop of the app', { ...host, kills: true }, [2026]],
		['and with named inputs', { ...host, kills: true, named: true }, [3111]],
		['and with reorganisations', { ...host, depth: 3, reorgs: 2 }, [5018]],
		['a fee coin that is gone', host, [1245]],
		['the same over a stop of the app', { ...host, kills: true }, [2184]],
		['and with reorganisations', { ...host, depth: 3, reorgs: 2 }, [5014]],
		['a stop inside a cancel', { ...host, kills: true }, [2003, 2025]],
		['a second try before the first is let go of', ahead, [1023, 1036]],
		['and with reorganisations', { ...ahead, depth: 3, reorgs: 2 }, [3073]],
		[
			'units of one that has lost its place',
			{ again: true, single: true, most: 5, reorgs: 2 },
			[2124]
		]
	];
	for (const [what, options, seeds] of orders)
		for (const seed of seeds)
			it(`end well: ${what} (${seed})`, async () => {
				const order = new Order(seed, options);
				expect(await order.run(), order.log.join('\n')).deep.equal([]);
			});
});
