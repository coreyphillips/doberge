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
import {
	claimedOutputs,
	claimsWait,
	takenPayments
} from './lightning-dual-payout';
import type { IAssetNode } from './lightning-engine';
import type { AssetLightningService } from './lightning-service';
import { lightningStore } from './lightning-store';

/*
 * Where the units are that are in the balance of no channel: in a payment out,
 * on their way back from a channel that closes, on chain, or on their way from
 * there to an address. Each unit is in one place, and the records that say
 * which are written by others for their own ends, so a restart changes no
 * answer. `/state` and `GET /primary` both read it here.
 */

/**
 * The wallet's units of one asset in payments out that are neither decided nor
 * home, and in sends from the chain that have not got their confirmations.
 */
export interface AssetExtensionSending {
	assetId: string;
	unit: AssetExtensionUnit;
	units: string;
}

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

/** Past so many confirmations the library has the last proof of an output. */
const DEEP = 6;

const hex = (bytes: Buffer): string => bytes.toString('hex');
const sum = (all: readonly { units: bigint }[]): bigint =>
	all.reduce((total, { units }) => total + units, 0n);
/** The acts of a history that does not read are none. The steps of the module say that it does not. */
const kept = <Act>(read: () => Act[]): Act[] => {
	try {
		return read();
	} catch (error) {
		if (!(error instanceof AssetRefusal)) throw error;
		return [];
	}
};

/** A payment out that the other side does not have for good. */
interface Payment {
	units: bigint;
	/** It is decided, and the units are this side's again. */
	isBack: boolean;
}
/** The engine's words for a payment out whose units stay with this side. */
const BACK = ['timed-out', 'failed', 'closed'];

/**
 * The payments out of a channel, and the units of those in that are this
 * side's. While it is open, its last round alone says so: a payment that it
 * took out is in the balance again, and ends only once the other side has
 * revoked the round before. Undefined where the host's ledger does not read.
 */
const paymentsOf = (
	core: ExtensionCore,
	node: IAssetNode,
	service: AssetLightningService,
	{ row: { channelId }, word }: Channel,
	assetId: string
): { out: Payment[]; came: bigint } | undefined => {
	const ledger = service.profileChannel(channelId);
	if (!ledger) return { out: [], came: 0n };
	if (ledger.unreadable) return undefined;
	const { history, storage } = core;
	const info = node.getAuxiliaryChannelInfo(channelId);
	const next = ledger.fundings[0]?.next.local ?? 0n;
	const listed = ledger.fundings.flatMap(({ htlcs }) =>
		htlcs.map(({ id, offeredBy, paymentHash, allocations }) => ({
			id,
			isOut: offeredBy === 'local',
			hash: paymentHash,
			units: sum(allocations.filter((each) => hex(each.assetId) === assetId))
		}))
	);
	// Those that never got into a round. The host takes them off the balance too.
	for (const htlc of info?.kind === 'profile' ? info.htlcs : [])
		if (htlc.direction === 'offered' && htlc.htlcId >= next)
			listed.push({
				id: htlc.htlcId,
				isOut: true,
				hash: htlc.paymentHash,
				units: sum(
					(htlc.allocations ?? []).filter(
						(each) => each.assetId.toLowerCase() === assetId
					)
				)
			});
	const payments = [
		...new Map(
			listed.map((each) => [`${each.isOut}/${each.id}`, each])
		).values()
	];
	if (word !== 'closing')
		return {
			out: payments.flatMap(({ isOut, units }) =>
				isOut ? [{ units, isBack: false }] : []
			),
			came: 0n
		};
	const sends = kept(() => history.of('send'));
	const receives = kept(() => history.of('receive'));
	const taken = takenPayments(
		lightningStore(storage, ROWS.lightning),
		hex(channelId)
	);
	const manager = node.getChannelManager?.() as
		| {
				assetPaymentsOfferedEnd?(
					id: Buffer,
					htlc: bigint,
					hash: Buffer
				): { end: string } | undefined;
		  }
		| undefined;
	const out: Payment[] = [];
	let came = 0n;
	for (const { id, isOut, hash, units } of payments) {
		const has = (phase: string): boolean =>
			(isOut ? sends : receives).some(
				({ row }) => row.paymentHash === hex(hash) && row.phase === phase
			);
		if (isOut) {
			// Of one that the other side took on the chain only the row says it.
			const end = manager?.assetPaymentsOfferedEnd?.(channelId, id, hash)?.end;
			const isBack = BACK.includes(end ?? '');
			if (isBack || !has('paid')) out.push({ units, isBack });
		} else if (has('paid') || (!has('lost') && taken.has(hex(hash))))
			came += units;
	}
	return { out, came };
};

