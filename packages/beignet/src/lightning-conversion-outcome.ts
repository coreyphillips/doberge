import type { lightning } from 'doberge';
import { recordedHold } from './lightning-asset-era';
import {
	conversionClosedBlock,
	listedClosed
} from './lightning-conversion-closed';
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
 * Why the node holds a channel for a conversion, until the channel is closed:
 * - `reorganization`: the block of a finished conversion left the chain. The
 *   channel stays held, also when the conversion confirms again. Said too
 *   where this host's rows do not name the conversion.
 * - `stuck`: that conversion can never confirm any more.
 * - `late`: a conversion that counted as ended confirmed after all.
 * - `refused`: the conversion is in a block, and the node refused to take the
 *   channel up on it.
 */
export type AssetConversionHold =
	'reorganization' | 'stuck' | 'late' | 'refused';

/**
 * The hold of the engine's status, undefined while the channel is not held.
 * The engine's flag is the channel's: under an attempt that holds nothing
 * itself it is an earlier conversion's, which this host's rows name. Where
 * they do not, it is told as the one that asks to wait before the close.
 */
export const conversionHold = (
	store: lightning.LightningStore,
	channelId: string,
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
			return recordedHold(store, channelId) ?? 'refused';
		default:
			return status.revertedConfirmed
				? 'late'
				: (recordedHold(store, channelId) ?? 'reorganization');
	}
};

export interface ConversionOutcome {
	/** Absent while the conversion runs, and where it is not known. */
	traded?: 'nothing' | 'everything';
	/** Only of a channel that closed before its conversion was done, or while it was held for it. */
	close?: 'open' | 'asset' | 'bitcoin';
}

/** Why an ended attempt ended, in one word; `closed` when its channel is. */
export const endedReason = (
	status: IConversionStatus,
	record: ConversionAttemptRecord | undefined,
	closed: boolean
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
			return closed ? 'failed' : 'held';
		default:
			return undefined;
	}
};

/**
 * What became of the conversion `status` names, from the engine's state and
 * this host's rows, so it reads the same after a restart. Only the listing
 * says that the channel is closed: a close can still be undone while the node
 * does not. `record` is this side's record of the attempt, and `recovered`
 * says that the units of a closed channel are in the wallet.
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
	const closed = listedClosed(row);
	/** What a close gives back on its asset side, once the units are `home`. */
	const units = (home: boolean): 'asset' | 'open' => (home ? 'asset' : 'open');
	const ours = (): boolean =>
		!!record && unitsHome(tx, row.channelId.toString('hex'), record);
	switch (status.state) {
		case 'stuck':
			// It can never confirm, so its channel closes as it was before.
			return {
				traded: 'nothing',
				...(closed && { close: toAsset ? 'bitcoin' : units(ours()) })
			};
		case 'withdrawn':
			// Held, an earlier conversion of the channel is in doubt.
			return status.held ? {} : { traded: 'nothing' };
		case 'reverted': {
			// One that confirmed after all traded once its settle is on record.
			const revert = digest ? readConversionRevert(tx, digest) : undefined;
			if (revert && readConversionSettle(revert)?.status === 'settled')
				return {
					traded: 'everything',
					...(closed && { close: toAsset ? units(ours()) : 'bitcoin' })
				};
			if (!status.held) return { traded: 'nothing' };
			return closed && status.revertedConfirmed ? { close: 'open' } : {};
		}
		case 'adopted':
			if (!status.held) return { traded: 'everything' };
			if (!closed) return {};
			// Its block may be out of the chain, and the close then the channel's
			// as it was before.
			if (!digest || !conversionClosedBlock(tx, digest))
				return { close: 'open' };
			return {
				traded: 'everything',
				close: toAsset ? units(recovered) : 'bitcoin'
			};
		case 'parent-closed':
			// The engine says it once the close of the channel as it was
			// before is 6 blocks deep. A side that held no unit waits for none
			// then, unless it claims the other's.
			return {
				traded: 'nothing',
				close: toAsset
					? 'bitcoin'
					: units(recovered || (!!record && heldNone(tx, record) && ours()))
			};
		case 'released':
		case 'funded':
		case 'cancelled':
			if (!closed) return {};
			if (!digest || !conversionClosedBlock(tx, digest))
				return { close: 'open' };
			return {
				traded: 'everything',
				close: toAsset ? units(ours()) : 'bitcoin'
			};
		default:
			return {};
	}
}

/**
 * Whether this side's units of the closed channel are back, or it held none.
 * Where no payout is staged, none is to come only for a side without units.
 */
const unitsHome = (
	tx: lightning.LightningStoreTransaction,
	channelId: string,
	record: ConversionAttemptRecord
): boolean => payoutsHome(tx, channelId) ?? heldNone(tx, record);

/**
 * Whether this side held no unit of the channel that closed: the one after a
 * conversion to an asset, or the one before a conversion to bitcoin.
 */
const heldNone = (
	tx: lightning.LightningStoreTransaction,
	record: ConversionAttemptRecord
): boolean => {
	const raw = tx.get(conversionTermsKey(record.attempt));
	if (raw === undefined) return false;
	const terms = JSON.parse(raw) as IAssetConversionTerms;
	const split = terms.firstCommitment.units?.[0];
	if (split) return split[record.isOpener ? 'opener' : 'acceptor'] === '0';
	return (
		record.takerUnits ===
		(record.role === 'taker' ? '0' : terms.units.issuances[0].amount)
	);
};
