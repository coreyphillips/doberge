import { expect } from 'chai';
import { Psbt, Transaction } from 'bitcoinjs-lib';
import { asset, lightning, proof, tapgarden, type tapfreighter } from 'doberge';
import { fixture, pub } from '../../../tests/unit/dual_funding_fixtures';
import { madeTree, remade } from '../../../tests/unit/joint_format';
import { jointNetwork } from '../../../tests/unit/joint_network';
import { hostLock } from '../../../tests/unit/tapgarden_fixtures';
import type { DualFundingWallet } from '../src/lightning-dual-funding';
import {
	hex,
	point,
	unbytes,
	unpack,
	type Proposal
} from '../src/lightning-dual-funding-data';
import type {
	AssetOpenPair,
	IAssetOpenContext,
	IAssetOpenFunding,
	IOpeningCandidate
} from '../src/lightning-engine';
import type { AssetLightningWallet } from '../src/lightning-service';
import { holderView } from './lightning-conversion-world';
import { bp } from './lightning-dual-update-fixture';
import { dualFundingWallet } from './lightning-joint-hosts';

/*
 * Two hosts that fund a channel together, through every member the engine
 * calls: from lightning-dual-open.test.ts, unchanged but for `export`.
 */

export type Two<V> = [V, V];
/** What each side brings to the channel, in units and in satoshis. */
export const UNITS: Two<bigint> = [410n, 250n];
export const SATS = 40_000n;
export const FEE = 200n;
/** The satoshis of each side's output in the first commitments. */
export const PAYS = 30_000;
export const KEYS: Two<number> = [41, 42];
export const DEPTH = 3;
export const P2WPKH = Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, 9)]);

/** Two hosts, each with one coin of the asset that both bring to the channel. */
export const openers = async () => {
	const { env, owners, keys, anchors, request, verification } = await fixture();
	const assetId = request.balances[0].assetId;
	const sides = await Promise.all(
		owners.map(async (keyring, i) => {
			const [{ provenance }] = request.inputs[i].assets;
			const tip = proof.fileLastProof(provenance);
			const stores = tapgarden.memoryMintStores();
			const outpoint = point(proof.proofOutPoint(tip));
			await stores.proofs.putProofFile(
				hex(assetId),
				hex(tip.asset.scriptKey),
				proof.encodeFile(provenance),
				outpoint
			);
			await stores.assets.putAsset({
				assetId: hex(assetId),
				scriptKey: hex(tip.asset.scriptKey),
				anchorOutPoint: outpoint,
				name: tip.asset.genesis.tag,
				type: tip.asset.genesis.type,
				amount: String(tip.asset.amount),
				asset: hex(asset.encodeAsset(tip.asset)),
				scriptKeyDescriptor: tapgarden.keyRecord(keys[i]),
				anchorKeyDescriptor: tapgarden.keyRecord(anchors[i]),
				watchOnly: false,
				spentExternally: false
			});
			/** What the bitcoin wallet holds back for an attempt. */
			const held = new Set<string>();
			const wallet = {
				network: jointNetwork().name,
				lock: hostLock().lock,
				keys: keyring,
				stores,
				chain: Object.assign(Object.create(env.chain), {
					getTransaction: async (): Promise<never> => {
						throw Error('no bitcoin coin takes part');
					},
					isAnchorUnspent: async (): Promise<boolean> => true
				}),
				freighter: {
					splitTree: madeTree(),
					verifierContext: () => verification.context
				},
				anchor: {
					// The coin of the units pays for the channel: the rest is change.
					fundTransfer: async (
						template: Parameters<
							tapfreighter.TransferWallet['fundTransfer']
						>[0],
						_rate: number,
						tag: string
					) => {
						held.add(tag);
						const prev = request.inputs[i].prevTx.txOut[i];
						const change = template.tx.txOut.reduce(
							(rest, output) => rest - output.value,
							prev.value - FEE
						);
						const tx = {
							...template.tx,
							txOut: [...template.tx.txOut, { value: change, pkScript: P2WPKH }]
						};
						const psbt = new Psbt();
						for (const { prevOut, sequence } of tx.txIn)
							psbt.addInput({
								hash: prevOut.hash,
								index: prevOut.index,
								sequence,
								witnessUtxo: {
									script: prev.pkScript,
									value: Number(prev.value)
								}
							});
						return {
							psbt: psbt.toBase64(),
							template: { ...template, tx },
							fee: FEE
						};
					},
					signTransferInputs: async (
						_psbt: string,
						indices: number[]
					): Promise<Map<number, Buffer[]>> =>
						new Map(indices.map((n) => [n, [Buffer.alloc(64, 7)]])),
					releaseFunding: async (tag: string): Promise<void> =>
						void held.delete(tag)
				}
			} as unknown as AssetLightningWallet;
			return {
				wallet,
				stores,
				held,
				store: new lightning.MemoryLightningStore()
			};
		})
	);
	const open = {
		fundingPubkey: pub(KEYS[0]),
		paymentBasepoint: bp(0).paymentBasepoint,
		fundingSatoshis: SATS,
		fundingFeeratePerkw: 253,
		locktime: 0
	};
	const accept = {
		fundingPubkey: pub(KEYS[1]),
		paymentBasepoint: bp(1).paymentBasepoint,
		fundingSatoshis: SATS,
		minimumDepth: DEPTH
	};
	let attempt = 0x51;
	const ctx = (i: number): IAssetOpenContext => ({
		walletGeneration: 5,
		peer: hex(pub(22 - i)),
		isInitiator: i === 0,
		channelId: Buffer.alloc(32, attempt),
		attempt: Buffer.alloc(32, attempt),
		open,
		accept
	});
	const both = async <V>(run: (i: 0 | 1) => Promise<V>): Promise<Two<V>> => [
		await run(0),
		await run(1)
	];
	const hosts = (wallets = sides.map((s) => s.wallet)): DualFundingWallet[] =>
		sides.map((side, i) =>
			dualFundingWallet(
				wallets[i],
				side.store,
				{
					assetSpliceRecovery: true,
					selectSplice: async (): Promise<never> => {
						throw Error('no splice in this test');
					},
					contribution: () => SATS,
					selectContribution: async () => ({
						assets: [{ assetId, amount: UNITS[i] }],
						maximumFeeSats: FEE
					})
				},
				{
					fetchProvenance: async (): Promise<never> => {
						throw Error('each proposal carries the history of its units');
					}
				}
			)
		);
	return {
		env,
		sides,
		ctx,
		both,
		hosts,
		context: sides[0].wallet.freighter.verifierContext(),
		/** The two wallets once they make the other format. */
		updated: () => hosts(sides.map((s) => remade(s.wallet))),
		/** Another opening of the same two, after one that ended. */
		again: (): void => void attempt++,
		propose: (at: DualFundingWallet[]) => both((i) => at[i].propose(ctx(i))),
		reserved: async (): Promise<unknown[]> =>
			Promise.all(
				sides.map(async ({ stores, held }) => [
					(await stores.assets.listAssets()).filter((r) => r.reservedBy).length,
					held.size
				])
			)
	};
};
export type Openers = Awaited<ReturnType<typeof openers>>;

