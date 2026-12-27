import type { lightning } from 'ts-tap';
import { conversionClosedBlock } from './lightning-conversion-closed';
import {
	isConversionReason,
	type AssetConversionReason
} from './lightning-conversion-reasons';
import {
	conversionTermsKey,
	readConversionRevert,
	readConversionSettle,
	type ConversionAttemptRecord
} from './lightning-dual-conversion-store';
import { payoutsHome } from './lightning-dual-payout';
import type {
	ConversionChannelInfo,
	IAssetConversionTerms,
	IConversionStatus
} from './lightning-engine';

/*
 * What became of a conversion, in words an app shows as they are: why it
 * ended, whether anything was traded, why its channel is held, and what came
 * back of a channel that closed before it was done.
 */

/**
 * Why the node holds a channel for a conversion:
 * - `reorganization`: the block of a finished conversion left the chain. It
 *   may come back, and the channel with it.
 * - `stuck`: that conversion can never confirm any more.
 * - `late`: a conversion that counted as ended confirmed after all.
 * - `refused`: the conversion is in a block, and the node refused to take the
 *   channel up on it.
 */
export type AssetConversionHold =
	'reorganization' | 'stuck' | 'late' | 'refused';

/** The hold of the engine's status, undefined while the channel is not held. */
export const conversionHold = (
	status: IConversionStatus | undefined
): AssetConversionHold | undefined => {
	if (!status?.held) return undefined;
	switch (status.state) {
		case 'stuck':
			return 'stuck';
		case 'adopted':
			return 'reorganization';
		case 'released':
		case 'funded':
		case 'cancelled':
			return 'refused';
		default:
			// The newest attempt ended with nothing in the chain: what holds the
			// channel is its own late confirmation, or an earlier attempt's.
			return 'late';
	}
};

export interface ConversionOutcome {
	/** Absent while the conversion runs, and where it is not known. */
	traded?: 'nothing' | 'everything';
	/** Only of a channel that closed before its conversion was done. */
	close?: 'open' | 'asset' | 'bitcoin';
}

/** Why an ended attempt ended, in one word. */
export const endedReason = (
	status: IConversionStatus,
	record: ConversionAttemptRecord | undefined
): AssetConversionReason | undefined => {
	switch (status.state) {
		case 'withdrawn':
			return isConversionReason(record?.reasonCode)
				? record.reasonCode
				: undefined;
		case 'reverted':
			return 'failed';
		case 'parent-closed':
			return 'unfit';
		case 'stuck':
			return 'held';
		default:
			return undefined;
	}
};

/**
 * What became of the conversion `status` names, from the engine's state and
 * this host's rows, so it reads the same after a restart. `record` is this
 * side's record of the attempt, and `recovered` the engine's word that a
 * force close of the channel's asset funding is over, its units imported.
 */
export function conversionOutcome(
	tx: lightning.LightningStoreTransaction,
	row: ConversionChannelInfo,
	status: IConversionStatus,
	record: ConversionAttemptRecord | undefined,
	recovered: boolean
): ConversionOutcome {
	const toAsset = status.direction === 'to-asset';
	const digest = record?.finalDigest;
	switch (status.state) {
		case 'withdrawn':
		case 'stuck':
			return { traded: 'nothing' };
		case 'reverted': {
			// One that confirmed after all traded once its settle is on record.
			const revert = digest ? readConversionRevert(tx, digest) : undefined;
			if (revert && readConversionSettle(revert)?.status === 'settled')
				return { traded: 'everything' };
			return status.revertedConfirmed ? {} : { traded: 'nothing' };
		}
		case 'adopted':
			return status.held ? {} : { traded: 'everything' };
		case 'parent-closed':
			// The engine says it once the close of the channel as it was
			// before is 6 blocks deep.
			return {
				traded: 'nothing',
				close: toAsset ? 'bitcoin' : recovered ? 'asset' : 'open'
			};
		case 'released':
		case 'funded':
		case 'cancelled': {
			if (!['CLOSED', 'FORCE_CLOSED'].includes(String(row.state))) return {};
			if (!digest || !conversionClosedBlock(tx, digest))
				return { close: 'open' };
			return {
				traded: 'everything',
				close: !toAsset
					? 'bitcoin'
					: unitsHome(tx, row.channelId.toString('hex'), record)
						? 'asset'
						: 'open'
			};
		}
		default:
			return {};
	}
}

/** To an asset: whether the units this side held on the converted channel are back, or it held none. */
const unitsHome = (
	tx: lightning.LightningStoreTransaction,
	channelId: string,
	record: ConversionAttemptRecord
): boolean => {
	const home = payoutsHome(tx, channelId);
	if (home !== undefined) return home;
	// No payout is staged: none is to come only for a side without units.
	const raw = tx.get(conversionTermsKey(record.attempt));
	if (raw === undefined) return false;
	const terms = JSON.parse(raw) as IAssetConversionTerms;
	const split = terms.firstCommitment.units?.[0];
	return split?.[record.isOpener ? 'opener' : 'acceptor'] === '0';
};
