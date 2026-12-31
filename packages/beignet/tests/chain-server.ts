import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import net from 'node:net';
import { dirname, join } from 'node:path';
import tls from 'node:tls';
import { Electrum, err, Network, ok, Wallet } from 'beignet';
import { channel } from 'beignet/lightning';
import { encoding, proof } from 'doberge';
import type { BlockAnswer, BlockProver } from '../src/chain';
import { onRegtest } from './lightning-engine-internals';

/*
 * A small chain behind the read functions of the engine's own wallet: only the
 * client below them, which would talk to a server, is a stand-in. So a test
 * sees every request that a server would get, and what the wallet makes of one
 * that fails.
 */

/** The client of the engine that the tests run on. */
const client = createRequire(require.resolve('beignet'))(
	'rn-electrum-client/helpers'
) as Record<string, unknown>;

/**
 * A request fails as a whole, by the server's word for its one entry, or by an
 * answer that is of no use: nothing, or half of the bytes asked for. The place
 * of a transaction in its block may also lead to another block, or be the one
 * at another height.
 */
export type Failure = 'whole' | 'entry' | 'odd' | 'half' | 'path' | 'height';
const half = (hex: string): string => hex.slice(0, hex.length / 2);
interface Entries {
	data: Record<string, unknown>[];
}

export const display = (hash: Buffer): string =>
	Buffer.from(hash).reverse().toString('hex');
export const scriptHash = (script: Buffer): string =>
	display(Buffer.from(encoding.sha256(script)));

/** A transaction that spends `from` and pays 1000 satoshis to each script. */
export const payTo = (
	from: { tx?: proof.MsgTx; index: number },
	...scripts: Buffer[]
): proof.MsgTx => ({
	version: 2,
	lockTime: 0,
	txIn: [
		{
			prevOut: {
				hash: from.tx ? proof.txid(from.tx) : Buffer.alloc(32, 0x77),
				index: from.index
			},
			signatureScript: Buffer.alloc(0),
			witness: [],
			sequence: 0xffffffff
		}
	],
	txOut: scripts.map((pkScript) => ({ value: 1000n, pkScript }))
});

const hash256 = (bytes: Buffer): Buffer =>
	createHash('sha256')
		.update(createHash('sha256').update(bytes).digest())
		.digest();
/** The tip of a server, as the engine's wallet keeps it. */
const tipOf = ({
	tip,
	header
}: {
	tip: number;
	header: Buffer;
}): { height: number; hash: string; hex: string } => ({
	height: tip,
	hash: display(hash256(header)),
	hex: header.toString('hex')
});

export class TestServer {
	readonly headers: proof.BlockHeader[] = [];
	private readonly blocks: proof.MsgTx[][] = [];
	readonly mempool: proof.MsgTx[] = [];
	/** Every request, by its method and what it asks for. */
	readonly asked: string[] = [];
	/** Names in place of hashes, for a transcript. */
	readonly names = new Map<string, string>();
	/** How many too many the server counts at every height, its tip included. */
	off = 0;
	/** Fails the request with this number, the first in `asked` being 1, and with `on` every later one. */
	fails?: { at: number; how: Failure; on?: true };