export const DIGEST = Buffer.alloc(32, 0x77);
/** The two sides' signatures of the funding that `raws` propose. */
export const signed = async (
	o: Openers,
	at: DualFundingWallet[],
	raws: AssetOpenPair<Buffer>
): Promise<{ consents: Two<Buffer>; auths: Two<Buffer> }> => {
	const plans = await o.both((i) => at[i].prepare(o.ctx(i), raws, DIGEST));
	expect(plans[0].digest).to.deep.equal(plans[1].digest);
	const consents = await o.both((i) => plans[i].consent());
	return {
		consents,
		auths: await o.both((i) => plans[i].authorize(consents))
	};
};
/** From the signatures on: the funding with its first commitments, both sides' witnesses and its block. */
export const finished = async (
	o: Openers,
	at: DualFundingWallet[],
	raws: AssetOpenPair<Buffer>,
	{ consents, auths }: Awaited<ReturnType<typeof signed>>
) => {
	const plans = await o.both((i) => at[i].prepare(o.ctx(i), raws, DIGEST));
	const [funding, theirs] = await o.both((i) =>
		plans[i].finalize(consents, auths)
	);
	expect(theirs).to.deep.equal(funding);
	const tx = Transaction.fromBuffer(funding.transaction);
	const candidate = (i: number): IOpeningCandidate => ({
		channelId: hex(o.ctx(i).channelId),
		fundingTxHex: tx.toHex(),
		fundingOutputIndex: indexOf(funding),
		isInitiator: i === 0,
		minimumDepth: DEPTH,
		inputs: tx.ins.map((input) => ({
			prevTxHex: Transaction.fromBuffer(
				unbytes(proposalOf(raws[input.index]).inputs[0].prevTx)
			).toHex(),
			isLocal: input.index === i,
			serialId: String(1000 + input.index)
		}))
	});
	const exits = (i: number) => {
		const view = (holder: number) =>
			holderView({
				me: i,
				holder,
				n: 0,
				funding: tx,
				index: indexOf(funding),
				values: [PAYS, PAYS],
				balances: { local: SATS * 1000n, remote: SATS * 1000n }
			});
		return {
			opening: o.ctx(i),
			funding,
			candidate: candidate(i),
			local: view(i),
			remote: view(1 - i)
		};
	};
	const shares = await o.both((i) => at[i].signExits(exits(i)));
	const commitments = await o.both((i) => at[i].verifyExits(exits(i), shares));
	for (const i of [0, 1]) {
		const own = tx.ins.findIndex((input) => input.index === i);
		await at[i].signFunding(candidate(i), funding.fundingProofs, tx, [own], {
			scripts: tx.ins.map((input) => prevOutOf(raws, input.index).pkScript),
			values: tx.ins.map((input) => prevOutOf(raws, input.index).value)
		});
	}
	const mined = proof.decodeTx(funding.transaction);
	await o.env.wallet.broadcast(mined);
	const { height } = await o.env.chain.waitForConfirmation(mined, DEPTH);
	return { funding, candidate, commitments, height };
};
export const proposalOf = (raw: Buffer): Proposal => unpack<Proposal>(raw);
/** The output of the units that side `i` brings. */
export const prevOutOf = (
	raws: AssetOpenPair<Buffer>,
	i: number
): proof.TxOut =>
	proof.decodeTx(unbytes(proposalOf(raws[i]).inputs[0].prevTx)).txOut[i];
/** Which output of the funding transaction is the channel's. */
export const indexOf = ({ transaction }: IAssetOpenFunding): number =>
	proof
		.decodeTx(transaction)
		.txOut.findIndex(({ value }) => value === 2n * SATS);
