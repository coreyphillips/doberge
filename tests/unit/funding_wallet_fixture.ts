import { AssetType, type OutPoint } from '../../src/asset';
import { ecc } from '../../src/crypto/keys';
import { BranchVersion } from '../../src/mssmt';
import { computeTaprootScript } from '../../src/tapscript';
import {
	decodeFile,
	proofOutPoint,
	encodeTx,
	decodeTx,
	txid,
	taprootOutputKey,
	type MsgTx,
	type File,
	type Proof
} from '../../src/proof';
import {
	Minter,
	storesLock,
	type FlowLock,
	type OwnedAssetRecord
} from '../../src/tapgarden';
import {
	Freighter,
	memoryFreighterStores,
	type FreighterConfig,
	type TransferWallet,
	type TransferChain
} from '../../src/tapfreighter';
import type { FundedTransfer } from '../../src/tapfreighter';
import type { AnchorTemplate } from '../../src/tapsend';
import {
	FundingController,
	type FundingVerification,
	type FundingControllerOptions,
	type IncomingFundingAcceptance
} from '../../src/lightning/funding';
import {
	FundingWallet,
	type FundingWalletConfig,
	type FundingWalletRequest
} from '../../src/lightning/funding-wallet';
import { MemoryLightningStore } from '../../src/lightning/store';
import { FakeWallet, FakeChain, TestKeys } from './tapgarden_fixtures';

export const pub = (n: number): Buffer =>
	Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, n), true)!);
export const alice = pub(1),
	bob = pub(2),
	pid = Buffer.alloc(32, 0x5a);
