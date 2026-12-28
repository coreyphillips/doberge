import assert from 'node:assert/strict';
import { Psbt, Transaction } from 'bitcoinjs-lib';
import { lightning, proof, tapgarden } from '../../../src';
import {
	fixture,
	acknowledge
} from '../../../tests/unit/dual_funding_fixtures';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import {
	bytes,
	encodeFundingEvidence,
	hex,
	keep,
	pack,
	reservation,
	save,
	type LocalPlan
} from '../src/lightning-dual-funding-data';
import type {
	IAssetOpenContext,
	IOpeningCandidate
} from '../src/lightning-engine';
import type { AssetLightningWallet } from '../src/lightning-service';

const PEER = '02'.repeat(33);

/** The initiator's opening, at the point where the engine asks it to sign the funding. */
async function atSigning() {
	const { env, owners, keys, request, verification } = await fixture();
	const id = hex(request.attemptId);
	const prepared = await lightning.prepareDualFunding(request, verification);
	const consent = acknowledge(prepared.layoutDigest);
	const signatures = await Promise.all(
		lightning.authorizeDualFunding(prepared, consent).map(async (spend) => {
			const i = spend.owner === 'initiator' ? 0 : 1;
			return {
				...spend,
				signature: await owners[i].signVirtualTx({
					key: keys[i],
					sigHash: spend.sigHash
				})
			};
		})
	);
	const final = lightning.completeDualFunding(prepared, consent, signatures);
	await env.wallet.broadcast(final.transaction);
	const block = await env.chain.waitForConfirmation(final.transaction);
	const raw = encodeFundingEvidence(
		id,
		final.prove(block).map((r) => r.provenance),
		request.splitTree
	);
	const tx = Transaction.fromBuffer(proof.encodeTx(final.transaction));

	// The initiator's own input: output 0 of the transaction both sides spend.
	const prevTxHex = hex(proof.encodeTx(request.inputs[0].prevTx));
	const prev = Transaction.fromHex(prevTxHex);
	const own = tx.ins.findIndex((input) => input.index === 0);
	const psbt = new Psbt();
	psbt.setVersion(tx.version);
	psbt.setLocktime(tx.locktime);
	psbt.addInput({
		hash: tx.ins[own].hash,
		index: 0,
		sequence: tx.ins[own].sequence,
		witnessUtxo: prev.outs[0]
	});

	// The coins the opening selected are reserved for it from the start, its
	// units from the signing on.
	const stores = tapgarden.memoryMintStores();
	const [selected] = await env.minter.listAssets();
	await stores.assets.putAsset(selected);
	const coins = new Set([reservation(id)]);
	const signed: number[][] = [];
	// The wallet's lock: one run at a time, in the order they were asked for.
	let last: Promise<unknown> = Promise.resolve();
	const lock = <T>(_name: string, run: () => Promise<T>): Promise<T> => {
		const next = last.then(run);
		last = next.catch(() => undefined);
		return next;
	};
	const store = new lightning.MemoryLightningStore();
	save(store, 'local/' + id, {
		peer: PEER,
		channelId: id,
		owner: 'initiator',
		psbt: psbt.toBase64(),
		selected: [selected]
	} as Partial<LocalPlan>);
	keep(
		store,
		'final/' + id,
		pack({
			transaction: bytes(tx.toBuffer()),
			fundingIndex: 1,
			minimumDepth: 1,
			root: hex(final.fundingRoot),
			proofs: bytes(raw),
			proofDigest: hex(final.finalDigest)
		})
	);
	keep(store, 'exits/' + id, Buffer.of(1));
	const service = new DualFundingWallet(
		{
			lock,
			chain: env.chain,
			anchor: {
				signTransferInputs: async (_psbt: string, indices: number[]) => {
					signed.push(indices);
					return new Map(indices.map((i) => [i, [Buffer.alloc(64, 7)]]));
				},
				releaseFunding: async (tag: string) => void coins.delete(tag)
			},
			stores,
			freighter: { verifierContext: () => verification.context }
		} as unknown as AssetLightningWallet,
		store,
		{
			contribution: () => undefined,
			selectContribution: async () => {
				throw Error('Unexpected contribution');
			}
		},
		{
			fetchProvenance: async () => {
				throw Error('Missing input history');
			}
		}
	);
	const candidate: IOpeningCandidate = {
		channelId: id,
		fundingTxHex: tx.toHex(),
		fundingOutputIndex: 1,
		isInitiator: true,
		minimumDepth: 1,
		inputs: tx.ins.map((_, i) => ({
			prevTxHex,
			isLocal: i === own,
			serialId: String(i)
		}))
	};
	return {
		service,
		coins,
		signed,
		own,
		sign: () =>
			service.signFunding(candidate, raw, tx, [own], {
				scripts: tx.ins.map((input) => prev.outs[input.index].script),
				values: tx.ins.map((input) => BigInt(prev.outs[input.index].value))
			}),
		stores,
		reservedBy: async () => (await stores.assets.listAssets())[0].reservedBy,
		tag: reservation(id),
		ctx: {
			peer: PEER,
			isInitiator: true,
			channelId: request.attemptId,
			attempt: request.attemptId
		} as IAssetOpenContext
	};
}

describe('abandoning a dual-funded opening', () => {
	it('releases the units and coins of an opening this host signed, and signs it no more', async () => {
		// The peer's abort reached the engine while this host was signing: the
		// engine ended the opening, dropped the answer and says so here.
		const o = await atSigning();
		try {
			assert.equal((await o.sign()).length, 1);
			assert.deepEqual(o.signed, [[o.own]]);
			assert.equal(await o.reservedBy(), o.tag);
			assert.deepEqual([...o.coins], [o.tag]);

			await o.service.abandon(o.ctx);
			assert.equal(await o.reservedBy(), undefined);
			assert.equal(o.coins.size, 0);

			// Said again, and an ask that comes too late.
			await o.service.abandon(o.ctx);
			await assert.rejects(o.sign(), /Dual opening was abandoned/);
			assert.equal(await o.reservedBy(), undefined);
			assert.equal(o.signed.length, 1);
		} finally {
			o.service.close();
		}
	});

	it('gives everything back when the abort comes while this host is signing', async () => {
		const o = await atSigning();
		try {
			// The signing has begun, and its reservation is not written yet.
			const { assets } = o.stores;
			const reserve = assets.reserveAssets!.bind(assets);
			let begun!: () => void, go!: () => void;
			const signing = new Promise<void>((resolve) => (begun = resolve));
			const held = new Promise<void>((resolve) => (go = resolve));
			assets.reserveAssets = async (...args) => {
				begun();
				await held;
				return reserve(...args);
			};
			const sign = o.sign();
			await signing;
			const abandon = o.service.abandon(o.ctx);
			await new Promise((resolve) => setImmediate(resolve));
			go();
			await Promise.all([sign, abandon]);
			assert.equal(await o.reservedBy(), undefined);
			assert.equal(o.coins.size, 0);
		} finally {
			o.service.close();
		}
	});

	it('still refuses another opening of the same attempt', async () => {
		const o = await atSigning();
		try {
			await o.sign();
			await assert.rejects(
				o.service.abandon({ ...o.ctx, peer: '03'.repeat(33) }),
				/Cannot retire another opening attempt/
			);
			assert.equal(await o.reservedBy(), o.tag);
			assert.deepEqual([...o.coins], [o.tag]);
		} finally {
			o.service.close();
		}
	});
});
