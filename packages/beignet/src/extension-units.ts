import { tapgarden } from 'doberge';
import { provenAnchor, type ProvenAnchor } from './anchor-proof';
import { closesByChannel } from './extension-closing';
import { AssetRefusal, type AssetExtensionCode } from './extension-codes';
import type { AssetExtensionUnit } from './extension-names';
import type { Channel } from './extension-reads';
import { ROWS } from './extension-rows';
import { switchesOf } from './extension-standing';
import type { ExtensionCore } from './extension-types';
import { closedOutputs } from './lightning-close-store';
import { closedConversionOutputs } from './lightning-conversion-closed';
import { claimedOutputs, takenPayments } from './lightning-dual-payout';
import type { IAssetNode } from './lightning-engine';
import type { AssetLightningService } from './lightning-service';
import { lightningStore } from './lightning-store';

/*
 * Where the units of a channel are once it closes: on their way back, on
 * chain, or in a payment that its row in the history still stands for. Each
 * unit is in one of them, and the records that say which are written by
 * others for their own ends, so a restart changes no answer. `/state` and
 * `GET /primary` both read it here.
 */

/** Units of a channel that closes, until the wallet has them on chain. */
export interface AssetExtensionArriving {
	channelId: string;
	/** Null where it is not known which asset comes back, or whether one does. */
	assetId: string | null;
	unit: AssetExtensionUnit | null;
	units: string | null;
	/** When this wallet first saw the close, in milliseconds. */
	since: number | null;
	/** Why the units are not known. */
	reason: AssetExtensionCode | null;
}

/** The wallet's units of one asset on chain. */
export interface AssetExtensionOnChain {
	assetId: string;
	unit: AssetExtensionUnit;
	/** Without those of a payment that was under way when its channel closed, until the payment is decided. */
	units: string;
	/** Of them, those that can be sent: in a final block, and in no send, switch or claim. */
	sendableUnits: string | null;
	/** The bitcoin on the outputs that hold them. What holds several assets counts in one of their rows. */
	sats: number | null;
	/** Of the youngest output that is not final. Null once all of them are. */
	confirmations: number | null;
	/** Why one of these is not known. */
	reason: AssetExtensionCode | null;
}

/**
 * Past so many confirmations nothing of an output is looked at again: the
 * engine has said how a payment ended, and the library has the last proof.
 */
const DEEP = 6;

const hex = (bytes: Buffer): string => bytes.toString('hex');
const sum = (units: readonly bigint[]): bigint =>
	units.reduce((all, each) => all + each, 0n);
/** The acts of a history that does not read are none. The steps of the module say that it does not. */
const kept = <Act>(read: () => Act[]): Act[] => {
	try {
		return read();
	} catch (error) {
		if (!(error instanceof AssetRefusal)) throw error;
		return [];
	}
};

/** A payment that was in a channel when it closed. */
interface Payment {
	units: bigint;
	/** It is decided, and the units are this side's. */
	ours: boolean;
	/** Its row in the history stands for the units still. */
	told: boolean;
}
/** The engine's words for a payment out whose units stay with this side. */
const BACK = ['timed-out', 'failed', 'closed'];

