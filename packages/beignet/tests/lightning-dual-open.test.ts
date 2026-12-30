import { expect } from 'chai';
import * as native from 'beignet/lightning';
import { Psbt, Transaction } from 'bitcoinjs-lib';
import {
	asset,
	lightning,
	mssmt,
	proof,
	tapchannelmsg,
	tapgarden,
	type tapfreighter
} from 'doberge';
import { fixture, pub } from '../../../tests/unit/dual_funding_fixtures';
import { inFormat, madeTree, remade } from '../../../tests/unit/joint_format';
import { hostLock } from '../../../tests/unit/tapgarden_fixtures';
import { FORMAT_CHANGED, versionOfTree } from '../src/lightning-dual-format';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import {
	fundingFiles,
	hex,
	point,
	unbytes,
	unhex,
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
import { bp } from './lightning-dual-update-fixture';
import { holderView } from './lightning-conversion-world';

/*
 * A channel that two hosts fund together, through every member the engine
 * calls, in each transition proof format. An opening keeps the one that it
 * was begun in: its wallets finish it once they have signed, and start anew
 * where they had not.
 */

const { V0, V1 } = mssmt.BranchVersion;
type Two<V> = [V, V];
/** What each side brings to the channel, in units and in satoshis. */
const UNITS: Two<bigint> = [410n, 250n];
const SATS = 40_000n;
const FEE = 200n;
/** The satoshis of each side's output in the first commitments. */
const PAYS = 30_000;
const KEYS: Two<number> = [41, 42];
const DEPTH = 3;
const P2WPKH = Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, 9)]);

