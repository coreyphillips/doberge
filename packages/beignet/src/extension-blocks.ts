import { tapgarden } from 'doberge';
import { AssetRefusal, type AssetExtensionCode } from './extension-codes';
import type { ExtensionCore } from './extension-types';

/*
 * Whether the chain server gives what the wallet goes by: new blocks, and the
 * headers by which its node proves one. While it does not, a switch and a
 * close wait for it, and no switch to an asset begins, since none could end.
 */

/** The step of a pass that looks. */
export const BLOCKS = 'blocks';
/** What it can find wrong. */
const FOUND: readonly AssetExtensionCode[] = [
	'CHAIN_SILENT',
	'CHAIN_NO_ANSWER'
];

/** What was wrong at the last look. Null where nothing was, and where nobody looks. */
export const blindBy = (
	core: Pick<ExtensionCore, 'failing'>
): AssetExtensionCode | null => {
	const code = core.failing().find(({ step }) => step === BLOCKS)?.code;
	return code && FOUND.includes(code) ? code : null;
};
/** The same for what comes back of a channel that one side closed alone: the server can answer for all but that. */
export const payoutBlindBy = (
	core: Pick<ExtensionCore, 'failing' | 'adapter' | 'host'>,
	channelId: string
): AssetExtensionCode | null => {
	const found = blindBy(core);
	if (found || !core.adapter.chain.provenBlocks) return found;
	const silent = core.host
		.failedPayouts()
		.some(
			(each) => each.channelId === channelId && tapgarden.isNoAnswer(each.error)
		);
	return silent ? 'CHAIN_NO_ANSWER' : null;
};

/**
 * Looks now, and throws what is wrong. A block is proved until that worked
 * once, and `again` says whether something rests on it since. A wallet that
 * runs by none of mainnet's rules, over a node that proves no blocks, asks its
 * server nothing.
 */
export const blocksLook = (
	core: Pick<ExtensionCore, 'adapter' | 'network' | 'settings'>
): ExtensionCore['lookAtBlocks'] => {
	let proved = false;
	return async (again) => {
		const { chain } = core.adapter;
		const { silentMs } = core.network;
		if (!silentMs && !chain.provenBlocks) return;
		let tip: number | undefined;
		let failure: unknown;
		try {
			tip = await chain.currentHeight();
		} catch (error) {
			failure = error;
		}
		// A connection that has died says nothing of it, and neither does a server
		// whose own chain stands still: both leave the wallet with an old block.
		const mined = chain.tipTime();
		if (
			silentMs &&
			mined !== undefined &&
			core.settings.now() - mined > silentMs
		)
			throw new AssetRefusal('CHAIN_SILENT');
		if (tip === undefined) throw failure;
		if (proved && !again()) return;
		await chain.proveRecent(tip);
		proved = true;
	};
};