/** What comes back of a channel, by what this wallet signed last. */
interface Balance {
	assetId: string | null;
	/** What is sure of it. */
	had: bigint;
	/** Why nobody can say more. */
	reason: AssetExtensionCode | null;
}
const NOTHING: Balance = { assetId: null, had: 0n, reason: null };
/** What a channel has to bring back, its payments apart: nothing while it is open. Undefined where it brings no units. */
const balanceOf = (
	service: AssetLightningService,
	{ row, view, word, conversion, over }: Channel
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
	if (word !== 'closing') return own && { ...NOTHING, assetId: own.assetId };
	// The switch that one closed on is not shown any more once it is over.
	if (!conversion && !(over && row.conversion))
		return row.auxiliary ? known(own) : undefined;
	// It closed during its switch: the chain takes one side of it, whole.
	const status = service.conversionStatus(row.channelId);
	const { role, trade } = status?.host ?? {};
	const taker = role === 'taker';
	const traded = trade && { assetId: hex(trade.assetId), had: trade.units };
	const back = conversion
		? conversion.to === 'bitcoin'
		: row.conversion?.direction === 'to-plain';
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
						assetId:
							(own ?? traded)?.assetId ??
							(back || !conversion ? null : conversion.to),
						had: back && !taker && own ? own.had : 0n,
						reason: 'CHANNEL_CLOSING'
					}
				: undefined;
	}
};

/** What of a channel's units is not in its balance, all of it as of one moment. */
export interface Owed extends Balance {
	channel: Channel;
	out: Payment[];
	since: number | null;
}
/** One for each open channel with units, and for each that closes and brings units back, or has done. */
export const owedOf = (
	core: ExtensionCore,
	node: IAssetNode,
	service: AssetLightningService,
	channels: readonly Channel[]
): Owed[] => {
	const closes = closesByChannel(core);
	const switches = kept(() => switchesOf(core));
	const store = lightningStore(core.storage, ROWS.lightning);
	return channels.flatMap((channel): Owed[] => {
		const { row, word, over } = channel;
		const id = hex(row.channelId);
		// Of one that is over only a claim can come that has lost its block.
		if (over && !claimsWait(store, id)) return [];
		const closedAt = closes.get(id)?.row.at;
		const cut = switches.find(({ own }) => own.channelId === id)?.row;
		const since = closedAt ?? (cut?.phase === 'closed' ? cut.updatedAt : null);
		const balance = balanceOf(service, channel);
		// Of one that closes the claims are looked at even where nothing is owed.
		if (!balance && word !== 'closing') return [];
		const { assetId, had, reason } = balance ?? NOTHING;
		const payments =
			assetId === null
				? { out: [], came: 0n }
				: paymentsOf(core, node, service, channel, assetId);
		return [
			{
				channel,
				since,
				assetId,
				had: had + (payments?.came ?? 0n),
				out: payments?.out ?? [],
				reason: payments ? reason : 'RECORDS_UNREADABLE'
			}
		];
	});
};

/** What pays the units of a close, and of a claim what its row says of it. */
type Paying = Pick<tapgarden.OwnedAssetRecord, 'anchorOutPoint' | 'scriptKey'> &
	Partial<ReturnType<typeof claimedOutputs>[number]>;
/** An output that brought units home. */
interface Home {
	units: bigint;
	/** Its claim is of a payment out that ran out. */
	ranOut: boolean;
}

/**
 * What is still missing of what a channel has to bring, and what nobody has
 * decided of the payments that are not home. The first is right whatever a
 * claim is of: a payment that was on no commitment comes home with the
 * balance, and what the other side closed on an old state for comes as a
 * penalty. The second goes by the claims, and of two payments of one size the
 * one that is decided came first.
 */
const settle = (
	{ had, out }: Pick<Owed, 'had' | 'out'>,
	home: readonly Home[]
): { missing: bigint; undecided: bigint } => {
	const left = [...out].sort((a, b) => Number(b.isBack) - Number(a.isBack));
	for (const { units, ranOut } of home) {
		const own = left.findIndex((each) => ranOut && each.units === units);
		if (own >= 0) left.splice(own, 1);
	}
	const missing = had + sum(out) - sum(home);
	return {
		missing: missing > 0n ? missing : 0n,
		undecided: sum(left.filter(({ isBack }) => !isBack))
	};
};