/** Two hosts, each with one coin of the asset that both bring to the channel. */
const openers = async () => {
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
				network: 'regtest',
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
		sides.map(
			(side, i) =>
				new DualFundingWallet(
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
type Openers = Awaited<ReturnType<typeof openers>>;

const DIGEST = Buffer.alloc(32, 0x77);
/** The two sides' signatures of the funding that `raws` propose. */
const signed = async (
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
const finished = async (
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
const proposalOf = (raw: Buffer): Proposal => unpack<Proposal>(raw);
/** The output of the units that side `i` brings. */
const prevOutOf = (raws: AssetOpenPair<Buffer>, i: number): proof.TxOut =>
	proof.decodeTx(unbytes(proposalOf(raws[i]).inputs[0].prevTx)).txOut[i];
/** Which output of the funding transaction is the channel's. */
const indexOf = ({ transaction }: IAssetOpenFunding): number =>
	proof
		.decodeTx(transaction)
		.txOut.findIndex(({ value }) => value === 2n * SATS);

const outcome = (run: Promise<unknown>): Promise<string> =>
	run.then(
		() => 'done',
		(error: Error) => error.message
	);

describe('a channel that two hosts fund together', function () {
	this.timeout(60000);
	before(function () {
		// The engine that the package is pinned to has no such channels.
		if (!('assetPayoutRevocationKey' in native.channel)) this.skip();
	});

	// What the wallets bring is of the older format in both: the second has
	// been updated since.
	for (const format of ['older', 'updated'] as const) {
		const tree = format === 'older' ? V0 : V1;

		it(`${format}: is of the format that its wallets make, from its proposals to its first commitments and the units that come back`, () =>
			inFormat(format, async () => {
				const o = await openers();
				const hosts = o.hosts();
				const raws = await o.propose(hosts);
				expect(raws.map((raw) => proposalOf(raw).version)).to.deep.equal(
					[tree, tree].map(versionOfTree)
				);
				const { funding, candidate, commitments, height } = await finished(
					o,
					hosts,
					raws,
					await signed(o, hosts, raws)
				);
				const bundle = fundingFiles(funding.fundingProofs);
				expect(bundle.splitTree).to.equal(tree);
				for (const side of commitments)
					for (const { proofs } of [side.local, side.remote])
						expect(
							tapchannelmsg.decodeCommitment(unhex(proofs)).splitTreeV1
						).to.equal(tree === V1 ? true : undefined);
				// The units each side brought too many of are its own again.
				await o.both((i) =>
					hosts[i].confirmFunding(candidate(i), funding.fundingProofs)
				);
				for (const [i, { stores }] of o.sides.entries()) {
					const home = (await stores.assets.listAssets()).filter(
						(r) => !r.watchOnly && !r.spent
					);
					expect(home.map((r) => r.amount)).to.deep.equal([
						String([600n, 400n][i] - UNITS[i])
					]);
				}
				// From the funding's own block on, the newer alone is taken.
				await tapgarden.refreshChainInclusion(o.env.chain, bundle, DEPTH);
				for (const file of bundle.files) {
					await proof.verifyFile(file, o.context);
					expect(
						await proof
							.verifyFile(file, {
								...o.context,
								splitTreeActivationHeight: height
							})
							.then(() => 'taken', proof.proofRefusal)
					).to.equal(tree === V1 ? 'taken' : 'old-format');
				}
			}));

		it(`${format}: begins anew where its wallets make another format before they have signed`, () =>
			inFormat(format, async () => {
				const o = await openers();
				const raws = await o.propose(o.hosts());
				expect(await o.propose(o.hosts())).to.deep.equal(raws);
				// Up to the consent, nothing of it can be on the chain.
				const plans = await o.both((i) =>
					o.hosts()[i].prepare(o.ctx(i), raws, DIGEST)
				);
				await o.both((i) => plans[i].consent());
				const changed = o.updated();
				await o.both(async (i) => {
					for (const run of [
						(): Promise<unknown> => changed[i].propose(o.ctx(i)),
						(): Promise<unknown> => changed[i].describe(o.ctx(i), raws),
						(): Promise<unknown> => changed[i].prepare(o.ctx(i), raws, DIGEST)
					])
						expect(await outcome(run())).to.equal(FORMAT_CHANGED);
				});
				expect(await o.reserved()).to.deep.equal([
					[1, 1],
					[1, 1]
				]);
				await o.both((i) => changed[i].abandon(o.ctx(i)));
				expect(await o.reserved()).to.deep.equal([
					[0, 0],
					[0, 0]
				]);
				o.again();
				const next = await o.propose(changed);
				expect(next.map((raw) => proposalOf(raw).version)).to.deep.equal(
					[tree, tree].map((made) => versionOfTree(made === V1 ? V0 : V1))
				);
				await signed(o, changed, next);
			}));

		it(`${format}: is finished in its own format where its wallets make another after they have signed`, () =>
			inFormat(format, async () => {
				const o = await openers();
				const raws = await o.propose(o.hosts());
				const signatures = await signed(o, o.hosts(), raws);
				const changed = o.updated();
				expect(await o.propose(changed)).to.deep.equal(raws);
				expect(await signed(o, changed, raws)).to.deep.equal(signatures);
				const { funding, commitments, candidate, height } = await finished(
					o,
					changed,
					raws,
					signatures
				);
				expect(fundingFiles(funding.fundingProofs).splitTree).to.equal(tree);
				for (const side of commitments)
					expect(
						tapchannelmsg.decodeCommitment(unhex(side.local.proofs)).splitTreeV1
					).to.equal(tree === V1 ? true : undefined);
				if (tree === V1) return;
				// Past the height such a funding opens nothing, and no unit of it is
				// written down as the wallet's.
				const late = o.sides.map(({ wallet }) => ({
					...wallet,
					freighter: {
						verifierContext: () => ({
							...o.context,
							splitTreeActivationHeight: height
						})
					}
				})) as unknown as AssetLightningWallet[];
				await o.both(async (i) => {
					const before = await o.sides[i].stores.assets.listAssets();
					expect(
						await o
							.hosts(late)
							[i].confirmFunding(candidate(i), funding.fundingProofs)
							.then(() => 'opened', proof.proofRefusal)
					).to.equal('old-format');
					expect(await o.sides[i].stores.assets.listAssets()).to.deep.equal(
						before
					);
				});
			}));
	}

	it('refuses what a peer of the other format proposes, and signs nothing', () =>
		inFormat('older', async () => {
			const o = await openers();
			const older = await o.propose(o.hosts());
			const p = await openers();
			const newer = await p.propose(p.updated());
			for (const [at, hosts, own, other] of [
				[o, o.hosts(), older, newer],
				[p, p.updated(), newer, older]
			] as const)
				await at.both(async (i) => {
					const raws: Two<Buffer> = i ? [other[0], own[1]] : [own[0], other[1]];
					expect(
						await outcome(hosts[i].prepare(at.ctx(i), raws, DIGEST))
					).to.equal('Unexpected peer opening proposal');
				});
		}));
});
