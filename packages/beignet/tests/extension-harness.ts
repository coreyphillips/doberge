import * as native from 'beignet/lightning';
import {
	createMemoryStorage,
	EAddressType,
	err,
	Network,
	ok,
	Wallet,
	type IWalletStorage
} from 'beignet';
import type { IBeignetExtension } from 'beignet/node';
import { createRequire } from 'module';
import net from 'net';
import path from 'path';
import tls from 'tls';
import { proof, tapfreighter, type lightning } from 'doberge';
import { unwrap } from '../src';
import type { BlockProver } from '../src/chain';
import {
	createAssetExtension,
	type AssetExtension,
	type AssetExtensionOptions
} from '../src/extension';
import { lightningStore, type LightningStoreBackend } from '../src/lightning';
import {
	assetLightningSupport,
	engineApi,
	type IConversionStatus
} from '../src/lightning-engine';
import type { StoredHtlc } from '../src/lightning-dual-update-state';
import { AssetRecoveryService } from '../src/lightning-recovery-service';
import { AssetLightningService } from '../src/lightning-service';
import {
	fakeOrdinaryChannel,
	fakeProfileChannel,
	FUNDED,
	FUNDED_ASSET,
	KEY,
	nodeOn,
	type FakeNode
} from './lightning-fakes';
import {
	MAINNET_SURFACES,
	statesMainnet
} from './lightning-close-service-fixture';
import { ofFinalWallet } from './lightning-engine-internals';
import { profileStore, type ProfileUnits } from './lightning-profile-fixture';

/** The engine's own loader and host of extensions, by file: no entry of Beignet exports the host. */
const engineFile = (name: string): Record<string, unknown> => {
	const load = createRequire(__filename);
	const root = path.dirname(load.resolve('beignet/package.json'));
	return load(path.join(root, 'dist', 'cli', name)) as Record<string, unknown>;
};

export interface Refusal extends Error {
	code?: string;
	extensionCode?: string;
	status?: number;
}
type Handler = (request: {
	body: object;
	query: URLSearchParams;
	idempotencyKey?: string;
}) => unknown;
/** What the daemon answers a refused route with. */
export interface Refused {
	code: string;
	status: number;
	message: string;
	details?: Record<string, unknown>;
}
/** What a test uses of the engine's `ExtensionHost`. */
export interface EngineHost {
	started: Promise<void>;
	attach(build: object): Promise<void>;
	auxiliarySupply():
		| {
				id: string;
				auxiliaryChannels: Record<string, unknown> & {
					dualFunding: Record<string, (...args: unknown[]) => unknown>;
				};
				fixedOutputFees?: object;
		  }
		| undefined;
	bindNode(node: unknown, provider?: string): void;
	startInBackground(): void;
	shutdown(limitMs?: number): Promise<void>;
	fenceForRebuild(): void;
	handler(id: string, route: string): Handler;
	describe(): {
		id: string;
		state: string;
		generation: number;
		error?: string;
		status?: unknown;
	}[];
	onEvent(listener: (name: string, data: unknown) => void): () => void;
}
const { ExtensionHost, extensionStorageView, extensionRefusal } = engineFile(
	'extension.js'
) as {
	ExtensionHost: new (
		extensions: readonly unknown[],
		options: object
	) => EngineHost;
	extensionStorageView: (
		id: string,
		current: () => unknown
	) => { storage: LightningStoreBackend };
	extensionRefusal: (error: unknown) => Refused | null;
};
export { extensionRefusal };
export const { loadExtensions } = engineFile('extension-loader.js') as {
	loadExtensions: (
		files: readonly string[],
		context: { network: string; env: Record<string, string | undefined> }
	) => Promise<IBeignetExtension[]>;
};

/** Whether the engine under test has all the module needs. */
export const engineFits = (): boolean =>
	engineApi()?.surfaces.includes('assetConversion:v1') === true;

export type Rows = native.storage.IStorageBackend;
export const newRows = (): Rows => {
	const rows = new native.storage.MemoryStorage();
	rows.open();
	return rows;
};
/** The same in SQLite, as a daemon has them. */
export const newSqliteRows = (): Rows => {
	const rows = new native.storage.SqliteStorage(':memory:');
	rows.open();
	return rows;
};
/** The rows of the module in a database, as the engine gives them to it. */
export const viewOf = (rows: Rows): LightningStoreBackend =>
	extensionStorageView('assets', () => rows).storage;
