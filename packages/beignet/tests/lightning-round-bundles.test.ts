import assert from 'node:assert/strict';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { initEccLib, Transaction } from 'bitcoinjs-lib';
import { encoding, proof, tapchannelmsg, type lightning } from '../../../src';
import { assetLightningBackup } from '../src/lightning-backup';
import {
	type DualFundingWallet,
	type FinalOpeningFunding
} from '../src/lightning-dual-funding';
import {
	bytes,
	encodeFundingEvidence,
	fundingFiles,
	hex,
	pack,
	unbytes,
	unhex,
	unpack
} from '../src/lightning-dual-funding-data';
import { PayoutWallet } from '../src/lightning-dual-payout';
import { spliceNamespace } from '../src/lightning-dual-splice-store';
import {
	loadWalletPeerUpdateReceipt,
	loadWalletUpdateReceipt,
	type PeerUpdateReceipt,
	type UpdateReceipt
} from '../src/lightning-dual-update';
import { updateKey } from '../src/lightning-dual-update-state';
import type {
	UpdateHtlc,
	UpdateRound
} from '../src/lightning-dual-update-types';
import type { IAssetOpeningPayout } from '../src/lightning-engine';
import type { AssetLightningWallet } from '../src/lightning-service';
import { confirm, staged } from './lightning-conversion-staging';
import {
	buildRound,
	openUpdateWorld,
	runRound,
	type UpdateWorld
} from './lightning-dual-update-world';
import { dualFundingWallet } from './lightning-joint-hosts';

// The commitments build taproot outputs: this bitcoinjs-lib needs its curve
// when the file runs alone.
initEccLib(ecc);

/*
 * A round's two receipts name each live funding's proof bundle by its
 * SHA-256, and the store holds the bundle once for the channel (#247). The
 * readers give back what the rows held before, which the pins of
 * lightning-dual-update-world.ts compare byte for byte. Rounds over two live
 * fundings are in lightning-dual-splice-exits.test.ts, and those of a
 * converted channel, with their claims, in lightning-conversion-payments.test.ts.
 */

const MISSING = 'Missing funding proof bundle of an asset update';
const OTHER = 'Funding proof bundle of an asset update does not match its hash';
const CHANGED = 'Previously approved opening transcript changed';
const DIFFERS = 'Observed updated payout differs from the retained holder';

type Store = lightning.LightningStore;
/** Every row of `store`, by key. */
const rowsOf = (store: Store): Record<string, string> =>
	store.transaction((tx) =>
		Object.fromEntries(tx.keys('').map((key) => [key, tx.get(key)!]))
	);
const setRow = (store: Store, key: string, value: string | undefined): void =>
	store.transaction((tx) =>
		value === undefined ? tx.remove(key) : tx.put(key, value)
	);
/** What a row that keeps bytes holds, as text. */
const textOf = (row: string): string =>
	unbytes(JSON.parse(row) as string).toString('utf8');
const rowOf = (value: unknown): string => JSON.stringify(bytes(pack(value)));

type Kind = 'retained' | 'peer-retained';
const roundKey = (r: UpdateRound, kind: Kind): string =>
	spliceNamespace + updateKey(r) + kind;
const finalKey = (attempt: string): string =>
	'dual-opening/v1/final/' + attempt;
const finalOf = (store: Store, attempt: string): FinalOpeningFunding =>
	unpack(unbytes(JSON.parse(rowsOf(store)[finalKey(attempt)]) as string));
/** The bundle of the opening's funding in base64, its name, and the row that holds it for the channel. */
const bundleOf = (
	store: Store,
	channelId: string,
	attempt = channelId
): { text: string; name: string; key: string } => {
	const text = finalOf(store, attempt).proofs;
	const name = hex(encoding.sha256(unbytes(text)));
	return { text, name, key: `${spliceNamespace}bundle/${channelId}/${name}` };
};
/**
 * Gives the opening's funding a bundle of `size` bytes or more: each file's
 * own proofs after its first one many times over. A round reads the last.
 */
