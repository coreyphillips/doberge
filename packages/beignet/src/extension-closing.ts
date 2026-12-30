import { tapgarden } from 'doberge';
import type { Channel } from './extension-reads';
import { ROWS } from './extension-rows';
import type { ExtensionCore } from './extension-types';
import { closedConversionOutputs } from './lightning-conversion-closed';
import { claimedOutputs } from './lightning-dual-payout';
import type { AssetLightningService } from './lightning-service';
import { lightningStore } from './lightning-store';

const hex = (bytes: Buffer): string => bytes.toString('hex');

/**
 * The units of a closing channel that are on their way back: this side's,
 * less those that are home. What pays them is a claim, or the switch to
 * bitcoin that the channel closed on, and the wallet's own record of that
 * output decides: home while it is among `onChain`, and once the wallet has
 * spent it since. The host marks the record while its block is off the chain,
 * which takes it out of `onChain`, and then its units are on their way again.
 */
export const comingOf = async (
	{ adapter, storage }: ExtensionCore,
	service: AssetLightningService,
	{ row, view }: Channel,
	onChain: readonly tapgarden.UtxoView[]
): Promise<bigint> => {
	const [{ assetId, local = 0n }] = view!.assets;
	const store = lightningStore(storage, ROWS.lightning);
	const { attempt, direction } = row.conversion ?? {};
	const paid = [
		...claimedOutputs(store, hex(row.channelId)),
		...(attempt && direction === 'to-plain'
			? closedConversionOutputs(store, attempt.toLowerCase())
			: [])
	];
	// `local` is without the units that payments carried, and each of those
	// has a claim of its own.
	const carried = (service.profileChannel(row.channelId)?.fundings ?? [])
		.flatMap(({ htlcs }) => htlcs)
		.flatMap(({ allocations }) => allocations)
		.map(({ units }) => units);
	let coming = local;
	for (const { anchorOutPoint, scriptKey } of paid) {
		const record = await tapgarden.findAsset(
			adapter.stores.assets,
			hex(assetId),
			scriptKey,
			anchorOutPoint
		);
		const listed = onChain.some(
			({ outPoint, assets }) =>
				outPoint === anchorOutPoint &&
				assets.some((each) => each.scriptKey === scriptKey)
		);
		if (!record || !(listed || record.spent)) continue;
		const units = BigInt(record.amount);
		if (units === local || !carried.includes(units)) coming -= units;
	}
	return coming > 0n ? coming : 0n;
};
