import type { address } from 'doberge';
import type { ExtensionFeePolicy } from './extension-types';

export type AssetExtensionRole = 'wallet' | 'primary';

export interface AssetNetwork {
	/** Its Taproot Assets network, which gives the address prefix and the proof rules. */
	tap: address.TapNetwork;
	/** Where the strict transfer proof rules begin, on a network that has no height of its own. */
	activationHeight?: number;
	/**
	 * The engine's pool of fee coins, which a primary's host has to have. It
	 * pays the claims of overlay channels alone, and this module makes none.
	 */
	feeCoins: ExtensionFeePolicy;
}

/**
 * Every number that depends on the network, by the engine's name of it. A
 * network with no row is refused. `testnet` may be testnet3 or testnet4,
 * which the engine does not tell apart.
 */
export const NETWORKS: Readonly<Record<string, AssetNetwork>> = {
	mainnet: {
		tap: 'mainnet',
		feeCoins: {
			maxFeeSatoshis: 25_000n,
			maxTotalFeeSatoshis: 250_000n,
			maxPreparationFeeSatoshis: 10_000n,
			feeCoinCount: 4,
			preparationFeeRatePerVbyte: 10
		}
	},
	regtest: {
		tap: 'regtest',
		activationHeight: 1,
		feeCoins: {
			maxFeeSatoshis: 10_000n,
			maxTotalFeeSatoshis: 100_000_000n,
			maxPreparationFeeSatoshis: 10_000n,
			feeCoinCount: 4,
			preparationFeeRatePerVbyte: 1
		}
	}
};