const grow = (store: Store, attempt: string, size: number): void => {
	const final = finalOf(store, attempt);
	const { id, files, splitTree } = fundingFiles(unbytes(final.proofs));
	const own = files.map((f) => f.proofs.map((p) => p.proofBytes));
	// Base64 in the bundle: three of its bytes in four.
	const more = Math.ceil((size * 3) / 4 / files.length / own[0][0].length);
	const grown = files.map((f, i) =>
		proof.newFileRaw(f.version, [
			...Array<Buffer>(more).fill(own[i][0]),
			...own[i]
		])
	);
	const proofs = bytes(encodeFundingEvidence(id, grown, splitTree));
	assert.ok(unbytes(proofs).length >= size);
	setRow(store, finalKey(attempt), rowOf({ ...final, proofs }));
};

const PREIMAGE = Buffer.alloc(32, 0x47);
const digestAt = (state: number): Buffer => Buffer.alloc(32, 0xa0 + state);
/** The payment's HTLC as side `i` names it: 70 units from the opening's initiator. */
const paid = (world: UpdateWorld, i: number): UpdateHtlc => ({
	id: 0n,
	offeredBy: i ? 'peer' : 'local',
	amountMsat: 2_000_000n,
	paymentHash: encoding.sha256(PREIMAGE),
	cltvExpiry: 180,
	allocations: [{ assetId: hex(world.opened.idA), units: 70n }]
});
/** Round `state`, as `runRound` takes it: a payment's add, its fulfil, then fee changes. */
const spec = (
	world: UpdateWorld,
	state: number
): Parameters<typeof runRound>[1] => ({
	state,
	digest: digestAt(state),
	...(state > 1 && { priorDigest: digestAt(state - 1) }),
	changes: (i) =>
		state === 1
			? [{ kind: 'add', htlc: paid(world, i) }]
			: state === 2
				? [
						{
							kind: 'fulfill',
							offeredBy: i ? 'peer' : 'local',
							id: 0n,
							preimage: PREIMAGE
						}
					]
				: [{ kind: 'fee', feeratePerKw: 250 }],
	htlcs: (i) => (state === 1 ? [paid(world, i)] : []),
	walletGeneration: 5
});
/** Side `i`'s round `state`, built and not run. */
const roundAt = (world: UpdateWorld, i: number, state: number): UpdateRound => {
	const s = spec(world, state);
	return buildRound(world, i, {
		...s,
		changes: s.changes(i),
		htlcs: s.htlcs(i)
	});
};

const securedOf = (store: Store, r: UpdateRound): UpdateReceipt =>
	loadWalletUpdateReceipt(
		store,
		r.channelId,
		hex(r.digest),
		String(r.stateNumber),
		r.members[0].outpoint
	);
const peerOf = (store: Store, r: UpdateRound): PeerUpdateReceipt =>
	loadWalletPeerUpdateReceipt(
		store,
		r.channelId,
		hex(r.digest),
		String(r.stateNumber),
		r.members[0].outpoint
	);

/**
 * The claim the engine hands `recoverOutput` for `holder`'s commitment of
 * round `r`, over its own copy of the bundle: that side's output, or, with
 * `penalty`, the peer's own on its revoked commitment.
 */
