import { AssetRefusal } from './extension-codes';
import { within } from './extension-pass';
import type { ExtensionCore } from './extension-types';
import { BeignetErrorCode } from './keys';
import { DEFAULT_MAX_FEE_RATE } from './wallet';

/*
 * What a switch and a close wait for: the blocks of their transaction, the
 * peer, and what nobody tells the end of.
 */

/** How long the app may take to connect the node. */
const DIAL_MS = 30_000;
/** How soon what nobody tells the end of is looked at again, at first. */
const SOON_MS = 1_000;
/** From when on the next pass, which comes in a minute, is soon enough. */
const LATE_MS = 60_000;

/** What the peer said at its connect. Undefined while it is not connected. */
export const connection = (
	core: Pick<ExtensionCore, 'node'>,
	peer: string | undefined
): { features?: unknown } | undefined =>
	core
		.node()
		?.listPeers()
		.find(({ pubkey }) => pubkey === peer)?.remoteInit as
		{ features?: unknown } | undefined;

/** Whether a node states a feature, required or optional. Null where it says nothing. */
export const states = (features: unknown, feature: number): boolean | null => {
	const flags = features as
		{ hasFeature?: (bit: number) => boolean } | undefined;
	return typeof flags?.hasFeature === 'function'
		? flags.hasFeature(feature)
		: null;
};

/** The engine sets it, required or optional, only for a wallet that can switch. */
const CONVERSION_FEATURE = 462;
/** Whether a node states that it can switch a channel between bitcoin and an asset. Null where it says nothing. */
export const converts = (features: unknown): boolean | null =>
	states(features, CONVERSION_FEATURE);

/** How old an estimate of the network's fees may be. */
const ESTIMATE_AGE_MS = 1_800_000;
/** Whether the wallet's estimates can be gone by, by the clock that it notes them with. */
export const hasFees = ({ wallet }: Pick<ExtensionCore, 'wallet'>): boolean =>
	Date.now() - wallet.feeEstimates.timestamp <= ESTIMATE_AGE_MS;

/** How much above the fast estimate a switch pays, and an opening for one: nobody can raise its fee once it is agreed. */
export const FAST = 1.5;
/** How long the wallet's fee estimates may take to be read again. */
const ESTIMATE_MS = 5_000;
/** What a switch pays now, in sat/vB. The host refuses the start of one below the wallet's estimate for six blocks. */
export const switchRate = async (
	core: Pick<ExtensionCore, 'wallet' | 'fault'>,
	named?: number
): Promise<number> => {
	const { wallet, fault } = core;
	await within(wallet.updateFeeEstimates(), ESTIMATE_MS, undefined).catch(
		fault
	);
	const { fast, normal } = wallet.feeEstimates;
	const rate = named ?? fast * FAST;
	if (hasFees(core) && rate >= normal && rate <= DEFAULT_MAX_FEE_RATE)
		return rate;
	throw new AssetRefusal('SWITCH_FEERATE');
};

/** The blocks a transaction has, `needed` at most, and 0 where it is in none. `known`: it was in one before. */
export const blocksOf = async (
	{ adapter: { chain } }: ExtensionCore,
	txid: string,
	needed: number,
	known: boolean
): Promise<number> => {
	const tip = await chain.currentHeight();
	let height = Infinity;
	try {
		height = await chain.txBlockHeight(Buffer.from(txid, 'hex').reverse());
	} catch (error) {
		// The server has no block for it. It says the same of a transaction
		// that it does not have as when it fails.
		const { code } = error as { code?: unknown };
		const unknown = code === BeignetErrorCode.Wallet && !known;
		if (code !== BeignetErrorCode.Chain && !unknown) throw error;
	}
	return Math.min(needed, Math.max(0, tip - height + 1));
};

/** Has the app connect the peer that something waits for, one at a time. True while it is away and the app is asked. */
export const dialer = (core: ExtensionCore): ExtensionCore['dial'] => {
	let dialing = false;
	return (peer) => {
		const { reconnect } = core.settings;
		if (!reconnect || connection(core, peer)) return false;
		const run = async (): Promise<void> => {
			try {
				await within(reconnect(peer), DIAL_MS, undefined);
			} catch (error) {
				core.fault(error);
			} finally {
				dialing = false;
			}
		};
		if (!dialing) {
			dialing = true;
			void run();
		}
		return true;
	};
};

/** Asks for a pass, later each time, for what nobody tells the end of. */
export class Again {
	private timer?: ReturnType<typeof setTimeout>;

	constructor(private readonly core: ExtensionCore) {}

	/** `since` is when it last changed. Without it there is nothing to look at. */
	after(since: number | undefined): void {
		clearTimeout(this.timer);
		if (since === undefined) return;
		const age = Math.abs(this.core.settings.now() - since);
		if (age >= LATE_MS) return;
		this.timer = setTimeout(() => this.core.ask(), Math.max(SOON_MS, age));
		// A process that has nothing else to do may end.
		(this.timer as { unref?: () => void }).unref?.();
	}
}
