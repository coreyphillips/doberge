import type { HoldAct, KeptAct } from './extension-history';
import type { AssetExtensionRow } from './extension-reads';
import type { ExtensionCore } from './extension-types';

/*
 * How an asset stands that gets its first channel, by the module's own record
 * of it. `/state` and the routes of a hold both read it here.
 */

/** What the module keeps of a hold beside its row. */
export interface HoldOwn {
	/** The node ID of the primary. */
	peer: string;
	/** How many units the wallet was asked to have room for. */
	wants?: string;
	/** What has to be the wallet's in the channel for the switch, by the quote. */
	needs: number;
	/** What the primary takes for the payment, by the quote. */
	forwardSats: number;
	/** The channel that was there at the quote. */
	there?: string;
	/**
	 * The last payment that was begun. Its hash is written down before anything
	 * is sent: null for one that found no way. `needs` is what is in the channel
	 * once it is paid, and `tries` how many had come to nothing before it.
	 */
	payment?: { hash: string | null; needs: number; tries: number };
	/** In sat/vB, what the switch pays: the payment was worked out by it. */
	satPerVbyte?: number;
	/** The quote of the switch, and so the switch. */
	switchId?: string;
	/** How many switches have failed, for a reason that says no more. */
	failed?: number;
}
export type Hold = KeptAct<HoldAct, HoldOwn>;

/** The newest first. */
export const holdsOf = ({ history }: Pick<ExtensionCore, 'history'>): Hold[] =>
	history.of<'hold', HoldOwn>('hold');

/** The channel that an act is about: the one that was there already, until the primary has named one. */
export const channelOfHold = ({ row, own }: Hold): string | undefined =>
	row.channelId ?? own.there;

/** How long the row of an asset says that it was not set up. */
const TOLD_MS = 86_400_000;
type Stage = Pick<AssetExtensionRow, 'stage' | 'reason' | 'progress'>;

/** What `/state` says of an asset by its newest hold, as long as no channel says it. Undefined where there is nothing to say. */
export const stageOfHold = (
	{ settings }: Pick<ExtensionCore, 'settings'>,
	{ row, open }: Hold
): Stage | undefined => {
	const { phase, confirmations, needed, reason, since, updatedAt } = row;
	if (open && phase !== 'done' && phase !== 'failed' && phase !== 'cancelled')
		return {
			stage: 'setting-up',
			reason: null,
			progress: { step: phase, confirmations, needed, reason, since }
		};
	const isNews = Math.abs(settings.now() - updatedAt) < TOLD_MS;
	return phase === 'failed' && isNews
		? { stage: 'wrong', reason, progress: null }
		: undefined;
};
