import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
	BeignetNode,
	type IBeignetExtension,
	type IExtensionAttachment
} from 'beignet/node';
import { address, networks } from 'bitcoinjs-lib';
import { expect } from 'chai';
import { asset, courier, proof, tapgarden } from 'doberge';
import { createBeignetAdapter } from '../src';
import { createAssetLightningHost, lightningStore } from '../src/lightning';
import type { DualFundingPolicy } from '../src/lightning-dual-funding-data';
import type { SelectWalletSplice } from '../src/lightning-dual-splice';
import type { AssetLightningService } from '../src/lightning-service';
import { display, scriptHash, TestServer } from './chain-server';

/*
 * Two whole nodes of the engine in one process, each with a host of this
 * package. Their chain is a `TestServer`, here behind a socket, as an Electrum
 * server: it knows what these nodes ask for and refuses the rest. It checks no
 * signature. All it looks at is whether the coins of a transaction are there.
 */

/** The script that an address of regtest stands for. */
export const scriptOf = (to: string): Buffer =>
	address.toOutputScript(to, networks.regtest);
/** A transaction that spends one output, without a signature. */
export const spendOf = (
	hash: Buffer,
	index: number,
	...txOut: proof.MsgTx['txOut']
): proof.MsgTx => ({
	version: 2,
	lockTime: 0,
	txIn: [
		{
			prevOut: { hash, index },
			signatureScript: Buffer.alloc(0),
			witness: [],
			sequence: 0xffffffff
		}
	],
	txOut
});

interface Row {
	tx_hash: string;
	/** 0 in the mempool. */
	height: number;
}
interface Coin extends Row {
	tx_pos: number;
	value: number;
	hash: string;
}
interface Request {
	id: number;
	method: string;
	params: [never, never];
}

export class NodeChain {
	readonly chain = new TestServer();
	/** The transactions that a node sent and whose coins were gone. */
	readonly refused: string[] = [];
	private known = new Map<string, { tx: proof.MsgTx; height: number }>();
	private coins = new Map<string, Coin>();
	private histories = new Map<string, Row[]>();
	/** What each connection wants to hear of, with what it was told last. */
	private readonly sockets = new Map<net.Socket, Map<string, string | null>>();
	private readonly server = net.createServer((socket) => this.serve(socket));
	/** Where the coins of `pay` come from. */
	private readonly source = spendOf(
		Buffer.alloc(32, 0x66),
		0,
		...Array.from({ length: 10 }, () => ({
			value: 10_000_000n,
			pkScript: Buffer.from([0x51])
		}))
	);
	private paid = 0;

	async listen(): Promise<number> {
		this.mine(110, this.source);
		await new Promise<void>((done) => this.server.listen(0, '127.0.0.1', done));
		return (this.server.address() as net.AddressInfo).port;
	}
	close(): void {
		for (const socket of this.sockets.keys()) socket.destroy();
		this.server.close();
	}
	/** Adds blocks, the first with the mempool and `txs`, and tells the nodes. */
	mine(count = 1, ...txs: proof.MsgTx[]): void {
		this.chain.mine(...this.chain.mempool, ...txs);
		for (let n = 1; n < count; n++) this.chain.mine();
		this.changed();
	}
	/** Mines a transaction that pays each address that many satoshis. */
	pay(sats: number, ...to: string[]): proof.MsgTx {
		const tx = spendOf(
			proof.txid(this.source),
			this.paid++,
			...to.map((one) => ({ value: BigInt(sats), pkScript: scriptOf(one) }))
		);
		this.mine(1, tx);
		return tx;
	}
	unspent(txid: string, index: number): boolean {
		return this.coins.has(`${txid}:${index}`);
	}

