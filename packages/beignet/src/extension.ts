/*
 * The extension an app's Beignet daemon loads to hold, receive, send and
 * switch an asset. An app writes a loader that hands its options to
 * `createAssetExtension`, and reads the routes: docs/beignet.md.
 */
import { address, asset, isTapError, proof, store } from 'doberge';
import { BLOCKS, blocksLook } from './extension-blocks';
import { readClaimCoinsCap, readKeepWish } from './extension-coins';
import { closes } from './extension-close';
import {
	AssetRefusal,
	codeFor,
	dayEnds,
	isFenced,
	isNotYet,
	isOpenQuestion,
	loggable
} from './extension-codes';
import { ProofServers } from './extension-couriers';
import { ActHistory } from './extension-history';
import { holds } from './extension-hold';
import { AssetNames, names, Offers } from './extension-names';
import {
	networkOf,
	isOrdinary,
	type AssetExtensionRole,
	type AssetNetwork
} from './extension-networks';
import { onchain, OnChainSends } from './extension-onchain';
import {
	checkOptions,
	type AssetExtensionOptions,
	type ExtensionSettings
} from './extension-options';
import { attachOrdinary } from './extension-ordinary';
import {
	followed,
	Pass,
	waits,
	within,
	type PassReport,
	type PassStep
} from './extension-pass';
import { payments } from './extension-payments';
import { primarySide, QUOTE_SECONDS } from './extension-primary';
import { reads } from './extension-reads';
import { assetRows, refuseOlderRows, ROWS } from './extension-rows';
import { swaps } from './extension-swap';
import { switches } from './extension-switch';
import { Trades } from './extension-trades';
import type {
	AssetExtension,
	ExtensionAttachment,
	ExtensionContext,
	ExtensionCore,
	ExtensionHandler,
	ExtensionPart
} from './extension-types';
import { dialer } from './extension-wait';
import { createBeignetAdapter, type BeignetAdapter } from './index';
import {
	assetLightningSupport,
	declares,
	engineApi,
	type IAssetNode,
	type IClaimCoins
} from './lightning-engine';
import { BeignetLightningErrorCode } from './lightning-errors';
import { createAssetLightningHost } from './lightning-host';
import type { PrimaryPricePolicy } from './lightning-payments';
import type { AssetLightningStartOptions } from './lightning-service';
import { lightningStore } from './lightning-store';
import { networkNamed, surfacesOn } from './network';

export type { AssetExtensionCloseCheck } from './extension-close';
export type { AssetExtensionClose } from './extension-closing';
export { ASSET_EXTENSION_CODES } from './extension-codes';
export type { AssetExtensionCode } from './extension-codes';
export type { AssetExtensionKeep } from './extension-coins';
export type { AssetExtensionRole } from './extension-networks';
export type {
	AssetExtensionOptions,
	AssetPrimaryOptions,
	AssetWalletOptions
} from './extension-options';
export type { FailingStep } from './extension-pass';
export type { AssetExtensionHistory } from './extension-history';
export type {
	AssetExtensionHold,
	AssetExtensionHoldQuote
} from './extension-hold';
export type { AssetPrice, AssetPriceSource } from './extension-price';
export type { AssetExtensionOffer } from './extension-primary';
export type {
	AssetExtensionPrimary,
	AssetExtensionWarning
} from './extension-primary-view';
export type {
	AssetExtensionAssets,
	AssetExtensionUnit
} from './extension-names';
export type {
	AssetExtensionChainSend,
	AssetExtensionChainSendProof,
	AssetExtensionChainSendQuote
} from './extension-onchain';
export type {
	AssetExtensionReceive,
	AssetExtensionReceiveQuote
} from './extension-receive';
export type {
	AssetExtensionSend,
	AssetExtensionSendQuote
} from './extension-send';
export type {
	AssetExtensionChannel,
	AssetExtensionInfo,
	AssetExtensionLimit,
	AssetExtensionProgress,
	AssetExtensionRow,
	AssetExtensionStage,
	AssetExtensionState
} from './extension-reads';
export type {
	AssetExtensionSwap,
	AssetExtensionSwapQuote
} from './extension-swap';
export type { AssetExtensionSwitch } from './extension-standing';
export type {
	AssetExtensionArriving,
	AssetExtensionOnChain
} from './extension-units';
export type {
	AssetExtensionSwitchCheck,
	AssetExtensionSwitchQuote
} from './extension-switch';
export { assetRows } from './extension-rows';
export type { AssetExtension } from './extension-types';

