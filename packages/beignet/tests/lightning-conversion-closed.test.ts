import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import * as native from 'beignet/lightning';
import { proof, tapgarden, type TapError } from 'doberge';
import { formatHeight, peerFormat } from '../../../tests/unit/joint_format';
import { createAssetLightningHost, lightningStore } from '../src/lightning';
import {
	CLOSED_SETTLE,
	closedConversionCue,
	closedConversionOutputs,
	settleClosedConversions
} from '../src/lightning-conversion-closed';
import type { ConversionOutcome } from '../src/lightning-conversion-outcome';
import type { ConversionLocalPlan } from '../src/lightning-conversion-propose';
import { dualRecoveryPrefix } from '../src/lightning-dual-backup';
import { DualConversionHost } from '../src/lightning-dual-conversion';
import {
	conversionAttemptKey,
	conversionLocalKey,
	conversionNamespace
} from '../src/lightning-dual-conversion-store';
import { hex, unbytes, unpack } from '../src/lightning-dual-funding-data';
import type {
	ConversionChannelInfo,
	IAssetConversionCancel,
	IAssetNode
} from '../src/lightning-engine';
import {
	closeSays,
	confirm,
	display,
	freighterOf,
	fundingArgs,
	retract,
	staged,
	verify,
	type Party,
	type Staged
} from './lightning-conversion-staging';
import { fakeFunding } from './lightning-conversion-world';
import { proving } from './chain-proofs';
import { SILENCE, withoutAnswer } from './chain-silence';
import {
	engineStatesItsOwnContract,
	fakeBackend,
	fakeNode,
	fakeWallet,
	withAssetEngine
} from './lightning-fakes';
import { dualConversionHost, jointRecord } from './lightning-joint-hosts';

/*
 * A released conversion whose candidate confirms and whose channel is then
 * closed on the candidate's own branch before the lock (#240's sibling).
 * The engine keeps that release and never confirms or reverts it, so each
 * host settles its own part from `resume()`, cued by the listing's close
 * and proven by its own chain reads: the candidate buried at the larger of
 * the lock depth and six, its funding output spent. Over T4a2's chain
 * staging (two hosts signed, the candidate mined at its lock depth): the
 * giver to an asset and to bitcoin, the taker, a restart and a repeat, a
 * reorganisation before the depth and a moved block after it, the
 * funding's records, and the members refused after the end (CL1 to CL8).
 * CL10: of a finished conversion whose block left the chain, on a channel
 * closed while the engine held it for that, the pass keeps the block alone.
 */

const R = 'ERR_BEIGNET_LN_CONVERSION_REFUSED';
const T = {
	closed: 'Asset conversion attempt ended by a close of its candidate',
	conflicts: 'Asset conversion funding receipt conflicts with wallet inventory',
	depth: 'Asset conversion funding is not confirmed at its depth',
	storage: 'Wallet needs atomic conversion receipt storage',
	ended: 'the process ended',
	wallet:
		"Asset conversion cancel needs the wallet's coins, reservations and sparse signing"
};
/** Revocable payouts and a generation 5 parent need the engine's payout revocation keys. */
const revocable = (): boolean => 'assetPayoutRevocationKey' in native.channel;
const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));
const textOf = (e: unknown): string =>
	(e as Error).message.replace(/^ERR_[A-Z_]+: /, '');
const refused = (text: string): string => `${R} ${text}`;
/** The code and text of a refusal, or 'answered'. */
const outcome = async (call: () => Promise<unknown>): Promise<string> => {
	try {
		await call();
	} catch (error) {
		return `${(error as TapError).code ?? 'Error'} ${textOf(error)}`;
	}
	return 'answered';
};
const key = (
	r: Pick<
		tapgarden.OwnedAssetRecord,
		'assetId' | 'scriptKey' | 'anchorOutPoint'
	>
): string => r.assetId + ':' + r.scriptKey + ':' + r.anchorOutPoint;
const byKey = (
	records: readonly tapgarden.OwnedAssetRecord[]
): Map<string, tapgarden.OwnedAssetRecord> =>
	new Map(records.map((r) => [key(r), r]));
const assetsOf = async (p: Party): Promise<tapgarden.OwnedAssetRecord[]> =>
	JSON.parse(JSON.stringify(await p.s.wallet.stores.assets.listAssets()));
const closedKey = (x: Staged): string =>
	conversionNamespace + 'closed/' + x.digest;
const tagOf = (x: Staged): string => 'dual-conversion/' + hex(x.w.attempt);
const cancelTagOf = (x: Staged): string =>
	'dual-conversion-cancel/' + hex(x.w.attempt);

/** The pass's row, as the store keeps it. */
interface ClosedRow {
	version: number;
	block?: { height: number; header: string };
	imports: tapgarden.OwnedAssetRecord[];
	spends: tapgarden.OwnedAssetRecord[];
}
const closedOf = (x: Staged, p: Party): ClosedRow | undefined => {
	const raw = p.s.conversionRows()[closedKey(x)];
	return raw === undefined ? undefined : JSON.parse(raw);
};
const localOf = (x: Staged, p: Party): ConversionLocalPlan =>
	unpack<ConversionLocalPlan>(
		unbytes(p.s.conversionRows()[conversionLocalKey(hex(x.w.attempt))])
	);

/** A side's conversion rows, asset records and frozen coins. */
interface Snapshot {
	rows: Record<string, string>;
	assets: tapgarden.OwnedAssetRecord[];
	frozen: [string, string][];
}
const snapshot = async (p: Party): Promise<Snapshot> => ({
	rows: p.s.conversionRows(),
	assets: await assetsOf(p),
	frozen: [...p.s.funding.frozen].sort()
});

/** The block the stored file of `r` names last, display order. */
const fileBlock = async (
	p: Party,
	r: tapgarden.OwnedAssetRecord
): Promise<{ hash: string; height: number }> => {
	const file = await p.s.wallet.stores.proofs.getProofFile(
		r.assetId,
		r.scriptKey,
		r.anchorOutPoint
	);
	const tip = proof.fileLastProof(proof.decodeFile(file!));
	return {
		hash: display(proof.blockHash(tip.blockHeader)),
		height: tip.blockHeight
	};
};
/** The candidate's block on the shared chain now, display order. */
const blockOf = async (
	x: Staged
): Promise<{ hash: string; height: number }> => {
	const b = await x.env.chain.waitForConfirmation(x.tx, 1);
	return { hash: display(proof.blockHash(b.header)), height: b.height };
};
/** The larger of the lock depth and six blocks. */
const depthOf = (x: Staged): number => Math.max(x.depth, 6);
/** Mines until the candidate is `depth` deep. */
const bury = async (x: Staged, depth = depthOf(x)): Promise<void> => {
	const height = await x.env.chain.txBlockHeight(proof.txid(x.tx));
	const tip = await x.env.chain.currentHeight();
	if (tip - height + 1 < depth) x.env.chain.mine(height + depth - 1 - tip);
};

