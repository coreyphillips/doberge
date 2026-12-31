import {
	decodeFile,
	fileLastProof,
	encodeFile,
	newFile,
	replaceLastProof,
	type File
} from '../../src/proof/file';
import { expect } from 'chai';
import {
	CourierErrorCode,
	MemoryCourier,
	UniverseRpcCourier,
	type CourierFetch
} from '../../src/courier';
import {
	isTapError,
	TapError,
	WalletErrorCode,
	type TapErrorCode
} from '../../src/errors';
import { ecc } from '../../src/crypto/keys';
import { sha256 } from '../../src/encoding';
import { ProofErrorCode } from '../../src/proof/errors';
import {
	verifyFile,
	verifyOwnership,
	verifyProof
} from '../../src/proof/verify';
import { VmErrorCode } from '../../src/vm';
import { assetId } from '../../src/asset/commitment';
import { ScriptKeyType } from '../../src/asset/script-key';
import { queryAssets } from '../../src/tapgarden/query';
import {
	blockStanding,
	isNoAnswer,
	refreshChainInclusion
} from '../../src/tapgarden/reorg';
import { toPsbtKeyDescriptor, type AssetSigner } from '../../src/keychain';
import { ownershipProofPacket } from '../../src/tappsbt';
import {
	computeTaprootScript,
	newInputSet,
	virtualTx
} from '../../src/tapscript/tx';
import {
	AddressVersion,
	encodeAddress,
	type TapAddress
} from '../../src/address';
import { AssetType, type OutPoint } from '../../src/asset/types';
import { decodeAsset } from '../../src/asset/codec';
import { formatOutPoint, parseOutPoint } from '../../src/asset/genesis';
import type { AnchorBlock } from '../../src/proof/create';
import { MetaType } from '../../src/proof/meta';
import { decodeProof, encodeProof, proofOutPoint } from '../../src/proof/proof';
import { SigHashType } from '../../src/tapscript/sighash';
import {
	encodeTx,
	decodeTx,
	txid,
	txVsize,
	type BlockHeader,
	type MsgTx
} from '../../src/proof/tx';
import {
	createTaprootSignature,
	TapsendErrorCode,
	type AnchorTemplate
} from '../../src/tapsend';
import * as packets from '../../src/tapsend/send';
import {
	Freighter,
	parcelFee,
	memoryFreighterStores,
	SendState,
	ReceiveState,
	SelectionStrategy,
	TapfreighterErrorCode,
	type SendRequest,
	type FreighterConfig,
	type FreighterStores,
	type TransferChain,
	type TransferWallet,
	type FundingLimits,
	type SendParcelStore,
	type SendParcel,
	type ReceiveStore,
	type ReceiveRecord,
	type Ownership,
	type OwnershipProofRequest
} from '../../src/tapfreighter';
import { VerifiedFiles } from '../../src/tapfreighter/verified';
import {
	Minter,
	BatchState,
	memoryMintStores,
	bip86ScriptKey,
	keyFromRecord,
	TAPROOT_ASSETS_KEY_FAMILY,
	TapgardenErrorCode,
	tweakedScriptKey,
	type OwnedAssetRecord
} from '../../src/tapgarden';
import {
	BASE_LEAF_VERSION,
	preimageFromLeaf,
	tapLeafHash
} from '../../src/commitment/tapscript';
import {
	FakeWallet,
	FakeChain,
	hostLock,
	provenBlocksOf,
	TestKeys
} from './tapgarden_fixtures';
import { keyValueStores, memoryKeyValueBackend } from '../../src/store';

/** Hash of the proofs of a regtest send, change first, which must stay as it is. */
const REGTEST_FILES =
	'57ca749e3585710b057cb8c56b5a4db7aca31ca811aca8d77bdf542633ba059d';

// A host failure outside the code tables, which the flows must pass through.
const SIGNER_OFFLINE = 'ERR_TEST_SIGNER_OFFLINE' as TapErrorCode;

class Wallet extends FakeWallet implements TransferWallet {
	transferFunds = 0;
	transferSigns = 0;
	async fundTransfer(
		template: AnchorTemplate
	): Promise<{ psbt: string; template: AnchorTemplate }> {
		this.transferFunds++;
		return { psbt: encodeTx(template.tx).toString('hex'), template };
	}
	async signTransfer(psbt: string): Promise<MsgTx> {
		this.transferSigns++;
		const tx = decodeTx(Buffer.from(psbt, 'hex'));
		for (const i of tx.txIn) i.witness = [Buffer.alloc(64, 1)];
		return tx;
	}
}
class Chain extends FakeChain implements TransferChain {
	constructor(private readonly walletRef: Wallet) {
		super(walletRef);
	}
	async isAnchorUnspent(
		outPoint: OutPoint,
		pkScript: Buffer
	): Promise<boolean> {
		const source = this.walletRef.broadcasts.find((tx) =>
			txid(tx).equals(outPoint.hash)
		);
		if (!source?.txOut[outPoint.index]?.pkScript.equals(pkScript)) return false;
		return !this.walletRef.broadcasts.some((tx) =>
			tx.txIn.some(
				(input) =>
					input.prevOut.index === outPoint.index &&
					input.prevOut.hash.equals(outPoint.hash)
			)
		);
	}
	async waitForOutput(
		pkScript: Buffer
	): ReturnType<TransferChain['waitForOutput']> {
		for (const tx of this.walletRef.broadcasts) {
			const outputIndex = tx.txOut.findIndex((o) =>
				o.pkScript.equals(pkScript)
			);
			if (outputIndex >= 0)
				return { tx, outputIndex, block: await this.waitForConfirmation(tx) };
		}
		throw new Error('output not found');
	}
}
const env = async (
	activationHeight?: number,
	passive = false,
	splitTreeActivationHeight?: number
): Promise<{
	cfg: FreighterConfig;
	receiverCfg: FreighterConfig;
	freighter: Freighter;
	receiver: Freighter;
	wallet: Wallet;
	minter: Minter;
}> => {
	const wallet = new Wallet();
	const chain = new Chain(wallet);
	const keys = new TestKeys();
	const stores = memoryFreighterStores();
	const courier = new MemoryCourier();
	const cfg: FreighterConfig = {
		keyRing: keys,
		signer: keys,
		wallet,
		chain,
		stores,
		network: 'regtest',
		activationHeight,
		splitTreeActivationHeight,
		courier: () => courier
	};
	const minter = new Minter({
		keyRing: keys,
		signer: keys,
		wallet,
		chain,
		stores,
		network: 'regtest',
		activationHeight,
		splitTreeActivationHeight
	});
	await minter.queue({
		name: 'flow asset',
		type: AssetType.Normal,
		amount: 1000n
	});
	if (passive)
		await minter.queue({
			name: 'passive',
			type: AssetType.Normal,
			amount: 123n
		});
	const m = await minter.finalize({ feeRate: 1 });
	await minter.waitForConfirmation(m.batchId);
	const receiverKeys = new TestKeys(Buffer.alloc(32, 33));
	const receiverCfg = {
		...cfg,
		keyRing: receiverKeys,
		signer: receiverKeys,
		stores: memoryFreighterStores()
	};
	return {
		cfg,
		receiverCfg,
		freighter: new Freighter(cfg),
		receiver: new Freighter(receiverCfg),
		wallet,
		minter
	};
};
const address = async (
	e: Awaited<ReturnType<typeof env>>,
	amount: bigint,
	version: number = AddressVersion.V1
): Promise<TapAddress> => {
	const [a] = await e.minter.listAssets();
	return e.receiver.createAddress({
		genesis: decodeAsset(Buffer.from(a.asset, 'hex')).genesis,
		amount,
		version,
		proofCourierAddr:
			version === AddressVersion.V2
				? 'authmailbox+universerpc://localhost:10029'
				: 'universerpc://localhost:10029'
	});
};

/** Spends an anchor with a transaction no wallet store records. */
const spendExternally = (
	e: Awaited<ReturnType<typeof env>>,
	anchorOutPoint: string
): Promise<void> =>
	e.wallet.broadcast({
		version: 2,
		txIn: [
			{
				prevOut: parseOutPoint(anchorOutPoint),
				signatureScript: Buffer.alloc(0),
				witness: [],
				sequence: 0xffffffff
			}
		],
		txOut: [{ value: 1n, pkScript: Buffer.from([0x6a]) }],
		lockTime: 0
	});

/**
 * `e`'s chain lists no coin as unspent while the returned server is `late`,
 * and does not answer while it is `gone`.
 */
const lateServer = (
	e: Awaited<ReturnType<typeof env>>
): { late: boolean; gone: boolean } => {
	const server = { late: true, gone: false };
	const { chain } = e.cfg;
	const unspent = chain.isAnchorUnspent.bind(chain);
	chain.isAnchorUnspent = async (point, script): Promise<boolean> => {
		if (server.gone) throw new Error('the server is gone');
		return !server.late && unspent(point, script);
	};
	return server;
};

/** The questions about the outputs of `tx` since the call. */
const askedFor = (
	e: Awaited<ReturnType<typeof env>>,
	tx: MsgTx
): (() => number) => {
	const { chain } = e.cfg;
	const unspent = chain.isAnchorUnspent.bind(chain);
	let asked = 0;
	chain.isAnchorUnspent = async (point, script): Promise<boolean> => {
		if (point.hash.equals(txid(tx))) asked++;
		return unspent(point, script);
	};
	return (): number => asked;
};