const claimOf = (
	r: UpdateRound,
	receipt: PeerUpdateReceipt & Partial<UpdateReceipt>,
	holder: 'local' | 'remote',
	penalty = false
): IAssetOpeningPayout => {
	const local = holder === 'local';
	const exitProofs = unhex(local ? receipt.localProofs! : receipt.remoteProofs);
	const c = tapchannelmsg.decodeCommitment(exitProofs);
	const own = local || penalty ? c.localAssets : c.remoteAssets;
	const [fundingTxid, index] = receipt.outpoint.split(':');
	return {
		walletGeneration: 5,
		candidate: {
			channelId: r.channelId,
			isInitiator: r.localIsInitiator,
			fundingTxHex: receipt.funding.fundingTxHex,
			fundingOutputIndex: Number(index),
			minimumDepth: receipt.minimumDepth,
			inputs: []
		},
		update: {
			roundDigest: hex(r.digest),
			stateNumber: String(r.stateNumber),
			fundingTxid,
			fundingOutputIndex: Number(index)
		},
		...(penalty && {
			revocation: {
				signVirtual: (): never => {
					throw Error('Unexpected penalty signature');
				}
			}
		}),
		fundingProofs: r.members[0].fundingProofs,
		exitProofs,
		holder,
		parent: Transaction.fromHex(
			local ? receipt.localCommitment! : receipt.remoteCommitment
		),
		outputIndex: own[0].proof.inclusionProof.outputIndex,
		delay: penalty ? 0 : local ? 12 : 1,
		feeRate: 1,
		signSweep: (): never => {
			throw Error('Unexpected sweep signature');
		}
	};
};
/** The funding each claim handed the payout wallet, which signs and publishes it, while `run` ran. */
const handed = async (run: () => Promise<unknown>): Promise<unknown[]> => {
	const proto = PayoutWallet.prototype as unknown as {
		recover: PayoutWallet['recover'];
	};
	const original = proto.recover;
	const out: unknown[] = [];
	proto.recover = async (_ctx, _owner, funding): Promise<null> => {
		out.push(funding);
		return null;
	};
	try {
		await run();
		return out;
	} finally {
		proto.recover = original;
	}
};
/** What can stand where a bundle's row was, and the text that refuses it. */
const damages = (bundle: string): [string | undefined, string][] => {
	const raw = unbytes(bundle);
	raw[raw.length >> 1] ^= 1;
	return [
		[undefined, MISSING],
		[JSON.stringify(bytes(raw)), OTHER],
		// The same bytes, in a text the store never gives.
		[JSON.stringify(bundle + '\n'), OTHER],
		['"cut', OTHER]
	];
};
/** Runs `run` with each damage to the bundle at `key` in turn, and shows that it wrote nothing, then puts the bundle back. */
const damaged = async (
	store: Store,
	{ key, text }: { key: string; text: string },
	run: (refusal: { message: string }) => unknown
): Promise<void> => {
	const kept = rowsOf(store)[key];
	assert.equal(kept, JSON.stringify(text), 'no row holds the bundle');
	for (const [row, message] of damages(text)) {
		setRow(store, key, row);
		const before = rowsOf(store);
		await run({ message });
		assert.deepEqual(rowsOf(store), before, message);
	}
	setRow(store, key, kept);
};

/** A funding wallet over `store`, which reports to `onError`. */
const walletOver = (
	device: AssetLightningWallet,
	store: Store,
	onError?: (error: unknown) => void
): DualFundingWallet => {
	const unexpected = async (): Promise<never> => {
		throw Error('Unexpected opening or external history');
	};
	return dualFundingWallet(
		device,
		store,
		{
			contribution: (): undefined => undefined,
			selectContribution: unexpected
		},
		{ fetchProvenance: unexpected, onError }
	);
};
/**
 * `wallet` hands each claim on with the opening's funding whatever stands in
 * the bundle's row, since the claim carries the engine's copy, and refuses one
 * that carries other bytes before the payout wallet hears of it.
 */
const claimsRead = async (
	wallet: DualFundingWallet,
	store: Store,
	bundle: { key: string; text: string },
	claims: [name: string, ctx: IAssetOpeningPayout][]
): Promise<void> => {
	for (const [name, ctx] of claims) {
		const claim = async (fundingProofs = ctx.fundingProofs): Promise<unknown> =>
			wallet.recoverOutput({ ...ctx, fundingProofs });
		const funding = {
			fundingTxid: ctx.update!.fundingTxid,
			fundingOutputIndex: ctx.update!.fundingOutputIndex,
			minimumDepth: ctx.candidate.minimumDepth,
			proofAttempt: ctx.candidate.channelId
		};
		assert.deepEqual(
			await handed(async () => {
				await claim();
				await damaged(store, bundle, () => claim());
			}),
			[bundle.text, ...damages(bundle.text)].map(() => funding),
			name
		);
		const other = Buffer.from(ctx.fundingProofs);
		other[other.length >> 1] ^= 1;
		assert.deepEqual(
			await handed(async () => {
				await assert.rejects(() => claim(other), { message: DIFFERS }, name);
				await damaged(store, bundle, (refusal) =>
					assert.rejects(() => claim(other), refusal, name)
				);
			}),
			[],
			name
		);
	}
};