	private broadcast(raw: string): string {
		const tx = proof.decodeTx(Buffer.from(raw, 'hex'));
		const id = display(proof.txid(tx));
		if (this.known.has(id)) return id;
		if (
			!tx.txIn.every(({ prevOut: { hash, index } }) =>
				this.unspent(display(hash), index)
			)
		) {
			this.refused.push(id);
			throw Error('bad-txns-inputs-missingorspent');
		}
		this.chain.mempool.push(tx);
		this.changed();
		return id;
	}
	/** Reads the chain anew, and tells each connection what is new to it. */
	private changed(): void {
		const { chain } = this;
		this.known = new Map();
		this.coins = new Map();
		this.histories = new Map();
		const outputs = new Map<string, Coin>();
		const add = (tx: proof.MsgTx, height: number): void => {
			const id = display(proof.txid(tx));
			const touched = new Set<string>();
			this.known.set(id, { tx, height });
			for (const { prevOut } of tx.txIn) {
				const at = `${display(prevOut.hash)}:${prevOut.index}`;
				const spent = outputs.get(at);
				if (spent) touched.add(spent.hash);
				this.coins.delete(at);
			}
			for (const [index, { pkScript, value }] of tx.txOut.entries()) {
				const hash = scriptHash(pkScript);
				const coin: Coin = {
					tx_hash: id,
					tx_pos: index,
					height,
					value: Number(value),
					hash
				};
				outputs.set(`${id}:${index}`, coin);
				this.coins.set(`${id}:${index}`, coin);
				touched.add(hash);
			}
			for (const hash of touched)
				this.histories.set(hash, [
					...(this.histories.get(hash) ?? []),
					{ tx_hash: id, height }
				]);
		};
		for (let height = 0; height <= chain.tip; height++)
			for (const tx of chain.block(height)) add(tx, height);
		for (const tx of chain.mempool) add(tx, 0);
		for (const [socket, told] of this.sockets)
			for (const [what, before] of told) {
				const now = this.status(what);
				if (now === before) continue;
				told.set(what, now);
				this.send(
					socket,
					what === 'headers'
						? { method: 'blockchain.headers.subscribe', params: [this.tip()] }
						: {
								method: 'blockchain.scripthash.subscribe',
								params: [what, now]
							}
				);
			}
	}
	private tip(): { height: number; hex: string } {
		const { tip } = this.chain;
		return { height: tip, hex: this.chain.header(tip)!.toString('hex') };
	}
	/** Of a script what the protocol has for its history, of the headers the tip. */
	private status(what: string): string | null {
		if (what === 'headers') return this.tip().hex;
		const rows = this.histories.get(what);
		if (!rows) return null;
		return createHash('sha256')
			.update(rows.map((row) => `${row.tx_hash}:${row.height}:`).join(''))
			.digest('hex');
	}
	private send(socket: net.Socket, message: object): void {
		if (!socket.destroyed) socket.write(JSON.stringify(message) + '\n');
	}
	private serve(socket: net.Socket): void {
		let text = '';
		this.sockets.set(socket, new Map());
		socket.on('error', () => undefined);
		socket.on('close', () => this.sockets.delete(socket));
		const one = ({ id, method, params }: Request): object => {
			try {
				return { id, result: this.answer(socket, method, params) };
			} catch (error) {
				return { id, error: { code: 1, message: (error as Error).message } };
			}
		};
		socket.on('data', (data) => {
			const lines = (text + data.toString()).split('\n');
			text = lines.pop()!;
			for (const line of lines) {
				const asked = JSON.parse(line) as Request | Request[];
				this.send(socket, Array.isArray(asked) ? asked.map(one) : one(asked));
			}
		});
	}
	private answer(
		socket: net.Socket,
		method: string,
		[first, second]: Request['params']
	): unknown {
		const { chain } = this;
		const subscribe = (what: string): string | null => {
			const now = this.status(what);
			this.sockets.get(socket)?.set(what, now);
			return now;
		};
		const coins = (): Coin[] =>
			[...this.coins.values()].filter(({ hash }) => hash === first);
		switch (method) {
			case 'server.version':
				return ['tests', '1.4'];
			case 'server.ping':
				return null;
			case 'blockchain.headers.subscribe':
				subscribe('headers');
				return this.tip();
			case 'blockchain.block.header':
				return chain.header(first)!.toString('hex');
			case 'blockchain.scripthash.subscribe':
				return subscribe(first);
			case 'blockchain.scripthash.get_history':
				return this.histories.get(first) ?? [];
			case 'blockchain.scripthash.listunspent':
				return coins();
			case 'blockchain.scripthash.get_balance': {
				const sum = (confirmed: boolean): number =>
					coins()
						.filter(({ height }) => height > 0 === confirmed)
						.reduce((total, { value }) => total + value, 0);
				return { confirmed: sum(true), unconfirmed: sum(false) };
			}
			case 'blockchain.transaction.get': {
				const found = this.known.get(first);
				if (!found) throw Error('No such mempool or blockchain transaction');
				const { tx, height } = found;
				return {
					txid: first,
					hex: proof.encodeTx(tx).toString('hex'),
					...(height && { confirmations: chain.tip - height + 1 }),
					vin: tx.txIn.map(({ prevOut }) => ({
						txid: display(prevOut.hash),
						vout: prevOut.index
					})),
					vout: tx.txOut.map(({ value, pkScript }, n) => ({
						n,
						value: Number(value) / 1e8,
						scriptPubKey: { hex: pkScript.toString('hex') }
					}))
				};
			}
			case 'blockchain.transaction.broadcast':
				return this.broadcast(first);
			case 'blockchain.transaction.get_merkle': {
				const block = [...chain.block(second)];
				const pos = block.findIndex((tx) => display(proof.txid(tx)) === first);
				if (pos < 0) throw Error('the transaction is not in that block');
				return {
					block_height: second,
					pos,
					merkle: proof.newTxMerkleProof(block, pos).nodes.map(display)
				};
			}
			default:
				throw Error(`the server of these tests has no ${method}`);
		}
	}
}