	/** Adds a block with a transaction of its own and `txs`. */
	mine(...txs: proof.MsgTx[]): number {
		const height = this.headers.length;
		const own = payTo(
			{ index: height },
			Buffer.from([0x52, height & 0xff, height >> 8])
		);
		const all = [own, ...txs];
		const path = proof.newTxMerkleProof(all, 0);
		this.blocks.push(all);
		const header = {
			version: 1,
			prevBlock: height
				? proof.blockHash(this.headers[height - 1])
				: Buffer.alloc(32),
			merkleRoot: path.nodes.reduce(
				(at, node) =>
					Buffer.from(
						encoding.sha256(encoding.sha256(Buffer.concat([at, node])))
					),
				proof.txid(own)
			),
			timestamp: 1_700_000_000 + height * 600,
			bits: 0x207fffff,
			nonce: 0
		};
		// The work of regtest, which an engine that proves blocks asks for.
		while (proof.blockHash(header)[31] > 0x7f) header.nonce++;
		this.headers.push(header);
		for (const tx of txs)
			if (this.mempool.includes(tx))
				this.mempool.splice(this.mempool.indexOf(tx), 1);
		return height;
	}
	/** Takes the last `n` blocks off, as a reorganisation does before it adds others. */
	unmine(n: number): void {
		this.headers.splice(-n);
		this.blocks.splice(-n);
	}
	block(height: number): readonly proof.MsgTx[] {
		return this.blocks[height];
	}
	/** The height of the tip, as the server counts. */
	get tip(): number {
		return this.headers.length - 1 + this.off;
	}
	/** The header that the server has at a height. */
	header(height: number): Buffer | undefined {
		const header = this.headers[height - this.off];
		return header && proof.encodeBlockHeader(header);
	}
	/** Every transaction, with the height of its block, 0 in the mempool. */
	private all(): { tx: proof.MsgTx; id: string; height: number }[] {
		return [...this.blocks, this.mempool].flatMap((txs, at) =>
			txs.map((tx) => ({
				tx,
				id: display(proof.txid(tx)),
				height: at === this.blocks.length ? 0 : at + this.off
			}))
		);
	}
	private readonly pays = (
		hash: string,
		tx: proof.MsgTx | undefined,
		index: number
	): boolean =>
		!!tx?.txOut[index] && scriptHash(tx.txOut[index].pkScript) === hash;
	/** What pays a script, and what spends that. */
	private history(hash: string): { tx_hash: string; height: number }[] {
		const all = this.all();
		const parent = (id: string): proof.MsgTx | undefined =>
			all.find((one) => one.id === id)?.tx;
		return all
			.filter(
				({ tx }) =>
					tx.txOut.some((_, index) => this.pays(hash, tx, index)) ||
					tx.txIn.some(({ prevOut }) =>
						this.pays(hash, parent(display(prevOut.hash)), prevOut.index)
					)
			)
			.map(({ id, height }) => ({ tx_hash: id, height }));
	}
	private unspent(hash: string): object[] {
		const all = this.all();
		const spent = new Set(
			all.flatMap(({ tx }) =>
				tx.txIn.map((i) => `${display(i.prevOut.hash)}:${i.prevOut.index}`)
			)
		);
		return all.flatMap(({ tx, id, height }) =>
			tx.txOut.flatMap((output, tx_pos) =>
				this.pays(hash, tx, tx_pos) && !spent.has(`${id}:${tx_pos}`)
					? [{ tx_hash: id, tx_pos, height, value: Number(output.value) }]
					: []
			)
		);
	}

	/** Notes a request, and says how it fails if it does. */
	private ask(method: string, ...what: (string | number)[]): Failure | false {
		const named = what.map((one) => this.names.get(String(one)) ?? one);
		const n = this.asked.push([method, ...named].join(' '));
		const { fails } = this;
		return (
			!!fails && (n === fails.at || (!!fails.on && n > fails.at)) && fails.how
		);
	}
	private one(how: Failure | false, answer: () => unknown): object {
		if (how === 'odd') return { error: false, data: '' };
		if (how === 'half') {
			const whole = answer();
			return {
				error: false,
				data:
					typeof whole === 'string'
						? half(whole)
						: { ...(whole as object), merkle: [null] }
			};
		}
		if (how === 'path' || how === 'height') {
			const place = answer() as { merkle: string[]; block_height: number };
			const wrong =
				how === 'path'
					? { merkle: place.merkle.map(() => '99'.repeat(32)) }
					: { block_height: place.block_height + 1 };
			return { error: false, data: { ...place, ...wrong } };
		}
		return how
			? { error: true, data: 'connection dropped' }
			: { error: false, data: answer() };
	}
	private many(
		how: Failure | false,
		data: Entries['data'],
		key: string,
		answer: (what: string) => unknown
	): object {
		if (how === 'whole') return { error: true, data: 'connection dropped' };
		return {
			error: false,
			data: data.map((entry) => ({
				data: entry,
				param: entry[key],
				...(how === 'entry'
					? { error: { code: -32603, message: 'server busy' } }
					: { result: this.result(how, () => answer(String(entry[key]))) })
			}))
		};
	}