/** Undefined where the host's ledger does not read. */
const paymentsOf = (
	core: ExtensionCore,
	node: IAssetNode,
	service: AssetLightningService,
	channelId: Buffer,
	assetId: string,
	/** When this wallet saw the close. */
	closedAt = Number.MAX_VALUE
): Payment[] | undefined => {
	const ledger = service.profileChannel(channelId);
	if (!ledger) return [];
	if (ledger.unreadable) return undefined;
	const { history, storage } = core;
	const info = node.getAuxiliaryChannelInfo(channelId);
	const next = ledger.fundings[0]?.next.local ?? 0n;
	const listed = ledger.fundings.flatMap(({ htlcs }) =>
		htlcs.map(({ id, offeredBy, paymentHash, allocations }) => ({
			id,
			out: offeredBy === 'local',
			hash: hex(paymentHash),
			units: allocations
				.filter((each) => hex(each.assetId) === assetId)
				.map(({ units }) => units)
		}))
	);
	// Those that never got into a round. The host takes them off the balance too.
	for (const htlc of info?.kind === 'profile' ? info.htlcs : [])
		if (htlc.direction === 'offered' && htlc.htlcId >= next)
			listed.push({
				id: htlc.htlcId,
				out: true,
				hash: hex(htlc.paymentHash),
				units: (htlc.allocations ?? [])
					.filter((each) => each.assetId.toLowerCase() === assetId)
					.map(({ units }) => units)
			});
	const sends = kept(() => history.of('send'));
	const receives = kept(() => history.of('receive'));
	const manager = node.getChannelManager?.() as
		| {
				assetPaymentsOfferedEnd?(
					id: Buffer,
					htlc: bigint,
					hash: Buffer
				): { end: string } | undefined;
		  }
		| undefined;
	let taken: ReadonlySet<string> | undefined;
	return [
		...new Map(listed.map((each) => [`${each.out}/${each.id}`, each])).values()
	].map(({ id, out, hash, units }): Payment => {
		// The same invoice can be paid again once a payment of it has failed.
		const act = (out ? sends : receives).find(
			({ row }) => row.paymentHash === hash && row.at <= closedAt
		);
		const phase = act?.row.phase;
		const back = (): boolean =>
			BACK.includes(
				manager?.assetPaymentsOfferedEnd?.(
					channelId,
					id,
					Buffer.from(hash, 'hex')
				)?.end ?? ''
			);
		const claimed = (): boolean =>
			(taken ??= takenPayments(
				lightningStore(storage, ROWS.lightning),
				hex(channelId)
			)).has(hash);
		return {
			units: sum(units),
			ours: out
				? phase === 'failed' || (phase !== 'sending' && back())
				: phase
					? phase === 'paid'
					: claimed(),
			told: out
				? phase === 'sending'
				: phase === 'waiting' || phase === 'expired'
		};
	});
};

/** What comes back of a channel, by what this wallet signed last. */
interface Balance {
	assetId: string | null;
	/** What is sure of it. */
	had: bigint;
	/** Why nobody can say more. */
	reason: AssetExtensionCode | null;
}
/** What this side had in a channel that closes, its payments apart. Undefined where no units come back. */
const balanceOf = (
	service: AssetLightningService,
	{ row, view, conversion }: Channel
): Balance | undefined => {
	const [held, ...more] = view?.assets ?? [];
	const own =
		held?.local === undefined || more.length
			? undefined
			: { assetId: hex(held.assetId), had: held.local };
	const known = (balance?: Omit<Balance, 'reason'>): Balance =>
		balance
			? { ...balance, reason: null }
			: { assetId: null, had: 0n, reason: 'RECORDS_UNREADABLE' };
	if (!conversion) return row.auxiliary ? known(own) : undefined;
	// It closed during its switch: the chain takes one side of it, whole.
	const status = service.conversionStatus(row.channelId);
	const { role, trade } = status?.host ?? {};
	const taker = role === 'taker';
	const traded = trade && { assetId: hex(trade.assetId), had: trade.units };
	const back = conversion.to === 'bitcoin';
	switch (status?.traded) {
		case 'nothing':
			return back ? known(own ?? (taker ? traded : undefined)) : undefined;
		case 'everything':
			if (!back)
				return known(
					own ??
						(trade && traded && !taker
							? { ...traded, had: trade.receiveUnits }
							: traded)
				);
			return taker
				? undefined
				: known(own && traded && { ...own, had: own.had + traded.had });
		default:
			// Of a bitcoin channel that was held for an earlier switch nobody
			// ever says it.
			return row.auxiliary || status?.close === 'open'
				? {
						assetId: (own ?? traded)?.assetId ?? (back ? null : conversion.to),
						had: back && !taker && own ? own.had : 0n,
						reason: 'CHANNEL_CLOSING'
					}
				: undefined;
	}
};