const freePort = (): Promise<number> =>
	new Promise((done) => {
		const probe = net.createServer().listen(0, () => {
			const { port } = probe.address() as net.AddressInfo;
			probe.close(() => done(port));
		});
	});

export interface WholeNode {
	name: string;
	node: BeignetNode;
	port: number;
	adapter: ReturnType<typeof createBeignetAdapter>;
	service: AssetLightningService;
	/** The engine's calls of that name to the host's `dualFunding`, or to the plan of a splice. */
	called(name: string): { args: unknown[]; result: unknown }[];
	/** What runs before the host gets a call of that name. */
	before: Map<string, () => void | Promise<void>>;
	errors: string[];
	close(): Promise<void>;
}

const wholeNode = async (
	name: string,
	electrumPort: number,
	dualFunding: DualFundingPolicy,
	proofs: courier.MemoryCourier
): Promise<WholeNode> => {
	const errors: string[] = [];
	const note = (error: unknown): unknown =>
		errors.push((error as Error | undefined)?.message ?? String(error));
	const calls: { name: string; args: unknown[]; result: unknown }[] = [];
	const before: WholeNode['before'] = new Map();
	const watched = <T extends object>(part: T): T =>
		new Proxy(part, {
			get(target, key, self): unknown {
				const member: unknown = Reflect.get(target, key, self);
				if (typeof key !== 'string' || typeof member !== 'function')
					return member;
				return (...args: unknown[]): unknown => {
					const run = (): unknown => Reflect.apply(member, target, args);
					const wait = before.get(key)?.();
					let result = wait ? wait.then(run) : run();
					if (key === 'prepareSplice')
						result = (result as Promise<object>).then(watched);
					calls.push({ name: key, args, result });
					return result;
				};
			}
		});
	let adapter!: WholeNode['adapter'], service!: AssetLightningService;
	const extension: IBeignetExtension = {
		id: 'assets',
		api: 1,
		version: '1.0.0',
		attach({ wallet, storage }) {
			adapter = createBeignetAdapter(wallet, {
				pollIntervalMs: 50,
				timeoutMs: 20_000,
				courier: () => proofs
			});
			const host = createAssetLightningHost({
				store: lightningStore(storage, 'ln/'),
				hrp: 'taprt',
				fixedOutputFees: {
					maxFeeSatoshis: 10_000n,
					maxTotalFeeSatoshis: 100_000n,
					maxPreparationFeeSatoshis: 2000n
				},
				dualFunding
			});
			const { auxiliaryChannels } = host.attachment;
			return {
				...host.attachment,
				auxiliaryChannels: {
					...auxiliaryChannels,
					dualFunding: watched(auxiliaryChannels.dualFunding!)
				},
				start(): void {
					service = host.start(adapter, {
						onError: note,
						async fetchProvenance(input) {
							const { hash, index } = proof.proofOutPoint(input);
							const file = await adapter.stores.proofs.getProofFile(
								asset.assetId(input.asset).toString('hex'),
								input.asset.scriptKey.toString('hex'),
								`${display(hash)}:${index}`
							);
							return proof.decodeFile(file!);
						}
					});
				},
				stop: () => host.close()
			} as unknown as IExtensionAttachment;
		}
	};
	const dataDir = mkdtempSync(path.join(tmpdir(), 'whole-node-'));
	const port = await freePort();
	const node = await BeignetNode.create({
		network: 'regtest',
		logLevel: 'silent',
		finalTaprootWallet: true,
		assetConversion: true,
		dataDir,
		listenPort: port,
		electrumHost: '127.0.0.1',
		electrumPort,
		electrumTls: false,
		rapidGossipSync: false,
		autoGossipSync: false,
		extensions: [extension]
	});
	node.lightningNode
		.getChannelManager()
		.on('error', (_: unknown, error: unknown) => note(error));
	node.lightningNode.on('node:error', note);
	return {
		name,
		node,
		port,
		adapter,
		service,
		called: (wanted) => calls.filter((call) => call.name === wanted),
		before,
		errors,
		async close(): Promise<void> {
			await node.gracefulShutdown();
			rmSync(dataDir, { recursive: true, force: true });
		}
	};
};