describe('tapfreighter flows', () => {
	it('normalizes odd-y BIP86 outputs to the canonical script key accepted by tapd', () => {
		const raw = Buffer.from(
			'031b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f',
			'hex'
		);
		expect(bip86ScriptKey(raw).toString('hex')).equal(
			'028c5db7f797196d6edc4dd7df6048f4ea6b883a6af6af032342088f436543790f'
		);
	});

	for (const [activationHeight, splitTreeHeight] of [
		[undefined, undefined],
		[1, undefined],
		[1, 1]
	]) {
		it(`sends, receives, sends change, carries passive assets and burns (${
			activationHeight ?? 'no activation'
		}${splitTreeHeight ? ', V1 split trees' : ''})`, async function () {
			this.timeout(20_000);
			const e = await env(activationHeight, true, splitTreeHeight);
			const addr = await address(e, 400n);
			const sent = await e.freighter.send({ addresses: [addr], feeRate: 1 });
			expect(sent.state).to.equal(SendState.WaitTxConf);
			await e.freighter.waitForConfirmation(sent.id);
			await e.receiver.receive(addr);
			expect(
				(await e.freighter.listBalances()).map((b) => b.balance).sort()
			).deep.equal([123n, 600n]);
			expect((await e.receiver.listBalances())[0].balance).equal(400n);
			const files = await Promise.all(
				[e.freighter, e.receiver].map(async (wallet) => {
					const live = (await wallet.listAssets()).find(
						(a) => a.name === 'flow asset' && !a.spent
					)!;
					return wallet.exportProof(
						Buffer.from(live.assetId, 'hex'),
						Buffer.from(live.scriptKey, 'hex')
					);
				})
			);
			if (splitTreeHeight === undefined)
				expect(sha256(...files).toString('hex')).equal(REGTEST_FILES);
			const next = await address(e, 100n);
			const second = await e.freighter.send({ addresses: [next], feeRate: 1 });
			await e.freighter.waitForConfirmation(second.id);
			await e.receiver.receive(next);
			const balance = (await e.freighter.listBalances()).find(
				(b) => b.name === 'flow asset'
			)!;
			expect(balance.balance).equal(500n);
			const burn = await e.freighter.burn({
				assetId: Buffer.from(balance.assetId, 'hex'),
				amount: 200n,
				feeRate: 1
			});
			await e.freighter.waitForConfirmation(burn.id);
			expect(
				(await e.freighter.listBalances()).find((b) => b.name === 'flow asset')!
					.balance
			).equal(300n);
		});
	}
	it('receives a V2 fragment and spends its unique script key', async () => {
		const e = await env(1);
		const addr = await address(e, 400n, AddressVersion.V2);
		const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(p.id);
		await e.receiver.receive(addr);
		expect((await e.receiver.listBalances())[0].balance).equal(400n);
		const [a] = (await e.receiver.listAssets()).filter(
			(record) => !record.spent && !record.watchOnly
		);
		expect(a.scriptKeyTweak).to.have.length(64);
		expect(a.scriptKeyType).equal(ScriptKeyType.UniquePedersen);
		const back = await e.freighter.createAddress({
			genesis: decodeAsset(Buffer.from(a.asset, 'hex')).genesis,
			amount: 200n,
			version: AddressVersion.V2,
			proofCourierAddr: 'authmailbox+universerpc://localhost:10029'
		});
		const sent = await e.receiver.send({ addresses: [back], feeRate: 1 });
		await e.receiver.waitForConfirmation(sent.id);
		await e.freighter.receive(back);
		expect((await e.receiver.listBalances())[0].balance).equal(200n);
		expect((await e.freighter.listBalances())[0].balance).equal(800n);
	});
	for (const amount of [500n, 1500n]) {
		it(`receives an unknown group through a V2 address (${amount} across tranches)`, async () => {
			const e = await env(1);
			const courier = e.cfg.courier!('universerpc://localhost:10029');
			const minter = new Minter({
				...e.cfg,
				wallet: e.wallet,
				proofPublisher: courier
			});
			await minter.queue({
				name: 'group anchor',
				type: AssetType.Normal,
				amount: 1000n,
				newGroup: true
			});
			let m = await minter.finalize({ feeRate: 1 });
			await minter.waitForConfirmation(m.batchId);
			const group = (await minter.listAssets()).find(
				(a) => a.name === 'group anchor'
			)!;
			await minter.queue({
				name: 'group reissue',
				type: AssetType.Normal,
				amount: 1000n,
				groupKey: Buffer.from(group.groupKey!, 'hex')
			});
			m = await minter.finalize({ feeRate: 1 });
			await minter.waitForConfirmation(m.batchId);
			if (amount === 500n) {
				const burned = await e.freighter.burn({
					assetId: Buffer.from(group.assetId, 'hex'),
					amount: 1000n,
					feeRate: 1
				});
				await e.freighter.waitForConfirmation(burned.id);
			}
			const a = decodeAsset(Buffer.from(group.asset, 'hex'));
			const addr = await e.receiver.createAddress({
				genesis: a.genesis,
				groupKey: Buffer.from(group.groupKey!, 'hex'),
				amount,
				version: AddressVersion.V2,
				proofCourierAddr: 'authmailbox+universerpc://localhost:10029'
			});
			const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
			await e.freighter.waitForConfirmation(p.id);
			await e.receiver.receive(addr);
			expect(
				(await e.receiver.listBalances()).reduce(
					(sum, b) => sum + b.balance,
					0n
				)
			).equal(amount);
			expect(await e.receiverCfg.stores.assets.getGroup(group.groupKey!)).equal(
				undefined
			);
			const received = (await e.receiver.listAssets()).find(
				(record) => !record.spent && !record.watchOnly
			)!;
			const burned = await e.receiver.burn({
				assetId: Buffer.from(received.assetId, 'hex'),
				amount: 100n,
				feeRate: 1
			});
			await e.receiver.waitForConfirmation(burned.id);
		});
	}
	// Proofs of a batch come back grouped by tap commitment key, so the
	// reissuances below are stored out of seedling order.
	const layouts: [string, string[], [string, string?][]][] = [
		[
			'a group split by an ungrouped asset',
			['g'],
			[['g 1', 'g'], ['ungrouped'], ['g 2', 'g']]
		],
		[
			'two interleaved groups and an ungrouped asset',
			['g1', 'g2'],
			[
				['g1 1', 'g1'],
				['g2 1', 'g2'],
				['ungrouped'],
				['g1 2', 'g1'],
				['g2 2', 'g2']
			]
		]
	];
	for (const [label, groups, seedlings] of layouts) {
		it(`sends every asset of a batch reissuing into ${label}`, async function () {
			this.timeout(20_000);
			const e = await env(1);
			// The receiver learns each group from its published issuance.
			const minter = new Minter({
				...e.cfg,
				wallet: e.wallet,
				proofPublisher: e.cfg.courier!('universerpc://localhost:10029')
			});
			const groupKeys = new Map<string, Buffer>();
			for (const g of groups) {
				await minter.queue({
					name: g,
					type: AssetType.Normal,
					amount: 1000n,
					newGroup: true
				});
				const m = await minter.finalize({ feeRate: 1 });
				await minter.waitForConfirmation(m.batchId);
				const anchor = (await minter.listAssets()).find((a) => a.name === g)!;
				groupKeys.set(g, Buffer.from(anchor.groupKey!, 'hex'));
			}
			for (const [name, g] of seedlings)
				await minter.queue({
					name,
					type: AssetType.Normal,
					amount: 100n,
					...(g ? { groupKey: groupKeys.get(g)! } : {})
				});
			const m = await minter.finalize({ feeRate: 1 });
			await minter.waitForConfirmation(m.batchId);
			for (const [name] of seedlings) {
				const a = (await e.freighter.listAssets()).find(
					(r) => r.name === name && !r.spent
				)!;
				const addr = await e.receiver.createAddress({
					genesis: decodeAsset(Buffer.from(a.asset, 'hex')).genesis,
					...(a.groupKey ? { groupKey: Buffer.from(a.groupKey, 'hex') } : {}),
					amount: 40n,
					proofCourierAddr: 'universerpc://localhost:10029'
				});
				const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
				await e.freighter.waitForConfirmation(p.id);
				await e.receiver.receive(addr);
			}
			const balanceOf = async (f: Freighter): Promise<Record<string, bigint>> =>
				Object.fromEntries(
					(await f.listBalances())
						.filter((b) => seedlings.some(([name]) => name === b.name))
						.map((b) => [b.name, b.balance])
				);
			const names = seedlings.map(([name]) => name);
			expect(await balanceOf(e.freighter)).deep.equal(
				Object.fromEntries(names.map((n) => [n, 60n]))
			);
			expect(await balanceOf(e.receiver)).deep.equal(
				Object.fromEntries(names.map((n) => [n, 40n]))
			);
		});
	}
	it('sends assets minted to a caller script key, a caller group key, a group anchor member and a batch sibling', async function () {
		this.timeout(20_000);
		const e = await env(1);
		const minter = new Minter({
			...e.cfg,
			wallet: e.wallet,
			proofPublisher: e.cfg.courier!('universerpc://localhost:10029')
		});
		const keys = e.cfg.keyRing;
		const leafScript = Buffer.concat([
			Buffer.from([0x20]),
			Buffer.alloc(32, 9),
			Buffer.from([0xac])
		]);
		const tweak = tapLeafHash(BASE_LEAF_VERSION, leafScript);
		const raw = await keys.deriveNextKey(TAPROOT_ASSETS_KEY_FAMILY);
		const internal = await keys.deriveNextKey(301);
		await minter.queue({
			name: 'scripted',
			type: AssetType.Normal,
			amount: 100n,
			scriptKey: {
				pubKey: tweakedScriptKey(raw.pubKey, tweak),
				rawKey: raw,
				tweak
			}
		});
		await minter.queue({
			name: 'own group',
			type: AssetType.Normal,
			amount: 100n,
			newGroup: true,
			groupKeyVersion: 1,
			groupInternalKey: internal,
			groupTapscriptRoot: tweak
		});
		await minter.queue({
			name: 'member',
			type: AssetType.Normal,
			amount: 100n,
			groupAnchor: 'own group'
		});
		const m = await minter.finalize({
			feeRate: 1,
			tapscriptSibling: preimageFromLeaf(leafScript)
		});
		await minter.waitForConfirmation(m.batchId);
		const names = ['scripted', 'own group', 'member'];
		for (const name of names) {
			const a = (await e.freighter.listAssets()).find(
				(r) => r.name === name && !r.spent
			)!;
			const addr = await e.receiver.createAddress({
				genesis: decodeAsset(Buffer.from(a.asset, 'hex')).genesis,
				...(a.groupKey ? { groupKey: Buffer.from(a.groupKey, 'hex') } : {}),
				amount: 40n,
				proofCourierAddr: 'universerpc://localhost:10029'
			});
			const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
			await e.freighter.waitForConfirmation(p.id);
			await e.receiver.receive(addr);
		}
		const balances = async (f: Freighter): Promise<Record<string, bigint>> =>
			Object.fromEntries(
				(await f.listBalances())
					.filter((b) => names.includes(b.name))
					.map((b) => [b.name, b.balance])
			);
		expect(await balances(e.freighter)).deep.equal(
			Object.fromEntries(names.map((n) => [n, 60n]))
		);
		expect(await balances(e.receiver)).deep.equal(
			Object.fromEntries(names.map((n) => [n, 40n]))
		);
	});
	it('reuses a V2 address and merges its distinct outpoint balances', async () => {
		const e = await env(1);
		const addr = await address(e, 400n, AddressVersion.V2);
		let p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(p.id);
		await e.receiver.receive(addr);
		p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(p.id);
		await e.receiver.receiveNext(addr);
		expect((await e.receiver.listBalances())[0].balance).equal(800n);
		const [a] = await e.receiver.listAssets();
		const burn = await e.receiver.burn({
			assetId: Buffer.from(a.assetId, 'hex'),
			amount: 800n,
			feeRate: 1
		});
		await e.receiver.waitForConfirmation(burn.id);
		expect(await e.receiver.listBalances()).deep.equal([]);
	});
	it('sends explicit amounts to a reusable variable-amount V2 address', async () => {
		const e = await env(1);
		const addr = await address(e, 0n, AddressVersion.V2);
		let p = await e.freighter.send({
			addresses: [addr],
			amounts: [400n],
			feeRate: 1
		});
		await e.freighter.waitForConfirmation(p.id);
		await e.receiver.receive(addr);
		p = await e.freighter.send({
			addresses: [addr],
			amounts: [200n],
			feeRate: 1
		});
		await e.freighter.waitForConfirmation(p.id);
		await e.receiver.receiveNext(addr);
		expect((await e.receiver.listBalances())[0].balance).equal(600n);
	});
	it('does not resurrect a received asset spent before mailbox acknowledgment retries', async () => {
		const e = await env(1);
		const addr = await address(e, 400n, AddressVersion.V2);
		const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(p.id);
		const courier = e.cfg.courier!('authmailbox+universerpc://localhost:10029');
		const ack = courier.acknowledgeAddress!.bind(courier);
		let stopped = false;
		courier.acknowledgeAddress = async (a, proofs): Promise<void> => {
			if (!stopped) {
				stopped = true;
				throw new Error('stopped before acknowledgment');
			}
			await ack(a, proofs);
		};
		try {
			await e.receiver.receive(addr);
		} catch {}
		expect(stopped).equal(true);
		const [a] = await e.receiver.listAssets();
		const burned = await e.receiver.burn({
			assetId: Buffer.from(a.assetId, 'hex'),
			amount: 400n,
			feeRate: 1
		});
		await e.receiver.waitForConfirmation(burned.id);
		await new Freighter(e.receiverCfg).receive(addr);
		expect(await e.receiver.listBalances()).deep.equal([]);
	});
	it('records a script key type on every asset it mints, sends, receives and imports', async () => {
		const e = await env(1);
		const addr = await address(e, 1000n);
		const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(p.id);
		await e.receiver.receive(addr);
		const [received] = await e.receiver.listAssets();
		const burned = await e.receiver.burn({
			assetId: Buffer.from(received.assetId, 'hex'),
			amount: 400n,
			feeRate: 1
		});
		await e.receiver.waitForConfirmation(burned.id);
		const watcher = new Freighter({
			...e.receiverCfg,
			stores: memoryFreighterStores()
		});
		await watcher.importProof(
			await e.receiver.exportProof(
				Buffer.from(received.assetId, 'hex'),
				Buffer.from(received.scriptKey, 'hex'),
				received.anchorOutPoint
			)
		);
		const types = (rs: OwnedAssetRecord[]): (number | undefined)[] =>
			rs.map((a) => a.scriptKeyType).sort();
		const T = ScriptKeyType;
		// The receiver's output, watch-only here, the mint and the
		// full-value send's tombstone.
		expect(types(await e.freighter.listAssets())).deep.equal([
			T.Unknown,
			T.Bip86,
			T.Tombstone
		]);
		// The receipt, the burn and the change.
		expect(types(await e.receiver.listAssets())).deep.equal([
			T.Bip86,
			T.Bip86,
			T.Burn
		]);
		// Watch-only, so the derivation is unknown.
		expect(types(await watcher.listAssets())).deep.equal([T.Unknown]);
		expect(
			await queryAssets(e.receiverCfg.stores.assets, {
				scriptKeyType: T.Burn
			})
		).to.have.length(1);
	});
	it('keeps a Channel script key type across a passive move and a reimport', async () => {
		const e = await env(1, true);
		const passiveRecord = async (): Promise<OwnedAssetRecord> =>
			(await e.freighter.listAssets()).find(
				(a) => a.name === 'passive' && !a.spent
			)!;
		await e.cfg.stores.assets.putAsset({
			...(await passiveRecord()),
			scriptKeyType: ScriptKeyType.Channel
		});
		const addr = await address(e, 1000n);
		const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(p.id);
		const moved = await passiveRecord();
		expect(moved.scriptKeyType).equal(ScriptKeyType.Channel);
		const reimported = await e.freighter.importProof(
			await e.freighter.exportProof(
				Buffer.from(moved.assetId, 'hex'),
				Buffer.from(moved.scriptKey, 'hex'),
				moved.anchorOutPoint
			)
		);
		expect(reimported.scriptKeyType).equal(ScriptKeyType.Channel);
	});
	it('keeps a tombstone when moving a passive asset after a full send', async () => {
		const e = await env(1, true);
		const addr = await address(e, 1000n);
		const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(p.id);
		const passive = (await e.freighter.listAssets()).find(
			(a) => a.name === 'passive' && !a.spent
		)!;
		const dest = await e.receiver.createAddress({
			genesis: decodeAsset(Buffer.from(passive.asset, 'hex')).genesis,
			amount: 123n,
			proofCourierAddr: 'universerpc://localhost:10029'
		});
		const moved = await e.freighter.send({ addresses: [dest], feeRate: 1 });
		await e.freighter.waitForConfirmation(moved.id);
		await e.receiver.receive(dest);
		expect(
			(await e.receiver.listBalances()).find((b) => b.name === 'passive')!
				.balance
		).equal(123n);
	});
	it('reserves persisted selections before another parcel can select them', async () => {
		const e = await env();
		const addr = await address(e, 400n);
		const first = await e.freighter.queueSend({
			addresses: [addr],
			feeRate: 1
		});
		await e.freighter.advance(first.id, SendState.VirtualSign);
		const second = new Freighter(e.cfg);
		const p = await second.queueSend({ addresses: [addr], feeRate: 1 });
		let rejected = false;
		try {
			await second.advance(p.id);
		} catch {
			rejected = true;
		}
		expect(rejected).equal(true);
		await e.freighter.advance(first.id);
		expect(e.wallet.transferFunds).equal(1);
	});
	it('an atomic reservation cannot resurrect a spent input', async () => {
		const e = await env();
		const addr = await address(e, 400n);
		const p = await e.freighter.queueSend({ addresses: [addr], feeRate: 1 });
		const selected = await e.freighter.advance(p.id, SendState.VirtualSign);
		const input = selected.inputs![0];
		await e.cfg.stores.assets.putAsset({ ...input, spent: true });
		let rejected = false;
		try {
			await e.freighter.advance(p.id);
		} catch {
			rejected = true;
		}
		expect(rejected).equal(true);
		expect((await e.cfg.stores.assets.listAssets())[0].spent).equal(true);
		expect(e.wallet.transferFunds).equal(0);
	});
	// Serialized selection fails the loser at selection, so it never stores
	// inputs. Unserialized, both select the same inputs and the loser fails
	// only when it tries to reserve them.
	const raceSends = async (
		e: Awaited<ReturnType<typeof env>>,
		a: Freighter,
		b: Freighter
	): Promise<void> => {
		const addr = await address(e, 700n);
		const outcomes = await Promise.allSettled([
			a.send({ addresses: [addr], feeRate: 1 }),
			b.send({ addresses: [addr], feeRate: 1 })
		]);
		expect(outcomes.filter((o) => o.status === 'fulfilled')).length(1);
		const [lost] = outcomes.filter(
			(o): o is PromiseRejectedResult => o.status === 'rejected'
		);
		expect(
			isTapError(lost.reason, TapfreighterErrorCode.ReservationConflict),
			String(lost.reason)
		).equal(true);
		expect(e.wallet.transferFunds).equal(1);
		const loser = (await e.cfg.stores.parcels.listParcels()).find(
			(p) => p.state === SendState.Cancelled
		)!;
		expect(loser.inputs).equal(undefined);
	};
	it('serializes competing sends on one coordinator', async () => {
		const e = await env();
		await raceSends(e, e.freighter, e.freighter);
	});
	it('serializes competing sends across coordinators sharing one store', async () => {
		const e = await env();
		await raceSends(e, e.freighter, new Freighter({ ...e.cfg }));
	});
	it('serializes competing sends across store objects that share a host lock', async () => {
		const e = await env();
		const { lock, scopes } = hostLock();
		const freighter = (): Freighter =>
			new Freighter({ ...e.cfg, stores: { ...e.cfg.stores }, lock });
		await raceSends(e, freighter(), freighter());
		expect(scopes).include('wallet');
		expect(scopes.some((s) => s.startsWith('send:'))).equal(true);
	});
	it('rebroadcasts the saved transaction after an uncertain broadcast failure', async () => {
		const e = await env();
		const addr = await address(e, 400n);
		const base = e.wallet.broadcast.bind(e.wallet);
		let failed = false;
		e.wallet.broadcast = async (tx): Promise<void> => {
			await base(tx);
			if (!failed) {
				failed = true;
				throw new Error('connection lost after broadcast');
			}
		};
		const p = await e.freighter.queueSend({ addresses: [addr], feeRate: 1 });
		try {
			await e.freighter.advance(p.id);
		} catch {}
		await new Freighter(e.cfg).resume();
		expect(e.wallet.transferFunds).equal(1);
		expect(e.wallet.transferSigns).equal(1);
		expect(e.wallet.broadcastTxids().size).equal(2);
	});
	it('rejects a proof offered as owned with the wrong public derivation', async () => {
		const e = await env();
		const [a] = await e.minter.listAssets();
		const bytes = await e.freighter.exportProof(
			Buffer.from(a.assetId, 'hex'),
			Buffer.from(a.scriptKey, 'hex')
		);
		const scriptKey = await e.receiverCfg.keyRing.deriveNextKey(212);
		const anchorKey = await e.receiverCfg.keyRing.deriveNextKey(212);
		let rejected = false;
		try {
			await e.receiver.importProof(bytes, { scriptKey, anchorKey });
		} catch {
			rejected = true;
		}
		expect(rejected).equal(true);
		expect(await e.receiver.listAssets()).deep.equal([]);
	});
	it('rejects corrupt proof imports without storing anything', async () => {
		const e = await env();
		const [a] = await e.minter.listAssets();
		const bytes = await e.freighter.exportProof(
			Buffer.from(a.assetId, 'hex'),
			Buffer.from(a.scriptKey, 'hex'),
			a.anchorOutPoint
		);
		bytes[bytes.length - 1] ^= 1;
		let rejected = false;
		try {
			await e.receiver.importProof(bytes);
		} catch {
			rejected = true;
		}
		expect(rejected).equal(true);
		expect(await e.receiver.listAssets()).deep.equal([]);
	});
	it('rejects a proof whose hash chain is valid but commitment is invalid without writes', async () => {
		const e = await env();
		const [a] = await e.minter.listAssets();
		const original = decodeFile(
			await e.freighter.exportProof(
				Buffer.from(a.assetId, 'hex'),
				Buffer.from(a.scriptKey, 'hex')
			)
		);
		const proof = fileLastProof(original);
		proof.asset.amount += 1n;
		const invalid = encodeFile(newFile(original.version, [proof]));
		let rejected = false;
		try {
			await e.receiver.importProof(invalid);
		} catch {
			rejected = true;
		}
		expect(rejected).equal(true);
		expect(await e.receiver.listAssets()).deep.equal([]);
	});
	it('retries mint publication without resurrecting assets spent after confirmation', async () => {
		const e = await env();
		let publications = 0;
		const minter = new Minter({
			...e.cfg,
			wallet: e.wallet,
			proofPublisher: {
				deliverProof: async (): Promise<void> => {
					if (++publications === 1) throw new Error('courier unavailable');
				}
			}
		});
		await minter.queue({
			name: 'published',
			type: AssetType.Normal,
			amount: 200n
		});
		const mint = await minter.finalize({ feeRate: 1 });
		try {
			await minter.waitForConfirmation(mint.batchId);
		} catch {}
		const a = (await minter.listAssets()).find((r) => r.name === 'published')!;
		const burn = await e.freighter.burn({
			assetId: Buffer.from(a.assetId, 'hex'),
			amount: 100n,
			feeRate: 1
		});
		await e.freighter.waitForConfirmation(burn.id);
		await minter.resume();
		expect(publications).equal(2);
		expect(
			(await e.freighter.listBalances()).find((b) => b.name === 'published')!
				.balance
		).equal(100n);
	});
	it('spends a restored proof whose internal key uses the opposite compressed parity', async () => {
		const e = await env();
		const [a] = await e.minter.listAssets();
		const original = decodeFile(
			await e.freighter.exportProof(
				Buffer.from(a.assetId, 'hex'),
				Buffer.from(a.scriptKey, 'hex')
			)
		);
		const proof = fileLastProof(original);
		proof.inclusionProof.internalKey[0] ^= 1;
		const restored = new Freighter({
			...e.cfg,
			stores: memoryFreighterStores()
		});
		await restored.importProof(encodeFile(newFile(original.version, [proof])), {
			scriptKey: keyFromRecord(a.scriptKeyDescriptor!),
			anchorKey: keyFromRecord(a.anchorKeyDescriptor!)
		});
		const burn = await restored.burn({
			assetId: Buffer.from(a.assetId, 'hex'),
			amount: 1000n,
			feeRate: 1
		});
		await restored.waitForConfirmation(burn.id);
		expect(await restored.listBalances()).deep.equal([]);
	});
	it('archives a historical proof as spent when restoring into fresh stores', async () => {
		const e = await env();
		const [a] = await e.minter.listAssets();
		const bytes = await e.freighter.exportProof(
			Buffer.from(a.assetId, 'hex'),
			Buffer.from(a.scriptKey, 'hex')
		);
		const burn = await e.freighter.burn({
			assetId: Buffer.from(a.assetId, 'hex'),
			amount: 1000n,
			feeRate: 1
		});
		await e.freighter.waitForConfirmation(burn.id);
		const restored = new Freighter({
			...e.cfg,
			stores: memoryFreighterStores()
		});
		const imported = await restored.importProof(bytes, {
			scriptKey: keyFromRecord(a.scriptKeyDescriptor!),
			anchorKey: keyFromRecord(a.anchorKeyDescriptor!)
		});
		expect(imported.spent).equal(true);
		expect(await restored.listBalances()).deep.equal([]);
		expect(
			(
				await restored.exportProof(
					Buffer.from(a.assetId, 'hex'),
					Buffer.from(a.scriptKey, 'hex'),
					a.anchorOutPoint
				)
			).equals(bytes)
		).equal(true);
	});
	describe('an import that marks a spent anchor, for units that just came back', () => {
		const mark = { markSpentExternally: true };
		const own = (a: OwnedAssetRecord): Ownership => ({
			scriptKey: keyFromRecord(a.scriptKeyDescriptor!),
			anchorKey: keyFromRecord(a.anchorKeyDescriptor!)
		});
		const fileOf = (f: Freighter, a: OwnedAssetRecord): Promise<Buffer> =>
			f.exportProof(
				Buffer.from(a.assetId, 'hex'),
				Buffer.from(a.scriptKey, 'hex'),
				a.anchorOutPoint
			);
		/** `e`'s keys over empty stores, and its chain, which is late. */
		const empty = (
			e: Awaited<ReturnType<typeof env>>
		): {
			freighter: Freighter;
			stores: FreighterStores;
			chain: { late: boolean };
			protectedAnchors: string[];
		} => {
			const protectedAnchors: string[] = [];
			const stores = memoryFreighterStores();
			e.cfg.wallet.protectAnchor = async (point): Promise<void> => {
				protectedAnchors.push(point);
			};
			return {
				freighter: new Freighter({ ...e.cfg, stores }),
				stores,
				chain: lateServer(e),
				protectedAnchors
			};
		};

		it('hides the units while the chain does not list their coin, and reconcile() brings them back once it does', async () => {
			const e = await env();
			const [a] = await e.minter.listAssets();
			const bytes = await fileOf(e.freighter, a);
			const { freighter, chain, protectedAnchors } = empty(e);
			const imported = await freighter.importProof(bytes, own(a), [], mark);
			expect(imported.spent).equal(false);
			expect(imported.spentExternally).equal(true);
			expect(protectedAnchors).deep.equal([a.anchorOutPoint]);
			expect(await freighter.reconcile()).deep.equal([]);
			expect(await freighter.listBalances()).deep.equal([]);
			chain.late = false;
			expect(
				(await freighter.reconcile()).map((r) => r.spentExternally)
			).deep.equal([undefined]);
			expect((await freighter.listBalances()).map((b) => b.balance)).deep.equal(
				[1000n]
			);
		});

		it('keeps the units out of a send until the chain lists their coin', async () => {
			const e = await env();
			const [a] = await e.minter.listAssets();
			const addr = await address(e, 100n);
			const bytes = await fileOf(e.freighter, a);
			const { freighter, chain } = empty(e);
			await freighter.importProof(bytes, own(a), [], mark);
			let code = '';
			try {
				await freighter.send({ addresses: [addr], feeRate: 1 });
			} catch (error) {
				code = (error as { code: string }).code;
			}
			expect(code).equal(TapfreighterErrorCode.InsufficientBalance);
			expect(e.wallet.transferFunds).equal(0);
			chain.late = false;
			const sent = await freighter.send({ addresses: [addr], feeRate: 1 });
			await freighter.waitForConfirmation(sent.id);
			expect((await freighter.listBalances()).map((b) => b.balance)).deep.equal(
				[900n]
			);
		});

		it('writes what the chain says at each import, and an import that is not told to leaves the mark', async () => {
			const e = await env();
			const [a] = await e.minter.listAssets();
			const bytes = await fileOf(e.freighter, a);
			const { freighter, chain } = empty(e);
			const marked = async (): Promise<[boolean, boolean]> => {
				const [r] = await freighter.listAssets();
				return [!!r.spent, !!r.spentExternally];
			};
			for (const late of [false, true, false, true]) {
				chain.late = late;
				await freighter.importProof(bytes, own(a), [], mark);
				expect(await marked()).deep.equal([false, late]);
			}
			chain.late = false;
			await freighter.importProof(bytes, own(a));
			expect(await marked()).deep.equal([false, true]);
		});

		it('leaves a burn and a tombstone spent, whatever the chain says', async () => {
			const e = await env(1);
			const [a] = await e.minter.listAssets();
			const burn = await e.freighter.burn({
				assetId: Buffer.from(a.assetId, 'hex'),
				amount: 400n,
				feeRate: 1
			});
			await e.freighter.waitForConfirmation(burn.id);
			const sent = await e.freighter.send({
				addresses: [await address(e, 600n)],
				feeRate: 1
			});
			await e.freighter.waitForConfirmation(sent.id);
			const never = (await e.freighter.listAssets()).filter(
				(r) =>
					r.scriptKeyType === ScriptKeyType.Burn ||
					r.scriptKeyType === ScriptKeyType.Tombstone
			);
			expect(never).length(2);
			const { chain } = empty(e);
			for (const late of [true, false])
				for (const r of never) {
					chain.late = late;
					const imported = await new Freighter({
						...e.cfg,
						stores: memoryFreighterStores()
					}).importProof(await fileOf(e.freighter, r), undefined, [], mark);
					expect(imported.spent).equal(true);
					expect(imported.spentExternally).equal(undefined);
				}
		});

		it('leaves a record that is spent already', async () => {
			const e = await env();
			const [a] = await e.minter.listAssets();
			const bytes = await fileOf(e.freighter, a);
			const { freighter, chain } = empty(e);
			await freighter.importProof(bytes, own(a));
			for (const late of [true, false]) {
				chain.late = late;
				const imported = await freighter.importProof(bytes, own(a), [], mark);
				for (const r of [imported, ...(await freighter.listAssets())]) {
					expect(r.spent).equal(true);
					expect(r.spentExternally).equal(undefined);
				}
			}
		});

		it('leaves a reserved record to whoever reserved it, marked or not', async () => {
			for (const late of [false, true]) {
				const e = await env();
				const [a] = await e.minter.listAssets();
				const bytes = await fileOf(e.freighter, a);
				const { freighter, stores, chain, protectedAnchors } = empty(e);
				chain.late = late;
				const held = await freighter.importProof(bytes, own(a), [], mark);
				expect(await stores.assets.reserveAssets!('send:one', [held])).equal(
					true
				);
				protectedAnchors.length = 0;
				chain.late = !late;
				await freighter.importProof(bytes, own(a), [], mark);
				const [kept] = await freighter.listAssets();
				expect(kept.reservedBy).equal('send:one');
				expect(kept.spent).equal(false);
				expect(!!kept.spentExternally).equal(late);
				// The holder is spending a coin that the chain no longer lists.
				expect(protectedAnchors).deep.equal(late ? [a.anchorOutPoint] : []);
				await stores.assets.releaseAssets!('send:one');
				await freighter.importProof(bytes, own(a), [], mark);
				expect(!!(await freighter.listAssets())[0].spentExternally).equal(
					!late
				);
			}
		});
	});
	describe('a receive whose coin the chain does not list as unspent', () => {
		/** 250 units on the chain for an address of `e`'s receiver. */
		const paid = async (
			version?: number
		): Promise<{ e: Awaited<ReturnType<typeof env>>; addr: TapAddress }> => {
			const e = await env();
			const addr = await address(e, 250n, version);
			const sent = await e.freighter.send({ addresses: [addr], feeRate: 1 });
			await e.freighter.waitForConfirmation(sent.id);
			return { e, addr };
		};
		const shown = async (f: Freighter): Promise<bigint[]> =>
			(await f.listBalances()).map((b) => b.balance);

		for (const version of [AddressVersion.V1, AddressVersion.V2])
			it(`is complete with its units hidden, and reconcile() brings them back once the chain lists it (V${version})`, async () => {
				const { e, addr } = await paid(version);
				const server = lateServer(e);
				expect((await e.receiver.receive(addr)).state).equal(
					ReceiveState.Complete
				);
				expect(await shown(e.receiver)).deep.equal([]);
				// Started again: nothing is left to receive, so only this asks again.
				const again = new Freighter(e.receiverCfg);
				expect(await again.resumeReceives()).deep.equal([]);
				expect(await again.reconcile()).deep.equal([]);
				expect(await shown(again)).deep.equal([]);
				server.late = false;
				await again.reconcile();
				expect(await shown(again)).deep.equal([250n]);
			});

		it('is not complete when the server fails at the read, and the next try imports it', async () => {
			const { e, addr } = await paid();
			const server = lateServer(e);
			server.gone = true;
			let said = '';
			try {
				await e.receiver.receive(addr);
			} catch (error) {
				said = (error as Error).message;
			}
			expect(said).equal('the server is gone');
			expect(await e.receiver.listAssets()).deep.equal([]);
			server.gone = server.late = false;
			const again = new Freighter(e.receiverCfg);
			expect((await again.resumeReceives()).map((o) => o.state)).deep.equal([
				ReceiveState.Complete
			]);
			expect(await shown(again)).deep.equal([250n]);
		});

		for (const [name, before, after] of [
			['late, then not', true, false],
			['in time, then late', false, true]
		] as const)
			it(`follows the last answer when the process ended between the import and its record: ${name}`, async () => {
				const { e, addr } = await paid();
				const server = lateServer(e);
				server.late = before;
				const { stores } = e.receiverCfg;
				const receives: ReceiveStore = {
					getReceive: (id) => stores.receives.getReceive(id),
					listReceives: () => stores.receives.listReceives(),
					putReceive: async (r: ReceiveRecord): Promise<void> => {
						if (r.state === ReceiveState.Complete) throw new Error('stop');
						await stores.receives.putReceive(r);
					}
				};
				try {
					await new Freighter({
						...e.receiverCfg,
						stores: { ...stores, receives }
					}).receive(addr);
				} catch {}
				expect(await e.receiver.listAssets()).length(1);
				server.late = after;
				const again = new Freighter(e.receiverCfg);
				expect((await again.resumeReceives()).map((o) => o.state)).deep.equal([
					ReceiveState.Complete
				]);
				expect(await shown(again)).deep.equal(after ? [] : [250n]);
				server.late = false;
				await again.reconcile();
				expect(await shown(again)).deep.equal([250n]);
			});

		it('stays hidden when another copy of the wallet spent its coin', async () => {
			const { e, addr } = await paid();
			const { locator } = await e.receiver.receive(addr, ReceiveState.Located);
			await spendExternally(e, locator!.anchorOutPoint);
			expect((await e.receiver.receive(addr)).state).equal(
				ReceiveState.Complete
			);
			expect(await e.receiver.listAssets()).length(1);
			expect(await shown(e.receiver)).deep.equal([]);
			await e.receiver.reconcile();
			expect(await shown(e.receiver)).deep.equal([]);
		});

		it('is stored as any import stores it when the chain lists its coin at once', async () => {
			const { e, addr } = await paid();
			const r = await e.receiver.receive(addr);
			const held = await e.receiver.listAssets();
			const plain = new Freighter({
				...e.receiverCfg,
				stores: memoryFreighterStores()
			});
			await plain.importProof(Buffer.from(r.file!, 'hex'), {
				scriptKey: keyFromRecord(r.scriptKey),
				anchorKey: keyFromRecord(r.anchorKey)
			});
			expect(held).deep.equal(await plain.listAssets());
			expect(await shown(e.receiver)).deep.equal([250n]);
			expect(await e.receiver.reconcile()).deep.equal([]);
		});
	});
	it('marks an anchor spent by an external transaction and selects nothing from it', async () => {
		const e = await env();
		const [a] = await e.minter.listAssets();
		await spendExternally(e, a.anchorOutPoint);
		const addr = await address(e, 100n);
		for (let attempt = 0; attempt < 2; attempt++) {
			let code = '';
			try {
				await e.freighter.send({ addresses: [addr], feeRate: 1 });
			} catch (error) {
				code = (error as { code: string }).code;
			}
			expect(code).equal(TapfreighterErrorCode.InsufficientBalance);
		}
		expect(e.wallet.transferFunds).equal(0);
		const [record] = await e.freighter.listAssets();
		expect(record.spent).not.equal(true);
		expect(record.spentExternally).equal(true);
		expect(await e.freighter.listBalances()).deep.equal([]);
	});
	it('unmarks an anchor once its external spend leaves the mempool', async () => {
		const e = await env();
		const [a] = await e.minter.listAssets();
		const balance = [{ ...(await e.freighter.listBalances())[0] }];
		await spendExternally(e, a.anchorOutPoint);
		expect(
			(await e.freighter.reconcile()).map((r) => r.spentExternally)
		).deep.equal([true]);
		expect(await e.freighter.listBalances()).deep.equal([]);
		// Eviction of the external spend.
		e.wallet.broadcasts.pop();
		expect(
			(await e.freighter.reconcile()).map((r) => r.spentExternally)
		).deep.equal([undefined]);
		expect(await e.freighter.listBalances()).deep.equal(balance);
		// A send finds the anchor live again without reconcile().
		await spendExternally(e, a.anchorOutPoint);
		const addr = await address(e, 100n);
		let code = '';
		try {
			await e.freighter.send({ addresses: [addr], feeRate: 1 });
		} catch (error) {
			code = (error as { code: string }).code;
		}
		expect(code).equal(TapfreighterErrorCode.InsufficientBalance);
		e.wallet.broadcasts.pop();
		const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(p.id);
		const input = (await e.freighter.listAssets()).find(
			(r) => r.anchorOutPoint === a.anchorOutPoint
		)!;
		expect(input.spent).equal(true);
		expect(input.spentExternally).equal(undefined);
	});
	it('skips an externally spent anchor and sends from the live ones', async function () {
		this.timeout(20_000);
		const e = await env();
		for (const amount of [100n, 200n, 300n]) {
			const addr = await address(e, amount);
			const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
			await e.freighter.waitForConfirmation(p.id);
			await e.receiver.receive(addr);
		}
		const held = (await e.receiver.listAssets()).filter((r) => !r.spent);
		expect(held.map((r) => r.amount)).deep.equal(['100', '200', '300']);
		await spendExternally(e, held[0].anchorOutPoint);
		// The recorded balance still includes the dead 100 until a send or
		// reconcile() finds it.
		expect((await e.receiver.listBalances())[0].balance).equal(600n);
		const [mine] = await e.minter.listAssets();
		const back = (amount: bigint): Promise<TapAddress> =>
			e.freighter.createAddress({
				genesis: decodeAsset(Buffer.from(mine.asset, 'hex')).genesis,
				amount,
				proofCourierAddr: 'universerpc://localhost:10029'
			});
		// 550 is covered only if the spent anchor is counted.
		let code = '';
		try {
			await e.receiver.send({ addresses: [await back(550n)], feeRate: 1 });
		} catch (error) {
			code = (error as { code: string }).code;
		}
		expect(code).equal(TapfreighterErrorCode.InsufficientBalance);
		expect((await e.receiver.listBalances())[0].balance).equal(500n);
		const p = await e.receiver.send({
			addresses: [await back(400n)],
			feeRate: 1
		});
		await e.receiver.waitForConfirmation(p.id);
		expect((await e.receiver.listBalances())[0].balance).equal(100n);
		const dead = (await e.receiver.listAssets()).find(
			(r) => r.anchorOutPoint === held[0].anchorOutPoint
		)!;
		expect(dead.spent).not.equal(true);
		expect(dead.spentExternally).equal(true);
		const spent = (await e.receiver.listAssets()).filter(
			(r) => r.spent && !r.spentExternally
		);
		expect(spent.map((r) => r.anchorOutPoint).sort()).deep.equal(
			[held[1].anchorOutPoint, held[2].anchorOutPoint].sort()
		);
	});
	it('reconciles externally spent anchors and leaves those of a pending send alone', async () => {
		const e = await env();
		const addr = await address(e, 400n);
		const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		expect(p.state).equal(SendState.WaitTxConf);
		// The pending send's own transaction spends its input anchor.
		expect(await e.freighter.reconcile()).deep.equal([]);
		expect((await e.freighter.listAssets()).some((r) => r.spent)).equal(false);
		await e.freighter.waitForConfirmation(p.id);
		const [change] = (await e.freighter.listAssets()).filter(
			(r) => !r.spent && !r.watchOnly
		);
		expect(await e.freighter.reconcile()).deep.equal([]);
		await spendExternally(e, change.anchorOutPoint);
		const marked = await e.freighter.reconcile();
		expect(marked.map((r) => r.anchorOutPoint)).deep.equal([
			change.anchorOutPoint
		]);
		expect(marked[0].spentExternally).equal(true);
		expect(await e.freighter.listBalances()).deep.equal([]);
		expect(await e.freighter.reconcile()).deep.equal([]);
	});
	for (const kind of ['memory', 'key-value'] as const)
		it(`keeps a record a host quarantined over a proof of a block that left the chain out of reconcile and of a send's selection until its proof is moved, and still unmarks an anchor whose external spend left the mempool (${kind} stores, #240)`, async function () {
			this.timeout(30_000);
			const e = await env();
			const chain = e.cfg.chain as Chain;
			const stores =
				kind === 'memory'
					? memoryFreighterStores()
					: keyValueStores(memoryKeyValueBackend()).stores;
			const receiver = new Freighter({ ...e.receiverCfg, stores });
			const [mine] = await e.minter.listAssets();
			const genesis = decodeAsset(Buffer.from(mine.asset, 'hex')).genesis;
			const to = (f: Freighter, amount: bigint): Promise<TapAddress> =>
				f.createAddress({
					genesis,
					amount,
					proofCourierAddr: 'universerpc://localhost:10029'
				});
			const sent: MsgTx[] = [];
			for (const amount of [100n, 200n, 300n]) {
				const addr = await to(receiver, amount);
				const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
				const done = await e.freighter.waitForConfirmation(p.id);
				sent.push(decodeTx(Buffer.from(done.signedTx!, 'hex')));
				await receiver.receive(addr);
			}
			const held = (await receiver.listAssets()).filter((r) => !r.spent);
			expect(held.map((r) => r.amount)).deep.equal(['100', '200', '300']);
			const [stale, evicted] = held;
			const balance = async (): Promise<bigint> =>
				(await receiver.listBalances())[0]?.balance ?? 0n;
			const record = async (
				r: OwnedAssetRecord
			): Promise<OwnedAssetRecord | undefined> =>
				(await receiver.listAssets()).find(
					(x) => x.anchorOutPoint === r.anchorOutPoint
				);
			// Buried past the safe depth and read once, so the wallet's own
			// verified copy of each file is no longer checked against headers.
			chain.mine(6);
			expect(await receiver.reconcile()).deep.equal([]);
			// The first payment's block is replaced by another holding the same
			// transaction, and a host quarantines the record its proof names.
			chain.replace(sent[0]);
			expect(await stores.suspendAssetOutputs!([stale])).equal(true);
			expect(await balance()).equal(500n);
			// An external spend of the second payment's anchor is marked.
			await spendExternally(e, evicted.anchorOutPoint);
			expect(
				(await receiver.reconcile()).map((r) => [
					r.anchorOutPoint,
					r.spentExternally
				])
			).deep.equal([[evicted.anchorOutPoint, true]]);
			expect(await balance()).equal(300n);
			// The spend leaves the mempool: that mark comes off, the quarantine
			// over the moved block stays.
			e.wallet.broadcasts.pop();
			expect(
				(await receiver.reconcile()).map((r) => [
					r.anchorOutPoint,
					r.spentExternally
				])
			).deep.equal([[evicted.anchorOutPoint, undefined]]);
			expect((await record(stale))!.spentExternally).equal(true);
			expect(await balance()).equal(500n);
			expect(await receiver.reconcile()).deep.equal([]);
			// A send that needs the quarantined units does not select them.
			let code = '';
			try {
				await receiver.send({
					addresses: [await to(e.freighter, 550n)],
					feeRate: 1
				});
			} catch (error) {
				code = (error as { code: string }).code;
			}
			expect(code).equal(TapfreighterErrorCode.InsufficientBalance);
			expect((await record(stale))!.spentExternally).equal(true);
			// One that names its anchor is refused for that reason, not as spent.
			let named: unknown;
			try {
				await receiver.send({
					addresses: [await to(e.freighter, 50n)],
					feeRate: 1,
					selection: { inputs: [stale.anchorOutPoint] }
				});
			} catch (error) {
				named = error;
			}
			expect((named as { code: string }).code).equal(
				TapfreighterErrorCode.InputUnavailable
			);
			expect((named as Error).message).include(
				'its proof names a block the chain does not confirm'
			);
			expect((await record(stale))!.spentExternally).equal(true);
			// A named anchor that is spent outside the wallet keeps its own reason.
			await spendExternally(e, evicted.anchorOutPoint);
			let spent: unknown;
			try {
				await receiver.send({
					addresses: [await to(e.freighter, 50n)],
					feeRate: 1,
					selection: { inputs: [evicted.anchorOutPoint] }
				});
			} catch (error) {
				spent = error;
			}
			expect((spent as { code: string }).code).equal(
				TapfreighterErrorCode.InputUnavailable
			);
			expect((spent as Error).message).include('anchor spent on chain');
			e.wallet.broadcasts.pop();
			expect(
				(await receiver.reconcile()).map((r) => [
					r.anchorOutPoint,
					r.spentExternally
				])
			).deep.equal([[evicted.anchorOutPoint, undefined]]);
			// Once the reorg watcher moves its proof to the active block, the
			// record's mark comes off as any other's.
			expect(
				(await receiver.repairProof(stale)).map((r) => r.error)
			).deep.equal([undefined]);
			expect(
				(await receiver.reconcile()).map((r) => [
					r.anchorOutPoint,
					r.spentExternally
				])
			).deep.equal([[stale.anchorOutPoint, undefined]]);
			expect(await balance()).equal(600n);
		});
	it("keeps the mark of a quarantined record whose proof names a block that left the chain when another record at its anchor comes back, and a restarted wallet's reconcile does not fail on it (#240)", async function () {
		this.timeout(30_000);
		const e = await env(undefined, true);
		const chain = e.cfg.chain as Chain;
		const p = await e.freighter.waitForConfirmation(
			(
				await e.freighter.send({
					addresses: [await address(e, 400n)],
					feeRate: 1
				})
			).id
		);
		// The change anchor holds the sent asset's change and the passive asset.
		const at = (await e.freighter.listAssets()).filter(
			(r) => !r.spent && !r.watchOnly
		);
		expect(at.map((r) => r.amount).sort()).deep.equal(['123', '600']);
		expect(new Set(at.map((r) => r.anchorOutPoint)).size).equal(1);
		chain.mine(6);
		expect(await e.freighter.reconcile()).deep.equal([]);
		// The block is replaced and a host quarantines both records; then
		// only the first one's proof is moved to the block that holds it now.
		chain.replace(decodeTx(Buffer.from(p.signedTx!, 'hex')));
		expect(await e.cfg.stores.suspendAssetOutputs!(at)).equal(true);
		// A restarted wallet, which holds no verified copy of either file,
		// reads neither.
		expect(await new Freighter(e.cfg).reconcile()).deep.equal([]);
		const [moved, left] = at;
		const file = decodeFile(
			(await e.cfg.stores.proofs.getProofFile(
				moved.assetId,
				moved.scriptKey,
				moved.anchorOutPoint
			))!
		);
		// Without an answer about a block it says so, and moves nothing.
		const { verifyHeader, waitForConfirmation } = chain;
		for (const silent of ['verifyHeader', 'waitForConfirmation'] as const) {
			const error = new TapError(TapgardenErrorCode.ChainNoAnswer, 'away');
			chain[silent] = (): Promise<never> => Promise.reject(error);
			const before = encodeFile(file);
			await refreshChainInclusion(chain, { files: [file] }).then(
				() => expect.fail('answered'),
				(x: unknown) => expect(x).equal(error)
			);
			expect(encodeFile(file).equals(before)).equal(true);
			Object.assign(chain, { verifyHeader, waitForConfirmation });
		}
		expect(await refreshChainInclusion(chain, { files: [file] })).equal(true);
		await e.cfg.stores.proofs.putProofFile(
			moved.assetId,
			moved.scriptKey,
			encodeFile(file),
			moved.anchorOutPoint
		);
		const marks = async (f: Freighter): Promise<unknown[]> =>
			(await f.listAssets())
				.filter((r) => r.anchorOutPoint === moved.anchorOutPoint)
				.map((r) => [r.amount, r.spentExternally])
				.sort();
		const restarted = new Freighter(e.cfg);
		expect(
			(await restarted.reconcile()).map((r) => [r.amount, r.spentExternally])
		).deep.equal([[moved.amount, undefined]]);
		expect(await marks(restarted)).deep.equal(
			[
				[moved.amount, undefined],
				[left.amount, true]
			].sort()
		);
		expect(await e.freighter.reconcile()).deep.equal([]);
		expect(await restarted.reconcile()).deep.equal([]);
	});
	it('imports unknown ownership as watch-only and preserves distinct outpoint proofs', async () => {
		const e = await env();
		const [a] = await e.minter.listAssets();
		const bytes = await e.freighter.exportProof(
			Buffer.from(a.assetId, 'hex'),
			Buffer.from(a.scriptKey, 'hex'),
			a.anchorOutPoint
		);
		await e.receiver.importProof(bytes);
		expect(await e.receiver.listBalances()).deep.equal([]);
		const store = memoryMintStores().proofs;
		await store.putProofFile('id', 'key', Buffer.from('one'), 'tx:0');
		await store.putProofFile('id', 'key', Buffer.from('two'), 'tx:1');
		expect((await store.getProofFile('id', 'key', 'tx:0'))!.toString()).equal(
			'one'
		);
		expect((await store.getProofFile('id', 'key', 'tx:1'))!.toString()).equal(
			'two'
		);
	});
	for (
		let state = SendState.VirtualCommitmentSelect;
		state <= SendState.Complete;
		state++
	) {
		it(`resumes a send persisted at stage ${state} without a second anchor`, async () => {
			const e = await env();
			const addr = await address(e, 400n);
			const inner = e.cfg.stores.parcels;
			let stopped = false;
			const stopping: SendParcelStore = {
				getParcel: (id) => inner.getParcel(id),
				listParcels: () => inner.listParcels(),
				putParcel: async (p: SendParcel): Promise<void> => {
					await inner.putParcel(p);
					if (!stopped && p.state === state) {
						stopped = true;
						throw new Error('stop');
					}
				}
			};
			const f = new Freighter({
				...e.cfg,
				stores: { ...e.cfg.stores, parcels: stopping }
			});
			const p = await f.queueSend({ addresses: [addr], feeRate: 1 });
			try {
				await f.advance(p.id);
			} catch {}
			expect(stopped).equal(true);
			await new Freighter(e.cfg).resume();
			expect((await inner.getParcel(p.id))!.state).equal(SendState.Complete);
			expect(e.wallet.transferFunds).equal(1);
			expect(e.wallet.transferSigns).equal(1);
			const sends = e.wallet.broadcasts.filter((t) =>
				t.txIn.some((i) => i.prevOut.hash.equals(txid(e.wallet.broadcasts[0])))
			);
			expect(new Set(sends.map((t) => txid(t).toString('hex'))).size).equal(1);
		});
	}
	for (
		let state = SendState.VirtualCommitmentSelect;
		state <= SendState.Complete;
		state++
	) {
		it(`resumes a burn persisted at stage ${state}`, async () => {
			const e = await env();
			const [a] = await e.minter.listAssets();
			const inner = e.cfg.stores.parcels;
			let stopped = false;
			const stopping: SendParcelStore = {
				getParcel: (id) => inner.getParcel(id),
				listParcels: () => inner.listParcels(),
				putParcel: async (p): Promise<void> => {
					await inner.putParcel(p);
					if (!stopped && p.state === state) {
						stopped = true;
						throw new Error('stop');
					}
				}
			};
			const f = new Freighter({
				...e.cfg,
				stores: { ...e.cfg.stores, parcels: stopping }
			});
			const p = await f.queueBurn({
				assetId: Buffer.from(a.assetId, 'hex'),
				amount: 400n,
				feeRate: 1
			});
			try {
				await f.advance(p.id);
			} catch {}
			expect(stopped).equal(true);
			await new Freighter(e.cfg).resume();
			expect((await e.freighter.listBalances())[0].balance).equal(600n);
			expect(e.wallet.transferFunds).equal(1);
			expect(e.wallet.transferSigns).equal(1);
		});
	}
	for (const state of [
		ReceiveState.Located,
		ReceiveState.Verified,
		ReceiveState.Complete
	]) {
		it(`resumes a receive persisted at stage ${state}`, async () => {
			const e = await env();
			const addr = await address(e, 400n);
			const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
			await e.freighter.waitForConfirmation(p.id);
			const inner = e.receiverCfg.stores.receives;
			let stopped = false;
			const stopping: ReceiveStore = {
				getReceive: (id) => inner.getReceive(id),
				listReceives: () => inner.listReceives(),
				putReceive: async (r: ReceiveRecord): Promise<void> => {
					await inner.putReceive(r);
					if (!stopped && r.state === state) {
						stopped = true;
						throw new Error('stop');
					}
				}
			};
			try {
				await new Freighter({
					...e.receiverCfg,
					stores: { ...e.receiverCfg.stores, receives: stopping }
				}).receive(addr);
			} catch {}
			expect(stopped).equal(true);
			await new Freighter(e.receiverCfg).receive(addr);
			expect((await e.receiver.listBalances())[0].balance).equal(400n);
		});
	}
});

describe('tapfreighter key reuse', () => {
	const rejectsReuse = async (pending: Promise<unknown>): Promise<void> => {
		try {
			await pending;
		} catch (error) {
			expect(isTapError(error, TapfreighterErrorCode.KeyReused)).equal(true);
			return;
		}
		expect.fail('accepted a reused key');
	};
	it('refuses to replace a stored parcel or receive when a restarted key ring repeats its keys', async () => {
		const e = await env();
		const restarted = (cfg: FreighterConfig, seed: number): Freighter =>
			new Freighter({ ...cfg, keyRing: new TestKeys(Buffer.alloc(32, seed)) });
		const addr = await address(e, 400n);
		const parcel = await restarted(e.cfg, 9).queueSend({
			addresses: [addr],
			feeRate: 1
		});
		await rejectsReuse(
			restarted(e.cfg, 9).queueSend({ addresses: [addr], feeRate: 1 })
		);
		const [a] = await e.minter.listAssets();
		await rejectsReuse(
			restarted(e.cfg, 9).queueBurn({
				assetId: Buffer.from(a.assetId, 'hex'),
				amount: 1n,
				feeRate: 1
			})
		);
		expect(await e.cfg.stores.parcels.listParcels()).deep.equal([parcel]);
		const receive = await e.receiverCfg.stores.receives.listReceives();
		await rejectsReuse(
			restarted(e.receiverCfg, 33).createAddress({
				genesis: decodeAsset(Buffer.from(a.asset, 'hex')).genesis,
				amount: 400n,
				version: AddressVersion.V1,
				proofCourierAddr: 'universerpc://localhost:10029'
			})
		);
		expect(await e.receiverCfg.stores.receives.listReceives()).deep.equal(
			receive
		);
	});
});

describe('tapfreighter final review regressions', () => {
	it('does not reserve spent or watch-only records even when expected state agrees', async () => {
		const e = await env();
		const [owned] = await e.freighter.listAssets();
		await e.cfg.stores.assets.putAsset({ ...owned, spent: true });
		expect(
			await e.cfg.stores.assets.reserveAssets!('parcel', [
				{ ...owned, spent: true }
			])
		).equal(false);
		const fresh = memoryFreighterStores().assets;
		await fresh.putAsset({ ...owned, watchOnly: true });
		expect(
			await fresh.reserveAssets!('parcel', [{ ...owned, watchOnly: true }])
		).equal(false);
	});

	it('can send to itself while its receive is waiting for the output', async () => {
		const e = await env();
		const [owned] = await e.freighter.listAssets();
		const addr = await e.freighter.createAddress({
			genesis: decodeAsset(Buffer.from(owned.asset, 'hex')).genesis,
			amount: 400n,
			proofCourierAddr: 'universerpc://localhost:10029'
		});
		let release!: () => void;
		let entered!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const ready = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const original = e.cfg.chain.waitForOutput.bind(e.cfg.chain);
		e.cfg.chain.waitForOutput = async (
			script
		): ReturnType<TransferChain['waitForOutput']> => {
			entered();
			await gate;
			return original(script);
		};
		const receiving = e.freighter.receive(addr);
		await ready;
		// The receive stays held until the send has confirmed, so a send that
		// waits on its own receive never settles and the test times out.
		const sent = await e.freighter
			.send({ addresses: [addr], feeRate: 1 })
			.then((p) => e.freighter.waitForConfirmation(p.id));
		expect(sent.state).equal(SendState.Complete);
		release();
		await receiving;
		expect((await e.freighter.listBalances())[0].balance).equal(1000n);
	});

	it('permits fee input scriptSig finalization without changing transaction intent', async () => {
		const e = await env();
		const baseFund = e.wallet.fundTransfer.bind(e.wallet);
		e.wallet.fundTransfer = async (
			template
		): ReturnType<TransferWallet['fundTransfer']> => {
			const funded = await baseFund(template);
			funded.template.tx.txIn.push({
				prevOut: { hash: Buffer.alloc(32, 77), index: 0 },
				signatureScript: Buffer.alloc(0),
				witness: [],
				sequence: 0xfffffffd
			});
			funded.psbt = encodeTx(funded.template.tx).toString('hex');
			return funded;
		};
		const baseSign = e.wallet.signTransfer.bind(e.wallet);
		e.wallet.signTransfer = async (psbt): Promise<MsgTx> => {
			const tx = await baseSign(psbt);
			tx.txIn[tx.txIn.length - 1].signatureScript = Buffer.from([1, 1]);
			return tx;
		};
		const addr = await address(e, 400n);
		const sent = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(sent.id);
		await e.receiver.receive(addr);
		expect((await e.receiver.listBalances())[0].balance).equal(400n);
	});

	for (const [name, mutate] of [
		[
			'asset input scriptSig',
			(tx: MsgTx): void => {
				tx.txIn[0].signatureScript = Buffer.from([1, 1]);
			}
		],
		[
			'asset input sequence',
			(tx: MsgTx): void => {
				tx.txIn[0].sequence ^= 1;
			}
		],
		[
			'output amount',
			(tx: MsgTx): void => {
				tx.txOut[0].value -= 1n;
			}
		]
	] as const) {
		it(`rejects signed transaction changes to ${name}`, async () => {
			const e = await env();
			const base = e.wallet.signTransfer.bind(e.wallet);
			e.wallet.signTransfer = async (psbt): Promise<MsgTx> => {
				const tx = await base(psbt);
				mutate(tx);
				return tx;
			};
			let code = '';
			try {
				await e.freighter.send({
					addresses: [await address(e, 400n)],
					feeRate: 1
				});
			} catch (error) {
				code = (error as { code: string }).code;
			}
			expect(code).equal('ERR_TAPFREIGHTER_INVALID_ANCHOR');
			expect(e.wallet.broadcastTxids().size).equal(1);
		});
	}

	it('rejects funding that changes an asset output through the supplied object', async () => {
		const e = await env();
		const base = e.wallet.fundTransfer.bind(e.wallet);
		e.wallet.fundTransfer = async (
			template
		): ReturnType<TransferWallet['fundTransfer']> => {
			template.tx.txOut[0].value -= 1n;
			return base(template);
		};
		let code = '';
		try {
			await e.freighter.send({
				addresses: [await address(e, 400n)],
				feeRate: 1
			});
		} catch (error) {
			code = (error as { code: string }).code;
		}
		expect(code).equal('ERR_TAPFREIGHTER_INVALID_ANCHOR');
		expect(e.wallet.transferSigns).equal(0);
		expect(e.wallet.broadcastTxids().size).equal(1);
	});

	it('does not spend a shared anchor containing a watch-only passive asset', async () => {
		const e = await env(undefined, true);
		const passive = (await e.freighter.listAssets()).find(
			(a) => a.amount === '123'
		)!;
		await e.cfg.stores.assets.putAsset({ ...passive, watchOnly: true });
		let code = '';
		try {
			await e.freighter.send({
				addresses: [await address(e, 400n)],
				feeRate: 1
			});
		} catch (error) {
			code = (error as { code: string }).code;
		}
		expect(code).equal('ERR_TAPFREIGHTER_INSUFFICIENT_BALANCE');
		expect(e.wallet.transferFunds).equal(0);
		expect(e.wallet.broadcastTxids().size).equal(1);
	});

	it('reports unsupported hashmail consistently with an uppercase scheme', async () => {
		const e = await env();
		const [owned] = await e.freighter.listAssets();
		const addr = await e.receiver.createAddress({
			genesis: decodeAsset(Buffer.from(owned.asset, 'hex')).genesis,
			amount: 400n,
			proofCourierAddr: 'HASHMAIL://localhost:10029'
		});
		for (const op of [
			(): Promise<SendParcel> =>
				e.freighter.send({ addresses: [addr], feeRate: 1 }),
			(): Promise<ReceiveRecord> => e.receiver.receive(addr)
		]) {
			let code = '';
			try {
				await op();
			} catch (error) {
				code = (error as { code: string }).code;
			}
			expect(code).equal('ERR_TAPFREIGHTER_UNSUPPORTED_COURIER');
		}
	});

	it('fails a send to an unmapped courier before storing or funding it', async () => {
		const e = await env();
		const addr = await address(e, 400n);
		let requests = 0;
		const f = new Freighter({
			...e.cfg,
			courier: (uri): UniverseRpcCourier =>
				new UniverseRpcCourier(uri, {
					fetch: async (): Promise<never> => {
						requests++;
						throw new Error('unexpected request');
					},
					resolveEndpoint: (): undefined => undefined
				})
		});
		const before = await e.cfg.stores.parcels.listParcels();
		let error: unknown;
		try {
			await f.send({ addresses: [addr], feeRate: 1 });
		} catch (caught) {
			error = caught;
		}
		expect(isTapError(error, CourierErrorCode.EndpointRequired)).equal(true);
		expect(await e.cfg.stores.parcels.listParcels()).deep.equal(before);
		expect(e.wallet.transferFunds).equal(0);
		expect(requests).equal(0);
	});

	for (const stop of [
		SendState.StartHandleAddrParcel,
		SendState.AnchorSign,
		SendState.StorePreBroadcast,
		SendState.Broadcast
	])
		it(`resumes a send stored at state ${stop} only while its courier resolves`, async () => {
			const e = await env();
			const addr = await address(e, 400n);
			const p = await e.freighter.queueSend({ addresses: [addr], feeRate: 1 });
			await e.freighter.advance(p.id, stop);
			const funds = e.wallet.transferFunds;
			const broadcasts = e.wallet.broadcastTxids().size;
			const unmapped = new Freighter({
				...e.cfg,
				courier: (uri): UniverseRpcCourier =>
					new UniverseRpcCourier(uri, {
						fetch: async (): Promise<never> => {
							throw new Error('unexpected request');
						},
						resolveEndpoint: (): undefined => undefined
					})
			});
			const [failed] = await unmapped.resume();
			expect(isTapError(failed.error, CourierErrorCode.EndpointRequired)).equal(
				true
			);
			expect(failed.state).equal(stop);
			expect((await e.freighter.getParcel(p.id)).state).equal(stop);
			expect(e.wallet.transferFunds).equal(funds);
			expect(e.wallet.broadcastTxids().size).equal(broadcasts);

			const [done] = await new Freighter(e.cfg).resume();
			expect(done.error).equal(undefined);
			expect(done.state).equal(SendState.Complete);
			await e.receiver.receive(addr);
			expect((await e.receiver.listBalances())[0].balance).equal(400n);
		});

	it('sends and receives through UniverseRpcCourier over a mocked fetch', async () => {
		const e = await env();
		// One universe both sides talk to: an upload stores the leaf under its
		// URL, and a fetch of that URL returns it.
		const leaves = new Map<string, string>();
		const calls: { method: string; url: string }[] = [];
		const fetch: CourierFetch = async (url, init) => {
			calls.push({ method: init.method, url });
			if (url.endsWith('/info'))
				return { ok: true, status: 200, json: async () => ({}) };
			if (init.body) leaves.set(url, JSON.parse(init.body).asset_leaf.proof);
			const proof = leaves.get(url);
			return {
				ok: !!proof,
				status: proof ? 200 : 404,
				json: async () => ({ asset_leaf: { proof } })
			};
		};
		const courier = (uri: string): UniverseRpcCourier =>
			new UniverseRpcCourier(uri, {
				fetch,
				endpoint: 'http://localhost:8089',
				retry: { attempts: 1 }
			});
		const sender = new Freighter({ ...e.cfg, courier });
		const receiver = new Freighter({ ...e.receiverCfg, courier });
		const addr = await address(e, 400n);

		const p = await sender.send({ addresses: [addr], feeRate: 1 });
		expect((await sender.waitForConfirmation(p.id)).state).equal(
			SendState.Complete
		);
		const uploads = calls.filter((c) => c.method === 'POST').map((c) => c.url);
		expect(uploads).length.greaterThan(0);
		const sent = calls.length;
		const received = await receiver.receive(addr);
		expect(received.state).equal(ReceiveState.Complete);
		// The receiver only reads, and only what the sender uploaded.
		const reads = calls.slice(sent);
		expect(reads).length.greaterThan(0);
		for (const c of reads) {
			expect(c.method).equal('GET');
			expect(uploads).include(c.url);
		}
		expect((await receiver.listBalances())[0].balance).equal(400n);
		expect((await sender.listBalances())[0].balance).equal(600n);
	});
});

