import assert from 'node:assert/strict';
import { mssmt, proof, tapchannelmsg, vm } from '../../../src';
import { pub } from '../../../tests/unit/dual_funding_fixtures';
import { inFormat } from '../../../tests/unit/joint_format';
import {
	bytes,
	encodeFundingEvidence,
	hex,
	pack,
	save,
	unhex
} from '../src/lightning-dual-funding-data';
import { loadOpeningSpliceParent } from '../src/lightning-dual-splice-parent';
import { provenTo } from './chain-proofs';
import { openingFixture } from './lightning-dual-splice-fixture';
import { jointRecord } from './lightning-joint-hosts';

describe('confirmed opening as the parent of an asset splice', function () {
	this.timeout(30000);
	let opened: Awaited<ReturnType<typeof openingFixture>>;
	before(async () => {
		opened = await openingFixture();
	});
	for (const i of [0, 1])
		it(`reads the funding history and original shares on the ${i === 0 ? 'initiator' : 'acceptor'} device`, async () => {
			const d = await opened.device(i);
			await d.importConfirmed();
			const loaded = await loadOpeningSpliceParent(
				d.wallet,
				d.store,
				jointRecord(),
				d.query
			);
			assert.equal(loaded.localOwner, d.local.owner);
			assert.deepEqual(loaded.localJointKey, d.local.joint);
			assert.deepEqual(loaded.groupKey, opened.group);
			assert.deepEqual(loaded.parent.oldOutpoint, opened.oldOutpoint);
			assert.deepEqual(loaded.parent.oldFundingRoot, opened.result.fundingRoot);
			assert.deepEqual(loaded.parent.initiatorKey, opened.request.initiatorKey);
			assert.deepEqual(loaded.parent.acceptorKey, opened.request.acceptorKey);
			assert.deepEqual(
				[...loaded.parent.balances].sort((a, b) =>
					Buffer.compare(a.assetId, b.assetId)
				),
				[
					{
						assetId: opened.idA,
						initiator: 410n,
						acceptor: 0n,
						encumbered: 0n,
						initiatorDelta: 0n,
						acceptorDelta: 0n
					},
					{
						assetId: opened.idB,
						initiator: 0n,
						acceptor: 250n,
						encumbered: 0n,
						initiatorDelta: 0n,
						acceptorDelta: 0n
					}
				].sort((a, b) => Buffer.compare(a.assetId, b.assetId))
			);
			assert.deepEqual(
				loaded.parent.histories.map((f) => hex(proof.encodeFile(f))).sort(),
				opened.receipts
					.filter((r) => r.outputIndex === 0)
					.map((r) => hex(proof.encodeFile(r.provenance)))
					.sort()
			);
		});
	it('requires the confirmed proofs and matching watch-only funding records', async () => {
		const d = await opened.device(0);
		const read = () =>
			loadOpeningSpliceParent(d.wallet, d.store, jointRecord(), d.query);
		await assert.rejects(read());
		await d.importConfirmed();
		await read();
		const rec = (await d.stores.assets.listAssets())[0];
		await d.stores.assets.putAsset({ ...rec, spentExternally: true });
		await assert.rejects(read());
		await d.stores.assets.putAsset(rec);
		const wrong = opened.receipts.find((r) => r.outputIndex !== 0)!;
		await d.stores.proofs.putProofFile(
			rec.assetId,
			rec.scriptKey,
			proof.encodeFile(wrong.provenance),
			rec.anchorOutPoint
		);
		await assert.rejects(read());
	});
	it('refuses a different peer, later state, replacement outpoint, spent parent or missing depth', async () => {
		const d = await opened.device(1);
		await d.importConfirmed();
		for (const change of [
			{ peer: hex(pub(55)) },
			{ channelId: '35'.repeat(32) },
			{ stateNumber: 1n },
			{ oldOutpoint: { ...opened.oldOutpoint, index: 1 } },
			{ oldOutpoint: { hash: Buffer.alloc(32, 42), index: 0 } }
		])
			await assert.rejects(
				loadOpeningSpliceParent(d.wallet, d.store, jointRecord(), {
					...d.query,
					...change
				})
			);
		d.flags.unspent = false;
		await assert.rejects(
			loadOpeningSpliceParent(d.wallet, d.store, jointRecord(), d.query)
		);
		d.flags.unspent = true;
		d.wallet.chain.currentHeight = async () => 0;
		await assert.rejects(
			loadOpeningSpliceParent(d.wallet, d.store, jointRecord(), d.query)
		);
	});
	it('takes the depth of the opening from the proof of its block, where blocks are proved', async () => {
		const d = await opened.device(1);
		await d.importConfirmed();
		const load = () =>
			loadOpeningSpliceParent(d.wallet, d.store, jointRecord(), d.query);
		await assert.rejects(
			provenTo(d.wallet.chain, 2, load),
			/insufficient confirmations/
		);
		await provenTo(d.wallet.chain, 3, load);
	});
	it('requires the original device to control the retained joint key locator', async () => {
		const initiator = await opened.device(0);
		const acceptor = await opened.device(1);
		await initiator.importConfirmed();
		await assert.rejects(
			loadOpeningSpliceParent(
				{ ...initiator.wallet, keys: acceptor.wallet.keys },
				initiator.store,
				jointRecord(),
				initiator.query
			)
		);
	});
	it('compares the agreed owner allocation to both retained signed exits even when local and paired proposals match', async () => {
		const d = await opened.device(0);
		await d.importConfirmed();
		const split = opened.pair.map((p) => ({ ...p, assets: [...p.assets] }));
		split[0].assets = [{ id: hex(opened.idA), units: '409' }];
		split[1].assets.push({ id: hex(opened.idA), units: '1' });
		save(d.store, 'local/' + opened.attempt, {
			...d.local,
			proposal: split[0]
		});
		save(d.store, 'paired/' + opened.attempt, bytes(pack(split)));
		await assert.rejects(
			loadOpeningSpliceParent(d.wallet, d.store, jointRecord(), d.query)
		);
	});
	it('checks the local owner, group and original joint descriptor against the retained proposal', async () => {
		const d = await opened.device(0);
		await d.importConfirmed();
		for (const change of [
			{ owner: 'acceptor' },
			{ joint: { ...d.local.joint, pubKey: hex(pub(56)) } },
			{ proposal: { ...d.local.proposal, group: hex(pub(57)) } },
			{
				proposal: {
					...d.local.proposal,
					assets: [{ id: hex(opened.idA), units: '409' }]
				}
			}
		]) {
			save(d.store, 'local/' + opened.attempt, { ...d.local, ...change });
			await assert.rejects(
				loadOpeningSpliceParent(d.wallet, d.store, jointRecord(), d.query)
			);
		}
	});

	describe('that has the older transition proof format', () => {
		let older: typeof opened;
		let mined: number;
		before(async () => {
			// One issuance that both sides hold, so that its commitments divide it.
			older = await inFormat('older', () => openingFixture(undefined, true));
			mined = older.receipts[0].proof.blockHeight;
		});
		type Device = Awaited<ReturnType<typeof older.device>>;
		const required = { code: vm.VmErrorCode.SplitTreeV1Required };
		/** What the wallets sign from now on is past the height: the chain is. */
		const readWith = async (
			height: number,
			change?: (d: Device) => void
		): Promise<unknown> => {
			const d = await older.device(0);
			await d.importConfirmed();
			assert((await d.wallet.chain.currentHeight()) >= height);
			const { freighter } = d.wallet;
			Object.assign(freighter, {
				verifierContext: () => ({
					...older.verification.context,
					splitTreeActivationHeight: height
				})
			});
			change?.(d);
			return loadOpeningSpliceParent(d.wallet, d.store, jointRecord(), d.query);
		};
		/** Its exits, each said to be of the newer format. */
		const saidNewer = (d: Device): void => {
			const [local, remote] = older.exits.map((exit) => ({
				...exit,
				proofs: hex(
					tapchannelmsg.encodeCommitment({
						...tapchannelmsg.decodeCommitment(unhex(exit.proofs)),
						splitTreeV1: true
					})
				)
			}));
			save(d.store, 'exits/' + older.attempt, bytes(pack({ local, remote })));
		};

		it('is read past the height where its funding was mined below it, and not where it was mined from it on', async () => {
			await readWith(mined + 1);
			await assert.rejects(readWith(mined), required);
		});

		it("requires each signed exit to have the format of its funding's transfer, and past the height the one that it says", async () => {
			await assert.rejects(
				readWith(mined + 1, saidNewer),
				/^Error: Signed opening exit has other split trees than its funding's transfer$/
			);
			await assert.rejects(
				readWith(mined + 1, (d) => {
					saidNewer(d);
					save(
						d.store,
						'final/' + older.attempt,
						bytes(
							pack({
								transaction: bytes(proof.encodeTx(older.result.transaction)),
								root: hex(older.result.fundingRoot),
								proofDigest: hex(older.result.finalDigest),
								proofs: bytes(
									encodeFundingEvidence(
										older.attempt,
										older.result.prove().map((r) => r.provenance),
										mssmt.BranchVersion.V1
									)
								),
								fundingIndex: 0,
								minimumDepth: 3
							})
						)
					);
				}),
				required
			);
		});
	});
});