/** Rewrites round `r`'s row `kind` as builds before #247 kept it, with its bundles in it. */
const inline = (store: Store, r: UpdateRound, kind: Kind): string => {
	const key = roundKey(r, kind);
	const row = JSON.parse(textOf(rowsOf(store)[key])) as {
		members: { fundingProofs: unknown }[];
	};
	const old = rowOf({
		...row,
		members: row.members.map((m, n) => ({
			...m,
			fundingProofs: bytes(r.members[n].fundingProofs)
		}))
	});
	setRow(store, key, old);
	return old;
};

const revocable = 'assetPayoutRevocationKey' in native.channel;

describe('the funding proof bundle of an asset update round (#247)', function () {
	this.timeout(120000);
	const worlds: UpdateWorld[] = [];
	const open = async (): Promise<UpdateWorld> => {
		const world = await openUpdateWorld(false, 5, {}, { single: true });
		worlds.push(world);
		return world;
	};
	before(function () {
		if (!revocable) return this.skip();
	});
	afterEach(() => {
		for (const world of worlds.splice(0))
			for (const wallet of world.wallets) wallet.close();
	});

	it('stands once for the channel and both rows of every round name it, so a payment keeps the same bytes whatever the bundle weighs', async () => {
		const weights: Record<string, number>[] = [];
		for (const size of [0, 40_000]) {
			const world = await open();
			const { devices: ds } = world;
			const channel = world.opened.attempt;
			if (size) for (const d of ds) grow(d.store, channel, size);
			const backups = ds.map((d) => assetLightningBackup(d.store));
			const weight: Record<string, number> = {};
			for (const state of [1, 2]) {
				const rounds = await runRound(world, spec(world, state));
				for (const [i, r] of rounds.entries()) {
					const bundle = bundleOf(ds[i].store, channel);
					const rows = rowsOf(ds[i].store);
					assert.deepEqual(
						Object.entries(rows).filter(([key]) =>
							key.startsWith(spliceNamespace + 'bundle/')
						),
						[[bundle.key, JSON.stringify(bundle.text)]]
					);
					for (const kind of ['peer-retained', 'retained'] as const)
						assert.deepEqual(
							unpack<{ members: { fundingProofs: unknown }[] }>(
								unbytes(JSON.parse(rows[roundKey(r, kind)]) as string)
							).members.map((m) => m.fundingProofs),
							[{ bundle: bundle.name }],
							kind
						);
					// Every other row of the round is free of it too.
					const at = spliceNamespace + `update/${channel}/${state}/`;
					for (const [key, value] of Object.entries(rows)) {
						if (!key.startsWith(at)) continue;
						assert.ok(!textOf(value).includes(bundle.text), key);
						weight[`${i} ${key}`] = value.length;
					}
					assert.equal(securedOf(ds[i].store, r).fundingProofs, bundle.text);
				}
			}
			weights.push(weight);
			// A backup carries no round and so no bundle.
			assert.deepEqual(
				ds.map((d) => assetLightningBackup(d.store)),
				backups
			);
		}
		assert.equal(Object.keys(weights[0]).length, 2 * 2 * 8);
		assert.deepEqual(weights[1], weights[0]);
	});

	it('missing or changed refuses every call of the next round and a splice before anything is signed, which go on once it is back, and no claim, which carries it', async () => {
		const world = await open();
		const { store, wallet: device, query } = world.devices[0];
		const wallet = world.wallets[0];
		const [old] = await runRound(world, spec(world, 1));
		const [last] = await runRound(world, spec(world, 2));
		const bundle = bundleOf(store, world.opened.attempt);
		let signed = 0;
		const sign = device.keys.signVirtualTx;
		device.keys.signVirtualTx = async (d): ReturnType<typeof sign> => {
			signed++;
			return sign.call(device.keys, d);
		};

		// The check tells its owner what is wrong, and the peer nothing of it.
		const errors: unknown[] = [];
		const heard = walletOver(device, store, (error) => errors.push(error));
		try {
			const check = (): void => heard.checkAssetUpdate(roundAt(world, 0, 3));
			await damaged(store, bundle, ({ message }) => {
				assert.throws(check, {
					message: 'Asset update check could not read this channel'
				});
				assert.equal((errors.pop() as Error).message, message);
			});
			check();
			assert.deepEqual(errors, []);
		} finally {
			heard.close();
		}

		// A splice over the last round reads that round's receipt first.
		const parent = {
			walletGeneration: 5 as const,
			oldOutpoint: query.oldOutpoint,
			stateNumber: 2n,
			priorDigest: digestAt(2)
		};
		const splice = async (): Promise<unknown> =>
			wallet.proposeSplice({
				...query,
				...parent,
				isInitiator: true,
				attempt: Buffer.alloc(32, 0x51),
				currentParent: () => parent
			});
		await damaged(store, bundle, (refusal) => assert.rejects(splice, refusal));

		const secured = securedOf(store, last);
		await claimsRead(wallet, store, bundle, [
			['this side of the newest round', claimOf(last, secured, 'local')],
			["the peer's of the newest round", claimOf(last, secured, 'remote')],
			[
				"the peer's of a revoked round",
				claimOf(old, securedOf(store, old), 'remote', true)
			]
		]);

		const refused: string[] = [];
		const [next] = await runRound(
			world,
			spec(world, 3),
			undefined,
			async (i, member, call) => {
				if (i) return;
				// The peer can publish what this device kept before it signed.
				const kept = roundAt(world, 0, 3);
				if (member === 'retainAssetUpdateViews')
					await claimsRead(wallet, store, bundle, [
						[
							"the peer's of a round not secured yet",
							claimOf(kept, peerOf(store, kept), 'remote')
						]
					]);
				const before = signed;
				await damaged(store, bundle, (refusal) =>
					assert.rejects(call, refusal, member)
				);
				assert.equal(signed, before, member);
				refused.push(member);
			}
		);
		assert.deepEqual(refused, [
			'signAssetUpdateViews',
			'signAssetUpdateHtlcs',
			'verifyAssetUpdateViews',
			'retainAssetUpdatePeerViews',
			'retainAssetUpdateViews'
		]);
		assert.equal(securedOf(store, next).fundingProofs, bundle.text);
	});

	it('is written with the first row that names it and never again, and a store that stops between the two keeps neither', async () => {
		const world = await open();
		const { store } = world.devices[0];
		const bundle = bundleOf(store, world.opened.attempt);
		const first = roundKey(roundAt(world, 0, 1), 'peer-retained');
		/** The rows of each transaction that put the bundle. */
		const written: string[][] = [];
		let stopAt = '';
		const transaction = store.transaction.bind(store);
		store.transaction = ((
			fn: (tx: lightning.LightningStoreTransaction) => unknown
		) => {
			const puts: string[] = [];
			const out = transaction((tx) =>
				fn({
					...tx,
					put: (key, value) => {
						if (key === stopAt) throw Error('the store stopped');
						puts.push(key);
						tx.put(key, value);
					}
				})
			);
			if (puts.includes(bundle.key)) written.push(puts);
			return out;
		}) as typeof store.transaction;
		for (const state of [1, 2])
			await runRound(
				world,
				spec(world, state),
				undefined,
				async (i, member, call) => {
					if (i || !member.startsWith('retain')) return;
					if (state === 1 && member === 'retainAssetUpdatePeerViews') {
						for (stopAt of [bundle.key, first]) {
							await assert.rejects(call, { message: 'the store stopped' });
							assert.equal(rowsOf(store)[bundle.key], undefined);
							assert.equal(rowsOf(store)[first], undefined);
						}
						stopAt = '';
						// Other bytes that already stand under its name.
						for (const [row, message] of damages(bundle.text).slice(1)) {
							setRow(store, bundle.key, row);
							await assert.rejects(call, { message });
							assert.equal(rowsOf(store)[first], undefined);
						}
						setRow(store, bundle.key, undefined);
						written.length = 0;
					}
					// The round makes the call a second time, as after a restart.
					await call();
				}
			);
		assert.deepEqual(written, [[bundle.key, first]]);
	});

	it('of a round an earlier build kept is read from its row, and the channel goes on from there', async () => {
		const world = await open();
		const { store } = world.devices[0];
		const bundle = bundleOf(store, world.opened.attempt);
		const [one] = await runRound(world, spec(world, 1));
		const receipt = JSON.stringify(securedOf(store, one));
		const old = (['peer-retained', 'retained'] as const).map((kind) =>
			inline(store, one, kind)
		);
		setRow(store, bundle.key, undefined);
		assert.equal(JSON.stringify(securedOf(store, one)), receipt);

		// The next round began on that build, which kept the peer's side. This
		// one makes that call again, then its own.
		let pending = '';
		let replay = (): Promise<unknown> => Promise.reject(Error('no call'));
		const [two] = await runRound(
			world,
			spec(world, 2),
			undefined,
			async (i, member, call) => {
				if (i) return;
				if (member === 'retainAssetUpdatePeerViews') replay = call;
				if (member !== 'retainAssetUpdateViews') return;
				const r = roundAt(world, 0, 2);
				const key = roundKey(r, 'peer-retained');
				pending = JSON.stringify(peerOf(store, r));
				const kept = inline(store, r, 'peer-retained');
				setRow(store, bundle.key, undefined);
				await replay();
				assert.equal(rowsOf(store)[key], kept);
				assert.equal(JSON.stringify(peerOf(store, r)), pending);
				// A row that is this round's in neither form.
				const changed = JSON.parse(textOf(kept)) as {
					members: { minimumDepth: number }[];
				};
				changed.members[0].minimumDepth++;
				setRow(store, key, rowOf(changed));
				await assert.rejects(replay, { message: CHANGED });
				assert.equal(rowsOf(store)[key], rowOf(changed));
				setRow(store, key, kept);
			}
		);
		const rows = rowsOf(store);
		assert.equal(rows[bundle.key], JSON.stringify(bundle.text));
		assert.deepEqual(
			unpack<{ members: { fundingProofs: unknown }[] }>(
				unbytes(JSON.parse(rows[roundKey(two, 'retained')]) as string)
			).members.map((m) => m.fundingProofs),
			[{ bundle: bundle.name }]
		);
		assert.equal(securedOf(store, two).fundingProofs, bundle.text);

		// The rounds after it leave the earlier build's rows as they were.
		await runRound(world, spec(world, 3));
		assert.deepEqual(
			(['peer-retained', 'retained'] as const).map(
				(kind) => rowsOf(store)[roundKey(one, kind)]
			),
			old
		);
		assert.equal(JSON.stringify(securedOf(store, one)), receipt);
	});

	it('still serves the claims on a round of the opening once the channel converted', async () => {
		const x = await staged({
			toAsset: false,
			takerRole: 'opener',
			attempt: 0xe7,
			secured: true
		});
		const rounds = x.w.rounds!;
		for (const p of [x.giver, x.taker]) {
			await confirm(x, p);
			const { store, ctx, wallet: device } = p.s;
			const r = ctx.isOpener ? rounds.opener : rounds.acceptor;
			const receipt = securedOf(store, r);
			const wallet = walletOver(device, store);
			try {
				await claimsRead(wallet, store, bundleOf(store, r.channelId), [
					['this side', claimOf(r, receipt, 'local')],
					["the peer's", claimOf(r, receipt, 'remote')],
					["the peer's, revoked", claimOf(r, receipt, 'remote', true)]
				]);
			} finally {
				wallet.close();
			}
		}
	});
});
