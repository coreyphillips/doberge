import { err, type Wallet } from 'beignet';
import { expect } from 'chai';
import {
	address,
	asset,
	courier,
	proof,
	store,
	tapfreighter,
	type tapgarden
} from 'doberge';
import { createBeignetAdapter, type BeignetAdapterOptions } from '../src';
import type {
	AssetExtensionChainSend,
	AssetExtensionChainSendProof,
	AssetExtensionChainSendQuote,
	AssetExtensionHistory,
	AssetExtensionOptions,
	AssetExtensionPrimary,
	AssetExtensionRole
} from '../src/extension';
import { Pass } from '../src/extension-pass';
import { assetBackend } from '../src/extension-rows';
import { display, TestNode } from './chain-server';
import {
	allRows,
	boot,
	newRows,
	viewOf,
	type Booted,
	type Refused,
	type Rows
} from './extension-harness';
import { World } from './units-world';
import { single } from './extension-single';

/** The proof server as the addresses of these tests name it, and where the app finds it. */
export const SERVER = 'universerpc://localhost:10029';
export const ENDPOINT = 'https://proofs.test:8089';
export const { SendState } = tapfreighter;
const PROOFS = '/v1/taproot-assets/universe/proofs/';

/** One request to a proof server. */
export interface Asked {
	method: string;
	url: string;
	redirect?: string;
	/** Of a proof that is handed to it, in hex. */
	proof?: string;
}
type Answer = Awaited<ReturnType<courier.CourierFetch>>;
export const answers = (status: number, body: object): Answer => ({
	ok: status < 300,
	status,
	json: async (): Promise<object> => body
});

/** An answer that came from another address than the one that was asked. */
export const redirected = (body: object): Answer =>
	Object.assign(answers(200, body), { redirected: true });

/** A proof server behind the REST that the courier speaks. It keeps what it is given by the path that names it. */
export class ProofServer {
	constructor(private readonly endpoint = ENDPOINT) {}
	readonly leaves = new Map<string, string>();
	readonly asked: Asked[] = [];
	/** Nobody answers. */
	away = false;
	/** Runs before a request is answered, and can answer in the server's place. */
	before?: (asked: Asked) => Promise<Answer | void> | Answer | void;
	readonly fetch: courier.CourierFetch = async (url, init) => {
		const { redirect } = init as { redirect?: string };
		const given =
			init.body === undefined
				? undefined
				: (JSON.parse(init.body) as { asset_leaf: { proof: string } });
		const asked: Asked = {
			method: init.method,
			url,
			redirect,
			proof: given?.asset_leaf.proof
		};
		this.asked.push(asked);
		if (this.away) throw new Error('connect ECONNREFUSED proofs.test:8089');
		const other = await this.before?.(asked);
		if (other) return other;
		const path = url.slice(this.endpoint.length);
		if (!url.startsWith(`${this.endpoint}/`))
			throw new Error(`nobody is at ${url}`);
		if (path.endsWith('/universe/info'))
			return answers(200, { runtime_id: '7' });
		if (!path.startsWith(PROOFS)) return answers(404, { code: 5 });
		if (asked.proof !== undefined) this.leaves.set(path, asked.proof);
		const leaf = this.leaves.get(path);
		return leaf === undefined
			? answers(404, { code: 5, message: 'no universe proof found' })
			: answers(200, { asset_leaf: { proof: leaf } });
	};
	/** The proofs that it was handed, in order. */
	get handed(): string[] {
		return this.asked.flatMap(({ proof: one }) =>
			one === undefined ? [] : [one]
		);
	}
}

/** The one that was asked for a pass last, whoever it belongs to. */
let last: { running?: Promise<void> } | undefined;
const { ask } = Pass.prototype;
Pass.prototype.ask = function (this: Pass): void {
	last = this as unknown as typeof last;
	ask.call(this);
};
/** Waits until no pass runs. */
export const quiet = async (): Promise<void> => {
	while (last?.running) await last.running;
};

/** Where the units are, as an app adds them up by one answer, and what it is told of those on chain. */
export interface Held {
	sending: number;
	onChain: number;
	/** The sats and the confirmations of its row. */
	sats?: number | null;
	confirmations?: number | null;
	sendable?: number;
}

