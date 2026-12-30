import { expect } from 'chai';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { createRequire } from 'module';
import path from 'path';
import { initEccLib, Transaction } from 'bitcoinjs-lib';
import {
	encoding,
	mssmt,
	proof,
	tapchannelmsg,
	tapfreighter,
	type lightning
} from 'doberge';
import { pub, secret } from '../../../tests/unit/dual_funding_fixtures';
import { inFormat, type JointFormat } from '../../../tests/unit/joint_format';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import {
	hex,
	unbytes,
	unhex,
	unpack,
	type DualFundingPolicy
} from '../src/lightning-dual-funding-data';
import { loadWalletSpliceExits } from '../src/lightning-dual-splice-exits';
import {
	loadWalletPeerUpdateReceipt,
	loadWalletUpdateReceipt
} from '../src/lightning-dual-update';
import type {
	IAssetConversionExitReceipt,
	IAssetOpeningPayout,
	IOpeningCandidate,
	WalletFundingHop
} from '../src/lightning-engine';
import type {
	AssetLightningStartOptions,
	AssetLightningWallet
} from '../src/lightning-service';
import {
	confirm,
	display,
	partKey,
	retract,
	staged,
	type Chain,
	type Staged
} from './lightning-conversion-staging';
import {
	adoptedSplice,
	exitViews,
	openChannel
} from './lightning-conversion-world';
import {
	clearPayoutRows,
	plainClaim
} from './lightning-dual-htlc-recovery-fixture';
import { exerciseUpdate } from './lightning-dual-update-world';

// Run alone on an engine resolved outside the checkout, nothing else would
// give this bitcoinjs-lib its curve.
initEccLib(ecc);

/*
 * What is claimed from a commitment on the chain goes by the transition proof
 * format of that commitment, whatever its channel's other fundings have and
 * whatever the wallet makes now. Every case begins with a channel of the
 * older format whose two wallets have been updated since, so that the
 * splices and conversions they made of it are of the newer one.
 */

const { V0, V1 } = mssmt.BranchVersion;
/** A height that no test's chain gets to. */
const FAR = 1_000_000;

type Tree = mssmt.BranchVersion;
type Claim = Omit<IAssetOpeningPayout, 'candidate' | 'feeRate' | 'signSweep'>;
/** One side of a channel, with what it claims by. */
interface Claimant {
	name: string;
	/** 0 the channel's opener. */
	me: 0 | 1;
	wallet: AssetLightningWallet;
	store: lightning.LightningStore;
	channelId: string;
	/** The channel's opening, as the engine names it in every claim. */
	candidate: IOpeningCandidate;
}

/**
 * What `run` answers, and the version of the split trees that each second
 * transaction of an HTLC and each sweep in it asks the core for. Neither
 * divides its units, so its bytes do not say.
 */
const askedOf = async <V>(
	run: () => Promise<V>
): Promise<{ value: V; asked: Tree[] }> => {
	const load = createRequire(__filename);
	const core = path.join(path.dirname(load.resolve('doberge')), 'tapchannel');
	const asked: Tree[] = [];
	const undo = (
		[
			['sweep.js', 'prepareAssetSweep'],
			['second-level.js', 'prepareSecondLevelHtlc']
		] as const
	).map(([file, name]) => {
		const module = load(path.join(core, file)) as Record<
			string,
			(request: { splitTree: Tree }) => unknown
		>;
		const prepare = module[name];
		module[name] = (request): unknown => {
			asked.push(request.splitTree);
			return prepare(request);
		};
		return (): void => {
			module[name] = prepare;
		};
	});
	try {
		return { value: await run(), asked };
	} finally {
		for (const back of undo) back();
	}
};

/**
 * `c`'s commitment goes on the chain of `env`, `s` claims from it, and the
 * claim's units come home to its wallet. The network's newer format is
 * required from `height`, or from the commitment's own block (`at`).
 */
