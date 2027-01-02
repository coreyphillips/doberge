import { createHash } from 'crypto';
import {
	createMemoryStorage,
	EAddressType,
	err,
	ok,
	type IWalletStorage,
	type Wallet
} from 'beignet';
import { address, networks, Transaction } from 'bitcoinjs-lib';
import { unwrap } from '../src';
import type { AssetExtensionPrimary } from '../src/extension';
import { Pass } from '../src/extension-pass';
import {
	allRows,
	newSqliteRows,
	until,
	type FakeChain,
	type Rows
} from './extension-harness';
import {
	offerOf,
	primaryUp,
	put,
	type Coin,
	type Listed,
	type Primary
} from './extension-primary-fixture';
import { lifeOf, type Life } from './extension-switch-fixture';

export type Keep = NonNullable<AssetExtensionPrimary['coins']['keep']>;
export interface Wish {
	channels: number;
	sats: number;
}

const scriptHashOf = (script: Buffer): string =>
	createHash('sha256').update(script).digest().reverse().toString('hex');
const pointOf = ({ hash, index }: { hash: Buffer; index: number }): string =>
	`${Buffer.from(hash).reverse().toString('hex')}:${index}`;

/** A chain server that has what a test gives it and what it was sent, all of it real transactions. */
export class FakeServer {
	private readonly has = new Map<string, { tx: Transaction; height: number }>();
	/** Everything it ever had. */
	private readonly all = new Map<string, Transaction>();
	/** Each transaction it was sent, by its bytes, every time. */
	readonly sent: string[] = [];
	/** The scripts and transactions that it was asked for. */
	readonly asked = new Set<string>();
	/** What it does with a transaction: it may refuse it, or take it and say that it failed. */
	answers: 'well' | 'refuses' | 'loses' = 'well';
	/** Its blocks have no room for what waits. */
	full = false;
	/** It answers for no script in time, for which the engine has an empty list. */
	slow = false;
	private made = 0;

	constructor(readonly chain: FakeChain) {}

