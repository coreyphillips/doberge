import type { address } from 'ts-tap';

export type AssetExtensionRole = 'wallet' | 'primary';

/**
 * What the engine's pool of fee coins may spend. It pays the claims of
 * overlay channels alone: a channel that got its units by a switch pays for
 * its claims from the wallet's other coins, which nothing here bounds.
 */
export interface AssetExtensionLimits {
	/** Sats one claim may pay. */
	claimFeeSats: number;
	/** Sats one split of a coin into fee coins may pay. */
	splitFeeSats: number;
	/** Sats all of them may pay over the life of the wallet. */
	totalFeeSats: number;
	/** The least sat/vB a split pays. */
	splitFeeRate: number;
}

export interface AssetNetwork {
	/** Its Taproot Assets network, which gives the address prefix and the proof rules. */
	tap: address.TapNetwork;
	/** Where the strict transfer proof rules begin, on a network that has no height of its own. */
	activationHeight?: number;
	limits: Readonly<Record<AssetExtensionRole, AssetExtensionLimits>>;
}

/** Fee coins one split makes. */
export const FEE_COINS = 4;

/**
 * Every number that depends on the network, by the engine's name of it. A
 * network with no row is refused. `testnet` may be testnet3 or testnet4,
 * which the engine does not tell apart.
 */
export const NETWORKS: Readonly<Record<string, AssetNetwork>> = {
	mainnet: {
		tap: 'mainnet',
		limits: {
			// 25,000 sats is about 100 sat/vB for one claim.
			wallet: {
				claimFeeSats: 25_000,
				splitFeeSats: 10_000,
				totalFeeSats: 250_000,
				splitFeeRate: 10
			},
			primary: {
				claimFeeSats: 25_000,
				splitFeeSats: 10_000,
				totalFeeSats: 2_500_000,
				splitFeeRate: 10
			}
		}
	},
	regtest: {
		tap: 'regtest',
		activationHeight: 1,
		limits: {
			wallet: {
				claimFeeSats: 10_000,
				splitFeeSats: 10_000,
				totalFeeSats: 100_000_000,
				splitFeeRate: 1
			},
			primary: {
				claimFeeSats: 10_000,
				splitFeeSats: 10_000,
				totalFeeSats: 100_000_000,
				splitFeeRate: 1
			}
		}
	}
};