/** What the chain owes this side of a channel, all of it as of one moment. */
export interface Owed extends Balance {
	channel: Channel;
	payments: Payment[];
	since: number | null;
}
/** One for each channel that closes and brings units back, or has done. */
export const owedOf = (
	core: ExtensionCore,
	node: IAssetNode,
	service: AssetLightningService,
	channels: readonly Channel[]
): Owed[] => {
	const closes = closesByChannel(core);
	const switches = kept(() => switchesOf(core));
	return channels.flatMap((channel): Owed[] => {
		const { row, word, over } = channel;
		const id = hex(row.channelId);
		const closedAt = closes.get(id)?.row.at;
		const cut = switches.find(({ own }) => own.channelId === id)?.row;
		const since = closedAt ?? (cut?.phase === 'closed' ? cut.updatedAt : null);
		const none = { channel, payments: [], since };
		if (over) return [{ ...none, assetId: null, had: 0n, reason: null }];
		const balance =
			word === 'closing' ? balanceOf(service, channel) : undefined;
		if (!balance) return [];
		const { assetId } = balance;
		const payments =
			assetId === null
				? []
				: paymentsOf(core, node, service, row.channelId, assetId, closedAt);
		return [
			payments
				? { ...none, ...balance, payments }
				: { ...none, ...balance, reason: 'RECORDS_UNREADABLE' }
		];
	});
};

type Output = Pick<tapgarden.OwnedAssetRecord, 'anchorOutPoint' | 'scriptKey'>;
/** An output that brought units home. */
interface Home {
	outPoint: string;
	units: bigint;
}

/**
 * What is still to come, and what of the units that are home belongs to a
 * payment that its row still stands for. The amounts alone tell a claim of
 * the balance from one of a payment: two of one size are worth the same,
 * whichever of them it is. What fits none is home in another shape: a payment
 * that was on no commitment comes with the balance, and what the other side
 * closed on an old state for comes as a penalty.
 */
const settle = (
	{ had, payments }: Pick<Owed, 'had' | 'payments'>,
	home: readonly Home[]
): { coming: bigint; held: Home[] } => {
	const ours = [had];
	const open: Payment[] = [];
	for (const each of payments)
		if (each.ours) ours.push(each.units);
		else open.push(each);
	let coming = sum(ours);
	const held: Home[] = [];
	const others: Home[] = [];
	for (const each of home) {
		const own = ours.indexOf(each.units);
		const payment =
			own < 0 ? open.findIndex((p) => p.units === each.units) : -1;
		if (payment >= 0) {
			if (open.splice(payment, 1)[0].told) held.push(each);
			continue;
		}
		if (own >= 0) ours.splice(own, 1);
		else others.push(each);
		coming -= each.units;
	}
	// More than was this side's: as far as rows still say so, it is of a payment.
	let more = sum(open.filter(({ told }) => told).map(({ units }) => units));
	if (more > -coming) more = -coming;
	for (const { outPoint, units } of others) {
		if (more <= 0n) break;
		held.push({ outPoint, units: units < more ? units : more });
		more -= units;
	}
	return { coming: coming > 0n ? coming : 0n, held };
};

/** What is on its way back of a channel. `units` is what is sure where a `reason` says why no more is known. */
export interface Arriving extends Pick<Owed, 'assetId' | 'since' | 'reason'> {
	channelId: string;
	units: bigint;
}
/**
 * What of the units that are owed is still to come, once the wallet's own
 * `coins` are known. What pays them is a claim, the close that both sides
 * signed, or the switch to bitcoin that the channel closed on, and the
 * wallet's record of that output decides: home while it is among the coins,
 * and once the wallet has spent it since. The block of a claim can go. The
 * host then takes it off the claim's row and marks the record, but where only
 * another block is at that height, and nobody can tell more, it leaves the
 * record: so the row counts too. Of a channel that was over the mark alone
 * does. `coins`: those that are home. `held`: by outpoint, the units of them
 * that the row of a payment stands for.
 */
