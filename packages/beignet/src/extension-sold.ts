import { AssetRefusal } from './extension-codes';
import type { Prices } from './extension-price';
import { channelsOf } from './extension-reads';
import type { Trades } from './extension-trades';
import type { ExtensionCore } from './extension-types';
import { unitsWorthMsat } from './lightning-conversion-terms';
import type { PrimarySale } from './lightning-payments';

/*
 * What the asset channels of a primary hold for its wallets, of all its assets
 * together. Some networks have a limit on it.
 */

const hex = (bytes: Buffer): string => bytes.toString('hex');
const unreadable = (): never => {
	throw new AssetRefusal('RECORDS_UNREADABLE');
};

/**
 * What each wallet holds in a channel, those units among them that payments
 * carry, and what a switch of the channel gives it, from its start until it is
 * over. A channel that closes counts until all of it that is this side's is
 * home, whether its wallet has the units back or not.
 */
const inChannels = (
	channels: ReturnType<typeof channelsOf>,
	service: NonNullable<ReturnType<ExtensionCore['service']>>
): PrimarySale[] =>
	channels.flatMap(({ row, view, conversion }) => {
		const channelId = hex(row.channelId);
		const sales: PrimarySale[] = [];
		if (row.auxiliary) {
			const held = view?.assets ?? [];
			// None on record: its ledger does not read, or the engine has taken a
			// switch over and this host has not yet.
			if (!held.length) unreadable();
			for (const { assetId, amount, local } of held)
				sales.push({
					channelId,
					assetId: hex(assetId),
					units: amount - (local ?? unreadable())
				});
		}
		const { host, direction, state } =
			(conversion && service.conversionStatus(row.channelId)) || {};
		if (state === 'unreadable') unreadable();
		if (direction === 'to-asset' && host?.role === 'giver') {
			if (host.trade) {
				const { assetId, units } = host.trade;
				sales.push({ channelId, assetId: hex(assetId), units });
			} else if (host.state !== 'abandoned') unreadable();
		}
		return sales;
	});

/**
 * What the wallets hold together, in msat, each channel by the largest of what
 * is in it, of what its switch gives and of what a live quote may still sell.
 * It goes by the last price of each asset, however old. Units of one without a
 * price count as the whole channel, so that it stops no other asset. `beside`
 * are the quotes that are only being made. Throws where a record does not read.
 */
export const heldMsat = (
	core: ExtensionCore,
	trades: Trades,
	prices: Prices,
	beside: readonly PrimarySale[] = []
): bigint => {
	const node = core.node();
	const service = core.service();
	if (!node || !service) throw new AssetRefusal('ASSETS_STARTING');
	const channels = channelsOf(core, node, service);
	const sizes = new Map(
		channels.map(({ row }) => [hex(row.channelId), row.fundingSatoshis])
	);
	const most = new Map<string, bigint>();
	for (const { channelId, assetId, units } of [
		...inChannels(channels, service),
		...trades.sales(),
		...beside
	]) {
		const price = units ? prices.last(assetId) : undefined;
		const worth = price
			? unitsWorthMsat(units, price.point)
			: units
				? // A quote for a channel that is gone sells nothing.
					1000n * (sizes.get(channelId) ?? 0n)
				: 0n;
		if (worth > (most.get(channelId) ?? 0n)) most.set(channelId, worth);
	}
	return [...most.values()].reduce((sum, each) => sum + each, 0n);
};
