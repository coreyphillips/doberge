import { lightning, proof } from 'doberge';

/*
 * The networks that this adapter knows, and the only place in it that names
 * one. The module's own rows are in `extension-networks.ts`.
 */

/** One network, as each of the parts that meet here calls it. */
export interface NetworkRecord {
	/** In this library, as in `tapd`. */
	readonly name: proof.ActivationNetwork | 'regtest';
	/** In Beignet's Lightning engine. */
	readonly engine: 'mainnet' | 'testnet' | 'signet' | 'regtest';
	/** In Beignet's wallet. */
	readonly wallet: 'bitcoin' | 'testnet' | 'signet' | 'regtest';
	/** The prefix of its Taproot Asset addresses. */
	readonly hrp: 'tapbc' | 'taptb' | 'taprt';
	/** The coin type of its derivation paths. */
	readonly coinType: 0 | 1;
	/** From which block each of its proof rules applies: regtest names none. */
	readonly heights: Readonly<proof.ActivationHeights>;
	/** Whether a host on it needs an engine that proves blocks: elsewhere one that does not will do. */
	readonly provenBlocks?: true;
	/** What an engine names once its own gate for such channels is open, on a network where it has one. */
	readonly gate?: string;
}
const record = (row: Omit<NetworkRecord, 'heights'>): NetworkRecord =>
	Object.freeze({
		...row,
		heights: Object.freeze(proof.networkActivationHeights(row.name))
	});
const NETWORKS: readonly NetworkRecord[] = Object.freeze([
	record({
		name: 'mainnet',
		engine: 'mainnet',
		wallet: 'bitcoin',
		hrp: 'tapbc',
		coinType: 0,
		provenBlocks: true,
		gate: 'mainnetFinalWallets:v1'
	}),
	record({
		name: 'testnet3',
		engine: 'testnet',
		wallet: 'testnet',
		hrp: 'taptb',
		coinType: 1
	}),
	record({
		name: 'testnet4',
		engine: 'testnet',
		wallet: 'testnet',
		hrp: 'taptb',
		coinType: 1
	}),
	record({
		name: 'signet',
		engine: 'signet',
		wallet: 'signet',
		hrp: 'taptb',
		coinType: 1
	}),
	record({
		name: 'regtest',
		engine: 'regtest',
		wallet: 'regtest',
		hrp: 'taprt',
		coinType: 1
	})
]);

/**
 * Every network whose addresses begin with `hrp`: three for `taptb`, none
 * for a prefix that is not known. A caller asks all of them, so that it
 * reads no name and no height of the wrong one.
 */
export const networksWith = (hrp: string): readonly NetworkRecord[] =>
	NETWORKS.filter((n) => n.hrp === hrp);
/**
 * Every network that a wallet of Beignet's `network` can be on: two for its
 * `testnet`, which have one coin type.
 */
export const networksOf = (network: string): readonly NetworkRecord[] =>
	NETWORKS.filter((n) => n.wallet === network);
/** The network that the adapter of a wallet calls `name`. */
export const networkNamed = (name: string): NetworkRecord | undefined =>
	NETWORKS.find((n) => n.name === name);

/** The network of a host whose channels two wallets fund together. */
export type JointNetwork = NetworkRecord & lightning.DualFundingNetwork;
/**
 * The network of `hrp` for such a host, or undefined where no such channel
 * runs. A host asks once, where it is made, and hands the answer to all
 * that it makes: nothing below it asks again. With `provenBlocks` its blocks
 * have to be proved, as on a network that says so by itself.
 */
export const jointNetwork = (
	hrp: string,
	provenBlocks = false
): JointNetwork | undefined => {
	const [network, other] = networksWith(hrp);
	const opened = lightning.dualFundingNetwork(hrp);
	return network && !other && opened
		? Object.freeze({
				...network,
				...(provenBlocks && { provenBlocks }),
				...opened
			})
		: undefined;
};

/** What an engine has to name for such a host on `network`, beside what every one of them needs. */
export const surfacesOn = ({
	provenBlocks,
	gate
}: Pick<NetworkRecord, 'gate'> & { provenBlocks?: boolean }): string[] => [
	...(provenBlocks ? ['proveBlocks:v1'] : []),
	...(gate ? [gate] : [])
];

/** Why a host is refused `dualFunding`, where it is made and where it starts. */
export const JOINT_REFUSAL =
	'Dual funding requires the dualFunding:v1 engine surface, and a network on which such channels run';
/** The same on a network whose blocks the engine has to prove, for an engine, a node or a chain that cannot. */
export const PROOF_REFUSAL =
	'Dual funding on this network requires the proveBlocks:v1 engine surface, and a chain that takes its answers';
/** The same for an engine that does not run such channels there itself, or not yet. */
export const GATE_REFUSAL =
	'Dual funding on this network requires an engine whose own gate for it is open, which it says by the mainnetFinalWallets:v1 surface';
/**
 * Whether the wallet is on the network of its host's channels. A `step` that
 * does nothing for a wallet of another says so, once for its kind: such a
 * step comes back with every block.
 */
export const onNetwork = (
	io: {
		wallet: { network: string };
		network: JointNetwork;
		once(key: string, error: unknown): void;
	},
	step: string
): boolean => {
	const { wallet, network } = io;
	if (wallet.network === network.name) return true;
	io.once(
		'network',
		Error(
			`${step} did nothing: the wallet is on ${wallet.network}, and this host's channels are on ${network.name}`
		)
	);
	return false;
};