/** The package's own. */
const VERSION = '0.2.0';

/** The reads come last: their step tells the app what the steps before it changed. */
const PARTS: readonly ExtensionPart[] = [
	payments,
	swaps,
	switches,
	closes,
	holds,
	primarySide,
	names,
	onchain,
	reads
];
const partsOf = (role: AssetExtensionRole): ExtensionPart[] =>
	PARTS.filter((part) => part.role === undefined || part.role === role);

/** What the engine has to name, and what a primary needs beside it. */
const SURFACES = [
	'dualFunding:v1',
	'assetSplice:v1',
	'assetSpliceRecovery:v1',
	'assetSplicePayments:v1',
	'assetConversion:v1',
	// A wallet whose channel holds an asset does not start without a module.
	'finalProviderRequired:v1'
];
const PRIMARY_SURFACE = 'prepareForward';
/** With an engine that has not even declared it, a channel closes by force alone. */
const CLOSE_SURFACE = 'assetClose:v1';

/**
 * Tells an engine by what it names, and everything it lacks at once. Only
 * the copy of Beignet beside this module can be asked, so `version`, the
 * daemon's, has to be that copy's.
 */
const requireEngine = (
	role: string,
	{ tap, provesBlocks }: Pick<AssetNetwork, 'tap' | 'provesBlocks'>,
	version: string
): void => {
	const { engineVersion } = assetLightningSupport();
	if (engineVersion !== version)
		throw new AssetRefusal(
			'ENGINE_UNSUPPORTED',
			`the daemon runs Beignet ${version}, and this module has ${engineVersion ?? 'another'} beside it`
		);
	const named = engineApi()?.surfaces ?? [];
	const needed = [
		...SURFACES,
		...(role === 'primary' ? [PRIMARY_SURFACE] : []),
		...surfacesOn({ ...networkNamed(tap), provenBlocks: provesBlocks })
	];
	const missing = [
		...assetLightningSupport().missing,
		...needed.filter((surface) => !named.includes(surface))
	];
	if (missing.length)
		throw new AssetRefusal(
			'ENGINE_UNSUPPORTED',
			`Beignet ${version} lacks ${missing.join(', ')}`
		);
};

const createAdapter = (
	{ wallet, storage }: ExtensionContext,
	network: ExtensionCore['network'],
	{ lock }: ExtensionSettings,
	servers: ProofServers
): BeignetAdapter => {
	const { stores, keyIndexes } = store.keyValueStores(assetRows(storage));
	return createBeignetAdapter(wallet, {
		stores,
		keyIndexes,
		lock,
		courier: (uri) => servers.courier(uri),
		tapNetwork: network.tap,
		activationHeight: network.activationHeight,
		splitTreeActivationHeight: network.splitTreeActivationHeight,
		minConfirmations: network.minConfirmations,
		// One look at the chain: what is not there yet is looked for by the
		// next pass.
		pollIntervalMs: 50,
		timeoutMs: 1
	});
};

const createHost = (
	{ storage }: ExtensionContext,
	network: ExtensionCore['network'],
	settings: ExtensionSettings,
	trades: Trades | undefined,
	claimCoins: () => IClaimCoins | undefined,
	onError: (error: unknown) => void,
	onUnreadable: (key: string, error: unknown) => void
): ExtensionCore['host'] => {
	const declined = async (): Promise<never> => {
		throw new Error('This wallet takes no asset opening and no asset splice');
	};
	try {
		return createAssetLightningHost({
			store: trades?.counted() ?? lightningStore(storage, ROWS.lightning),
			hrp: address.TapHrp[network.tap],
			splitTreeActivationHeight: network.splitTreeActivationHeight,
			requireProvenBlocks: network.provesBlocks,
			fixedOutputFees: network.feeCoins,
			forwards: trades !== undefined,
			claimCoins,
			// A channel gets its units by a switch alone.
			dualFunding: {
				assetSpliceRecovery: true,
				assetSplicePayments: true,
				assetConversion: { limits: network.limits },
				assetClose: declares(CLOSE_SURFACE),
				contribution: () => undefined,
				selectContribution: declined,
				selectSplice: declined
			},
			now: secondsOf(settings, trades),
			onError,
			onUnreadable
		});
	} catch (error) {
		// The engine has all the host asks for: it is the network it refuses.
		if (!isTapError(error, BeignetLightningErrorCode.Unsupported)) throw error;
		onError(error);
		throw new AssetRefusal('NETWORK_UNSUPPORTED', network.name);
	}
};