	add(tx: Transaction, height = 0): string {
		this.has.set(tx.getId(), { tx, height });
		this.all.set(tx.getId(), tx);
		return tx.getId();
	}
	/** The sats of an output, also of one that is no more. */
	satsOf(point: string): number {
		const [txid, index] = point.split(':');
		return this.all.get(txid)!.outs[Number(index)].value;
	}
	/** How many blocks a transaction has. Undefined for one that it does not have. */
	blocksOf(txid: string): number | undefined {
		const height = this.has.get(txid)?.height;
		return height && this.chain.height - height + 1;
	}
	/** As if nobody had ever heard of it. */
	forget(txid: string): void {
		this.has.delete(txid);
	}
	/** It is behind, and has none of these. Answers what brings them back. */
	lacks(...txids: string[]): () => void {
		const kept = [...this.has].filter(([txid]) => txids.includes(txid));
		for (const [txid] of kept) this.has.delete(txid);
		return (): void => {
			for (const [txid, each] of kept) this.has.set(txid, each);
		};
	}
	/** Somebody pays these scripts, each from a coin of its own. Answers its ID. */
	pay(outs: { script: Buffer; sats: number }[], height = 0): string {
		const tx = new Transaction();
		tx.version = 2;
		tx.addInput(createHash('sha256').update(`paid ${++this.made}`).digest(), 0);
		for (const { script, sats } of outs) tx.addOutput(script, sats);
		return this.add(tx, height);
	}
	/** Somebody else with the same words spends a coin. Whatever spent it before is forgotten. */
	spend(point: string, height = 0): string {
		for (const [txid, { tx }] of this.has)
			if (tx.ins.some((input) => pointOf(input) === point))
				this.has.delete(txid);
		const [txid, index] = point.split(':');
		const tx = new Transaction();
		tx.addInput(Buffer.from(txid, 'hex').reverse(), Number(index));
		tx.addOutput(Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, 9)]), 1_000);
		return this.add(tx, height);
	}
	mine(): void {
		const height = ++this.chain.height;
		if (this.full) return;
		for (const each of this.has.values()) each.height ||= height;
	}
	/** Its newest blocks are replaced by none: what was in them waits again. */
	unmine(blocks: number): void {
		this.chain.height -= blocks;
		for (const each of this.has.values())
			if (each.height > this.chain.height) each.height = 0;
	}

	private spent(point: string): boolean {
		return [...this.has.values()].some(({ tx }) =>
			tx.ins.some((input) => pointOf(input) === point)
		);
	}
	private outputOf(
		point: string
	): { script: Buffer; value: number } | undefined {
		const [txid, index] = point.split(':');
		return this.has.get(txid)?.tx.outs[Number(index)];
	}
	unspent(
		scriptHash: string
	): { tx_hash: string; tx_pos: number; value: number; height: number }[] {
		return [...this.has].flatMap(([tx_hash, { tx, height }]) =>
			tx.outs.flatMap(({ script, value }, tx_pos) =>
				scriptHashOf(script) === scriptHash &&
				!this.spent(`${tx_hash}:${tx_pos}`)
					? [{ tx_hash, tx_pos, value, height }]
					: []
			)
		);
	}
	private history(scriptHash: string): { tx_hash: string; height: number }[] {
		const isIts = (script?: Buffer): boolean =>
			script !== undefined && scriptHashOf(script) === scriptHash;
		return [...this.has]
			.filter(
				([, { tx }]) =>
					tx.outs.some(({ script }) => isIts(script)) ||
					tx.ins.some((input) => isIts(this.outputOf(pointOf(input))?.script))
			)
			.map(([tx_hash, { height }]) => ({ tx_hash, height }));
	}
	private take(rawTx: string): unknown {
		const tx = Transaction.fromHex(rawTx);
		this.sent.push(rawTx);
		if (this.answers === 'refuses') return err('min relay fee not met');
		if (this.has.has(tx.getId())) return err('txn-already-known');
		const inputs = tx.ins.map(pointOf);
		if (inputs.some((point) => !this.outputOf(point) || this.spent(point)))
			return err('bad-txns-inputs-missingorspent');
		this.add(tx);
		return this.answers === 'loses' ? err('Timed Out.') : ok(tx.getId());
	}

	/** Has a wallet ask this server, for as long as its daemon runs. */
	serve(wallet: Wallet, life: Life, acted: () => void): void {
		const answers =
			<A>(answer: (asked: A) => unknown) =>
			async (asked: A): Promise<unknown> =>
				life.over || this.chain.down
					? err('the chain server does not answer')
					: answer(asked);
		const about = (scriptHash: string): string => {
			this.asked.add(scriptHash);
			return scriptHash;
		};
		Object.assign(wallet.electrum, {
			// The last header that the wallet knows, whether the server answers or not.
			subscribeToHeader: async (): Promise<unknown> =>
				life.over
					? err('the daemon has ended')
					: ok({ height: this.chain.height, hash: '', hex: '' }),
			// Only `answered` says whether the server did.
			getAddressHistory: async ({
				scriptHashes: [{ scriptHash }],
				answered
			}: {
				scriptHashes: { scriptHash: string }[];
				answered?: Map<string, unknown>;
			}): Promise<unknown> => {
				if (life.over) return err('the daemon has ended');
				if (this.chain.down || this.slow) return ok([]);
				const history = this.history(about(scriptHash));
				answered?.set(scriptHash, history);
				return ok(history);
			},
			listUnspentAddressScriptHashes: answers<{ addresses: object }>(
				({ addresses }) =>
					ok({
						utxos: Object.keys(addresses).flatMap((each) =>
							this.unspent(about(each))
						)
					})
			),
			broadcastTransaction: answers<{ rawTx: string }>(({ rawTx }) => {
				const answer = this.take(rawTx);
				acted();
				return answer;
			})
		});
		Object.assign(wallet, {
			fetchTransactionDetails: answers<string>((txid) => {
				this.asked.add(txid);
				const tx = this.has.get(txid)?.tx;
				return tx
					? ok({ hex: tx.toHex(), txid })
					: err('No such mempool or blockchain transaction');
			})
		});
	}
}

let running = 0;
/** Follows the passes of every module, so that a test can wait for their end. Answers what ends that. */
export const watchPasses = (): (() => void) => {
	const pass = Pass.prototype as unknown as { passes(): Promise<void> };
	const { passes } = pass;
	pass.passes = async function (): Promise<void> {
		running++;
		try {
			await passes.call(this);
		} finally {
			running--;
		}
	};
	return (): void => void (pass.passes = passes);
};
const idle = (): Promise<void> => until(() => !running, 'the end of the pass');

