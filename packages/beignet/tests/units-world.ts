import { strict as assert } from 'node:assert';
import { createMemoryStorage, err, ok, type Wallet } from 'beignet';
import { address, networks, Transaction } from 'bitcoinjs-lib';
import {
	asset,
	courier,
	proof,
	tapfreighter,
	tapgarden,
	type address as tapAddress
} from 'doberge';
import { TestKeys } from '../../../tests/unit/tapgarden_fixtures';
import {
	createBeignetAdapter,
	MemoryKeyIndexStore,
	unwrap,
	type BeignetAdapter,
	type BeignetAdapterOptions
} from '../src';
import { display, payTo, TestServer } from './chain-server';
import { offlineWallet } from './offline-wallet';

const outPointKey = ({
	hash,
	index
}: proof.MsgTx['txIn'][0]['prevOut']): string => `${display(hash)}:${index}`;
/** What the coins are frozen with that pay for a send. */
const FEE = 'ts-tap-fee:send:';

/** A real wallet that holds units, somebody to pay them to, and a small chain between the two. */
export class World {
	readonly server = new TestServer();
	readonly courier = new courier.MemoryCourier();
	readonly receiver: tapfreighter.Freighter;
	/** What the wallet keeps beside its units, by key. */
	readonly values = new Map<string, string>();
	readonly storage = createMemoryStorage(this.values);
	wallet!: Wallet;
	tap!: BeignetAdapter;
	genesis!: asset.Genesis;
	/** The group that the units are of, if any. */
	groupKey?: Buffer;
	/** What the server asks for in sat/vB, and how it says that a fee is below that. */
	minimum = 0;
	refusal = 'min relay fee not met';
	/** What it refused for its fee, and kept. */
	readonly refused: proof.MsgTx[] = [];
	/** It answers nothing. */
	down = false;
	private paid = 0;