export const arrivingOf = async (
	{ adapter, storage }: ExtensionCore,
	owed: readonly Owed[],
	coins: readonly tapgarden.UtxoView[]
): Promise<{
	arriving: Arriving[];
	coins: tapgarden.UtxoView[];
	held: ReadonlyMap<string, bigint>;
}> => {
	const { assets } = adapter.stores;
	const store = lightningStore(storage, ROWS.lightning);
	const byOutPoint = new Map(coins.map((coin) => [coin.outPoint, coin]));
	const isListed = ({ anchorOutPoint, scriptKey }: Output): boolean =>
		!!byOutPoint
			.get(anchorOutPoint)
			?.assets.some((each) => each.scriptKey === scriptKey);
	const gone = owed.some(({ channel }) => channel.over)
		? (await assets.listAssets({ unspentOnly: true })).filter(
				(record) => record.spentExternally && !isListed(record)
			)
		: [];
	const arriving: Arriving[] = [];
	const away = new Set<string>();
	const held = new Map<string, bigint>();
	for (const { channel, since, reason, ...balance } of owed) {
		const { row, over } = channel;
		const channelId = hex(row.channelId);
		let { assetId } = balance;
		let units = 0n;
		if (over) {
			// Another copy of the wallet that spent it leaves its claim in a block.
			const claims = gone.length ? claimedOutputs(store, channelId) : [];
			for (const { anchorOutPoint, scriptKey, confirmed } of claims) {
				const record = gone.find(
					(each) =>
						each.anchorOutPoint === anchorOutPoint &&
						each.scriptKey === scriptKey
				);
				if (confirmed || !record) continue;
				({ assetId } = record);
				units += BigInt(record.amount);
			}
		} else if (assetId !== null) {
			const { attempt, direction } = row.conversion ?? {};
			const paid: (Output & { confirmed?: boolean })[] = [
				...claimedOutputs(store, channelId),
				...closedOutputs(store, channelId),
				...(attempt && direction === 'to-plain'
					? closedConversionOutputs(store, attempt.toLowerCase())
					: [])
			];
			const home: Home[] = [];
			for (const { confirmed = true, ...output } of paid) {
				const { anchorOutPoint: outPoint, scriptKey } = output;
				const record = await tapgarden.findAsset(
					assets,
					assetId,
					scriptKey,
					outPoint
				);
				if (record?.spent || (record && confirmed && isListed(output)))
					home.push({ outPoint, units: BigInt(record.amount) });
				else away.add(outPoint);
			}
			const settled = settle(balance, home);
			units = settled.coming;
			for (const each of settled.held) held.set(each.outPoint, each.units);
		}
		if (units || reason)
			arriving.push({ channelId, assetId, units, since, reason });
	}
	return {
		arriving,
		coins: coins.filter(({ outPoint }) => !away.has(outPoint)),
		held
	};
};

/** By wallet, the outputs whose block is deep. A younger one can still move to another. */
const deep = new WeakMap<object, Map<string, ProvenAnchor>>();

/** An output of the wallet's that holds units. */
export interface OnChainOutput {
	coin: tapgarden.UtxoView;
	/** Null where no proof of it reads, or while the node knows no block. */
	confirmations: number | null;
	/** Null where no proof of it reads. */
	sats: bigint | null;
	/** Of its units, those that the row of a payment stands for still. */
	told: bigint;
	isFinal: boolean;
	/** All of it can be sent: a send moves whatever lies on an output. */
	isSendable: boolean;
}
/** The wallet's `coins`, each with what the chain says of it. */
export const outputsOf = async (
	core: ExtensionCore,
	coins: readonly tapgarden.UtxoView[],
	held: ReadonlyMap<string, bigint>,
	tip: number
): Promise<OnChainOutput[]> => {
	const { network } = core;
	const { proofs } = core.adapter.stores;
	const final =
		network.minConfirmations ?? tapgarden.defaultMinConfirmations(network.tap);
	const known = deep.get(proofs) ?? new Map<string, ProvenAnchor>();
	deep.set(proofs, known);
	const outPoints = new Set(coins.map(({ outPoint }) => outPoint));
	for (const name of known.keys()) if (!outPoints.has(name)) known.delete(name);
	const outputs: OnChainOutput[] = [];
	for (const coin of coins) {
		const { outPoint, assets } = coin;
		let anchor = known.get(outPoint);
		if (!anchor)
			try {
				anchor = await provenAnchor(proofs, coin);
			} catch (error) {
				core.fault(error);
			}
		// The node can be behind the block that this wallet has a proof of.
		const confirmations =
			anchor?.height && tip ? Math.max(tip - anchor.height + 1, 1) : null;
		const isDeep = confirmations !== null && confirmations > DEEP;
		if (anchor && isDeep) known.set(outPoint, anchor);
		const told = isDeep ? 0n : (held.get(outPoint) ?? 0n);
		const isFinal = confirmations !== null && confirmations >= final;
		outputs.push({
			coin,
			confirmations,
			sats: anchor?.height ? anchor.sats : null,
			told,
			isFinal,
			isSendable:
				isFinal &&
				!told &&
				assets.every((each) => !each.refused && !each.reservedBy)
		});
	}
	return outputs;
};