const secondsOf =
	({ now }: ExtensionSettings, trades: Trades | undefined) =>
	(): bigint =>
		BigInt(Math.floor((trades?.clock() ?? now()) / 1000));

/** The whole history of units, which the host asks for by their last proof: the wallet's own copy. */
const provenanceOf =
	({ stores }: BeignetAdapter): AssetLightningStartOptions['fetchProvenance'] =>
	async (input) => {
		const file = await stores.proofs.getProofFile(
			asset.assetId(input.asset).toString('hex'),
			input.asset.scriptKey.toString('hex'),
			asset.formatOutPoint(proof.proofOutPoint(input))
		);
		if (!file) throw new Error('The wallet has no history of these units');
		return proof.decodeFile(file);
	};

/** What every pass looks after, before what the parts add. */
const ownSteps = (
	{ adapter, service, host, history, sends, lookAtBlocks }: ExtensionCore,
	start: () => void,
	records: () => void
): PassStep[] => [
	{ name: 'start', once: true, run: start },
	// Before all that rests on a block, and at the first start already: an app
	// can say so before anybody opens a channel over such a server.
	{
		name: BLOCKS,
		run: () =>
			lookAtBlocks(() => {
				try {
					history.whole();
					return [
						...history.of('switch'),
						...history.of('close'),
						...history.of('onchain'),
						...history.of('hold')
					].some(({ open }) => open);
				} catch (error) {
					if (!(error instanceof AssetRefusal)) throw error;
					// Of one that does not read nobody can say that it is over.
					return true;
				}
			})
	},
	// What does not read is passed over, and everything else goes on. This says so.
	{ name: 'records', run: records },
	// Units on their way from the chain, an app's own transfers too.
	{ name: 'freighter', run: () => sends.pass() },
	// What the wallet had under way when it stopped.
	{
		name: 'receives',
		once: true,
		run: async () => waits(await adapter.freighter.resumeReceives())
	},
	// Without the host there is no channel to look after, and `start` says so.
	{ name: 'lightning', run: () => service()?.resume() },
	{
		name: 'recovery',
		async run(): Promise<boolean> {
			const reports = (await service()?.recovery.resume()) ?? [];
			const errors = reports.flatMap((report) => report.errors);
			return (
				waits(errors.map((error) => ({ error }))) ||
				reports.some(({ pending }) => pending.length)
			);
		}
	},
	// The host looks at them by itself, and more often. This only says so.
	{
		name: 'payouts',
		run: () => void waits(host.failedPayouts())
	},
	{
		name: 'proofs',
		run: async () => waits(sends.sift(await adapter.freighter.repairProofs()))
	},
	// In every pass: a wrong answer of the chain server takes units out of the
	// balance until this looks again. After the proofs, since units whose proof
	// is off the chain stay out.
	{
		name: 'reconcile',
		async run(): Promise<void> {
			await adapter.freighter.reconcile();
			// It can put a try of a send back that came out after all. The next
			// pass may be a minute away, and the row says so now.
			await sends.lookAll();
		}
	}
];

const NODE_ID = /^0[23][0-9a-f]{64}$/i;
/** How long the app may take to name its primary: `/state` answers within two seconds. */
const PEER_MS = 1_500;