/** What is under way of a channel. */
export interface Arriving extends Pick<Owed, 'assetId' | 'since' | 'reason'> {
	channelId: string;
	/** On their way back: what is sure of it, where a `reason` says why no more is known. */
	units: bigint;
	/** In payments out that are neither decided nor home. */
	sending: bigint;
}
/**
 * What of the units that are owed is still to come, once the wallet's own
 * outputs are known. What pays them is a claim, the close that both sides
 * signed, or the switch to bitcoin that the channel closed on, and the
 * wallet's record of that output decides: home while it is listed, and once
 * the wallet has spent it since. The block of a claim can go. The host then
 * takes it off the claim's row and marks the record, but where only another
 * block is at that height, and nobody can tell more, it leaves the record: so
 * the row counts too. Another transaction can close the channel then, and the
 * claims of the first are in no block for good. `coins`: the outputs that are
 * home.
 */
export const arrivingOf = async (
	{ adapter, storage }: ExtensionCore,
	owed: readonly Owed[],
	listed: readonly tapgarden.UtxoView[]
): Promise<{ arriving: Arriving[]; coins: tapgarden.UtxoView[] }> => {
	const { assets } = adapter.stores;
	const store = lightningStore(storage, ROWS.lightning);
	const byOutPoint = new Map(listed.map((coin) => [coin.outPoint, coin]));
	const arriving: Arriving[] = [];
	const away = new Set<string>();
	for (const { channel, had, out, assetId, since, reason } of owed) {
		const { row, over } = channel;
		const channelId = hex(row.channelId);
		const { attempt, direction } = row.conversion ?? {};
		const paying: Paying[] = [
			...claimedOutputs(store, channelId),
			...closedOutputs(store, channelId),
			...(attempt && direction === 'to-plain'
				? closedConversionOutputs(store, attempt.toLowerCase())
				: [])
		];
		const home: Home[] = [];
		/** What the claims pay that are in no block. */
		let waits = 0n;
		for (const { confirmed = true, ranOut = false, ...output } of paying) {
			const { anchorOutPoint: outPoint, scriptKey } = output;
			const held = byOutPoint
				.get(outPoint)
				?.assets.find((each) => each.scriptKey === scriptKey);
			const record =
				held || assetId === null
					? undefined
					: await tapgarden.findAsset(assets, assetId, scriptKey, outPoint);
			const units = held?.amount ?? BigInt(record?.amount ?? 0);
			if ((held && confirmed) || record?.spent) {
				home.push({ units, ranOut });
				continue;
			}
			away.add(outPoint);
			if (!confirmed) waits += units;
		}
		const { missing, undecided } = settle({ had, out }, home);
		const sending = over ? 0n : undecided < missing ? undecided : missing;
		let units = missing - sending;
		// Nothing of one that is over can come but what has lost its block.
		if (over && (reason || waits < units)) units = waits;
		if (units || sending || (reason && !over))
			arriving.push({ channelId, assetId, units, sending, since, reason });
	}
	return {
		arriving,
		coins: listed.filter(({ outPoint }) => !away.has(outPoint))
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
	isFinal: boolean;
	/** All of it can be sent: a send moves whatever lies on an output. */
	isSendable: boolean;
}
/** How deep an output has to be before its units can be used. */
export const finalDepth = ({
	minConfirmations,
	tap
}: Pick<ExtensionCore['network'], 'minConfirmations' | 'tap'>): number =>
	minConfirmations ?? tapgarden.defaultMinConfirmations(tap);

/** The wallet's `coins`, each with what the chain says of it. */
export const outputsOf = async (
	core: ExtensionCore,
	coins: readonly tapgarden.UtxoView[],
	tip: number
): Promise<OnChainOutput[]> => {
	const { proofs } = core.adapter.stores;
	const final = finalDepth(core.network);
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
		if (anchor && confirmations !== null && confirmations > DEEP)
			known.set(outPoint, anchor);
		const isFinal = confirmations !== null && confirmations >= final;
		outputs.push({
			coin,
			confirmations,
			sats: anchor?.height ? anchor.sats : null,
			isFinal,
			isSendable:
				isFinal && assets.every((each) => !each.refused && !each.reservedBy)
		});
	}
	return outputs;
};

/** An output as far as it counts. */
export type Counted = Omit<OnChainOutput, 'coin'> & {
	coin: {
		outPoint: string;
		assets: Pick<tapgarden.UtxoAsset, 'assetId' | 'amount' | 'refused'>[];
	};
};

/**
 * What the sends from the chain that are under way make of the wallet's
 * outputs, for one answer. The library lists an output until its send has its
 * confirmations, and what the send leaves only from then on.
 */