/** Every row of the module, by key. */
export const allRows = (rows: Rows): Record<string, string> =>
	Object.fromEntries(
		viewOf(rows)
			.list('')
			.map(({ key, value }) => [key, value])
	);
export const hostStore = (rows: Rows): lightning.LightningStore =>
	lightningStore(viewOf(rows), 'ln/');

/** The chain server of a test: its tip, and whether it answers. */
export interface FakeChain {
	height: number;
	down: boolean;
	/** The block of each transaction it has, by its ID as it is shown: 0 for one without. */
	blocks?: Record<string, number>;
	/** When its blocks were mined, in milliseconds. Left out, it has no header to give. */
	mined?: number;
	/** The node proves blocks by lists of headers: whether the server gives them. Left out, it proves none. */
	proves?: boolean;
	/** The heights that the node was asked about. */
	asked?: number[];
	/** What the node proves them with instead, over a server with blocks of its own. */
	prover?: BlockProver;
}
/** A header of such a server, as Electrum gives it. */
const headerOf = ({ mined }: FakeChain, height: number): string =>
	proof
		.encodeBlockHeader({
			version: 1,
			prevBlock: Buffer.alloc(32),
			merkleRoot: Buffer.alloc(32),
			timestamp: Math.floor(mined! / 1000),
			bits: 0x207fffff,
			nonce: height
		})
		.toString('hex');
/** What an engine that proves blocks answers over such a server. */
const proverOf = (chain: FakeChain): object => ({
	canProveBlocks: (): boolean => true,
	getCurrentBlockHeight: (): number => chain.height,
	proveBlocks: async (blocks: { height: number }[]): Promise<object[]> => {
		(chain.asked ??= []).push(...blocks.map(({ height }) => height));
		return blocks.map(({ height }) =>
			chain.proves && !chain.down
				? {
						status: 'proved',
						confirmations: chain.height - height + 1,
						reachesTip: true
					}
				: { status: 'unavailable', reason: 'the server gave no headers' }
		);
	}
});

const MNEMONIC =
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
/** The transactions that such a server can hand out, by their IDs as they are shown. */
const transactions = new Map<string, string>();
/** Has every one of them know `tx`, whose ID it returns. */
export const knownTx = (tx: proof.MsgTx): string => {
	const id = Buffer.from(proof.txid(tx)).reverse().toString('hex');
	transactions.set(id, proof.encodeTx(tx).toString('hex'));
	return id;
};
/** The ID of a transaction that nobody looks into. */
export const SOME_TXID = knownTx(FUNDED.anchorTx);
/** A wallet of Beignet's that has no server; what is on chain is the test's. */
const offlineWallet = async (
	chain: FakeChain,
	network: string,
	storage: IWalletStorage = createMemoryStorage()
): Promise<Wallet> => {
	const wallet = unwrap(
		await Wallet.create({
			mnemonic: MNEMONIC,
			network: network === 'mainnet' ? Network.bitcoin : Network.regtest,
			addressType: EAddressType.p2wpkh,
			storage,
			electrumOptions: { net, tls },
			remainOffline: true
		})
	);
	const answers =
		<A extends unknown[]>(answer: (...args: A) => unknown) =>
		async (...args: A): Promise<unknown> =>
			chain.down ? err('the chain server does not answer') : answer(...args);
	Object.assign(wallet.electrum, {
		subscribeToHeader: answers(() =>
			ok({ height: chain.height, hash: '', hex: '' })
		),
		...(chain.mined !== undefined && {
			// What the wallet knew last, whether the server answers or not.
			getBlockHeader: () => ({
				height: chain.height,
				hash: '',
				hex: headerOf(chain, chain.height)
			}),
			getBlockHex: answers(({ height }: { height: number }) =>
				ok(headerOf(chain, height))
			)
		}),
		// With a note, as the wallet has it, of the script that was answered for.
		getAddressHistory: answers(
			(asked: {
				scriptHashes: { scriptHash: string }[];
				answered?: Map<string, object[]>;
			}) => {
				const history = Object.entries(chain.blocks ?? {}).map(
					([tx_hash, height]) => ({ tx_hash, height })
				);
				asked.answered?.set(asked.scriptHashes[0].scriptHash, history);
				return ok(history);
			}
		)
	});
	Object.assign(wallet, {
		fetchTransactionDetails: answers((txid: string) =>
			chain.blocks?.[txid] === undefined
				? err('the chain server has no such transaction')
				: ok({ hex: transactions.get(txid)! })
		)
	});
	return wallet;
};