const keptIn = (
	rows: Rows
): Required<Pick<BeignetAdapterOptions, 'stores' | 'keyIndexes'>> =>
	store.keyValueStores(assetBackend(viewOf(rows)));

/** The module as an app loads it, over a wallet that holds units on a small chain, and a receiver beside it. */
export class Sender extends World {
	readonly proofs = new ProofServer();
	app!: Booted;
	/** How far the app's clock is ahead of this machine's, in milliseconds. */
	ahead = 0;
	role: AssetExtensionRole = 'wallet';
	/** The daemon is gone: no row is read or written any more, and nothing reaches the chain server. */
	gone = false;
	/** Ends the daemon once it is true. */
	endsWhen?: () => boolean;
	/** Runs once the chain server has taken a transaction. */
	taken?: (tx: proof.MsgTx) => void;
	/** How often a transaction was handed to it. */
	handed = 0;
	/** How many that it takes next it does not answer for. */
	silent = 0;
	/** Transactions that it does not know, as one that has not read all its blocks. */
	readonly unread = new Set<string>();

	constructor(
		/** By mainnet's rules: six confirmations, and blocks that a node proves. */
		readonly byRules = true,
		readonly rows: Rows = newRows()
	) {
		super(
			byRules
				? {
						activationHeight: 1,
						splitTreeActivationHeight: 1,
						minConfirmations: 6
					}
				: { activationHeight: 1 },
			keptIn(rows)
		);
	}
	protected override courierAt(uri: string): tapfreighter.FlowCourier {
		return new courier.UniverseRpcCourier(uri, {
			fetch: this.proofs.fetch,
			resolveEndpoint: () => ENDPOINT,
			retry: { attempts: 1 }
		});
	}
	override connect(wallet: Wallet): void {
		super.connect(wallet);
		const fetch = wallet.fetchTransactionDetails;
		wallet.fetchTransactionDetails = async (txid): ReturnType<typeof fetch> =>
			this.unread.has(txid) ? err('no such transaction') : fetch(txid);
	}
	protected override async take(hex: string): ReturnType<World['take']> {
		if (this.isGone()) return super.take('00');
		this.handed++;
		const before = this.server.mempool.length;
		const answer = await super.take(hex);
		const { mempool } = this.server;
		if (mempool.length === before) return answer;
		this.taken?.(mempool[mempool.length - 1]);
		if (!this.silent) return answer;
		this.silent--;
		return err('the chain server does not answer');
	}
	/** A daemon ends between two writes: what belongs to one is there as a whole, or not at all. */
	private isGone(): boolean {
		if (!this.gone && !this.rows.inTransaction?.() && this.endsWhen?.())
			this.gone = true;
		return this.gone;
	}

	/** A wallet with units of one asset on one output that holds `sats`, and with these coins. */
	static async with(
		given: {
			units?: bigint;
			/** The units are of a group. */
			grouped?: boolean;
			sats?: bigint;
			coins?: number[];
			byRules?: boolean;
			rows?: Rows;
			role?: AssetExtensionRole;
			options?: object;
			/** Does something with the library before the module begins. */
			first?: (sender: Sender) => Promise<unknown>;
		} = {}
	): Promise<Sender> {
		const sender = new Sender(given.byRules ?? true, given.rows);
		if (given.role) sender.role = given.role;
		await sender.start();
		await sender.mint(given.units ?? 100n, given.sats ?? 5_550n, given.grouped);
		for (const value of given.coins ?? []) await sender.coin(value);
		await given.first?.(sender);
		await sender.up(given.options);
		return sender;
	}
	/** The daemon starts, or starts again, over what was kept. */
	async up(options: object = {}): Promise<void> {
		await this.down_();
		await this.wallet?.stop();
		this.gone = false;
		const given = {
			role: this.role,
			now: () => Date.now() + this.ahead,
			courier: { address: SERVER, endpoint: ENDPOINT },
			fetch: this.proofs.fetch,
			...(this.role === 'primary' && { price: () => undefined }),
			...options
		} as AssetExtensionOptions;
		this.app = await boot(given, {
			rows: this.rows,
			walletStorage: this.storage,
			...(this.byRules && { mainnetRules: true }),
			closed: () => this.isGone(),
			chain: {
				height: this.server.tip,
				down: false,
				...(this.byRules && { prover: new TestNode(this.server) })
			},
			wallet: (wallet) => {
				this.wallet = wallet;
				this.connect(wallet);
				this.look();
			}
		});
		await quiet();
	}
	/** A second view of the library over the same rows, to read and to act for an app's own code. */
	private look(): void {
		this.tap = createBeignetAdapter(this.wallet, {
			...this.kept,
			courier: (uri) => this.courierAt(uri),
			timeoutMs: 0,
			pollIntervalMs: 1,
			...this.options
		});
		(this.receiver as unknown as { cfg: { chain: unknown } }).cfg.chain =
			this.tap.chain;
	}
	private async down_(): Promise<void> {
		const { app } = this as { app?: Booted };
		if (!app) return;
		delete (this as { app?: Booted }).app;
		await app.stop();
	}
	override async stop(): Promise<void> {
		this.endsWhen = undefined;
		if ((this as { app?: Booted }).app) await this.down_();
		else await this.wallet.stop();
		this.server.stop();
	}
	/** The daemon is killed once that is so of its rows, and starts again. */
	async killedWhen(
		is: () => boolean,
		work: () => Promise<unknown>,
		options?: object
	): Promise<void> {
		this.endsWhen = is;
		await work().catch(() => undefined);
		await this.app.until(() => this.gone, 'the end of the daemon');
		this.endsWhen = undefined;
		await this.up(options);
	}

