import { AssetRefusal } from './extension-codes';
import type { Prices } from './extension-price';
import { channelsOf } from './extension-reads';
import type { Trades } from './extension-trades';
import type { ExtensionCore } from './extension-types';
import { unitsWorthMsat } from './lightning-conversion-terms';
import type { PrimarySale } from './lightning-payments';

/*
 * What the wallets of a primary hold of its asset together. Some networks have
 * a limit on it.
 */

const hex = (bytes: Buffer): string => bytes.toString('hex');
const unreadable = (): never => {
	throw new AssetRefusal('RECORDS_UNREADABLE');
};

/**
 * What each wallet holds in its channel, those units among them that payments
 * carry, and what a switch of the channel gives it, from its start until it is
 * over. A channel that closes counts until all of it that is this side's is
 * home, whether its wallet has the units back or not.
 */
const inChannels = (core: ExtensionCore): PrimarySale[] => {
	const node = core.node();
	const service = core.service();
	if (!node || !service) throw new AssetRefusal('ASSETS_STARTING');
	return channelsOf(core, node, service).flatMap(
		({ row, view, conversion }) => {
			const channelId = hex(row.channelId);
			const sales: PrimarySale[] = [];
			if (row.auxiliary)
				for (const { assetId, amount, local } of view?.assets ?? unreadable())
					sales.push({
						channelId,
						assetId: hex(assetId),
						units: amount - (local ?? unreadable())
					});
			const { host, direction, state } =
				(conversion && service.conversionStatus(row.channelId)) || {};
			if (state === 'unreadable') unreadable();
			if (direction === 'to-asset' && host?.role === 'giver' && host.trade) {
				const { assetId, units } = host.trade;
				sales.push({ channelId, assetId: hex(assetId), units });
			}
			return sales;
		}
	);
};

/** What units are worth at the last price of their asset, however old, in msat. Throws without one. */
export const worthMsat = (
	prices: Prices,
	{ assetId, units }: Pick<PrimarySale, 'assetId' | 'units'>
): bigint => {
	if (!units) return 0n;
	const last = prices.last(assetId);
	if (!last) throw new AssetRefusal('PRICE_MISSING', undefined, { assetId });
	return unitsWorthMsat(units, last.point);
};

/**
 * What the wallets hold together, in msat, each channel by the largest of what
 * is in it, of what its switch gives and of what a live quote may still sell.
 * `beside` are the quotes that are only being made, and `but` is the channel
 * that asks for one. Throws where that cannot be told.
 */
export const walletsMsat = (
	core: ExtensionCore,
	trades: Trades,
	prices: Prices,
	beside: readonly PrimarySale[] = [],
	but?: string
): bigint => {
	const most = new Map<string, bigint>();
	for (const sale of [...inChannels(core), ...trades.sales(), ...beside]) {
		const { channelId } = sale;
		if (channelId === but) continue;
		const worth = worthMsat(prices, sale);
		if (worth > (most.get(channelId) ?? 0n)) most.set(channelId, worth);
	}
	return [...most.values()].reduce((sum, each) => sum + each, 0n);
};
