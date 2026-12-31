import { tapgarden, type address } from 'doberge';
import { AssetRefusal } from './extension-codes';
import type { ExtensionContext, ExtensionFeePolicy } from './extension-types';

export type AssetExtensionRole = 'wallet' | 'primary';

export interface AssetNetwork {
	/** Its Taproot Assets network, which gives the address prefix and the proof rules. */
	tap: address.TapNetwork;
	/** Where the strict transfer proof rules begin, on a network that has no height of its own. */
	activationHeight?: number;
	/** Where the newer format of split trees begins, on such a network. Left out, its wallets make the older one. */
	splitTreeActivationHeight?: number;
	/** How deep a transaction of units on chain has to be, where that is not the network's own number. */
	minConfirmations?: number;
	/** Whether the engine has to prove the blocks that a proof names. */
	provesBlocks: boolean;
	/** Below this feerate the engine claims nothing of a closed channel, in sat/vB. */
	leastClaimRate: number;
	/**
	 * How old the newest block that the wallet knows may be, in milliseconds,
	 * before its chain server counts as silent. Left out where blocks come as a
	 * test makes them.
	 */
	silentMs?: number;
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
const NETWORKS: Readonly<Record<string, AssetNetwork>> = {
	mainnet: {
		tap: 'mainnet',
		provesBlocks: true,
		leastClaimRate: 1,
		silentMs: 86_400_000,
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
		provesBlocks: false,
		leastClaimRate: 10,
		feeCoins: {
			maxFeeSatoshis: 10_000n,
			maxTotalFeeSatoshis: 100_000_000n,
			maxPreparationFeeSatoshis: 10_000n,
			feeCoinCount: 4,
			preparationFeeRatePerVbyte: 1
		}
	}
};
const { provesBlocks, leastClaimRate, silentMs } = NETWORKS.mainnet;
/**
 * What is another number on a network of tests whose wallet runs by mainnet's
 * rules. Its proof rules begin with its first block.
 */
const WITH_RULES: Readonly<Record<string, Partial<AssetNetwork> | undefined>> =
	{
		regtest: {
			splitTreeActivationHeight: 1,
			minConfirmations: tapgarden.defaultMinConfirmations('mainnet'),
			provesBlocks,
			leastClaimRate,
			silentMs
		}
	};

/** The numbers of a wallet's network, with the daemon's name of it. */
export const networkOf = ({
	network: name,
	mainnetRules
}: Pick<ExtensionContext, 'network' | 'mainnetRules'>): AssetNetwork & {
	name: string;
} => {
	if (!Object.keys(NETWORKS).includes(name))
		throw new AssetRefusal('NETWORK_UNSUPPORTED', name);
	return {
		...NETWORKS[name],
		...(mainnetRules === true ? WITH_RULES[name] : undefined),
		name
	};
};