const claimed = async (
	env: Chain,
	s: Claimant,
	c: Claim,
	height: number | 'at'
): Promise<{ asked: Tree[]; units: string; refused?: string }> => {
	const parent = proof.decodeTx(c.parent.toBuffer());
	await env.wallet.broadcast(parent);
	const { height: mined } = await env.chain.waitForConfirmation(parent, 1);
	const { stores, keys } = s.wallet;
	const chain = Object.assign(Object.create(s.wallet.chain), {
		isAnchorUnspent: async (
			op: { hash: Buffer; index: number },
			script: Buffer
		): Promise<boolean> =>
			!op.hash.equals(c.parent.getHash()) ||
			c.parent.outs[op.index].script.equals(script)
	}) as AssetLightningWallet['chain'];
	const empty = tapfreighter.memoryFreighterStores();
	const wallet = {
		...s.wallet,
		chain,
		freighter: new tapfreighter.Freighter({
			keyRing: keys,
			signer: keys,
			wallet: s.wallet.anchor,
			chain,
			stores: {
				...stores,
				parcels: stores.parcels ?? empty.parcels,
				receives: stores.receives ?? empty.receives
			},
			network: 'regtest',
			splitTreeActivationHeight: height === 'at' ? mined : height
		} as tapfreighter.FreighterConfig)
	} as AssetLightningWallet;
	const w = new DualFundingWallet(
		wallet,
		s.store,
		{} as DualFundingPolicy,
		{} as AssetLightningStartOptions
	);
	try {
		const { value: payout, asked } = await askedOf(() =>
			w.recoverOutput({
				...c,
				candidate: s.candidate,
				feeRate: 1,
				signSweep: () => [Buffer.alloc(64)]
			})
		);
		if (!payout) throw Error('nothing was claimed');
		const at = [s.channelId, c.parent.getId(), c.outputIndex] as const;
		const sweep = proof.decodeTx(payout.toBuffer());
		await env.wallet.broadcast(sweep);
		await env.chain.waitForConfirmation(sweep, 1);
		const receipt = w.outputRecoveryReceipt(...at, payout);
		if (!receipt) throw Error('the claim left no receipt');
		await w.restoreOutputReceipt(...at, payout, receipt);
		const home = (await stores.assets.listAssets()).filter(
			(r) => r.anchorOutPoint === payout.getId() + ':0'
		);
		expect(home, 'one record at home').to.have.length(1);
		expect(!!home[0].spentExternally).to.equal(false);
		expect(payout.outs[0].value).to.be.greaterThan(0);
		return { asked, units: home[0].amount, refused: home[0].refused };
	} finally {
		w.close();
	}
};

/** The key that takes the units of a revoked balance output from its holder. */
const remedyKey = (
	holder: number,
	channelId: string,
	funding: string,
	state: string,
	assetId: string
): Buffer => {
	const [txid, vout] = funding.split(':');
	const index = Buffer.alloc(4),
		height = Buffer.alloc(8);
	index.writeUInt32BE(Number(vout));
	height.writeBigUInt64BE(BigInt(state));
	return Buffer.from(
		ecc.privateAdd(
			secret(53 + holder),
			encoding.taggedHash(
				'Beignet/AssetPayoutRevocation/v1',
				Buffer.concat([
					pub(53 + holder),
					unhex(channelId),
					unhex(txid),
					index,
					height,
					unhex(assetId)
				])
			)
		)!
	);
};
type Kind = 'own' | 'theirs' | 'revoked';
/** A claim of `s` from the commitment of `exitProofs` at `state` over `funding`. */
const claimOf = (
	s: Claimant,
	kind: Kind,
	o: {
		funding: string;
		fundingProofs: Buffer;
		exitProofs: Buffer;
		state: string;
		commitment?: string;
		/** The holder's own, where it is not of the opened channel's first commitments. */
		revocationPubkey?: Buffer;
	},
	over: Partial<Claim> = {}
): Claim => {
	const decoded = tapchannelmsg.decodeCommitment(o.exitProofs);
	// Each output's units are listed by whose commitment it is.
	const units = kind === 'theirs' ? decoded.remoteAssets : decoded.localAssets;
	const { proof: last } = units[0];
	const holder = kind === 'own' ? s.me : 1 - s.me;
	const [fundingTxid, index] = o.funding.split(':');
	return {
		walletGeneration: 5,
		fundingLineage: [],
		virtualPayout: {
			channelId: s.channelId,
			fundingTxid,
			fundingOutputIndex: Number(index),
			stateNumber: o.state,
			revocationPubkey: o.revocationPubkey ?? pub(53 + holder)
		},
		...(kind === 'revoked' && {
			revocation: {
				signVirtual: (assetId: string, digest: Buffer): Buffer =>
					Buffer.from(
						ecc.signSchnorr(
							digest,
							remedyKey(holder, s.channelId, o.funding, o.state, assetId)
						)
					)
			}
		}),
		fundingProofs: o.fundingProofs,
		exitProofs: o.exitProofs,
		holder: kind === 'own' ? 'local' : 'remote',
		parent: o.commitment
			? Transaction.fromHex(o.commitment)
			: Transaction.fromBuffer(proof.encodeTx(last.anchorTx)),
		outputIndex: last.inclusionProof.outputIndex,
		delay: { own: 12, theirs: 1, revoked: 0 }[kind],
		...over
	};
};

