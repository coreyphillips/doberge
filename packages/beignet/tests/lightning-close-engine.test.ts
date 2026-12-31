import * as native from 'beignet/lightning';
import { Transaction } from 'bitcoinjs-lib';
import { expect } from 'chai';
import { createRequire } from 'module';
import path from 'path';
import { proof, type tapgarden } from '../../../src';
import { pub, secret } from '../../../tests/unit/dual_funding_fixtures';
import { formatHeight, peerFormat } from '../../../tests/unit/joint_format';
import { createAssetLightningHost } from '../src/lightning';
import { importedChannels } from '../src/lightning-close-store';
import { dualRecoveryPrefix } from '../src/lightning-dual-backup';
import { hex, ownedScript } from '../src/lightning-dual-funding-data';
import type { AssetLightningService } from '../src/lightning-service';
import {
	CANDIDATE,
	copyOf,
	eraKey,
	paidRounds,
	pair,
	recordFunding,
	revocable,
	rowsOf,
	world
} from './lightning-conversion-era-world';
import { CLOSE, closePolicy } from './lightning-close-service-fixture';
import {
	allRows,
	bip86,
	eraParent,
	importParent,
	lockedUnits,
	NAMESPACE,
	NO_HISTORY,
	openedParent,
	seedAt,
	Session,
	watchedWallet,
	type ImportSide,
	type Parent
} from './lightning-close-world';
import { onRegtest } from './lightning-engine-internals';
import { fakeNode, fakeProfileChannel } from './lightning-fakes';

/*
 * A whole cooperative close by the engine's own code (#202 TC3): its
 * transport, agreement and signing steps over a storage held in memory, its
 * hosts made by `createAssetLightningHost` with the option on, and its own
 * call to confirm.
 */

interface Port {
	/** Asks the host too, on an engine that does (`Engine.asks`). */
	assertCanStart(id: string, script: Buffer): void;
	start(id: string, script: Buffer): void;
	shutdown(peer: string, id: string, payload: Buffer): boolean;
	frame(peer: string, subtype: number, raw: Buffer): void;
	/** A block came: what was refused is asked again when it is due. */
	block(): void;
	destroy(): void;
}
interface Engine {
	Transport: new (runtime: unknown, host: unknown, ports: unknown) => Port;
	Steps: new (...args: unknown[]) => unknown;
	funding(store: unknown, id: string): unknown;
	matches(close: unknown, raw: Buffer): boolean;
	complete(host: unknown): boolean;
	/** What the engine calls once the transaction that ended a channel is deep. */
	end(
		this: unknown,
		id: string,
		outpoint: string,
		spender: () => Promise<Buffer>
	): Promise<void>;
	/** Whether it asks the host before a close is on record (beignet#2335). */
	asks: boolean;
	decode(payload: Buffer): { subtype: number; payload: Buffer };
	SHUTDOWN: number;
	CUSTOM: number;
}
/** The engine's modules, or nothing on an engine without the close. */
const engine = (): Engine | undefined => {
	// Read from the engine and not through the adapter, whose own reading of
	// it is what these cases test: a fault there must fail them, not skip them.
	const api = (
		native.channel as unknown as {
			AUXILIARY_CHANNELS_API?: { surfaces: string[]; declared?: string[] };
		}
	).AUXILIARY_CHANNELS_API;
	if (![...(api?.declared ?? []), ...(api?.surfaces ?? [])].includes(CLOSE))
		return undefined;
	const load = createRequire(__filename);
	const lib = path.dirname(load.resolve('beignet/lightning'));
	const from = (file: string): Record<string, never> =>
		load(path.join(lib, file)) as Record<string, never>;
	const steps = from('storage/asset-close.js');
	// The engine with beignet#2335 has the first, every earlier one the second.
	const { endAssetClose, confirmAssetClose } = (
		from('channel/channel-manager.js').ChannelManager as unknown as {
			prototype: {
				endAssetClose?: Engine['end'];
				confirmAssetClose?(
					this: unknown,
					id: string,
					spender: () => Promise<Buffer>
				): Promise<void>;
			};
		}
	).prototype;
	const custom = from('message/custom.js') as unknown as {
		BEIGNET_CUSTOM_MESSAGE_TYPE: number;
		decodeCustomMessage: Engine['decode'];
	};
	return {
		Transport: from('channel/asset-close-transport.js').AssetCloseTransport,
		Steps: steps.AssetCloseSteps,
		funding: steps.assetCloseFunding,
		matches: from('storage/final-simple-close.js').matchFinalSimpleCloseSpend,
		complete: from('channel/asset-close-provider.js').completeAssetCloseHost,
		end:
			endAssetClose ??
			function (id, _outpoint, spender): Promise<void> {
				return confirmAssetClose!.call(this, id, spender);
			},
		asks: endAssetClose !== undefined,
		decode: custom.decodeCustomMessage,
		SHUTDOWN: (
			from('message/types.js') as unknown as {
				MessageType: { SHUTDOWN: number };
			}
		).MessageType.SHUTDOWN,
		CUSTOM: custom.BEIGNET_CUSTOM_MESSAGE_TYPE
	};
};

