import * as ecc from '@bitcoinerlab/secp256k1';
import type { Wallet } from 'beignet';
import { BIP32Factory, type BIP32Interface } from 'bip32';
import { Transaction } from 'bitcoinjs-lib';
import { createHash } from 'crypto';
import { createRequire } from 'module';
import { address, asset, lightning, proof, tapchannelmsg } from 'doberge';
import { pub } from '../../../tests/unit/dual_funding_fixtures';
import { peerFormat } from '../../../tests/unit/joint_format';
import {
	askedHeight,
	hrp,
	inSetting,
	jointNetwork,
	type JointNetworkName
} from '../../../tests/unit/joint_network';
import { TestKeys } from '../../../tests/unit/tapgarden_fixtures';
import {
	BeignetKeys,
	MemoryKeyIndexStore,
	TAP_KEY_PURPOSE,
	tapKeyPath
} from '../src/keys';
import {
	createAssetLightningHost,
	type AssetConversionLimits,
	type AssetLightningHost,
	type AssetLightningStartOptions,
	type AssetLightningWallet
} from '../src/lightning';
import {
	assetLightningBackup,
	restoreAssetLightningBackup
} from '../src/lightning-backup';
import type { DualCloseHost } from '../src/lightning-dual-close';
import type { DualConversionHost } from '../src/lightning-dual-conversion';
import { conversionAttemptKey } from '../src/lightning-dual-conversion-store';
import type { DualFundingWallet } from '../src/lightning-dual-funding';
import {
	hex,
	type DualFundingPolicy
} from '../src/lightning-dual-funding-data';
import type { IAssetOpeningPayout } from '../src/lightning-engine';
import {
	allRows,
	checkClose,
	eraParent,
	importParent,
	lockedUnits,
	NO_HISTORY,
	receiptOf,
	Session,
	type Parent
} from './lightning-close-world';
import {
	addOf,
	adoptOf,
	changeCoin,
	childFunding,
	convertedOf,
	engineSeedDigest,
	fulfilOf,
	htlcOf,
	IDS,
	issuanceOf,
	mineOf,
	pair,
	partsOf,
	recordFunding,
	roundParent,
	rowsOf,
	runEraRound,
	seatOf,
	sha,
	spliceIn,
	spliceOf,
	spliceOut,
	spoken,
	taker,
	takerRole,
	type Era,
	type EraFunding,
	type Logical,
	type Ran,
	type Spliced
} from './lightning-conversion-era-world';
import { NOW } from './lightning-conversion-fixture';
import { COINS, signingWallet } from './lightning-conversion-signing';
import {
	closeOnCandidate,
	confirm,
	freighterOf,
	freighterOver,
	retract,
	staged,
	verify,
	type Staged
} from './lightning-conversion-staging';
import {
	adoptedSplice,
	mintedCoin,
	openChannel,
	type World
} from './lightning-conversion-world';
import { exerciseUpdate } from './lightning-dual-update-world';
import { fakeNode } from './lightning-fakes';
import {
	dualFundingWallet,
	jointRecord,
	madeBy,
	type Makers
} from './lightning-joint-hosts';
import {
	finished,
	openers,
	signed,
	type Openers
} from './lightning-opening-world';

/*
 * The whole life of wallets with jointly funded channels, on the network of
 * `joint_network.ts`: a channel opened with an asset, one that switches to
 * the asset, pays both ways, is spliced and switches back, and copies of it
 * that close together and by force. Every host in it is a whole one, made
 * and started by `createAssetLightningHost` as an app does it, and asked
 * through what it hands the engine; it is made again over its store between
 * the steps. The keys are Beignet's own, and throw on a path of another
 * network. The chain and the wallets' coins are fakes.
 */

type Store = lightning.LightningStore;
type DualHook = NonNullable<
	AssetLightningHost['attachment']['auxiliaryChannels']['dualFunding']
>;

const bip32 = BIP32Factory(ecc);

/** A wallet's keys as Beignet's own derive them, from no path but its network's. */
class WalletKeys extends TestKeys {
	private readonly own: BeignetKeys;
	private readonly at: (path: string) => BIP32Interface;

	constructor(seed = Buffer.alloc(32, 7)) {
		super(seed);
		const { beignet, coinType } = jointNetwork();
		const root = bip32.fromSeed(seed);
		this.at = (path): BIP32Interface => {
			if (!path.startsWith(`m/${TAP_KEY_PURPOSE}'/${coinType}'/0'/`))
				throw Error(`a key of another network: ${path}`);
			return root.derivePath(path);
		};
		this.own = new BeignetKeys(
			{
				network: beignet,
				account: 0,
				getBip32Interface: async (): Promise<unknown> => ({
					isErr: (): boolean => false,
					value: { derivePath: this.at }
				})
			} as unknown as Wallet,
			new MemoryKeyIndexStore()
		);
	}
	override priv({ family, index }: Parameters<TestKeys['priv']>[0]): Buffer {
		return this.at(tapKeyPath(jointNetwork().coinType, family, index))
			.privateKey!;
	}
	override deriveNextKey(
		family: number
	): ReturnType<TestKeys['deriveNextKey']> {
		return this.own.deriveNextKey(family);
	}
	override isLocalKey(
		key: Parameters<TestKeys['isLocalKey']>[0]
	): Promise<boolean> {
		return this.own.isLocalKey(key);
	}
	override signVirtualTx(
		request: Parameters<TestKeys['signVirtualTx']>[0]
	): Promise<Buffer> {
		return this.own.signVirtualTx(request);
	}
}