/** A row of the node's channel list, as far as the module reads it, in the engine's own words. */
export interface ChannelRow {
	channelId: Buffer;
	peerPubkey: string;
	state: `${native.channel.ChannelState}`;
	auxiliary?: true;
	conversion?: IConversionStatus;
	/** What a switch goes by. */
	isOpener?: boolean;
	fundingSatoshis?: bigint;
	localBalanceMsat?: bigint;
	remoteBalanceMsat?: bigint;
	/** Of its commitments. */
	feeratePerKw?: number;
}
export interface LogLine {
	level: string;
	message: string;
	data?: unknown;
}
export interface Booted {
	host: EngineHost;
	/** What the engine gives the node it builds, read when it does. */
	supply(): ReturnType<EngineHost['auxiliarySupply']>;
	node: FakeNode;
	wallet: Wallet;
	channels: ChannelRow[];
	rows: Rows;
	chain: FakeChain;
	log: LogLine[];
	events: { name: string; data: unknown }[];
	/** What a route answers, through JSON as the daemon sends it. Its query comes after it. */
	get<T = Record<string, unknown>>(route: string): Promise<T>;
	post<T = Record<string, unknown>>(
		route: string,
		body: object,
		idempotencyKey?: string
	): Promise<T>;
	/** What a route refuses with, as the daemon reads it: a GET, or a POST where there is a body. */
	refused(route: string, body?: object): Promise<Refused>;
	/** Waits for something to become true. */
	until(what: () => boolean | Promise<boolean>, name?: string): Promise<void>;
	/** The node is built again over the same rows, as after an in-process restore. */
	rebuild(): Promise<void>;
	stop(): Promise<void>;
}

/** Waits up to five seconds for something to become true. */
export const until = async (
	what: () => boolean | Promise<boolean>,
	name = 'it',
	seconds = 5
): Promise<void> => {
	for (let i = 0; i < 200 * seconds; i++) {
		if (await what()) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`${name} did not come true in ${seconds} seconds`);
};

export const PRIMARY = KEY.toString('hex');

/** The rejections nobody handled: a daemon ends by one, and mocha says nothing of it. */
const unhandled: unknown[] = [];
const noted = (error: unknown): unknown => unhandled.push(error);

/**
 * The module in the engine's own extension host, over a wallet with no
 * server and a fake node, and started. `attachOnly` leaves out the bind and
 * the start. Its `stop` throws what nobody handled until then.
 */
/** Fails for a time in an answer that has not the wallet's own time beside it, or further out. */
const timed = (answer: unknown, beside = false): void => {
	if (typeof answer !== 'object' || answer === null) return;
	const { now } = answer as { now?: unknown };
	const has = beside || typeof now === 'number';
	for (const [name, value] of Object.entries(answer)) {
		if (typeof value === 'number' && !has && /^(at|since)$|At$/.test(name))
			throw new Error(`\`${name}\` has no \`now\` beside it`);
		timed(value, has);
	}
};