type Spend = { transaction: proof.MsgTx; height: number };
/** A close: what spends the candidate's funding output. */
const closingOf = (x: Staged): proof.MsgTx => ({
	...x.tx,
	txIn: [
		{
			prevOut: { hash: proof.txid(x.tx), index: x.index },
			signatureScript: Buffer.alloc(0),
			witness: [],
			sequence: 0
		}
	]
});
/**
 * The channel closed on the candidate's branch: at both sides the
 * candidate's funding output reads spent while `on`, every other output as
 * before. Each read is still counted. Where blocks are proved the close is
 * proved in one.
 */
const closeOnCandidate = (x: Staged): { on: boolean } => {
	const close = { on: true };
	const id = proof.txid(x.tx);
	const closing = closingOf(x);
	for (const p of [x.giver, x.taker]) {
		const chain = p.s.wallet.chain;
		if (chain.provenBlocks) {
			const { confirmed } = chain;
			chain.spender = async (): Promise<Spend> => ({
				transaction: closing,
				height: 1
			});
			chain.confirmed = (
				tx,
				depth
			): ReturnType<NonNullable<typeof confirmed>> =>
				confirmed!(tx === closing ? x.tx : tx, depth);
		}
		const was = chain.isAnchorUnspent.bind(chain);
		chain.isAnchorUnspent = async (op, script): Promise<boolean> => {
			const unspent = await was(op, script);
			return close.on && op.hash.equals(id) && op.index === x.index
				? false
				: unspent;
		};
	}
	return close;
};

/** The pass of `host` for the attempts `cued`, by default this world's, raced against ten seconds. */
const close = async (
	x: Staged,
	p: Party,
	cued: readonly string[] = [hex(x.w.attempt)],
	host: DualConversionHost = p.s.host
): Promise<void> => {
	let late = false;
	await Promise.race([
		host.closedPass(cued),
		sleep(10_000).then(() => {
			late = true;
		})
	]);
	expect(late, 'the closed pass did not resolve').to.equal(false);
};

/** The next process's host over `p`'s store, attached to its wallet: what it says goes to `errors`. */
const nextProcess = async (
	p: Party
): Promise<{ host: DualConversionHost; errors: unknown[] }> => {
	const errors: unknown[] = [];
	const host = dualConversionHost(
		p.s.store,
		{ feerateMarginPerKw: 250 },
		(error) => errors.push(error)
	);
	const node = {
		listChannels: (): unknown[] => [],
		getAuxiliaryChannelInfo: (): undefined => undefined,
		getPeerCustomRecords: peerFormat
	} as unknown as IAssetNode;
	host.link({ quotes: p.s.book, node: () => node, now: () => p.s.clock.now });
	await host.attach(p.s.wallet);
	return { host, errors };
};

/**
 * A second signed record in `p`'s store, of no attempt any cue names: the
 * record and its `final` part copied under another id and final digest,
 * with no other part, so a pass that took it would say so.
 */
const plantOther = (x: Staged, p: Party): void => {
	const rows = p.s.conversionRows();
	const at = conversionAttemptKey(hex(x.w.attempt));
	const other = conversionAttemptKey('cd'.repeat(32));
	const record = JSON.parse(rows[at]) as Record<string, unknown>;
	p.s.store.transaction((tx) => {
		tx.put(
			other,
			JSON.stringify({
				...record,
				attempt: 'cd'.repeat(32),
				finalDigest: 'ce'.repeat(32)
			})
		);
		tx.put(other + '/final', rows[at + '/final']);
	});
};

/** How many times `run` lists the signed records' keys at `p`. */
const recordScans = async (
	p: Party,
	run: () => Promise<void>
): Promise<number> => {
	interface Tx {
		get(k: string): string | undefined;
		put(k: string, value: string): void;
		remove(k: string): void;
		keys(prefix: string): string[];
	}
	const store = p.s.store as unknown as {
		transaction<V>(f: (tx: Tx) => V): V;
	};
	const original = store.transaction;
	let scans = 0;
	store.transaction = <V>(f: (tx: Tx) => V): V =>
		original.call(store, (tx: Tx) =>
			f({
				get: (k) => tx.get(k),
				put: (k, value) => tx.put(k, value),
				remove: (k) => tx.remove(k),
				keys: (prefix) => {
					if (prefix === conversionNamespace + 'attempt/') scans++;
					return tx.keys(prefix);
				}
			})
		) as V;
	try {
		await run();
	} finally {
		store.transaction = original;
	}
	return scans;
};

/** A pass at `p` that changes nothing: no transition, no row, no record, no frozen coin. */
const changesNothing = async (
	x: Staged,
	p: Party,
	pass: () => Promise<void> = (): Promise<void> => close(x, p)
): Promise<void> => {
	const before = await snapshot(p);
	const transitions = p.transitions.length;
	await pass();
	expect(p.transitions).to.have.length(transitions);
	expect(await snapshot(p)).to.deep.equal(before);
};

/**
 * Each part of `p`'s settle, read together so that one failure names them
 * all: its selected records spent, a record of its own live on the
 * candidate (the giver's change or withdrawals), nothing reserved under
 * either tag, and its record ended by the row.
 */
const parts = async (x: Staged, p: Party): Promise<Record<string, unknown>> => {
	const now = byKey(await assetsOf(p));
	return {
		selectedSpent: localOf(x, p).selected.every(
			(r) => now.get(key(r))?.spent === true
		),
		ownedOnCandidate: [...now.values()].some(
			(r) =>
				r.anchorOutPoint.startsWith(x.txid + ':') &&
				!r.watchOnly &&
				!r.spent &&
				!r.spentExternally
		),
		reserved: await p.s.reserved(),
		ended: closedOf(x, p) !== undefined
	};
};
/** What `parts` reads once `p` settled: a giver owns a record on the candidate, a taker none. */
const settledParts = (x: Staged, p: Party): Record<string, unknown> => ({
	selectedSpent: true,
	ownedOnCandidate: p === x.giver,
	reserved: { coins: [], units: [] },
	ended: true
});

/**
 * `p` ended at `at`: its row names the block by height and header, with
 * exactly the records it imported, each live with its file at the block;
 * nothing reserved under either tag; nothing at the candidate's funding
 * output (the close's to claim); the pass said once since `said`.
 */