const attach = (
	context: ExtensionContext,
	settings: ExtensionSettings
): ExtensionAttachment => {
	const { storage, logger } = context;
	let node: IAssetNode | undefined;
	let started = false;
	let stopped = false;

	// A fault is logged once, until a whole pass went by without it.
	let told = new Set<string>();
	let toldBefore = new Set<string>();
	const fault = (error: unknown): void => {
		// A refusal of the module's own is an answer, not a fault.
		if (stopped || isFenced(error) || error instanceof AssetRefusal) return;
		const text = loggable(error);
		if (!told.has(text) && !toldBefore.has(text)) logger.warn(text);
		told.add(text);
	};

	/** What the host reports. A confirmation that is not there yet is no fault. */
	const reported = (error: unknown): void => {
		if (!isNotYet(error)) fault(error);
	};

	/** The keys of the host's records that do not read. */
	const unread = new Set<string>();
	const onUnreadable = (key: string, error: unknown): void => {
		if (isFenced(error)) return;
		const named = key.replace(/[0-9a-f]{16,}/g, '*');
		if (!unread.has(key)) logger.warn(`A record does not read: ${named}`);
		unread.add(key);
	};

	const servers = new ProofServers(settings, {
		taken: (): void => pass.ask(),
		failed: (): void => void sends.lookAll().catch(fault),
		fault
	});
	const claimCoins = (): IClaimCoins | undefined => {
		if (!node) return undefined;
		const open = node.listChannels().filter((row) => {
			if (!row.auxiliary || row.state === 'CLOSED') return false;
			if (row.state !== 'FORCE_CLOSED') return true;
			// The node keeps a force-closed row even after recovering its last output.
			const channel = node!.getAuxiliaryChannelInfo(row.channelId);
			return channel?.kind !== 'profile' || channel.closeRecovered !== true;
		}).length;
		const wished =
			settings.role === 'primary' ? (readKeepWish(storage)?.channels ?? 0) : 0;
		const channels = Math.max(wished, open);
		if (
			!channels &&
			!core.policy?.assets.length &&
			!core.history.of('hold').some((act) => act.open) &&
			!core.history
				.of('switch')
				.some((act) => act.open && act.row.to !== 'bitcoin') &&
			!storage.list(`${ROWS.assets}asset.unspent/`).length &&
			!storage.list(`${ROWS.assets}~/asset.unspent/`).length
		)
			return undefined;
		const made = readClaimCoinsCap(storage);
		return {
			count: Math.max(4, 2 * channels + 2),
			mostSatoshis:
				made || 3n * (node.getFinalSponsorStatus?.().coinSatoshis ?? 4_030n)
		};
	};
	const build = (
		network: ExtensionCore['network']
	): Pick<ExtensionCore, 'network' | 'adapter' | 'trades' | 'host'> => {
		refuseOlderRows(storage);
		const trades =
			settings.role === 'primary'
				? new Trades(
						storage,
						settings.now,
						QUOTE_SECONDS,
						!!network.limits,
						onUnreadable
					)
				: undefined;
		// The host first: where it may not run, no key is made for it.
		const host = createHost(
			context,
			network,
			settings,
			trades,
			claimCoins,
			reported,
			onUnreadable
		);
		return {
			network,
			adapter: createAdapter(context, network, settings, servers),
			trades,
			host
		};
	};
	/** What the engine or a route's caller reads of an error: a code and its sentence. */
	const refusalOf = (error: unknown): AssetRefusal => {
		if (error instanceof AssetRefusal) {
			const { details } = error;
			// The clock of an app may be off.
			if (details?.retryAt !== undefined) details.now = settings.now();
			return error;
		}
		const code = codeFor(error);
		if (isOpenQuestion(code)) fault(error);
		if (code !== 'PRIMARY_DAILY_LIMIT') return new AssetRefusal(code);
		const retryAt = dayEnds(settings.now());
		return refusalOf(new AssetRefusal(code, undefined, { retryAt }));
	};
	const answered =
		(handler: ExtensionHandler): ExtensionHandler =>
		async (request) => {
			try {
				return await handler(request);
			} catch (error) {
				throw refusalOf(error);
			}
		};
	let primary: string | undefined;
	const primaryPeer = async (): Promise<string | undefined> => {
		try {
			const peer = await within(settings.primaryPeer?.(), PEER_MS, 'late');
			if (peer && !NODE_ID.test(peer))
				throw new Error('primaryPeer() did not answer a node ID');
			primary = peer ? peer.toLowerCase() : undefined;
		} catch (error) {
			fault(error);
		}
		return primary;
	};
	const report: PassReport = {
		now: settings.now,
		failed({ step, code }, error): void {
			logger.warn(`${step} failed: ${loggable(error)}`, { code });
			context.emit('error', { step, code });
		},
		mended: (step): void => logger.info(`${step} works again`),
		ended(): void {
			toldBefore = told;
			told = new Set();
		}
	};

	let built: ReturnType<typeof build>;
	try {
		const network = networkOf(context);
		requireEngine(settings.role, network, context.engineVersion);
		if (isOrdinary(network, context))
			return attachOrdinary(
				{ context, settings, network, primaryPeer, fault, report, answered },
				partsOf(settings.role).flatMap(({ routes }) => routes)
			);
		built = build(network);
	} catch (error) {
		throw refusalOf(error);
	}
	const { adapter, host } = built;

	const policy: PrimaryPricePolicy | undefined =
		settings.role === 'primary'
			? { assets: [], forwardingTerms: settings.forwardingTerms }
			: undefined;
	let begun = (): void => undefined;
	const core: ExtensionCore = {
		...built,
		settings,
		wallet: context.wallet,
		storage,
		names: new AssetNames(storage),
		history: new ActHistory(storage, settings.now),
		starting: new Set(),
		get sends() {
			return sends;
		},
		get offers() {
			return offers;
		},
		policy,
		node: () => node,
		service: () => (started ? host.service() : undefined),
		started: new Promise((resolve) => {
			begun = resolve;
		}),
		primaryPeer,
		dial: (peer) => dial(peer),
		lookAtBlocks: (again) => look(again),
		failing: () => pass.failing(),
		ask: () => pass.ask(),
		emit: (event, data) => context.emit(event, data),
		fault
	};

	const dial = dialer(core);
	const look = blocksLook(core);
	const sends = new OnChainSends(core, servers);
	const offers = policy ? undefined : new Offers(core);

	const start = (): void => {
		// One that failed late has left its service behind.
		host.service()?.close();
		host.start(adapter, {
			fetchProvenance: provenanceOf(adapter),
			acceptIncoming: () => false,
			...(policy
				? { forwarding: true, primary: policy }
				: {
						price: (): never => {
							throw new AssetRefusal('PEER_GAVE_NO_PRICE');
						}
					}),
			now: secondsOf(settings, core.trades),
			onError: reported,
			onEvent(event): void {
				core.emit('state', {});
				for (const { onEvent } of parts)
					try {
						onEvent?.(event);
					} catch (error) {
						fault(error);
					}
			}
		});
		started = true;
		begun();
		core.emit('status', { ready: true });
	};

	const parts = partsOf(settings.role).map((part) => part.attach(core));
	const pass = new Pass(
		[
			...ownSteps(core, start, () => {
				core.history.whole();
				if (unread.size) throw new AssetRefusal('RECORDS_UNREADABLE');
			}),
			...parts.flatMap(({ steps }) => steps)
		],
		report
	);

	let unfollow: (() => void) | undefined;
	return {
		...host.attachment,
		handlers: Object.fromEntries(
			parts
				.flatMap(({ handlers }) => Object.entries(handlers))
				.map(([route, handler]) => [route, answered(handler)])
		),
		bind(bound): void {
			host.attachment.bind(bound);
			node = bound as IAssetNode;
		},
		start(): void {
			unfollow = node && followed(node, core);
			pass.ask();
		},
		async stop(): Promise<void> {
			stopped = true;
			unfollow?.();
			await pass.stop();
			for (const part of parts) part.stop?.();
			host.close();
		},
		status: () => ({
			role: settings.role,
			ready: started,
			failing: pass.failing().map(({ step }) => step)
		})
	};
};

/**
 * What the app's loader exports as `beignetExtension`. A mistake in the
 * options throws here, so that the daemon does not start. After this, only a
 * node that the host cannot work with ends its start.
 */
export const createAssetExtension = (
	options: AssetExtensionOptions
): AssetExtension => {
	const settings = checkOptions(options);
	const parts = partsOf(settings.role);
	return {
		id: 'assets',
		version: VERSION,
		api: 1,
		routes: parts.flatMap(({ routes }) => routes),
		events: ['status', 'error', ...parts.flatMap(({ events }) => events)],
		attach: (context) => attach(context, settings)
	};
};