export const boot = async (
	options: AssetExtensionOptions,
	given: {
		rows?: Rows;
		chain?: FakeChain;
		channels?: ChannelRow[];
		network?: string;
		/** What an engine that has them says of mainnet's rules: the one under test may not know the word. */
		mainnetRules?: boolean;
		/** What it names of `MAINNET_SURFACES`. Left out, with those rules what the network needs, and else its own. */
		names?: readonly string[];
		/** The Beignet the daemon says it runs. Left out, the one beside the module. */
		engineVersion?: string;
		online?: boolean;
		/** The engine's side, kept from an earlier boot. */
		node?: FakeNode;
		/** Whether the database is gone, as for a daemon that has stopped. */
		closed?: () => boolean;
		/** Where the wallet keeps its own data. */
		walletStorage?: IWalletStorage;
		/** Readies the wallet before the module has it. */
		wallet?: (wallet: Wallet) => void;
		/** Whether the wallet is no final one, and so without a word of the engine's on its storage. */
		ordinary?: boolean;
		attachOnly?: boolean;
	} = {}
): Promise<Booted> => {
	if (!process.listeners('unhandledRejection').includes(noted))
		process.on('unhandledRejection', noted);
	const rows = given.rows ?? newRows();
	const chain = given.chain ?? { height: 120, down: false };
	const { mainnetRules } = given;
	if (mainnetRules) {
		// Such a wallet goes by blocks that its node proves, and by their time.
		chain.proves ??= true;
		chain.mined ??= (options.now ?? Date.now)();
	}
	const channels = given.channels ?? [];
	const network = given.network ?? 'regtest';
	if (!given.ordinary && (network === 'mainnet' || network === 'regtest'))
		ofFinalWallet(rows, network, mainnetRules);
	const wallet = await offlineWallet(chain, network, given.walletStorage);
	given.wallet?.(wallet);
	const node =
		given.node ??
		nodeOn(
			network,
			given.online === false ? [] : [{ pubkey: PRIMARY, remoteInit: {} }],
			(): bigint => BigInt(Math.floor((options.now ?? Date.now)() / 1000))
		);
	if (chain.prover) Object.assign(node, chain.prover);
	else if (chain.proves !== undefined) Object.assign(node, proverOf(chain));
	(node as unknown as { listChannels: unknown }).listChannels =
		(): ChannelRow[] => channels;
	const log: LogLine[] = [];
	const events: Booted['events'] = [];
	const made = createAssetExtension(options);
	const extension: AssetExtension = {
		...made,
		attach: (context) =>
			made.attach(
				mainnetRules === undefined ? context : { ...context, mainnetRules }
			)
	};
	const host = new ExtensionHost([extension], {
		engineVersion: given.engineVersion ?? assetLightningSupport().engineVersion,
		log: (level: string, message: string, data?: unknown): void => {
			log.push({ level, message, data });
		}
	});
	host.onEvent((name, data) => events.push({ name, data }));
	const build = {
		network,
		dataDir: undefined,
		wallet,
		storage: (): Rows => {
			if (given.closed?.())
				throw new TypeError('The database connection is not open');
			return rows;
		}
	};
	let supply: ReturnType<EngineHost['auxiliarySupply']>;
	const start = async (): Promise<void> => {
		// An engine that knows those rules proves blocks, and names it. That its
		// own gate is open matters on mainnet alone.
		const names =
			given.names ??
			(mainnetRules
				? MAINNET_SURFACES.slice(0, network === 'mainnet' ? 2 : 1)
				: undefined);
		const undo = names ? statesMainnet(names) : (): void => undefined;
		await host.attach(build);
		undo();
		supply = host.auxiliarySupply();
		if (given.attachOnly || host.describe()[0].state !== 'attached') return;
		host.bindNode(node, 'assets');
		host.startInBackground();
		await host.started;
	};
	await start();
	const call = async (
		route: string,
		body?: object,
		idempotencyKey?: string
	): Promise<unknown> => {
		const [at, query] = route.split('?');
		return host.handler(
			'assets',
			`${body ? 'POST' : 'GET'} ${at}`
		)({
			body: body ?? {},
			query: new URLSearchParams(query),
			...(idempotencyKey === undefined ? {} : { idempotencyKey })
		});
	};
	const json = <T>(answer: unknown): T => {
		const read = JSON.parse(JSON.stringify(answer)) as T;
		timed(read);
		return read;
	};
	return {
		host,
		supply: () => supply,
		node,
		wallet,
		channels,
		rows,
		chain,
		log,
		events,
		get: async <T>(route: string): Promise<T> => json<T>(await call(route)),
		post: async <T>(
			route: string,
			body: object,
			idempotencyKey?: string
		): Promise<T> => json<T>(await call(route, body, idempotencyKey)),
		refused: async (route, body): Promise<Refused> => {
			let answer: unknown;
			try {
				answer = await call(route, body);
			} catch (error) {
				const refusal = extensionRefusal(error);
				if (!refusal) throw error;
				timed(refusal);
				return refusal;
			}
			throw new Error(`${route} answered ${JSON.stringify(answer)}`);
		},
		until,
		rebuild: async (): Promise<void> => {
			host.fenceForRebuild();
			await start();
		},
		stop: async (): Promise<void> => {
			await host.shutdown();
			await wallet.stop();
			const [error] = unhandled.splice(0);
			if (error !== undefined) throw error;
		}
	};
};

/** What an app is told of an asset nobody has named. */
export const unnamed = (assetId: string): object => ({
	assetId,
	shortId: `${assetId.slice(0, 6)}\u{2026}${assetId.slice(-6)}`,
	name: null,
	ticker: null,
	decimals: null,
	source: null
});

/**
 * A bitcoin channel of the wallet's, as the engine lists it. It is of the kind
 * that can switch: the node gives no raw channel for it.
 */
