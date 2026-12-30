import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import { TapError } from 'doberge';
import {
	asset,
	lightning,
	mssmt,
	proof,
	tapchannel,
	tapchannelmsg,
	tapfreighter,
	tapgarden,
	tapsend
} from '../../../src';
import {
	acknowledge,
	fixture,
	pub,
	sign
} from '../../../tests/unit/dual_funding_fixtures';
import type {
	FakeChain,
	TestKeys
} from '../../../tests/unit/tapgarden_fixtures';
import {
	encodeFundingEvidence,
	ownedScript,
	type LocalPlan
} from '../src/lightning-dual-funding-data';
import { BeignetErrorCode } from '../src/keys';
import type { PayoutWallet } from '../src/lightning-dual-payout';
import type { IAssetOpeningPayout } from '../src/lightning-engine';
import { assetInputKey } from '../src/lightning-recovery';
import {
	AssetRecoveryService,
	type AssetRecoveryReport
} from '../src/lightning-recovery-service';
import type { AssetLightningWallet } from '../src/lightning-service';
import { SILENCE, silence } from './chain-silence';
import { payoutWallet } from './lightning-joint-hosts';

/*
 * A closed channel's units, imported while the chain server does not list
 * their coin as unspent (#265). It has the transaction in a block already, so
 * it may only be late. Both imports run over a freighter as a host has one.
 */

const UNITS = 410n;
const { ChainNoAnswer } = tapgarden.TapgardenErrorCode;

/** What the chain server answers when it is asked whether a coin is unspent. */
interface Server {
	/** How many more times it says "spent" for a coin it should list. */
	late: number;
	/** How many times it fails after those. */
	fails: number;
}

/** A channel of two that a commitment closed, on the chain both sides see. */
interface Channel {
	id: string;
	keys: TestKeys;
	/** The keys of this side's units in the commitment. */
	script: tapgarden.KeyDescriptor;
	anchor: tapgarden.KeyDescriptor;
	fundingTx: proof.MsgTx;
	funding: lightning.DualFundingReceipt;
	receipts: readonly lightning.DualFundingReceipt[];
	commitment: tapchannelmsg.Commitment;
	close: proof.MsgTx;
	store: lightning.LightningStore;
	stores: tapfreighter.FreighterStores;
	chain: FakeChain;
	server: Server;
	/** From which block the network refuses the format the channel is made in. */
	splitTreeActivationHeight?: number;
	freighter(): tapfreighter.Freighter;
	broadcast(tx: proof.MsgTx): Promise<void>;
}

/** A closed channel, up to the import of what it pays this side. */
interface Closed {
	server: Server;
	chain: FakeChain;
	/** The transaction with this side's units at its output `index`. */
	coin: { tx: proof.MsgTx; index: number };
	broadcast(tx: proof.MsgTx): Promise<void>;
	/** Takes the block of `coin` off the chain. It is mined again in another. */
	reorg(): void;
	/** Whether the import is on record as done, so that no start repeats it. */
	done(): boolean;
	/** The header of the block that the import names. */
	block(): string | undefined;
	/** A new process over the same stores, until it has nothing left to import. */
	run(): Promise<tapfreighter.Freighter>;
	/** A new process, until it says that its import failed. */
	fail(): Promise<tapfreighter.Freighter>;
	/** A new process that ends as soon as this side's units are stored. */
	end(): Promise<void>;
}