/** What the wallet keeps of its own beside the module's rows, and who may still write to it. */
const storageOf = (
	values: Map<string, string>,
	life: Life,
	acted: () => void
): IWalletStorage => {
	const { getData, setData, setTransactionChanges } =
		createMemoryStorage(values);
	const lives =
		<A extends unknown[], R>(write: (...args: A) => Promise<R>) =>
		async (...args: A): Promise<R> => {
			if (life.over) return err('the daemon has ended') as R;
			const answer = await write(...args);
			acted();
			return answer;
		};
	return {
		getData,
		setData: lives(setData) as typeof setData,
		setTransactionChanges: lives(setTransactionChanges)
	} as IWalletStorage;
};

/** The address that the operator pays to, one of taproot, and the one that the split pays to. */
export interface Addresses {
	home: Buffer;
	taproot: Buffer;
	change: Buffer;
}
const scriptOf = (text: string): Buffer =>
	address.toOutputScript(text, networks.regtest);

/** One split, as it was sent. */
export interface Sent {
	txid: string;
	/** The one coin it spends. */
	coin: string;
	sats: number[];
	fee: number;
	/** In virtual bytes. */
	size: number;
}

/** The tag of the coins that the engine keeps for the claims of payments. */
export const PLEDGE = 'funding-pledge';

export interface CoinsPrimary extends Primary {
	server: FakeServer;
	life: Life;
	/** What the engine says of the claims of payments, which counts the ready coins where not told. Undefined: nothing. */
	claims?: { rate: number; needed: number; ready?: number };
	scripts: Addresses;
	keep(wish: Wish | null): Promise<AssetExtensionPrimary>;
	/** The `coins.keep` of `GET /primary`, which is asked for. */
	kept(): Promise<Keep>;
	/** The module looks, as it does at each block, and has done all that follows. */
	pass(): Promise<void>;
	/** So many blocks, with a look at each. */
	mine(blocks?: number): Promise<void>;
	/** The wallet looks at the chain. */
	refresh(): Promise<void>;
	/** What it lists beside the coins that its addresses were paid. */
	also: Partial<Listed>[];
	/** Puts units on a coin of the wallet's, which is on the chain. */
	holds(coin: Coin): Promise<void>;
	/** The wallet is paid a coin, in its newest block where it is not said otherwise. Answers its outpoint. */
	receives(
		sats: number,
		given?: { height?: number; to?: Buffer }
	): Promise<string>;
	/** The transactions that were sent, each once, and each held to what every split has to be. */
	splits(): Sent[];
	/** The module's rows about coins, by the end of their keys. */
	coinRows(): Record<string, string>;
	/** How many times the app was told of the primary. */
	told(): number;
}

/** What outlives a daemon. */
type Left = Pick<
	CoinsPrimary,
	'clock' | 'prices' | 'channels' | 'node' | 'server' | 'claims'
> & { data: Map<string, string>; inner: Rows };
const left = new WeakMap<object, Left>();

/**
 * A primary over a chain server of its own and a wallet that is paid there.
 * `after`: the daemon that ran before over the same data and node.
 */