/** A value as JSON has it, its bytes in hex and its functions left out. */
const plain = (value: unknown): unknown => {
	if (typeof value === 'bigint') return `${value}n`;
	if (value instanceof Uint8Array) return Buffer.from(value).toString('hex');
	if (value instanceof Map)
		return [...value].map(([k, v]) => [plain(k), plain(v)]);
	if (Array.isArray(value)) return value.map(plain);
	if (!value || typeof value !== 'object') return value;
	if (typeof (value as Transaction).toHex === 'function')
		return (value as Transaction).toHex();
	return Object.fromEntries(
		Object.entries(value)
			.filter(([, v]) => v !== undefined && typeof v !== 'function')
			.sort(([a], [b]) => (a < b ? -1 : 1))
			.map(([k, v]) => [k, plain(v)])
	);
};
const digestOf = (value: unknown): string =>
	createHash('sha256')
		.update(JSON.stringify(plain(value)) ?? '')
		.digest('hex');

/** What a life leaves behind, its bytes by their SHA-256. */
export interface Told {
	/**
	 * By act: every answer of every host, in each host's own order, and each
	 * store that the act changed, with the number of its rows.
	 */
	acts: Record<
		string,
		{ answers: Record<string, string>; stores: Record<string, string> }
	>;
	/** What both sides of a channel sign, or keep, under a tag of the network. */
	tags: Record<string, string>;
	/** An address of the wallet, and the keys that it derived last. */
	address: string;
	keys: string[];
	/** What the hosts said to `onError`. */
	said: string[];
}
/** Everything that `Told` has a digest of, in the clear. */
export type Clear = Record<string, unknown>;
export interface NetworkLife {
	told: Told;
	clear: Clear;
	/** By act: what the hosts asked of their chain, in order. */
	asked: Record<string, string[]>;
	/** How often the library was given each address prefix. */
	prefixes: Record<string, number>;
}

/** Counts the prefixes that both copies of the library are given while `run` runs. */
const countingPrefixes = async <T>(
	prefixes: NetworkLife['prefixes'],
	run: () => Promise<T>
): Promise<T> => {
	const undo = ['dist', 'src'].map((copy) => {
		// Every packet and every derivation path in one passes this check.
		const tappsbt = createRequire(__filename)(
			`../../../${copy}/tappsbt/interface`
		) as { checkChainParamsHrp: (hrp: string) => string };
		const check = tappsbt.checkChainParamsHrp;
		tappsbt.checkChainParamsHrp = (given): string => {
			prefixes[given] = (prefixes[given] ?? 0) + 1;
			return check(given);
		};
		return (): void => {
			tappsbt.checkChainParamsHrp = check;
		};
	});
	try {
		return await run();
	} finally {
		for (const u of undo) u();
	}
};

/**
 * What a life looks like without its bytes: every name, count, amount and
 * yes or no that its hosts answered or stored, so that two networks can be
 * held against each other. Heights are left out as well: a coin waits for
 * six blocks where regtest's waits for one.
 */