	private result(how: Failure | false, answer: () => unknown): unknown {
		if (how !== 'half') return how ? null : answer();
		const { hex, ...rest } = answer() as { hex: string };
		return { ...rest, hex: half(hex) };
	}

	private readonly real = { ...client };
	/** The engine's wallet over this server, as far as the adapter's chain asks one. One server runs at a time. */
	wallet(): Wallet {
		const byHash = ({
			scriptHashes
		}: {
			scriptHashes: Entries;
		}): Entries['data'] => Object.values(scriptHashes.data);
		Object.assign(client, {
			getConnectedPeer: () => ({ host: 'test', protocol: 'tcp', port: 1 }),
			getHeader: async ({ height }: { height: number }) =>
				this.one(this.ask('getHeader', height), () =>
					this.header(height)!.toString('hex')
				),
			getAddressScriptHashesHistory: async (q: { scriptHashes: Entries }) =>
				this.many(
					this.ask('getHistory', ...byHash(q).map((d) => `${d.scriptHash}`)),
					byHash(q),
					'scriptHash',
					(hash) => this.history(hash)
				),
			listUnspentAddressScriptHashes: async (q: { scriptHashes: Entries }) =>
				this.many(
					this.ask('listUnspent', ...byHash(q).map((d) => `${d.scriptHash}`)),
					byHash(q),
					'scriptHash',
					(hash) => this.unspent(hash)
				),
			getTransactions: async ({ txHashes }: { txHashes: Entries }) =>
				this.many(
					this.ask(
						'getTransaction',
						...txHashes.data.map((d) => `${d.tx_hash}`)
					),
					txHashes.data,
					'tx_hash',
					(id) => {
						const found = this.all().find((one) => one.id === id);
						return (
							found && {
								txid: id,
								hex: proof.encodeTx(found.tx).toString('hex')
							}
						);
					}
				),
			getTransactionMerkle: async (q: { tx_hash: string; height: number }) =>
				this.one(this.ask('getMerkle', q.tx_hash, q.height), () => {
					const txs = this.blocks[q.height - this.off];
					const pos = txs.findIndex(
						(tx) => display(proof.txid(tx)) === q.tx_hash
					);
					return {
						merkle: proof.newTxMerkleProof(txs, pos).nodes.map(display),
						block_height: q.height,
						pos
					};
				})
		});
		const header = (): object =>
			tipOf({ tip: this.tip, header: this.header(this.tip)! });
		const wallet = {
			remainOffline: false,
			sendMessage: () => undefined,
			data: {
				get header(): object {
					return header();
				},
				addresses: {},
				changeAddresses: {},
				addressIndex: {},
				changeAddressIndex: {},
				utxos: []
			},
			fetchTransactionDetails: Wallet.prototype.fetchTransactionDetails
		} as unknown as Wallet;
		const electrum = new Electrum({
			wallet,
			network: Network.regtest,
			net,
			tls,
			pollConnection: false
		} as unknown as ConstructorParameters<typeof Electrum>[0]);
		electrum.connectedToElectrum = true;
		electrum.subscribeToHeader = async () =>
			this.ask('subscribeToHeader')
				? err('connection dropped')
				: ok({ height: this.tip, hash: '', hex: '' });
		return Object.assign(wallet, { electrum });
	}
	/** Gives the engine its client back. */
	stop(): void {
		Object.assign(client, this.real);
	}
}

/** What an engine says of a block with that many confirmations. */
export const proved = (confirmations: number): BlockAnswer => ({
	status: 'proved',
	confirmations,
	reachesTip: confirmations <= 145
});
export const NO_HEADERS: BlockAnswer = {
	status: 'unavailable',
	reason: 'The server gave no headers'
};

/**
 * A node that proves the blocks of a server, as an engine with
 * `proveBlocks:v1` does. It keeps those with 144 blocks on them in mind.
 */