const channel = async (): Promise<Channel> => {
	const { env, owners, keys, request, verification } = await fixture();
	const plan = await lightning.prepareDualFunding(request, verification);
	const consent = acknowledge(plan.layoutDigest);
	const witnesses = await Promise.all(
		lightning.authorizeDualFunding(plan, consent).map(async (item) => {
			const i = item.owner === 'initiator' ? 0 : 1;
			const signature = await owners[i].signVirtualTx({
				key: keys[i],
				sigHash: item.sigHash
			});
			return { ...item, signature };
		})
	);
	const signed = lightning.completeDualFunding(plan, consent, witnesses);
	await env.wallet.broadcast(signed.transaction);
	const receipts = signed.prove(
		await env.chain.waitForConfirmation(signed.transaction)
	);
	const funding = receipts.find((r) => r.outputIndex === 1)!;
	const script = await owners[0].deriveNextKey(212);
	const anchor = await owners[0].deriveNextKey(212);
	const joint: tapchannel.JointCommitmentRequest = {
		chainParamsHrp: 'taprt',
		firstKey: request.initiatorKey,
		secondKey: request.acceptorKey,
		fundingProofs: [funding.proof],
		fundingOutpoint: proof.proofOutPoint(funding.proof),
		allocations: [UNITS, 250n].map((amount, i) => {
			const internalKey = i === 0 ? anchor.pubKey : pub(11);
			return {
				amount,
				type:
					i === 0
						? tapsend.AllocationType.ToLocal
						: tapsend.AllocationType.ToRemote,
				outputIndex: i,
				assetVersion: 1,
				internalKey,
				btcAmount: BigInt(30000 + i),
				sortTaprootKeyBytes: internalKey.subarray(1),
				genScriptKey: (): { pubKey: Buffer } => ({
					pubKey: i === 0 ? ownedScript(tapgarden.keyRecord(script)) : pub(14)
				})
			};
		}),
		balances: [
			{
				assetId: asset.assetId(funding.proof.asset),
				local: UNITS,
				remote: 250n
			}
		],
		stxo: true,
		spender: true,
		splitTree: request.splitTree
	};
	const built = tapchannel.completeJointCommitment(
		joint,
		tapchannel.jointCommitmentDigests(joint).map(({ assetId, sigHash }) => ({
			assetId,
			firstSignature: sign(sigHash, 1),
			secondSignature: sign(sigHash, 2)
		}))
	);
	await env.wallet.broadcast(built.template.tx);
	const mined = env.wallet.broadcasts;
	const server: Server = { late: 0, fails: 0 };
	const chain = Object.assign(env.chain, {
		transactionStatus: async (id: Buffer): Promise<string> =>
			mined.some((tx) => proof.txid(tx).equals(id)) ? 'confirmed' : 'absent',
		isAnchorUnspent: async (
			point: asset.OutPoint,
			pkScript: Buffer
		): Promise<boolean> => {
			if (server.late > 0) {
				server.late--;
				return false;
			}
			if (server.fails > 0) {
				server.fails--;
				throw Error('The server does not answer');
			}
			const is = (op: asset.OutPoint): boolean =>
				op.index === point.index && op.hash.equals(point.hash);
			return (
				mined.some(
					(tx) =>
						proof.txid(tx).equals(point.hash) &&
						tx.txOut[point.index]?.pkScript.equals(pkScript)
				) && !mined.some((tx) => tx.txIn.some((input) => is(input.prevOut)))
			);
		}
	});
	const stores = tapfreighter.memoryFreighterStores();
	const freighter = (): tapfreighter.Freighter =>
		new tapfreighter.Freighter({
			keyRing: owners[0],
			signer: owners[0],
			wallet: env.wallet as unknown as tapfreighter.TransferWallet,
			chain: chain as unknown as tapfreighter.TransferChain,
			stores,
			network: 'regtest',
			activationHeight: 1,
			splitTreeActivationHeight: made.splitTreeActivationHeight
		});
	const made: Channel = {
		id: request.attemptId.toString('hex'),
		keys: owners[0],
		script,
		anchor,
		fundingTx: signed.transaction,
		funding,
		receipts,
		commitment: built.commitment,
		close: built.template.tx,
		store: new lightning.MemoryLightningStore(),
		server,
		chain,
		stores,
		freighter,
		broadcast: (tx: proof.MsgTx): Promise<void> => env.wallet.broadcast(tx)
	};
	return made;
};