	constructor(
		protected readonly options: Pick<
			tapfreighter.FreighterConfig,
			'activationHeight' | 'splitTreeActivationHeight' | 'minConfirmations'
		>,
		/** Where the wallet keeps its units and its keys. */
		protected readonly kept: Required<
			Pick<BeignetAdapterOptions, 'stores' | 'keyIndexes'>
		> = {
			stores: tapfreighter.memoryFreighterStores(),
			keyIndexes: new MemoryKeyIndexStore()
		}
	) {
		const keys = new TestKeys(Buffer.alloc(32, 33));
		this.receiver = new tapfreighter.Freighter({
			keyRing: keys,
			signer: keys,
			wallet: {} as tapfreighter.TransferWallet,
			chain: {} as tapfreighter.TransferChain,
			stores: tapfreighter.memoryFreighterStores(),
			network: 'regtest',
			courier: (uri): tapfreighter.FlowCourier => this.courierAt(uri),
			...options
		});
		while (this.server.tip < 10) this.server.mine();
	}
	/** What an address leads to. */
	protected courierAt(_uri: string): tapfreighter.FlowCourier {
		return this.courier;
	}
	/** Has a wallet ask this chain's server. */
	connect(wallet: Wallet): void {
		const over = this.server.wallet();
		const reads = over.electrum;
		const answers =
			<A extends unknown[], R>(ask: (...args: A) => Promise<R>) =>
			async (...args: A): Promise<R> =>
				this.down
					? (err('the chain server does not answer') as R)
					: ask(...args);
		Object.assign(wallet.electrum, {
			subscribeToHeader: answers(reads.subscribeToHeader),
			getBlockHex: answers(reads.getBlockHex.bind(reads)),
			getAddressHistory: answers(reads.getAddressHistory.bind(reads)),
			getTransactions: answers(reads.getTransactions.bind(reads)),
			getTransactionMerkle: answers(reads.getTransactionMerkle.bind(reads)),
			listUnspentAddressScriptHashes: answers(
				reads.listUnspentAddressScriptHashes.bind(reads)
			)
		});
		wallet.fetchTransactionDetails = answers(
			over.fetchTransactionDetails.bind(over)
		);
		wallet.broadcastTransaction = answers(
			(hex: string): ReturnType<Wallet['broadcastTransaction']> =>
				this.take(hex)
		);
	}
	/** The app begins, or begins again over what it stored. */
	async start(): Promise<void> {
		await this.wallet?.stop();
		this.wallet = await offlineWallet(undefined, this.storage);
		this.connect(this.wallet);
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
	async stop(): Promise<void> {
		await this.wallet.stop();
		this.server.stop();
	}
	/** What the server makes of a transaction that is handed to it. */
	protected async take(
		hex: string
	): ReturnType<Wallet['broadcastTransaction']> {
		const { chain } = this.tap;
		const tx = proof.decodeTx(Buffer.from(hex, 'hex'));
		const id = display(proof.txid(tx));
		let fee = -tx.txOut.reduce((sum, { value }) => sum + value, 0n);
		for (const { prevOut } of tx.txIn) {
			const from = await chain
				.getTransaction(display(prevOut.hash))
				.catch(() => undefined);
			const spender = from && (await chain.spender(prevOut));
			if (spender && display(proof.txid(spender.transaction)) === id)
				return err('txn-already-known');
			if (!from || spender) return err('bad-txns-inputs-missingorspent');
			fee += from.txOut[prevOut.index].value;
		}
		const needs = Transaction.fromHex(hex).virtualSize() * this.minimum;
		if (Number(fee) < needs) {
			this.refused.push(tx);
			return err(
				`the transaction was rejected by network rules.\n\n${this.refusal}, ${fee} < ${needs}\n[${hex}]`
			);
		}
		// Another can have come while this one was looked at.
		const takes = tx.txIn.map(({ prevOut }) => outPointKey(prevOut));
		const { mempool } = this.server;
		if (
			mempool.some(({ txIn }) =>
				txIn.some(({ prevOut }) => takes.includes(outPointKey(prevOut)))
			)
		)
			return err('txn-mempool-conflict');
		mempool.push(tx);
		return ok(id);
	}
	/** The wallet looks at its addresses, as it does at each block. */
	async scan(): Promise<void> {
		const { addresses, changeAddresses } = this.wallet.data;
		const type = this.wallet.addressType;
		const found = unwrap(
			await this.wallet.electrum.listUnspentAddressScriptHashes({
				addresses: { ...addresses[type], ...changeAddresses[type] }
			})
		);
		unwrap(await this.wallet.updateData(found));
	}
	/** A block with what is in the mempool, or with these instead of what they conflict with. */
	async block(...instead: proof.MsgTx[]): Promise<void> {
		const { mempool } = this.server;
		if (instead.length) mempool.length = 0;
		this.server.mine(...mempool, ...instead);
		await this.scan();
	}
	/** A block, and as many after it as the wallet waits for. */
	async bury(...instead: proof.MsgTx[]): Promise<void> {
		await this.block(...instead);
		const { minConfirmations = 1 } = this.options;
		for (let depth = 1; depth < minConfirmations; depth++) await this.block();
	}
	/** Somebody pays the wallet. */
	async coin(value: number): Promise<void> {
		const own = this.wallet.data.addressIndex[this.wallet.addressType];
		const script = address.toOutputScript(own.address, networks.regtest);
		const tx = payTo({ index: 5_000 + this.paid++ }, script);
		tx.txOut[0].value = BigInt(value);
		this.server.mempool.push(tx);
		await this.block();
	}
	/** All the wallet's bitcoin goes elsewhere. */
	async spendCoins(): Promise<void> {
		const tx = payTo({ index: 0 }, Buffer.from([0x51]));
		tx.txIn = this.coins().map(({ txid, vout }) => ({
			...tx.txIn[0],
			prevOut: { hash: Buffer.from(txid, 'hex').reverse(), index: vout }
		}));
		await this.block(tx);
	}
	coins(): { txid: string; vout: number; value: number; tag?: string }[] {
		const frozen = this.wallet.listFrozenUtxos();
		return this.wallet.listUtxos().map((u) => ({
			txid: u.tx_hash,
			vout: u.tx_pos,
			value: u.value,
			tag: frozen.find((f) => f.tx_hash === u.tx_hash && f.tx_pos === u.tx_pos)
				?.freezeTag
		}));
	}
	/** Every freeze for the fee of a send, of coins that are gone too. */
	reserved(): number {
		return this.wallet
			.listFrozenUtxos()
			.filter(({ freezeTag }) => freezeTag?.startsWith(FEE)).length;
	}
	/** Units on an output that holds that many sats, and not a coin beside them. */
	async mint(amount: bigint, sats: bigint, newGroup = false): Promise<void> {
		await this.coin(50_000);
		const { keys, anchor, chain, stores, lock, network } = this.tap;
		const minter = new tapgarden.Minter({
			keyRing: keys,
			signer: keys,
			wallet: anchor,
			chain,
			stores,
			lock,
			network,
			anchorValue: sats,
			...this.options
		});
		await minter.queue({
			name: 'units',
			type: asset.AssetType.Normal,
			amount,
			newGroup
		});
		const { batchId } = await minter.finalize({ feeRate: 1 });
		await this.bury();
		await minter.waitForConfirmation(batchId);
		const [minted] = await this.tap.freighter.listAssets();
		const { genesis, groupKey } = asset.decodeAsset(
			Buffer.from(minted.asset, 'hex')
		);
		this.genesis = genesis;
		this.groupKey = groupKey?.groupPubKey;
		await this.spendCoins();
		assert.deepEqual(this.coins(), []);
	}
	address(amount: bigint, of = this.receiver): Promise<tapAddress.TapAddress> {
		return of.createAddress({
			genesis: this.genesis,
			...(this.groupKey && { groupKey: this.groupKey }),
			amount,
			version: 1,
			proofCourierAddr: 'universerpc://localhost:10029'
		});
	}
	/** The units of the wallet, and those of the receiver. */
	async units(): Promise<[bigint, bigint]> {
		const of = async (one: tapfreighter.Freighter): Promise<bigint> =>
			(await one.listBalances()).reduce((sum, b) => sum + b.balance, 0n);
		return [await of(this.tap.freighter), await of(this.receiver)];
	}
	/** What a pass of the app does, and what each send that is open says. */
	async pass(): Promise<tapfreighter.ParcelOutcome[]> {
		await this.tap.freighter.reconcile();
		return this.tap.freighter.resume();
	}
	parcel(id: string): Promise<tapfreighter.SendParcel | undefined> {
		return this.kept.stores.parcels.getParcel(id);
	}
	/** The one send whose transaction is that one. */
	async sendOf(tx: proof.MsgTx): Promise<tapfreighter.SendParcel> {
		const wanted = proof.encodeTx(tx).toString('hex');
		const all = await this.kept.stores.parcels.listParcels();
		const [found, ...more] = all.filter((p) => p.signedTx === wanted);
		assert.deepEqual(more, []);
		return found;
	}
	/** The app dies while it stores a send at that stage. */
	diesAt(state: tapfreighter.SendState): void {
		const { parcels } = this.kept.stores;
		const put = parcels.putParcel;
		parcels.putParcel = async (p): Promise<void> => {
			if (p.state === state) {
				parcels.putParcel = put;
				throw new Error('the app was killed');
			}
			await put.call(parcels, p);
		};
	}
}