const endedAt = async (
	x: Staged,
	p: Party,
	at: { hash: string; height: number },
	said: number
): Promise<ClosedRow> => {
	expect(await parts(x, p), 'the settle').to.deep.equal(settledParts(x, p));
	const row = closedOf(x, p)!;
	expect(row, 'the row').not.to.equal(undefined);
	expect(row.version).to.equal(1);
	expect(row.block!.height).to.equal(at.height);
	expect(
		display(
			proof.blockHash(
				proof.decodeBlockHeader(Buffer.from(row.block!.header, 'hex'))
			)
		)
	).to.equal(at.hash);
	const now = byKey(await assetsOf(p));
	for (const r of row.imports) {
		expect(r.watchOnly).to.equal(false);
		const held = now.get(key(r))!;
		expect(held.spent, 'live').not.to.equal(true);
		expect(held.spentExternally, 'live').not.to.equal(true);
		expect(held.reservedBy).to.equal(undefined);
		expect(held.asset).to.equal(r.asset);
		expect(await fileBlock(p, r)).to.deep.equal(at);
	}
	expect(
		[...now.values()].filter(
			(r) => r.anchorOutPoint === x.txid + ':' + x.index
		),
		"the funding's records are the close's"
	).to.deep.equal([]);
	expect(await p.s.reserved()).to.deep.equal({ coins: [], units: [] });
	const reports = p.s.errors.slice(said) as TapError[];
	expect(reports.map(textOf)).to.deep.equal([T.closed]);
	expect(reports[0].code).to.equal(R);
	expect(reports[0].details).to.deep.equal({
		finalDigest: x.digest,
		attempt: hex(x.w.attempt),
		channelId: p.s.ctx.channelId,
		blockHash: at.hash,
		blockHeight: at.height
	});
	return row;
};

/** The parent's joint records at `p`. */
const jointOf = async (p: Party): Promise<tapgarden.OwnedAssetRecord[]> =>
	(await assetsOf(p)).filter(
		(r) =>
			r.anchorOutPoint ===
			p.s.ctx.parent.txid + ':' + p.s.ctx.parent.outputIndex
	);

/** The engine's cancel context for the giver of `x`, at 1,000 sat/kw by the operator. */
const cancelContext = (x: Staged): IAssetConversionCancel => {
	const a = fundingArgs(x.w, x.f, x.w.giver);
	const unsigned = Transaction.fromBuffer(a.unsigned.toBuffer());
	return {
		channelId: x.giver.s.ctx.channelId,
		peer: x.giver.s.ctx.peer,
		attempt: Buffer.from(x.w.attempt),
		direction: x.w.toAsset ? 'to-asset' : 'to-bitcoin',
		finalDigest: x.digest,
		candidateTxid: unsigned.getId(),
		unsigned,
		inputs: a.indices.map((n) => ({
			inputIndex: n,
			txid: display(unsigned.ins[n].hash),
			vout: unsigned.ins[n].index,
			script: Buffer.from(a.prevouts.scripts[n]),
			value: a.prevouts.values[n]
		})),
		candidateFeeSats:
			a.prevouts.values.reduce((n, v) => n + v, 0n) -
			unsigned.outs.reduce((n, o) => n + BigInt(o.value), 0n),
		feeratePerKw: 1_000,
		cause: 'operator'
	};
};

