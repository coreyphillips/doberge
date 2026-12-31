/*
 * The networks on which a channel that both peers fund can run: the only
 * place in this package that names one for it. `lightning` exports the
 * lookup, and never the switch.
 */

/** What such a channel takes from its network. */
export interface DualFundingNetwork {
	/** The prefix of the network's Taproot Asset addresses. */
	readonly hrp: 'taprt' | 'tapbc';
	/**
	 * The network's word in the tags of what both peers sign and keep. The
	 * first channel on a network fixes it for good.
	 */
	readonly tag: 'Regtest' | 'Mainnet';
}
const REGTEST: DualFundingNetwork = Object.freeze({
	hrp: 'taprt',
	tag: 'Regtest'
});
const MAINNET: DualFundingNetwork = Object.freeze({
	hrp: 'tapbc',
	tag: 'Mainnet'
});

/**
 * The gate of these channels on mainnet. No option reaches it. It stays open:
 * with a release that shuts it, or one from before it was open, a wallet whose
 * channel holds units, switches or closes does not start, and nobody watches
 * the channel. Going back to such a release needs the channel in bitcoin first.
 */
export const mainnetDualFunding = { enabled: true };

/**
 * The record of the network whose addresses begin with `hrp`, or undefined
 * where no such channel runs. Whoever asks keeps the answer, and asks once.
 */
export const dualFundingNetwork = (
	hrp: string
): DualFundingNetwork | undefined => {
	if (hrp === REGTEST.hrp) return REGTEST;
	return hrp === MAINNET.hrp && mainnetDualFunding.enabled
		? MAINNET
		: undefined;
};
