import { proof, tapgarden, type address } from 'doberge';
import { AssetRefusal } from './extension-codes';
import type { ExtensionContext, ExtensionFeePolicy } from './extension-types';
import type { AssetConversionLimits } from './lightning-conversion-limits';

export type AssetExtensionRole = 'wallet' | 'primary';

/**
 * How much may be at stake on a network. A wallet and its primary each check the
 * amount and the asset of a switch by themselves, since the other one may be of
 * an older version. The rest is the primary's: it sells one asset there, and
 * only to the wallets that its operator has named.
 */
export interface AssetLimits extends AssetConversionLimits {
	/** What all the wallets of one primary may hold of its asset together, in sats. */
	walletsSats: number;
}

export interface AssetNetwork {
	/** Its Taproot Assets network, which gives the address prefix and the proof rules. */
	tap: address.TapNetwork;
	/** Where the strict transfer proof rules begin, on a network that has no height of its own. */
	activationHeight?: number;
	/** Where the newer format of split trees begins, on such a network. Left out, its wallets make the older one. */
	splitTreeActivationHeight?: number;
	/** How deep a transaction of units on chain has to be, where that is not the network's own number. */
	minConfirmations?: number;
	/** Whether only a wallet that runs by mainnet's rules can hold an asset there. */
	needsRules?: true;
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
	/** Left out where a switch may be of any amount and any asset. */
	limits?: AssetLimits;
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
		needsRules: true,
		provesBlocks: true,
		leastClaimRate: 1,
		silentMs: 86_400_000,
		// To end all new switches to an asset, make both of the first two 0. The
		// network stays open for the units that are in channels.
		limits: {
			leastSats: 100_000,
			mostSats: 1_000_000,
			walletsSats: 5_000_000,
			// The first block under the proof rules that hold now.
			issuedFrom: {
				height: proof.networkSplitTreeActivationHeight('mainnet')!,
				time: proof.networkSplitTreeActivationTime('mainnet')!
			}
		},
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
const { provesBlocks, leastClaimRate, silentMs, limits } = NETWORKS.mainnet;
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
			silentMs,
			limits: { ...limits!, issuedFrom: { height: 1, time: 0 } }
		}
	};

/** Refuses a wallet that was made without the rules it would need, as an ordinary one on mainnet was. */
export const requireWallet = (
	{ needsRules }: Pick<AssetNetwork, 'needsRules'>,
	{ mainnetRules }: Pick<ExtensionContext, 'mainnetRules'>
): void => {
	if (needsRules && mainnetRules !== true)
		throw new AssetRefusal('WALLET_UNSUPPORTED');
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