/** One device of the engine: its storage, its host with the option on, its service. */
interface Device {
	port: Port;
	storage: Record<string, unknown>;
	root: unknown;
	hook: Record<string, unknown>;
	service: AssetLightningService;
	broadcast: Buffer[];
	reports: string[];
	/** The host's calls, by name. */
	calls: string[];
}

/** What the engine's storage answers a close of `s.parent` with, for side `i`. */
const storageOf = (
	e: Engine,
	s: Session,
	i: 0 | 1,
	fundingTx: Transaction,
	root: unknown,
	isEra: boolean
): Record<string, unknown> => {
	const { parent, bitcoin } = s;
	const [ours, theirs] = i
		? [bitcoin.fundingKeys[1], bitcoin.fundingKeys[0]]
		: bitcoin.fundingKeys;
	const [local, remote] = i
		? [bitcoin.balances[1], bitcoin.balances[0]]
		: bitcoin.balances;
	const index = Number(parent.outpoint.split(':')[1]);
	const funding = {
		fundingTxHex: fundingTx.toHex(),
		fundingOutputIndex: index,
		localFundingPubkey: hex(ours),
		remoteFundingPubkey: hex(theirs),
		localFundingKeyIndex: 0
	};
	const fundingRoot = hex(bitcoin.fundingRoot);
	const localRecovery = {
		localBalanceMsat: String(local * 1000n),
		remoteBalanceMsat: String(remote * 1000n)
	};
	let close: Record<string, unknown> | null = null;
	const claims = new Map<string, { transcript: string; result?: Buffer }>();
	const told = new Map<string, Buffer>();
	const authority = onRegtest({
		claimed: (slot: string): boolean => claims.has(slot),
		claim: (slot: string, transcript: string): Buffer | undefined => {
			const held = claims.get(slot);
			if (held && held.transcript !== transcript)
				throw Error('A slot was claimed for another challenge');
			if (!held) claims.set(slot, { transcript });
			return held?.result;
		},
		finish: (slot: string, transcript: string, result: Buffer): void => {
			claims.set(slot, { transcript, result });
		}
	});
	const storage: Record<string, unknown> = {
		canRecoverAssetSplice: true,
		loadFinalDaemonOpening: () => ({
			readyExchanged: true,
			funding: true,
			session: { assetEvidence: { fundingRoot }, channelKeyIndex: 0 },
			candidate: {
				...funding,
				isInitiator: i === 0,
				localContributionSats: String(local),
				remoteContributionSats: String(remote)
			}
		}),
		loadFinalOpeningSession: () => ({ peer: parent.sides[i].peer }),
		loadFinalChannelTypeRecords: () =>
			isEra ? [{ type: 'asset', stateNumber: '0' }] : [],
		loadAssetSpliceFundingInfo: () => ({
			...(isEra && {
				active: {
					candidate: { funding, fundingRoot, localRecovery },
					stateNumber: String(parent.state)
				}
			}),
			pending: []
		}),
		assetSpliceUpdateHead: () => ({
			...(parent.prior && {
				committed: {
					height: String(parent.state),
					digest: hex(parent.prior),
					members: [
						{
							fundingTxid: fundingTx.getId(),
							outputIndex: index,
							localRecovery
						}
					],
					htlcs: []
				}
			}),
			nextNumber: parent.state + 1n
		}),
		readAssetSpliceJournal: () => ({ records: [] }),
		loadFinalSimpleClose: () => close && structuredClone(close),
		matchFinalSimpleCloseSpend: (_id: string, raw: Buffer) =>
			e.matches(close, raw),
		// What the engine keeps of a host that was told how a channel ended.
		finalSponsoredClaim: (_id: string, key: string, raw?: string) => {
			if (raw && !told.has(key)) told.set(key, Buffer.from(raw, 'hex'));
			return told.get(key) ?? null;
		},
		assetCloseSigning: () => claims.size > 0,
		assetCloseStep: (
			id: string,
			_root: unknown,
			step: (steps: unknown) => unknown
		) => {
			const state = structuredClone(close ?? {});
			const result = step(
				new e.Steps(
					id,
					e.funding(storage, id),
					authority,
					Buffer.alloc(32, 0x50 + i),
					root,
					state
				)
			);
			close = state;
			return result;
		}
	};
	return onRegtest(storage);
};