/** Until `done`, or a failure that names what was waited for. */
const until = async (what: string, done: () => boolean): Promise<void> => {
	const deadline = Date.now() + 10_000;
	while (!done()) {
		if (Date.now() > deadline) expect.fail(what + ' did not happen');
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
};

/**
 * Until `freighter` has stored units of its wallet's. That call never
 * returns, as if the process had ended there.
 */
const stored = (freighter: tapfreighter.Freighter): Promise<void> =>
	new Promise((resolve) => {
		const real = freighter.importProof.bind(freighter);
		freighter.importProof = async (
			...args
		): Promise<tapgarden.OwnedAssetRecord> => {
			const imported = await real(...args);
			if (imported.watchOnly) return imported;
			resolve();
			return new Promise((): void => undefined);
		};
	});

/** A commitment whose units a sweep pays to this wallet, as `PayoutWallet` imports it. */
const payout = async (): Promise<Closed> => {
	const c = await channel();
	const service = (
		freighter: tapfreighter.Freighter,
		onError?: () => void
	): PayoutWallet =>
		payoutWallet(
			{
				keys: c.keys,
				lock: tapgarden.storesLock(c.stores),
				chain: c.chain,
				anchor: {},
				stores: c.stores,
				freighter
			} as unknown as AssetLightningWallet,
			c.store,
			{
				fetchProvenance: (): Promise<proof.File> => {
					throw Error('Missing confirmed history');
				},
				onError
			}
		);
	const parent = Transaction.fromBuffer(proof.encodeTx(c.close));
	const context: IAssetOpeningPayout = {
		candidate: {
			channelId: c.id,
			fundingTxHex: proof.encodeTx(c.fundingTx).toString('hex'),
			fundingOutputIndex: c.funding.outputIndex,
			isInitiator: true,
			minimumDepth: 1,
			inputs: []
		},
		holder: 'local',
		parent,
		outputIndex: c.commitment.localAssets[0].proof.inclusionProof.outputIndex,
		delay: 144,
		feeRate: 1,
		fundingProofs: encodeFundingEvidence(
			c.id,
			c.receipts.map((r) => r.provenance),
			mssmt.BranchVersion.V0
		),
		exitProofs: tapchannelmsg.encodeCommitment(c.commitment),
		signSweep: (): Buffer[] => [
			Buffer.alloc(64),
			Buffer.of(81),
			Buffer.alloc(65)
		]
	};
	const first = service(c.freighter());
	const sweep = await first.recover(context, {
		channelId: c.id,
		proposal: { attempt: c.id },
		payout: tapgarden.keyRecord(c.script)
	} as LocalPlan);
	first.close();
	const tx = proof.decodeTx(sweep!.toBuffer());
	await c.broadcast(tx);
	/** The block the payout's one row names, once it is imported. */
	const block = (): string | undefined =>
		c.store.transaction((rows) => {
			const [key] = rows.keys('dual-opening/payout/');
			return JSON.parse(rows.get(key)!).confirmed?.header;
		});
	let left: string | undefined;
	return {
		server: c.server,
		chain: c.chain,
		coin: { tx, index: 0 },
		broadcast: c.broadcast,
		reorg: (): void => {
			left = block();
			c.chain.reorgOut(tx);
		},
		done: (): boolean => block() !== undefined,
		block,
		run: async (): Promise<tapfreighter.Freighter> => {
			const freighter = c.freighter();
			const started = service(freighter);
			await until(
				'the import of the payout',
				() => block() !== undefined && block() !== left
			);
			started.close();
			return freighter;
		},
		fail: async (): Promise<tapfreighter.Freighter> => {
			const freighter = c.freighter();
			let failed = false;
			const started = service(freighter, (): void => {
				failed = true;
			});
			await until('the failure of the import', () => failed);
			started.close();
			return freighter;
		},
		end: async (): Promise<void> => {
			const freighter = c.freighter();
			const ended = stored(freighter);
			const started = service(freighter);
			await ended;
			started.close();
		}
	};
};

const RECOVERY = 'tap/recovery/v1/';
/** A transaction on record as one to bring units back from. */
interface Job {
	txid: string;
	/** What the service holds of it now. */
	row(): { status: string; outputs: string[] };
}
const recoveryJob = (
	c: Channel,
	kind: 'commitment' | 'sweep',
	tx: proof.MsgTx,
	customData: Buffer
): Job => {
	const transaction = proof.encodeTx(tx);
	const txid = Transaction.fromBuffer(transaction).getId();
	const key = RECOVERY + 'job/' + c.id + '/' + txid;
	c.store.transaction((rows) =>
		rows.put(
			key,
			JSON.stringify({
				version: 1,
				channelId: c.id,
				txid,
				transaction: transaction.toString('hex'),
				kind,
				customData: customData.toString('hex'),
				status: 'pending',
				outputs: [],
				attempts: 0
			})
		)
	);
	return {
		txid,
		row: () => c.store.transaction((rows) => JSON.parse(rows.get(key)!))
	};
};
/** One pass of the recovery of `c`, by a wallet that holds the keys of `own`. */
const recover = (
	c: Channel,
	freighter: tapfreighter.Freighter,
	own: tapfreighter.Ownership = { scriptKey: c.script, anchorKey: c.anchor }
): Promise<AssetRecoveryReport> =>
	new AssetRecoveryService({
		node: {
			getRawChannel: (): undefined => undefined,
			getChannelMonitorState: (): undefined => undefined,
			listChannels: (): [] => []
		},
		chain: c.chain as unknown as tapfreighter.TransferChain,
		freighter: freighter as never,
		stores: c.stores,
		store: c.store,
		verifier: freighter.verifierContext() as never,
		resolveOwnership: async (
			_channelId,
			_assetId,
			scriptKey
		): Promise<tapfreighter.Ownership | undefined> =>
			scriptKey.equals(ownedScript(tapgarden.keyRecord(own.scriptKey)))
				? own
				: undefined
	}).recover(Buffer.from(c.id, 'hex'));

/** The close of `c` on record, with the history of what the channel was funded with. */
const closeJob = (c: Channel): Job => {
	const history = proof.fileLastProof(c.funding.provenance);
	const key = assetInputKey({
		outPoint: proof.proofOutPoint(history),
		id: asset.assetId(history.asset),
		scriptKey: history.asset.scriptKey
	});
	c.store.transaction((rows) => {
		rows.put(
			RECOVERY + 'channel/' + c.id,
			JSON.stringify({ version: 1, channelId: c.id, fundingKeys: [key] })
		);
		rows.put(
			RECOVERY + 'proof/' + c.id + '/' + key,
			proof.encodeFile(c.funding.provenance).toString('hex')
		);
	});
	return recoveryJob(
		c,
		'commitment',
		c.close,
		tapchannelmsg.encodeCommitment(c.commitment)
	);
};

/** A close that pays this wallet, as `AssetRecoveryService` imports it from its record. */
const recovery = async (): Promise<Closed> => {
	const c = await channel();
	const job = closeJob(c);
	return {
		server: c.server,
		chain: c.chain,
		coin: {
			tx: c.close,
			index: c.commitment.localAssets[0].proof.inclusionProof.outputIndex
		},
		broadcast: c.broadcast,
		reorg: (): void => c.chain.reorgOut(c.close),
		done: (): boolean => job.row().status === 'complete',
		block: (): string => {
			const key = `${RECOVERY}proof/${c.id}/${job.row().outputs[0]}`;
			const file = c.store.transaction((rows) => rows.get(key)!);
			const { blockHeader } = proof.fileLastProof(
				proof.decodeFile(Buffer.from(file, 'hex'))
			);
			return proof.encodeBlockHeader(blockHeader).toString('hex');
		},
		run: async (): Promise<tapfreighter.Freighter> => {
			const freighter = c.freighter();
			const report = await recover(c, freighter);
			expect(report.errors).to.deep.equal([]);
			expect(report.completed).to.deep.equal([job.txid]);
			return freighter;
		},
		fail: async (): Promise<tapfreighter.Freighter> => {
			const freighter = c.freighter();
			expect((await recover(c, freighter)).errors).to.have.length(1);
			return freighter;
		},
		end: async (): Promise<void> => {
			const freighter = c.freighter();
			const ended = stored(freighter);
			void recover(c, freighter);
			await ended;
		}
	};
};

/** What the wallet shows as its own. */
const shown = async (freighter: tapfreighter.Freighter): Promise<bigint[]> =>
	(await freighter.listBalances()).map((item) => item.balance);

/** The record of this side's units, the only one with its keys. */
const record = async (
	freighter: tapfreighter.Freighter
): Promise<tapgarden.OwnedAssetRecord> => {
	const own = (await freighter.listAssets()).filter((item) => !item.watchOnly);
	expect(own.map((item) => item.amount)).to.deep.equal([UNITS.toString()]);
	return own[0];
};

describe('the units of a closed channel and a chain server that is late to list their coin', () => {
	for (const [name, closed, asksAgain] of [
		['a payout of the channel', payout, true],
		['a close that the recovery brings back', recovery, false]
	] as const)
		describe(name, () => {
			it('is hidden while the server does not list the coin, and comes back at a reconcile() once it does', async () => {
				const c = await closed();
				c.server.late = Infinity;
				const freighter = await c.run();
				expect(await shown(freighter)).to.deep.equal([]);
				expect(await freighter.listUtxos()).to.deep.equal([]);
				expect(await freighter.reconcile()).to.deep.equal([]);
				expect(await shown(freighter)).to.deep.equal([]);
				c.server.late = 0;
				await freighter.reconcile();
				expect(await shown(freighter)).to.deep.equal([UNITS]);
				const held = await record(freighter);
				expect(held.spent).to.equal(false);
				expect(held.spentExternally).to.equal(undefined);
			});

			it('comes back when the server says "spent" once and then not', async () => {
				const c = await closed();
				c.server.late = 1;
				const freighter = await c.run();
				expect(await shown(freighter)).to.deep.equal(asksAgain ? [UNITS] : []);
				await freighter.reconcile();
				expect(await shown(freighter)).to.deep.equal([UNITS]);
			});

			it('is shown at once when the server lists the coin', async () => {
				const c = await closed();
				const freighter = await c.run();
				expect(await shown(freighter)).to.deep.equal([UNITS]);
				expect((await record(freighter)).spentExternally).to.equal(undefined);
				expect(await freighter.reconcile()).to.deep.equal([]);
			});

			it('comes back when the wallet was started again between the import and the listing', async () => {
				const c = await closed();
				c.server.late = Infinity;
				await c.run();
				const restarted = await c.run();
				expect(await shown(restarted)).to.deep.equal([]);
				c.server.late = 0;
				// The import is done, so only a reconcile() asks again.
				const again = await c.run();
				expect(await shown(again)).to.deep.equal([]);
				await again.reconcile();
				expect(await shown(again)).to.deep.equal([UNITS]);
			});

			it('comes back when a reorganisation moved it and the server was late again', async () => {
				const c = await closed();
				expect(await shown(await c.run())).to.deep.equal([UNITS]);
				c.reorg();
				c.server.late = Infinity;
				const freighter = await c.run();
				expect(await shown(freighter)).to.deep.equal([]);
				c.server.late = 0;
				await freighter.reconcile();
				expect(await shown(freighter)).to.deep.equal([UNITS]);
			});

			it('stays while nobody can tell whether its block is real, however often it is looked at', async () => {
				const c = await closed();
				await c.run();
				const answers = silence(c.chain);
				for (let start = 0; start < 2; start++) {
					const freighter = await c.fail();
					expect(c.done()).to.equal(true);
					expect(await shown(freighter)).to.deep.equal([UNITS]);
				}
				answers();
				expect(await shown(await c.run())).to.deep.equal([UNITS]);
			});

			it('stays while its transaction is in no block, where the engine says only that the server has another one there, and follows it into the next', async () => {
				const c = await closed();
				await c.run();
				const before = c.block();
				c.reorg();
				const { verifyHeader, waitForConfirmation } = c.chain;
				c.chain.verifyHeader = (...block): Promise<void> =>
					verifyHeader.apply(c.chain, block).catch(() => {
						throw new TapError(ChainNoAnswer, SILENCE, {
							details: { otherBlock: true }
						});
					});
				c.chain.waitForConfirmation = (): Promise<never> =>
					Promise.reject(Error('timed out'));
				for (let start = 0; start < 2; start++)
					expect(await shown(await c.fail())).to.deep.equal([UNITS]);
				c.chain.waitForConfirmation = waitForConfirmation;
				expect(await shown(await c.run())).to.deep.equal([UNITS]);
				expect(c.block()).not.to.equal(before);
			});

			for (const [read, late] of [
				['first', 0],
				['second', 1]
			] as const)
				it(`comes back when the server failed at the ${read} read`, async () => {
					const c = await closed();
					Object.assign(c.server, { late, fails: 1 });
					const freighter = await c.fail();
					expect(c.done()).to.equal(false);
					expect(await shown(freighter)).to.deep.equal([]);
					// The next start imports it again, without a reconcile().
					expect(await shown(await c.run())).to.deep.equal([UNITS]);
					expect(c.done()).to.equal(true);
				});

			for (const [answers, before, after] of [
				['late, then not', Infinity, 0],
				['in time, then late', 0, Infinity]
			] as const)
				it(`follows the last answer when the process ended between the import and its record: ${answers}`, async () => {
					const c = await closed();
					c.server.late = before;
					await c.end();
					expect(c.done()).to.equal(false);
					c.server.late = after;
					const freighter = await c.run();
					expect(await shown(freighter)).to.deep.equal(after ? [] : [UNITS]);
					c.server.late = 0;
					await freighter.reconcile();
					expect(await shown(freighter)).to.deep.equal([UNITS]);
				});

			it('stays hidden when the coin really was spent elsewhere', async () => {
				const c = await closed();
				await c.broadcast({
					version: 2,
					txIn: [
						{
							prevOut: { hash: proof.txid(c.coin.tx), index: c.coin.index },
							signatureScript: Buffer.alloc(0),
							witness: [Buffer.alloc(64, 1)],
							sequence: 0xffffffff
						}
					],
					txOut: [{ value: 1000n, pkScript: Buffer.from('51', 'hex') }],
					lockTime: 0
				});
				for (let start = 0; start < 2; start++) {
					const freighter = await c.run();
					await record(freighter);
					expect(await shown(freighter)).to.deep.equal([]);
					await freighter.reconcile();
					expect(await shown(freighter)).to.deep.equal([]);
				}
			});
		});
});

describe('what the recovery reports of a chain that fails it', () => {
	it('has the code and the cause of the failure, either of which may say that there was no answer', async () => {
		const c = await channel();
		const { txid } = closeJob(c);
		// As the chain over an engine's server has it.
		const failure = Object.assign(
			new TapError(BeignetErrorCode.Chain, 'the server gave no header'),
			{ cause: new TapError(ChainNoAnswer, SILENCE) }
		);
		c.chain.verifyHeader = (): Promise<never> => Promise.reject(failure);
		const { errors } = await recover(c, c.freighter());
		const { code, message, cause } = failure;
		expect(errors).to.deep.equal([{ txid, code, message, cause }]);
		expect(errors.every(tapgarden.isNoAnswer)).to.equal(true);
	});
});

describe('the units of a channel of the older proof format that is closed once a network requires the newer one', () => {
	/** A pass that ends with every transaction on record done. */
	const pass = async (
		c: Channel,
		jobs: Job[],
		own?: tapfreighter.Ownership
	): Promise<tapfreighter.Freighter> => {
		const freighter = c.freighter();
		const report = await recover(c, freighter, own);
		expect(report.errors).to.deep.equal([]);
		expect(report.completed).to.have.members(jobs.map((job) => job.txid));
		return freighter;
	};
	/** What an output of the wallet's holds, as it lists it. */
	const listed = async (
		freighter: tapfreighter.Freighter
	): Promise<unknown[]> =>
		(await freighter.listUtxos()).map(({ outPoint, assets }) => [
			outPoint,
			assets.map(({ amount, refused }) => [amount, refused])
		]);

	for (const [name, below, refused] of [
		['at the height', 0, 'old-format'],
		['one block below it', 1, undefined]
	] as const)
		it(`come back with a close ${name} ${refused ? 'as an output with its bitcoin alone' : 'as ever'}`, async () => {
			const c = await channel();
			const job = closeJob(c);
			c.splitTreeActivationHeight = (await c.chain.currentHeight()) + 1 + below;
			const freighter = await pass(c, [job]);
			const held = await record(freighter);
			expect(held).to.include({ spent: false, watchOnly: false });
			expect(held.refused).to.equal(refused);
			expect(await shown(freighter)).to.deep.equal(refused ? [] : [UNITS]);
			const outputs = [[held.anchorOutPoint, [[UNITS, refused]]]];
			expect(await listed(freighter)).to.deep.equal(outputs);
			// It is done: the next start has nothing to bring back.
			const again = await pass(c, [job]);
			expect(await again.reconcile()).to.deep.equal([]);
			expect(await listed(again)).to.deep.equal(outputs);
		});

	it('are followed through the sweep of a commitment, which ends with the bitcoin in view too', async () => {
		const c = await channel();
		const close = closeJob(c);
		c.splitTreeActivationHeight = (await c.chain.currentHeight()) + 1;
		const own: tapfreighter.Ownership = {
			scriptKey: await c.keys.deriveNextKey(212),
			anchorKey: await c.keys.deriveNextKey(212)
		};
		// The wallet holds no key that spends an output of a commitment alone.
		const before = await pass(c, [close], own);
		expect(await before.listUtxos()).to.deep.equal([]);

		const [input] = close
			.row()
			.outputs.map((key) =>
				proof.fileLastProof(
					proof.decodeFile(
						Buffer.from(
							c.store.transaction((rows) =>
								rows.get(RECOVERY + 'proof/' + c.id + '/' + key)!
							),
							'hex'
						)
					)
				)
			)
			.filter((p) => p.asset.amount === UNITS);
		const sweep = tapchannel.prepareAssetSweep({
			proofs: [input],
			chainParamsHrp: 'taprt',
			internalKey: own.anchorKey.pubKey,
			genScriptKey: () => ({
				pubKey: ownedScript(tapgarden.keyRecord(own.scriptKey))
			}),
			outputIndex: 0,
			bitcoinValue: 20_000n,
			lockTime: 0n,
			relativeLockTime: 0n,
			stxo: true,
			spender: true,
			splitTree: mssmt.BranchVersion.V0
		});
		const request = tapchannel.virtualSigningRequest(
			sweep.packets[0],
			0,
			input.asset.scriptKey
		);
		const signature = await c.keys.signVirtualTx({
			key: c.script,
			sigHash: request.sigHash
		});
		tapchannel.setPacketWitnesses(sweep.packets[0], [
			[tapchannel.signatureWitness(request, signature)]
		]);
		const committed = tapchannel.commitAssetSweep(sweep);
		const tx: proof.MsgTx = {
			version: 2,
			txIn: [
				{
					prevOut: proof.proofOutPoint(input),
					signatureScript: Buffer.alloc(0),
					witness: [Buffer.alloc(64, 1)],
					sequence: 0xffffffff
				}
			],
			txOut: [{ value: 20_000n, pkScript: committed.pkScript }],
			lockTime: 0
		};
		await c.broadcast(tx);
		const swept = recoveryJob(
			c,
			'sweep',
			tx,
			tapchannelmsg.encodeContractResolution({
				firstLevelSweepPackets: committed.packets,
				stxoLeaves: true,
				spenderLeaves: true
			})
		);
		const freighter = await pass(c, [close, swept], own);
		expect(await shown(freighter)).to.deep.equal([]);
		const held = await record(freighter);
		expect(held.anchorOutPoint).to.equal(swept.txid + ':0');
		expect(await listed(freighter)).to.deep.equal([
			[swept.txid + ':0', [[UNITS, 'old-format']]]
		]);
		await pass(c, [close, swept], own);
	});
});