	/** The module goes once over what it has under way, as at every block. */
	async goes(): Promise<void> {
		await quiet();
		this.app.node.emit('block:processed', this.server.tip);
		await quiet();
	}
	override async block(...instead: proof.MsgTx[]): Promise<void> {
		await super.block(...instead);
		if ((this as { app?: Booted }).app) await this.goes();
	}
	async blocks(count: number): Promise<void> {
		for (let i = 0; i < count; i++) await this.block();
	}
	/** The blocks go until the receiver can take what was sent, and the server has the proof. */
	async finish(quoteId: string): Promise<AssetExtensionChainSend> {
		await this.bury();
		return this.comes(quoteId, 'done');
	}

	/** The asset of every test that names no other. */
	get assetId(): string {
		return assetIdOf(this.genesis);
	}
	/** An address of the receiver's, as its owner hands it out, or with something else in it. */
	async to(
		units: bigint,
		more: Partial<address.TapAddress> = {}
	): Promise<string> {
		return address.encodeAddress({ ...(await this.address(units)), ...more });
	}
	quote(
		to: string,
		more: object = {}
	): Promise<AssetExtensionChainSendQuote & { now: number }> {
		return this.app.post('/onchain/send/quote', {
			assetId: this.assetId,
			address: to,
			...more
		});
	}
	noQuote(to: unknown, more: object = {}): Promise<Refused> {
		return this.app.refused('/onchain/send/quote', {
			assetId: this.assetId,
			address: to,
			...more
		});
	}
	begin(
		{
			quoteId,
			feeSats
		}: Pick<AssetExtensionChainSendQuote, 'quoteId'> & {
			feeSats: number;
		},
		key?: string
	): Promise<AssetExtensionChainSend> {
		return this.app.post(
			'/onchain/send',
			{ quoteId, maxFeeSats: feeSats },
			key
		);
	}
	/** Asks for a quote, and sends by it. */
	async sends(to: string, more: object = {}): Promise<AssetExtensionChainSend> {
		return this.begin(await this.quote(to, more));
	}
	row(quoteId: string): Promise<AssetExtensionChainSend> {
		return this.app.get(`/onchain/send?quoteId=${quoteId}`);
	}
	proofOf(quoteId: string): Promise<AssetExtensionChainSendProof> {
		return this.app.get(`/onchain/send/proof?quoteId=${quoteId}`);
	}
	/** Waits until the row of a send says so. */
	async comes(
		quoteId: string,
		phase: string,
		reason: string | null = null
	): Promise<AssetExtensionChainSend> {
		let row!: AssetExtensionChainSend;
		await this.app
			.until(async () => {
				row = await this.row(quoteId);
				return row.phase === phase && row.reason === reason;
			})
			.catch(() => {
				expect([row.phase, row.reason]).to.deep.equal([phase, reason]);
			});
		await quiet();
		return row;
	}
	/** The rows of the history that are of this kind, the newest first. */
	async rowsOf(): Promise<AssetExtensionChainSend[]> {
		const { rows } = await this.app.get<AssetExtensionHistory>(
			`/history?unit=${this.assetId}&limit=100`
		);
		return rows.filter(
			({ kind }) => (kind as string) === 'onchain'
		) as unknown as AssetExtensionChainSend[];
	}
	/** The phases that the app was told of, each with the try it was told for. */
	told(): string[] {
		return this.app.events
			.filter(({ name }) => name === 'assets:onchain')
			.map(({ data }) => (data as { phase: string }).phase);
	}
	/** What the chain server has, in blocks and before. */
	all(): proof.MsgTx[] {
		const { server } = this;
		const heights = Array.from({ length: server.tip + 1 }, (_, at) => at);
		return [...heights.flatMap((at) => server.block(at)), ...server.mempool];
	}
	/** Which of it pays an address. */
	paying(to: string): string[] {
		const script = address.addressPkScript(
			address.decodeAddress(to),
			this.genesis
		);
		return this.all()
			.filter(({ txOut }) => txOut.some((o) => o.pkScript.equals(script)))
			.map(idOf);
	}
	/** The library's own record of each send, the oldest first. */
	parcels(): tapfreighter.SendParcel[] {
		return viewOf(this.rows)
			.list('t/parcel/')
			.map(({ value }) => JSON.parse(value) as tapfreighter.SendParcel)
			.sort((a, b) => a.createdAt! - b.createdAt!);
	}
	/** Whether the library has a send that stands there. */
	stands(state: tapfreighter.SendState): () => boolean {
		return () => this.parcels().some((p) => p.state === state);
	}

