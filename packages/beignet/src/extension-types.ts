import type { Wallet } from 'beignet';
import type { BeignetAdapter } from './index';
import type { IAssetNode } from './lightning-engine';
import type { AssetLightningHost } from './lightning-host';
import type { PrimaryPricePolicy } from './lightning-payments';
import type { AssetLightningService } from './lightning-service';
import type { LightningStoreBackend } from './lightning-store';
import type { AssetExtensionRole, AssetNetwork } from './extension-networks';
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
	auxiliaryChannels: Host['attachment']['auxiliaryChannels'];
	fixedOutputFees: Host['attachment']['fixedOutputFees'];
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
	storage: LightningStoreBackend;
	adapter: BeignetAdapter;
	host: Host;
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
	/** The primary's node ID as the app answers it now, for a wallet. */
	primaryPeer(): Promise<string | undefined>;
	/** The steps of the pass that failed and have not worked since. */
	failing(): FailingStep[];
	/** Asks for a pass: now, or once more after the one that runs. */
	ask(): void;
	emit(event: string, data: Record<string, unknown>): void;
	/** Logs a fault once, without its private data. */
	fault(error: unknown): void;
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
	};
}