const settled = async (done: () => boolean, name: string): Promise<void> => {
	for (let n = 0; n < 2000 && !done(); n++)
		await new Promise((resolve) => setTimeout(resolve, 5));
	expect(done(), name).to.equal(true);
};

/** The two devices of `parent`, each with its own host, and what a case reads of them. */
interface Pair {
	devices: [Device, Device];
	s: Session;
	fundingTx: Transaction;
	records(i: number): Promise<tapgarden.OwnedAssetRecord[]>;
	/** Where the close of side `i` pays. */
	script(i: 0 | 1): Buffer;
	/** Both devices see `blocks` more blocks. */
	mine(blocks: number): void;
}
const pairOf = async (
	e: Engine,
	parent: Parent,
	keys: [number, number],
	isEra = false,
	payments = true
): Promise<Pair> => {
	const imported = (await importParent(parent)) as Parent & {
		imports: [ImportSide, ImportSide];
	};
	const s = await Session.of(imported);
	const id = parent.sides[0].channelId;
	const at = parent.outpoint;
	const records = (i: number): Promise<tapgarden.OwnedAssetRecord[]> =>
		imported.imports[i].stores.assets.listAssets();
	const joint = (await records(0)).find((r) => r.anchorOutPoint === at)!;
	const history = proof.decodeFile(
		(await imported.imports[0].stores.proofs.getProofFile(
			joint.assetId,
			joint.scriptKey,
			at
		))!
	);
	const fundingTx = Transaction.fromBuffer(
		proof.encodeTx(proof.fileLastProof(history).anchorTx)
	);
	expect(fundingTx.getId()).to.equal(at.split(':')[0]);
	const taproot = [pub(61), pub(62)];
	const devices = [] as unknown as [Device, Device];
	let height = 100;
	for (const i of [0, 1] as const) {
		s.watched[i].taproot = [taproot[i]];
		s.watched[i].kept = [];
		const host = createAssetLightningHost<unknown>({
			store: s.stores[i],
			hrp: 'taprt',
			...formatHeight(),
			dualFunding: closePolicy({
				assetClose: true,
				assetSplicePayments: payments
			})
		});
		const { peer } = parent.sides[i];
		const node = fakeNode([
			{ pubkey: peer, remoteInit: {}, records: peerFormat() }
		]);
		// The engine lists an asset channel to a host with payments alone.
		if (payments) {
			const { balances } = s.bitcoin;
			const channel = fakeProfileChannel(
				1,
				peer,
				balances[i] * 1000n,
				balances[1 - i] * 1000n
			);
			channel.info.channelId = Buffer.from(id, 'hex');
			node.channels.push(channel);
		}
		host.attachment.bind(node);
		const service = host.start(
			watchedWallet(imported.sides[i].wallet, s.watched[i]),
			NO_HISTORY
		);
		const calls: string[] = [];
		const handed = host.attachment.auxiliaryChannels
			.dualFunding as unknown as Record<string, unknown>;
		const hook = Object.fromEntries(
			Object.entries(handed).map(([name, member]) => [
				name,
				typeof member === 'function'
					? (...args: unknown[]): unknown => {
							calls.push(name);
							return (member as (...given: unknown[]) => unknown)(...args);
						}
					: member
			])
		);
		expect(e.complete(hook)).to.equal(true);
		const root = {
			derivePath: (): unknown => ({
				derive: (n: number): unknown => ({
					privateKey: secret(n === 1 ? keys[i] : 99)
				})
			})
		};
		const storage = storageOf(e, s, i, fundingTx, root, isEra);
		const broadcast: Buffer[] = [];
		const reports: string[] = [];
		const port = new e.Transport({ storage, root }, hook, {
			peer: (): unknown => peer,
			knownPeer: (): unknown => peer,
			live: (): unknown => true,
			busy: (): unknown => false,
			splicing: (): unknown => false,
			terms: (): unknown => ({ script: bip86(taproot[i]), feeratePerKw: 253 }),
			height: (): unknown => height,
			send: (_to: string, type: number, payload: Buffer): void => {
				const raw = Buffer.from(payload);
				// The other device reads it on a turn of its own, as from a socket.
				setImmediate(() => {
					const other = devices[1 - i].port;
					const from = parent.sides[1 - i].peer;
					if (type === e.SHUTDOWN) other.shutdown(from, id, raw);
					else {
						const { subtype, payload: body } = e.decode(raw);
						other.frame(from, subtype, body);
					}
				});
			},
			broadcast: (raw: Buffer): unknown => broadcast.push(Buffer.from(raw)),
			report: (_id: string, text: string): unknown => reports.push(text),
			closing: (): unknown => undefined
		});
		devices[i] = {
			port,
			storage,
			root,
			hook,
			service,
			broadcast,
			reports,
			calls
		};
	}
	return {
		devices,
		s,
		fundingTx,
		records,
		script: (i) => bip86(taproot[i]),
		mine: (blocks): void => {
			height += blocks;
			for (const { port } of devices) port.block();
		}
	};
};
const stop = ({ devices }: Pair): void => {
	for (const d of devices) {
		d.port.destroy();
		d.service.close();
	}
};