/** One edge of a funding's descent, its outpoints as `txid:index`. */
const lineage = (
	parent: string,
	funding: string,
	fundingTxHex: string
): WalletFundingHop => {
	const [parentTxid, p] = parent.split(':');
	const [fundingTxid, f] = funding.split(':');
	return {
		parentTxid,
		parentOutputIndex: Number(p),
		fundingTxid,
		fundingOutputIndex: Number(f),
		fundingTxHex
	};
};

/** The opening of the channel that `store` holds: its funding, proofs and first commitments. */
const openingOf = (
	store: lightning.LightningStore,
	channelId: string
): {
	funding: string;
	tx: string;
	index: number;
	depth: number;
	fundingProofs: Buffer;
	exits: Record<'local' | 'remote', { proofs: string }>;
} => {
	const at = 'dual-opening/v1/';
	const row = <V>(key: string): V =>
		unpack<V>(
			unbytes(
				JSON.parse(store.transaction((tx) => tx.get(at + key))!) as string
			)
		);
	const id = hex(
		unbytes(
			JSON.parse(
				store.transaction((tx) => tx.get(at + 'channel/' + channelId))!
			) as string
		)
	);
	const final = row<{
		transaction: string;
		proofs: string;
		fundingIndex: number;
		minimumDepth: number;
	}>('final/' + id);
	const tx = Transaction.fromBuffer(unbytes(final.transaction));
	return {
		funding: tx.getId() + ':' + final.fundingIndex,
		tx: tx.toHex(),
		index: final.fundingIndex,
		depth: final.minimumDepth,
		fundingProofs: unbytes(final.proofs),
		exits: row('exits/' + id)
	};
};
const claimantOf = (
	me: 0 | 1,
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	channelId: string
): Claimant => {
	const o = openingOf(store, channelId);
	return {
		name: me === 0 ? 'the opener' : 'the acceptor',
		me,
		wallet,
		store,
		channelId,
		candidate: {
			channelId,
			fundingTxHex: o.tx,
			fundingOutputIndex: o.index,
			isInitiator: me === 0,
			minimumDepth: o.depth,
			inputs: []
		}
	};
};
/** The units each side had when the channel opened, and the older format's mark on units past the height. */
const OPENED = ['410', '250'];
const OLD = 'old-format';

