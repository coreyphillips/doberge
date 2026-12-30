import type { TestKeys } from './tapgarden_fixtures';

/*
 * The network on which the tests of jointly funded channels run, and the key
 * rings of their wallets, as `joint_format.ts` has their proof format.
 */
interface JointNetwork {
	/** Its name in this library. */
	name: 'regtest';
	/** Its name in Beignet's wallet. */
	beignet: 'regtest';
	/** The prefix of its addresses. */
	hrp: 'taprt';
	coinType: 1;
}
const NETWORKS = {
	regtest: { name: 'regtest', beignet: 'regtest', hrp: 'taprt', coinType: 1 }
} satisfies Record<string, JointNetwork>;
export type JointNetworkName = keyof typeof NETWORKS;

/** What the worlds of a test are made in. */
interface Setting {
	network: JointNetwork;
	/** Makes a wallet's key ring from its seed, in place of `TestKeys` itself. */
	keys?: (seed?: Buffer<ArrayBuffer>) => TestKeys;
}
let current: Setting = { network: NETWORKS.regtest };

export const jointNetwork = (): JointNetwork => current.network;
/** The address prefix of the network. */
export const hrp = (): JointNetwork['hrp'] => current.network.hrp;
export const jointKeys = (): Setting['keys'] => current.keys;

/** What `run` makes, made in another setting than the rest. */
export const inSetting = async <T>(
	setting: { network?: JointNetworkName; keys?: Setting['keys'] },
	run: () => Promise<T>
): Promise<T> => {
	const before = current;
	current = {
		network: NETWORKS[setting.network ?? before.network.name],
		keys: setting.keys ?? before.keys
	};
	try {
		return await run();
	} finally {
		current = before;
	}
};
/** Names a setting: a world that is made once for many tests is kept under it. */
export const settingName = (): string =>
	`${current.network.name}${current.keys ? ', own keys' : ''}`;
