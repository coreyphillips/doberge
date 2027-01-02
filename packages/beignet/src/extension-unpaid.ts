import { everyChannel } from './extension-reads';
import type { ExtensionCore } from './extension-types';
import { native, type IAssetNode } from './lightning-engine';
import type { AssetLightningService } from './lightning-service';

const hex = (bytes: Buffer): string => bytes.toString('hex');

/**
 * How many invoices of the wallet's in a unit, an asset's ID or `'bitcoin'`,
 * nobody can pay any more once one of its channels does not hold that unit:
 * none while another channel takes it. An invoice names every channel that
 * there is.
 */
export const unpaidOf = (
	core: ExtensionCore,
	node: IAssetNode,
	service: AssetLightningService,
	unit: string,
	channelId: Buffer
): number => {
	const isTaken = everyChannel(core, node, service).some(
		({ row, view, word, held, conversion }) =>
			!row.channelId.equals(channelId) &&
			(word === 'open' || word === 'waiting') &&
			!held &&
			!conversion &&
			(unit === 'bitcoin'
				? !row.auxiliary
				: view?.assets.some(({ assetId }) => hex(assetId) === unit))
	);
	if (isTaken) return 0;
	const units = service.invoices();
	if (unit !== 'bitcoin')
		return units.filter(
			({ status, assetId }) =>
				status === 'open' && !!assetId && hex(assetId) === unit
		).length;
	const now = core.settings.now() / 1000;
	return (node.listInvoices?.() ?? []).filter(
		({ paymentHash, createdAt, expiry, cancelledAt, bolt12 }) =>
			!cancelledAt &&
			!bolt12 &&
			createdAt! + expiry! > now &&
			!units.some((each) => hex(each.paymentHash) === paymentHash) &&
			// Of one that was paid the engine forgets the record in time.
			node.getPayment(Buffer.from(paymentHash, 'hex'))?.status ===
				native.node.PaymentStatus.PENDING
	).length;
};