/** What the wallet has on chain, by asset. */
const onChainRows = (
	{ names }: ExtensionCore,
	outputs: readonly OnChainOutput[],
	tip: number
): AssetExtensionOnChain[] => {
	const rows = new Map<
		string,
		{
			units: bigint;
			sendable: bigint;
			sats: bigint;
			/** Confirmations of the youngest that is not final. */
			youngest: number | null;
			unread: boolean;
		}
	>();
	for (const output of outputs) {
		const { coin, confirmations, sats, told, isFinal, isSendable } = output;
		const counted = coin.assets.filter(({ refused }) => !refused);
		for (const [n, { assetId, amount }] of counted.entries()) {
			const row = rows.get(assetId) ?? {
				units: 0n,
				sendable: 0n,
				sats: 0n,
				youngest: null,
				unread: false
			};
			rows.set(assetId, row);
			row.units += n ? amount : amount - told;
			if (isSendable) row.sendable += amount;
			if (!n) row.sats += sats ?? 0n;
			if (confirmations !== null && !isFinal)
				row.youngest = Math.min(row.youngest ?? confirmations, confirmations);
			row.unread ||= sats === null;
		}
	}
	return [...rows].map(
		([assetId, { units, sendable, sats, youngest, unread }]) => ({
			assetId,
			unit: names.of(assetId),
			units: String(units),
			sendableUnits: unread || !tip ? null : String(sendable),
			sats: unread ? null : Number(sats),
			confirmations: unread ? null : youngest,
			reason: unread ? 'RECORDS_UNREADABLE' : tip ? null : 'CHAIN_NO_ANSWER'
		})
	);
};

/** Where the units are that are in no channel any more, as `/state` says it. */
export const unitsOf = async (
	core: ExtensionCore,
	owed: readonly Owed[],
	tip: number
): Promise<{
	arriving: AssetExtensionArriving[];
	onChain: {
		assets: AssetExtensionOnChain[] | null;
		reason: AssetExtensionCode | null;
	};
}> => {
	const rowOf = ({
		channelId,
		assetId,
		units,
		since,
		reason
	}: Arriving): AssetExtensionArriving => ({
		channelId,
		assetId,
		unit: assetId === null ? null : core.names.of(assetId),
		units: reason ? null : String(units),
		since,
		reason
	});
	try {
		const { arriving, coins, held } = await arrivingOf(
			core,
			owed,
			await core.adapter.freighter.listUtxos()
		);
		const outputs = await outputsOf(core, coins, held, tip);
		const assets = onChainRows(core, outputs, tip);
		return { arriving: arriving.map(rowOf), onChain: { assets, reason: null } };
	} catch (error) {
		core.fault(error);
		const reason = 'RECORDS_UNREADABLE';
		return {
			// What is home of them nobody can say either.
			arriving: owed
				.filter(
					({ channel, had, payments, reason: unknown }) =>
						!channel.over && (had || payments.length || unknown)
				)
				.map(({ channel, assetId, since }) =>
					rowOf({
						channelId: hex(channel.row.channelId),
						assetId,
						units: 0n,
						since,
						reason
					})
				),
			onChain: { assets: null, reason }
		};
	}
};