export const plain = (
	booted: Pick<Booted, 'channels'>,
	seed: number,
	row: Partial<ChannelRow> = {}
): string => {
	const channelId = Buffer.alloc(32, seed);
	booted.channels.push({
		channelId,
		peerPubkey: PRIMARY,
		state: 'NORMAL',
		...row
	});
	return channelId.toString('hex');
};
/** From what a switch of the tests goes: back to bitcoin from the one asset that they hold, and else from bitcoin. */
export const wayTo = (
	to: string,
	held = FUNDED_ASSET.toString('hex')
): { from: string; to: string } => ({
	from: to === 'bitcoin' ? held : 'bitcoin',
	to
});
export const switchPath = (...given: Parameters<typeof wayTo>): string => {
	const { from, to } = wayTo(...given);
	return `/switch?from=${from}&to=${to}`;
};
/** An ordinary bitcoin channel, which never switches: the engine has a raw one for it. */
export const ordinary = (
	booted: Pick<Booted, 'channels' | 'node'>,
	seed: number,
	row: Partial<ChannelRow> = {}
): string => {
	const { peerPubkey = PRIMARY } = row;
	booted.node.channels.push(fakeOrdinaryChannel(seed, peerPubkey));
	return plain(booted, seed, row);
};
/** The features a node states, by their bits. */
export const features = (...bits: number[]): object => ({
	hasFeature: (bit: number): boolean =>
		bits.some((each) => each - (each % 2) === bit)
});
/** A channel that holds units: the engine's row and info, and the host's ledger. */
export const asset = (
	booted: Pick<Booted, 'channels' | 'node' | 'rows'>,
	seed: number,
	given: {
		assetId?: Buffer;
		/** This side's units and the other's. Null leaves the ledger out. */
		units?: [bigint, bigint] | null;
		more?: ProfileUnits[];
		/** The payments under way. */
		htlcs?: StoredHtlc[];
		group?: Buffer;
		/** Of the channel's info, `NORMAL` while the channel takes payments. */
		info?: object;
		row?: Partial<ChannelRow>;
		/** The bitcoin of each side. */
		msat?: [bigint, bigint];
		/** The other side opened it. */
		theirs?: true;
		/** The round that left the units so: a payment is one of its own. */
		round?: bigint;
	} = {}
): string => {
	const {
		assetId = FUNDED_ASSET,
		units = [600n, 400n],
		more = [],
		htlcs,
		group
	} = given;
	const channel = fakeProfileChannel(seed, PRIMARY, ...(given.msat ?? []));
	Object.assign(channel.info, given.info);
	booted.node.channels.push(channel);
	if (units)
		profileStore(hostStore(booted.rows), {
			channelId: channel.info.channelId,
			initiator: !given.theirs,
			fundingSatoshis: Number(
				(channel.info.localBalanceMsat + channel.info.remoteBalanceMsat) / 1000n
			),
			assets: [
				// The opening gave both sides units: a round has moved them since.
				{ assetId, local: 1n, peer: units[0] + units[1] - 1n },
				...more
			],
			...(group ? { group } : {}),
			head: {
				stateNumber: given.round ?? 1n,
				balances: [{ assetId, local: units[0], peer: units[1] }, ...more],
				htlcs
			}
		});
	return plain(booted, seed, {
		state: 'CHANNEL_READY',
		auxiliary: true,
		...given.row
	});
};

/** The flows a pass runs through, by the step that calls them. */
const FLOWS: readonly [string, object, string][] = [
	['freighter', tapfreighter.Freighter.prototype, 'resume'],
	['receives', tapfreighter.Freighter.prototype, 'resumeReceives'],
	['reconcile', tapfreighter.Freighter.prototype, 'reconcile'],
	['lightning', AssetLightningService.prototype, 'resume'],
	['recovery', AssetRecoveryService.prototype, 'resume'],
	['proofs', tapfreighter.Freighter.prototype, 'repairProofs']
];

/**
 * Notes each call of a flow, in order, and lets a test answer in its place.
 * `undo` puts the flows back.
 */
export const watchFlows = (): {
	calls: string[];
	/** What a step's flow does instead, while set. */
	instead: Map<string, () => Promise<unknown>>;
	undo: () => void;
} => {
	const calls: string[] = [];
	const instead = new Map<string, () => Promise<unknown>>();
	const undo = FLOWS.map(([step, on, name]) => {
		const target = on as Record<string, (...args: unknown[]) => unknown>;
		const real = target[name];
		target[name] = function (this: unknown, ...args: unknown[]): unknown {
			calls.push(step);
			const other = instead.get(step);
			return other ? other() : real.apply(this, args);
		};
		return (): void => {
			target[name] = real;
		};
	});
	return { calls, instead, undo: () => undo.forEach((back) => back()) };
};