describe('a claim has the format of the commitment that it claims from', function () {
	this.timeout(60000);
	before(function () {
		// The engine that the package is pinned to has no such channels.
		if (!('assetPayoutRevocationKey' in native.channel)) this.skip();
	});

	/** A conversion to bitcoin of the opened channel, by its two sides. */
	const toBitcoin = async (
		attempt: number,
		secured: boolean
	): Promise<{ x: Staged; sides: Claimant[] }> => {
		const x = await staged({
			toAsset: false,
			takerRole: 'opener',
			attempt,
			secured
		});
		return {
			x,
			sides: [x.taker, x.giver].map((p, i) =>
				claimantOf(i as 0 | 1, p.s.wallet, p.s.store, p.s.ctx.channelId)
			)
		};
	};

	for (const height of [FAR, 'at'] as const) {
		const past = height === 'at';
		const when = past ? 'past the height' : 'before the height';

		it(`${when}: a revoked commitment from before a conversion, which left the chain, gives each side all its units by its own format`, () =>
			inFormat('updated', async () => {
				const { x, sides } = await toBitcoin(past ? 0xc2 : 0xc1, true);
				for (const p of [x.taker, x.giver]) {
					await confirm(x, p);
					await retract(x, p);
				}
				for (const s of sides) {
					const o = openingOf(s.store, s.channelId);
					const theirs = unhex(o.exits.remote.proofs);
					for (const [kind, units] of [
						['revoked', OPENED[1 - s.me]],
						['theirs', OPENED[s.me]]
					] as const) {
						const got = await claimed(
							x.env,
							s,
							claimOf(s, kind, { ...o, exitProofs: theirs, state: '0' }),
							height
						);
						expect(got, `${s.name} ${kind}`).to.deep.equal({
							asked: [V0],
							units,
							refused: past ? OLD : undefined
						});
					}
				}
			}));

		it(`${when}: a commitment on the parent of a splice that was taken back goes by the parent's format, and one on the splice by the splice's`, () =>
			inFormat('updated', async () => {
				const channel = await openChannel();
				const { devices, parent } = await adoptedSplice(channel);
				const splice = {
					finalDigest: '55'.repeat(32),
					fundingTxid: display(proof.txid(parent.tx)),
					fundingOutputIndex: parent.index
				};
				const { env, attempt: channelId } = channel;
				const block = await env.chain.waitForConfirmation(parent.tx, 1);
				const seen = {
					...splice,
					channelId,
					blockHash: display(proof.blockHash(block.header)),
					blockHeight: block.height
				};
				const lock = {
					...seen,
					localBlockHash: seen.blockHash,
					peerFundingTxid: seen.fundingTxid,
					adopted: true,
					needsReconciliation: true
				};
				for (const [me, d] of devices.entries()) {
					const w = new DualFundingWallet(
						d.wallet,
						d.store,
						{} as DualFundingPolicy,
						{} as AssetLightningStartOptions
					);
					await w.retractSpliceFunding({ ...seen, currentLock: () => lock });
					w.close();
					const s = claimantOf(me as 0 | 1, d.wallet, d.store, channelId);
					const receipt = loadWalletSpliceExits(
						d.store,
						channelId,
						splice.finalDigest
					);
					for (const generation of ['parent', 'candidate'] as const)
						for (const kind of ['own', 'theirs'] as const) {
							const b = receipt[generation];
							const own = kind === 'own';
							const funding = b.fundingTxid + ':' + b.outputIndex;
							const got = await claimed(
								env,
								s,
								claimOf(
									s,
									kind,
									{
										funding,
										fundingProofs: unhex(b.fundingProofs),
										exitProofs: unhex(own ? b.localProofs : b.remoteProofs),
										state: receipt.stateNumber,
										commitment: own ? b.localCommitment : b.remoteCommitment
									},
									{
										splice: {
											...splice,
											stateNumber: receipt.stateNumber,
											generation,
											fundingTxid: b.fundingTxid,
											fundingOutputIndex: b.outputIndex
										},
										...(generation === 'candidate' && {
											fundingLineage: [
												lineage(
													openingOf(d.store, channelId).funding,
													funding,
													b.funding.fundingTxHex
												)
											]
										})
									}
								),
								height
							);
							const old = generation === 'parent';
							expect(got, `${s.name} ${generation} ${kind}`).to.deep.equal({
								asked: [old ? V0 : V1],
								units: OPENED[me],
								refused: past && old ? OLD : undefined
							});
						}
				}
			}));

		it(`${when}: a force close that cuts a conversion in two gives each side all its units by the format of the commitment that it finds`, () =>
			inFormat('updated', async () => {
				// To bitcoin: the channel's last commitments of before, one round
				// above its first.
				const { x, sides } = await toBitcoin(past ? 0xc4 : 0xc3, true);
				for (const s of sides) {
					const o = openingOf(s.store, s.channelId);
					const round = [x.w.rounds!.opener, x.w.rounds!.acceptor][s.me];
					const state = String(round.stateNumber);
					const at = [
						s.store,
						s.channelId,
						hex(round.digest),
						state,
						o.funding,
						o.fundingProofs
					] as const;
					const mine = loadWalletUpdateReceipt(...at);
					const peers = loadWalletPeerUpdateReceipt(...at);
					for (const [kind, exitProofs, commitment] of [
						['own', mine.localProofs, mine.localCommitment],
						['theirs', peers.remoteProofs, peers.remoteCommitment]
					] as const) {
						const [fundingTxid, index] = o.funding.split(':');
						const got = await claimed(
							x.env,
							s,
							claimOf(
								s,
								kind,
								{
									...o,
									exitProofs: unhex(exitProofs),
									state,
									commitment,
									revocationPubkey: round.members[0].local.keys.revocationPubkey
								},
								{
									update: {
										roundDigest: hex(round.digest),
										stateNumber: state,
										fundingTxid,
										fundingOutputIndex: Number(index)
									}
								}
							),
							height
						);
						expect(got, `${s.name} ${kind}`).to.deep.equal({
							asked: [V0],
							units: OPENED[s.me],
							refused: past ? OLD : undefined
						});
					}
				}
				// To the asset: the first commitments on the conversion itself.
				const y = await staged({
					toAsset: true,
					takerRole: 'opener',
					room: 10n,
					attempt: past ? 0xc6 : 0xc5
				});
				const { units } = y.w.terms.firstCommitment;
				for (const p of [y.taker, y.giver]) {
					const rows = p.s.conversionRows();
					const exits = JSON.parse(
						rows[partKey(y.w, 'exits')]
					) as IAssetConversionExitReceipt;
					const b = exits.candidate;
					if (!('localProofs' in b)) throw Error('no units on the conversion');
					const funding = b.fundingTxid + ':' + b.outputIndex;
					const views = exitViews(y.w, p.s, y.f);
					const s: Claimant = {
						name: p === y.taker ? 'the taker' : 'the giver',
						me: p === y.taker ? 0 : 1,
						wallet: p.s.wallet,
						store: p.s.store,
						channelId: p.s.ctx.channelId,
						candidate: {
							channelId: p.s.ctx.channelId,
							// Opened plain, by a transaction that no host here saw.
							fundingTxHex: Transaction.fromBuffer(
								proof.encodeTx(y.w.parent.tx)
							).toHex(),
							fundingOutputIndex: y.w.parent.index,
							isInitiator: p.s.ctx.isOpener,
							minimumDepth: 3,
							inputs: []
						}
					};
					for (const kind of ['own', 'theirs'] as const) {
						const own = kind === 'own';
						const got = await claimed(
							y.env,
							s,
							claimOf(
								s,
								kind,
								{
									funding,
									fundingProofs: unhex(b.fundingProofs),
									exitProofs: unhex(own ? b.localProofs : b.remoteProofs),
									state: exits.stateNumber,
									commitment: own ? b.localCommitment : b.remoteCommitment,
									revocationPubkey: views.candidate.local.keys.revocationPubkey
								},
								{
									splice: {
										finalDigest: exits.finalDigest,
										stateNumber: exits.stateNumber,
										generation: 'candidate',
										fundingTxid: b.fundingTxid,
										fundingOutputIndex: b.outputIndex
									},
									fundingLineage: [
										lineage(
											exits.parent.fundingTxid + ':' + exits.parent.outputIndex,
											funding,
											b.funding.fundingTxHex
										)
									]
								}
							),
							height
						);
						expect(got, `${s.name} ${kind}`).to.deep.equal({
							asked: [V1],
							units: units![0][p.s.ctx.isOpener ? 'opener' : 'acceptor'],
							refused: undefined
						});
					}
				}
			}));

		const htlcAsks = async (
			test: Mocha.Context,
			format: JointFormat
		): Promise<Tree[] | undefined> => {
			let asked: Tree[] | undefined;
			await inFormat(format, () =>
				exerciseUpdate.call(test, false, 0, async (w): Promise<void> => {
					const { ctx } = plainClaim(w);
					const mined = await w.wallet.chain.txBlockHeight(
						ctx.commitment.getHash()
					);
					const { freighter } = w.wallet;
					const service = new DualFundingWallet(
						{
							...w.wallet,
							freighter: Object.assign(Object.create(freighter), {
								verifierContext: () => ({
									...freighter.verifierContext(),
									splitTreeActivationHeight: past ? mined : FAR
								})
							})
						} as AssetLightningWallet,
						w.store,
						{} as DualFundingPolicy,
						{} as AssetLightningStartOptions
					);
					try {
						const got = await askedOf(() => service.recoverHtlc(ctx));
						expect(got.value).to.be.instanceOf(Transaction);
						asked = got.asked;
					} finally {
						service.close();
						clearPayoutRows(w);
					}
				})
			);
			return asked;
		};
		it(`${when}: an HTLC's units go by the format of the commitment that holds them, through both of its transactions`, async function () {
			expect(await htlcAsks(this, 'updated')).to.deep.equal([V0, V0]);
			expect(await htlcAsks(this, 'newer')).to.deep.equal([V1, V1]);
		});
	}
});
