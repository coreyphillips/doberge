import { mainnetDualFunding } from '../../src/lightning/dual-funding-network';
import {
	networkActivationHeights,
	type ActivationHeights
} from '../../src/proof/activation';
import { formatHeight, inFormat } from './joint_format';
import type { TestKeys } from './tapgarden_fixtures';

/*
 * The network on which the tests of jointly funded channels run, by
 * JOINT_NETWORK in the environment, and the key rings of their wallets, as
 * `joint_format.ts` has their proof format. Mainnet's blocks are past both
 * of its heights and take the newer format alone: a whole run there needs
 * JOINT_FORMAT=newer too.
 */
interface JointNetwork {
	/** Its name in this library. */
	name: 'regtest' | 'mainnet';
	/** Its name in Beignet's wallet. */
	beignet: 'regtest' | 'bitcoin';
	/** The prefix of its addresses. */
	hrp: 'taprt' | 'tapbc';
	coinType: 0 | 1;
	/** The height of its chain where a test begins. */
	tip: number;
}
const NETWORKS: Record<JointNetwork['name'], JointNetwork> = {
	regtest: {
		name: 'regtest',
		beignet: 'regtest',
		hrp: 'taprt',
		coinType: 1,
		tip: 100
	},
	mainnet: {
		name: 'mainnet',
		beignet: 'bitcoin',
		hrp: 'tapbc',
		coinType: 0,
		tip: 980_000
	}
};
export type JointNetworkName = JointNetwork['name'];

/** What the worlds of a test are made in. */
interface Setting {
	network: JointNetwork;
	/** Makes a wallet's key ring from its seed, in place of `TestKeys` itself. */
	keys?: (seed?: Buffer<ArrayBuffer>) => TestKeys;
}
const named = process.env.JOINT_NETWORK || 'regtest';
if (!Object.prototype.hasOwnProperty.call(NETWORKS, named))
	throw Error(`JOINT_NETWORK ${named} is not known`);
let current: Setting = { network: NETWORKS[named as JointNetworkName] };

/**
 * The switch of these channels on mainnet, in each copy of the library that
 * a test runs: it is on while the tests are there, and off again after.
 */
const switches: { enabled: boolean }[] = [];
const turn = (): void => {
	for (const s of switches) s.enabled = current.network.name === 'mainnet';
};
export const switchAlso = (copy: { enabled: boolean }): void => {
	switches.push(copy);
	turn();
};
switchAlso(mainnetDualFunding);

export const jointNetwork = (): JointNetwork => current.network;
/** The address prefix of the network. */
export const hrp = (): JointNetwork['hrp'] => current.network.hrp;
export const jointKeys = (): Setting['keys'] => current.keys;
/** What a wallet of the tests knows of its network's proof rules. */
export const knownHeights = (): ActivationHeights =>
	current.network.name === 'mainnet'
		? networkActivationHeights('mainnet')
		: { activationHeight: 1, ...formatHeight() };
/** What an app gives its wallet and its host of them: mainnet names its own. */
export const askedHeight = (): ReturnType<typeof formatHeight> =>
	current.network.name === 'mainnet' ? {} : formatHeight();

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
	turn();
	try {
		return await (current.network.name === 'mainnet'
			? inFormat('newer', run)
			: run());
	} finally {
		current = before;
		turn();
	}
};
/** Names a setting: a world that is made once for many tests is kept under it. */
export const settingName = (): string =>
	`${current.network.name}${current.keys ? ', own keys' : ''}`;
