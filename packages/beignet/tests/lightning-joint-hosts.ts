import type { lightning } from 'doberge';
import { createRequire } from 'module';
import type { mainnetDualFunding } from '../../../src/lightning/dual-funding-network';
import { hrp, switchAlso } from '../../../tests/unit/joint_network';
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
import { jointNetwork, type JointNetwork } from '../src/network';
import { statesApi } from './lightning-close-service-fixture';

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
// The adapter runs the built core, and the fixtures its source.
switchAlso(
	(
		createRequire(__filename)(
			'../../../dist/lightning/dual-funding-network.js'
		) as { mainnetDualFunding: typeof mainnetDualFunding }
	).mainnetDualFunding
);
// A host on mainnet needs an engine that proves blocks, which none that is
// released does: while the tests are there, the engine's statement names it.
let states: (() => void) | undefined;
switchAlso({
	get enabled() {
		return !!states;
	},
	set enabled(on) {
		if (on === !!states) return;
		states?.();
		states = on
			? statesApi((own) => ({
					...own,
					surfaces: [...own.surfaces, 'proveBlocks:v1']
				}))
			: undefined;
	}
});
/** The record of the tests' network, which a host hands to all that it makes. */
export const jointRecord = (): JointNetwork => {
	const network = jointNetwork(hrp());
	if (!network) throw Error(`no jointly funded channel runs on ${hrp()}`);
	return network;
};
const ALONE: Makers = {
	funding: (wallet, store, ...rest) =>
		new DualFundingWallet(wallet, store, jointRecord(), ...rest),
	conversion: (store, ...rest) =>
		new DualConversionHost(store, jointRecord(), ...rest),
	close: (store) => new DualCloseHost(store, jointRecord())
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
	options: AssetLightningStartOptions,
	height?: () => number | undefined
): PayoutWallet =>
	new PayoutWallet(wallet, store, jointRecord(), options, height);