/** What each side brings into the channel. */
export const SATS = [400_000n, 200_000n];
export const UNITS = [600n, 300n];

/** Two whole nodes and an open channel between them that holds units of both. */
export class NodePair {
	readonly chain = new NodeChain();
	readonly nodes: WholeNode[] = [];
	assetId = Buffer.alloc(0);
	channelId = Buffer.alloc(0);
	/** What each side brings into the next splice. */
	splice: Awaited<ReturnType<SelectWalletSplice>>[] = [];

	async open(): Promise<void> {
		const { chain, nodes } = this;
		const port = await chain.listen();
		const proofs = new courier.MemoryCourier();
		for (const [side, name] of ['alice', 'bob'].entries()) {
			const one = await wholeNode(
				name,
				port,
				{
					assetSpliceRecovery: true,
					assetSplicePayments: true,
					contribution: () => SATS[side],
					selectContribution: async () => ({
						assets: [{ assetId: this.assetId, amount: UNITS[side] }],
						maximumFeeSats: 5000n
					}),
					selectSplice: async () => this.splice[side]
				},
				proofs
			);
			nodes.push(one);
			const to = [];
			for (let n = 0; n < 3; n++) to.push(await one.node.getNewAddress());
			chain.pay(2_000_000, ...to);
		}
		const [alice, bob] = nodes;
		await this.refresh();

		// The first side mints the units and sends the other its part.
		const { minter, freighter } = alice.adapter;
		await minter.queue({
			name: 'Units',
			type: asset.AssetType.Normal,
			amount: UNITS[0] + UNITS[1]
		});
		const { batchId } = await minter.finalize({ feeRate: 1 });
		chain.mine();
		const { state } = await minter.waitForConfirmation(batchId);
		expect(state).to.equal(tapgarden.BatchState.Finalized);
		const [minted] = await minter.listAssets();
		this.assetId = Buffer.from(minted.assetId, 'hex');
		await this.refresh();
		const to = await bob.adapter.freighter.createAddress({
			genesis: asset.decodeAsset(Buffer.from(minted.asset, 'hex')).genesis,
			amount: UNITS[1],
			version: 1,
			proofCourierAddr: 'universerpc://courier.test:443'
		});
		const { id } = await freighter.send({ addresses: [to], feeRate: 1 });
		chain.mine();
		await freighter.advance(id);
		await bob.adapter.freighter.receive(to);
		await this.refresh();

		const peer = bob.node.getInfo().nodeId;
		await alice.node.connectPeer(peer, '127.0.0.1', bob.port);
		alice.node.lightningNode.openChannelV2(peer, {
			fundingSatoshis: SATS[0],
			dualFundedAssets: true,
			fundingFeeratePerkw: 1000,
			commitmentFeeratePerkw: 1000
		});
		await this.until('the funding', () => chain.chain.mempool.length > 0);
		chain.mine(6);
		await this.until('the channel', () => this.states('CHANNEL_READY'));
		this.channelId = Buffer.from(alice.node.listChannels()[0].channelId, 'hex');
	}
	async close(): Promise<void> {
		await Promise.all(this.nodes.map((one) => one.close()));
		this.chain.close();
	}
	refresh(): Promise<unknown> {
		return Promise.all(
			this.nodes.map(({ node }) => node.getWallet().refreshWallet({}))
		);
	}
	/** Whether both nodes list the channel in that state. */
	states(state: string): boolean {
		return this.nodes.every(
			({ node }) => String(node.listChannels()[0]?.state) === state
		);
	}
	async until(
		what: string,
		done: () => boolean | Promise<boolean>
	): Promise<void> {
		for (const end = Date.now() + 20_000; !(await done());) {
			if (Date.now() > end)
				throw Error(
					`${what} did not come. ${this.nodes
						.map(
							({ name, errors }) => `${name}: ${errors.join(', ') || 'none'}`
						)
						.join('; ')}`
				);
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	}
}