describe('tapfreighter funding reservations', () => {
	/**
	 * Funds each send with a new fee coin held under the send's reservation
	 * id, and refuses to sign once that coin is no longer held, as Beignet
	 * does. Returns the held coins.
	 */
	const feeCoins = (
		e: Awaited<ReturnType<typeof env>>
	): Map<string, string> => {
		const held = new Map<string, string>();
		const fund = e.wallet.fundTransfer.bind(e.wallet);
		e.cfg.wallet.fundTransfer = async (
			template,
			_feeRate,
			id
		): ReturnType<TransferWallet['fundTransfer']> => {
			const funded = await fund(template);
			const prevOut = {
				hash: Buffer.alloc(32, e.wallet.transferFunds),
				index: 0
			};
			funded.template.tx.txIn.push({
				prevOut,
				signatureScript: Buffer.alloc(0),
				witness: [],
				sequence: 0xfffffffd
			});
			funded.psbt = encodeTx(funded.template.tx).toString('hex');
			held.set(formatOutPoint(prevOut), id!);
			return funded;
		};
		e.cfg.wallet.releaseFunding = async (id): Promise<void> => {
			for (const [coin, owner] of held) if (owner === id) held.delete(coin);
		};
		const sign = e.wallet.signTransfer.bind(e.wallet);
		e.cfg.wallet.signTransfer = async (psbt): Promise<MsgTx> => {
			const tx = decodeTx(Buffer.from(psbt, 'hex'));
			if (!held.has(formatOutPoint(tx.txIn[tx.txIn.length - 1].prevOut)))
				throw new TapError(
					WalletErrorCode.FundingLost,
					'fee input reservation is no longer owned'
				);
			return sign(psbt);
		};
		return held;
	};

	it('keeps a funded PSBT through a signer failure, and funds again once its fee input is gone', async () => {
		const e = await env();
		const held = feeCoins(e);
		const sign = e.cfg.wallet.signTransfer;
		let offline = true;
		e.cfg.wallet.signTransfer = async (psbt): Promise<MsgTx> => {
			if (offline) throw new TapError(SIGNER_OFFLINE);
			return sign(psbt);
		};
		const addr = await address(e, 400n);
		const p = await e.freighter.queueSend({ addresses: [addr], feeRate: 1 });
		let error: unknown;
		try {
			await e.freighter.advance(p.id);
		} catch (err) {
			error = err;
		}
		expect(isTapError(error, SIGNER_OFFLINE)).equal(true);
		const funded = await e.freighter.getParcel(p.id);
		expect(funded.state).equal(SendState.AnchorSign);
		expect(funded.psbt).a('string');
		expect([...held.values()]).deep.equal([`send:${p.id}`]);

		offline = false;
		// The fee coin was spent elsewhere, or the wallet was restored from a
		// snapshot taken before it was reserved.
		held.clear();
		const [done] = await new Freighter(e.cfg).resume();
		expect(done.error).equal(undefined);
		expect(done.state).equal(SendState.Complete);
		expect(e.wallet.transferFunds).equal(2);
		expect(e.wallet.transferSigns).equal(1);
		const tx = decodeTx(Buffer.from(done.parcel!.signedTx!, 'hex'));
		expect(tx.txIn[tx.txIn.length - 1].prevOut.hash).deep.equal(
			Buffer.alloc(32, 2)
		);
		expect(held.size).equal(0);
		await e.receiver.receive(addr);
		expect((await e.receiver.listBalances())[0].balance).equal(400n);
		expect((await e.freighter.listBalances())[0].balance).equal(600n);
	});

	it('funds a send at most twice per attempt while the wallet keeps losing its funding', async () => {
		const e = await env();
		const held = feeCoins(e);
		const fund = e.cfg.wallet.fundTransfer;
		e.cfg.wallet.fundTransfer = async (
			...args
		): ReturnType<TransferWallet['fundTransfer']> => {
			const funded = await fund(...args);
			held.clear();
			return funded;
		};
		const p = await e.freighter.queueSend({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		let error: unknown;
		try {
			await e.freighter.advance(p.id);
		} catch (err) {
			error = err;
		}
		expect(isTapError(error, WalletErrorCode.FundingLost)).equal(true);
		expect(e.wallet.transferFunds).equal(2);
		expect(e.wallet.transferSigns).equal(0);
		const stored = await e.freighter.getParcel(p.id);
		expect(stored.state).equal(SendState.VirtualSign);
		expect(stored.psbt).equal(undefined);
		expect(stored.template).equal(undefined);
		expect(e.wallet.broadcastTxids().size).equal(1);
	});

	for (const stop of ['funding', 'saved', 'broadcast', 'release']) {
		it(`retains or reclaims fee reservations after ${stop} failure`, async () => {
			const e = await env();
			const held = new Set<string>();
			let stopped = false;
			const fund = e.wallet.fundTransfer.bind(e.wallet);
			e.cfg.wallet.fundTransfer = async (
				template,
				_feeRate,
				id
			): ReturnType<TransferWallet['fundTransfer']> => {
				expect(id).match(/^send:/);
				expect(held.has(id!)).equal(false);
				held.add(id!);
				const result = await fund(template);
				if (stop === 'funding' && !stopped) {
					stopped = true;
					throw new Error('funding interrupted');
				}
				return result;
			};
			e.cfg.wallet.releaseFunding = async (id): Promise<void> => {
				if (stop === 'release' && held.has(id) && !stopped) {
					stopped = true;
					throw new Error('release interrupted');
				}
				held.delete(id);
			};
			const sign = e.wallet.signTransfer.bind(e.wallet);
			e.cfg.wallet.signTransfer = async (psbt): Promise<MsgTx> => {
				expect(held.size).equal(1);
				return sign(psbt);
			};
			const broadcast = e.wallet.broadcast.bind(e.wallet);
			e.cfg.wallet.broadcast = async (tx): Promise<void> => {
				expect(held.size).equal(1);
				await broadcast(tx);
				if (stop === 'broadcast' && !stopped) {
					stopped = true;
					throw new Error('unknown broadcast result');
				}
			};
			const inner = e.cfg.stores.parcels;
			const parcels: SendParcelStore = {
				getParcel: (id) => inner.getParcel(id),
				listParcels: () => inner.listParcels(),
				putParcel: async (p): Promise<void> => {
					await inner.putParcel(p);
					if (
						stop === 'saved' &&
						p.state === SendState.AnchorSign &&
						!stopped
					) {
						stopped = true;
						throw new Error('funded parcel saved');
					}
				}
			};
			const f = new Freighter({
				...e.cfg,
				stores: { ...e.cfg.stores, parcels }
			});
			const p = await f.queueSend({
				addresses: [await address(e, 400n)],
				feeRate: 1
			});
			try {
				await f.advance(p.id, SendState.WaitTxConf);
			} catch {}
			if (stop === 'release') {
				// Broadcast keeps the reservation. It is released on confirmation.
				expect(stopped).equal(false);
				expect([...held]).deep.equal([`send:${p.id}`]);
				try {
					await f.advance(p.id);
				} catch {}
			}
			expect(stopped).equal(true);
			expect([...held]).deep.equal([`send:${p.id}`]);
			await new Freighter(e.cfg).resume();
			expect(held.size).equal(0);
			expect(e.wallet.transferFunds).equal(stop === 'funding' ? 2 : 1);
			expect(e.wallet.transferSigns).equal(1);
			expect(e.wallet.broadcastTxids().size).equal(2);
		});
	}

	it('rebroadcasts a send that left the mempool and holds its fee inputs until it confirms', async () => {
		const e = await env();
		const held = new Set<string>();
		const fund = e.wallet.fundTransfer.bind(e.wallet);
		e.cfg.wallet.fundTransfer = async (
			template,
			_feeRate,
			id
		): ReturnType<TransferWallet['fundTransfer']> => {
			held.add(id!);
			return fund(template);
		};
		e.cfg.wallet.releaseFunding = async (id): Promise<void> => {
			held.delete(id);
		};
		const broadcast = e.wallet.broadcast.bind(e.wallet);
		e.cfg.wallet.broadcast = async (tx): Promise<void> => {
			expect(held.size).equal(1);
			await broadcast(tx);
		};
		const p = await e.freighter.send({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		expect(p.state).equal(SendState.WaitTxConf);
		expect([...held]).deep.equal([`send:${p.id}`]);
		(e.cfg.chain as Chain).evictMempool();

		const [done] = await new Freighter(e.cfg).resume();
		expect(done.state).equal(SendState.Complete);
		expect(held.size).equal(0);
		expect(e.wallet.transferFunds).equal(1);
		const sent = e.wallet.broadcasts.filter((tx) =>
			txid(tx).equals(txid(decodeTx(Buffer.from(p.signedTx!, 'hex'))))
		);
		expect(sent).length(2);
	});

	it('rejects duplicate receive proofs instead of counting their amount twice', async () => {
		const e = await env(1);
		const addr = await address(e, 800n, AddressVersion.V2);
		const sent = await e.freighter.send({
			addresses: [{ ...addr, amount: 400n }],
			feeRate: 1
		});
		const p = await e.freighter.waitForConfirmation(sent.id);
		const file = p.proofs!.find((f) => f.address)!;
		const courier = e.cfg.courier!(addr.proofCourierAddr);
		courier.receiveAddressProofs = async (): ReturnType<
			NonNullable<typeof courier.receiveAddressProofs>
		> => [file, file].map((f) => ({ ...f, file: Buffer.from(f.file!, 'hex') }));
		let code = '';
		try {
			await e.receiver.receive(addr);
		} catch (error) {
			code = (error as { code: string }).code;
		}
		expect(code).equal('ERR_TAPFREIGHTER_INVALID_PROOF');
		expect(await e.receiver.listBalances()).deep.equal([]);
	});

	it('receives between sequential deliveries of a grouped payment', async () => {
		const e = await env(1);
		const courier = e.cfg.courier!(
			'universerpc://localhost:10029'
		) as MemoryCourier;
		const minter = new Minter({
			...e.cfg,
			wallet: e.wallet,
			proofPublisher: courier
		});
		let groupKey: Buffer | undefined;
		for (const name of ['group anchor', 'group reissue']) {
			await minter.queue({
				name,
				type: AssetType.Normal,
				amount: 1000n,
				...(groupKey ? { groupKey } : { newGroup: true })
			});
			const m = await minter.finalize({ feeRate: 1 });
			await minter.waitForConfirmation(m.batchId);
			const anchor = (await minter.listAssets()).find((a) => a.name === name)!;
			groupKey ??= Buffer.from(anchor.groupKey!, 'hex');
		}
		const a = (await minter.listAssets()).find(
			(r) => r.name === 'group anchor'
		)!;
		const addr = await e.receiver.createAddress({
			genesis: decodeAsset(Buffer.from(a.asset, 'hex')).genesis,
			groupKey,
			amount: 1500n,
			version: AddressVersion.V2,
			proofCourierAddr: 'authmailbox+universerpc://localhost:10029'
		});
		const deliver = courier.deliverProof.bind(courier);
		// Held back from the send so the test delivers them one at a time.
		const held: Parameters<MemoryCourier['deliverProofs']>[0] = [];
		courier.deliverProofs = async (proofs): Promise<void> => {
			held.push(...proofs);
		};
		const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(p.id);
		expect(held).length(2);

		await deliver(held[0].locator, held[0].file, addr);
		let error: unknown;
		try {
			await e.receiver.receive(addr);
		} catch (caught) {
			error = caught;
		}
		expect(isTapError(error, CourierErrorCode.ProofNotFound)).equal(true);
		const partial = await e.receiverCfg.stores.receives.getReceive(
			encodeAddress(addr)
		);
		expect(partial!.state).equal(ReceiveState.Located);
		expect(partial!.proofs!.map((f) => f.locator)).deep.equal([
			held[0].locator
		]);
		expect(await e.receiver.listBalances()).deep.equal([]);

		await deliver(held[1].locator, held[1].file, addr);
		const done = await e.receiver.receive(addr);
		expect(done.state).equal(ReceiveState.Complete);
		expect(done.proofs!.map((f) => f.locator)).deep.equal(
			held.map((f) => f.locator)
		);
		expect(
			(await e.receiver.listBalances()).reduce((sum, b) => sum + b.balance, 0n)
		).equal(1500n);
	});

	it('imports a full payment while a short one at another anchor is held', async () => {
		const e = await env(1);
		const addr = await address(e, 400n, AddressVersion.V2);
		// The short payment reaches the courier first.
		for (const amount of [300n, 400n]) {
			const p = await e.freighter.send({
				addresses: [{ ...addr, amount }],
				feeRate: 1
			});
			await e.freighter.waitForConfirmation(p.id);
		}
		const done = await e.receiver.receive(addr);
		expect(done.state).equal(ReceiveState.Complete);
		expect(done.proofs).length(1);
		expect((await e.receiver.listBalances())[0].balance).equal(400n);
	});

	it('rejects a reused address receipt that repeats an earlier payment proof', async () => {
		const e = await env(1);
		const addr = await address(e, 400n, AddressVersion.V2);
		const sent = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		const p = await e.freighter.waitForConfirmation(sent.id);
		await e.receiver.receive(addr);
		const file = p.proofs!.find((f) => f.address)!;
		const courier = e.cfg.courier!(addr.proofCourierAddr);
		courier.receiveAddressProofs = async (): ReturnType<
			NonNullable<typeof courier.receiveAddressProofs>
		> => [{ ...file, file: Buffer.from(file.file!, 'hex') }];
		let code = '';
		try {
			await e.receiver.receiveNext(addr);
		} catch (error) {
			code = (error as { code: string }).code;
		}
		expect(code).equal('ERR_TAPFREIGHTER_INVALID_PROOF');
		expect((await e.receiver.listBalances())[0].balance).equal(400n);
	});
});

describe('tapfreighter cancellation', () => {
	type Env = Awaited<ReturnType<typeof env>>;
	const E = TapfreighterErrorCode;
	const rejection = async (pending: Promise<unknown>): Promise<unknown> => {
		try {
			await pending;
		} catch (error) {
			return error;
		}
		return expect.fail('resolved');
	};
	const reserved = async (e: Env): Promise<string[]> =>
		(await e.cfg.stores.assets.listAssets())
			.filter((a) => a.reservedBy !== undefined)
			.map((a) => a.reservedBy!);
	/** Fee reservations the wallet holds, by reservation id. */
	const trackFunding = (e: Env): Set<string> => {
		const held = new Set<string>();
		const fund = e.wallet.fundTransfer.bind(e.wallet);
		e.cfg.wallet.fundTransfer = async (
			template,
			_feeRate,
			id
		): ReturnType<TransferWallet['fundTransfer']> => {
			held.add(id!);
			return fund(template);
		};
		e.cfg.wallet.releaseFunding = async (id): Promise<void> => {
			held.delete(id);
		};
		return held;
	};

	it('cancels a send that fails at funding, so resume cannot pay it after a second send', async () => {
		const e = await env();
		const held = trackFunding(e);
		const fund = e.cfg.wallet.fundTransfer;
		let hasBtc = false;
		e.cfg.wallet.fundTransfer = async (
			template,
			feeRate,
			id
		): ReturnType<TransferWallet['fundTransfer']> => {
			const funded = await fund(template, feeRate, id);
			if (!hasBtc) throw new Error('insufficient BTC');
			return funded;
		};
		const first = await rejection(
			e.freighter.send({ addresses: [await address(e, 400n)], feeRate: 1 })
		);
		expect((first as Error).message).equal('insufficient BTC');
		const [cancelled] = await e.cfg.stores.parcels.listParcels();
		expect(cancelled.state).equal(SendState.Cancelled);
		expect(held.size).equal(0);
		expect(await reserved(e)).deep.equal([]);

		hasBtc = true;
		const addr = await address(e, 400n);
		const second = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		expect(second.inputs!.map((a) => a.anchorOutPoint)).deep.equal(
			cancelled.inputs!.map((a) => a.anchorOutPoint)
		);
		const sent = e.wallet.broadcastTxids();
		const resumed = await new Freighter(e.cfg).resume();
		expect(resumed.map((p) => [p.id, p.state])).deep.equal([
			[second.id, SendState.Complete]
		]);
		expect(e.wallet.broadcastTxids()).deep.equal(sent);
		expect((await e.freighter.getParcel(cancelled.id)).state).equal(
			SendState.Cancelled
		);
		expect(held.size).equal(0);
		await e.receiver.receive(addr);
		expect((await e.receiver.listBalances())[0].balance).equal(400n);
		expect((await e.freighter.listBalances())[0].balance).equal(600n);
	});

	it('releases every reservation of a parcel that failed after reserving once it is cancelled', async () => {
		const e = await env(undefined, true);
		const held = trackFunding(e);
		const sign = e.wallet.signTransfer.bind(e.wallet);
		e.cfg.wallet.signTransfer = async (): Promise<MsgTx> => {
			throw new Error('unsignable PSBT');
		};
		const p = await e.freighter.queueSend({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		await rejection(e.freighter.advance(p.id));
		// The explicit advance path keeps a failed parcel for resume.
		expect((await e.freighter.getParcel(p.id)).state).equal(
			SendState.AnchorSign
		);
		expect(await reserved(e)).deep.equal([p.id, p.id]);
		expect([...held]).deep.equal([`send:${p.id}`]);

		expect((await e.freighter.cancel(p.id)).state).equal(SendState.Cancelled);
		expect(await reserved(e)).deep.equal([]);
		expect(held.size).equal(0);
		expect((await e.freighter.cancel(p.id)).state).equal(SendState.Cancelled);
		expect(await new Freighter(e.cfg).resume()).deep.equal([]);
		expect(
			isTapError(await rejection(e.freighter.advance(p.id)), E.ParcelCancelled)
		).equal(true);

		e.cfg.wallet.signTransfer = sign;
		const next = await e.freighter.send({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		await e.freighter.waitForConfirmation(next.id);
		expect(e.wallet.transferSigns).equal(1);
		expect(e.wallet.broadcastTxids().size).equal(2);
	});

	it('refuses to cancel a parcel at or after Broadcast', async () => {
		const e = await env();
		const p = await e.freighter.queueSend({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		await e.freighter.advance(p.id, SendState.Broadcast);
		expect(
			isTapError(await rejection(e.freighter.cancel(p.id)), E.NotCancellable)
		).equal(true);
		expect((await e.freighter.getParcel(p.id)).state).equal(
			SendState.Broadcast
		);
		expect(await reserved(e)).deep.equal([p.id]);
		for (const state of [
			SendState.WaitTxConf,
			SendState.StorePostAnchorTxConf,
			SendState.TransferProofs,
			SendState.Complete
		]) {
			expect((await e.freighter.advance(p.id, state)).state).equal(state);
			expect(
				isTapError(await rejection(e.freighter.cancel(p.id)), E.NotCancellable)
			).equal(true);
			expect((await e.freighter.getParcel(p.id)).state).equal(state);
		}
	});

	it('keeps a send whose broadcast failed, for resume to finish', async () => {
		const e = await env();
		const base = e.wallet.broadcast.bind(e.wallet);
		let failed = false;
		e.cfg.wallet.broadcast = async (tx): Promise<void> => {
			await base(tx);
			if (!failed) {
				failed = true;
				throw new Error('connection lost after broadcast');
			}
		};
		await rejection(
			e.freighter.send({ addresses: [await address(e, 400n)], feeRate: 1 })
		);
		const [p] = await e.cfg.stores.parcels.listParcels();
		expect(p.state).equal(SendState.Broadcast);
		const [done] = await new Freighter(e.cfg).resume();
		expect(done.state).equal(SendState.Complete);
		expect(e.wallet.transferFunds).equal(1);
	});

	it('cancels a burn that fails selection', async () => {
		const e = await env();
		const [a] = await e.minter.listAssets();
		const error = await rejection(
			e.freighter.burn({
				assetId: Buffer.from(a.assetId, 'hex'),
				amount: 5000n,
				feeRate: 1
			})
		);
		expect(isTapError(error, E.InsufficientBalance)).equal(true);
		const [p] = await e.cfg.stores.parcels.listParcels();
		expect(p.state).equal(SendState.Cancelled);
		expect(await e.freighter.resume()).deep.equal([]);
	});

	it('cancels a send whose first parcel write stored it and then failed', async () => {
		const e = await env();
		const parcels = e.cfg.stores.parcels;
		const put = parcels.putParcel.bind(parcels);
		let rejectNext = true;
		parcels.putParcel = async (p): Promise<void> => {
			await put(p);
			if (rejectNext) {
				rejectNext = false;
				throw new Error('write timed out');
			}
		};
		const sent = e.wallet.broadcastTxids().size;
		const error = await rejection(
			e.freighter.send({ addresses: [await address(e, 400n)], feeRate: 1 })
		);
		expect((error as Error).message).equal('write timed out');
		const [p] = await parcels.listParcels();
		expect(p.state).equal(SendState.Cancelled);
		expect(await new Freighter(e.cfg).resume()).deep.equal([]);
		expect(e.wallet.broadcastTxids().size).equal(sent);
	});

	it('skips a parcel cancelled after resume listed it', async () => {
		const e = await env();
		const first = await e.freighter.queueSend({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		const second = await e.freighter.queueSend({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		const parcels = e.cfg.stores.parcels;
		const list = parcels.listParcels.bind(parcels);
		parcels.listParcels = async (): Promise<SendParcel[]> => {
			parcels.listParcels = list;
			const snapshot = await list();
			await e.freighter.cancel(first.id);
			return snapshot;
		};
		const resumed = await e.freighter.resume();
		expect(resumed.map((p) => [p.id, p.state])).deep.equal([
			[second.id, SendState.Complete]
		]);
	});

	it('clears a reservation only through releaseAssets for its own parcel', async () => {
		const e = await env();
		const store = e.cfg.stores.assets;
		const [owned] = await store.listAssets();
		expect(await store.reserveAssets!('one', [owned])).equal(true);
		const [stale] = await store.listAssets();
		await store.putAsset({ ...owned, reservedBy: undefined });
		await store.putAsset({ ...owned, reservedBy: 'two' });
		await store.releaseAssets!('two');
		expect(await reserved(e)).deep.equal(['one']);
		await store.releaseAssets!('one');
		await store.releaseAssets!('one');
		// A mint replay writes back the record it read before the release.
		await store.putAsset(stale);
		expect(await store.listAssets()).deep.equal([owned]);
	});

	const key = (n: number): Buffer =>
		Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, n), true) as Uint8Array);
	for (const [name, internalKey, code] of [
		['pays to another key', key(0x52), ProofErrorCode.InvalidAnchorOutput],
		['has no internal key', undefined, TapsendErrorCode.MissingInternalKey]
	] as const) {
		it(`fails a send at VerifyPreBroadcast, never broadcast, when a funded P2TR output ${name}`, async () => {
			const e = await env();
			const held = trackFunding(e);
			const fund = e.cfg.wallet.fundTransfer;
			let faulty = true;
			// A BTC change output the template describes wrongly. Only the
			// output proofs look at it.
			e.cfg.wallet.fundTransfer = async (
				template,
				feeRate,
				id
			): ReturnType<TransferWallet['fundTransfer']> => {
				const funded = await fund(template, feeRate, id);
				if (!faulty) return funded;
				funded.template.tx.txOut.push({
					value: 10_000n,
					pkScript: computeTaprootScript(key(0x51).subarray(1))
				});
				funded.template.outputs.push({
					...(internalKey ? { internalKey } : {}),
					bip32Derivation: [],
					trBip32Derivation: []
				});
				funded.psbt = encodeTx(funded.template.tx).toString('hex');
				return funded;
			};
			const broadcast = e.cfg.wallet.broadcast.bind(e.wallet);
			let broadcasts = 0;
			e.cfg.wallet.broadcast = async (tx): Promise<void> => {
				broadcasts++;
				await broadcast(tx);
			};
			const p = await e.freighter.queueSend({
				addresses: [await address(e, 400n)],
				feeRate: 1
			});
			const error = await rejection(e.freighter.advance(p.id));
			expect(isTapError(error, code), String(error)).equal(true);
			expect((await e.freighter.getParcel(p.id)).state).equal(
				SendState.VerifyPreBroadcast
			);
			expect(e.wallet.transferSigns).equal(1);
			expect(broadcasts).equal(0);

			expect((await e.freighter.cancel(p.id)).state).equal(SendState.Cancelled);
			expect(await reserved(e)).deep.equal([]);
			expect(held.size).equal(0);

			faulty = false;
			const addr = await address(e, 400n);
			const next = await e.freighter.send({ addresses: [addr], feeRate: 1 });
			expect(next.inputs!.map((a) => a.anchorOutPoint)).deep.equal(
				(await e.freighter.getParcel(p.id)).inputs!.map((a) => a.anchorOutPoint)
			);
			await e.freighter.waitForConfirmation(next.id);
			expect(e.wallet.broadcastTxids().size).equal(2);
			await e.receiver.receive(addr);
			expect((await e.receiver.listBalances())[0].balance).equal(400n);
			expect((await e.freighter.listBalances())[0].balance).equal(600n);
		});
	}

	it('gives back what a cancelled send holds after a stop inside the cancel, at the next reconcile()', async () => {
		const e = await env();
		const held = trackFunding(e);
		const { releaseFunding } = e.cfg.wallet;
		const store = e.cfg.stores.assets;
		const releaseAssets = store.releaseAssets!.bind(store);
		const killed = async (): Promise<never> => {
			throw new Error('killed');
		};
		for (const stop of [
			(): void => void (e.cfg.wallet.releaseFunding = killed),
			(): void => void (store.releaseAssets = killed)
		]) {
			const p = await e.freighter.queueSend({
				addresses: [await address(e, 400n)],
				feeRate: 1
			});
			await e.freighter.advance(p.id, SendState.AnchorSign);
			stop();
			expect(
				((await rejection(e.freighter.cancel(p.id))) as Error).message
			).equal('killed');
			e.cfg.wallet.releaseFunding = releaseFunding;
			store.releaseAssets = releaseAssets;
			expect((await e.freighter.getParcel(p.id)).state).equal(
				SendState.Cancelled
			);
			expect(await reserved(e)).deep.equal([p.id]);
			const again = new Freighter(e.cfg);
			expect(await again.resume()).deep.equal([]);
			await again.reconcile();
			expect(await reserved(e)).deep.equal([]);
			expect(held.size).equal(0);
		}
		// Nothing is taken from one that goes on.
		const live = await e.freighter.queueSend({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		await e.freighter.advance(live.id, SendState.AnchorSign);
		await e.freighter.reconcile();
		expect(await reserved(e)).deep.equal([live.id]);
		expect([...held]).deep.equal([`send:${live.id}`]);
	});

	for (const [what, state] of [
		['is out', SendState.WaitTxConf],
		['was shown to its user', SendState.StorePreBroadcast]
	] as const)
		it(`gives back the coin of a send that ${what}, though another took its units, after a stop inside the cancel`, async () => {
			const e = await env();
			const held = trackFunding(e);
			const { wallet } = e.cfg;
			const { broadcast, releaseFunding } = wallet;
			let refused: MsgTx | undefined;
			wallet.broadcast = async (tx): Promise<never> => {
				refused = tx;
				throw new TapError(WalletErrorCode.FeeTooLow);
			};
			await rejection(
				e.freighter.send({ addresses: [await address(e, 400n)], feeRate: 1 })
			);
			wallet.broadcast = broadcast;
			const [first] = await e.cfg.stores.parcels.listParcels();
			const { id } = await e.freighter.queueSend({
				addresses: [await address(e, 400n)],
				feeRate: 2
			});
			await e.freighter.advance(id, state);
			expect([...held]).deep.equal([`send:${id}`]);
			const { broadcasts } = e.wallet;
			if (state === SendState.WaitTxConf) broadcasts.pop();
			broadcasts.push(refused!);
			await e.freighter.reconcile();
			await e.freighter.waitForConfirmation(first.id);
			wallet.releaseFunding = async (): Promise<never> => {
				throw new Error('killed');
			};
			await rejection(e.freighter.cancel(id));
			wallet.releaseFunding = releaseFunding;
			expect((await e.freighter.getParcel(id)).state).equal(
				SendState.Cancelled
			);
			expect(await reserved(e)).deep.equal([]);
			await new Freighter(e.cfg).reconcile();
			expect(held.size).equal(0);
		});

	it('cancels a failed send even when the asset store cannot release', async () => {
		const e = await env();
		const store = e.cfg.stores.assets;
		const release = store.releaseAssets;
		store.releaseAssets = undefined;
		const sent = e.wallet.broadcastTxids().size;
		const error = await rejection(
			e.freighter.send({ addresses: [await address(e, 400n)], feeRate: 1 })
		);
		expect(isTapError(error, E.InvalidState)).equal(true);
		const [p] = await e.cfg.stores.parcels.listParcels();
		expect(p.state).equal(SendState.Cancelled);
		store.releaseAssets = release;
		expect(await new Freighter(e.cfg).resume()).deep.equal([]);
		expect(e.wallet.broadcastTxids().size).equal(sent);
	});
});

describe('tapfreighter flow state', () => {
	const rejection = async (pending: Promise<unknown>): Promise<unknown> => {
		try {
			await pending;
		} catch (error) {
			return error;
		}
		return expect.fail('resolved');
	};
	const anchorOf = (file: Buffer): string =>
		formatOutPoint(proofOutPoint(fileLastProof(decodeFile(file))));
	const displayTxid = (tx: MsgTx): string =>
		Buffer.from(txid(tx)).reverse().toString('hex');

	it('keeps a change made to an input record between selection and confirmation', async () => {
		const e = await env();
		const p = await e.freighter.queueSend({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		const selected = await e.freighter.advance(p.id, SendState.VirtualSign);
		const [input] = selected.inputs!;
		const find = async (): Promise<OwnedAssetRecord> =>
			(await e.cfg.stores.assets.listAssets()).find(
				(a) => a.anchorOutPoint === input.anchorOutPoint
			)!;
		await e.cfg.stores.assets.putAsset({ ...(await find()), name: 'renamed' });
		await e.freighter.advance(p.id);
		const after = await find();
		expect(after.name).equal('renamed');
		expect(after.spent).equal(true);
		expect(after.reservedBy).equal(undefined);
	});

	it('exports the proof of the current anchor of a passive asset from Minter and Freighter', async () => {
		const e = await env(1, true);
		const p = await e.freighter.send({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		await e.freighter.waitForConfirmation(p.id);
		const records = (await e.freighter.listAssets()).filter(
			(a) => a.name === 'passive'
		);
		expect(records).length(2);
		const old = records.find((a) => a.spent)!;
		const live = records.find((a) => !a.spent)!;
		const id = Buffer.from(live.assetId, 'hex');
		const key = Buffer.from(live.scriptKey, 'hex');
		// The restored store gets the current file first, so a store that
		// answered with its newest match would export the spent anchor.
		const stores = memoryFreighterStores();
		const restored = new Freighter({ ...e.cfg, stores });
		await restored.importProof(
			await e.freighter.exportProof(id, key, live.anchorOutPoint)
		);
		await restored.importProof(
			await e.minter.exportProof(id, key, old.anchorOutPoint)
		);
		for (const exporter of [
			e.minter,
			e.freighter,
			restored,
			new Minter({ ...e.cfg, wallet: e.wallet, stores })
		]) {
			expect(anchorOf(await exporter.exportProof(id, key))).equal(
				live.anchorOutPoint
			);
			expect(
				anchorOf(await exporter.exportProof(id, key, old.anchorOutPoint))
			).equal(old.anchorOutPoint);
		}
	});

	it('refuses to guess between two unspent anchors of one asset and script key', async () => {
		const e = await env(1);
		const addr = await address(e, 400n, AddressVersion.V2);
		for (const next of [false, true]) {
			const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
			await e.freighter.waitForConfirmation(p.id);
			await (next ? e.receiver.receiveNext(addr) : e.receiver.receive(addr));
		}
		const held = await e.receiver.listAssets();
		expect(held).length(2);
		const id = Buffer.from(held[0].assetId, 'hex');
		const key = Buffer.from(held[0].scriptKey, 'hex');
		const minter = new Minter({ ...e.receiverCfg, wallet: e.wallet });
		expect(
			isTapError(
				await rejection(e.receiver.exportProof(id, key)),
				TapfreighterErrorCode.AmbiguousProof
			)
		).equal(true);
		expect(
			isTapError(
				await rejection(minter.exportProof(id, key)),
				TapgardenErrorCode.AmbiguousProof
			)
		).equal(true);
		for (const a of held) {
			expect(
				anchorOf(await e.receiver.exportProof(id, key, a.anchorOutPoint))
			).equal(a.anchorOutPoint);
			expect(
				anchorOf(await minter.exportProof(id, key, a.anchorOutPoint))
			).equal(a.anchorOutPoint);
		}
	});

	it('protects the anchors a send, a burn and a mint create before waiting for them to confirm', async () => {
		const e = await env(1, true);
		const log: string[] = [];
		e.cfg.wallet.protectAnchor = async (op): Promise<void> => {
			log.push(`protect ${op}`);
		};
		const chain = e.cfg.chain;
		const wait = chain.waitForConfirmation.bind(chain);
		chain.waitForConfirmation = async (tx): Promise<AnchorBlock> => {
			log.push(`wait ${displayTxid(tx)}`);
			return wait(tx);
		};
		const protectedBeforeWait = (id: string): string[] => {
			const at = log.indexOf(`wait ${id}`);
			expect(at).greaterThan(-1);
			return [
				...new Set(
					log
						.slice(0, at)
						.filter((l) => l.startsWith(`protect ${id}:`))
						.map((l) => l.slice('protect '.length))
				)
			].sort();
		};
		/** Anchors of `id` whose internal key the sender's store records as its own. */
		const owned = async (id: string): Promise<string[]> =>
			[
				...new Set(
					(await e.freighter.listAssets())
						.filter(
							(a) =>
								a.anchorOutPoint.startsWith(`${id}:`) && a.anchorKeyDescriptor
						)
						.map((a) => a.anchorOutPoint)
				)
			].sort();

		const sent = await e.freighter.send({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		const sendId = displayTxid(decodeTx(Buffer.from(sent.signedTx!, 'hex')));
		await e.freighter.waitForConfirmation(sent.id);
		const atSend = (await e.freighter.listAssets()).filter((a) =>
			a.anchorOutPoint.startsWith(`${sendId}:`)
		);
		// The receiver's output is in the store but its anchor key is not ours.
		expect(atSend.some((a) => !a.anchorKeyDescriptor)).equal(true);
		expect(await owned(sendId)).not.empty;
		expect(protectedBeforeWait(sendId)).deep.equal(await owned(sendId));

		const [flow] = (await e.freighter.listBalances()).filter(
			(b) => b.name === 'flow asset'
		);
		const burn = await e.freighter.burn({
			assetId: Buffer.from(flow.assetId, 'hex'),
			amount: 100n,
			feeRate: 1
		});
		const burnId = displayTxid(decodeTx(Buffer.from(burn.signedTx!, 'hex')));
		await e.freighter.waitForConfirmation(burn.id);
		expect(
			(await e.freighter.listAssets()).some(
				(a) =>
					a.anchorOutPoint.startsWith(`${burnId}:`) &&
					a.spent &&
					a.anchorKeyDescriptor
			)
		).equal(true);
		expect(protectedBeforeWait(burnId)).deep.equal(await owned(burnId));

		await e.minter.queue({
			name: 'later',
			type: AssetType.Normal,
			amount: 5n
		});
		const mint = await e.minter.finalize({ feeRate: 1 });
		await e.minter.waitForConfirmation(mint.batchId);
		const anchor = formatOutPoint(mint.anchorOutPoint);
		expect(protectedBeforeWait(anchor.split(':')[0])).deep.equal([anchor]);
	});

	it('protects new anchors when a send or mint broadcast fails after reaching the wallet', async () => {
		const e = await env(1, true);
		const protects: string[] = [];
		e.cfg.wallet.protectAnchor = async (op): Promise<void> => {
			protects.push(op);
		};
		const base = e.wallet.broadcast.bind(e.wallet);
		e.wallet.broadcast = async (tx): Promise<void> => {
			await base(tx);
			throw new Error('connection lost after broadcast');
		};
		const lastId = (): string => displayTxid(e.wallet.broadcasts.at(-1)!);
		const protectedOf = (id: string): string[] =>
			[...new Set(protects.filter((op) => op.startsWith(`${id}:`)))].sort();

		const p = await e.freighter.queueSend({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		await rejection(e.freighter.advance(p.id));
		const sendId = lastId();
		const atSend = protectedOf(sendId);

		await e.minter.queue({ name: 'later', type: AssetType.Normal, amount: 5n });
		await rejection(e.minter.finalize({ feeRate: 1 }));
		const mintId = lastId();
		const atMint = protectedOf(mintId);

		e.wallet.broadcast = base;
		await e.freighter.waitForConfirmation(p.id);
		const owned = [
			...new Set(
				(await e.freighter.listAssets())
					.filter(
						(a) =>
							a.anchorOutPoint.startsWith(`${sendId}:`) && a.anchorKeyDescriptor
					)
					.map((a) => a.anchorOutPoint)
			)
		].sort();
		expect(owned).not.empty;
		expect(atSend).deep.equal(owned);

		const [mint] = await e.minter.resume();
		expect(atMint).deep.equal([formatOutPoint(mint.result!.anchorOutPoint)]);
	});
});

describe('tapfreighter ownership proofs', () => {
	const challenge = Buffer.alloc(32, 0x5a);
	const unhex = (s: string): Buffer => Buffer.from(s, 'hex');
	const rejection = async (pending: Promise<unknown>): Promise<unknown> => {
		try {
			await pending;
		} catch (error) {
			return error;
		}
		return expect.fail('resolved');
	};
	const expectCode = async (
		pending: Promise<unknown>,
		code: TapErrorCode
	): Promise<void> => {
		const error = await rejection(pending);
		expect(isTapError(error, code), String(error)).equal(true);
	};
	const requestFor = (
		a: OwnedAssetRecord,
		withChallenge: Buffer | null = challenge
	): OwnershipProofRequest => ({
		assetId: unhex(a.assetId),
		scriptKey: unhex(a.scriptKey),
		anchorOutPoint: a.anchorOutPoint,
		...(withChallenge ? { challenge: withChallenge } : {})
	});
	/** Signs with a key of another wallet, whatever key it is asked for. */
	const foreignSigner = async (): Promise<AssetSigner> => {
		const other = new TestKeys(Buffer.alloc(32, 99));
		const key = await other.deriveNextKey(TAPROOT_ASSETS_KEY_FAMILY);
		return {
			signVirtualTx: (req) => other.signVirtualTx({ ...req, key })
		};
	};

	it('proves a minted asset for one challenge only, without changing state', async () => {
		const e = await env(1);
		const [a] = await e.freighter.listAssets();
		const broadcasts = e.wallet.broadcasts.length;
		const ctx = e.freighter.verifierContext();
		const bytes = await e.freighter.proveOwnership(requestFor(a));
		const snapshot = await verifyOwnership(bytes, { ...ctx, challenge });
		expect(assetId(snapshot.asset).toString('hex')).equal(a.assetId);
		expect(formatOutPoint(snapshot.outPoint)).equal(a.anchorOutPoint);
		await expectCode(
			verifyOwnership(bytes, { ...ctx, challenge: Buffer.alloc(32, 0x5b) }),
			ProofErrorCode.InvalidChallengeWitness
		);
		await expectCode(
			verifyOwnership(bytes, ctx),
			ProofErrorCode.InvalidChallengeWitness
		);
		// Without a challenge the proof pays to the bare NUMS key.
		const open = await e.freighter.proveOwnership(requestFor(a, null));
		await verifyOwnership(open, ctx);
		await expectCode(
			verifyOwnership(open, { ...ctx, challenge }),
			ProofErrorCode.InvalidChallengeWitness
		);
		expect(await e.freighter.listAssets()).deep.equal([a]);
		expect(e.wallet.broadcasts.length).equal(broadcasts);
	});

	it('proves a received V2 output and the change of a send, and refuses the spent input', async () => {
		const e = await env(1);
		const [minted] = await e.freighter.listAssets();
		const addr = await address(e, 400n, AddressVersion.V2);
		const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(p.id);
		await e.receiver.receive(addr);
		const [received] = await e.receiver.listAssets();
		expect(received.scriptKeyTweak).to.not.equal(undefined);
		const change = (await e.freighter.listAssets()).find((a) => !a.spent)!;
		for (const [freighter, a] of [
			[e.receiver, received],
			[e.freighter, change]
		] as const) {
			const bytes = await freighter.proveOwnership({
				...requestFor(a),
				anchorOutPoint: undefined
			});
			const snapshot = await verifyOwnership(bytes, {
				...freighter.verifierContext(),
				challenge
			});
			expect(formatOutPoint(snapshot.outPoint)).equal(a.anchorOutPoint);
			expect(snapshot.asset.amount).equal(BigInt(a.amount));
		}
		await expectCode(
			e.freighter.proveOwnership(requestFor(minted)),
			TapfreighterErrorCode.AnchorSpent
		);
	});

	it('rejects a proof without a challenge witness and a challenge that is not 32 bytes', async () => {
		const e = await env(1);
		const [a] = await e.freighter.listAssets();
		const ctx = e.freighter.verifierContext();
		const plain = encodeProof(
			fileLastProof(
				decodeFile(
					await e.freighter.exportProof(
						unhex(a.assetId),
						unhex(a.scriptKey),
						a.anchorOutPoint
					)
				)
			)
		);
		for (const opts of [ctx, { ...ctx, challenge }])
			await expectCode(
				verifyOwnership(plain, opts),
				ProofErrorCode.MissingChallengeWitness
			);
		const short = Buffer.alloc(31, 1);
		await expectCode(
			e.freighter.proveOwnership(requestFor(a, short)),
			ProofErrorCode.InvalidChallenge
		);
		const bytes = await e.freighter.proveOwnership(requestFor(a));
		await expectCode(
			verifyOwnership(bytes, { ...ctx, challenge: short }),
			ProofErrorCode.InvalidChallenge
		);
	});

	it('cannot produce a verifying proof without the script key', async () => {
		const e = await env(1);
		const [a] = await e.freighter.listAssets();
		const req = requestFor(a);
		const file = await e.freighter.exportProof(
			req.assetId,
			req.scriptKey,
			a.anchorOutPoint
		);
		// A wallet holding the proof but not the key imports it watch-only.
		await e.receiver.importProof(file);
		await expectCode(
			e.receiver.proveOwnership(req),
			TapfreighterErrorCode.NotOwned
		);
		// The same records behind a key ring that did not derive the key.
		const strangerKeys = new TestKeys(Buffer.alloc(32, 99));
		await expectCode(
			new Freighter({
				...e.cfg,
				keyRing: strangerKeys,
				signer: strangerKeys
			}).proveOwnership(req),
			TapfreighterErrorCode.NotOwned
		);
		// A signer holding some other key produces a witness the VM rejects.
		const signer = await foreignSigner();
		await expectCode(
			new Freighter({ ...e.cfg, signer }).proveOwnership(req),
			VmErrorCode.InvalidTransferWitness
		);
		// The same witness attached by hand fails verification.
		const proof = fileLastProof(decodeFile(file));
		const record = (await e.freighter.listAssets())[0];
		const pkt = ownershipProofPacket(proof.asset, challenge, 'taprt', {
			rawKey: toPsbtKeyDescriptor(keyFromRecord(record.scriptKeyDescriptor!)),
			tweak: Buffer.alloc(0)
		});
		const [vIn] = pkt.inputs;
		const out = pkt.outputs[0].asset!;
		const { tx } = virtualTx(
			out,
			newInputSet([{ prevId: vIn.prevId, asset: vIn.asset! }])
		);
		const forged = encodeProof({
			...proof,
			challengeWitness: await createTaprootSignature(vIn, tx, out, 0, signer)
		});
		await expectCode(
			verifyOwnership(forged, {
				...e.freighter.verifierContext(),
				challenge
			}),
			ProofErrorCode.InvalidChallengeWitness
		);
	});

	it('refuses a challenge witness whose signature leaves the challenge out', async () => {
		const e = await env(1);
		const [a] = await e.freighter.listAssets();
		const ctx = e.freighter.verifierContext();
		const proof = fileLastProof(
			decodeFile(
				await e.freighter.exportProof(
					unhex(a.assetId),
					unhex(a.scriptKey),
					a.anchorOutPoint
				)
			)
		);
		// Signs for `challenge` with the owner's key and the given sighash type.
		const proveWith = async (sighashType: number): Promise<Buffer> => {
			const pkt = ownershipProofPacket(proof.asset, challenge, 'taprt', {
				rawKey: toPsbtKeyDescriptor(keyFromRecord(a.scriptKeyDescriptor!)),
				tweak: Buffer.alloc(0)
			});
			const [vIn] = pkt.inputs;
			vIn.sighashType = sighashType;
			const out = pkt.outputs[0].asset!;
			const { tx } = virtualTx(
				out,
				newInputSet([{ prevId: vIn.prevId, asset: vIn.asset! }])
			);
			return encodeProof({
				...proof,
				challengeWitness: await createTaprootSignature(
					vIn,
					tx,
					out,
					0,
					e.cfg.signer
				)
			});
		};
		const others = [Buffer.alloc(32, 0x5b), undefined];
		for (const sighashType of [
			SigHashType.None,
			SigHashType.None | SigHashType.AnyOneCanPay
		]) {
			const bytes = await proveWith(sighashType);
			for (const c of [challenge, ...others]) {
				await expectCode(
					verifyOwnership(bytes, { ...ctx, challenge: c }),
					ProofErrorCode.InvalidChallengeWitness
				);
				await expectCode(
					verifyProof(decodeProof(bytes), undefined, ctx, {
						challengeBytes: c
					}),
					ProofErrorCode.InvalidChallengeWitness
				);
			}
		}
		for (const sighashType of [
			SigHashType.Default,
			SigHashType.All,
			SigHashType.Single,
			SigHashType.All | SigHashType.AnyOneCanPay
		]) {
			const bytes = await proveWith(sighashType);
			await verifyOwnership(bytes, { ...ctx, challenge });
			for (const c of others)
				await expectCode(
					verifyOwnership(bytes, { ...ctx, challenge: c }),
					ProofErrorCode.InvalidChallengeWitness
				);
		}
	});
});

describe('tapfreighter with V1 split trees', () => {
	const requiresV1 = (error: unknown): boolean =>
		isTapError(error, VmErrorCode.SplitTreeV1Required);
	/** The same wallet and stores, from the version that makes V1 split trees. */
	const updated = (cfg: FreighterConfig): Freighter =>
		new Freighter({ ...cfg, splitTreeActivationHeight: 1 });

	for (const stop of [
		SendState.VirtualSign,
		SendState.AnchorSign,
		SendState.VerifyPreBroadcast,
		SendState.StorePreBroadcast
	])
		it(`does not broadcast a send stored at state ${stop} with a V0 split tree`, async () => {
			const e = await env(1);
			const addr = await address(e, 400n);
			const p = await e.freighter.queueSend({ addresses: [addr], feeRate: 1 });
			await e.freighter.advance(p.id, stop);
			const broadcasts = e.wallet.broadcastTxids().size;
			const freighter = updated(e.cfg);
			const [outcome] = await freighter.resume();
			expect(requiresV1(outcome.error), String(outcome.error)).equal(true);
			expect(outcome.state).lessThan(SendState.Broadcast);
			expect(e.wallet.broadcastTxids().size).equal(broadcasts);

			await freighter.cancel(p.id);
			const again = await freighter.send({ addresses: [addr], feeRate: 1 });
			await freighter.waitForConfirmation(again.id);
			await updated(e.receiverCfg).receive(addr);
			expect((await e.receiver.listBalances())[0].balance).equal(400n);
			expect((await freighter.listBalances())[0].balance).equal(600n);
		});

	it('takes a V1 split tree at every height, and a V0 one below the height', async () => {
		for (const [from, to] of [
			[undefined, undefined],
			[undefined, 1_000_000],
			[1, undefined],
			[1_000_000, undefined],
			[1_000_000, 1_000_000]
		]) {
			const e = await env(1);
			const freighter = new Freighter({
				...e.cfg,
				splitTreeActivationHeight: from
			});
			const receiver = new Freighter({
				...e.receiverCfg,
				splitTreeActivationHeight: to
			});
			const addr = await address(e, 400n);
			const p = await freighter.send({ addresses: [addr], feeRate: 1 });
			await freighter.waitForConfirmation(p.id);
			await receiver.receive(addr);
			expect((await receiver.listBalances())[0].balance).equal(400n);
		}
	});

	it('keeps a verified file under both heights it was verified with', () => {
		const heights = [undefined, 1, 2];
		const keys = heights.flatMap((activationHeight) =>
			heights.map((splitTreeActivationHeight) =>
				VerifiedFiles.key(Buffer.from('file'), {
					activationHeight,
					splitTreeActivationHeight
				})
			)
		);
		expect(new Set(keys).size).equal(keys.length);
	});
});

describe('tapfreighter with units left in the older proof format', () => {
	const E = TapfreighterErrorCode;
	type Env = Awaited<ReturnType<typeof env>>;
	/** The block of the last transfer `left` makes with V0 split trees. */
	const LAST = 103;
	/** The same wallet and stores, on a network with that activation height. */
	const updated = (
		cfg: FreighterConfig,
		splitTreeActivationHeight: number | undefined = LAST
	): Freighter => new Freighter({ ...cfg, splitTreeActivationHeight });
	const live = async (cfg: FreighterConfig): Promise<OwnedAssetRecord[]> =>
		(await cfg.stores.assets.listAssets()).filter(
			(a) => !a.spent && !a.watchOnly
		);
	/** What a wallet holds, and what refuses it. */
	const held = async (cfg: FreighterConfig): Promise<Record<string, unknown>> =>
		Object.fromEntries(
			(await live(cfg)).map((a) => [a.amount, a.refused ?? 'good'])
		);
	const balances = async (f: Freighter): Promise<Record<string, bigint>> =>
		Object.fromEntries(
			(await f.listBalances()).map((b) => [b.name, b.balance])
		);
	const failure = async (run: Promise<unknown>): Promise<TapError> => {
		try {
			await run;
		} catch (error) {
			expect(error).instanceOf(TapError);
			return error as TapError;
		}
		return expect.fail('resolved');
	};
	const own = async (e: Env, amount: bigint): Promise<TapAddress> => {
		const flow = (await e.minter.listAssets()).find(
			(a) => a.name === 'flow asset'
		)!;
		return e.freighter.createAddress({
			genesis: decodeAsset(Buffer.from(flow.asset, 'hex')).genesis,
			amount,
			proofCourierAddr: 'universerpc://localhost:10029'
		});
	};
	/**
	 * A wallet of an earlier version with 300 of one asset in block 102, and
	 * from a transfer in block 103 its 600 and its 100. The 100 share their
	 * output with 123 of another asset, which was moved whole.
	 */
	const left = async (): Promise<{ e: Env; at: Record<string, string> }> => {
		const e = await env(1, true);
		for (const amount of [300n, 600n]) {
			const p = await e.freighter.send({
				addresses: [await own(e, amount)],
				feeRate: 1
			});
			await e.freighter.waitForConfirmation(p.id);
		}
		expect(await e.cfg.chain.currentHeight()).equal(LAST);
		const at = Object.fromEntries(
			(await live(e.cfg)).map((a) => [a.amount, a.anchorOutPoint])
		);
		expect(Object.keys(at).sort()).deep.equal(['100', '123', '300', '600']);
		expect(at['100']).equal(at['123']);
		return { e, at };
	};

	it('marks what an activation height refuses, and goes on with the rest', async () => {
		const { e, at } = await left();
		const counts = countChain(e.cfg.chain);
		const freighter = updated(e.cfg);
		const changed = await freighter.reconcile();
		expect(changed.map((a) => [a.amount, a.refused]).sort()).deep.equal([
			['100', 'old-format'],
			['600', 'old-format']
		]);
		expect(await held(e.cfg)).deep.equal({
			100: 'old-format',
			600: 'old-format',
			300: 'good',
			123: 'good'
		});
		expect(await balances(freighter)).deep.equal({
			'flow asset': 300n,
			passive: 123n
		});
		// Its outputs are the wallet's still, each with what it holds.
		const utxos = new Map(
			(await freighter.listUtxos()).map((u) => [
				u.outPoint,
				Object.fromEntries(u.assets.map((a) => [`${a.amount}`, a.refused]))
			])
		);
		expect(utxos.get(at['300'])).deep.equal({ 300: undefined });
		expect(utxos.get(at['600'])).deep.equal({ 600: 'old-format' });
		expect(utxos.get(at['100'])).deep.equal({
			100: 'old-format',
			123: undefined
		});

		// Once found it is not verified on each pass again.
		counts.reset();
		expect(await freighter.reconcile()).deep.equal([]);
		const again = counts.headers;
		expect(await freighter.reconcile()).deep.equal([]);
		expect(counts.headers - again).equal(again);
		counts.reset();
		await updated(e.cfg).reconcile();
		expect(counts.headers).greaterThan(again);
	});

	it('looks at each record of an output, in whatever order the store has them', async () => {
		for (const turned of [false, true]) {
			const { e } = await left();
			const { assets } = e.cfg.stores;
			const list = assets.listAssets.bind(assets);
			assets.listAssets = async (filter): Promise<OwnedAssetRecord[]> => {
				const all = [...(await list(filter))];
				return turned ? all.reverse() : all;
			};
			await updated(e.cfg).reconcile();
			expect(await held(e.cfg)).deep.equal({
				100: 'old-format',
				600: 'old-format',
				300: 'good',
				123: 'good'
			});
			await updated(e.cfg, LAST + 1).reconcile();
			expect(Object.values(await held(e.cfg))).deep.equal(
				Array(4).fill('good')
			);
		}
	});

	it('marks nothing one block below the height, and clears a mark once the proof passes', async () => {
		const { e } = await left();
		const below = updated(e.cfg, LAST + 1);
		expect(await below.reconcile()).deep.equal([]);
		expect((await balances(below))['flow asset']).equal(1000n);

		await updated(e.cfg).reconcile();
		expect((await balances(below))['flow asset']).equal(300n);
		const cleared = await below.reconcile();
		expect(cleared.map((a) => [a.amount, a.refused]).sort()).deep.equal([
			['100', undefined],
			['600', undefined]
		]);
		expect((await balances(below))['flow asset']).equal(1000n);
	});

	it('still ends a pass at any other failure of the record that stands for its output', async () => {
		const { e, at } = await left();
		const [record] = (await live(e.cfg)).filter((a) => a.amount === '300');
		await e.cfg.stores.proofs.putProofFile(
			record.assetId,
			record.scriptKey,
			Buffer.from('not a proof file'),
			at['300']
		);
		await failure(updated(e.cfg).reconcile());
	});

	it('sends what is left, and never what is refused', async () => {
		const { e, at } = await left();
		// Not reconciled yet: selection finds out by itself.
		const freighter = updated(e.cfg);
		const receiver = updated(e.receiverCfg);
		const send = async (
			amount: bigint,
			selection?: SendRequest['selection']
		): Promise<SendParcel> =>
			freighter.send({
				addresses: [await address(e, amount)],
				feeRate: 1,
				selection
			});
		const named = await failure(send(50n, { inputs: [at['600']] }));
		expect(named.code).equal(E.InputUnavailable);
		expect(named.message).match(/older format/);
		const short = await failure(send(400n));
		expect(short.code).equal(E.InsufficientBalance);
		expect(await held(e.cfg)).deep.include({
			600: 'old-format',
			100: 'old-format'
		});
		const { assetId: id } = (await live(e.cfg)).find(
			(a) => a.amount === '300'
		)!;
		expect(
			(
				await failure(
					freighter.consolidate({
						assetId: Buffer.from(id, 'hex'),
						feeRate: 1
					})
				)
			).code
		).equal(E.InvalidRequest);

		const strategy = SelectionStrategy.LargestFirst;
		const addr = await address(e, 200n);
		const p = await freighter.send({
			addresses: [addr],
			feeRate: 1,
			selection: { strategy }
		});
		expect(p.inputs!.map((a) => a.amount)).deep.equal(['300']);
		await freighter.waitForConfirmation(p.id);
		await receiver.receive(addr);
		expect((await balances(receiver))['flow asset']).equal(200n);
		expect((await balances(freighter))['flow asset']).equal(100n);
	});

	it('says why units that share an output with refused ones cannot be sent yet', async () => {
		const { e, at } = await left();
		const freighter = updated(e.cfg);
		const passive = (await live(e.cfg)).find((a) => a.amount === '123')!;
		const addr = await e.receiver.createAddress({
			genesis: decodeAsset(Buffer.from(passive.asset, 'hex')).genesis,
			amount: 23n,
			proofCourierAddr: 'universerpc://localhost:10029'
		});
		// The first time the refused ones are found while they are carried along.
		for (const selection of [undefined, undefined, { inputs: [at['123']] }]) {
			const error = await failure(
				freighter.send({ addresses: [addr], feeRate: 1, selection })
			);
			expect(error.code).equal(E.InputUnavailable);
			expect(error.message).match(/also hold.* older format/);
		}
		const tooMany = await e.receiver.createAddress({
			genesis: decodeAsset(Buffer.from(passive.asset, 'hex')).genesis,
			amount: 124n,
			proofCourierAddr: 'universerpc://localhost:10029'
		});
		const error = await failure(
			freighter.send({ addresses: [tooMany], feeRate: 1 })
		);
		expect(error.code).equal(E.InsufficientBalance);
	});

	it('finishes a transfer an earlier version has broadcast, and marks what it left', async () => {
		const e = await env(1, true);
		// In block 102, from the mint, and in block 103 from its change.
		const first = await e.freighter.send({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		await e.freighter.waitForConfirmation(first.id);
		const second = await address(e, 100n);
		const p = await e.freighter.send({ addresses: [second], feeRate: 1 });
		expect(p.state).equal(SendState.WaitTxConf);

		const freighter = updated(e.cfg, 102);
		const [outcome] = await freighter.resume();
		expect(outcome.error).equal(undefined);
		expect(outcome.state).equal(SendState.Complete);
		expect(await held(e.cfg)).deep.equal({
			500: 'old-format',
			123: 'good'
		});
		expect(await balances(freighter)).deep.equal({ passive: 123n });
		expect(
			(await e.cfg.stores.assets.listAssets()).some((a) => a.reservedBy)
		).equal(false);
		// An updated wallet refuses it, and one that is not updated takes it.
		const refused = await failure(updated(e.receiverCfg, 102).receive(second));
		expect(refused.code).equal(VmErrorCode.SplitTreeV1Required);
		await e.receiver.receive(second);
		expect((await e.receiver.listBalances())[0].balance).equal(100n);
	});

	it('marks refused units in the output that an earlier version moved them to whole', async () => {
		const { e, at } = await left();
		const burnt = (await live(e.cfg)).find((a) => a.amount === '123')!;
		// It divides nothing itself: all of one asset is burnt, and the 100 of
		// the other move along.
		const p = await e.freighter.queueBurn({
			assetId: Buffer.from(burnt.assetId, 'hex'),
			amount: 123n,
			feeRate: 1
		});
		await e.freighter.advance(p.id, SendState.WaitTxConf);
		const freighter = updated(e.cfg);
		const [outcome] = await freighter.resume();
		expect(outcome.error).equal(undefined);
		expect(outcome.state).equal(SendState.Complete);
		const moved = (await live(e.cfg)).find((a) => a.amount === '100')!;
		expect(moved.anchorOutPoint).not.equal(at['100']);
		expect(moved.refused).equal('old-format');
		await freighter.reconcile();
		expect(await balances(freighter)).deep.equal({ 'flow asset': 300n });
	});

	for (const [height, refused] of [
		[LAST, 'old-format'],
		[LAST + 1, 'good']
	] as const)
		it(`finishes a merge of all its units that an earlier version has broadcast (${refused})`, async () => {
			const { e } = await left();
			const part = (await live(e.cfg)).find((a) => a.amount === '600')!;
			const p = await e.freighter.queueConsolidate({
				assetId: Buffer.from(part.assetId, 'hex'),
				feeRate: 1
			});
			await e.freighter.advance(p.id, SendState.WaitTxConf);
			const freighter = updated(e.cfg, height);
			const [outcome] = await freighter.resume();
			expect(outcome.error).equal(undefined);
			expect(outcome.state).equal(SendState.Complete);
			const marks = { 1000: refused, 123: 'good' };
			expect(await held(e.cfg)).deep.equal(marks);
			await freighter.reconcile();
			expect(await held(e.cfg)).deep.equal(marks);
		});

	describe('and a signed transfer of an earlier version', () => {
		/** The block after the mint of `env`. */
		const NEXT = 102;
		const flow = async (e: Env): Promise<Buffer> =>
			Buffer.from(
				(await live(e.cfg)).find((a) => a.name === 'flow asset')!.assetId,
				'hex'
			);
		const kinds: [string, (e: Env) => Promise<SendParcel>][] = [
			[
				'a send',
				async (e): Promise<SendParcel> =>
					e.freighter.queueSend({
						addresses: [await address(e, 400n)],
						feeRate: 1
					})
			],
			[
				'a burn',
				async (e): Promise<SendParcel> =>
					e.freighter.queueBurn({
						assetId: await flow(e),
						amount: 400n,
						feeRate: 1
					})
			]
		];
		/** What the wallet was asked to send, to hold back and to give free. */
		const watched = (
			e: Env
		): { sent: MsgTx[]; coins: Set<string>; anchors: Set<string> } => {
			const seen = {
				sent: [] as MsgTx[],
				coins: new Set<string>(),
				anchors: new Set<string>()
			};
			const { wallet } = e.cfg;
			const fund = wallet.fundTransfer.bind(wallet);
			wallet.fundTransfer = async (
				template,
				feeRate,
				id,
				limits
			): ReturnType<TransferWallet['fundTransfer']> => {
				seen.coins.add(id!);
				return fund(template, feeRate, id, limits);
			};
			wallet.releaseFunding = async (id): Promise<void> => {
				seen.coins.delete(id);
			};
			wallet.protectAnchor = async (at): Promise<void> => {
				seen.anchors.add(at);
			};
			wallet.releaseAnchor = async (at): Promise<void> => {
				seen.anchors.delete(at);
			};
			const send = wallet.broadcast.bind(wallet);
			wallet.broadcast = async (tx): Promise<void> => {
				seen.sent.push(tx);
				await send(tx);
			};
			return seen;
		};
		/** Leaves `parcel` at Broadcast, its transaction out or not. */
		const failed = async (
			e: Env,
			parcel: SendParcel,
			out: boolean
		): Promise<void> => {
			const { wallet } = e.cfg;
			const send = wallet.broadcast;
			wallet.broadcast = async (tx): Promise<void> => {
				if (out) await send(tx);
				throw new Error('the server is away');
			};
			await failure2(e.freighter.advance(parcel.id));
			wallet.broadcast = send;
			expect((await e.freighter.getParcel(parcel.id)).state).equal(
				SendState.Broadcast
			);
		};
		const failure2 = async (run: Promise<unknown>): Promise<Error> => {
			try {
				await run;
			} catch (error) {
				return error as Error;
			}
			return expect.fail('resolved');
		};
		/** Leaves `parcel` at WaitTxConf, its transaction in the mempool or not. */
		const waiting = async (
			e: Env,
			parcel: SendParcel,
			out: boolean
		): Promise<void> => {
			await e.freighter.advance(parcel.id, SendState.WaitTxConf);
			if (!out) e.wallet.broadcasts.pop();
		};
		const stops: [string, typeof failed][] = [
			['its broadcast failed', failed],
			['it left the mempool', waiting]
		];
		const reservedBy = async (e: Env): Promise<(string | undefined)[]> => [
			...new Set((await live(e.cfg)).map((a) => a.reservedBy))
		];

		for (const [kind, queue] of kinds)
			for (const [why, stop] of stops) {
				it(`never sends ${kind} that is not out, and cancels it (${why})`, async () => {
					const e = await env(1, true);
					const seen = watched(e);
					const p = await queue(e);
					await stop(e, p, false);
					const before = seen.sent.length;
					const { state } = await e.freighter.getParcel(p.id);

					const freighter = updated(e.cfg, NEXT);
					const [outcome] = await freighter.resume();
					expect((outcome.error as TapError).code).equal(
						VmErrorCode.SplitTreeV1Required
					);
					expect(outcome.state).equal(state);
					expect(
						(await failure(freighter.waitForConfirmation(p.id))).message
					).match(/cancel/);
					expect(seen.sent.length).equal(before);
					expect(await reservedBy(e)).deep.equal([p.id]);
					expect([...seen.coins]).deep.equal([`send:${p.id}`]);

					expect((await freighter.cancel(p.id)).state).equal(
						SendState.Cancelled
					);
					expect(await reservedBy(e)).deep.equal([undefined]);
					expect(seen.coins.size).equal(0);
					expect(await freighter.resume()).deep.equal([]);

					// The same units go out again, in the newer format.
					const addr = await address(e, 400n);
					const again = await freighter.send({ addresses: [addr], feeRate: 1 });
					await freighter.waitForConfirmation(again.id);
					await updated(e.receiverCfg, NEXT).receive(addr);
					expect(await held(e.cfg)).deep.equal({ 600: 'good', 123: 'good' });
				});

				it(`sends ${kind} below the height, as before (${why})`, async () => {
					const e = await env(1, true);
					const seen = watched(e);
					const p = await queue(e);
					await stop(e, p, false);
					const before = seen.sent.length;
					const freighter = updated(e.cfg, NEXT + 1);
					expect((await failure(freighter.cancel(p.id))).code).equal(
						E.NotCancellable
					);
					const [outcome] = await freighter.resume();
					expect(outcome.state).equal(SendState.Complete);
					expect(seen.sent.length).equal(before + 1);
					expect(await held(e.cfg)).deep.equal({ 600: 'good', 123: 'good' });
				});

				it(`follows ${kind} that is out, and never sends it again (${why})`, async () => {
					const e = await env(1, true);
					const seen = watched(e);
					const p = await queue(e);
					await stop(e, p, true);
					const before = seen.sent.length;
					seen.anchors.clear();
					const freighter = updated(e.cfg, NEXT);
					expect((await failure(freighter.cancel(p.id))).code).equal(
						E.NotCancellable
					);
					const [outcome] = await freighter.resume();
					expect(outcome.state).equal(SendState.Complete);
					expect(seen.sent.length).equal(before);
					// What it made is kept out of the wallet's own payments.
					expect(seen.anchors.size).greaterThan(0);
					expect(await held(e.cfg)).deep.equal({
						600: 'old-format',
						123: 'good'
					});
				});

				it(`does nothing with ${kind} while the server does not answer (${why})`, async () => {
					const e = await env(1, true);
					const seen = watched(e);
					const p = await queue(e);
					await stop(e, p, false);
					const before = seen.sent.length;
					const { state } = await e.freighter.getParcel(p.id);
					const server = lateServer(e);
					server.late = false;
					server.gone = true;
					const freighter = updated(e.cfg, NEXT);
					for (const run of [
						freighter.waitForConfirmation(p.id),
						freighter.cancel(p.id)
					])
						expect((await failure2(run)).message).equal('the server is gone');
					expect(seen.sent.length).equal(before);
					expect((await freighter.getParcel(p.id)).state).equal(state);
					expect(await reservedBy(e)).deep.equal([p.id]);
					server.gone = false;
					expect((await freighter.cancel(p.id)).state).equal(
						SendState.Cancelled
					);
				});
			}

		it('follows one that has any anchor spent', async () => {
			const { e } = await left();
			const seen = watched(e);
			const p = await e.freighter.queueSend({
				addresses: [await address(e, 700n)],
				feeRate: 1
			});
			await failed(e, p, false);
			const { inputs } = await e.freighter.getParcel(p.id);
			const anchors = [...new Set(inputs!.map((a) => a.anchorOutPoint))];
			expect(anchors.length).greaterThan(1);
			const before = seen.sent.length;
			await spendExternally(e, anchors[anchors.length - 1]);
			const freighter = updated(e.cfg, LAST + 1);
			expect((await failure(freighter.cancel(p.id))).code).equal(
				E.NotCancellable
			);
			expect(
				(await failure2(freighter.waitForConfirmation(p.id))).message
			).match(/not in the mempool/);
			expect(seen.sent.length).equal(before + 1);
			expect((await freighter.getParcel(p.id)).state).equal(
				SendState.WaitTxConf
			);
		});

		it('sends one that divides no units, as before', async () => {
			const e = await env(1);
			const seen = watched(e);
			const p = await e.freighter.queueBurn({
				assetId: await flow(e),
				amount: 1000n,
				feeRate: 1
			});
			await failed(e, p, false);
			const before = seen.sent.length;
			const freighter = updated(e.cfg, NEXT);
			expect((await failure(freighter.cancel(p.id))).code).equal(
				E.NotCancellable
			);
			const [outcome] = await freighter.resume();
			expect(outcome.error).equal(undefined);
			expect(outcome.state).equal(SendState.Complete);
			expect(seen.sent.length).equal(before + 1);
		});

		it('sends its own again once it left the mempool', async () => {
			const e = await env(1);
			const seen = watched(e);
			const freighter = updated(e.cfg, NEXT);
			const p = await freighter.send({
				addresses: [await address(e, 400n)],
				feeRate: 1
			});
			e.wallet.broadcasts.pop();
			const before = seen.sent.length;
			expect((await failure(freighter.cancel(p.id))).code).equal(
				E.NotCancellable
			);
			const [outcome] = await updated(e.cfg, NEXT).resume();
			expect(outcome.state).equal(SendState.Complete);
			expect(seen.sent.length).equal(before + 1);
			expect(await held(e.cfg)).deep.equal({ 600: 'good' });
		});

		it('gives an anchor free that one which is not out holds', async () => {
			const e = await env(1);
			const p = await e.freighter.queueSend({
				addresses: [await address(e, 400n)],
				feeRate: 1
			});
			await failed(e, p, false);
			const [{ anchorOutPoint: at }] = await live(e.cfg);
			expect(
				(await failure(updated(e.cfg, NEXT + 1).releaseLease(at))).code
			).equal(E.NotCancellable);
			const freighter = updated(e.cfg, NEXT);
			expect(await freighter.releaseLease(at)).deep.equal([p.id]);
			expect((await freighter.getParcel(p.id)).state).equal(
				SendState.Cancelled
			);
			expect(await reservedBy(e)).deep.equal([undefined]);
		});

		describe('that was cancelled while the server did not show it', () => {
			const state = async (e: Env, id: string): Promise<SendState> =>
				(await e.freighter.getParcel(id)).state;
			/**
			 * Queues with `queue` as the earlier version did, sends it, and
			 * cancels it after the update while the server has lost it. Gives
			 * back what puts its transaction on the network's side again.
			 */
			const cancelled = async (
				e: Env,
				queue: (e: Env) => Promise<SendParcel>,
				height = NEXT
			): Promise<{ id: string; tx: MsgTx; freighter: Freighter }> => {
				const { id } = await queue(e);
				await e.freighter.advance(id, SendState.WaitTxConf);
				const tx = e.wallet.broadcasts.pop()!;
				const freighter = updated(e.cfg, height);
				expect((await freighter.cancel(id)).state).equal(SendState.Cancelled);
				expect(await reservedBy(e)).deep.equal([undefined]);
				return { id, tx, freighter };
			};
			/** Refuses, as a node does, what spends an input another spends. */
			const refusing = (e: Env): void => {
				const { wallet } = e.cfg;
				const send = wallet.broadcast.bind(wallet);
				wallet.broadcast = async (tx): Promise<void> => {
					const spent = new Set(
						e.wallet.broadcasts
							.filter((other) => !txid(other).equals(txid(tx)))
							.flatMap((other) =>
								other.txIn.map((input) => formatOutPoint(input.prevOut))
							)
					);
					if (tx.txIn.some((input) => spent.has(formatOutPoint(input.prevOut))))
						throw new Error('bad-txns-inputs-missingorspent');
					await send(tx);
				};
			};
			for (const [kind, queue] of kinds) {
				it(`follows ${kind} to its end once it shows after all`, async () => {
					const e = await env(1, true);
					const seen = watched(e);
					const { id, tx, freighter } = await cancelled(e, queue);
					expect(await freighter.reconcile()).deep.equal([]);
					expect(await state(e, id)).equal(SendState.Cancelled);
					expect(await balances(freighter)).deep.equal({
						'flow asset': 1000n,
						passive: 123n
					});

					e.wallet.broadcasts.push(tx);
					const before = seen.sent.length;
					const again = updated(e.cfg, NEXT);
					const changed = await again.reconcile();
					expect(
						changed.map((a) => [a.amount, a.reservedBy]).sort()
					).deep.equal([
						['1000', id],
						['123', id]
					]);
					const back = await again.getParcel(id);
					expect(back.state).equal(SendState.WaitTxConf);
					expect(back.mayBeOut).equal(undefined);
					expect(await reservedBy(e)).deep.equal([id]);
					expect(await again.reconcile()).deep.equal([]);

					const [outcome] = await again.resume();
					expect(outcome.error).equal(undefined);
					expect(outcome.state).equal(SendState.Complete);
					expect(seen.sent.length).equal(before);
					expect(await held(e.cfg)).deep.equal({
						600: 'old-format',
						123: 'good'
					});
					expect(await balances(again)).deep.equal({ passive: 123n });
					expect(await again.reconcile()).deep.equal([]);
				});
			}

			it('takes it back when a pass has already found its units spent', async () => {
				const e = await env(1, true);
				const { id, tx, freighter } = await cancelled(e, kinds[0][1]);
				// The server lists what is spent before what it was spent to.
				const server = lateServer(e);
				await freighter.reconcile();
				expect((await live(e.cfg)).map((a) => a.spentExternally)).deep.equal([
					true,
					true
				]);
				expect(await state(e, id)).equal(SendState.Cancelled);
				server.late = false;
				e.wallet.broadcasts.push(tx);
				await freighter.reconcile();
				expect(await state(e, id)).equal(SendState.WaitTxConf);
				expect((await live(e.cfg)).map((a) => a.spentExternally)).deep.equal([
					undefined,
					undefined
				]);
			});

			it('is found by any output that nobody has spent yet', async () => {
				for (const kept of [0, 1]) {
					const e = await env(1, true);
					const { id, tx, freighter } = await cancelled(e, kinds[0][1]);
					e.wallet.broadcasts.push(tx);
					expect(tx.txOut.length).equal(2);
					await spendExternally(
						e,
						formatOutPoint({ hash: txid(tx), index: 1 - kept })
					);
					await freighter.reconcile();
					expect(await state(e, id)).equal(SendState.WaitTxConf);
				}
			});

			it('can be cancelled again when it leaves the mempool, and come back', async () => {
				const e = await env(1, true);
				const { id, tx, freighter } = await cancelled(e, kinds[0][1]);
				for (let i = 0; i < 2; i++) {
					e.wallet.broadcasts.push(tx);
					await freighter.reconcile();
					expect((await failure(freighter.cancel(id))).code).equal(
						E.NotCancellable
					);
					e.wallet.broadcasts.pop();
					const [outcome] = await freighter.resume();
					expect((outcome.error as TapError).code).equal(
						VmErrorCode.SplitTreeV1Required
					);
					expect((await freighter.cancel(id)).state).equal(SendState.Cancelled);
					expect(await reservedBy(e)).deep.equal([undefined]);
				}
				expect((await balances(freighter))['flow asset']).equal(1000n);
			});

			/**
			 * The first sends 250 of the 300 and is cancelled, and the second
			 * sends 850, so of the same 300 and of the 600.
			 */
			const both = async (): Promise<{
				e: Env;
				seen: ReturnType<typeof watched>;
				freighter: Freighter;
				first: string;
				second: string;
				/** Puts the transaction of the one in place of the other's. */
				swap: (to: 'first' | 'second') => void;
			}> => {
				const { e } = await left();
				const seen = watched(e);
				const at = (await live(e.cfg)).find((a) => a.amount === '300')!;
				const { id, tx, freighter } = await cancelled(
					e,
					async () =>
						e.freighter.queueSend({
							addresses: [await address(e, 250n)],
							feeRate: 1,
							selection: { inputs: [at.anchorOutPoint] }
						}),
					LAST + 1
				);
				const newer = await freighter.send({
					addresses: [await address(e, 850n)],
					feeRate: 1
				});
				expect(newer.inputs!.map((a) => a.amount)).include.members([
					'300',
					'600'
				]);
				const { broadcasts } = e.wallet;
				const other = broadcasts[broadcasts.length - 1];
				refusing(e);
				return {
					e,
					seen,
					freighter,
					first: id,
					second: newer.id,
					swap: (to): void => {
						for (const x of [tx, other])
							if (broadcasts.includes(x))
								broadcasts.splice(broadcasts.indexOf(x), 1);
						broadcasts.push(to === 'first' ? tx : other);
					}
				};
			};
			/** What the wallet holds once the one of `both` or the other confirmed. */
			const FIRST = {
				50: 'old-format',
				600: 'good',
				100: 'good',
				123: 'good'
			};
			const SECOND = { 50: 'good', 100: 'good', 123: 'good' };

			it('is followed whoever holds its units, and the other can be cancelled then', async () => {
				const { e, seen, freighter, first, second, swap } = await both();
				expect([...seen.coins]).deep.equal([`send:${second}`]);
				// A miner had the first all the time.
				swap('first');
				await freighter.reconcile();
				expect(await state(e, first)).equal(SendState.WaitTxConf);
				expect(await reservedBy(e)).have.members([second, undefined]);
				expect((await failure(freighter.cancel(second))).code).equal(
					E.NotCancellable
				);
				expect((await freighter.waitForConfirmation(first)).state).equal(
					SendState.Complete
				);
				const [outcome, ...more] = await freighter.resume();
				expect(more).deep.equal([]);
				expect(outcome).deep.include({
					id: second,
					state: SendState.WaitTxConf
				});
				const error = outcome.error as TapError;
				expect(error.code).equal(E.ParcelOvertaken);
				expect(error.message).include(first);

				expect((await freighter.cancel(second)).state).equal(
					SendState.Cancelled
				);
				expect(await reservedBy(e)).deep.equal([undefined]);
				expect(seen.coins.size).equal(0);
				await freighter.reconcile();
				expect(await freighter.resume()).deep.equal([]);
				expect(await held(e.cfg)).deep.equal(FIRST);
				expect(await balances(freighter)).deep.equal({
					'flow asset': 700n,
					passive: 123n
				});
				const addr = await address(e, 700n);
				const last = await freighter.send({ addresses: [addr], feeRate: 1 });
				await freighter.waitForConfirmation(last.id);
				await updated(e.receiverCfg, LAST + 1).receive(addr);
			});

			it('can be cancelled again when the other confirms instead', async () => {
				const { e, seen, freighter, first, second, swap } = await both();
				swap('first');
				await freighter.reconcile();
				expect(await state(e, first)).equal(SendState.WaitTxConf);
				swap('second');
				await freighter.waitForConfirmation(second);
				const [outcome] = await freighter.resume();
				expect(outcome.id).equal(first);
				expect((outcome.error as TapError).code).equal(E.ParcelOvertaken);
				await freighter.cancel(first);
				await freighter.reconcile();
				expect(await state(e, first)).equal(SendState.Cancelled);
				expect(seen.coins.size).equal(0);
				expect(await reservedBy(e)).deep.equal([undefined]);
				expect(await held(e.cfg)).deep.equal(SECOND);
			});

			it('stays cancelled when the other confirms and it never shows', async () => {
				const { e, freighter, first, second } = await both();
				await freighter.waitForConfirmation(second);
				await freighter.reconcile();
				expect(await state(e, first)).equal(SendState.Cancelled);
				expect(await freighter.resume()).deep.equal([]);
				expect(await held(e.cfg)).deep.equal(SECOND);
			});

			it('gives way when a reorganisation puts the other in its place', async () => {
				// Both move the 123 of another asset, which stay good.
				const e = await env(1, true);
				const { id: first, tx, freighter } = await cancelled(e, kinds[0][1]);
				const { id: second } = await kinds[0][1]({ ...e, freighter });
				await freighter.advance(second, SendState.WaitTxConf);
				const { broadcasts } = e.wallet;
				const [other] = broadcasts.splice(broadcasts.length - 1, 1, tx);
				await freighter.reconcile();
				await freighter.waitForConfirmation(first);
				await freighter.cancel(second);
				await freighter.reconcile();
				expect(await state(e, second)).equal(SendState.Cancelled);
				expect(await balances(freighter)).deep.equal({ passive: 123n });

				(e.cfg.chain as Chain).reorgOut(tx);
				broadcasts.splice(broadcasts.length - 1, 1, other);
				// What the first left is on no chain, and may end the pass for now.
				await freighter.reconcile().catch(() => undefined);
				expect(await state(e, second)).equal(SendState.WaitTxConf);
				const [outcome] = await freighter.resume();
				expect(outcome.error).equal(undefined);
				expect(outcome).deep.include({ id: second, state: SendState.Complete });
				await freighter.reconcile();
				expect(await balances(freighter)).deep.equal({
					'flow asset': 600n,
					passive: 123n
				});
			});

			it('gives way too when nobody cancelled the other', async () => {
				const e = await env(1, true);
				const { id: first, tx, freighter } = await cancelled(e, kinds[0][1]);
				const { id: second } = await kinds[0][1]({ ...e, freighter });
				await freighter.advance(second, SendState.WaitTxConf);
				const { broadcasts } = e.wallet;
				const [other] = broadcasts.splice(broadcasts.length - 1, 1, tx);
				await freighter.reconcile();
				await freighter.waitForConfirmation(first);

				(e.cfg.chain as Chain).reorgOut(tx);
				broadcasts.splice(broadcasts.length - 1, 1, other);
				// After a restart, and before any pass over the balance.
				const again = updated(e.cfg, NEXT);
				expect((await failure(again.cancel(second))).code).equal(
					E.NotCancellable
				);
				const [outcome] = await again.resume();
				expect(outcome.error).equal(undefined);
				expect(outcome).deep.include({ id: second, state: SendState.Complete });
				const balance = { 'flow asset': 600n, passive: 123n };
				expect(await balances(again)).deep.equal(balance);
				await again.reconcile();
				expect(await balances(again)).deep.equal(balance);
			});

			for (const how of ['cancel', 'releaseLease'] as const)
				it(`ends the other where the two share nothing but their fee coin (${how})`, async () => {
					const { e, at } = await left();
					const { broadcasts } = e.wallet;
					const { wallet } = e.cfg;
					// Two coins, each free for the next transfer until one that is
					// out spends it.
					const coins = [0x77, 0x78].map((byte) => ({
						hash: Buffer.alloc(32, byte),
						by: undefined as string | undefined
					}));
					wallet.fundTransfer = async (
						template,
						_feeRate,
						id
					): ReturnType<TransferWallet['fundTransfer']> => {
						const coin = coins.find(
							({ hash, by }) =>
								!by &&
								!broadcasts.some((x) =>
									x.txIn.some(({ prevOut }) => prevOut.hash.equals(hash))
								)
						)!;
						coin.by = id;
						const tx = decodeTx(encodeTx(template.tx));
						tx.txIn.push({
							prevOut: { hash: coin.hash, index: 0 },
							signatureScript: Buffer.alloc(0),
							witness: [],
							sequence: 0xffffffff
						});
						return {
							psbt: encodeTx(tx).toString('hex'),
							template: { ...template, tx }
						};
					};
					wallet.releaseFunding = async (id): Promise<void> => {
						for (const coin of coins) if (coin.by === id) coin.by = undefined;
					};
					const from = async (
						f: Freighter,
						amount: bigint,
						input: string
					): Promise<SendParcel> =>
						f.queueSend({
							addresses: [await address(e, amount)],
							feeRate: 1,
							selection: { inputs: [at[input]] }
						});
					const {
						id: first,
						tx,
						freighter
					} = await cancelled(
						e,
						() => from(e.freighter, 250n, '300'),
						LAST + 1
					);
					const { id: second } = await from(freighter, 500n, '600');
					await freighter.advance(second, SendState.WaitTxConf);
					expect(coins.map(({ by }) => by)).deep.equal([
						`send:${second}`,
						undefined
					]);
					// A miner had the first all the time.
					refusing(e);
					broadcasts.splice(broadcasts.length - 1, 1, tx);
					await freighter.reconcile();
					expect((await failure2(freighter.advance(second))).message).equal(
						'bad-txns-inputs-missingorspent'
					);
					expect((await failure(freighter.cancel(second))).code).equal(
						E.NotCancellable
					);

					await freighter.waitForConfirmation(first);
					const again = updated(e.cfg, LAST + 1);
					const [outcome, ...more] = await again.resume();
					expect(more).deep.equal([]);
					expect(outcome).deep.include({
						id: second,
						state: SendState.WaitTxConf
					});
					const error = outcome.error as TapError;
					expect(error.code).equal(E.ParcelOvertaken);
					expect(error.details).deep.equal({ by: first });
					if (how === 'cancel') await again.cancel(second);
					else expect(await again.releaseLease(at['600'])).deep.equal([second]);
					expect(await state(e, second)).equal(SendState.Cancelled);
					expect(coins.map(({ by }) => by)).deep.equal([undefined, undefined]);
					// Its units were never spent, and go out with the other coin.
					const { id } = await from(again, 500n, '600');
					expect((await again.waitForConfirmation(id)).state).equal(
						SendState.Complete
					);
				});

			it('gives the units of the other free by their anchor too', async () => {
				const { e, freighter, first, second, swap } = await both();
				const { anchorOutPoint: at } = (await live(e.cfg)).find(
					(a) => a.amount === '600'
				)!;
				swap('first');
				await freighter.reconcile();
				expect((await failure(freighter.releaseLease(at))).code).equal(
					E.NotCancellable
				);
				await freighter.waitForConfirmation(first);
				expect(await freighter.releaseLease(at)).deep.equal([second]);
				expect(await state(e, second)).equal(SendState.Cancelled);
			});

			it('gives nothing free by an anchor that another of its holders has to keep', async () => {
				const { e, freighter, first, second, swap } = await both();
				const { broadcasts } = e.wallet;
				const { anchorOutPoint: at } = (await live(e.cfg)).find(
					(a) => a.amount === '300'
				)!;
				const kept = async (): Promise<void> => {
					expect((await failure(freighter.releaseLease(at))).code).equal(
						E.NotCancellable
					);
				};
				swap('first');
				await freighter.reconcile();
				// Neither is out: the second alone is sent again.
				const [tx] = broadcasts.splice(broadcasts.length - 1, 1);
				await kept();
				expect(await state(e, first)).equal(SendState.WaitTxConf);
				// The first has confirmed and is not through: the second alone can go.
				broadcasts.push(tx);
				await freighter.advance(first, SendState.TransferProofs);
				await kept();
				expect(await state(e, second)).equal(SendState.WaitTxConf);
				await freighter.advance(first);
				expect(await freighter.releaseLease(at)).deep.equal([second]);
			});

			it('changes nothing while the server does not answer', async () => {
				const e = await env(1, true);
				const { id, tx, freighter } = await cancelled(e, kinds[0][1]);
				e.wallet.broadcasts.push(tx);
				const server = lateServer(e);
				server.late = false;
				server.gone = true;
				expect((await failure2(freighter.reconcile())).message).equal(
					'the server is gone'
				);
				expect(await state(e, id)).equal(SendState.Cancelled);
				server.gone = false;
				await freighter.reconcile();
				expect(await state(e, id)).equal(SendState.WaitTxConf);
			});

			it('does not wait for it, and passes of the same moment agree', async () => {
				const e = await env(1, true);
				const { id, tx, freighter } = await cancelled(e, kinds[0][1]);
				// Each takes the lock of the parcel and that of the wallet.
				await Promise.all([freighter.cancel(id), freighter.reconcile()]);
				e.wallet.broadcasts.push(tx);
				await Promise.all([freighter.reconcile(), freighter.reconcile()]);
				expect(await state(e, id)).equal(SendState.WaitTxConf);
				const { chain } = e.cfg;
				const wait = chain.waitForConfirmation.bind(chain);
				let mined!: () => void;
				const block = new Promise<void>((resolve) => {
					mined = resolve;
				});
				chain.waitForConfirmation = async (
					...args
				): ReturnType<TransferChain['waitForConfirmation']> => {
					await block;
					return wait(...args);
				};
				const following = freighter.resume();
				expect(await freighter.reconcile()).deep.equal([]);
				mined();
				expect((await following)[0].state).equal(SendState.Complete);
			});

			it('asks for no transfer that was never handed to the network', async () => {
				const e = await env(1, true);
				const freighter = updated(e.cfg, NEXT);
				const { id } = await freighter.queueSend({
					addresses: [await address(e, 400n)],
					feeRate: 1
				});
				await freighter.advance(id, SendState.StorePreBroadcast);
				const { signedTx } = await freighter.cancel(id);
				const tx = decodeTx(Buffer.from(signedTx!, 'hex'));
				const asked = askedFor(e, tx);
				expect(await freighter.reconcile()).deep.equal([]);
				expect(asked()).equal(0);
			});
		});
	});

	it('imports a refused proof only when asked to keep it', async () => {
		const { e } = await left();
		const old = (await live(e.cfg)).find((a) => a.amount === '600')!;
		const bytes = await e.freighter.exportProof(
			Buffer.from(old.assetId, 'hex'),
			Buffer.from(old.scriptKey, 'hex')
		);
		const ownership: Ownership = {
			scriptKey: keyFromRecord(old.scriptKeyDescriptor!),
			anchorKey: keyFromRecord(old.anchorKeyDescriptor!)
		};
		const cfg = { ...e.cfg, stores: memoryFreighterStores() };
		const fresh = updated(cfg);
		const error = await failure(fresh.importProof(bytes, ownership));
		expect(error.code).equal(VmErrorCode.SplitTreeV1Required);
		expect(await cfg.stores.assets.listAssets()).deep.equal([]);
		const keep = { keepRefused: true };
		const record = await fresh.importProof(bytes, ownership, [], keep);
		expect(record).deep.include({
			amount: '600',
			refused: 'old-format',
			spent: false,
			watchOnly: false
		});
		expect(await fresh.listBalances()).deep.equal([]);
		expect(await fresh.reconcile()).deep.equal([]);
		// Kept for what refuses it, and for nothing else.
		const file = decodeFile(bytes);
		const last = fileLastProof(file);
		last.blockHeader.nonce++;
		const other = newFile(file.version, [
			...file.proofs.slice(0, -1).map((p) => decodeProof(p.proofBytes)),
			last
		]);
		const wrong = await fresh
			.importProof(encodeFile(other), ownership, [], keep)
			.then(
				() => 'imported',
				(reason: Error) => reason.message
			);
		expect(wrong).equal('header not on the best chain');

		// A proof that passes clears the mark.
		await updated(cfg, LAST + 1).importProof(bytes, ownership);
		expect(await held(cfg)).deep.equal({ 600: 'good' });
	});

	it('restores a copy of its stores that holds refused units, and spends the rest', async () => {
		const { e } = await left();
		const backend = memoryKeyValueBackend();
		const from = e.cfg.stores;
		const copy = keyValueStores(backend).stores;
		for (const a of await from.assets.listAssets()) {
			await copy.assets.putAsset(a);
			const file = await from.proofs.getProofFile(
				a.assetId,
				a.scriptKey,
				a.anchorOutPoint
			);
			if (file)
				await copy.proofs.putProofFile(
					a.assetId,
					a.scriptKey,
					file,
					a.anchorOutPoint
				);
		}
		const cfg = { ...e.cfg, stores: copy };
		const restored = updated(cfg);
		expect(await restored.reconcile()).to.have.length(2);
		expect(await balances(restored)).deep.equal({
			'flow asset': 300n,
			passive: 123n
		});
		const addr = await address(e, 250n);
		const p = await restored.send({ addresses: [addr], feeRate: 1 });
		await restored.waitForConfirmation(p.id);
		const receiver = updated(e.receiverCfg);
		await receiver.receive(addr);
		expect((await balances(receiver))['flow asset']).equal(250n);
		expect(await held(cfg)).deep.equal({
			50: 'good',
			100: 'old-format',
			600: 'old-format',
			123: 'good'
		});
	});

	it('follows a transfer that a reorg moves past the height', async () => {
		const { e } = await left();
		const chain = e.cfg.chain as Chain;
		const freighter = updated(e.cfg, LAST + 1);
		expect(await freighter.reconcile()).deep.equal([]);
		chain.reorgOut(e.wallet.broadcasts[e.wallet.broadcasts.length - 1]);
		const repaired = await freighter.repairProofs();
		expect(repaired.filter((r) => r.error)).deep.equal([]);
		expect(repaired.filter((r) => !r.parcel)).to.have.length(3);
		expect(
			(await freighter.reconcile()).map((a) => a.amount).sort()
		).deep.equal(['100', '600']);
		expect(await balances(freighter)).deep.equal({
			'flow asset': 300n,
			passive: 123n
		});
	});
});

describe('tapfreighter resume', () => {
	/**
	 * Holds each confirmation wait until a second one has started, and
	 * reports the most waits seen at once. Waits made one after another
	 * never open the gate, so the test times out.
	 */
	const overlapWaits = (chain: TransferChain): (() => number) => {
		const wait = chain.waitForConfirmation.bind(chain);
		let waiting = 0;
		let peak = 0;
		let open!: () => void;
		const gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		chain.waitForConfirmation = async (tx): Promise<AnchorBlock> => {
			peak = Math.max(peak, ++waiting);
			if (waiting === 2) open();
			await gate;
			waiting--;
			return wait(tx);
		};
		return () => peak;
	};

	it('finishes a broadcast parcel when an earlier parcel fails', async () => {
		const e = await env();
		const failing = await e.freighter.queueSend({
			addresses: [await address(e, 5000n)],
			feeRate: 1
		});
		const addr = await address(e, 400n);
		const healthy = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		expect(healthy.state).equal(SendState.WaitTxConf);

		const outcomes = await new Freighter(e.cfg).resume();
		expect(outcomes.map((o) => [o.id, o.state])).deep.equal([
			[failing.id, SendState.VirtualCommitmentSelect],
			[healthy.id, SendState.Complete]
		]);
		expect(
			isTapError(outcomes[0].error, TapfreighterErrorCode.InsufficientBalance)
		).equal(true);
		expect(outcomes[0].parcel).equal(undefined);
		expect(outcomes[1].error).equal(undefined);
		expect(outcomes[1].parcel!.state).equal(SendState.Complete);
		expect((await e.freighter.listBalances())[0].balance).equal(600n);
		await e.receiver.receive(addr);
		expect((await e.receiver.listBalances())[0].balance).equal(400n);
	});

	it('waits for the confirmation of every broadcast parcel at once', async () => {
		const e = await env();
		await e.minter.queue({
			name: 'second asset',
			type: AssetType.Normal,
			amount: 500n
		});
		const m = await e.minter.finalize({ feeRate: 1 });
		await e.minter.waitForConfirmation(m.batchId);
		const sent: SendParcel[] = [];
		for (const a of await e.minter.listAssets()) {
			const addr = await e.receiver.createAddress({
				genesis: decodeAsset(Buffer.from(a.asset, 'hex')).genesis,
				amount: 100n,
				version: AddressVersion.V1,
				proofCourierAddr: 'universerpc://localhost:10029'
			});
			sent.push(await e.freighter.send({ addresses: [addr], feeRate: 1 }));
		}
		expect(sent.map((p) => p.state)).deep.equal([
			SendState.WaitTxConf,
			SendState.WaitTxConf
		]);
		const peak = overlapWaits(e.cfg.chain);

		const outcomes = await new Freighter(e.cfg).resume();
		expect(outcomes.map((o) => [o.id, o.state, o.error])).deep.equal(
			sent.map((p) => [p.id, SendState.Complete, undefined])
		);
		expect(peak()).equal(2);
	});

	for (const state of [ReceiveState.Located, ReceiveState.Verified]) {
		it(`resumes a receive stopped at stage ${state} from its stored address`, async () => {
			const e = await env();
			const addr = await address(e, 400n);
			const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
			await e.freighter.waitForConfirmation(p.id);
			const inner = e.receiverCfg.stores.receives;
			let stopped = false;
			const stopping: ReceiveStore = {
				getReceive: (id) => inner.getReceive(id),
				listReceives: () => inner.listReceives(),
				putReceive: async (r: ReceiveRecord): Promise<void> => {
					await inner.putReceive(r);
					if (!stopped && r.state === state) {
						stopped = true;
						throw new Error('stop');
					}
				}
			};
			try {
				await new Freighter({
					...e.receiverCfg,
					stores: { ...e.receiverCfg.stores, receives: stopping }
				}).receive(addr);
			} catch {}
			expect(stopped).equal(true);
			// Never paid, so it stays Registered and is not polled.
			const unpaid = await address(e, 100n);

			const outcomes = await new Freighter(e.receiverCfg).resumeReceives();
			expect(outcomes.map((o) => [o.id, o.state, o.error])).deep.equal([
				[encodeAddress(addr), ReceiveState.Complete, undefined]
			]);
			expect(outcomes[0].receive!.state).equal(ReceiveState.Complete);
			expect((await e.receiver.listBalances())[0].balance).equal(400n);
			expect((await inner.getReceive(encodeAddress(unpaid)))!.state).equal(
				ReceiveState.Registered
			);
			expect(await new Freighter(e.receiverCfg).resumeReceives()).deep.equal(
				[]
			);
		});
	}

	it('reports a receive that cannot finish without stopping the others', async () => {
		const e = await env();
		const good = await address(e, 400n);
		const bad = await address(e, 300n);
		const p = await e.freighter.send({ addresses: [good], feeRate: 1 });
		await e.freighter.waitForConfirmation(p.id);
		await e.receiver.receive(good, ReceiveState.Located);
		const receives = e.receiverCfg.stores.receives;
		const record = (await receives.getReceive(encodeAddress(bad)))!;
		// Located on an anchor whose proof the courier never had.
		await receives.putReceive({
			...record,
			state: ReceiveState.Located,
			locator: {
				assetId: '00'.repeat(32),
				scriptKey: '02'.repeat(33),
				anchorOutPoint: `${'11'.repeat(32)}:0`
			}
		});

		const outcomes = await new Freighter(e.receiverCfg).resumeReceives();
		expect(outcomes.map((o) => [o.id, o.state])).deep.equal([
			[encodeAddress(good), ReceiveState.Complete],
			[encodeAddress(bad), ReceiveState.Located]
		]);
		expect(outcomes[0].error).equal(undefined);
		expect(outcomes[1].error).instanceOf(Error);
		expect((await e.receiver.listBalances())[0].balance).equal(400n);
	});
});

describe('tapfreighter reorg safety', () => {
	const COURIER = 'universerpc://localhost:10029';
	const sentTx = (p: SendParcel): MsgTx =>
		decodeTx(Buffer.from(p.signedTx!, 'hex'));
	const expectCode = async (
		run: Promise<unknown>,
		code: TapErrorCode
	): Promise<void> => {
		try {
			await run;
		} catch (error) {
			expect(isTapError(error, code), String(error)).equal(true);
			return;
		}
		expect.fail(`expected ${code}`);
	};
	const spendable = async (f: Freighter): Promise<OwnedAssetRecord[]> =>
		(await f.listAssets()).filter((a) => !a.spent && !a.watchOnly);
	const verifyStored = async (
		f: Freighter,
		records: OwnedAssetRecord[]
	): Promise<void> => {
		for (const a of records)
			await verifyFile(
				decodeFile(
					await f.exportProof(
						Buffer.from(a.assetId, 'hex'),
						Buffer.from(a.scriptKey, 'hex'),
						a.anchorOutPoint
					)
				),
				f.verifierContext()
			);
	};

	it('builds and delivers proofs only once the anchor is minConfirmations deep', async () => {
		const e = await env(1);
		const chain = e.cfg.chain as Chain;
		const deep = new Freighter({ ...e.cfg, minConfirmations: 3 });
		const addr = await address(e, 400n);
		const p = await deep.send({ addresses: [addr], feeRate: 1 });
		chain.shallow = true;
		await expectCode(
			deep.waitForConfirmation(p.id),
			TapgardenErrorCode.NotBuried
		);
		expect((await deep.getParcel(p.id)).state).equal(SendState.WaitTxConf);
		// Nothing reached the courier, so the receiver has nothing to import.
		await expectCode(e.receiver.receive(addr), CourierErrorCode.ProofNotFound);
		chain.shallow = false;
		const done = await deep.waitForConfirmation(p.id);
		expect(done.state).equal(SendState.Complete);
		expect(chain.depths).to.include(3);
		expect(
			(await chain.currentHeight()) - done.block!.height + 1
		).to.be.at.least(3);
		expect(() => new Freighter({ ...e.cfg, minConfirmations: 0 })).to.throw(
			TapError
		);
	});

	it('holds resumed sends and receives until the current depth', async () => {
		const e = await env(1);
		const chain = e.cfg.chain as Chain;
		const deep = new Freighter({ ...e.cfg, minConfirmations: 3 });
		const addr = await address(e, 400n);
		// Confirmed at one confirmation, as under an earlier config.
		const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.advance(p.id, SendState.StorePostAnchorTxConf);
		chain.shallow = true;
		await expectCode(deep.advance(p.id), TapgardenErrorCode.NotBuried);
		expect((await deep.getParcel(p.id)).state).equal(
			SendState.StorePostAnchorTxConf
		);
		await e.freighter.advance(p.id, SendState.TransferProofs);
		await expectCode(deep.advance(p.id), TapgardenErrorCode.NotBuried);
		expect((await deep.getParcel(p.id)).state).equal(SendState.TransferProofs);
		await expectCode(e.receiver.receive(addr), CourierErrorCode.ProofNotFound);
		chain.shallow = false;
		expect((await deep.advance(p.id)).state).equal(SendState.Complete);

		// The send left its anchor three deep.
		await e.receiver.receive(addr, ReceiveState.Verified);
		const deeper = new Freighter({ ...e.receiverCfg, minConfirmations: 5 });
		chain.shallow = true;
		await expectCode(deeper.receive(addr), TapgardenErrorCode.NotBuried);
		expect(await deeper.listBalances()).deep.equal([]);
		chain.shallow = false;
		expect((await deeper.receive(addr)).state).equal(ReceiveState.Complete);
		expect((await deeper.listBalances())[0].balance).equal(400n);
	});

	it('rejects spending a verified file whose block was orphaned before it was buried', async () => {
		const e = await env(1);
		const chain = e.cfg.chain as Chain;
		const p = await e.freighter.waitForConfirmation(
			(
				await e.freighter.send({
					addresses: [await address(e, 400n)],
					feeRate: 1
				})
			).id
		);
		// The change's block is replaced at one confirmation, then would be
		// past the safe depth.
		chain.reorgOut(sentTx(p));
		chain.mine(6);
		const addr = await address(e, 1n);
		let error: unknown;
		await e.freighter
			.send({ addresses: [addr], feeRate: 1 })
			.catch((x: unknown) => (error = x));
		expect(String(error)).include('header not on the best chain');
	});

	it('rebuilds, republishes and spends a mint whose block was reorged out', async () => {
		const e = await env(1);
		const chain = e.cfg.chain as Chain;
		const courier = e.cfg.courier!(COURIER) as MemoryCourier;
		const minter = new Minter({
			...e.cfg,
			wallet: e.wallet,
			proofPublisher: courier
		});
		await minter.queue({
			name: 'reorged',
			type: AssetType.Normal,
			amount: 50n
		});
		const m = await minter.finalize({ feeRate: 1 });
		await minter.waitForConfirmation(m.batchId);
		const before = await minter.getBatch(m.batchId);
		// Five deep, so the orphaned height is past the safe depth once replaced.
		chain.mine(4);
		chain.reorgOut(decodeTx(Buffer.from(before.genesis!.signedTx!, 'hex')));
		const minted = (await spendable(e.freighter)).filter(
			(a) => a.name === 'reorged'
		);
		const addr = await e.receiver.createAddress({
			genesis: decodeAsset(Buffer.from(minted[0].asset, 'hex')).genesis,
			amount: 20n,
			version: AddressVersion.V1,
			proofCourierAddr: COURIER
		});
		let failed = false;
		await e.freighter
			.send({ addresses: [addr], feeRate: 1 })
			.catch(() => (failed = true));
		expect(failed).equal(true);

		expect(await minter.repairProofs()).deep.equal([{ batchId: m.batchId }]);
		const after = await minter.getBatch(m.batchId);
		expect(after.block!.height).to.be.greaterThan(before.block!.height);
		await verifyStored(e.freighter, minted);
		const published = await courier.receiveProof({
			assetId: minted[0].assetId,
			scriptKey: minted[0].scriptKey,
			anchorOutPoint: minted[0].anchorOutPoint
		});
		expect(published.toString('hex')).equal(
			(
				await e.freighter.exportProof(
					Buffer.from(minted[0].assetId, 'hex'),
					Buffer.from(minted[0].scriptKey, 'hex'),
					minted[0].anchorOutPoint
				)
			).toString('hex')
		);
		expect(await minter.repairProofs()).deep.equal([]);
		const sent = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(sent.id);
		await e.receiver.receive(addr);
		expect((await e.receiver.listBalances())[0].balance).equal(20n);
	});

	it('rebuilds change, passive and recipient proofs after a reorg, delivers them again and spends the change', async () => {
		const e = await env(1, true);
		const chain = e.cfg.chain as Chain;
		const courier = e.cfg.courier!(COURIER) as MemoryCourier;
		const addr = await address(e, 400n);
		const p = await e.freighter.waitForConfirmation(
			(await e.freighter.send({ addresses: [addr], feeRate: 1 })).id
		);
		const delivered = p.proofs!.find((f) => f.address)!;
		const before = await courier.receiveProof(delivered.locator);
		chain.reorgOut(sentTx(p));
		const held = await spendable(e.freighter);
		expect(held.map((a) => a.amount).sort()).deep.equal(['123', '600']);

		const repaired = await e.freighter.repairProofs();
		expect(repaired.filter((r) => r.error)).deep.equal([]);
		// The recipient's output is stored too, as watch-only.
		const unspent = (await e.freighter.listAssets()).filter((a) => !a.spent);
		expect(unspent).to.have.length(3);
		expect(repaired.map((r) => r.id).sort()).deep.equal(
			[
				p.id,
				...unspent.map((a) => `${a.assetId}:${a.scriptKey}:${a.anchorOutPoint}`)
			].sort()
		);
		await verifyStored(e.freighter, held);
		const after = await e.freighter.getParcel(p.id);
		expect(after.state).equal(SendState.Complete);
		expect(after.block!.height).to.be.greaterThan(p.block!.height);
		const redelivered = await courier.receiveProof(delivered.locator);
		expect(redelivered.equals(before)).equal(false);
		expect(redelivered.toString('hex')).equal(
			after.proofs!.find((f) => f.address)!.file
		);
		expect(await e.freighter.repairProofs()).deep.equal([]);

		await e.receiver.receive(addr);
		expect((await e.receiver.listBalances())[0].balance).equal(400n);
		const next = await address(e, 500n);
		const second = await e.freighter.send({ addresses: [next], feeRate: 1 });
		await e.freighter.waitForConfirmation(second.id);
		await e.receiver.receive(next);
		expect((await e.receiver.listBalances())[0].balance).equal(900n);
	});

	/** What a bridge says when it cannot find out: on the error itself, or on a cause of it. */
	const silence = (details?: Record<string, unknown>): Error[] => {
		const error = new TapError(
			TapgardenErrorCode.ChainNoAnswer,
			'the server is away',
			{ details }
		);
		return [
			error,
			Object.assign(new Error('read failed'), {
				cause: Object.assign(new Error('timed out'), { cause: error })
			})
		];
	};

	it('tells a block that is not on the best chain from one that nobody can tell of', async () => {
		const header = {} as BlockHeader;
		const said = (error?: unknown): ReturnType<typeof blockStanding> =>
			blockStanding(
				{
					verifyHeader: async () => {
						if (error) throw error;
					}
				},
				header,
				1
			);
		expect(await said()).equal('there');
		// Any other rejection means what it always did, the host's own too.
		for (const other of [
			new Error('header not on the best chain'),
			new TapError(TapgardenErrorCode.NotBuried, 'x'),
			'no',
			Object.assign(new Error('x'), { details: { otherBlock: true } })
		]) {
			expect(isNoAnswer(other)).equal(false);
			expect(await said(other)).equal('gone');
		}
		for (const error of silence()) {
			expect(isNoAnswer(error)).equal(true);
			await said(error).then(
				() => expect.fail('answered'),
				(e: unknown) => expect(e).equal(error)
			);
		}
		for (const error of silence({ otherBlock: true }))
			expect(await said(error)).equal('moved');
		// A bridge built on its own copy of this library says it all the same.
		const code = TapgardenErrorCode.ChainNoAnswer;
		expect(isNoAnswer({ code })).equal(true);
		const loop: { cause?: unknown } = {};
		loop.cause = loop;
		for (const odd of [undefined, null, 7, loop])
			expect(isNoAnswer(odd)).equal(false);
	});

	it('changes nothing while the chain has no answer about a block, and repairs what was replaced after it', async () => {
		const e = await env(1, true);
		const chain = e.cfg.chain as Chain;
		const p = await e.freighter.waitForConfirmation(
			(
				await e.freighter.send({
					addresses: [await address(e, 400n)],
					feeRate: 1
				})
			).id
		);
		const state = async (): Promise<unknown> => {
			const assets = await e.freighter.listAssets();
			return {
				assets,
				balances: await e.freighter.listBalances(),
				parcel: await e.freighter.getParcel(p.id),
				files: await Promise.all(
					assets.map((a) =>
						e.cfg.stores!.proofs.getProofFile(
							a.assetId,
							a.scriptKey,
							a.anchorOutPoint
						)
					)
				)
			};
		};
		const [verify, unspent] = [chain.verifyHeader, chain.isAnchorUnspent];
		// The block of the send is replaced, which nobody can say yet.
		chain.reorgOut(sentTx(p));
		const before = await state();
		const waits = chain.depths.length;
		for (const error of silence()) {
			chain.verifyHeader = chain.isAnchorUnspent = (): Promise<never> =>
				Promise.reject(error);
			const silent = await e.freighter.repairProofs();
			expect(silent.some((r) => r.parcel)).equal(true);
			for (const r of silent) expect(r.error).equal(error);
			const [change] = (await e.freighter.listAssets()).filter((a) => !a.spent);
			for (const r of await e.freighter.repairProof(change))
				expect(r.error).equal(error);
			await e.freighter.reconcile().then(
				() => expect.fail('answered'),
				(x: unknown) => expect(x).equal(error)
			);
			expect(await state()).deep.equal(before);
		}
		// Nor did it look for another block that holds the transaction.
		expect(chain.depths.length).equal(waits);
		Object.assign(chain, { verifyHeader: verify, isAnchorUnspent: unspent });
		const repaired = await e.freighter.repairProofs();
		expect(repaired.filter((r) => r.error)).deep.equal([]);
		expect((await e.freighter.getParcel(p.id)).block!.height).to.be.greaterThan(
			p.block!.height
		);
		await verifyStored(e.freighter, await spendable(e.freighter));
	});

	it('looks for the block that holds a transaction now where the chain only has another at its height', async () => {
		const e = await env(1);
		const chain = e.cfg.chain as Chain;
		const p = await e.freighter.waitForConfirmation(
			(
				await e.freighter.send({
					addresses: [await address(e, 400n)],
					feeRate: 1
				})
			).id
		);
		chain.reorgOut(sentTx(p));
		const verify = chain.verifyHeader.bind(chain);
		const [error] = silence({ otherBlock: true });
		chain.verifyHeader = (header, height): Promise<void> =>
			verify(header, height).catch(() => Promise.reject(error));
		const repaired = await e.freighter.repairProofs();
		expect(repaired.filter((r) => r.error)).deep.equal([]);
		expect((await e.freighter.getParcel(p.id)).block!.height).to.be.greaterThan(
			p.block!.height
		);
		await verifyStored(e.freighter, await spendable(e.freighter));
	});

	it('keeps a send at its proofs, and the block it has, while the chain has no answer about that block', async () => {
		const e = await env(1);
		const chain = e.cfg.chain as Chain;
		const p = await e.freighter.send({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		const stopped = await e.freighter.advance(
			p.id,
			SendState.StorePostAnchorTxConf
		);
		expect(stopped.state).equal(SendState.StorePostAnchorTxConf);
		const verify = chain.verifyHeader.bind(chain);
		const waits = chain.depths.length;
		for (const error of silence()) {
			chain.verifyHeader = (): Promise<never> => Promise.reject(error);
			const [resumed] = await e.freighter.resume();
			expect(resumed.error).equal(error);
			expect(await e.freighter.getParcel(p.id)).deep.equal(stopped);
		}
		expect(chain.depths.length).equal(waits);
		chain.verifyHeader = verify;
		expect((await e.freighter.resume()).filter((r) => r.error)).deep.equal([]);
		const done = await e.freighter.getParcel(p.id);
		expect(done.state).equal(SendState.Complete);
		expect(done.block).deep.equal(stopped.block);
	});

	for (const cleanup of ['burial', 'pruning']) {
		it(`keeps a repaired burn proof after ${cleanup}`, async () => {
			const e = await env(1);
			const chain = e.cfg.chain as Chain;
			const [minted] = await e.minter.listAssets();
			const p = await e.freighter.waitForConfirmation(
				(
					await e.freighter.burn({
						assetId: Buffer.from(minted.assetId, 'hex'),
						amount: 50n,
						feeRate: 1
					})
				).id
			);
			const burned = (await e.freighter.listAssets()).find(
				(a) => a.amount === '50'
			)!;
			expect(burned.spent).equal(true);
			await verifyStored(e.freighter, [burned]);
			if (cleanup === 'pruning')
				expect(await e.freighter.pruneCompleted()).deep.equal([p.id]);
			chain.reorgOut(sentTx(p));
			const repaired = await e.freighter.repairProofs();
			expect(repaired.filter((r) => r.error)).deep.equal([]);
			expect(repaired.filter((r) => r.parcel)).deep.equal([
				{ id: p.id, parcel: true }
			]);
			await verifyStored(e.freighter, [burned]);

			if (cleanup === 'burial') {
				chain.mine(10);
				expect(await e.freighter.repairProofs()).deep.equal([]);
			} else {
				expect(await e.freighter.pruneCompleted()).deep.equal([p.id]);
			}
			const after = await e.freighter.getParcel(p.id);
			expect(!!after.buried).equal(cleanup === 'burial');
			expect(after.proofs!.some((f) => f.file)).equal(false);
			await verifyStored(e.freighter, [burned]);
			expect(await e.freighter.repairProofs()).deep.equal([]);
		});
	}

	it('delivers a repaired send again on the next pass after a courier failure', async () => {
		const e = await env(1);
		const chain = e.cfg.chain as Chain;
		const courier = e.cfg.courier!(COURIER) as MemoryCourier;
		const addr = await address(e, 400n);
		const p = await e.freighter.waitForConfirmation(
			(await e.freighter.send({ addresses: [addr], feeRate: 1 })).id
		);
		chain.reorgOut(sentTx(p));
		const deliver = courier.deliverProofs;
		courier.deliverProofs = async (): Promise<void> => {
			throw new Error('courier down');
		};
		const failed = (await e.freighter.repairProofs()).find((r) => r.parcel);
		expect(failed?.error).to.be.an('error');
		courier.deliverProofs = deliver;
		expect(
			(await e.freighter.repairProofs()).filter((r) => r.parcel)
		).deep.equal([{ id: p.id, parcel: true }]);
		const after = await e.freighter.getParcel(p.id);
		expect(after.state).equal(SendState.Complete);
		const sent = after.proofs!.find((f) => f.address)!;
		expect((await courier.receiveProof(sent.locator)).toString('hex')).equal(
			sent.file
		);
	});

	it('receives a proof delivered before a reorg, then repairs it once imported', async () => {
		const e = await env(1);
		const chain = e.cfg.chain as Chain;
		const addr = await address(e, 400n);
		const p = await e.freighter.waitForConfirmation(
			(await e.freighter.send({ addresses: [addr], feeRate: 1 })).id
		);
		chain.reorgOut(sentTx(p));
		await e.receiver.receive(addr);
		const [got] = await spendable(e.receiver);
		await verifyStored(e.receiver, [got]);

		// The orphaned height is past the safe depth, but the pass still
		// repairs it rather than retiring it by age.
		const id = `${got.assetId}:${got.scriptKey}:${got.anchorOutPoint}`;
		chain.reorgOut(sentTx(p));
		chain.mine(10);
		expect(
			(await e.receiver.repairProofs()).map((r) => [r.id, r.error])
		).deep.equal([[id, undefined]]);
		await verifyStored(e.receiver, [got]);
		chain.reorgOut(sentTx(p));
		const locator = {
			assetId: got.assetId,
			scriptKey: got.scriptKey,
			anchorOutPoint: got.anchorOutPoint
		};
		expect(
			(await e.receiver.repairProof(locator)).map((r) => [r.id, r.error])
		).deep.equal([[id, undefined]]);
		await verifyStored(e.receiver, [got]);
		const back = await e.freighter.createAddress({
			genesis: decodeAsset(Buffer.from(got.asset, 'hex')).genesis,
			amount: 100n,
			version: AddressVersion.V1,
			proofCourierAddr: COURIER
		});
		const sent = await e.receiver.send({ addresses: [back], feeRate: 1 });
		await e.receiver.waitForConfirmation(sent.id);
		await e.freighter.receive(back);
		expect((await e.receiver.listBalances())[0].balance).equal(300n);
	});

	it('imports a receive stopped at Verified after its block was reorged out', async () => {
		const e = await env(1);
		const chain = e.cfg.chain as Chain;
		const addr = await address(e, 400n);
		const p = await e.freighter.waitForConfirmation(
			(await e.freighter.send({ addresses: [addr], feeRate: 1 })).id
		);
		await e.receiver.receive(addr, ReceiveState.Verified);
		chain.reorgOut(sentTx(p));
		expect((await e.receiver.receive(addr)).state).equal(ReceiveState.Complete);
		const [got] = await spendable(e.receiver);
		await verifyStored(e.receiver, [got]);
	});

	it('imports a grouped receive stopped at Verified after the group anchor was reorged out', async () => {
		const e = await env(1);
		const chain = e.cfg.chain as Chain;
		const minter = new Minter({ ...e.cfg, wallet: e.wallet });
		await minter.queue({
			name: 'grouped',
			type: AssetType.Normal,
			amount: 50n,
			newGroup: true
		});
		const m = await minter.finalize({ feeRate: 1 });
		await minter.waitForConfirmation(m.batchId);
		const mint = await minter.getBatch(m.batchId);
		const minted = (await spendable(e.freighter)).find(
			(a) => a.name === 'grouped'
		)!;
		const addr = await e.receiver.createAddress({
			genesis: decodeAsset(Buffer.from(minted.asset, 'hex')).genesis,
			groupKey: Buffer.from(minted.groupKey!, 'hex'),
			amount: 20n,
			version: AddressVersion.V1,
			proofCourierAddr: COURIER
		});
		const p = await e.freighter.waitForConfirmation(
			(await e.freighter.send({ addresses: [addr], feeRate: 1 })).id
		);
		await e.receiver.receive(addr, ReceiveState.Verified);
		chain.reorgOut(
			decodeTx(Buffer.from(mint.genesis!.signedTx!, 'hex')),
			sentTx(p)
		);
		expect((await e.receiver.receive(addr)).state).equal(ReceiveState.Complete);
		await verifyStored(e.receiver, await spendable(e.receiver));
	});

	it('receives a reissued group asset after the group anchor was reorged out', async () => {
		const e = await env(1);
		const chain = e.cfg.chain as Chain;
		const courier = e.cfg.courier!(COURIER) as MemoryCourier;
		const minter = new Minter({
			...e.cfg,
			wallet: e.wallet,
			proofPublisher: courier
		});
		const mint = async (name: string, groupKey?: string): Promise<MsgTx> => {
			await minter.queue({
				name,
				type: AssetType.Normal,
				amount: 50n,
				...(groupKey
					? { groupKey: Buffer.from(groupKey, 'hex') }
					: { newGroup: true })
			});
			const m = await minter.finalize({ feeRate: 1 });
			await minter.waitForConfirmation(m.batchId);
			const b = await minter.getBatch(m.batchId);
			return decodeTx(Buffer.from(b.genesis!.signedTx!, 'hex'));
		};
		const anchorTx = await mint('anchor');
		const anchor = (await spendable(e.freighter)).find(
			(a) => a.name === 'anchor'
		)!;
		const reissueTx = await mint('reissue', anchor.groupKey);
		const reissued = (await spendable(e.freighter)).find(
			(a) => a.name === 'reissue'
		)!;
		const addr = await e.receiver.createAddress({
			genesis: decodeAsset(Buffer.from(reissued.asset, 'hex')).genesis,
			groupKey: Buffer.from(reissued.groupKey!, 'hex'),
			amount: 20n,
			version: AddressVersion.V1,
			proofCourierAddr: COURIER
		});
		const p = await e.freighter.waitForConfirmation(
			(await e.freighter.send({ addresses: [addr], feeRate: 1 })).id
		);
		chain.reorgOut(anchorTx, reissueTx, sentTx(p));
		expect((await e.receiver.receive(addr)).state).equal(ReceiveState.Complete);
		await verifyStored(e.receiver, await spendable(e.receiver));
	});
});

describe('tapfreighter store scale', () => {
	const COURIER = 'universerpc://localhost:10029';

	/** Counts the records each lookup returns, and listings with no filter. */
	const counting = (
		inner: FreighterStores
	): {
		stores: FreighterStores;
		counts: { read: number; unfiltered: string[] };
	} => {
		const counts = { read: 0, unfiltered: [] as string[] };
		const seen = <T>(name: string, filter: unknown, rows: T[]): T[] => {
			if (!filter) counts.unfiltered.push(name);
			counts.read += rows.length;
			return rows;
		};
		const { assets, parcels, receives } = inner;
		const stores: FreighterStores = {
			...inner,
			assets: {
				putGroup: (g) => assets.putGroup(g),
				getGroup: (k) => assets.getGroup(k),
				putAsset: (a) => assets.putAsset(a),
				getAsset: async (id, key, op) => {
					const a = await assets.getAsset!(id, key, op);
					if (a) counts.read++;
					return a;
				},
				listAssets: async (f) =>
					seen('listAssets', f, await assets.listAssets(f)),
				reserveAssets: (id, expected) => assets.reserveAssets!(id, expected),
				releaseAssets: (id) => assets.releaseAssets!(id)
			},
			parcels: {
				putParcel: (p) => parcels.putParcel(p),
				getParcel: (id) => parcels.getParcel(id),
				listParcels: async (f) =>
					seen('listParcels', f, await parcels.listParcels(f))
			},
			receives: {
				putReceive: (r) => receives.putReceive(r),
				getReceive: (id) => receives.getReceive(id),
				listReceives: async (f) =>
					seen('listReceives', f, await receives.listReceives(f))
			}
		};
		return { stores, counts };
	};

	it('sends from 10,000 asset records and 10,000 completed parcels without reading them', async () => {
		const e = await env();
		const [minted] = await e.minter.listAssets();
		for (let i = 0; i < 10_000; i++) {
			const n = i.toString(16).padStart(64, '0');
			await e.cfg.stores.assets.putAsset({
				...minted,
				assetId: n,
				anchorOutPoint: `${n}:0`,
				spent: i % 2 === 0
			});
			await e.cfg.stores.parcels.putParcel({
				id: `old${i}`,
				state: SendState.Complete,
				addresses: [],
				feeRate: 1,
				buried: true
			});
		}
		const c = counting(e.cfg.stores);
		const f = new Freighter({ ...e.cfg, stores: c.stores });
		const addr = await address(e, 400n);
		const p = await f.waitForConfirmation(
			(await f.send({ addresses: [addr], feeRate: 1 })).id
		);
		expect(p.state).equal(SendState.Complete);
		expect(c.counts.unfiltered).deep.equal([]);
		expect(c.counts.read).to.be.lessThan(20);
		await e.receiver.receive(addr);
		expect((await e.receiver.listBalances())[0].balance).equal(400n);
	});

	it('prunes a completed send without changing balances, listings or resume, and still repairs it after a reorg', async () => {
		const e = await env(1);
		const chain = e.cfg.chain as Chain;
		const courier = e.cfg.courier!(COURIER) as MemoryCourier;
		const addr = await address(e, 400n);
		const p = await e.freighter.waitForConfirmation(
			(await e.freighter.send({ addresses: [addr], feeRate: 1 })).id
		);
		// Completion drops what only an unfinished send needs.
		for (const field of [
			'packets',
			'unsignedPackets',
			'inputs',
			'prunedAssets',
			'template',
			'psbt'
		] as const)
			expect(p[field], field).equal(undefined);
		expect(p.inputLocators).to.have.length(1);
		expect(p.proofs!.every((f) => f.file)).equal(true);
		await e.receiver.receive(addr);

		const balances = await e.freighter.listBalances();
		const listed = await e.cfg.stores.parcels.listParcels();
		expect(await e.freighter.pruneCompleted()).deep.equal([p.id]);
		expect(await e.freighter.pruneCompleted()).deep.equal([]);
		const pruned = await e.freighter.getParcel(p.id);
		expect(pruned.proofs!.some((f) => f.file)).equal(false);
		expect(pruned.proofs!.map((f) => f.locator)).deep.equal(
			p.proofs!.map((f) => f.locator)
		);
		expect(await e.freighter.listBalances()).deep.equal(balances);
		expect(await e.freighter.resume()).deep.equal([]);
		expect(
			(await e.cfg.stores.parcels.listParcels()).map((x) => [
				x.id,
				x.state,
				x.signedTx,
				x.block
			])
		).deep.equal(listed.map((x) => [x.id, x.state, x.signedTx, x.block]));

		// The files are read back from the proof store and delivered again.
		const delivered = p.proofs!.find((f) => f.address)!;
		const before = await courier.receiveProof(delivered.locator);
		chain.reorgOut(decodeTx(Buffer.from(p.signedTx!, 'hex')));
		const repaired = await e.freighter.repairProofs();
		expect(repaired.filter((r) => r.error)).deep.equal([]);
		expect(repaired.filter((r) => r.parcel)).deep.equal([
			{ id: p.id, parcel: true }
		]);
		const after = await e.freighter.getParcel(p.id);
		const redelivered = await courier.receiveProof(delivered.locator);
		expect(redelivered.equals(before)).equal(false);
		expect(redelivered.toString('hex')).equal(
			after.proofs!.find((f) => f.address)!.file
		);

		// Once buried, the send drops its files again.
		chain.mine(10);
		await e.freighter.repairProofs();
		const settled = await e.freighter.getParcel(p.id);
		expect(settled.buried).equal(true);
		expect(settled.proofs!.some((f) => f.file)).equal(false);

		const next = await address(e, 500n);
		const second = await e.freighter.send({ addresses: [next], feeRate: 1 });
		await e.freighter.waitForConfirmation(second.id);
		await e.receiver.receive(next);
		expect((await e.receiver.listBalances())[0].balance).equal(900n);
	});
});

describe('tapfreighter history', () => {
	it('lists batches, transfers, burns, addresses, receives, UTXOs, groups, meta and balances', async function () {
		this.timeout(30_000);
		// Batch one mints 'flow asset' and the 'passive' asset beside it.
		const e = await env(1, true);
		const minter = new Minter({ ...e.cfg, wallet: e.wallet });
		const meta = {
			type: MetaType.Opaque,
			data: Buffer.from('group meta'),
			universeCommitments: false,
			unknownOddTypes: []
		};
		await minter.queue({
			name: 'group anchor',
			type: AssetType.Normal,
			amount: 500n,
			newGroup: true,
			meta
		});
		let m = await minter.finalize({ feeRate: 1 });
		await minter.waitForConfirmation(m.batchId);
		const anchor = (await minter.listAssets()).find(
			(a) => a.name === 'group anchor'
		)!;
		await minter.queue({
			name: 'group reissue',
			type: AssetType.Normal,
			amount: 250n,
			groupKey: Buffer.from(anchor.groupKey!, 'hex')
		});
		m = await minter.finalize({ feeRate: 1 });
		await minter.waitForConfirmation(m.batchId);
		const cancelled = await minter.queue({
			name: 'never minted',
			type: AssetType.Normal,
			amount: 1n
		});
		await minter.cancel(cancelled.batchId);

		// A send of 400 out of 1000 leaves 600 in change beside the passive asset.
		const flow = (await e.freighter.listAssets()).find(
			(a) => a.name === 'flow asset'
		)!;
		const genesis = decodeAsset(Buffer.from(flow.asset, 'hex')).genesis;
		const out = await address(e, 400n);
		const sent = await e.freighter.send({ addresses: [out], feeRate: 1 });
		await e.freighter.waitForConfirmation(sent.id);
		await e.receiver.receive(out);
		// The receiver pays 100 back to an address of the sender.
		const back = await e.freighter.createAddress({
			genesis,
			amount: 100n,
			proofCourierAddr: 'universerpc://localhost:10029'
		});
		const returned = await e.receiver.send({ addresses: [back], feeRate: 1 });
		await e.receiver.waitForConfirmation(returned.id);
		await e.freighter.receive(back);
		const burnt = await e.freighter.burn({
			assetId: Buffer.from(anchor.assetId, 'hex'),
			amount: 100n,
			feeRate: 1
		});
		await e.freighter.waitForConfirmation(burnt.id);
		const tooMuch = await address(e, 5000n);
		const failed = await e.freighter
			.send({ addresses: [tooMuch], feeRate: 1 })
			.then(
				() => expect.fail('sent more than the balance'),
				(err: unknown) => err as Error
			);

		const batches = await minter.listBatches();
		expect(
			batches.map((b) => [b.state, b.seedlings.map((s) => s.name)])
		).deep.equal([
			[BatchState.Finalized, ['flow asset', 'passive']],
			[BatchState.Finalized, ['group anchor']],
			[BatchState.Finalized, ['group reissue']],
			[BatchState.SeedlingCancelled, ['never minted']]
		]);
		expect(batches[1].seedlings[0].newGroup).equal(true);
		expect(batches[2].seedlings[0].groupKey).equal(anchor.groupKey);
		expect(batches[1].assets).deep.equal([
			{
				assetId: anchor.assetId,
				name: 'group anchor',
				type: AssetType.Normal,
				amount: 500n,
				groupKey: anchor.groupKey
			}
		]);
		expect(batches[1].anchorOutPoint).equal(anchor.anchorOutPoint);
		expect(batches[1].blockHeight).a('number');
		expect(batches[3].assets).deep.equal([]);
		for (const b of batches) {
			expect(b.createdAt).a('number');
			expect(b.updatedAt! >= b.createdAt!).equal(true);
		}
		expect(
			(
				await minter.listBatches({ states: [BatchState.SeedlingCancelled] })
			).map((b) => b.id)
		).deep.equal([cancelled.batchId]);

		const transfers = await e.freighter.listTransfers();
		expect(transfers.map((t) => [t.id, t.kind, t.state])).deep.equal([
			[sent.id, 'send', SendState.Complete],
			[burnt.id, 'burn', SendState.Complete],
			[transfers[2].id, 'send', SendState.Cancelled]
		]);
		const [send, burn, cancelledSend] = transfers;
		expect(send.recipients).deep.equal([
			{
				address: encodeAddress(out),
				assetId: flow.assetId,
				amount: 400n
			}
		]);
		// The passive asset in the same anchor is an input too.
		expect(
			send.inputs.map((i) => i.amount!).sort((x, y) => Number(x - y))
		).deep.equal([123n, 1000n]);
		const recipient = send.outputs.find((o) => o.address)!;
		expect([recipient.amount, recipient.delivered]).deep.equal([400n, true]);
		const change = send.outputs.find(
			(o) => !o.address && o.assetId === flow.assetId
		)!;
		expect(change.amount).equal(600n);
		// The passive asset moved into the change anchor.
		expect(send.outputs.find((o) => o.assetId !== flow.assetId)).to.include({
			anchorOutPoint: change.anchorOutPoint,
			amount: 123n
		});
		expect(send.anchorTxid).equal(change.anchorOutPoint.split(':')[0]);
		expect(send.blockHeight).a('number');
		expect(send.feeRate).equal(1);
		expect(cancelledSend.error).equal(failed.message);
		expect(cancelledSend.inputs).deep.equal([]);
		expect(burn.burn).deep.equal({ assetId: anchor.assetId, amount: 100n });
		expect(
			(await e.freighter.listTransfers({ kind: 'burn' })).map((t) => t.id)
		).deep.equal([burnt.id]);
		expect(
			(await e.freighter.listTransfers({ anchorTxid: send.anchorTxid })).map(
				(t) => t.id
			)
		).deep.equal([sent.id]);
		expect(await e.freighter.listTransfers({ activeOnly: true })).deep.equal(
			[]
		);
		expect(
			(await e.receiver.listTransfers()).map((t) => [
				t.id,
				t.recipients[0].amount
			])
		).deep.equal([[returned.id, 100n]]);

		const burns = await e.freighter.listBurns();
		expect(burns).to.have.length(1);
		expect(burns[0]).to.include({
			id: burnt.id,
			state: SendState.Complete,
			assetId: anchor.assetId,
			amount: 100n,
			anchorTxid: burn.anchorTxid
		});

		const addresses = await e.freighter.listAddresses();
		expect(addresses).to.have.length(1);
		expect(addresses[0]).to.include({
			address: encodeAddress(back),
			version: AddressVersion.V1,
			assetId: flow.assetId,
			amount: 100n,
			state: ReceiveState.Complete
		});
		const receives = await e.freighter.listReceives();
		expect(receives.map((r) => [r.address, r.state])).deep.equal([
			[encodeAddress(back), ReceiveState.Complete]
		]);
		expect(receives[0].outputs.map((o) => [o.assetId, o.amount])).deep.equal([
			[flow.assetId, 100n]
		]);
		expect(
			(
				await e.receiver.listReceives({ address: encodeAddress(out) })
			)[0].outputs.map((o) => o.amount)
		).deep.equal([400n]);
		// The receiver's address for 5000 never received anything.
		expect(
			await e.receiver.listReceives({ address: encodeAddress(tooMuch) })
		).deep.equal([]);
		expect(await e.receiver.listAddresses()).to.have.length(2);

		const balances = await e.freighter.listBalances();
		const byName = new Map(balances.map((b) => [b.name, b.balance]));
		expect(Object.fromEntries(byName)).deep.equal({
			'flow asset': 700n,
			passive: 123n,
			'group anchor': 400n,
			'group reissue': 250n
		});
		const groups = await e.freighter.listBalances({ groupBy: 'groupKey' });
		expect(groups.map((g) => [g.groupKey, g.balance])).deep.equal([
			[anchor.groupKey, 650n]
		]);
		expect(groups[0].balance).equal(
			balances
				.filter((b) => b.groupKey === anchor.groupKey)
				.reduce((sum, b) => sum + b.balance, 0n)
		);
		expect(await minter.listBalances({ groupBy: 'groupKey' })).deep.equal(
			groups
		);

		const utxos = await e.freighter.listUtxos();
		expect(new Set(utxos.map((u) => u.outPoint)).size).equal(utxos.length);
		const held = new Map<string, bigint>();
		for (const u of utxos)
			for (const a of u.assets)
				held.set(a.name, (held.get(a.name) ?? 0n) + a.amount);
		expect(Object.fromEntries(held)).deep.equal(Object.fromEntries(byName));
		expect(
			utxos
				.find((u) => u.outPoint === change.anchorOutPoint)!
				.assets.map((a) => [a.name, a.amount])
				.sort()
		).deep.equal([
			['flow asset', 600n],
			['passive', 123n]
		]);

		const listedGroups = await e.freighter.listGroups();
		expect(listedGroups).to.have.length(1);
		expect(listedGroups[0]).to.include({
			groupKey: anchor.groupKey,
			canIssue: true,
			decimalDisplay: 0,
			balance: 650n
		});
		expect(listedGroups[0].assets.map((a) => a.name).sort()).deep.equal([
			'group anchor',
			'group reissue'
		]);
		// The receiver holds no grouped asset.
		expect(await e.receiver.listGroups()).deep.equal([]);

		expect(
			(await e.freighter.fetchMeta(
				Buffer.from(anchor.assetId, 'hex')
			))!.data.toString()
		).equal('group meta');
		expect(await minter.fetchMeta(Buffer.from(flow.assetId, 'hex'))).equal(
			undefined
		);
		const unknown = await e.freighter
			.fetchMeta(Buffer.alloc(32, 7))
			.catch((err: unknown) => err);
		expect(isTapError(unknown, TapgardenErrorCode.ProofNotFound)).equal(true);
	});

	it('leaves amounts a pending send reserved out of balances when asked', async () => {
		const e = await env(1);
		const p = await e.freighter.queueSend({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		await e.freighter.advance(p.id, SendState.AnchorSign);
		expect((await e.freighter.listBalances())[0].balance).equal(1000n);
		expect(
			await e.freighter.listBalances({ includeReserved: false })
		).deep.equal([]);
		const [utxo] = await e.freighter.listUtxos();
		expect(utxo.assets[0].reservedBy).equal(p.id);
		await e.freighter.cancel(p.id);
		expect(
			(await e.freighter.listBalances({ includeReserved: false }))[0].balance
		).equal(1000n);
	});
});

describe('tapfreighter coin selection, consolidation and leases', function () {
	this.timeout(30000);
	type Env = Awaited<ReturnType<typeof env>>;
	const E = TapfreighterErrorCode;
	const rejection = async (pending: Promise<unknown>): Promise<unknown> => {
		try {
			await pending;
		} catch (error) {
			return error;
		}
		return expect.fail('resolved');
	};
	const flowAsset = async (e: Env): Promise<OwnedAssetRecord> =>
		(await e.minter.listAssets()).find((a) => a.name === 'flow asset')!;
	const selfSend = async (e: Env, amount: bigint): Promise<void> => {
		const owned = await flowAsset(e);
		const addr = await e.freighter.createAddress({
			genesis: decodeAsset(Buffer.from(owned.asset, 'hex')).genesis,
			amount,
			proofCourierAddr: 'universerpc://localhost:10029'
		});
		const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(p.id);
	};
	/** UTXOs of 100, 300 and 600 flow asset, the passive asset on the 600. */
	const threeUtxos = async (): Promise<{
		e: Env;
		at: Record<string, string>;
	}> => {
		const e = await env(undefined, true);
		await selfSend(e, 100n);
		await selfSend(e, 300n);
		const at: Record<string, string> = {};
		const id = (await flowAsset(e)).assetId;
		for (const a of await queryAssets(e.cfg.stores.assets, {
			assetId: id,
			unspentOnly: true
		}))
			at[a.amount] = a.anchorOutPoint;
		expect(Object.keys(at).sort()).deep.equal(['100', '300', '600']);
		return { e, at };
	};
	/** The anchors a send would spend, without sending it. */
	const selects = async (
		e: Env,
		amount: bigint,
		selection?: SendRequest['selection'],
		freighter = e.freighter
	): Promise<string[]> => {
		const q = await freighter.queueSend({
			addresses: [
				await e.receiver.createAddress({
					genesis: decodeAsset(Buffer.from((await flowAsset(e)).asset, 'hex'))
						.genesis,
					amount,
					proofCourierAddr: 'universerpc://localhost:10029'
				})
			],
			feeRate: 1,
			selection
		});
		try {
			const p = await freighter.advance(q.id, SendState.VirtualSign);
			const id = (await flowAsset(e)).assetId;
			return (p.inputs ?? [])
				.filter((a) => a.assetId === id)
				.map((a) => a.amount)
				.sort((x, y) => Number(x) - Number(y));
		} finally {
			await freighter.cancel(q.id);
		}
	};

	it('selects by each strategy, the smallest sufficient UTXO by default', async () => {
		const { e } = await threeUtxos();
		expect(await selects(e, 250n)).deep.equal(['300']);
		const S = SelectionStrategy;
		expect(
			await selects(e, 250n, { strategy: S.SmallestSufficient })
		).deep.equal(['300']);
		expect(await selects(e, 250n, { strategy: S.LargestFirst })).deep.equal([
			'600'
		]);
		// The 600 carries the passive asset, so two bare anchors win.
		expect(await selects(e, 350n, { strategy: S.FewestPassive })).deep.equal([
			'100',
			'300'
		]);
		expect(await selects(e, 350n)).deep.equal(['600']);
	});

	it('selects the same whatever order the store lists records in', async () => {
		const { e } = await threeUtxos();
		const before: string[][] = [];
		for (const strategy of Object.values(SelectionStrategy))
			before.push(await selects(e, 350n, { strategy }));
		const list = e.cfg.stores.assets.listAssets.bind(e.cfg.stores.assets);
		e.cfg.stores.assets.listAssets = async (f) => (await list(f)).reverse();
		const after: string[][] = [];
		for (const strategy of Object.values(SelectionStrategy))
			after.push(await selects(e, 350n, { strategy }));
		expect(after).deep.equal(before);
	});

	it('spends exactly the inputs a caller names, or fails and says why', async () => {
		const { e, at } = await threeUtxos();
		expect(await selects(e, 50n, { inputs: [at['600']] })).deep.equal(['600']);
		const id = (await flowAsset(e)).assetId;
		const [record] = await queryAssets(e.cfg.stores.assets, {
			anchorOutPoint: at['100'],
			assetId: id
		});
		expect(
			await selects(e, 50n, {
				inputs: [
					{
						assetId: record.assetId,
						scriptKey: record.scriptKey,
						anchorOutPoint: record.anchorOutPoint
					}
				]
			})
		).deep.equal(['100']);
		const send = async (
			amount: bigint,
			inputs: string[]
		): Promise<{ error: unknown; parcels: number }> => {
			const error = await rejection(
				e.freighter.send({
					addresses: [await address(e, amount)],
					feeRate: 1,
					selection: { inputs }
				})
			);
			return { error, parcels: e.wallet.broadcasts.length };
		};
		const sent = e.wallet.broadcasts.length;
		// Too little named is not topped up from the 600.
		const short = await send(200n, [at['100']]);
		expect(isTapError(short.error, E.InsufficientBalance)).equal(true);
		expect((short.error as Error).message).match(/named inputs hold 100/);
		// A spent anchor is refused, not replaced.
		const [mint] = (await e.minter.listAssets()).filter((a) => a.spent);
		const spent = await send(50n, [mint.anchorOutPoint]);
		expect(isTapError(spent.error, E.InputUnavailable)).equal(true);
		// One another send holds is a conflict, not a missing input.
		const held = await e.freighter.queueSend({
			addresses: [await address(e, 10n)],
			feeRate: 1,
			selection: { inputs: [at['300']] }
		});
		await e.freighter.advance(held.id, SendState.AnchorSign);
		const taken = await send(50n, [at['300']]);
		expect(isTapError(taken.error, E.ReservationConflict)).equal(true);
		expect((taken.error as Error).message).match(/held by another send/);
		expect(e.wallet.broadcasts.length).equal(sent);
		expect(
			isTapError(
				await rejection(
					e.freighter.queueSend({
						addresses: [await address(e, 10n)],
						feeRate: 1,
						selection: { inputs: ['not an outpoint'] }
					})
				),
				E.InvalidRequest
			)
		).equal(true);
	});

	it('consolidates N UTXOs into one that verifies and can be sent', async () => {
		const { e } = await threeUtxos();
		const id = (await flowAsset(e)).assetId;
		const p = await e.freighter.consolidate({
			assetId: Buffer.from(id, 'hex'),
			feeRate: 1
		});
		await e.freighter.waitForConfirmation(p.id);
		const live = (
			await queryAssets(e.cfg.stores.assets, { assetId: id, unspentOnly: true })
		).filter((a) => !a.watchOnly && !a.spentExternally);
		expect(live.map((a) => a.amount)).deep.equal(['1000']);
		const [merged] = live;
		const file = decodeFile(
			(await e.cfg.stores.proofs.getProofFile(
				merged.assetId,
				merged.scriptKey,
				merged.anchorOutPoint
			))!
		);
		await verifyFile(file, e.freighter.verifierContext());
		expect(fileLastProof(file).additionalInputs.length).equal(2);
		// The passive asset still has its own unspent record.
		expect(
			(await e.minter.listAssets()).filter(
				(a) => a.name === 'passive' && !a.spent
			).length
		).equal(1);
		// Fewer than two UTXOs is nothing to consolidate.
		expect(
			isTapError(
				await rejection(
					e.freighter.consolidate({
						assetId: Buffer.from(id, 'hex'),
						feeRate: 1
					})
				),
				E.InvalidRequest
			)
		).equal(true);
		const addr = await address(e, 1000n);
		const sent = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(sent.id);
		const got = await e.receiver.receive(addr);
		expect(got.state).equal(ReceiveState.Complete);
		expect((await e.receiver.listBalances())[0].balance).equal(1000n);
	});

	it('merges at most maxInputs, smallest first', async () => {
		const { e } = await threeUtxos();
		const id = (await flowAsset(e)).assetId;
		const p = await e.freighter.consolidate({
			assetId: Buffer.from(id, 'hex'),
			feeRate: 1,
			maxInputs: 2
		});
		await e.freighter.waitForConfirmation(p.id);
		expect(
			(
				await queryAssets(e.cfg.stores.assets, {
					assetId: id,
					unspentOnly: true
				})
			)
				.map((a) => a.amount)
				.sort()
		).deep.equal(['400', '600']);
	});

	/**
	 * Runs `body` with Date.now frozen, moving only when the test calls
	 * `tick`, so a lease expires exactly when the test says it does.
	 */
	const withClock = async (
		body: (tick: (ms: number) => void) => Promise<void>
	): Promise<void> => {
		const realNow = Date.now;
		let now = realNow();
		Date.now = (): number => now;
		try {
			await body((ms) => {
				now += ms;
			});
		} finally {
			Date.now = realNow;
		}
	};

	it('takes the inputs of a pre-broadcast parcel whose lease expired', () =>
		withClock(async (tick) => {
			const e = await env();
			const leased = new Freighter({ ...e.cfg, reservationLeaseMs: 50 });
			const stale = await leased.queueSend({
				addresses: [await address(e, 100n)],
				feeRate: 1
			});
			await leased.advance(stale.id, SendState.AnchorSign);
			const reservation = (await e.cfg.stores.assets.listAssets()).find(
				(a) => a.reservedBy === stale.id
			)!;
			expect(reservation.reservedAt).a('number');
			// Still leased: another send is refused.
			expect(
				isTapError(
					await rejection(
						leased.send({ addresses: [await address(e, 100n)], feeRate: 1 })
					),
					E.ReservationConflict
				)
			).equal(true);
			// More than the wallet holds, reserved or not, is a lack of funds.
			const owned = (await e.freighter.listAssets())
				.filter((a) => a.assetId === reservation.assetId && !a.spent)
				.reduce((t, a) => t + BigInt(a.amount), 0n);
			expect(
				isTapError(
					await rejection(
						leased.send({
							addresses: [await address(e, owned + 1n)],
							feeRate: 1
						})
					),
					E.InsufficientBalance
				)
			).equal(true);
			tick(60);
			// Without a lease nothing expires.
			expect(
				isTapError(
					await rejection(
						e.freighter.send({
							addresses: [await address(e, 100n)],
							feeRate: 1
						})
					),
					E.ReservationConflict
				)
			).equal(true);
			const fresh = await leased.send({
				addresses: [await address(e, 100n)],
				feeRate: 1
			});
			expect(fresh.state).equal(SendState.WaitTxConf);
			const old = await leased.getParcel(stale.id);
			expect(old.state).equal(SendState.Cancelled);
			expect(old.error).match(/LEASE_EXPIRED/);
			expect(
				isTapError(await rejection(leased.advance(stale.id)), E.ParcelCancelled)
			).equal(true);
		}));

	it('keeps a parcel at Broadcast whose lease expired', () =>
		withClock(async (tick) => {
			const e = await env();
			const leased = new Freighter({ ...e.cfg, reservationLeaseMs: 1 });
			const p = await leased.queueSend({
				addresses: [await address(e, 100n)],
				feeRate: 1
			});
			await leased.advance(p.id, SendState.Broadcast);
			tick(10);
			expect(
				isTapError(
					await rejection(
						leased.send({ addresses: [await address(e, 100n)], feeRate: 1 })
					),
					E.ReservationConflict
				)
			).equal(true);
			expect((await leased.getParcel(p.id)).state).equal(SendState.Broadcast);
			const [record] = await queryAssets(e.cfg.stores.assets, {
				unspentOnly: true
			});
			expect(
				isTapError(
					await rejection(leased.releaseLease(record.anchorOutPoint)),
					E.NotCancellable
				)
			).equal(true);
		}));

	it('retains an active dual-funded opening reservation through manual send lease recovery', async () => {
		const e = await env();
		const [record] = await queryAssets(e.cfg.stores.assets, {
			unspentOnly: true
		});
		const id = 'dual-open/' + 'ab'.repeat(32);
		expect(
			await e.cfg.stores.assets.reserveAssets!(id, [record], Date.now())
		).equal(true);
		expect(
			isTapError(
				await rejection(e.freighter.releaseLease(record.anchorOutPoint)),
				E.NotCancellable
			)
		).equal(true);
		const held = await queryAssets(e.cfg.stores.assets, {
			anchorOutPoint: record.anchorOutPoint
		});
		expect(held[0].reservedBy).equal(id);
	});

	it('releaseLease frees an anchor a stuck send holds', async () => {
		const e = await env();
		const stuck = await e.freighter.queueSend({
			addresses: [await address(e, 100n)],
			feeRate: 1
		});
		await e.freighter.advance(stuck.id, SendState.AnchorSign);
		const [record] = await queryAssets(e.cfg.stores.assets, {
			unspentOnly: true
		});
		expect(await e.freighter.releaseLease(record.anchorOutPoint)).deep.equal([
			stuck.id
		]);
		expect((await e.freighter.getParcel(stuck.id)).state).equal(
			SendState.Cancelled
		);
		const after = (await e.cfg.stores.assets.listAssets()).find(
			(a) => recordKeyOf(a) === recordKeyOf(record)
		)!;
		expect(after.reservedBy).equal(undefined);
		expect(after.reservedAt).equal(undefined);
		const p = await e.freighter.send({
			addresses: [await address(e, 100n)],
			feeRate: 1
		});
		expect(p.state).equal(SendState.WaitTxConf);
	});

	describe('a transfer that the network refuses for its fee', () => {
		/** Says `no` to what is sent while it is `tight`, and keeps it. */
		const network = (
			e: Env
		): { tight: boolean; refused: MsgTx[]; no: TapError } => {
			const net = {
				tight: true,
				refused: [] as MsgTx[],
				no: new TapError(WalletErrorCode.FeeTooLow, 'below the minimum', {
					details: { minimum: 5 }
				})
			};
			const { wallet } = e.cfg;
			const send = wallet.broadcast.bind(wallet);
			wallet.broadcast = async (tx): Promise<void> => {
				if (!net.tight) return send(tx);
				net.refused.push(tx);
				throw net.no;
			};
			return net;
		};
		const refusal = async (
			run: Promise<unknown>,
			code: TapErrorCode = WalletErrorCode.FeeTooLow
		): Promise<TapError> => {
			const error = await rejection(run);
			expect(isTapError(error, code), String(error)).equal(true);
			return error as TapError;
		};
		const holders = async (e: Env): Promise<(string | undefined)[]> => [
			...new Set((await e.minter.listAssets()).map((a) => a.reservedBy))
		];
		const state = async (e: Env, id: string): Promise<SendState> =>
			(await e.freighter.getParcel(id)).state;
		/** A send that is refused: of 250, so that it spends the 300, unless said. */
		const refused = async (
			e: Env,
			amount = 250n,
			selection?: SendRequest['selection']
		): Promise<{
			id: string;
			net: ReturnType<typeof network>;
			tx: MsgTx;
			to: TapAddress;
		}> => {
			const net = network(e);
			const to = await address(e, amount);
			await refusal(
				e.freighter.send({ addresses: [to], feeRate: 1, selection })
			);
			net.tight = false;
			const [{ id }] = await e.cfg.stores.parcels.listParcels({
				mayBeOutOnly: true
			});
			return { id, net, tx: net.refused[0], to };
		};
		const pays = async (
			e: Env,
			amount: bigint,
			to?: TapAddress
		): Promise<SendParcel> =>
			e.freighter.send({
				addresses: [to ?? (await address(e, amount))],
				feeRate: 2
			});
		const queued = async (e: Env, amount: bigint): Promise<string> =>
			(
				await e.freighter.queueSend({
					addresses: [await address(e, amount)],
					feeRate: 2
				})
			).id;
		/** Puts `tx` in the place of the last `n` that are out, and gives those back. */
		const instead = (e: Env, tx: MsgTx, n = 1): MsgTx[] => {
			const { broadcasts } = e.wallet;
			// One that was sent twice is in there twice.
			const all = new Map(broadcasts.map((x) => [txid(x).toString('hex'), x]));
			const left = [...all.values()];
			const gone = left.splice(-n);
			broadcasts.splice(0, broadcasts.length, ...left, tx);
			return gone;
		};
		const balance = async (e: Env): Promise<bigint> => {
			const { assetId: id } = await flowAsset(e);
			const all = await e.freighter.listBalances();
			return all.find((b) => b.assetId === id)?.balance ?? 0n;
		};

		it('is taken back by send(), burn() and consolidate(), with all that is needed to finish it', async () => {
			const { e } = await threeUtxos();
			const net = network(e);
			const units = {
				assetId: Buffer.from((await flowAsset(e)).assetId, 'hex'),
				feeRate: 1
			};
			const sent = e.wallet.broadcasts.length;
			for (const run of [
				async (): Promise<SendParcel> =>
					e.freighter.send({ addresses: [await address(e, 250n)], feeRate: 1 }),
				(): Promise<SendParcel> => e.freighter.burn({ ...units, amount: 250n }),
				(): Promise<SendParcel> => e.freighter.consolidate(units)
			]) {
				const before = (await e.cfg.stores.parcels.listParcels()).map(
					(p) => p.id
				);
				const error = await refusal(run());
				const [p, ...more] = (await e.cfg.stores.parcels.listParcels()).filter(
					(x) => !before.includes(x.id)
				);
				expect(more).deep.equal([]);
				expect(error.details).deep.equal({ minimum: 5, id: p.id });
				expect(error.cause).equal(net.no);
				expect(net.no.details).deep.equal({ minimum: 5 });
				expect(p).deep.include({
					state: SendState.Cancelled,
					mayBeOut: true,
					error: error.message,
					signedTx: encodeTx(net.refused[net.refused.length - 1]).toString(
						'hex'
					)
				});
				for (const kept of [p.packets, p.inputs, p.template])
					expect(kept).not.equal(undefined);
				expect(await holders(e)).deep.equal([undefined]);
			}
			expect(net.refused.length).equal(3);
			expect(e.wallet.broadcasts.length).equal(sent);
			expect(await e.freighter.resume()).deep.equal([]);
		});

		it('stays where the host queued it: it is sent again, or taken back by cancel() and releaseLease()', async () => {
			const e = await env();
			const net = network(e);
			const { anchorOutPoint } = await flowAsset(e);
			const waiting = async (): Promise<string> => {
				const id = await queued(e, 400n);
				const { details } = await refusal(e.freighter.advance(id));
				expect(details).deep.include({ id });
				expect(await state(e, id)).equal(SendState.Broadcast);
				expect(await holders(e)).deep.equal([id]);
				return id;
			};
			for (const free of [
				(id: string): Promise<unknown> => new Freighter(e.cfg).cancel(id),
				(): Promise<unknown> => e.freighter.releaseLease(anchorOutPoint)
			]) {
				const id = await waiting();
				await free(id);
				expect(await state(e, id)).equal(SendState.Cancelled);
				expect(await holders(e)).deep.equal([undefined]);
			}
			const id = await waiting();
			// Any other failure, and nobody can tell whether it is out.
			const { broadcast } = e.cfg.wallet;
			e.cfg.wallet.broadcast = async (): Promise<void> => {
				throw new Error('the server is away');
			};
			await rejection(e.freighter.advance(id));
			await refusal(e.freighter.cancel(id), E.NotCancellable);
			e.cfg.wallet.broadcast = broadcast;
			await refusal(e.freighter.advance(id));
			net.tight = false;
			await e.freighter.advance(id, SendState.WaitTxConf);
			e.wallet.broadcasts.pop();
			await refusal(e.freighter.cancel(id), E.NotCancellable);
			await e.freighter.waitForConfirmation(id);
		});

		for (const code of [WalletErrorCode.FeeTooLow, WalletErrorCode.InputGone])
			it(`is not taken back once the chain shows its units as spent, or shows nothing (${code})`, async () => {
				const e = await env();
				const net = network(e);
				net.no = new TapError(code);
				const id = await queued(e, 400n);
				await refusal(e.freighter.advance(id), code);
				const server = lateServer(e);
				await refusal(e.freighter.cancel(id), E.NotCancellable);
				server.gone = true;
				expect(
					((await rejection(e.freighter.cancel(id))) as Error).message
				).equal('the server is gone');
				expect(await state(e, id)).equal(SendState.Broadcast);
				expect(await holders(e)).deep.equal([id]);
				Object.assign(server, { gone: false, late: false });
				net.tight = false;
				await e.freighter.waitForConfirmation(id);
			});

		it('gives one of its units to the next transfer of the asset, by each strategy', async () => {
			const { e, at } = await threeUtxos();
			expect(await selects(e, 50n)).deep.equal(['100']);
			const { id } = await refused(e);
			expect((await e.freighter.getParcel(id)).inputs![0].amount).equal('300');
			for (const strategy of Object.values(SelectionStrategy)) {
				expect(await selects(e, 50n, { strategy })).deep.equal(['300']);
				expect(await selects(e, 380n, { strategy })).include('300');
			}
			expect(await selects(e, 380n)).deep.equal(['100', '300']);
			expect(await selects(e, 650n)).deep.equal(['300', '600']);
			// A host that names what it spends answers for that itself.
			expect(await selects(e, 50n, { inputs: [at['100']] })).deep.equal([
				'100'
			]);
		});

		it('gives another of them where a second one has the first', async () => {
			const { e, at } = await threeUtxos();
			await refused(e, 650n, { inputs: [at['100'], at['600']] });
			const second = await queued(e, 20n);
			const { inputs } = await e.freighter.advance(
				second,
				SendState.AnchorSign
			);
			expect(inputs!.map((a) => a.amount)).deep.equal(['100']);
			// The second one can be let go of, and then nothing would keep the
			// first from being paid beside this one.
			expect(await selects(e, 50n)).deep.equal(['600']);
		});

		it('is passed by only where another one that has its units is out', async () => {
			const { e } = await threeUtxos();
			const { id, net } = await refused(e);
			const waits = async (): Promise<void> => {
				const { message, details } = await refusal(
					selects(e, 50n),
					E.ReservationConflict
				);
				expect(message).include(id);
				// Not for good: it goes on once the other one has ended.
				expect(details).equal(undefined);
			};
			const second = await queued(e, 20n);
			await e.freighter.advance(second, SendState.AnchorSign);
			await waits();
			const third = await queued(e, 50n);
			await refusal(e.freighter.advance(third), E.ReservationConflict);
			expect(await state(e, third)).equal(SendState.VirtualCommitmentSelect);
			net.tight = true;
			await refusal(e.freighter.advance(second));
			await waits();
			net.tight = false;
			await e.freighter.advance(second, SendState.WaitTxConf);
			expect(await selects(e, 50n)).deep.equal(['100']);
			// It left the mempool, and the network takes it no more.
			e.wallet.broadcasts.pop();
			net.tight = true;
			await refusal(e.freighter.advance(second));
			await waits();
			await e.freighter.cancel(second);
			expect(await selects(e, 50n)).deep.equal(['300']);
			net.tight = false;
			const { inputs } = await e.freighter.advance(third, SendState.WaitTxConf);
			expect(inputs!.map((a) => a.amount)).deep.equal(['300']);
		});

		it('is not paid once more until another one that has its units is six blocks deep', async () => {
			const { e } = await threeUtxos();
			const { id, to } = await refused(e);
			const other = await pays(e, 290n);
			expect(other.inputs!.map((a) => a.amount)).deep.equal(['300']);
			const waits = async (): Promise<void> => {
				const { message, details } = await refusal(
					pays(e, 250n, to),
					E.ReservationConflict
				);
				expect(message).include(id);
				expect(details).equal(undefined);
			};
			await waits();
			expect(await selects(e, 50n)).deep.equal(['100']);
			await e.freighter.waitForConfirmation(other.id);
			await waits();
			(e.cfg.chain as Chain).mine(4);
			await waits();
			(e.cfg.chain as Chain).mine();
			expect((await pays(e, 250n, to)).state).equal(SendState.WaitTxConf);
		});

		it('is paid once more with what the one that has its units left', async () => {
			const { e } = await threeUtxos();
			const { to } = await refused(e);
			const other = await pays(e, 20n);
			await refusal(pays(e, 250n, to), E.ReservationConflict);
			await e.freighter.waitForConfirmation(other.id);
			const { inputs } = await pays(e, 250n, to);
			expect(inputs!.map((a) => a.amount)).deep.equal(['280']);
		});

		it('is not paid once more after a reorganisation has put it in the place of another', async () => {
			const { e } = await threeUtxos();
			const { id, to, tx } = await refused(e);
			const other = await pays(e, 20n);
			await e.freighter.waitForConfirmation(other.id);
			await e.freighter.reconcile();
			(e.cfg.chain as Chain).reorgOut(...instead(e, tx));
			const { details } = await refusal(
				pays(e, 250n, to),
				E.ReservationConflict
			);
			expect(details).deep.equal({ by: id });
			await e.freighter.waitForConfirmation(id);
			await e.receiver.receive(to);
		});

		it('is not burned once more either', async () => {
			const { e } = await threeUtxos();
			const net = network(e);
			const units = Buffer.from((await flowAsset(e)).assetId, 'hex');
			const burns = (): Promise<SendParcel> =>
				e.freighter.burn({ assetId: units, amount: 250n, feeRate: 2 });
			await refusal(burns());
			net.tight = false;
			await pays(e, 20n);
			await refusal(burns(), E.ReservationConflict);
		});

		it('is out when the next one looks: that pays nothing, and it is finished', async () => {
			const { e } = await threeUtxos();
			const { id, tx } = await refused(e);
			e.wallet.broadcasts.push(tx);
			const sent = e.wallet.broadcasts.length;
			const again = async (): Promise<SendParcel> =>
				e.freighter.send({ addresses: [await address(e, 250n)], feeRate: 2 });
			const { details } = await refusal(again(), E.ReservationConflict);
			expect(details).deep.equal({ by: id });
			expect(e.wallet.broadcasts.length).equal(sent);
			const back = await e.freighter.getParcel(id);
			expect(back.state).equal(SendState.WaitTxConf);
			expect(back.error).equal(undefined);
			const [done] = await e.freighter.resume();
			expect(done).deep.include({ id, state: SendState.Complete });
			// Now it is another payment.
			expect((await again()).state).equal(SendState.WaitTxConf);
		});

		/** Finds the first one, of `id`, while the second waits in the queue. */
		const finds: [string, (e: Env, second: string) => Promise<unknown>][] = [
			['by itself', async (): Promise<void> => undefined],
			['after a pass', (e): Promise<unknown> => e.freighter.reconcile()],
			[
				'after a stop of the app',
				async (e, second): Promise<void> => {
					// The first is stored as out, and nothing more was done.
					const { assets } = e.cfg.stores;
					const { reserveAssets } = assets;
					assets.reserveAssets = async (): Promise<never> => {
						throw new Error('killed');
					};
					await rejection(e.freighter.advance(second));
					assets.reserveAssets = reserveAssets;
				}
			]
		];
		for (const [when, find] of finds)
			it(`is out when one that was queued since goes on (${when}): that is taken back, for good`, async () => {
				const { e } = await threeUtxos();
				const { id, tx, to } = await refused(e);
				const second = await e.freighter.queueSend({
					addresses: [to],
					feeRate: 2
				});
				const passive = (await e.minter.listAssets()).find(
					(a) => a.name === 'passive'
				)!;
				const another = await e.freighter.queueBurn({
					assetId: Buffer.from(passive.assetId, 'hex'),
					amount: 3n,
					feeRate: 2
				});
				e.wallet.broadcasts.push(tx);
				await find(e, second.id);
				expect(await state(e, second.id)).lessThan(SendState.VirtualSign);
				const { transferFunds } = e.wallet;
				const host = new Freighter(e.cfg);
				const said = (await host.resume()).find((x) => x.id === second.id)!;
				for (let i = 0; i < 2; i++) await host.resume();
				// It is paid once.
				expect(await balance(e)).equal(750n);
				expect(await state(e, id)).equal(SendState.Complete);
				await e.receiver.receive(to);
				expect(await state(e, second.id)).equal(SendState.Cancelled);
				expect(said.state).equal(SendState.Cancelled);
				expect(isTapError(said.error, E.ReservationConflict)).equal(true);
				expect((said.error as TapError).details).deep.equal({ by: id });
				// The transfer of another asset is no second payment, and the only
				// one that was funded.
				expect(await state(e, another.id)).equal(SendState.Complete);
				expect(e.wallet.transferFunds).equal(transferFunds + 1);
			});

		it('is out when a pass looks for it while the next one chooses its units', async () => {
			const { e } = await threeUtxos();
			const { id, tx, to } = await refused(e);
			const { parcels } = e.cfg.stores;
			const listParcels = parcels.listParcels.bind(parcels);
			const asked = askedFor(e, tx);
			let pass: Promise<unknown> | undefined;
			parcels.listParcels = async (filter): Promise<SendParcel[]> => {
				// The next one has looked for it, and asks once more to choose.
				if (filter?.mayBeOutOnly && asked()) {
					parcels.listParcels = listParcels;
					e.wallet.broadcasts.push(tx);
					pass = e.freighter.reconcile();
					while ((await state(e, id)) === SendState.Cancelled)
						await new Promise((done) => setImmediate(done));
				}
				return listParcels(filter);
			};
			const { transferFunds } = e.wallet;
			const { details } = await refusal(
				pays(e, 250n, to),
				E.ReservationConflict
			);
			expect(details).deep.equal({ by: id });
			expect(e.wallet.transferFunds).equal(transferFunds);
			await pass;
			expect(e.wallet.broadcasts.pop()).equal(tx);
		});

		it('is out when one that was shown to its user meanwhile is confirmed', async () => {
			const { e } = await threeUtxos();
			const { id, tx } = await refused(e);
			const shares = await queued(e, 20n);
			await e.freighter.advance(shares, SendState.StorePreBroadcast);
			const second = await refusal(pays(e, 50n), E.ReservationConflict);
			expect(second.details).equal(undefined);
			await e.freighter.cancel(shares);
			// Another that has its units goes out, so that the next takes others.
			await pays(e, 20n);
			const shown = await queued(e, 50n);
			await e.freighter.advance(shown, SendState.StorePreBroadcast);
			instead(e, tx);
			await e.freighter.reconcile();
			const { details } = await refusal(
				e.freighter.advance(shown),
				E.ReservationConflict
			);
			expect(details).deep.equal({ by: id });
			expect(await state(e, shown)).equal(SendState.Cancelled);
			expect(e.wallet.broadcasts.pop()).equal(tx);
		});

		it('is out when one that has its unit and was shown to its user is confirmed: that takes its place', async () => {
			const { e } = await threeUtxos();
			const { id, tx, to } = await refused(e);
			const { id: shown } = await e.freighter.queueSend({
				addresses: [to],
				feeRate: 2
			});
			await e.freighter.advance(shown, SendState.StorePreBroadcast);
			e.wallet.broadcasts.push(tx);
			await e.freighter.reconcile();
			expect(await state(e, id)).equal(SendState.WaitTxConf);
			// The server drops it for the one that pays more.
			e.wallet.broadcasts.pop();
			await e.freighter.waitForConfirmation(shown);
			const { details } = await refusal(
				e.freighter.advance(id),
				E.ParcelOvertaken
			);
			expect(details).deep.equal({ by: shown });
			await e.receiver.receive(to);
			expect(await balance(e)).equal(750n);
		});

		it('may be out where its units are spent and it does not show: the next one waits for another look', async () => {
			const { e, at } = await threeUtxos();
			const { id } = await refused(e);
			const { chain } = e.cfg;
			const unspent = chain.isAnchorUnspent.bind(chain);
			chain.isAnchorUnspent = async (point, script): Promise<boolean> =>
				formatOutPoint(point) !== at['300'] && unspent(point, script);
			const again = async (): Promise<SendParcel> =>
				e.freighter.send({ addresses: [await address(e, 50n)], feeRate: 2 });
			const { details } = await refusal(again(), E.ReservationConflict);
			expect(details).deep.equal({ by: id });
			const next = await again();
			expect(next.inputs!.map((a) => a.amount)).deep.equal(['100']);
		});

		it('is so as long as the last attempt says it, and never once it has its block', async () => {
			const e = await env();
			const net = network(e);
			net.tight = false;
			const { id } = await e.freighter.queueSend({
				addresses: [await address(e, 400n)],
				feeRate: 1
			});
			await e.freighter.advance(id, SendState.WaitTxConf);
			const mark = async (): Promise<string | undefined> =>
				(await e.freighter.getParcel(id)).refusedWith;
			e.wallet.broadcasts.pop();
			net.tight = true;
			await refusal(e.freighter.advance(id));
			expect(await mark()).equal(WalletErrorCode.FeeTooLow);
			net.no = new TapError(WalletErrorCode.InputGone);
			await refusal(e.freighter.advance(id), WalletErrorCode.InputGone);
			expect(await mark()).equal(WalletErrorCode.InputGone);
			net.tight = false;
			const { chain } = e.cfg;
			const { waitForConfirmation } = chain;
			chain.waitForConfirmation = async (): Promise<never> => {
				throw new Error('no block yet');
			};
			await rejection(e.freighter.advance(id));
			expect(await mark()).equal(undefined);
			chain.waitForConfirmation = waitForConfirmation;
			const done = await e.freighter.waitForConfirmation(id);
			// A version that does not know the mark leaves it on.
			await e.cfg.stores.parcels.putParcel({
				...done,
				refusedWith: WalletErrorCode.FeeTooLow
			});
			await refusal(e.freighter.cancel(id), E.NotCancellable);
		});

		it('can be taken back again when it came out and left the mempool, and come back', async () => {
			const { e } = await threeUtxos();
			const { id, tx, net } = await refused(e);
			for (let i = 0; i < 2; i++) {
				e.wallet.broadcasts.push(tx);
				await e.freighter.reconcile();
				expect(await state(e, id)).equal(SendState.WaitTxConf);
				await refusal(e.freighter.cancel(id), E.NotCancellable);
				e.wallet.broadcasts.pop();
				net.tight = true;
				const [{ error }] = await e.freighter.resume();
				expect(isTapError(error, WalletErrorCode.FeeTooLow)).equal(true);
				net.tight = false;
				expect((await e.freighter.cancel(id)).mayBeOut).equal(true);
				expect(await holders(e)).deep.equal([undefined]);
			}
		});

		it('can be taken back when its coin is gone, and only by the host', async () => {
			const { e, at } = await threeUtxos();
			const net = network(e);
			net.no = new TapError(WalletErrorCode.InputGone);
			for (const free of [
				(id: string): Promise<unknown> => e.freighter.cancel(id),
				(): Promise<unknown> => e.freighter.releaseLease(at['300'])
			]) {
				const { details } = await refusal(
					pays(e, 250n),
					WalletErrorCode.InputGone
				);
				const id = details!.id as string;
				expect(await state(e, id)).equal(SendState.Broadcast);
				net.tight = false;
				await e.freighter.advance(id, SendState.WaitTxConf);
				const tx = e.wallet.broadcasts.pop()!;
				net.tight = true;
				const [{ error }] = await e.freighter.resume();
				expect(error).deep.include({
					code: WalletErrorCode.InputGone,
					details: { id }
				});
				await free(id);
				expect(await holders(e)).deep.equal([undefined]);
				// The coin may be back, and the transaction with it.
				e.wallet.broadcasts.push(tx);
				await e.freighter.reconcile();
				expect(await state(e, id)).equal(SendState.WaitTxConf);
				e.wallet.broadcasts.pop();
				await e.freighter.resume();
				await free(id);
			}
		});

		it('is finished after a reorganisation that puts it in the place of the next one', async () => {
			const { e } = await threeUtxos();
			const { id, tx, to } = await refused(e);
			const next = await pays(e, 250n, to);
			await e.freighter.waitForConfirmation(next.id);
			await e.freighter.reconcile();
			expect(await balance(e)).equal(750n);
			(e.cfg.chain as Chain).reorgOut(...instead(e, tx));
			// What the next one left is on no chain, and may end the pass for now.
			await e.freighter.reconcile().catch(() => undefined);
			expect(await state(e, id)).equal(SendState.WaitTxConf);
			await e.freighter.waitForConfirmation(id);
			await e.freighter.reconcile();
			expect(await balance(e)).equal(750n);
			await e.receiver.receive(to);
		});

		it('is looked for until another that has its units is six blocks deep, and so is one that was overtaken', async () => {
			const { e } = await threeUtxos();
			const { id, tx } = await refused(e);
			const next = await pays(e, 20n);
			const [other] = instead(e, tx);
			await e.freighter.reconcile();
			await e.freighter.waitForConfirmation(id);
			await refusal(e.freighter.advance(next.id), E.ParcelOvertaken);
			await e.freighter.cancel(next.id);
			const mayBeOut = async (): Promise<string[]> =>
				(await e.cfg.stores.parcels.listParcels({ mayBeOutOnly: true })).map(
					(p) => p.id
				);
			(e.cfg.chain as Chain).mine(4);
			await e.freighter.reconcile();
			expect(await mayBeOut()).deep.equal([next.id]);
			(e.cfg.chain as Chain).mine();
			await e.freighter.reconcile();
			expect(await mayBeOut()).deep.equal([]);
			const asked = askedFor(e, other);
			await e.freighter.reconcile();
			expect(asked()).equal(0);
		});

		/** A payment of 250 as an app shows it, whose user has yet to confirm it. */
		const shown = async (
			e: Env,
			to: TapAddress,
			selection?: SendRequest['selection']
		): Promise<string> => {
			const { id } = await e.freighter.queueSend({
				addresses: [to],
				feeRate: 2,
				selection
			});
			await e.freighter.advance(id, SendState.StorePreBroadcast);
			return id;
		};
		/** The first of two tries of a payment is refused and let go of. */
		const twice = async (
			e: Env,
			steps: readonly string[] = ['first', 'refused', 'second']
		): Promise<{
			first: string;
			second: string;
			tx: MsgTx;
			to: TapAddress;
		}> => {
			const net = network(e);
			const to = await address(e, 250n);
			const ids = { first: '', second: '' };
			for (const step of steps)
				if (step === 'refused') await refusal(e.freighter.advance(ids.first));
				else ids[step as keyof typeof ids] = await shown(e, to);
			await e.freighter.cancel(ids.first);
			net.tight = false;
			return { ...ids, tx: net.refused[0], to };
		};

		for (const [when, steps] of [
			['while the first stood refused', ['first', 'refused', 'second']],
			['after the first', ['first', 'second', 'refused']],
			['before the first', ['second', 'first', 'refused']]
		] as const)
			it(`is not paid beside a second try that was shown ${when}: that one is made again`, async () => {
				const { e } = await threeUtxos();
				const { first, second, to } = await twice(e, steps);
				const sent = e.wallet.broadcasts.length;
				const { details } = await refusal(
					e.freighter.advance(second),
					E.ReservationConflict
				);
				expect(details).deep.equal({ cancelled: first });
				expect(await state(e, second)).equal(SendState.Cancelled);
				expect(await holders(e)).deep.equal([undefined]);
				expect(e.wallet.broadcasts.length).equal(sent);
				const again = await e.freighter.advance(
					await shown(e, to),
					SendState.WaitTxConf
				);
				// Only one of the two can confirm.
				expect(again.inputs!.map(recordKeyOf)).deep.equal(
					(await e.freighter.getParcel(first)).inputs!.map(recordKeyOf)
				);
				await e.freighter.waitForConfirmation(again.id);
				await e.receiver.receive(to);
				expect(await balance(e)).equal(750n);
			});

		it('is not paid beside one that leaves out the kind of its units', async () => {
			const e = await env();
			const genesis = decodeAsset(
				Buffer.from((await flowAsset(e)).asset, 'hex')
			).genesis;
			const own = await e.freighter.createAddress({
				genesis,
				amount: 400n,
				version: AddressVersion.V2,
				proofCourierAddr: 'authmailbox+universerpc://localhost:10029'
			});
			await e.freighter.waitForConfirmation((await pays(e, 400n, own)).id);
			await e.freighter.receive(own);
			const { id, to } = await refused(e);
			const { details } = await refusal(
				e.freighter.send({
					addresses: [to],
					feeRate: 2,
					selection: { excludeScriptKeyTypes: [ScriptKeyType.UniquePedersen] }
				}),
				E.ReservationConflict
			);
			expect(details).deep.equal({ cancelled: id });
			const { inputs } = await pays(e, 250n, to);
			expect(inputs!.map((a) => a.amount)).deep.equal(['400']);
		});

		it('does not hold up a second try whose inputs the host names', async () => {
			const { e, at } = await threeUtxos();
			const { to } = await refused(e);
			const named = await shown(e, to, { inputs: [at['600']] });
			await e.freighter.advance(named, SendState.WaitTxConf);
		});

		it('does not hold up one that was shown before and pays somebody else', async () => {
			const { e } = await threeUtxos();
			const net = network(e);
			const first = await shown(e, await address(e, 250n));
			await refusal(e.freighter.advance(first));
			const other = await shown(e, await address(e, 250n));
			await e.freighter.cancel(first);
			net.tight = false;
			await e.freighter.advance(other, SendState.WaitTxConf);
		});

		it('does not hold up a second try once its own units can be given to nobody', async () => {
			const { e } = await threeUtxos();
			const { id, to } = await refused(e);
			for (const a of (await e.freighter.getParcel(id)).inputs!)
				await e.cfg.stores.assets.putAsset({ ...a, refused: 'old-format' });
			const { inputs } = await pays(e, 250n, to);
			expect(inputs![0].amount).equal('600');
		});

		/** What the app does between the look that finds the first and the next step of the second. */
		const between: [string, (e: Env, first: string) => Promise<unknown>][] = [
			['at once', async (): Promise<void> => undefined],
			[
				'once that is done',
				(e, first): Promise<unknown> => e.freighter.waitForConfirmation(first)
			],
			[
				'once that is six blocks deep',
				async (e, first): Promise<void> => {
					await e.freighter.waitForConfirmation(first);
					(e.cfg.chain as Chain).mine(5);
					await e.freighter.repairProofs();
				}
			]
		];
		for (const [stage, from] of [
			['queued', async (): Promise<Env> => env()],
			['shown', async (): Promise<Env> => (await threeUtxos()).e]
		] as const)
			for (const [when, passes] of between)
				it(`is out after a second try was ${stage}, which goes on ${when}: that is taken back`, async () => {
					const e = await from();
					const net = network(e);
					const to = await address(e, 250n);
					const first = await shown(e, to);
					await refusal(e.freighter.advance(first));
					const second =
						stage === 'shown'
							? await shown(e, to)
							: (await e.freighter.queueSend({ addresses: [to], feeRate: 2 }))
									.id;
					await e.freighter.cancel(first);
					net.tight = false;
					e.wallet.broadcasts.push(net.refused[0]);
					await e.freighter.reconcile();
					await passes(e, first);
					const said = (await e.freighter.resume()).find(
						(x) => x.id === second
					)!;
					expect(said.state).equal(SendState.Cancelled);
					expect(isTapError(said.error, E.ReservationConflict)).equal(true);
					expect((said.error as TapError).details).deep.equal({ by: first });
					await e.freighter.waitForConfirmation(first);
					await e.receiver.receive(to);
					expect(await balance(e)).equal(750n);
					expect(await holders(e)).deep.equal([undefined]);
					// Then nothing has to find it any more.
					(e.cfg.chain as Chain).mine(5);
					await e.freighter.repairProofs();
					expect((await e.freighter.getParcel(first)).buried).equal(true);
				});

		it('is out when a pass looks for it while a second try goes out', async () => {
			const { e } = await threeUtxos();
			const { first, second, tx } = await twice(e);
			const { parcels } = e.cfg.stores;
			const listParcels = parcels.listParcels.bind(parcels);
			parcels.listParcels = async (filter): Promise<SendParcel[]> => {
				if (filter?.mayBeOutOnly) {
					parcels.listParcels = listParcels;
					e.wallet.broadcasts.push(tx);
					await e.freighter.reconcile();
				}
				return listParcels(filter);
			};
			const { details } = await refusal(
				e.freighter.advance(second),
				E.ReservationConflict
			);
			expect(details).deep.equal({ by: first });
			expect(e.wallet.broadcasts.pop()).equal(tx);
		});

		for (const later of [1, 2])
			it(`has the place of the next one, and what spends the units of that is let go of (${later} later)`, async () => {
				const { e } = await threeUtxos();
				const { id, tx, net } = await refused(e);
				const line = [await pays(e, 20n)];
				while (line.length <= later) {
					await e.freighter.waitForConfirmation(line[line.length - 1].id);
					line.push(await pays(e, 110n));
				}
				expect(line.map((p) => p.inputs![0].amount)).deep.equal(
					['300', '280', '170'].slice(0, line.length)
				);
				const last = line[later].id;
				(e.cfg.chain as Chain).reorgOut(...instead(e, tx, line.length));
				net.no = new TapError(WalletErrorCode.InputGone);
				net.tight = true;
				await refusal(e.freighter.advance(last), WalletErrorCode.InputGone);
				await refusal(e.freighter.cancel(last), E.NotCancellable);
				net.tight = false;
				await e.freighter.reconcile().catch(() => undefined);
				await e.freighter.waitForConfirmation(id);
				await e.freighter.cancel(last);
				await e.freighter.reconcile();
				expect(await holders(e)).deep.equal([undefined]);
				expect(await balance(e)).equal(750n);
			});
	});
});
const recordKeyOf = (a: OwnedAssetRecord): string =>
	`${a.assetId}:${a.scriptKey}:${a.anchorOutPoint}`;

/** Counts the chain calls proof verification makes. */
const countChain = (
	chain: TransferChain
): { headers: number; tips: number; reset(): void } => {
	const counts = {
		headers: 0,
		tips: 0,
		reset(): void {
			counts.headers = 0;
			counts.tips = 0;
		}
	};
	const verifyHeader = chain.verifyHeader.bind(chain);
	chain.verifyHeader = (h, height): Promise<void> => {
		counts.headers++;
		return verifyHeader(h, height);
	};
	const currentHeight = chain.currentHeight.bind(chain);
	chain.currentHeight = (): Promise<number> => {
		counts.tips++;
		return currentHeight();
	};
	return counts;
};

describe('tapfreighter verification cost', function () {
	this.timeout(240_000);
	const hops = Number(process.env.DOBERGE_BENCH_HOPS ?? 16);
	/** Pays `n` single-unit sends, each growing the sender's change history by one proof. */
	const grow = async (
		e: Awaited<ReturnType<typeof env>>,
		freighter: Freighter,
		n: number
	): Promise<void> => {
		for (let i = 0; i < n; i++) {
			const p = await freighter.send({
				addresses: [await address(e, 1n)],
				feeRate: 1
			});
			await freighter.waitForConfirmation(p.id);
		}
	};
	/** One send to three addresses, so four outputs, with its header lookups and time. */
	const measure = async (
		e: Awaited<ReturnType<typeof env>>,
		freighter: Freighter,
		counts: ReturnType<typeof countChain>
	): Promise<{ headers: number; tips: number; ms: number }> => {
		const addresses = [
			await address(e, 1n),
			await address(e, 2n),
			await address(e, 3n)
		];
		counts.reset();
		const start = performance.now();
		const p = await freighter.send({ addresses, feeRate: 1 });
		await freighter.waitForConfirmation(p.id);
		return {
			headers: counts.headers,
			tips: counts.tips,
			ms: Math.round(performance.now() - start)
		};
	};

	it('looks up a constant number of headers per send whatever the history length', async () => {
		const e = await env();
		const counts = countChain(e.cfg.chain);
		await grow(e, e.freighter, hops);
		const short = await measure(e, e.freighter, counts);
		await grow(e, e.freighter, hops);
		const long = await measure(e, e.freighter, counts);
		const cold = await measure(e, new Freighter(e.cfg), counts);
		console.log(
			`      history ${hops + 2} proofs: ${JSON.stringify(short)}\n` +
				`      history ${2 * hops + 3} proofs: ${JSON.stringify(long)}\n` +
				`      history ${2 * hops + 4} proofs, new Freighter: ${JSON.stringify(
					cold
				)}`
		);
		expect(long.headers).equal(short.headers);
		expect(long.headers).lessThan(2 * hops + 3);
		// A Freighter that has verified nothing replays the input's history once.
		expect(cold.headers).within(2 * hops + 4, 2 * hops + 4 + long.headers);
	});

	it('keeps the files it checked while the chain has no answer', async () => {
		const e = await env();
		const counts = countChain(e.cfg.chain);
		await grow(e, e.freighter, hops);
		const usual = await measure(e, e.freighter, counts);
		const { chain } = e.cfg;
		const { verifyHeader } = chain;
		const error = new TapError(TapgardenErrorCode.ChainNoAnswer, 'away');
		const to = await address(e, 1n);
		chain.verifyHeader = (): Promise<never> => Promise.reject(error);
		await e.freighter.send({ addresses: [to], feeRate: 1 }).then(
			() => expect.fail('sent'),
			(x: unknown) => expect(x).equal(error)
		);
		chain.verifyHeader = verifyHeader;
		expect((await measure(e, e.freighter, counts)).headers).equal(
			usual.headers
		);
	});

	it('lets a receive finish while a send verifies proofs', async () => {
		const e = await env();
		await grow(e, e.freighter, 2);
		const [owned] = await e.freighter.listAssets();
		const addr = await e.freighter.createAddress({
			genesis: decodeAsset(Buffer.from(owned.asset, 'hex')).genesis,
			amount: 5n,
			proofCourierAddr: 'universerpc://localhost:10029'
		});
		const paid = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(paid.id);
		// A Freighter with nothing verified yet must verify the change's history.
		const sender = new Freighter(e.cfg);
		let release!: () => void;
		let entered!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const ready = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const verifyHeader = e.cfg.chain.verifyHeader.bind(e.cfg.chain);
		let held = false;
		e.cfg.chain.verifyHeader = async (h, height): Promise<void> => {
			if (!held) {
				held = true;
				entered();
				await gate;
			}
			return verifyHeader(h, height);
		};
		const sending = sender
			.send({ addresses: [await address(e, 7n)], feeRate: 1 })
			.then((p) => sender.waitForConfirmation(p.id));
		await ready;
		// The send stays held until the receive has finished, so a receive that
		// waits on the send never settles and the test times out.
		const received = await e.freighter.receive(addr);
		expect(received.state).equal(ReceiveState.Complete);
		release();
		await sending;
	});
});

describe('tapfreighter flow controls', () => {
	const E = TapfreighterErrorCode;
	/** A parcel as a store holds it: without the keys a stage cleared. */
	const asStored = (p: SendParcel): SendParcel =>
		JSON.parse(JSON.stringify(p)) as SendParcel;
	/** Makes the wallet report a fee and size, and records what it is asked. */
	const fees = (
		e: Awaited<ReturnType<typeof env>>,
		{ fee, vsize }: { fee?: bigint; vsize?: number } = { fee: 300n, vsize: 999 }
	): {
		fee: bigint | undefined;
		vsize: number | undefined;
		asked: (FundingLimits | undefined)[];
		argCounts: number[];
		released: string[];
	} => {
		const state = {
			fee,
			vsize,
			asked: [] as (FundingLimits | undefined)[],
			argCounts: [] as number[],
			released: [] as string[]
		};
		const fund = e.wallet.fundTransfer.bind(e.wallet);
		e.cfg.wallet.fundTransfer = async (
			...args
		): ReturnType<TransferWallet['fundTransfer']> => {
			state.argCounts.push(args.length);
			state.asked.push(args[3]);
			return {
				...(await fund(args[0])),
				...(state.fee !== undefined ? { fee: state.fee } : {}),
				...(state.vsize !== undefined ? { vsize: state.vsize } : {})
			};
		};
		e.cfg.wallet.releaseFunding = async (id): Promise<void> => {
			state.released.push(id);
		};
		return state;
	};
	const rejects = async (
		pending: Promise<unknown>,
		code: TapErrorCode
	): Promise<void> => {
		try {
			await pending;
		} catch (error) {
			expect(isTapError(error, code), String(error)).equal(true);
			return;
		}
		expect.fail(`expected ${code}`);
	};

	it('resumes only the parcels it is told to, and leaves a prepared send unbroadcast', async () => {
		const e = await env();
		const a = await e.freighter.queueSend({
			addresses: [await address(e, 10n)],
			feeRate: 1
		});
		const b = await e.freighter.queueSend({
			addresses: [await address(e, 20n)],
			feeRate: 1
		});
		expect(await e.freighter.resume({ ids: [] })).deep.equal([]);
		expect(await e.freighter.resume({ filter: () => false })).deep.equal([]);
		expect(await e.freighter.resume({ ids: ['ff'.repeat(33)] })).deep.equal([]);
		expect(e.wallet.transferFunds).equal(0);

		const seen: string[] = [];
		const outcomes = await e.freighter.resume({
			ids: [a.id, b.id],
			filter: (p) => {
				seen.push(p.id);
				return p.id !== b.id;
			}
		});
		expect(seen.sort()).deep.equal([a.id, b.id].sort());
		expect(outcomes.map((o) => [o.id, o.state])).deep.equal([
			[a.id, SendState.Complete]
		]);
		// The parcel left out is exactly as it was stored.
		expect(await e.freighter.getParcel(b.id)).deep.equal(b);
		expect(e.wallet.transferSigns).equal(1);

		// A send prepared for its user: signed, verified, not broadcast.
		const sent = e.wallet.broadcastTxids().size;
		const prepared = await e.freighter.advance(
			b.id,
			SendState.StorePreBroadcast
		);
		expect(prepared.signedTx).a('string');
		expect(await e.freighter.resume({ ids: [a.id] })).deep.equal([]);
		expect(
			await e.freighter.resume({ filter: (p) => p.id !== b.id })
		).deep.equal([]);
		expect(await e.freighter.getParcel(b.id)).deep.equal(asStored(prepared));
		expect(e.wallet.broadcastTxids().size).equal(sent);

		// With no options every unfinished parcel goes.
		const rest = await e.freighter.resume();
		expect(rest.map((o) => [o.id, o.state])).deep.equal([
			[b.id, SendState.Complete]
		]);
		expect(e.wallet.broadcastTxids().size).equal(sent + 1);
	});

	it('holds a send to its fee ceiling before the anchor transaction is signed', async () => {
		const e = await env();
		const w = fees(e, { fee: 301n, vsize: 999 });
		const p = await e.freighter.queueSend({
			addresses: [await address(e, 10n)],
			feeRate: 1,
			maxFee: 300n
		});
		expect(p.maxFee).equal('300');
		await rejects(
			e.freighter.advance(p.id, SendState.StorePreBroadcast),
			WalletErrorCode.FeeAboveLimit
		);
		// The wallet was told the ceiling, and its coins were given back.
		expect(w.asked).deep.equal([{ maxFee: 300n }]);
		expect(w.released).deep.equal([`send:${p.id}`, `send:${p.id}`]);
		const refused = await e.freighter.getParcel(p.id);
		expect(refused.state).equal(SendState.VirtualSign);
		expect(refused.psbt).equal(undefined);
		expect(parcelFee(refused)).equal(undefined);
		expect(e.wallet.transferSigns).equal(0);
		// The ceiling is the parcel's: a new Freighter and resume() keep to it.
		const [outcome] = await new Freighter(e.cfg).resume();
		expect(outcome.state).equal(SendState.VirtualSign);
		expect(isTapError(outcome.error, WalletErrorCode.FeeAboveLimit)).equal(
			true
		);
		expect(e.wallet.transferSigns).equal(0);
		expect((await e.freighter.cancel(p.id)).state).equal(SendState.Cancelled);

		// A fee at the ceiling is accepted, and is known before signing.
		w.fee = 300n;
		const sent = e.wallet.broadcastTxids().size;
		const ok = await e.freighter.queueSend({
			addresses: [await address(e, 10n)],
			feeRate: 1,
			maxFee: 300n
		});
		const funded = await e.freighter.advance(ok.id, SendState.AnchorSign);
		expect(e.wallet.transferSigns).equal(0);
		expect(parcelFee(funded)).deep.equal({
			fee: 300n,
			vsize: 999,
			signed: false
		});
		// Signed, so the size is the transaction's own and not the estimate.
		const prepared = await e.freighter.advance(
			ok.id,
			SendState.StorePreBroadcast
		);
		expect(parcelFee(prepared)).deep.equal({
			fee: 300n,
			vsize: txVsize(decodeTx(Buffer.from(prepared.signedTx!, 'hex'))),
			signed: true
		});
		expect(e.wallet.broadcastTxids().size).equal(sent);
		// The user said no: the prepared send is dropped and its coins freed.
		w.released.length = 0;
		expect((await e.freighter.cancel(ok.id)).state).equal(SendState.Cancelled);
		expect(w.released).deep.equal([`send:${ok.id}`]);
		expect(await e.freighter.resume()).deep.equal([]);
		expect(e.wallet.broadcastTxids().size).equal(sent);
		// The fee a finished send paid stays readable from its record.
		const done = await e.freighter.send({
			addresses: [await address(e, 10n)],
			feeRate: 1,
			maxFee: 300n
		});
		const complete = await e.freighter.waitForConfirmation(done.id);
		expect(parcelFee(complete)!.fee).equal(300n);
		expect(parcelFee(complete)!.signed).equal(true);
	});

	it('cancels a send or burn whose fee is above its ceiling, and broadcasts nothing', async () => {
		const e = await env();
		const w = fees(e, { fee: 301n, vsize: 999 });
		const [a] = await e.minter.listAssets();
		const sent = e.wallet.broadcastTxids().size;
		await rejects(
			e.freighter.send({
				addresses: [await address(e, 10n)],
				feeRate: 1,
				maxFee: 300n
			}),
			WalletErrorCode.FeeAboveLimit
		);
		await rejects(
			e.freighter.burn({
				assetId: Buffer.from(a.assetId, 'hex'),
				amount: 5n,
				feeRate: 1,
				maxFee: 1n
			}),
			WalletErrorCode.FeeAboveLimit
		);
		expect(w.asked).deep.equal([{ maxFee: 300n }, { maxFee: 1n }]);
		const parcels = await e.cfg.stores.parcels.listParcels();
		expect(parcels.map((p) => p.state)).deep.equal([
			SendState.Cancelled,
			SendState.Cancelled
		]);
		expect(e.wallet.transferSigns).equal(0);
		expect(e.wallet.broadcastTxids().size).equal(sent);
		// Nothing stays reserved: the same assets burn under a higher ceiling.
		const burnt = await e.freighter.burn({
			assetId: Buffer.from(a.assetId, 'hex'),
			amount: 5n,
			feeRate: 1,
			maxFee: 301n
		});
		expect(burnt.state).equal(SendState.WaitTxConf);
	});

	it('refuses a ceiling it cannot check, because the wallet reports no fee', async () => {
		const e = await env();
		const w = fees(e, {});
		const p = await e.freighter.queueSend({
			addresses: [await address(e, 10n)],
			feeRate: 1,
			maxFee: 1_000_000n
		});
		await rejects(e.freighter.advance(p.id), WalletErrorCode.FeeAboveLimit);
		expect(e.wallet.transferSigns).equal(0);
		await e.freighter.cancel(p.id);
		// Without a ceiling such a wallet is asked as before, and has no fee to show.
		const plain = await e.freighter.send({
			addresses: [await address(e, 10n)],
			feeRate: 1
		});
		expect(w.asked).deep.equal([{ maxFee: 1_000_000n }, undefined]);
		expect(w.argCounts).deep.equal([4, 3]);
		expect(plain).not.have.property('maxFee');
		expect(parcelFee(plain)).equal(undefined);
	});

	it('refuses a fee ceiling that is not a bigint of sats above zero, and stores nothing', async () => {
		const e = await env();
		const [a] = await e.minter.listAssets();
		const assetIdBytes = Buffer.from(a.assetId, 'hex');
		const addr = await address(e, 10n);
		for (const maxFee of [0n, -1n, 300, '300', null] as unknown as bigint[]) {
			await rejects(
				e.freighter.queueSend({ addresses: [addr], feeRate: 1, maxFee }),
				E.InvalidRequest
			);
			await rejects(
				e.freighter.queueBurn({
					assetId: assetIdBytes,
					amount: 1n,
					feeRate: 1,
					maxFee
				}),
				E.InvalidRequest
			);
			await rejects(
				e.freighter.queueConsolidate({
					assetId: assetIdBytes,
					feeRate: 1,
					maxFee
				}),
				E.InvalidRequest
			);
		}
		expect(await e.cfg.stores.parcels.listParcels()).deep.equal([]);
		const merge = await e.freighter.queueConsolidate({
			assetId: assetIdBytes,
			feeRate: 1,
			maxFee: 5n
		});
		expect(merge.maxFee).equal('5');
	});

	it('forgets the fee of a funding the wallet lost, and records the new one', async () => {
		const e = await env();
		const w = fees(e);
		const sign = e.wallet.signTransfer.bind(e.wallet);
		let lost = false;
		e.cfg.wallet.signTransfer = async (psbt): Promise<MsgTx> => {
			if (!lost) {
				lost = true;
				w.fee = 250n;
				throw new TapError(WalletErrorCode.FundingLost);
			}
			return sign(psbt);
		};
		const p = await e.freighter.queueSend({
			addresses: [await address(e, 10n)],
			feeRate: 1,
			maxFee: 300n
		});
		const prepared = await e.freighter.advance(
			p.id,
			SendState.StorePreBroadcast
		);
		expect(w.asked).deep.equal([{ maxFee: 300n }, { maxFee: 300n }]);
		expect(parcelFee(prepared)!.fee).equal(250n);
	});
});

describe('tapfreighter where blocks are proved', function () {
	this.timeout(30_000);
	type Env = Awaited<ReturnType<typeof env>>;
	const COURIER = 'universerpc://localhost:10029';
	const AWAY = new TapError(TapgardenErrorCode.ChainNoAnswer, 'away');
	const rejection = async (pending: Promise<unknown>): Promise<unknown> => {
		try {
			await pending;
		} catch (error) {
			return error;
		}
		return expect.fail('resolved');
	};
	/** Has the chain of `e` prove its blocks from now on. */
	const proving = (
		e: Env
	): {
		/** The heights of each list of blocks that was asked for. */
		asked: number[][];
		/** How many confirmations a proof shows at most. */
		most: number;
		/** Nobody can tell of any block while it is set. */
		fails?: Error;
	} => {
		const state: ReturnType<typeof proving> = { asked: [], most: Infinity };
		const { chain } = e.cfg;
		chain.provenBlocks = {
			...provenBlocksOf(chain, () => state.most),
			ahead: async (blocks): Promise<void> => {
				state.asked.push(blocks.map(({ height }) => height));
				if (state.fails) throw state.fails;
			}
		};
		return state;
	};
	const live = async (e: Env): Promise<OwnedAssetRecord[]> =>
		(await e.freighter.listAssets()).filter((a) => !a.spent && !a.watchOnly);
	const pay = async (
		e: Env,
		amount: bigint,
		freighter = e.freighter
	): Promise<SendParcel> =>
		freighter.waitForConfirmation(
			(
				await freighter.send({
					addresses: [await address(e, amount)],
					feeRate: 1
				})
			).id
		);
	const sentTx = (p: SendParcel): MsgTx =>
		decodeTx(Buffer.from(p.signedTx!, 'hex'));
	/** What `run` sends is locked by the clock until `until`. */
	const lockedUntil = async <T>(
		until: bigint,
		run: () => Promise<T>
	): Promise<T> => {
		const module = packets as {
			prepareOutputAssets: typeof packets.prepareOutputAssets;
		};
		const was = module.prepareOutputAssets;
		module.prepareOutputAssets = (packet, ...rest): void => {
			for (const output of packet.outputs) output.lockTime = until;
			was(packet, ...rest);
		};
		try {
			return await run();
		} finally {
			module.prepareOutputAssets = was;
		}
	};
	const exported = async (
		e: Env,
		{ assetId: id, scriptKey, anchorOutPoint }: OwnedAssetRecord
	): Promise<File> =>
		decodeFile(
			await e.freighter.exportProof(
				Buffer.from(id, 'hex'),
				Buffer.from(scriptKey, 'hex'),
				anchorOutPoint
			)
		);
	/** `file` with another amount in its last proof, and its hashes right. */
	const altered = (file: File): File => {
		const last = fileLastProof(file);
		last.asset.amount += 1n;
		const wrong = { version: file.version, proofs: [...file.proofs] };
		replaceLastProof(wrong, last);
		return wrong;
	};

	it('asks for the blocks of a file last and all together, and for none of one that is wrong in itself', async () => {
		const e = await env();
		// Two outputs merged into one: its file carries the file of the second.
		const [{ asset: minted, assetId: id }] = await live(e);
		const own = await e.freighter.createAddress({
			genesis: decodeAsset(Buffer.from(minted, 'hex')).genesis,
			amount: 400n,
			proofCourierAddr: COURIER
		});
		for (const run of [
			(): Promise<SendParcel> =>
				e.freighter.send({ addresses: [own], feeRate: 1 }),
			(): Promise<SendParcel> =>
				e.freighter.consolidate({
					assetId: Buffer.from(id, 'hex'),
					feeRate: 1
				})
		])
			await e.freighter.waitForConfirmation((await run()).id);
		const file = await exported(e, (await live(e))[0]);
		expect(fileLastProof(file).additionalInputs).length(1);

		const counts = countChain(e.cfg.chain);
		const ctx = e.freighter.verifierContext();
		const known = await verifyFile(file, ctx);
		const headers = counts.headers;
		// The mint and the split are in both files, and the merge in one.
		expect(headers).equal(5);
		counts.reset();
		const state = proving(e);
		expect(await verifyFile(file, ctx)).deep.equal(known);
		expect(state.asked.map((blocks) => blocks.length)).deep.equal([headers]);
		expect(counts.headers).equal(headers);

		const quiet = async (run: () => Promise<unknown>): Promise<void> => {
			state.asked.length = counts.headers = 0;
			await run();
			expect([state.asked, counts.headers]).deep.equal([[], 0]);
		};
		await quiet(() => rejection(verifyFile(altered(file), ctx)));
		await quiet(() => verifyFile(file, ctx, { skipHeaderVerification: true }));
		state.fails = AWAY;
		expect(await rejection(verifyFile(file, ctx))).equal(AWAY);
		expect(counts.headers).equal(0);
		state.fails = undefined;
		// One that is not there refuses the file, as it does without proofs.
		(e.cfg.chain as Chain).replace(fileLastProof(file).anchorTx);
		expect(String(await rejection(verifyFile(file, ctx)))).equal(
			'Error: header not on the best chain'
		);
		expect(state.asked).length(2);
	});

	it('looks at the time locks of a file after its blocks, and at none where one of those is not there', async () => {
		const e = await env();
		const chain = e.cfg.chain as Chain;
		let now = 1_900_000_000;
		chain.meanBlockTimestamp = async (): Promise<number> => now;
		const p = await lockedUntil(1_800_000_000n, () => pay(e, 100n));
		const file = await exported(e, (await live(e))[0]);
		const ctx = e.freighter.verifierContext();
		proving(e);
		const asked: string[] = [];
		const noted = (of: object, name: string): void => {
			const real = Reflect.get(of, name) as (...given: unknown[]) => unknown;
			Reflect.set(of, name, (...given: unknown[]): unknown => {
				asked.push(name);
				return real.apply(of, given);
			});
		};
		noted(chain.provenBlocks!, 'ahead');
		noted(chain, 'verifyHeader');
		noted(chain, 'meanBlockTimestamp');
		const blocks = ['ahead', 'verifyHeader', 'verifyHeader'];
		await verifyFile(file, ctx);
		expect(asked).deep.equal([...blocks, 'meanBlockTimestamp']);

		now = 1_700_000_000;
		const early = await rejection(verifyFile(file, ctx));
		expect(isTapError(early, VmErrorCode.UnfinalizedAsset)).equal(true);
		asked.length = 0;
		await verifyFile(file, ctx, { skipHeaderVerification: true });
		expect(asked).deep.equal([]);
		chain.replace(sentTx(p));
		expect(String(await rejection(verifyFile(file, ctx)))).equal(
			'Error: header not on the best chain'
		);
		expect(asked).deep.equal(blocks);
	});

	it('takes no units whose time lock is not over, though the first look at their file finds nothing wrong', async () => {
		const e = await env(1);
		let now = 1_900_000_000;
		e.cfg.chain.meanBlockTimestamp = async (): Promise<number> => now;
		const addr = await address(e, 100n, AddressVersion.V2);
		const p = await lockedUntil(1_800_000_000n, () =>
			e.freighter.send({ addresses: [addr], feeRate: 1 })
		);
		await e.freighter.waitForConfirmation(p.id);
		const state = proving(e);
		now = 1_700_000_000;
		const early = await rejection(e.receiver.receive(addr));
		expect(isTapError(early, VmErrorCode.UnfinalizedAsset)).equal(true);
		expect(state.asked).not.deep.equal([]);
		const { receives } = e.receiverCfg.stores;
		expect((await receives.getReceive(encodeAddress(addr)))!.state).equal(
			ReceiveState.Located
		);
		expect(await e.receiver.listBalances()).deep.equal([]);
		now = 1_900_000_000;
		await e.receiver.receive(addr);
		expect((await e.receiver.listBalances())[0].balance).equal(100n);
	});

	it('counts how deep a send is by the proof of its block, and not by the height of the tip alone', async () => {
		const e = await env();
		const deep = new Freighter({ ...e.cfg, minConfirmations: 3 });
		const chain = e.cfg.chain as Chain;
		const state = proving(e);
		const p = await deep.send({
			addresses: [await address(e, 400n)],
			feeRate: 1
		});
		const at = async (): Promise<SendState> =>
			(await deep.getParcel(p.id)).state;
		const shallow = async (run: () => Promise<unknown>): Promise<void> => {
			state.most = 2;
			const error = await run();
			expect(isTapError(error, TapgardenErrorCode.NotBuried)).equal(true);
			state.most = 3;
		};
		await shallow(() => rejection(deep.waitForConfirmation(p.id)));
		expect(await at()).equal(SendState.WaitTxConf);
		await deep.advance(p.id, SendState.StorePostAnchorTxConf);
		// A block that was deep enough, and is not by its proof any more.
		await shallow(async () => (await deep.resume())[0].error);
		expect(await at()).equal(SendState.StorePostAnchorTxConf);
		await deep.resume();
		expect(await at()).equal(SendState.Complete);

		// Nor does the watcher leave it alone by the tip.
		chain.mine(20);
		for (const [most, buried] of [
			[5, undefined],
			[6, true]
		] as const) {
			state.most = most;
			await deep.repairProofs();
			expect((await deep.getParcel(p.id)).buried).equal(buried);
		}
	});

	for (const proved of [false, true])
		it(`${
			proved
				? 'asks for the blocks of a checked file again however deep the tip puts them, and moves one that is not there'
				: 'and no more for those that are deep where a server is taken at its word'
		}`, async () => {
			const e = await env();
			const chain = e.cfg.chain as Chain;
			const p = await pay(e, 100n);
			chain.mine(100);
			const state = proved ? proving(e) : undefined;
			await pay(e, 100n);
			chain.mine(100);
			if (state) state.asked.length = 0;
			await pay(e, 100n);
			// Those of the input's file, together.
			if (state) expect(state.asked[0]).length(3);
			chain.mine(100);
			chain.replace(sentTx(p));
			const paid = await pay(e, 100n).then(
				() => 'paid',
				(error: unknown) => String(error)
			);
			expect(paid).equal(
				proved ? 'Error: header not on the best chain' : 'paid'
			);
			const [own] = await live(e);
			if (state) state.asked.length = 0;
			const moved = await e.freighter.repairProofs();
			expect(moved.some(({ id }) => id.endsWith(own.anchorOutPoint))).equal(
				proved
			);
			// Those of each file together.
			if (state) expect(state.asked).not.deep.include([]);
			await pay(e, 100n);
		});

	it('asks for every block of a file that was checked while a server was taken at its word', async () => {
		const e = await env();
		await pay(e, 100n);
		(e.cfg.chain as Chain).mine(100);
		await pay(e, 100n);
		const state = proving(e);
		await pay(e, 100n);
		expect(state.asked[0]).length(3);
	});

	it('has units imported by hand on hold while the server does not list their coin, and never takes them for spent', async () => {
		const e = await env();
		const [a] = await live(e);
		const bytes = await e.freighter.exportProof(
			Buffer.from(a.assetId, 'hex'),
			Buffer.from(a.scriptKey, 'hex')
		);
		proving(e);
		const server = lateServer(e);
		const other = new Freighter({
			...e.cfg,
			stores: memoryFreighterStores()
		});
		const imported = await other.importProof(bytes, {
			scriptKey: keyFromRecord(a.scriptKeyDescriptor!),
			anchorKey: keyFromRecord(a.anchorKeyDescriptor!)
		});
		expect([imported.spent, imported.spentExternally]).deep.equal([
			false,
			true
		]);
		expect(await other.listBalances()).deep.equal([]);
		server.late = false;
		await other.reconcile();
		expect((await other.listBalances())[0].balance).equal(1000n);
	});

	it("asks for no block of somebody else's file, or of the file of its group, that is wrong in itself", async () => {
		const e = await env(1);
		const chain = e.cfg.chain as Chain;
		const courier = e.cfg.courier!(COURIER) as MemoryCourier;
		const minter = new Minter({
			...e.cfg,
			wallet: e.wallet,
			proofPublisher: courier
		});
		for (const name of ['anchor', 'reissue']) {
			const groupKey = (await live(e)).find(
				(a) => a.name === 'anchor'
			)?.groupKey;
			await minter.queue({
				name,
				type: AssetType.Normal,
				amount: 50n,
				...(groupKey
					? { groupKey: Buffer.from(groupKey, 'hex') }
					: { newGroup: true })
			});
			const m = await minter.finalize({ feeRate: 1 });
			await minter.waitForConfirmation(m.batchId);
		}
		const reissued = (await live(e)).find((a) => a.name === 'reissue')!;
		const addr = await e.receiver.createAddress({
			genesis: decodeAsset(Buffer.from(reissued.asset, 'hex')).genesis,
			groupKey: Buffer.from(reissued.groupKey!, 'hex'),
			amount: 20n,
			version: AddressVersion.V1,
			proofCourierAddr: COURIER
		});
		const p = await e.freighter.send({ addresses: [addr], feeRate: 1 });
		await e.freighter.waitForConfirmation(p.id);
		const state = proving(e);
		const counts = countChain(chain);
		/** The receive with one of the courier's answers altered: its files' blocks that were asked for. */
		const receive = async (
			what: 'receiveProof' | 'receiveGroupProof'
		): Promise<number[]> => {
			const honest = courier[what].bind(courier) as (
				of: never
			) => Promise<Buffer>;
			courier[what] = async (of: never): Promise<Buffer> =>
				encodeFile(altered(decodeFile(await honest(of))));
			state.asked.length = counts.headers = 0;
			await rejection(e.receiver.receive(addr));
			courier[what] = honest;
			return [state.asked.length, counts.headers];
		};
		expect(await receive('receiveProof')).deep.equal([0, 0]);
		// Those of the file itself, which is right, and none of its group's.
		const [asked] = await receive('receiveGroupProof');
		expect(asked).equal(1);
		expect((await e.receiver.receive(addr)).state).equal(ReceiveState.Complete);
		expect((await e.receiver.listBalances())[0].balance).equal(20n);
	});
});