/** The engine closes `parent`: side `starter` asks, both sign, the chain confirms, both import. */
const engineClose = async (
	e: Engine,
	parent: Parent,
	keys: [number, number],
	starter: 0 | 1,
	isEra = false,
	payments = true
): Promise<void> => {
	const made = await pairOf(e, parent, keys, isEra, payments);
	const { devices, s, records } = made;
	const id = parent.sides[0].channelId;
	const [asset] = Object.keys(parent.units);
	const at = parent.outpoint;
	try {
		const { port } = devices[starter];
		port.assertCanStart(id, made.script(starter));
		port.start(id, made.script(starter));
		await settled(
			() => devices.every((d) => d.broadcast.length || d.reports.length),
			parent.name
		);
		expect(
			devices.map((d) => d.reports),
			parent.name
		).to.deep.equal([[], []]);
		const [raw] = devices[0].broadcast;
		expect(devices[1].broadcast[0].equals(raw), parent.name).to.equal(true);
		const tx = proof.decodeTx(raw);
		expect(tx.txIn[0].witness.map((w) => w.length)).to.deep.equal([64]);
		for (const d of devices) {
			expect(d.calls).to.include('retainClose');
			// Each host once, before anything else is asked of it.
			expect(d.calls.filter((c) => c === 'checkClose').length).to.equal(
				e.asks ? 1 : 0
			);
			if (e.asks) expect(d.calls[0]).to.equal('checkClose');
		}
		await parent.env.wallet.broadcast(tx);
		await parent.env.chain.waitForConfirmation(tx, 6);
		for (const i of [0, 1] as const) {
			const d = devices[i];
			const confirm = (): Promise<void> =>
				e.end.call(
					{
						config: {
							finalOpening: { storage: d.storage, root: d.root },
							auxiliaryChannels: { dualFunding: d.hook }
						},
						// Since beignet#2471 the engine also notes here, for its own
						// list of closes, that the host has the units.
						finalCloses: { imported: (): void => undefined }
					},
					id,
					at,
					async () => raw
				);
			await confirm();
			// The engine asks again at a later block, or after a restart.
			await confirm();
			expect(d.calls.filter((c) => c === 'confirmClose').length).to.equal(2);
			expect([...importedChannels(s.stores[i])]).to.deep.equal([id]);
			const mine = (await records(i)).filter((r) =>
				r.anchorOutPoint.startsWith(Transaction.fromBuffer(raw).getId())
			);
			const units = parent.units[asset][i];
			expect(
				mine.map((r) => [r.assetId, r.amount, r.watchOnly, r.spentExternally]),
				parent.name
			).to.deep.equal(units ? [[asset, String(units), false, false]] : []);
			for (const r of mine) {
				const row = JSON.parse(
					allRows(s.stores[i])[`${NAMESPACE}keys/${id}`]
				) as { script: tapgarden.KeyRecord };
				expect(r.scriptKey).to.equal(hex(ownedScript(row.script)));
			}
			expect(
				(await records(i))
					.filter((r) => r.anchorOutPoint === at)
					.every((r) => r.spentExternally),
				parent.name
			).to.equal(true);
			expect(s.watched[i].kept).to.deep.equal(
				mine.map((r) => r.anchorOutPoint)
			);
		}
	} finally {
		stop(made);
	}
};

const RESTORED =
	'A restored payout wallet cannot close a channel cooperatively';