export class Moving {
	/** Their units, by asset, until they are the receiver's. */
	readonly sending = new Map<string, bigint>();
	/** What transactions that are out have left with this wallet. */
	readonly made: Counted[] = [];
	/** Outputs that are spent, and those that are in `made` already. */
	private readonly gone = new Set<string>();
	/** Outputs of a send that is not out, with the units that it has still to take from them. */
	private readonly held = new Map<string, { assetId: string; units: bigint }>();

	send(assetId: string, units: bigint): void {
		this.sending.set(assetId, (this.sending.get(assetId) ?? 0n) + units);
	}

	hold(outPoints: readonly string[], assetId: string, units: bigint): void {
		const send = { assetId, units };
		for (const outPoint of outPoints) this.held.set(outPoint, send);
	}

	spend(outPoints: readonly string[]): void {
		for (const outPoint of outPoints) this.gone.add(outPoint);
	}

	isSpent(outPoint: string): boolean {
		return this.gone.has(outPoint);
	}

	isFree(outPoint: string): boolean {
		return !this.gone.has(outPoint) && !this.held.has(outPoint);
	}

	/** What is this wallet's of an output. To be asked once for each. */
	left<Asset extends { assetId: string; amount: bigint }>({
		outPoint,
		assets
	}: {
		outPoint: string;
		assets: readonly Asset[];
	}): Asset[] {
		if (this.gone.has(outPoint)) return [];
		const send = this.held.get(outPoint);
		if (!send) return [...assets];
		return assets.map((each) => {
			if (each.assetId !== send.assetId) return each;
			const taken = send.units < each.amount ? send.units : each.amount;
			send.units -= taken;
			return { ...each, amount: each.amount - taken };
		});
	}
}

/** What the wallet has on chain, by asset. */
const onChainRows = (
	{ names }: ExtensionCore,
	outputs: readonly Counted[],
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
		const { coin, confirmations, sats, isFinal, isSendable } = output;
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
			row.units += amount;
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

/** Where the units are that are in the balance of no channel, as `/state` says it. */
export const unitsOf = async (
	core: ExtensionCore,
	owed: readonly Owed[],
	tip: number
): Promise<{
	sending: AssetExtensionSending[];
	arriving: AssetExtensionArriving[];
	onChain: {
		assets: AssetExtensionOnChain[] | null;
		reason: AssetExtensionCode | null;
	};
}> => {
	const all: Arriving[] = [];
	const sending = new Map<string, bigint>();
	const send = (assetId: string, units: bigint): void =>
		void sending.set(assetId, (sending.get(assetId) ?? 0n) + units);
	let assets: AssetExtensionOnChain[] | null = null;
	try {
		// The sends first: what one of them changes in between is counted as it was.
		const moving = await core.sends.moving();
		for (const [assetId, units] of moving.sending) send(assetId, units);
		const listed = await core.adapter.freighter.listUtxos();
		const { arriving, coins } = await arrivingOf(core, owed, listed);
		const outputs = (await outputsOf(core, coins, tip)).map(
			({ coin, isSendable, ...output }): Counted => ({
				...output,
				coin: { outPoint: coin.outPoint, assets: moving.left(coin) },
				isSendable: isSendable && moving.isFree(coin.outPoint)
			})
		);
		assets = onChainRows(core, [...outputs, ...moving.made], tip);
		all.push(...arriving);
	} catch (error) {
		core.fault(error);
		// Nor can anybody say what is home then of a channel that closes.
		for (const { channel, assetId, had, out, since, reason } of owed) {
			const isOpen = channel.word !== 'closing';
			if (!channel.over && (had || out.length || reason))
				all.push({
					channelId: hex(channel.row.channelId),
					assetId,
					units: 0n,
					sending: isOpen ? sum(out) : 0n,
					since,
					reason: isOpen ? null : 'RECORDS_UNREADABLE'
				});
		}
	}
	for (const { assetId, sending: units } of all)
		if (assetId !== null && units) send(assetId, units);
	return {
		sending: [...sending].map(([assetId, units]) => ({
			assetId,
			unit: core.names.of(assetId),
			units: String(units)
		})),
		arriving: all
			.filter(({ units, reason }) => units || reason)
			.map(({ channelId, assetId, units, since, reason }) => ({
				channelId,
				assetId,
				unit: assetId === null ? null : core.names.of(assetId),
				units: reason ? null : String(units),
				since,
				reason
			})),
		onChain: { assets, reason: assets ? null : 'RECORDS_UNREADABLE' }
	};
};
