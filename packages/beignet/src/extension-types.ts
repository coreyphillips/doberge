import type { Wallet } from 'beignet';
import type { BeignetAdapter } from './index';
import type { IAssetNode } from './lightning-engine';
import type { AssetLightningHost } from './lightning-host';
import type { PrimaryPricePolicy } from './lightning-payments';
import type {
	AssetLightningEvent,
	AssetLightningService
} from './lightning-service';
import type { LightningStoreBackend } from './lightning-store';
import type { ActHistory, KeptAct, SwapAct } from './extension-history';
import type { AssetNames, Offers } from './extension-names';
import type { AssetExtensionRole, AssetNetwork } from './extension-networks';
import type { OnChainSends } from './extension-onchain';
import type { ExtensionSettings } from './extension-options';
import type { FailingStep, PassStep } from './extension-pass';
import type { Trades } from './extension-trades';

/*
 * What Beignet gives a host extension and takes from it (its
 * docs/EXTENSIONS.md), as far as this module uses it. Written out here:
 * `src/` imports no subpath of Beignet, types included.
 */

export interface ExtensionContext {
	network: string;
	/**
	 * Whether the wallet runs by mainnet's rules: a final one on mainnet, or on
	 * regtest with Beignet's test option.
	 */
	mainnetRules?: boolean;
	engineVersion: string;
	wallet: Wallet;
	storage: LightningStoreBackend;
	logger: {
		info(message: string, meta?: unknown): void;
		warn(message: string, meta?: unknown): void;
	};
	emit(event: string, data: unknown): void;
}
export interface ExtensionRoute {
	method: 'GET' | 'POST';
	path: string;
	/** Who may call it beside the admin. */
	scopes?: readonly ('readonly' | 'invoice')[];
	idempotent?: boolean;
	summary: string;
}
export interface ExtensionRequest {
	body: Record<string, unknown>;
	query: URLSearchParams;
	idempotencyKey?: string;
}
export type ExtensionHandler = (request: ExtensionRequest) => unknown;
/** What the engine may spend on the fees of a channel's fixed outputs. */
export interface ExtensionFeePolicy {
	maxFeeSatoshis: bigint;
	maxTotalFeeSatoshis: bigint;
	maxPreparationFeeSatoshis: bigint;
	feeCoinCount: number;
	preparationFeeRatePerVbyte: number;
}
type Host = AssetLightningHost<ExtensionFeePolicy>;
export interface ExtensionAttachment {
	handlers: Record<string, ExtensionHandler>;
	/** Left out in a wallet that can hold no asset. */
	auxiliaryChannels?: Host['attachment']['auxiliaryChannels'];
	fixedOutputFees?: Host['attachment']['fixedOutputFees'];
	bind(node: unknown): void;
	start(): void;
	stop(): Promise<void>;
	status(): unknown;
}

/** What Beignet loads: the `beignetExtension` of an app's loader. */
export interface AssetExtension {
	id: string;
	version: string;
	api: number;
	routes: readonly ExtensionRoute[];
	events: readonly string[];
	attach(context: ExtensionContext): ExtensionAttachment;
}

/** What the parts of the module share, for one attached node. */
export interface ExtensionCore {
	settings: ExtensionSettings;
	/** The daemon's name of its network, with the module's numbers for it. */
	network: AssetNetwork & { name: string };
	/** The app's bitcoin wallet, for the feerates it knows. */
	wallet: Wallet;
	storage: LightningStoreBackend;
	adapter: BeignetAdapter;
	host: Host;
	/** What assets are called. */
	names: AssetNames;
	/** Of a wallet: what its primary offers. */
	offers?: Offers;
	/** The wallet's acts: each part writes its own through it. */
	history: ActHistory;
	/** The switches that begin, by their quote's ID: the host may have none of them yet. */
	starting: Set<string>;
	/** Of a wallet: what its holds switch their channels with. Set by the part that switches. */
	switches?: HoldSwitches;
	/** Of a wallet: checks swaps on the requested history page against the node. Set by the swaps part. */
	lookSwap?: (act: KeptAct<SwapAct>) => void;
	/** Units on their way from the chain to an address. */
	sends: OnChainSends;
	/** Of a primary: the host reads `assets` again at every quote. */
	policy?: PrimaryPricePolicy;
	/** Of a primary: what the host's store counts. */
	trades?: Trades;
	/** Undefined until the engine has given the node. */
	node(): IAssetNode | undefined;
	/** Undefined until the host has started. */
	service(): AssetLightningService | undefined;
	/** Settles once the host has started. */
	started: Promise<void>;
	/**
	 * The primary's node ID as the app answers it now, for a wallet. The last
	 * one it named where it does not answer soon.
	 */
	primaryPeer(): Promise<string | undefined>;
	/** Has the app connect a peer that something waits for. True while it is away and the app is asked. */
	dial(peer: string): boolean;
	/** Throws what is wrong with the chain server, where the wallet goes by more than its word. */
	lookAtBlocks(again: () => boolean): Promise<void>;
	/** The steps of the pass that failed and have not worked since. */
	failing(): FailingStep[];
	/** Asks for a pass: now, or once more after the one that runs. */
	ask(): void;
	emit(event: string, data: Record<string, unknown>): void;
	/** Logs a fault once, without its private data. */
	fault(error: unknown): void;
}

/** What a hold needs of the wallet's switches, which are its own act otherwise. */
export interface HoldSwitches {
	/** Answers the ID of the quote, which is that of the switch too. A refusal is thrown. */
	quoteFor(
		hold: string,
		channelId: string,
		assetId: string,
		satPerVbyte: number
	): Promise<string>;
	/** Starts the switch of a quote, once however often it is asked for. */
	startOf(quoteId: string): Promise<unknown>;
}

/** What a primary's offers are asked with, in a wallet that can hold an asset and in one that cannot. */
export interface AskingCore extends Pick<
	ExtensionCore,
	'settings' | 'storage' | 'names' | 'node' | 'primaryPeer' | 'ask' | 'fault'
> {
	service():
		| Pick<
				AssetLightningService,
				'channels' | 'listPeerAssetIds' | 'peerAssetOffer'
		  >
		| undefined;
}

/**
 * One part of the module: its routes and events, and for an attached node
 * the handlers and what it adds to the pass, after the steps of its own.
 */
export interface ExtensionPart {
	/** Whose part it is: the other role has none of it. Left out, it is for both. */
	role?: AssetExtensionRole;
	routes: readonly ExtensionRoute[];
	events: readonly string[];
	attach(core: ExtensionCore): {
		handlers: Record<string, ExtensionHandler>;
		steps: readonly PassStep[];
		/** Ends what the part started itself, such as a timer. Called once, after the last pass. */
		stop?(): void;
		/** What the host tells of its payments, switches and channels, as it tells it. A throw is logged and goes no further. */
		onEvent?(event: AssetLightningEvent): void;
	};
}