/** The wallet of side `restored` came from a backup: neither side's close gets on its record. */
const engineRefuses = async (
	e: Engine,
	parent: Parent,
	keys: [number, number],
	restored: 0 | 1
): Promise<void> => {
	const made = await pairOf(e, parent, keys);
	const { devices, s } = made;
	const id = parent.sides[0].channelId;
	const other = restored ? 0 : 1;
	const recorded = (i: 0 | 1): unknown =>
		(
			devices[i].storage as { loadFinalSimpleClose(): unknown }
		).loadFinalSimpleClose();
	s.stores[restored].transaction((tx) => {
		tx.put('tap/channel/v1/restored', '1');
		tx.put(dualRecoveryPrefix + id, '{}');
	});
	try {
		// Its own close: nothing is recorded, and nothing leaves the device.
		expect(() =>
			devices[restored].port.assertCanStart(id, made.script(restored))
		).to.throw(RESTORED);
		expect(recorded(restored)).to.equal(null);
		// The other side's: refused, and the other side is told why.
		const { port } = devices[other];
		port.assertCanStart(id, made.script(other));
		port.start(id, made.script(other));
		await settled(
			() => devices.every((d) => d.reports.length),
			'both sides say that the close was refused'
		);
		for (const d of devices)
			expect(d.reports.join(' '), parent.name).to.include(RESTORED);
		expect(recorded(restored)).to.equal(null);
		expect(devices[restored].calls).to.deep.equal(['checkClose', 'checkClose']);
		for (const d of devices) expect(d.broadcast).to.deep.equal([]);
	} finally {
		stop(made);
	}
};

/**
 * The close of the other side, while side `asked` cannot read a row of its
 * store: refused, and on its record and signed by both once it can.
 */
const engineAsksAgain = async (
	e: Engine,
	parent: Parent,
	keys: [number, number],
	asked: 0 | 1
): Promise<void> => {
	const made = await pairOf(e, parent, keys);
	const { devices, s, mine } = made;
	const id = parent.sides[0].channelId;
	const other = asked ? 0 : 1;
	const { storage, calls } = devices[asked];
	const recorded = (): unknown =>
		(storage as { loadFinalSimpleClose(): unknown }).loadFinalSimpleClose();
	const store = s.stores[asked];
	store.transaction((tx) => tx.put(eraKey(id), 'not a row'));
	try {
		devices[other].port.start(id, made.script(other));
		await settled(
			() => devices.every((d) => d.reports.length),
			'both sides say that the close was refused'
		);
		mine(5);
		expect(calls).to.deep.equal(['checkClose']);
		expect(recorded()).to.equal(null);
		store.transaction((tx) => tx.remove(eraKey(id)));
		mine(1);
		await settled(
			() => devices.every((d) => d.broadcast.length),
			'both sides sign the close'
		);
		expect(calls.slice(0, 2)).to.deep.equal(['checkClose', 'checkClose']);
		expect(calls).to.include('retainClose');
		const [[ours], [theirs]] = devices.map((d) => d.broadcast);
		expect(ours.equals(theirs), parent.name).to.equal(true);
	} finally {
		stop(made);
	}
};

describe("E1: a cooperative close by the engine's own code (#202 TC3)", function () {
	this.timeout(600000);
	let e: Engine | undefined;
	before(function () {
		e = revocable() ? engine() : undefined;
		if (!e) this.skip();
	});

	it('an opening, started by either side: agreed, retained, signed, confirmed and imported at both', async () => {
		const { opening } = await openedParent();
		for (const starter of [0, 1] as const)
			await engineClose(e!, opening, [41, 42], starter);
	});

	it('hosts that take no payments close too, though their engine lists them no channel', async () => {
		const { opening } = await openedParent();
		await engineClose(e!, opening, [41, 42], 0, false, false);
	});

	it('a wallet restored from a backup: refused before it is on record, by either side', async function () {
		if (!e!.asks) this.skip();
		const { opening } = await openedParent();
		for (const restored of [0, 1] as const)
			await engineRefuses(e!, opening, [41, 42], restored);
	});

	it("a refusal that passes: the peer's close is asked again 6 blocks later, and goes through", async function () {
		if (!e!.asks) this.skip();
		const { opening } = await openedParent();
		for (const asked of [0, 1] as const)
			await engineAsksAgain(e!, opening, [41, 42], asked);
	});

	it('a conversion era after rounds', async () => {
		const era = await world(1, '4');
		const record = recordFunding(era);
		const paid = {
			...era,
			seats: pair(era.seats.map((x) => copyOf(x, rowsOf(x.store))))
		};
		const last = await paidRounds(paid, record, 'the engine closes');
		await engineClose(
			e!,
			eraParent(
				paid,
				'after rounds, by the engine',
				{ ...seedAt(era), state: last.state, prior: last.digest },
				lockedUnits(record),
				70n
			),
			[CANDIDATE[0], CANDIDATE[1]],
			1,
			true
		);
	});
});