describe("a released conversion whose channel closes on its candidate before the lock (#240's sibling)", function () {
	this.timeout(240000);

	describe("CL1: the giver's settle to an asset", () => {
		it('nothing short of the depth, without the close or without the cue; at the depth one transition takes the selected records as spent and imports the change at the block, the tags are released and the row ends the record', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x41 });
			const p = x.giver;
			const mine = localOf(x, p).selected;
			expect(mine).to.have.length.above(0);
			const held = await p.s.reserved();
			expect(held.coins, 'the coin frozen while released').to.have.length.above(
				0
			);
			expect(held.units).to.have.members(mine.map((r) => r.anchorOutPoint));
			// The close at the candidate's lock depth, then one block short.
			const closing = closeOnCandidate(x);
			await changesNothing(x, p);
			await bury(x, depthOf(x) - 1);
			await changesNothing(x, p);
			// At the depth, the funding output unspent: no close, nothing.
			await bury(x);
			closing.on = false;
			await changesNothing(x, p);
			closing.on = true;
			// Not cued and no row, with nothing cued or with another attempt
			// cued: nothing, and no chain read.
			const reads = p.reads;
			await changesNothing(x, p, () => close(x, p, []));
			await changesNothing(x, p, () => close(x, p, ['ab'.repeat(32)]));
			expect(p.reads, 'no chain read').to.equal(reads);
			// Another signed record in the store, never cued: never taken.
			plantOther(x, p);
			// Cued at the depth: settled.
			const at = await blockOf(x);
			const before = await snapshot(p);
			const said = p.s.errors.length;
			const transitions = p.transitions.length;
			const calls = p.calls.length;
			await close(x, p);
			const row = await endedAt(x, p, at, said);
			expect(p.transitions).to.have.length(transitions + 1);
			const t = p.transitions[transitions];
			expect(t.reservationId).to.equal(tagOf(x));
			expect(t.inputs).to.deep.equal(mine);
			expect(t.jointInputs ?? []).to.deep.equal([]);
			expect(t.outputs.map((o) => o.record)).to.deep.equal(row.imports);
			expect(row.spends).to.deep.equal([]);
			// The change: the selected units less the funded ones.
			const [u] = x.w.terms.firstCommitment.units!;
			const funded = BigInt(u.opener) + BigInt(u.acceptor);
			const total = mine.reduce((n, r) => n + BigInt(r.amount), 0n);
			expect(row.imports).to.have.length(1);
			expect(row.imports[0].anchorOutPoint.startsWith(x.txid + ':')).to.equal(
				true
			);
			expect(row.imports[0].amount).to.equal(String(total - funded));
			const now = byKey(await assetsOf(p));
			for (const r of mine) {
				expect(now.get(key(r))!.spent, 'the selected record spent').to.equal(
					true
				);
				expect(now.get(key(r))!.reservedBy).to.equal(undefined);
			}
			// Every other record as it was.
			const was = byKey(before.assets);
			const changed = new Set([...mine, ...row.imports].map(key));
			for (const [k, r] of was)
				if (!changed.has(k)) expect(now.get(k), k).to.deep.equal(r);
			expect(p.calls.slice(calls)).to.include.members([
				'commitAssetTransition',
				'releaseAssets ' + tagOf(x),
				'releaseFunding ' + tagOf(x),
				'releaseFunding ' + cancelTagOf(x)
			]);
			// A reconcile of the freighter over the wallet changes nothing.
			expect(await freighterOf(p).reconcile()).to.deep.equal([]);
		});
	});

	describe("CL2: the giver's settle to bitcoin", () => {
		it('the withdrawals come in at the block in one transition that marks the joint records spent, at the giver; at the taker the joint records alone', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: false, attempt: 0x43 });
			closeOnCandidate(x);
			await bury(x);
			const at = await blockOf(x);
			for (const p of [x.giver, x.taker]) {
				const side = p === x.giver ? 'giver' : 'taker';
				const joint = await jointOf(p);
				expect(joint, side).to.have.length.above(0);
				const said = p.s.errors.length;
				const transitions = p.transitions.length;
				await close(x, p);
				const row = await endedAt(x, p, at, said);
				expect(p.transitions, side).to.have.length(transitions + 1);
				const t = p.transitions[transitions];
				expect(t.reservationId).to.equal(tagOf(x));
				expect(t.inputs).to.deep.equal([]);
				expect(t.jointInputs).to.deep.equal(joint);
				expect(row.spends).to.deep.equal(joint);
				expect(t.outputs.map((o) => o.record)).to.deep.equal(row.imports);
				expect(
					closedConversionOutputs(p.s.store, hex(x.w.attempt)),
					side
				).to.deep.equal(row.imports);
				const now = byKey(await assetsOf(p));
				for (const r of joint)
					expect(now.get(key(r)), side).to.deep.equal({
						...r,
						spentExternally: true
					});
				if (p === x.taker) {
					expect(row.imports, 'the taker imports nothing').to.deep.equal([]);
					continue;
				}
				// The withdrawals: every unit of the parent, at this side's keys.
				const local = localOf(x, p);
				expect(row.imports).to.have.length.above(0);
				for (const r of row.imports) {
					expect(r.anchorOutPoint.startsWith(x.txid + ':')).to.equal(true);
					expect(r.scriptKeyDescriptor).to.deep.equal(local.withdrawalScript);
				}
				expect(row.imports.reduce((n, r) => n + BigInt(r.amount), 0n)).to.equal(
					joint.reduce((n, r) => n + BigInt(r.amount), 0n)
				);
			}
		});
	});

	describe("the channel's status over it", () => {
		it('to bitcoin: open until the settle at the depth, then over with the bitcoin back at both sides; a block that leaves opens it again, and a later process reads the same', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: false, attempt: 0x52 });
			closeOnCandidate(x);
			const over = { traded: 'everything', close: 'bitcoin' };
			for (const p of [x.giver, x.taker])
				expect(closeSays(x, p)).to.deep.equal({ close: 'open' });
			await bury(x);
			for (const p of [x.giver, x.taker]) {
				await close(x, p);
				expect(closeSays(x, p)).to.deep.equal(over);
			}
			x.env.chain.reorgOut(x.tx);
			for (const p of [x.giver, x.taker]) {
				await close(x, p);
				expect(closeSays(x, p)).to.deep.equal({ close: 'open' });
			}
			await blockOf(x);
			await bury(x);
			for (const p of [x.giver, x.taker]) {
				const next = await nextProcess(p);
				await close(x, p, [], next.host);
				expect(closeSays(x, p)).to.deep.equal(over);
			}
		});

		it('to an asset: over with the settle for a giver with no units on the channel; for a side that has some there, open until they are home', async function () {
			if (!revocable()) return this.skip();
			for (const [n, room] of [undefined, 10n].entries()) {
				const x = await staged({
					toAsset: true,
					change: true,
					room,
					attempt: 0x53 + n
				});
				closeOnCandidate(x);
				await bury(x);
				for (const p of [x.giver, x.taker]) {
					expect(closeSays(x, p)).to.deep.equal({ close: 'open' });
					await close(x, p);
					expect(closeSays(x, p)).to.deep.equal({
						traded: 'everything',
						close: p === x.giver && room === undefined ? 'asset' : 'open'
					});
				}
			}
		});
	});

	describe('a giver whose cancel lost', () => {
		it('settles as one that never cancelled, though its engine names the attempt cancelled to the end, and gives back the coins of the cancel; its status says that it is over', async function () {
			if (!revocable()) return this.skip();
			for (const [n, toAsset] of [true, false].entries()) {
				const x = await staged({
					toAsset,
					...(toAsset && { change: true }),
					attempt: 0x55 + n
				});
				const p = x.giver;
				// The cancel this side signed, and a wallet coin it added to it.
				const { funding } = p.s;
				const [spare] = fakeFunding([{ kind: 'p2wpkh', value: 77_000n }]).coins;
				funding.coins.push(spare);
				funding.frozen.set(spare.outpoint, cancelTagOf(x));
				p.s.store.transaction((tx) =>
					tx.put(
						conversionAttemptKey(hex(x.w.attempt)) + '/cancel',
						JSON.stringify({ version: 1, finalDigest: x.digest })
					)
				);
				closeOnCandidate(x);
				await bury(x);
				const cued = closedConversionCue([
					{
						channelId: Buffer.from(p.s.ctx.channelId, 'hex'),
						state: 'FORCE_CLOSED',
						conversion: {
							state: 'cancelled',
							attempt: hex(x.w.attempt),
							cancelTxid: 'ca'.repeat(32)
						}
					} as unknown as ConversionChannelInfo
				]);
				expect(closeSays(x, p, 'cancelled')).to.deep.equal({ close: 'open' });
				const at = await blockOf(x);
				const said = p.s.errors.length;
				await close(x, p, cued);
				await endedAt(x, p, at, said);
				expect([...funding.frozen]).to.deep.equal([]);
				expect(closeSays(x, p, 'cancelled')).to.deep.equal({
					traded: 'everything',
					close: toAsset ? 'asset' : 'bitcoin'
				});
			}
		});
	});

	describe('CL3: the taker to an asset', () => {
		it('ends its record with no asset write: its store as it was, nothing at the funding output; the giver beside it leaves the funding to the close too', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x44 });
			closeOnCandidate(x);
			await bury(x);
			const at = await blockOf(x);
			const t = x.taker;
			const before = await snapshot(t);
			const said = t.s.errors.length;
			const transitions = t.transitions.length;
			const calls = t.calls.length;
			await close(x, t);
			const row = await endedAt(x, t, at, said);
			expect(row.imports).to.deep.equal([]);
			expect(row.spends).to.deep.equal([]);
			expect(t.transitions).to.have.length(transitions);
			const after = await snapshot(t);
			expect(after.assets).to.deep.equal(before.assets);
			expect(after.frozen).to.deep.equal(before.frozen);
			expect(
				t.calls.slice(calls).filter((c) => !c.startsWith('release')),
				'no asset write'
			).to.deep.equal([]);
			const g = x.giver;
			const given = g.s.errors.length;
			await close(x, g);
			await endedAt(x, g, at, given);
		});
	});

	describe('CL4: a restart and a repeat', () => {
		it('a later pass and a next process repeat nothing and read one header each; a process that ended at the transition finishes at the next process with no cue, the repeat the same transition', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x45 });
			const g = x.giver;
			closeOnCandidate(x);
			await bury(x);
			const at = await blockOf(x);
			// Ended right after the asset store's write.
			g.hook = (name, phase): void => {
				if (name !== 'commitAssetTransition' || phase !== 'after') return;
				g.hook = undefined;
				throw Error(T.ended);
			};
			const said = g.s.errors.length;
			const base = g.transitions.length;
			await close(x, g);
			expect(g.s.errors.slice(said).map(textOf)).to.deep.equal([T.ended]);
			const staged0 = closedOf(x, g)!;
			expect(staged0, 'staged before the asset store').not.to.equal(undefined);
			expect(staged0.block).to.equal(undefined);
			// Its end refuses confirm already.
			expect(await outcome(() => confirm(x, g))).to.equal(refused(T.closed));
			// The next process, cued by nothing: the row carries it on.
			const next = await nextProcess(g);
			await close(x, g, [], next.host);
			expect(next.errors.map(textOf)).to.deep.equal([T.closed]);
			const row = closedOf(x, g)!;
			expect(row.block!.height).to.equal(at.height);
			expect(row.imports).to.deep.equal(staged0.imports);
			expect(g.transitions).to.have.length(base + 2);
			expect(g.transitions[base + 1]).to.deep.equal(g.transitions[base]);
			expect(await g.s.reserved()).to.deep.equal({ coins: [], units: [] });
			// A repeat, in this process and the next, still cued: one header read
			// each, nothing else, and no signed record read.
			for (const host of [g.s.host, next.host, (await nextProcess(g)).host]) {
				const log = g.log.length;
				const errors = g.s.errors.length;
				expect(
					await recordScans(g, () =>
						changesNothing(x, g, () => close(x, g, undefined, host))
					),
					'no record scan'
				).to.equal(0);
				expect(g.log.slice(log)).to.deep.equal(['header']);
				expect(g.s.errors).to.have.length(errors);
			}
		});
	});

	describe('CL5: a reorganisation before the depth', () => {
		it('the candidate leaves the chain short of the depth: nothing is written; mined again and buried, it settles at the new block', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x46 });
			const g = x.giver;
			closeOnCandidate(x);
			await bury(x, depthOf(x) - 1);
			await changesNothing(x, g);
			x.env.chain.reorgOut(x.tx);
			await changesNothing(x, g);
			expect(closedOf(x, g)).to.equal(undefined);
			const at = await blockOf(x);
			expect(at.height).to.be.above(x.block.height);
			await bury(x, depthOf(x) - 1);
			await changesNothing(x, g);
			await bury(x);
			const said = g.s.errors.length;
			await close(x, g);
			await endedAt(x, g, at, said);
		});
	});

	describe('CL6: a moved block after the end', () => {
		for (const [n, o] of [
			{ toAsset: true, change: true, name: 'to an asset' },
			{ toAsset: false, name: 'to bitcoin' }
		].entries())
			it(`${o.name}: the block leaves, so the giver's imports are quarantined again and the row keeps the end without a block; mined and buried again, they come back at the new block`, async function () {
				if (!revocable()) return this.skip();
				const x = await staged({ ...o, attempt: 0x47 + n });
				const g = x.giver;
				closeOnCandidate(x);
				await bury(x);
				const first = await blockOf(x);
				let said = g.s.errors.length;
				const base = g.transitions.length;
				await close(x, g);
				const row = await endedAt(x, g, first, said);
				expect(row.imports).to.have.length.above(0);
				x.env.chain.reorgOut(x.tx);
				await close(x, g);
				const moved = closedOf(x, g)!;
				expect(moved.block, 'no block').to.equal(undefined);
				expect(moved.imports).to.deep.equal(row.imports);
				const now = byKey(await assetsOf(g));
				for (const r of row.imports)
					expect(now.get(key(r))!.spentExternally, 'quarantined').to.equal(
						true
					);
				expect(g.suspended.at(-1)!.map(key).sort()).to.deep.equal(
					row.imports.map(key).sort()
				);
				expect(await freighterOf(g).reconcile()).to.deep.equal([]);
				// Still ended: confirm refuses.
				expect(await outcome(() => confirm(x, g))).to.equal(refused(T.closed));
				const second = await blockOf(x);
				expect(second.height).to.be.above(first.height);
				await bury(x, depthOf(x) - 1);
				await changesNothing(x, g);
				await bury(x);
				said = g.s.errors.length;
				await close(x, g);
				await endedAt(x, g, second, said);
				expect(g.transitions).to.have.length(base + 2);
			});
	});

	describe('CL6c: a chain without an answer after the end', () => {
		it('nothing changes while nobody can tell of its block, which is said once; where only another block is at its height the row waits without one, its units stay, and it settles at the block it is in', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x4c });
			const g = x.giver;
			closeOnCandidate(x);
			await bury(x);
			const at = await blockOf(x);
			let said = g.s.errors.length;
			await close(x, g);
			const row = await endedAt(x, g, at, said);
			said = g.s.errors.length;
			const units = await assetsOf(g);
			const suspended = g.suspended.length;
			const { chain } = x.env;
			await withoutAnswer(chain, async () => {
				for (let i = 0; i < 2; i++) await changesNothing(x, g);
			});
			await changesNothing(x, g);
			expect(g.s.errors.slice(said).map(textOf)).to.deep.equal([SILENCE]);

			await withoutAnswer(chain, () => close(x, g), 'other block');
			const { block, ...waiting } = row;
			expect(block).not.to.equal(undefined);
			expect(closedOf(x, g)).to.deep.equal(waiting);
			expect(await assetsOf(g)).to.deep.equal(units);
			expect(await outcome(() => confirm(x, g))).to.equal(refused(T.closed));
			await close(x, g);
			expect(closedOf(x, g)).to.deep.equal(row);
			expect(await assetsOf(g)).to.deep.equal(units);
			expect(g.suspended).to.have.length(suspended);
		});
	});

	describe('CL6d: where blocks are proved', () => {
		it('it settles once a proof puts the candidate at the depth and the spend of its funding output in a block, and not by what the chain server says of either', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x4d });
			const g = x.giver;
			closeOnCandidate(x);
			await bury(x);
			const { chain } = g.s.wallet;
			const spend = closingOf(x);
			chain.spender = async (): Promise<Spend> => ({
				transaction: spend,
				height: 1
			});
			let depth: number | undefined;
			let most = depthOf(x);
			proving(
				chain,
				(tx) => (tx === spend ? depth : most),
				() => most
			);
			const said = g.s.errors.length;
			// Nobody can prove the spend, or it is in no block by its proof.
			await changesNothing(x, g);
			depth = 0;
			await changesNothing(x, g);
			expect(g.s.errors.slice(said).map(textOf)).to.deep.equal([SILENCE]);
			// The candidate is one block short by its proof.
			depth = 1;
			most--;
			await changesNothing(x, g);
			most++;
			const before = g.s.errors.length;
			await close(x, g);
			await endedAt(x, g, await blockOf(x), before);
		});
	});

	describe('CL6b: a row that differs', () => {
		it("an owned row whose records differ from what confirm's checks make at the candidate's next block is said once and nothing is written", async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x4f });
			const g = x.giver;
			closeOnCandidate(x);
			await bury(x);
			await close(x, g);
			x.env.chain.reorgOut(x.tx);
			await close(x, g);
			const moved = closedOf(x, g)!;
			expect(moved.block).to.equal(undefined);
			// The row as the store holds it, with the change's amount changed.
			const changed = {
				...moved,
				imports: moved.imports.map((r) => ({
					...r,
					amount: String(BigInt(r.amount) + 1n)
				}))
			};
			g.s.store.transaction((tx) =>
				tx.put(closedKey(x), JSON.stringify(changed))
			);
			await blockOf(x);
			await bury(x);
			const before = await snapshot(g);
			const transitions = g.transitions.length;
			const said = g.s.errors.length;
			for (let i = 0; i < 2; i++) await close(x, g);
			expect(g.transitions).to.have.length(transitions);
			expect(await snapshot(g)).to.deep.equal(before);
			expect(g.s.errors.slice(said).map(textOf)).to.deep.equal([T.conflicts]);
		});
	});

	describe('CL7: what it leaves alone', () => {
		/** Each of `sides` cued closed: nothing written, nothing said and no chain read. */
		const leftAlone = async (
			x: Staged,
			sides: readonly Party[]
		): Promise<void> => {
			for (const p of sides) {
				const reads = p.reads;
				const said = p.s.errors.length;
				await changesNothing(x, p);
				expect(p.reads, 'no chain read').to.equal(reads);
				expect(p.s.errors).to.have.length(said);
				expect(closedOf(x, p)).to.equal(undefined);
			}
		};

		it('a confirmed adoption on a channel cued closed: nothing written and no chain read', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x49 });
			for (const p of [x.giver, x.taker]) await confirm(x, p);
			closeOnCandidate(x);
			await bury(x);
			await leftAlone(x, [x.giver, x.taker]);
		});

		it("a reverted conversion on a channel cued closed: its revert/ row is the revert's and the late settle's, so nothing is written and no chain is read", async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x4e });
			closeOnCandidate(x);
			await bury(x);
			// Only its presence is read, as the members' refusal reads it.
			for (const p of [x.giver, x.taker])
				p.s.store.transaction((tx) =>
					tx.put(conversionNamespace + 'revert/' + x.digest, '{"version":1}')
				);
			await leftAlone(x, [x.giver, x.taker]);
		});

		it('a channel restored from a backup, then the same channel not restored: nothing until the marker goes, then the settle', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x50 });
			const g = x.giver;
			closeOnCandidate(x);
			await bury(x);
			// Restored mode for the channel: the restore's marker and a
			// locator row, as the late settle's own case writes them.
			const rows = [
				['tap/channel/v1/restored', '{}'],
				[dualRecoveryPrefix + g.s.ctx.channelId, '{}']
			] as const;
			for (const [k, v] of rows) g.s.store.transaction((tx) => tx.put(k, v));
			try {
				await leftAlone(x, [g]);
			} finally {
				for (const [k] of rows) g.s.store.transaction((tx) => tx.remove(k));
			}
			const at = await blockOf(x);
			const said = g.s.errors.length;
			await close(x, g);
			await endedAt(x, g, at, said);
		});

		it("a wallet of another network than its host's channels: nothing written and no chain read, said once, for one record too; back on it, the settle", async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x5f });
			const g = x.giver;
			closeOnCandidate(x);
			await bury(x);
			const wallet = g.s.wallet as unknown as { network: string };
			const own = wallet.network;
			const did = `${CLOSED_SETTLE} did nothing: the wallet is on signet, and this host's channels are on ${own}`;
			const reads = g.reads;
			const said = g.s.errors.length;
			wallet.network = 'signet';
			try {
				for (let i = 0; i < 2; i++) await changesNothing(x, g);
				expect(g.s.errors.slice(said).map(textOf)).to.deep.equal([did]);
				// A pass that began before the network changed.
				const later: string[] = [];
				await changesNothing(x, g, () =>
					settleClosedConversions(
						{
							wallet: g.s.wallet,
							store: g.s.store,
							network: jointRecord(),
							once: (_, error) => later.push(textOf(error)),
							say: () => undefined
						},
						[hex(x.w.attempt)],
						() => true
					)
				);
				expect(later).to.deep.equal([did]);
			} finally {
				wallet.network = own;
			}
			expect(g.reads, 'no chain read').to.equal(reads);
			expect(closedOf(x, g)).to.equal(undefined);
			const at = await blockOf(x);
			const next = g.s.errors.length;
			await close(x, g);
			await endedAt(x, g, at, next);
		});

		it('a wallet without atomic receipt storage: said once and nothing staged, so the record does not end; with it, the settle', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x51 });
			const g = x.giver;
			closeOnCandidate(x);
			await bury(x);
			const stores = g.s.wallet.stores;
			const commit = stores.commitAssetTransition;
			stores.commitAssetTransition = undefined;
			const before = await snapshot(g);
			const said = g.s.errors.length;
			try {
				for (let i = 0; i < 2; i++) await close(x, g);
			} finally {
				stores.commitAssetTransition = commit;
			}
			expect(await snapshot(g)).to.deep.equal(before);
			expect(closedOf(x, g), 'nothing staged').to.equal(undefined);
			expect(g.s.errors.slice(said).map(textOf)).to.deep.equal([T.storage]);
			const at = await blockOf(x);
			const next = g.s.errors.length;
			await close(x, g);
			await endedAt(x, g, at, next);
		});
	});

	describe('CL10: a finished conversion whose block left the chain, on a channel closed while held for it (#275)', () => {
		/** Both sides took it up, its block left the chain, and both took that back. */
		const retracted = async (
			o: Parameters<typeof staged>[0],
			take: (x: Staged, p: Party) => Promise<void> = confirm
		): Promise<Staged> => {
			const x = await staged(o);
			for (const p of [x.giver, x.taker]) await take(x, p);
			x.env.chain.reorgOut(x.tx);
			for (const p of [x.giver, x.taker]) await retract(x, p);
			return x;
		};
		const says = (
			x: Staged,
			p: Party,
			over: Parameters<typeof closeSays>[3] = {}
		): ConversionOutcome => closeSays(x, p, 'adopted', { held: true, ...over });
		/** The pass keeps the candidate's block in its row, and changes and says nothing else. */
		const keepsBlock = async (
			x: Staged,
			p: Party,
			pass: () => Promise<void> = (): Promise<void> => close(x, p)
		): Promise<void> => {
			const others = async (): Promise<Snapshot> => {
				const now = await snapshot(p);
				delete now.rows[closedKey(x)];
				return now;
			};
			const before = await others();
			const [said, calls] = [p.s.errors.length, p.calls.length];
			await pass();
			const b = await x.env.chain.waitForConfirmation(x.tx, 1);
			expect(closedOf(x, p)).to.deep.equal({
				version: 1,
				imports: [],
				spends: [],
				block: {
					height: b.height,
					header: hex(proof.encodeBlockHeader(b.header))
				}
			});
			expect(await others()).to.deep.equal(before);
			expect(p.calls.slice(calls)).to.deep.equal([]);
			expect(p.s.errors.slice(said)).to.deep.equal([]);
		};

		for (const [n, toAsset] of [true, false].entries())
			it(`${toAsset ? 'to an asset' : 'to bitcoin'}: the close is open until the conversion is deep in the chain again and its funding spent, and then everything was converted; a block that leaves too opens it again, and the next process says the same`, async function () {
				if (!revocable()) return this.skip();
				const x = await retracted({ toAsset, attempt: 0x58 + n });
				const sides = [x.giver, x.taker];
				const closing = closeOnCandidate(x);
				const open = async (at: string): Promise<void> => {
					for (const p of sides) {
						await changesNothing(x, p);
						expect(says(x, p, { recovered: true }), at).to.deep.equal({
							close: 'open'
						});
					}
				};
				await open('out of the chain');
				await blockOf(x);
				await bury(x, depthOf(x) - 1);
				await open('one block short');
				await bury(x);
				closing.on = false;
				await open('its funding not spent');
				closing.on = true;
				const over = {
					traded: 'everything',
					close: toAsset ? 'open' : 'bitcoin'
				};
				for (const p of sides) {
					await keepsBlock(x, p);
					expect(says(x, p)).to.deep.equal(over);
					if (toAsset)
						expect(says(x, p, { recovered: true })).to.deep.equal({
							traded: 'everything',
							close: 'asset'
						});
					// Only the node says that a channel is closed: a close it lost sight
					// of can still be undone.
					expect(says(x, p, { listed: 'ERRORED' })).to.deep.equal({});
					const next = await nextProcess(p);
					const reads = p.log.length;
					await changesNothing(x, p, () => close(x, p, [], next.host));
					expect(p.log.slice(reads)).to.deep.equal(['header']);
				}
				x.env.chain.reorgOut(x.tx);
				for (const p of sides) {
					await close(x, p);
					expect(says(x, p, { recovered: true })).to.deep.equal({
						close: 'open'
					});
				}
				await blockOf(x);
				await bury(x);
				for (const p of sides) {
					const next = await nextProcess(p);
					await keepsBlock(x, p, () => close(x, p, [], next.host));
					expect(next.errors).to.deep.equal([]);
					expect(says(x, p)).to.deep.equal(over);
				}
			});

		it('a giver whose confirm ended before its transition: the block is kept, and what the retraction left stays as it is', async function () {
			if (!revocable()) return this.skip();
			const x = await retracted(
				{ toAsset: true, change: true, attempt: 0x5a },
				async (y, p) => {
					if (p === y.taker) return confirm(y, p);
					p.hook = (name, phase): void => {
						if (name !== 'commitAssetTransition' || phase !== 'before') return;
						p.hook = undefined;
						throw Error(T.ended);
					};
					expect(await outcome(() => confirm(y, p))).not.to.equal('answered');
				}
			);
			// Its change is in no record: the re-anchor's limit, not this pass's.
			expect(
				(await x.giver.s.reserved()).units,
				'still reserved'
			).to.have.length.above(0);
			await blockOf(x);
			closeOnCandidate(x);
			await bury(x);
			for (const p of [x.giver, x.taker]) await keepsBlock(x, p);
		});

		it('a block whose proof does not hold the candidate is not kept, which is said once', async function () {
			if (!revocable()) return this.skip();
			const x = await retracted({ toAsset: true, attempt: 0x5b });
			await blockOf(x);
			closeOnCandidate(x);
			await bury(x);
			const p = x.taker;
			const chain = p.s.wallet.chain;
			const wait = chain.waitForConfirmation;
			chain.waitForConfirmation = async (
				tx,
				depth
			): ReturnType<typeof wait> => {
				const { header, height } = await wait(tx, depth);
				return {
					header,
					height,
					transactions: [x.w.parent.tx, tx],
					txIndex: 1
				};
			};
			const said = p.s.errors.length;
			for (let i = 0; i < 2; i++) await changesNothing(x, p);
			expect(p.s.errors.slice(said).map(textOf)).to.deep.equal([T.depth]);
			expect(says(x, p)).to.deep.equal({ close: 'open' });
			chain.waitForConfirmation = wait;
			await keepsBlock(x, p);
		});
	});

	describe('CL8: the members after the end', () => {
		it('confirm, verify and the cancel refuse with the end text, writing nothing and reading no chain', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x4a });
			closeOnCandidate(x);
			await bury(x);
			const g = x.giver;
			const ctx = (): IAssetConversionCancel => cancelContext(x);
			// Before the end: verify answers and the cancel names the wallet.
			for (const p of [g, x.taker])
				expect(await outcome(() => verify(x, p)), 'verify before').to.equal(
					'answered'
				);
			expect(
				await outcome(() => g.s.host.signConversionCancel(ctx()))
			).to.equal(refused(T.wallet));
			for (const p of [g, x.taker]) await close(x, p);
			for (const p of [g, x.taker]) {
				const members: [string, () => Promise<unknown>][] = [
					['confirm', (): Promise<void> => confirm(x, p)],
					['verify', (): Promise<void> => verify(x, p)]
				];
				if (p === g)
					members.push([
						'the cancel',
						(): Promise<unknown> => g.s.host.signConversionCancel(ctx())
					]);
				const rows = p.s.conversionRows();
				const reads = p.reads;
				const calls = p.calls.length;
				for (const [name, call] of members)
					expect(await outcome(call), name).to.equal(refused(T.closed));
				expect(p.s.conversionRows()).to.deep.equal(rows);
				expect(p.reads, 'no chain read').to.equal(reads);
				expect(p.calls).to.have.length(calls);
			}
		});
	});

	describe('CL9: the cue in resume()', () => {
		const proto = DualConversionHost.prototype;
		it('each attempt the listing names funded, released, cancelled, or finished and held, on a channel listed CLOSED or FORCE_CLOSED, chained after the re-anchor and not awaited; nothing without the opt-in', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x4b });
			closeOnCandidate(x);
			await bury(x);
			const g = x.giver;
			const restore = withAssetEngine();
			const original = proto.closedPass;
			const reanchorPass = proto.reanchorPass;
			try {
				const surfaces = (
					native.channel as {
						AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
					}
				).AUXILIARY_CHANNELS_API?.surfaces;
				if (
					!engineStatesItsOwnContract() ||
					!surfaces?.includes('assetConversion:v1')
				)
					return this.skip();
				const handed: string[][] = [];
				const order: string[] = [];
				let last: Promise<void> | undefined;
				proto.reanchorPass = function (
					this: DualConversionHost
				): Promise<void> {
					return reanchorPass
						.call(this)
						.then(() => sleep(20))
						.then(() => {
							order.push('reanchor');
						});
				};
				proto.closedPass = function (cued: readonly string[]): Promise<void> {
					order.push('closed');
					handed.push([...cued]);
					return (last = original.call(g.s.host, cued));
				};
				const id = (n: number): string => (0xa0 + n).toString(16).repeat(32);
				const row = (
					channelId: string,
					state: string,
					conversion?: Record<string, unknown>
				): Record<string, unknown> => ({
					channelId: Buffer.from(channelId, 'hex'),
					peerPubkey: g.s.ctx.peer,
					state,
					...(conversion && { conversion })
				});
				const attempt = hex(x.w.attempt);
				const rows = [
					row(g.s.ctx.channelId, 'FORCE_CLOSED', {
						state: 'funded',
						attempt: attempt.toUpperCase()
					}),
					row(id(0xa), 'CLOSED', { state: 'released', attempt: id(0xb) }),
					row(id(0xc), 'NORMAL', { state: 'funded', attempt: id(0xd) }),
					row(id(0xe), 'FORCE_CLOSED', { state: 'adopted', attempt: id(0xf) }),
					row(id(0x1), 'FORCE_CLOSED', { state: 'reverted', attempt: id(0x2) }),
					row(id(0x3), 'ERRORED', { state: 'funded', attempt: id(0x4) }),
					row(id(0x5), 'FORCE_CLOSED'),
					row(id(0x7), 'FORCE_CLOSED', {
						state: 'cancelled',
						attempt: id(0x8)
					}),
					row(id(0x6), 'CLOSED', { state: 'funded' }),
					row(id(0x10), 'FORCE_CLOSED', {
						state: 'adopted',
						held: true,
						attempt: id(0x11)
					}),
					row(id(0x12), 'ERRORED', {
						state: 'adopted',
						held: true,
						attempt: id(0x13)
					}),
					row(id(0x14), 'FORCE_CLOSED', {
						state: 'stuck',
						held: true,
						attempt: id(0x15)
					})
				];
				const services: { close(): void }[] = [];
				const resume = async (optIn: boolean): Promise<void> => {
					const host = createAssetLightningHost({
						store: lightningStore(fakeBackend(), 'tap/ln/'),
						hrp: 'taprt',
						...formatHeight(),
						dualFunding: {
							contribution: (): bigint => 50_000n,
							selectContribution: async (): Promise<{
								assets: [];
								maximumFeeSats: bigint;
							}> => ({ assets: [], maximumFeeSats: 700n }),
							selectSplice: async (): Promise<never> => {
								throw Error('No fixture spend');
							},
							assetSpliceRecovery: true,
							...(optIn && { assetConversion: {} })
						}
					});
					const node = fakeNode();
					(node as unknown as { listChannels(): unknown[] }).listChannels =
						(): unknown[] => rows;
					host.attachment.bind(node);
					const service = host.start(fakeWallet(), {
						fetchProvenance: async (): Promise<never> => {
							throw Error('no proof server in this test');
						}
					});
					services.push(service);
					let late = false;
					await Promise.race([
						service.resume(),
						sleep(5_000).then(() => {
							late = true;
						})
					]);
					expect(late, 'resume() awaited a pass').to.equal(false);
				};
				try {
					await resume(false);
					await sleep(100);
					expect(handed).to.deep.equal([]);
					await resume(true);
					for (let i = 0; i < 500 && last === undefined; i++) await sleep(10);
					await last;
					expect(order).to.deep.equal(['reanchor', 'closed']);
					expect(handed).to.deep.equal([[attempt, id(0xb), id(0x8), id(0x11)]]);
					expect(closedOf(x, g)?.block?.height).to.equal(
						(await blockOf(x)).height
					);
				} finally {
					for (const service of services) service.close();
				}
			} finally {
				proto.closedPass = original;
				proto.reanchorPass = reanchorPass;
				restore();
			}
		});
	});

	describe('CL9b: one listing read for both cues', () => {
		it('the late settle and the closed pass are cued from one read, and a listing that throws is said once and cues neither', async function () {
			if (!revocable()) return this.skip();
			const restore = withAssetEngine();
			const services: { close(): void }[] = [];
			try {
				const surfaces = (
					native.channel as {
						AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
					}
				).AUXILIARY_CHANNELS_API?.surfaces;
				if (
					!engineStatesItsOwnContract() ||
					!surfaces?.includes('assetConversion:v1')
				)
					return this.skip();
				const id = (n: number): string => (0xa0 + n).toString(16).repeat(32);
				let listing: unknown[] | Error = [];
				let reads = 0;
				const errors: unknown[] = [];
				const host = createAssetLightningHost({
					store: lightningStore(fakeBackend(), 'tap/ln/'),
					hrp: 'taprt',
					...formatHeight(),
					dualFunding: {
						contribution: (): bigint => 50_000n,
						selectContribution: async (): Promise<{
							assets: [];
							maximumFeeSats: bigint;
						}> => ({ assets: [], maximumFeeSats: 700n }),
						selectSplice: async (): Promise<never> => {
							throw Error('No fixture spend');
						},
						assetSpliceRecovery: true,
						assetConversion: {}
					}
				});
				const node = fakeNode();
				(node as unknown as { listChannels(): unknown[] }).listChannels =
					(): unknown[] => {
						reads++;
						if (listing instanceof Error) throw listing;
						return listing;
					};
				host.attachment.bind(node);
				const service = host.start(fakeWallet(), {
					fetchProvenance: async (): Promise<never> => {
						throw Error('no proof server in this test');
					},
					onError: (error: unknown): void => {
						errors.push(error);
					}
				});
				services.push(service);
				const cues = (): { held: string[]; closed: string[] } =>
					(
						service as unknown as {
							conversionCues(): { held: string[]; closed: string[] };
						}
					).conversionCues();
				listing = [
					{
						channelId: Buffer.from(id(1), 'hex'),
						state: 'FORCE_CLOSED',
						conversion: { state: 'released', attempt: id(2) }
					},
					{ channelId: Buffer.from(id(3), 'hex'), state: 'ERRORED' }
				];
				let before = reads;
				expect(cues()).to.deep.equal({ held: [id(3)], closed: [id(2)] });
				expect(reads - before, 'one read').to.equal(1);
				const failed = Error('the listing failed');
				listing = failed;
				before = reads;
				const said = errors.length;
				expect(cues()).to.deep.equal({ held: [], closed: [] });
				expect(reads - before, 'one read').to.equal(1);
				expect(errors.slice(said), 'said once').to.deep.equal([failed]);
			} finally {
				for (const service of services) service.close();
				restore();
			}
		});
	});
});
