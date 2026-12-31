import net from 'node:net';
import tls from 'node:tls';
import {
	createMemoryStorage,
	EAddressType,
	err,
	Network,
	ok,
	Wallet,
	type IGetTransactions,
	type IUtxo,
	type TTxDetails
} from 'beignet';
import { address, networks, payments, Transaction } from 'bitcoinjs-lib';
import { tapgarden, tappsbt, type tapsend } from 'doberge';
import { unwrap, type BeignetKeys } from '../src';

const MNEMONIC =
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

/** A real wallet of the engine that never connects: the test says which coins it lists. */
export const offlineWallet = async (
	addressType = EAddressType.p2wpkh,
	storage: ReturnType<typeof createMemoryStorage> = createMemoryStorage()
): Promise<Wallet> => {
	const wallet = unwrap(
		await Wallet.create({
			mnemonic: MNEMONIC,
			network: Network.regtest,
			addressType,
			storage,
			electrumOptions: { net, tls },
			remainOffline: true
		})
	);
	await wallet.refreshWallet({});
	return wallet;
};

/** A taproot output over a key of the wallet's asset keys, as one that holds units. */
interface Carrier {
	pubKey: Buffer;
	merkleRoot: Buffer;
	pkScript: Buffer;
	bip32Derivation: tappsbt.Bip32Derivation[];
	trBip32Derivation: tappsbt.TaprootBip32Derivation[];
}
const carrier = async (keys: BeignetKeys): Promise<Carrier> => {
	const { pubKey, locator } = await keys.deriveNextKey(
		tapgarden.TAPROOT_ASSETS_KEY_FAMILY
	);
	const merkleRoot = Buffer.alloc(32, 1 + locator.index);
	const [bip32, taproot] = tappsbt.bip32DerivationFromKeyDesc(
		{ pubKey, ...locator },
		1
	);
	return {
		pubKey,
		merkleRoot,
		pkScript: payments.p2tr({
			internalPubkey: pubKey.subarray(1),
			hash: merkleRoot,
			network: networks.regtest
		}).output!,
		bip32Derivation: [bip32],
		trBip32Derivation: [taproot]
	};
};

/** What a wallet without a connection asks a server for: the transactions that the test made. */
export class Sources {
	private readonly known = new Map<string, Transaction>();
	constructor(private readonly wallet: Wallet) {
		wallet.fetchTransactionDetails = async (
			id
		): ReturnType<Wallet['fetchTransactionDetails']> =>
			this.known.has(id)
				? ok({ hex: this.known.get(id)!.toHex() } as TTxDetails)
				: err('unknown tx');
		wallet.electrum.getTransactions = async ({
			txHashes
		}): ReturnType<Wallet['electrum']['getTransactions']> =>
			ok({
				error: false,
				id: 0,
				method: 'getTransactions',
				network: Network.regtest,
				data: txHashes.map(({ tx_hash }) => ({
					data: { tx_hash },
					result: { hex: this.known.get(tx_hash)!.toHex() }
				}))
			} as IGetTransactions);
	}
	/** A transaction of its own that pays `value` to `script`. */
	private pays(script: Buffer, value: number): Transaction {
		const tx = new Transaction();
		tx.addInput(Buffer.alloc(32, 9), this.known.size);
		tx.addOutput(script, value);
		this.known.set(tx.getId(), tx);
		return tx;
	}
	/** From now on the wallet lists these coins alone, each on its address of the type named or its own. */
	async coins(
		...coins: [value: number, height: number, type?: EAddressType][]
	): Promise<IUtxo[]> {
		const utxos = coins.map(([value, height, type]) => {
			const own =
				this.wallet.data.addressIndex[type ?? this.wallet.addressType];
			const script = address.toOutputScript(own.address, networks.regtest);
			const tx_hash = this.pays(script, value).getId();
			return { ...own, tx_hash, tx_pos: 0, value, height };
		});
		unwrap(
			await this.wallet.updateData({
				utxos,
				balance: utxos.reduce((sum, { value }) => sum + value, 0)
			})
		);
		return utxos;
	}
	/** A transfer of anchors that hold `held` sats into outputs of `paid`, all of them the wallet's. */
	async template(
		keys: BeignetKeys,
		held: readonly number[],
		paid: readonly number[]
	): Promise<tapsend.AnchorTemplate> {
		const tpl: tapsend.AnchorTemplate = {
			tx: { version: 2, lockTime: 0, txIn: [], txOut: [] },
			inputs: [],
			outputs: []
		};
		for (const value of held) {
			const { pubKey, ...anchor } = await carrier(keys);
			const prevOut = {
				hash: this.pays(anchor.pkScript, value).getHash(),
				index: 0
			};
			tpl.tx.txIn.push({
				prevOut,
				sequence: 0xffffffff,
				signatureScript: Buffer.alloc(0),
				witness: []
			});
			tpl.inputs.push({
				prevOut,
				anchor: {
					...anchor,
					value: BigInt(value),
					sigHashType: 0,
					internalKey: pubKey,
					tapscriptSibling: Buffer.alloc(0)
				}
			});
		}
		for (const value of paid) {
			const { pubKey, pkScript, ...rest } = await carrier(keys);
			tpl.tx.txOut.push({ value: BigInt(value), pkScript });
			tpl.outputs.push({ ...rest, internalKey: pubKey });
		}
		return tpl;
	}
}