export const coinsUp = async (
	given: {
		after?: CoinsPrimary;
		/** The rows of one that runs too, each with a wallet of its own. */
		beside?: CoinsPrimary;
		claims?: CoinsPrimary['claims'];
		units?: Coin[];
		/** The daemon ends after so many writes and sends. */
		endsAfter?: number;
	} = {}
): Promise<CoinsPrimary> => {
	const before = given.after ?? given.beside;
	const old = before && left.get(before);
	const chain = old?.server.chain ?? { height: 120, down: false };
	const server = old?.server ?? new FakeServer(chain);
	const inner = old?.inner ?? newSqliteRows();
	const data = given.after ? old!.data : new Map<string, string>();
	const life = lifeOf(inner);
	life.endsAfter = given.endsAfter;
	const acted = (): void => {
		if (++life.commits === life.endsAfter) life.over = true;
	};
	const p = (await primaryUp({
		...(old && {
			clock: old.clock,
			prices: old.prices,
			channels: old.channels,
			...(given.after && { node: old.node })
		}),
		chain,
		rows: life.rows,
		closed: () => life.over,
		walletStorage: storageOf(data, life, acted),
		wallet: (wallet) => server.serve(wallet, life, acted)
	})) as CoinsPrimary;
	const { wallet, node } = p;
	const made = async (
		addressType: EAddressType
	): Promise<Record<'addresses' | 'changeAddresses', object>> =>
		unwrap(
			await wallet.generateAddresses({
				addressAmount: 1,
				changeAddressAmount: 1,
				addressType
			})
		);
	const segwit = await made(EAddressType.p2wpkh);
	const taproot = await made(EAddressType.p2tr);
	type Own = { address: string; scriptHash: string };
	const [home, change, tr] = [
		segwit.addresses,
		segwit.changeAddresses,
		taproot.addresses
	].map((all) => Object.values(all)[0] as Own);
	const own = [home, change, tr];

	const refresh = async (): Promise<void> => {
		const utxos = [
			...own.flatMap((each) =>
				server.unspent(each.scriptHash).map((coin) => ({ ...each, ...coin }))
			),
			...p.also.map((coin) => ({ ...tr, ...coin }))
		];
		const balance = utxos.reduce((sum, { value }) => sum + value!, 0);
		const listed = await wallet.updateData({ utxos: utxos as never, balance });
		if (!life.over) unwrap(listed);
	};
	const holds = async (coin: Coin): Promise<void> => {
		await put(p, coin);
		server.add(Transaction.fromHex(coin.transaction), 1);
	};
	const pass = async (): Promise<void> => {
		node.emit('block:processed', chain.height);
		await idle();
	};
	Object.assign(p, {
		server,
		life,
		claims: given.claims ?? old?.claims ?? { rate: 10, needed: 0 },
		scripts: {
			home: scriptOf(home.address),
			change: scriptOf(change.address),
			taproot: scriptOf(tr.address)
		},
		keep: async (keep): Promise<AssetExtensionPrimary> => {
			const answer = await p.post<AssetExtensionPrimary>('/primary/coins', {
				keep
			});
			await idle();
			return answer;
		},
		kept: async (): Promise<Keep> => (await p.view()).coins.keep!,
		pass,
		mine: async (blocks = 1): Promise<void> => {
			for (let i = 0; i < blocks; i++) {
				server.mine();
				await refresh();
				await pass();
			}
		},
		refresh,
		also: [],
		holds,
		receives: async (
			sats,
			{ height = chain.height, to } = {}
		): Promise<string> => {
			const script = to ?? scriptOf(home.address);
			const txid = server.pay([{ script, sats }], height);
			await refresh();
			return `${txid}:0`;
		},
		splits: (): Sent[] =>
			[...new Set(server.sent)].map((raw): Sent => {
				const tx = Transaction.fromHex(raw);
				if (tx.ins.length !== 1) throw new Error('a split joins coins');
				const [coin] = tx.ins.map(pointOf);
				for (const { script } of tx.outs)
					if (!script.equals(scriptOf(change.address)))
						throw new Error('a split pays somebody else');
				const sats = tx.outs.map((out) => out.value);
				return {
					txid: tx.getId(),
					coin,
					sats,
					fee: server.satsOf(coin) - sats.reduce((sum, each) => sum + each, 0),
					size: tx.virtualSize()
				};
			}),
		coinRows: (): Record<string, string> =>
			Object.fromEntries(
				Object.entries(allRows(inner))
					.filter(([key]) => key.startsWith('app/1/coins/'))
					.map(([key, value]) => [key.slice('app/1/coins/'.length), value])
			),
		told: (): number =>
			p.events.filter(({ name }) => name === 'assets:primary').length
	} satisfies Partial<CoinsPrimary>);
	left.set(p, {
		clock: p.clock,
		prices: p.prices,
		channels: p.channels,
		node: p.node,
		server,
		get claims() {
			return p.claims;
		},
		data,
		inner
	});
	// The engine counts the confirmed coins that are large enough, those too that it keeps for claims itself.
	Object.assign(node, {
		getFinalSponsorStatus: () => {
			if (!p.claims) return undefined;
			const { rate, needed } = p.claims;
			const coin = 370 * rate + 330;
			const frozen = wallet.listFrozenUtxos();
			const counted = wallet.listUtxos().filter((each) => {
				const claims = frozen.filter(
					({ tx_hash, tx_pos }) =>
						tx_hash === each.tx_hash && tx_pos === each.tx_pos
				);
				return (
					each.height > 0 &&
					each.value >= coin &&
					scriptOf(each.address).length === 22 &&
					claims.every(({ freezeTag }) => freezeTag === PLEDGE)
				);
			}).length;
			const { ready = counted } = p.claims;
			return {
				needed,
				ready,
				shortfall: Math.max(0, needed - ready),
				coinSatoshis: BigInt(coin),
				ratePerVbyte: rate
			};
		}
	});
	for (const coin of given.units ?? []) await holds(coin);
	if (given.units) await p.offer(offerOf());
	await refresh();
	await pass();
	return p;
};