export class TestNode implements BlockProver {
	/** The heights of the blocks in each call. */
	readonly calls: number[][] = [];
	/** Has no answer to anything that it has not in mind. */
	silent = false;
	private readonly deep = new Set<string>();
	constructor(private readonly server: TestServer) {}
	canProveBlocks = (): boolean => true;
	getCurrentBlockHeight = (): number => this.server.tip;
	proveBlocks = async (
		blocks: readonly { header: Buffer; height: number }[]
	): Promise<BlockAnswer[]> => {
		this.calls.push(blocks.map(({ height }) => height));
		return blocks.map(({ header, height }) => {
			const key = `${height}/${header.toString('hex')}`;
			const answer = proved(this.server.tip - height + 1);
			if (this.deep.has(key)) return { ...answer, reachesTip: false };
			if (this.silent || height > this.server.tip) return NO_HEADERS;
			if (!this.server.header(height)?.equals(header))
				return { ...NO_HEADERS, otherBlock: true };
			if (this.server.tip - height >= 144) this.deep.add(key);
			return answer;
		});
	};
}

/** That many headers, each with regtest's work on the one before, of blocks that nobody looks into. */
export const headerChain = (length: number): Buffer[] => {
	const headers: Buffer[] = [];
	let last: Buffer = Buffer.alloc(32);
	for (let height = 0; height < length; height++) {
		const header = Buffer.alloc(80);
		header.writeUInt32LE(1, 0);
		last.copy(header, 4);
		header.writeUInt32LE(height, 36);
		header.writeUInt32LE(1_700_000_000 + height * 600, 68);
		header.writeUInt32LE(0x207fffff, 72);
		do {
			header.writeUInt32LE(header.readUInt32LE(76) + 1, 76);
			last = hash256(header);
		} while (last[31] > 0x7f);
		headers.push(header);
	}
	return headers;
};

/** The engine's own prover over a server, what it asked for, and its connection. */
export interface TestEngine extends BlockProver {
	/** The first height and the count of each list. */
	lists: [first: number, count: number][];
	electrum: { connectedServer: string };
}
/**
 * The part of the engine that proves blocks, over the server's headers, where
 * the engine that the tests run on has it. `serve` is how the server hands out
 * the headers of a list: at once, if nothing is said.
 */
export const engineOver = (
	server: Pick<TestServer, 'tip' | 'header'>,
	serve: (headers: Buffer[], first: number) => Buffer[] | Promise<Buffer[]> = (
		headers
	): Buffer[] => headers
): TestEngine | undefined => {
	const { surfaces } = (
		channel as unknown as {
			AUXILIARY_CHANNELS_API: { surfaces: readonly string[] };
		}
	).AUXILIARY_CHANNELS_API;
	if (!surfaces.includes('proveBlocks:v1')) return undefined;
	const need = createRequire(__filename);
	const dist = join(
		dirname(need.resolve('beignet/package.json')),
		'dist/lightning'
	);
	const { ElectrumBackend } = need(join(dist, 'chain/electrum-backend.js')) as {
		ElectrumBackend: new (electrum: unknown) => {
			provesBlocks(): boolean;
			proveBlocks: BlockProver['proveBlocks'];
		};
	};
	const { turnOnMainnetRules } = need(
		join(dist, 'storage/final-wallet-network.js')
	) as { turnOnMainnetRules(backend: object): void };
	const lists: TestEngine['lists'] = [];
	const electrum = {
		electrumNetwork: 'bitcoinRegtest',
		connectedServer: 'one',
		getBlockHeader: (): object =>
			tipOf({ tip: server.tip, header: server.header(server.tip)! }),
		requestFromServer: async (
			_method: string,
			[first, count]: [number, number]
		): Promise<object> => {
			lists.push([first, count]);
			const given = await serve(
				Array.from({ length: count }, (_, i) =>
					server.header(first + i)
				).filter((header) => header !== undefined),
				first
			);
			return {
				count: given.length,
				hex: Buffer.concat(given).toString('hex'),
				max: 2016
			};
		}
	};
	const backend = onRegtest(new ElectrumBackend(electrum));
	turnOnMainnetRules(backend);
	return {
		lists,
		electrum,
		canProveBlocks: () => backend.provesBlocks(),
		proveBlocks: (blocks) => backend.proveBlocks(blocks),
		getCurrentBlockHeight: () => server.tip
	};
};
