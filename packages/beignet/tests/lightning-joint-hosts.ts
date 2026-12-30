import type { lightning } from 'doberge';
import { DualCloseHost } from '../src/lightning-dual-close';
import { DualConversionHost } from '../src/lightning-dual-conversion';
import type { PeerTree } from '../src/lightning-dual-format';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import type { DualFundingPolicy } from '../src/lightning-dual-funding-data';
import { PayoutWallet } from '../src/lightning-dual-payout';
import type {
	AssetLightningStartOptions,
	AssetLightningWallet
} from '../src/lightning-service';

/*
 * The parts of a host that run a jointly funded channel, as the tests make
 * them. They are made here alone, so that what a host hands each of them has
 * one place, and a test can have them made by a whole host instead
 * (`madeBy`).
 */
export interface Makers {
	funding: (
		wallet: AssetLightningWallet,
		store: lightning.LightningStore,
		policy: DualFundingPolicy,
		options: AssetLightningStartOptions,
		declared?: boolean,
		peerTree?: PeerTree
	) => DualFundingWallet;
	conversion: (
		store: lightning.LightningStore,
		policy: { readonly feerateMarginPerKw: number },
		onError?: (error: unknown) => void
	) => DualConversionHost;
	close: (store: lightning.LightningStore) => DualCloseHost;
}
const ALONE: Makers = {
	funding: (...args) => new DualFundingWallet(...args),
	conversion: (...args) => new DualConversionHost(...args),
	close: (...args) => new DualCloseHost(...args)
};
let makers = ALONE;

/** What `run` makes, its parts made by `by`. */
export const madeBy = async <V>(
	by: Makers,
	run: () => Promise<V>
): Promise<V> => {
	const before = makers;
	makers = by;
	try {
		return await run();
	} finally {
		makers = before;
	}
};

export const dualFundingWallet: Makers['funding'] = (...args) =>
	makers.funding(...args);
export const dualConversionHost: Makers['conversion'] = (...args) =>
	makers.conversion(...args);
export const dualCloseHost: Makers['close'] = (...args) =>
	makers.close(...args);
export const payoutWallet = (
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	options: AssetLightningStartOptions
): PayoutWallet => new PayoutWallet(wallet, store, options);