export const formOf = (value: unknown): unknown => {
	if (typeof value === 'string') {
		if (/^[[{"]/.test(value)) return formOf(JSON.parse(value));
		if (/^\d{1,15}$/.test(value)) return value;
		return value
			.replace(/^[\w+/]{16,}=*$/, 'bytes')
			.replace(/[0-9a-f]{40,}/g, '#');
	}
	if (Array.isArray(value)) return value.map(formOf);
	if (!value || typeof value !== 'object') return value;
	return Object.entries(value)
		.map(([key, v]): [string, unknown] => [
			key.replace(/[0-9a-f]{40,}/g, '#'),
			/^at$|height$/i.test(key) ? 'a height' : formOf(v)
		])
		.map((row): [string, unknown] => [JSON.stringify(row), row])
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([, row]) => row);
};

/** A header, a transaction, an outpoint or a script that the chain is asked about, in short. */
const named = (value: unknown): string => {
	if (!value || typeof value !== 'object') return String(value);
	const { merkleRoot, txIn, hash, index } = value as Record<string, unknown>;
	if (merkleRoot)
		return `header ${hex(proof.blockHash(value as proof.BlockHeader)).slice(0, 16)}`;
	if (txIn)
		return `transaction ${hex(proof.txid(value as proof.MsgTx)).slice(0, 16)}`;
	if (hash) return `output ${hex(hash as Buffer).slice(0, 16)}:${index}`;
	return hex(value as Buffer).slice(0, 16);
};

/** An interval that a host has set, which runs when the life says so. */
interface Held {
	look: () => void;
	ms: number;
}
/** Runs `run`, whose intervals wait in `held` for the life to run them. */
const holdingIntervals = async <T>(
	held: Set<Held>,
	run: () => Promise<T>
): Promise<T> => {
	const { setInterval: set, clearInterval: clear } = globalThis;
	globalThis.setInterval = ((look: () => void, ms: number) => {
		const timer = { look, ms, unref: (): unknown => timer };
		held.add(timer);
		return timer;
	}) as unknown as typeof setInterval;
	globalThis.clearInterval = ((timer: Held | undefined): void => {
		if (timer && !held.delete(timer)) clear(timer as unknown as NodeJS.Timeout);
	}) as typeof clearInterval;
	try {
		return await run();
	} finally {
		globalThis.setInterval = set;
		globalThis.clearInterval = clear;
	}
};
/** How often a host looks at its payouts. */
const PAYOUT_LOOK_MS = 3000;

/** One wallet's Lightning host over a store that a world made, as an app has it. */
class WholeHost {
	private host!: AssetLightningHost;
	private over?: [AssetLightningWallet, Partial<AssetLightningStartOptions>];
	policy: Partial<DualFundingPolicy> = {};

	constructor(
		private readonly life: Life,
		readonly name: string,
		readonly store: Store
	) {
		this.make();
	}
	private make(): void {
		// On mainnet a host has started over the store before its first channel.
		const { name, provenBlocks } = jointRecord();
		if (provenBlocks) this.store.transaction((tx) => tx.put(NAMED, name));
		this.host = createAssetLightningHost({
			store: this.store,
			hrp: hrp(),
			...askedHeight(),
			now: () => NOW,
			onError: this.said,
			dualFunding: {
				contribution: (...args) => this.policy.contribution?.(...args),
				selectContribution: (...args) =>
					this.policy.selectContribution!(...args),
				selectSplice: (...args) => this.policy.selectSplice!(...args),
				assetSpliceRecovery: true,
				assetSplicePayments: true,
				assetConversion: {
					feerateMarginPerKw: 250,
					limits: this.life.limits?.(this.name)
				},
				assetClose: true
			}
		});
		const node = fakeNode([], () => NOW);
		Object.assign(node, {
			getPeerCustomRecords: peerFormat,
			getCurrentBlockHeight: () => this.life.height
		});
		this.host.attachment.bind(node);
	}
	private readonly said = (error: unknown): void => {
		this.life.told.said.push(`${this.name}: ${spoken(error)}`);
	};
	/** Starts it over `wallet`, once: over another wallet it is made again. */
	start(
		wallet: AssetLightningWallet,
		options: Partial<AssetLightningStartOptions> = {}
	): void {
		if (this.over?.[0] === wallet) return;
		if (this.over) this.end();
		this.over = [wallet, options];
		this.run();
	}
	private run(): void {
		const [wallet, options] = this.over!;
		// The bitcoin side of a world's wallet may come after its host's start.
		const whole = Object.create(this.life.heard(this.name, wallet), {
			anchor: { get: () => wallet.anchor ?? {} }
		}) as AssetLightningWallet;
		this.host.start(whole, {
			fetchProvenance: options.fetchProvenance ?? NO_HISTORY.fetchProvenance,
			now: () => NOW,
			onError: this.said
		});
	}
	/** Closes it, and makes the next one over the store as it is. */
	private end(): void {
		this.host.close();
		this.make();
	}
	/** What a restart of the app does. */
	restart(): void {
		this.end();
		if (this.over) this.run();
	}
	close(): void {
		this.end();
		this.over = undefined;
	}
	/**
	 * What the service asks of the conversions at each block, and waits for:
	 * `held` are channels that the engine holds, `closed` are switches whose
	 * channel is closed.
	 */
	async passes(held: string[] = [], closed: string[] = []): Promise<void> {
		const { conversions } = (
			this.host.service() as unknown as {
				options: { conversions: DualConversionHost };
			}
		).options;
		await conversions.revertPass();
		await conversions.settlePass(held);
		await conversions.importPass();
		await conversions.reanchorPass();
		await conversions.closedPass(closed);
		await conversions.prunePass();
	}
	private get hook(): Record<string, unknown> {
		return this.host.attachment.auxiliaryChannels
			.dualFunding as DualHook as unknown as Record<string, unknown>;
	}
	/**
	 * What the engine is handed, each answer noted, as the part of a host
	 * that a world would have made alone. `own` stands beside it.
	 */
	as<T extends object>(own: Partial<T>): T {
		return new Proxy(own, {
			get: (_, name): unknown => {
				if (name in own) return own[name as keyof T];
				if (typeof name !== 'string' || !(name in this.hook)) return undefined;
				return (...args: unknown[]): unknown =>
					this.life.noted(`${this.name} ${name}`, () =>
						(this.hook[name] as (...args: unknown[]) => unknown)(...args)
					);
			}
		}) as T;
	}
}

/** Where a store has the name of its network, on mainnet. */
const NAMED = 'tap/network/v1';
/** The rows of a store, without the one that only mainnet's have. */
const rowsIn = (store: Store): Record<string, string> => {
	const { [NAMED]: _, ...rows } = allRows(store);
	return rows;
};
const PLAN = ['consent', 'authorize', 'finalize'] as const;
/** The bytes of the life's own attempts, and of its splice. */
const [THERE, BACK, CLOSED, UNDONE] = [0x14, 0xc0, 0xc1, 0xc2];
const SPLICE_TAG = 0x63;
const [EXACT, REST] = [
	{ assets: [], relativeSatoshis: 0n, maximumFeeSats: 0n },
	(): never => {
		throw Error('Unexpected opening');
	}
];

class Life {
	/** `limits` are those of each host by its name. Left out, no host has any. */
	constructor(
		readonly limits?: (host: string) => AssetConversionLimits | undefined
	) {}
	readonly told: Told = {
		acts: {},
		tags: {},
		address: '',
		keys: [],
		said: []
	};
	readonly clear: Clear = {};
	readonly asked: NetworkLife['asked'] = {};
	/** The height that the engine tells its hosts. */
	height = 100;
	readonly intervals = new Set<Held>();
	private readonly chains = new WeakMap<
		object,
		AssetLightningWallet['chain']
	>();
	private readonly hosts = new Map<Store, WholeHost>();
	private readonly kept = new Map<WholeHost, string>();
	private name = '';
	private counts = new Map<string, number>();

	/** The host over `store`, made where it has none. */
	host(store: Store): WholeHost {
		let whole = this.hosts.get(store);
		if (!whole) {
			whole = new WholeHost(this, `host ${this.hosts.size + 1}`, store);
			this.hosts.set(store, whole);
		}
		return whole;
	}
	/** `wallet`, with a note of all that it asks of its chain. */
	heard(name: string, wallet: AssetLightningWallet): AssetLightningWallet {
		const listening = (): AssetLightningWallet['chain'] => {
			const { chain } = wallet;
			let heard = this.chains.get(chain);
			if (!heard) {
				heard = new Proxy(chain, {
					get: (_, at): unknown => {
						if (at === 'proveBlocksWith') return () => undefined;
						const real = chain[at as keyof typeof chain] as unknown;
						// No host starts without it over a chain that proves blocks.
						if (at === 'spender' && !real && chain.provenBlocks)
							return async () => undefined;
						if (typeof real !== 'function') return real;
						return (...args: unknown[]): unknown => {
							this.asked[this.name].push(
								[name, at, ...args.map(named)].join(' ')
							);
							return (real as (...args: unknown[]) => unknown).apply(
								chain,
								args
							);
						};
					}
				});
				this.chains.set(chain, heard);
			}
			return heard;
		};
		return Object.create(wallet, {
			chain: { get: listening }
		}) as AssetLightningWallet;
	}
	/** Every host's look at its payouts, once and to its end, which changes none of their stores. */
	async lookAtPayouts(name: string): Promise<void> {
		this.name = name;
		this.asked[name] = [];
		const before = this.rows();
		for (const { look, ms } of [...this.intervals])
			if (ms === PAYOUT_LOOK_MS) look();
		for (let turn = 0; turn < 50; turn++)
			await new Promise((resolve) => setImmediate(resolve));
		if (this.rows() !== before) throw Error(`${name}: a store changed`);
	}
	private rows(): string {
		return digestOf([...this.hosts.keys()].map(rowsIn));
	}
	/** The parts that the worlds make, each of a whole host. */
	readonly makers: Makers = {
		conversion: (store) => {
			const whole = this.host(store);
			return whole.as<DualConversionHost>({
				policy: { feerateMarginPerKw: 250 },
				// The host has linked its own quote book and node.
				link: () => undefined,
				attach: async (wallet, _onError, verification) =>
					whole.start(wallet, verification)
			});
		},
		funding: (wallet, store, policy, options) => {
			const whole = this.host(store);
			whole.policy = policy;
			whole.start(wallet, options);
			return whole.as<DualFundingWallet>({ close: () => whole.close() });
		},
		close: (store) => {
			const whole = this.host(store);
			return whole.as<DualCloseHost>({
				attach: (wallet, verification) => whole.start(wallet, verification)
			});
		}
	};
	restart(stores: readonly Store[]): void {
		for (const store of stores) this.host(store).restart();
	}

	private note(name: string, value: unknown): void {
		this.told.acts[this.name].answers[name] = digestOf(value);
		this.clear[`${this.name}, ${name}`] = plain(value);
	}
	/** Runs `ask`, and notes its answer under its number among those of `name`. */
	noted(name: string, ask: () => unknown): unknown {
		const n = (this.counts.get(name) ?? 0) + 1;
		this.counts.set(name, n);
		const at = n > 1 ? `${name} ${n}` : name;
		const answer = (value: unknown): unknown => {
			this.note(at, value);
			if (
				!value ||
				typeof (value as { consent?: unknown }).consent !== 'function'
			)
				return value;
			// A plan's steps are answers too, and it carries what is signed.
			const plan = value as Record<string, (...args: unknown[]) => unknown> & {
				digest: Buffer;
			};
			const kind = name.replace(/^host \d+ prepare/, '') || 'Opening';
			const tag = `${this.name}: ${kind.toLowerCase()}`;
			this.told.tags[`${tag} layout`] = hex(plan.digest);
			return {
				...plan,
				...Object.fromEntries(
					PLAN.map((step) => [
						step,
						async (...args: unknown[]): Promise<unknown> => {
							const made = await this.noted(`${at} ${step}`, () =>
								plan[step](...args)
							);
							if (step === 'finalize')
								this.told.tags[`${tag} proofs`] = hex(
									(made as { proofDigest: Buffer }).proofDigest
								);
							return made;
						}
					])
				)
			};
		};
		const refused = (error: unknown): never => {
			this.note(at, `refused: ${spoken(error)}`);
			throw error;
		};
		try {
			const value = ask();
			return value instanceof Promise
				? value.then(answer, refused)
				: answer(value);
		} catch (error) {
			return refused(error);
		}
	}
	/** One step of the life: what its hosts answered, and what it changed in their stores. */
	async act<V>(name: string, run: () => Promise<V>): Promise<V> {
		this.name = name;
		this.counts = new Map();
		const act: Told['acts'][string] = { answers: {}, stores: {} };
		this.told.acts[name] = act;
		this.asked[name] = [];
		const value = await run();
		for (const whole of this.hosts.values()) {
			const rows = rowsIn(whole.store);
			const digest = `${Object.keys(rows).length} ${digestOf(rows)}`;
			if (this.kept.get(whole) === digest) continue;
			this.kept.set(whole, digest);
			act.stores[whole.name] = digest;
			this.clear[`${name}, ${whole.name} store`] = rows;
		}
		return value;
	}
	/** A fact of the act that no host answered. */
	fact(name: string, value: unknown): void {
		this.note(name, value);
	}
}

const ownCoins = {
	signs: true as const,
	at: (step: 'verified' | 'prepared', w: World): void => {
		if (step === 'verified') signingWallet(w, COINS);
	}
};
const parties = (x: Staged): [Staged['giver'], Staged['taker']] => [
	x.giver,
	x.taker
];
const eraStores = (era: Era): Store[] => era.seats.map((s) => s.store);

/** Both sides' lock of a switch, its hosts made again before each. */
const locked = async (life: Life, x: Staged): Promise<void> => {
	for (const p of parties(x)) {
		life.restart([p.s.store]);
		await verify(x, p);
		life.restart([p.s.store]);
		await confirm(x, p);
		await life.host(p.s.store).passes();
	}
};

interface Head {
	ran: Ran;
	state: bigint;
	digest: Buffer;
}
/** One payment of the era: its HTLC added in a round and settled in the next. */
const paid = async (
	life: Life,
	era: Era,
	f: EraFunding,
	from: number,
	id: bigint,
	units: bigint,
	at: Pick<Head, 'state' | 'digest'>
): Promise<Head> => {
	const assetId = hex(issuanceOf(era));
	const name = `life ${from} ${id}`;
	const htlc: Logical = { offerer: from, id, units, preimage: sha(name) };
	const [one, two] = [sha(`${name} added`), sha(`${name} settled`)];
	await runEraRound(era, f, {
		state: at.state + 1n,
		digest: one,
		priorDigest: at.digest,
		changes: (me) => [addOf(htlc, me, assetId)],
		htlcs: (me) => [htlcOf(htlc, me, assetId)]
	});
	life.restart(eraStores(era));
	const ran = await runEraRound(era, f, {
		state: at.state + 2n,
		digest: two,
		priorDigest: one,
		changes: (me) => [fulfilOf(htlc, me)],
		htlcs: () => []
	});
	life.restart(eraStores(era));
	return { ran, state: at.state + 2n, digest: two };
};

/** The way from the channel's plain funding to `child`, as the engine hands it to a claim. */
const lineage = (
	era: Era,
	child: Spliced
): NonNullable<IAssetOpeningPayout['fundingLineage']> => {
	const { exits, b } = partsOf(
		rowsOf(era.seats[0].store),
		era.seats[0].attempt
	);
	return [
		{
			parentTxid: exits.parent.fundingTxid,
			parentOutputIndex: exits.parent.outputIndex,
			fundingTxid: b.fundingTxid,
			fundingOutputIndex: b.outputIndex,
			fundingTxHex: b.funding.fundingTxHex
		},
		{
			parentTxid: b.fundingTxid,
			parentOutputIndex: b.outputIndex,
			fundingTxid: child.candidate.getId(),
			fundingOutputIndex: child.index,
			fundingTxHex: child.candidate.toHex()
		}
	];
};
/** The opening of a channel that began with bitcoin alone, which no host here saw. */
const plainOpening = (): string => {
	const tx = new Transaction();
	tx.version = 2;
	tx.addInput(Buffer.alloc(32, 9), 0);
	tx.addOutput(
		Buffer.concat([Buffer.of(0x51, 0x20), Buffer.alloc(32, 8)]),
		100_000
	);
	return tx.toHex();
};
/** Side `i`'s claim of its own units on the commitment of `closer`, once it confirmed. */
const claimOf = (
	era: Era,
	child: Spliced,
	f: EraFunding,
	head: Head,
	i: number,
	closer: number
): IAssetOpeningPayout => {
	const holder = i === closer ? 'local' : 'remote';
	const view = head.ran.rounds[i].members[0][holder];
	const { proofs } = head.ran.evidence[i][holder];
	const decoded = tapchannelmsg.decodeCommitment(proofs);
	const own = holder === 'local' ? decoded.localAssets : decoded.remoteAssets;
	const funding = {
		fundingTxid: child.candidate.getId(),
		fundingOutputIndex: child.index
	};
	const stateNumber = String(head.state);
	return {
		walletGeneration: 5,
		fundingLineage: lineage(era, child),
		virtualPayout: {
			channelId: era.seats[i].channelId,
			...funding,
			stateNumber,
			revocationPubkey: view.keys.revocationPubkey
		},
		update: { roundDigest: hex(head.digest), stateNumber, ...funding },
		candidate: {
			channelId: era.seats[i].channelId,
			fundingTxHex: plainOpening(),
			fundingOutputIndex: 0,
			isInitiator: i === 0,
			minimumDepth: 3,
			inputs: []
		},
		fundingProofs: f.proofs,
		exitProofs: proofs,
		holder,
		parent: head.ran.exact[i][holder],
		outputIndex: own[0].proof.inclusionProof.outputIndex,
		delay: holder === 'local' ? 12 : 1,
		feeRate: 1,
		signSweep: (): Buffer[] => [Buffer.alloc(64)]
	};
};
const sent = async (env: Parent['env'], tx: Transaction): Promise<void> => {
	const msg = proof.decodeTx(tx.toBuffer());
	await env.wallet.broadcast(msg);
	await env.chain.waitForConfirmation(msg);
};

/** The asset life of a channel that began with bitcoin alone, to its last switch. */
const switched = async (life: Life): Promise<void> => {
	const era = await life.act('switch to the asset', async () => {
		const x = await staged({
			toAsset: true,
			change: true,
			takerRole: 'acceptor',
			room: 10n,
			parentState: '4',
			attempt: THERE,
			...ownCoins
		});
		await locked(life, x);
		const seats = parties(x)
			.map((p) => seatOf(x, p, 'life'))
			.sort((a, b) => a.me - b.me);
		return { name: 'life', x, N: 4n, seats: pair(seats) } satisfies Era;
	});
	const [from, to] = [taker(era).me, 1 - taker(era).me];
	const [first] = era.seats;
	const record = recordFunding(era);
	const there = await life.act('pay one way', () =>
		paid(life, era, record, from, IDS[from], 70n, {
			state: era.N,
			digest: engineSeedDigest(
				rowsOf(first.store),
				first.attempt,
				first.channelId,
				IDS
			)
		})
	);
	const and = await life.act('pay the other way', () =>
		paid(life, era, record, to, IDS[to], 20n, there)
	);
	const coin = BigInt((await changeCoin(era)).amount);
	const child = await life.act('splice units out and in', async () => {
		const [out, into] = [spliceOut(era), spliceIn(era, coin)];
		const spliced = await spliceOf(era, {
			tag: SPLICE_TAG,
			initiator: from,
			select: (me) => (me === from ? out : into)(me),
			stateNumber: and.state,
			priorDigest: and.digest,
			parents: pair(era.seats.map((s) => roundParent(s, record, and.ran))),
			until: 'signed'
		});
		life.restart(eraStores(era));
		await mineOf(era, spliced);
		await adoptOf(era, spliced);
		life.restart(eraStores(era));
		return spliced;
	});
	const funding = childFunding(era, child);
	const head = await life.act('pay after the splice', () =>
		paid(life, era, funding, from, IDS[from] + 1n, 5n, and)
	);
	/** The channel as it stands, over copies of its stores. */
	const copied = (name: string): ReturnType<typeof importParent> =>
		importParent(
			eraParent(
				era,
				name,
				{
					outpoint: funding.outpoint,
					fundingKeys: pair(child.keys.map(pub)),
					state: head.state,
					prior: head.digest
				},
				lockedUnits(funding),
				70n - 20n + coin + 5n
			)
		);

	await life.act('close together', async () => {
		const parent = await copied('close together');
		const s = await Session.of(parent);
		s.attempt = sha('life close');
		for (const w of s.watched) w.kept = [];
		await s.until('finalize');
		await checkClose(s);
		s.restart();
		await s.both((i) => s.retainOne(i));
		s.restart();
		s.parent.env.chain.mine(5);
		for (const i of [0, 1]) await s.hosts[i].confirmClose(receiptOf(s, i));
		for (const [i, { stores }] of parent.imports.entries())
			life.fact(`side ${i}`, await stores.assets.listAssets());
	});

	await life.act('close by force', async () => {
		const parent = await copied('close by force');
		await sent(parent.env, head.ran.exact[from].local);
		for (const i of [from, to]) {
			const { store, channelId, ...side } = parent.sides[i];
			// A claim comes home through the wallet's own import.
			const wallet = Object.create(side.wallet, {
				freighter: {
					value: freighterOver(life.heard(`side ${i}`, side.wallet))
				}
			}) as AssetLightningWallet;
			const open = (at: Store): DualFundingWallet =>
				dualFundingWallet(
					wallet,
					at,
					{
						contribution: () => undefined,
						selectContribution: REST,
						selectSplice: async () => EXACT
					},
					NO_HISTORY
				);
			const claim = claimOf(era, child, funding, head, i, from);
			const at = [channelId, claim.parent.getId(), claim.outputIndex] as const;
			const { network, ...frame } = assetLightningBackup(store);
			life.fact(`side ${i} backup`, frame);
			const sweep = await open(store).recoverOutput(claim);
			if (!sweep) throw Error('a claim that pays nothing');
			life.restart([store]);
			const receipt = open(store).outputRecoveryReceipt(...at, sweep);
			await sent(parent.env, sweep);
			await open(store).restoreOutputReceipt(...at, sweep, receipt!);
			life.fact(
				`side ${i}`,
				await parent.imports[i].stores.assets.listAssets()
			);
			// A device that has the backup alone makes a claim of its own.
			const restored = new lightning.MemoryLightningStore();
			restoreAssetLightningBackup(
				restored,
				{ network, ...frame },
				{
					assetConversion: true,
					network,
					now: () => NOW
				}
			);
			life.fact(
				`side ${i} restored`,
				!!(await open(restored).recoverOutput(claim))
			);
			open(restored).close();
		}
	});

	// Both claims are home. Their hosts look again every three seconds.
	await life.lookAtPayouts('look at the payouts');
	await life.lookAtPayouts('look again');
	life.height++;
	await life.lookAtPayouts('look after a block');

	await life.act('switch back to bitcoin', async () => {
		const x = await staged({
			toAsset: false,
			takerRole: takerRole(era),
			attempt: BACK,
			...ownCoins,
			converted: convertedOf(era, {
				state: head.state,
				parents: pair(era.seats.map((s) => roundParent(s, funding, head.ran)))
			})
		});
		await locked(life, x);
		// Its block leaves the chain, and a later one has it again.
		x.env.chain.reorgOut(x.tx);
		for (const p of parties(x)) await retract(x, p);
		await x.env.chain.waitForConfirmation(x.tx, 6);
		for (const p of parties(x)) {
			life.restart([p.s.store]);
			await life.host(p.s.store).passes();
			life.fact(
				p === x.giver ? 'giver' : 'taker',
				await p.s.wallet.stores.assets.listAssets()
			);
		}
	});

	await life.act('addresses and keys', async () => {
		const issuance = asset.decodeAsset(
			Buffer.from(era.x.w.minted.record.asset, 'hex')
		);
		const { p } = first;
		life.told.address = address.encodeAddress(
			await freighterOf(p).createAddress({
				genesis: issuance.genesis,
				amount: 1n,
				proofCourierAddr: 'universerpc://localhost:10029'
			})
		);
		for (const family of [212, 213])
			life.told.keys.push(
				hex((await p.s.wallet.keys.deriveNextKey(family)).pubKey)
			);
	});
};

/** Two switches whose block came with no lock: the channel closed, or the switch was undone. */
const unlocked = async (life: Life): Promise<void> => {
	await life.act('close before the lock', async () => {
		const x = await staged({
			toAsset: true,
			change: true,
			attempt: CLOSED,
			...ownCoins
		});
		await x.env.chain.waitForConfirmation(x.tx, 6);
		// A commitment spent the new funding.
		closeOnCandidate(x);
		for (const p of parties(x)) {
			life.restart([p.s.store]);
			await life.host(p.s.store).passes([], [hex(x.w.attempt)]);
		}
	});
	await life.act('mined after it was undone', async () => {
		const x = await staged({
			toAsset: true,
			change: true,
			attempt: UNDONE,
			...ownCoins
		});
		await x.env.chain.waitForConfirmation(x.tx, 6);
		for (const p of parties(x)) {
			const { channelId, peer } = p.s.ctx;
			await p.s.host.revertConversionFunding({
				channelId,
				peer,
				attempt: Buffer.from(x.w.attempt),
				cause: 'conflict',
				direction: 'to-asset',
				finalDigest: x.digest,
				fundingTxid: x.txid,
				fundingOutputIndex: x.index,
				conflictTxid: 'c0'.repeat(32),
				conflictHeight: x.block.height + 2,
				inputIndex: 0,
				localInput: p === x.giver
			});
			life.restart([p.s.store]);
			await life.host(p.s.store).passes([channelId]);
		}
	});
};

/** The life of a channel that both sides fund with the asset. */
const opened = async (life: Life): Promise<void> => {
	const o: Openers = await openers();
	const stores = o.sides.map((s) => s.store);
	await life.act('open with the asset', async () => {
		const hosts = o.hosts();
		const raws = await o.propose(hosts);
		life.restart(stores);
		await o.both((i) => hosts[i].describe(o.ctx(i), raws));
		const signatures = await signed(o, hosts, raws);
		life.restart(stores);
		const { funding, candidate } = await finished(o, hosts, raws, signatures);
		life.restart(stores);
		await o.both((i) =>
			hosts[i].confirmFunding(candidate(i), funding.fundingProofs)
		);
		for (const [i, { stores: wallet }] of o.sides.entries())
			life.fact(`side ${i}`, await wallet.assets.listAssets());
	});
};

/**
 * Limits with what a life does at their edges: the least and the most that a
 * wallet gives for units in it, and the block in which its asset was issued.
 */
const lifeLimits = async (): Promise<AssetConversionLimits> => {
	const history = proof.decodeFile((await mintedCoin()).file);
	const { blockHeight, blockHeader } = proof.fileProofAt(history, 0);
	return {
		leastSats: 383_000,
		mostSats: 582_000,
		issuedFrom: { height: blockHeight, time: blockHeader.timestamp }
	};
};
const ownKeys = { keys: (seed?: Buffer<ArrayBuffer>) => new WalletKeys(seed) };

/** What came of a switch to the asset that one side's host refuses. */
export interface Refused {
	/** Why, by that host. */
	text: string;
	/** How far the switch is on record there. */
	state?: string;
}
/**
 * A switch of 582,000 sats to the asset on mainnet, between two whole hosts
 * with the limits of its life, but for what `change` makes of one side's.
 */
export const limitedSwitch = async (
	side: 'taker' | 'giver',
	change: (limits: AssetConversionLimits) => Partial<AssetConversionLimits>,
	attempt: number
): Promise<Refused | undefined> =>
	inSetting({ network: 'mainnet', ...ownKeys }, async () => {
		const limits = await lifeLimits();
		// A world makes its taker first.
		const at = side === 'taker' ? 'host 1' : 'host 2';
		const life = new Life((host) => ({
			...limits,
			...(host === at && change(limits))
		}));
		return madeBy(life.makers, () =>
			holdingIntervals(life.intervals, async () => {
				let world: World | undefined;
				try {
					await life.act('a switch', () =>
						staged({
							toAsset: true,
							change: true,
							attempt,
							signs: true,
							at: (step, w) => {
								world = w;
								ownCoins.at(step, w);
							}
						})
					);
					return undefined;
				} catch (error) {
					const said = life.told.said.find((line) => line.startsWith(at));
					const text = (said ?? spoken(error)).replace(/^.*ERR_\w+ /, '');
					const row = world?.[side].store.transaction((tx) =>
						tx.get(conversionAttemptKey(hex(world!.attempt)))
					);
					return {
						text,
						...(row && {
							state: (JSON.parse(row) as { state: string }).state
						})
					};
				}
			})
		);
	});

/**
 * The life on `network`, from its beginning to its end: on mainnet with limits
 * at the edges of it. `test` is the test it runs in.
 */
export const networkLife = async (
	network: JointNetworkName,
	test: Mocha.Context
): Promise<NetworkLife> =>
	inSetting({ network, ...ownKeys }, async () => {
		let limits: AssetConversionLimits | undefined;
		const life = new Life(() => limits);
		const prefixes: NetworkLife['prefixes'] = {};
		const whole = async (): Promise<void> => {
			if (network === 'mainnet') limits = await lifeLimits();
			await opened(life);
			await life.act('splice an opened channel', async () => {
				await adoptedSplice(await openChannel());
			});
			await switched(life);
			await unlocked(life);
			await life.act('claim a payment under way', () =>
				exerciseUpdate.call(test, false, 0)
			);
		};
		await madeBy(life.makers, () =>
			countingPrefixes(prefixes, () => holdingIntervals(life.intervals, whole))
		);
		return { told: life.told, clear: life.clear, asked: life.asked, prefixes };
	});