	/** Where the units are. Fails where the two places hold one of them twice. */
	async held(): Promise<Held> {
		const sum = (rows: { units?: string | null }[]): number =>
			rows.reduce((all, { units }) => all + Number(units), 0);
		if (this.role === 'primary') {
			const { assets } = await this.app.get<AssetExtensionPrimary>('/primary');
			return {
				sending: NaN,
				onChain: assets.reduce(
					(all, { units }) => all + Number(units.onChain),
					0
				)
			};
		}
		const { sending, onChain } = await single(this.app);
		const [row] = onChain!;
		return {
			sending: sum(sending),
			onChain: sum(onChain!),
			...(row && {
				sats: row.sats,
				confirmations: row.confirmations,
				sendable: Number(row.sendableUnits)
			})
		};
	}
	/** The receiver takes what was sent there, and says what it has. */
	async receives(to: string): Promise<bigint> {
		await this.receiver.receive(address.decodeAddress(to));
		const [, received] = await this.units();
		return received;
	}
	/** Everything that the wallet keeps now. */
	copy(): { rows: Record<string, string>; values: Map<string, string> } {
		return { rows: allRows(this.rows), values: new Map(this.values) };
	}
	/** The wallet is put back to a copy, and starts from it. */
	async restore({ rows, values }: ReturnType<Sender['copy']>): Promise<void> {
		await this.down_();
		const view = viewOf(this.rows);
		view.transaction(() => {
			for (const { key } of view.list('')) view.delete(key);
			for (const [key, value] of Object.entries(rows)) view.set(key, value);
		});
		this.values.clear();
		for (const [key, value] of values) this.values.set(key, value);
		await this.up();
		// It finds its coins by its addresses, as a repaired wallet does.
		await this.scan();
		await this.goes();
	}
	/** Another output with that many of the wallet's units. */
	async split(units: bigint): Promise<void> {
		const to = await this.address(units, this.tap.freighter);
		const { id } = await this.tap.freighter.send({
			addresses: [to],
			feeRate: 1
		});
		await this.bury();
		await this.tap.freighter.waitForConfirmation(id);
		await this.tap.freighter.receive(to);
	}
}

/** The outputs that a transaction spends, as they are shown. */
export const spent = (tx: proof.MsgTx): string[] =>
	tx.txIn.map(({ prevOut }) => `${display(prevOut.hash)}:${prevOut.index}`);
export const idOf = (tx: proof.MsgTx): string => display(proof.txid(tx));
export const assetIdOf = (genesis: asset.Genesis): string =>
	asset.genesisId(genesis).toString('hex');
export type OwnedAsset = tapgarden.OwnedAssetRecord;