export const now = 1_800_000_000n;
export class Wallet extends FakeWallet implements TransferWallet {
	transferFunds = 0;
	transferSigns = 0;
	changeFixedOutput = false;
	protected = new Set<string>();
	released = new Set<string>();
	/** The fee this wallet reports, when it reports one. */
	fee?: bigint;
	limits: unknown[] = [];
	fundingReleases: string[] = [];
	async fundTransfer(
		template: AnchorTemplate,
		_feeRate?: number,
		_reservationId?: string,
		limits?: unknown
	): Promise<FundedTransfer> {
		this.transferFunds++;
		this.limits.push(limits);
		if (this.changeFixedOutput) template.tx.txOut[0].value++;
		return {
			psbt: encodeTx(template.tx).toString('hex'),
			template,
			...(this.fee !== undefined ? { fee: this.fee } : {})
		};
	}
	async signTransfer(psbt: string): Promise<MsgTx> {
		this.transferSigns++;
		const transaction = decodeTx(Buffer.from(psbt, 'hex'));
		transaction.txIn.forEach((input) => {
			input.witness = [Buffer.alloc(64, 9)];
		});
		return transaction;
	}
	async protectAnchor(anchor: string): Promise<void> {
		this.protected.add(anchor);
	}
	async releaseAnchor(anchor: string): Promise<void> {
		this.protected.delete(anchor);
		this.released.add(anchor);
	}
	async releaseFunding(reservationId = ''): Promise<void> {
		this.fundingReleases.push(reservationId);
	}
}
export class Chain extends FakeChain implements TransferChain {
	constructor(private readonly walletRef: Wallet) {
		super(walletRef);
	}
	async isAnchorUnspent(
		outpoint: OutPoint,
		pkScript: Buffer
	): Promise<boolean> {
		const source = this.walletRef.broadcasts.find((tx) =>
			txid(tx).equals(outpoint.hash)
		);
		return (
			!!source?.txOut[outpoint.index]?.pkScript.equals(pkScript) &&
			!this.walletRef.broadcasts.some((tx) =>
				tx.txIn.some(
					(input) =>
						input.prevOut.index === outpoint.index &&
						input.prevOut.hash.equals(outpoint.hash)
				)
			)
		);
	}
	async waitForOutput(
		script: Buffer
	): ReturnType<TransferChain['waitForOutput']> {
		for (const tx of this.walletRef.broadcasts) {
			const outputIndex = tx.txOut.findIndex((output) =>
				output.pkScript.equals(script)
			);
			if (outputIndex >= 0)
				return { tx, outputIndex, block: await this.waitForConfirmation(tx) };
		}
		throw new Error('output not found');
	}
}
/** A wallet with 1000 units and, on the same output, 123 of another asset, and a peer. */
export interface Setup {
	cfg: FundingWalletConfig;
	freighter: Freighter;
	/** Every scope the wallet's lock was asked for, in order. */
	scopes: string[];
	wallet: Wallet;
	controller: FundingController;
	receiver: FundingController;
	receiverVerification: FundingVerification;
	restartReceiver(): void;
	request: FundingWalletRequest;
	inputs: OwnedAssetRecord[];
	fault: { type?: number; afterDelivery?: boolean };
	negotiation(): {
		fundingInternalKey: Buffer;
		fundingScript: Buffer;
		channelData: Buffer;
	};
}
export const setup = async (
	stxo = true,
	grouped = false,
	freshGroups = false,
	splitTree: BranchVersion = BranchVersion.V0,
	/** From which block V0 is refused, where V1 is made. */
	splitTreeActivationHeight = 1
): Promise<Setup> => {
	const wallet = new Wallet();
	const chain = new Chain(wallet);
	const keys = new TestKeys();
	const stores = memoryFreighterStores();
	// The lock the wallet's coordinators share, watched: no message may go
	// to the peer while its `wallet` scope is held.
	const shared = storesLock(stores);
	const held = new Set<string>();
	const scopes: string[] = [];
	const lock: FlowLock = (scope, fn) =>
		shared(scope, async () => {
			scopes.push(scope);
			held.add(scope);
			try {
				return await fn();
			} finally {
				held.delete(scope);
			}
		});
	const base: FreighterConfig = {
		keyRing: keys,
		signer: keys,
		wallet,
		chain,
		stores,
		lock,
		network: 'regtest',
		...(stxo ? { activationHeight: 1 } : {}),
		...(splitTree === BranchVersion.V1 ? { splitTreeActivationHeight } : {})
	};
	const freighter = new Freighter(base);
	const minter = new Minter({ ...base, wallet });
	await minter.queue({
		name: 'funding-primary',
		type: AssetType.Normal,
		amount: 1000n,
		...(grouped ? { newGroup: true } : {})
	});
	let groupKey: Buffer | undefined;
	if (grouped) {
		const first = await minter.finalize({ feeRate: 1 });
		await minter.waitForConfirmation(first.batchId);
		groupKey = Buffer.from(
			(await stores.assets.listAssets())[0].groupKey!,
			'hex'
		);
	}
	await minter.queue({
		name: 'funding-passive',
		type: AssetType.Normal,
		amount: 123n,
		groupKey
	});
	const minted = await minter.finalize({ feeRate: 1 });
	await minter.waitForConfirmation(minted.batchId);
	const inputs = await stores.assets.listAssets();
	const primary = inputs.find((input) => input.name === 'funding-primary')!;
	const stateStore = new MemoryLightningStore();
	const fetchProvenance = async (input: Proof): Promise<File> => {
		const record = inputs.find(
			(item) =>
				item.scriptKey === input.asset.scriptKey.toString('hex') &&
				item.anchorOutPoint.endsWith(`:${proofOutPoint(input).index}`)
		)!;
		return decodeFile(
			(await stores.proofs.getProofFile(
				record.assetId,
				record.scriptKey,
				record.anchorOutPoint
			))!
		);
	};
	const verification = {
		context: freighter.verifierContext(),
		fetchProvenance
	};
	const fault: Setup['fault'] = {};
	const receiverVerification: FundingVerification = {
		...verification,
		context: {
			...verification.context,
			...(freshGroups
				? {
						groupVerifier: async (): Promise<void> => {
							throw new Error('unknown group');
						}
					}
				: {})
		},
		resolveGroupProof: grouped
			? async (key): Promise<File> => {
					if (!key.equals(groupKey!)) throw new Error('wrong requested group');
					return decodeFile(
						(await stores.proofs.getProofFile(
							primary.assetId,
							primary.scriptKey,
							primary.anchorOutPoint
						))!
					);
				}
			: undefined
	};
	const receiverOptions: FundingControllerOptions = {
		store: new MemoryLightningStore(),
		now: (): bigint => now,
		verification: receiverVerification,
		acceptIncoming: async (): Promise<IncomingFundingAcceptance> => ({
			stxo,
			spender: stxo,
			splitTree
		}),
		transport: {
			subscribe: (): (() => void) => (): void => undefined,
			send: async (message): Promise<void> =>
				controller.receive({ ...message, peer: bob })
		}
	};
	let receiver = new FundingController(receiverOptions);
	const controller = new FundingController({
		store: stateStore,
		now: (): bigint => now,
		verification,
		transport: {
			subscribe: (): (() => void) => (): void => undefined,
			send: async (message): Promise<void> => {
				if (held.has('wallet'))
					throw new Error('a peer message was sent under the wallet scope');
				const shouldFail = fault.type === message.type;
				if (shouldFail) fault.type = undefined;
				if (shouldFail && !fault.afterDelivery)
					throw new Error('funding connection lost');
				await receiver.receive({ ...message, peer: alice });
				if (shouldFail)
					throw new Error('funding connection lost after delivery');
			}
		}
	});
	const cfg: FundingWalletConfig = {
		funding: controller,
		stateStore,
		keyRing: keys,
		signer: keys,
		wallet,
		chain,
		stores,
		verifierContext: freighter.verifierContext(),
		lock,
		network: 'regtest'
	};
	return {
		cfg,
		freighter,
		scopes,
		wallet,
		controller,
		get receiver(): FundingController {
			return receiver;
		},
		receiverVerification,
		restartReceiver: (): void => {
			receiver = new FundingController(receiverOptions);
		},
		inputs,
		fault,
		request: {
			terms: {
				peer: bob,
				pendingChannelId: pid,
				expiresAt: now + 600n,
				assets: [
					{ assetId: Buffer.from(primary.assetId, 'hex'), amount: 750n }
				],
				stxo,
				spender: stxo,
				splitTree
			},
			feeRate: 1,
			fundingSatoshis: 50_000n
		},
		negotiation: () => ({
			fundingInternalKey: pub(7),
			fundingScript: computeTaprootScript(
				taprootOutputKey(pub(7), controller.get(pid).fundingRoot!).subarray(1)
			),
			channelData: Buffer.from('verified-native-negotiation')
		})
	};
};

/** A funding of `env` signed, committed to by the peer and published. */
export const publishFunding = async (
	env: Setup
): Promise<{ funding: FundingWallet; signed: MsgTx }> => {
	const funding = new FundingWallet(env.cfg);
	await funding.prepare(env.request);
	await env.controller.markNegotiated(pid, env.negotiation());
	await env.receiver.markNegotiated(pid, env.negotiation());
	const signed = (await funding.fund(pid)).signedAnchor!;
	const evidence = {
		anchorTxId: txid(signed),
		commitmentState: Buffer.from('native-peer-signature-state')
	};
	await env.controller.markPeerCommitted(pid, evidence);
	await env.receiver.markPeerCommitted(pid, evidence);
	await env.controller.broadcast(pid, (tx) => env.wallet.broadcast(tx));
	return { funding, signed };
};
