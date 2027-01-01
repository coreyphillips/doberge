import { proof } from 'doberge';
import {
	AssetRefusal,
	closeCodeFor,
	isFenced,
	isOpenQuestion,
	type AssetExtensionCode
} from './extension-codes';
import { blindBy, payoutBlindBy } from './extension-blocks';
import type { CloseAct, KeptAct } from './extension-history';
import type { Channel, ChannelRow } from './extension-reads';
import { ROWS } from './extension-rows';
import { switchesByChannel } from './extension-standing';
import type { ExtensionCore } from './extension-types';
import { connection, states } from './extension-wait';
import { CLOSE_BLOCKS } from './lightning-close-import';
import {
	closeEstimate,
	closeShares,
	LEAST_FEERATE,
	type CloseShare
} from './lightning-close-layout';
import { importedChannels, keptCloses } from './lightning-close-store';
import { openerCostSats } from './lightning-conversion-terms';
import { unbytes } from './lightning-dual-funding-data';
import {
	leastClaimed,
	type AssetOpenPair,
	type IAssetNode,
	type IProfileChannelInfo
} from './lightning-engine';
import { convertedFeerate } from './lightning-profile-view';
import type {
	AssetChannelView,
	AssetLightningService
} from './lightning-service';
import { lightningStore } from './lightning-store';

/*
 * How a channel that holds an asset closes. `/state`, the routes of a close
 * and its row in the history read it here, so they say the same. Where its
 * units are meanwhile, `extension-units.ts` says.
 */

export type ClosePhase =
	/** Asked for by either side, and not signed by both. */
	| 'waiting'
	/** Both have signed, and its transaction gets its blocks. */
	| 'confirming'
	/** One side closed the channel alone, and what it held is on its way back. */
	| 'forced'
	/** All that comes back is the wallet's again. */
	| 'done';

/**
 * `POST /close`, and the `close` of `GET /close` and of `/state`: the close of
 * a channel that held an asset, and how it stands. What is not known is null.
 */
export interface AssetExtensionClose {
	channelId: string;
	phase: ClosePhase;
	/** The asset, and this side's units of it that come back. */
	assetId: string | null;
	units: string | null;
	/**
	 * This side's bitcoin that comes back without units. Of a channel that
	 * one side closed alone, all it had there, before any fee, or 0 where
	 * that is too little to pay for its own claim: it stays where it is.
	 */
	sats: number | null;
	/** What this side paid of the fee of a close that both sides signed. */
	feeSats: number | null;
	/** The transaction that both have signed. */
	txid: string | null;
	/** The blocks it has, up to `needed`. */
	confirmations: number | null;
	needed: number;
	/** What it waits for: of a `waiting` one, null while the two nodes agree on it, and later while blocks come as they should. */
	reason: AssetExtensionCode | null;
	/** When that began to be the reason, in milliseconds. */
	since: number | null;
	/** When this wallet first saw it, in milliseconds. */
	at: number | null;
	/** The wallet's own time when it answered: the clock of an app may be off. */
	now: number;
}

/** What the module keeps of a close beside its row. */
export interface CloseOwn {
	peer: string;
}
export type Close = KeptAct<CloseAct, CloseOwn>;
type Standing = Omit<CloseAct, 'kind' | 'id' | 'at' | 'updatedAt' | 'since'>;

const hex = (bytes: Buffer): string => bytes.toString('hex');

export const closesOf = ({ history }: ExtensionCore): Close[] =>
	history.of<'close', CloseOwn>('close');

/** The same by their channel. None where a row does not read, which the step of a close says. */
export const closesByChannel = (
	core: ExtensionCore
): ReadonlyMap<string, Close> => {
	try {
		return new Map(closesOf(core).map((act) => [act.row.id, act]));
	} catch (error) {
		if (!(error instanceof AssetRefusal)) throw error;
		return new Map();
	}
};

/** Whether the wallet's own output of a commitment on chain is spent, in a block. */
const payoutSpent = (node: IAssetNode, channelId: Buffer): boolean => {
	const manager = node.getChannelManager?.() as
		| {
				assetOpeningCollateral?(
					id: Buffer
				): { payoutSpent?: boolean } | undefined;
		  }
		| undefined;
	return manager?.assetOpeningCollateral?.(channelId)?.payoutSpent === true;
};

/**
 * Whether nothing of a channel that holds an asset has to come back any more.
 * The host goes by the units: of a side without any it says so as soon as the
 * channel has closed, and its bitcoin can lie there for a day still.
 */
export const isOver = (
	{ storage }: ExtensionCore,
	node: IAssetNode,
	{ channelId, assets, recovery }: AssetChannelView
): boolean => {
	if (recovery !== 'complete' || !channelId) return recovery === 'complete';
	if (assets.some(({ local }) => local !== 0n)) return true;
	const info = node.getAuxiliaryChannelInfo(channelId);
	return (
		(info?.kind === 'profile' && info.closeRecovered === true) ||
		payoutSpent(node, channelId) ||
		importedChannels(lightningStore(storage, ROWS.lightning)).has(
			hex(channelId)
		)
	);
};

/** What another close can still give this side, or a claim that can be made at once, is here by then. */
const SETTLED_MS = 2 * 86_400_000;
/** Whether the row has said for that long that one side closed the channel alone. */
const isSettled = (
	{ settings }: ExtensionCore,
	close: Close | undefined
): boolean =>
	(close?.row.phase === 'forced' || close?.row.phase === 'done') &&
	settings.now() - close.row.updatedAt > SETTLED_MS;
/**
 * The feerate of the commitments of a channel that holds an asset, in
 * sat/kw. Where the engine has lost the channel's last state it lists none,
 * and only the host's record of a switch has one.
 */
export const feerateOf = (
	{ storage }: Pick<ExtensionCore, 'storage'>,
	{ channelId, feeratePerKw }: ChannelRow
): number | undefined =>
	feeratePerKw ??
	convertedFeerate(lightningStore(storage, ROWS.lightning), channelId);
/**
 * Whether the bitcoin that this side had in a channel, and that has not come
 * back, stays there for good. The engine never claims what is worth less
 * than its claim costs at the least feerate it pays, and does not say so. Nor does
 * it say which side closed alone: the claim is smaller where it was the
 * other one, so what could pay for that claim only is waited for a while.
 */
export const isLeft = (
	core: ExtensionCore,
	node: IAssetNode,
	row: ChannelRow,
	{ initiator, recovery }: AssetChannelView,
	close: Close | undefined
): boolean => {
	const info = node.getAuxiliaryChannelInfo(row.channelId);
	const script = node.getSweepDestinationScript?.();
	if (recovery !== 'complete' || info?.state !== 'FORCE_CLOSED' || !script)
		return false;
	const least = leastClaimed(core.storage, script, isSettled(core, close));
	// The opener paid for the commitment. Where nothing says how much, the
	// least there is: the rest looks larger then, and is waited for.
	const cost = (): bigint =>
		openerCostSats(feerateOf(core, row) ?? LEAST_FEERATE, 0);
	return info.localBalanceMsat / 1000n - (initiator ? cost() : 0n) < least;
};

/** A channel that holds an asset: what the host says of it, and the engine. */
interface Held {
	view: AssetChannelView;
	info: IProfileChannelInfo;
}
const heldOf = (node: IAssetNode, { row, view }: Channel): Held | undefined => {
	const info = node.getAuxiliaryChannelInfo(row.channelId);
	return view && info?.kind === 'profile' ? { view, info } : undefined;
};

/** What a close gives this side, and what of its bitcoin it pays for it. */
export interface CloseFigures {
	sats: number;
	withUnitsSats: number;
	feeSats: number;
}
/** The figures by what a close gives each side, the opener first. Undefined where the units of the two cannot be told. */
const figuresOf = (
	{ view: { initiator, assets }, info }: Held,
	sharesOf: (
		holds: AssetOpenPair<boolean>,
		balances: AssetOpenPair<bigint>
	) => AssetOpenPair<CloseShare> | undefined
): CloseFigures | undefined => {
	const [{ local, remote } = {}, ...more] = assets;
	if (local === undefined || remote === undefined || more.length)
		return undefined;
	const byRole = <T>(here: T, there: T): AssetOpenPair<T> =>
		initiator ? [here, there] : [there, here];
	const had = info.localBalanceMsat / 1000n;
	const share = sharesOf(
		byRole(local > 0n, remote > 0n),
		byRole(had, info.remoteBalanceMsat / 1000n)
	)?.[initiator ? 0 : 1];
	if (!share) return undefined;
	const { sats, withUnits } = share;
	const fee = had - sats - withUnits;
	return {
		sats: Number(sats),
		withUnitsSats: Number(withUnits),
		feeSats: Number(fee > 0n ? fee : 0n)
	};
};

/** The highest feerate the engine closes at, and the one before its first estimate. */
const MOST_FEERATE = 100_000;
const FIRST_FEERATE = 1_000;
/**
 * About what a close that both sides signed now would give this side, by the
 * feerate that this node asks for. `short`: the opener cannot pay that, and
 * the figures are by the lowest feerate. Undefined where it cannot pay even
 * that.
 */
export const estimateOf = (
	node: IAssetNode,
	channel: Channel
): (CloseFigures & { short: boolean }) | undefined => {
	const held = heldOf(node, channel);
	const at = (feeratePerKw: number): CloseFigures | undefined =>
		held &&
		figuresOf(held, (holds, balances) =>
			closeEstimate(holds, balances, held.view.initiator, feeratePerKw)
		);
	const rate = node.getFeeSnapshot?.()?.currentSatPerVbyte;
	const wanted = rate === undefined ? FIRST_FEERATE : Math.ceil(rate * 250);
	const now = at(Math.min(MOST_FEERATE, Math.max(LEAST_FEERATE, wanted)));
	const figures = now ?? at(LEAST_FEERATE);
	return figures && { ...figures, short: !now };
};

/** The payments in a channel, and whether anything of one has still to be settled between the two. */
export const paymentsIn = (
	node: IAssetNode,
	channelId: Buffer
): { count: number; moving: boolean } => {
	const info = node.getAuxiliaryChannelInfo(channelId);
	if (info?.kind !== 'profile') return { count: 0, moving: false };
	const { htlcs, outbox, undelivered, roundInProgress } = info;
	return {
		count: htlcs.length,
		moving: !!(htlcs.length || outbox || undelivered || roundInProgress)
	};
};

/** A node states it where its host closes such a channel together with the other side. */
const CLOSE_FEATURE = 466;
/** Why the two cannot close the channel together, by what both do and by the host's own check. */
export const hinderedBy = (
	core: ExtensionCore,
	node: IAssetNode,
	service: AssetLightningService,
	{ row: { channelId, peerPubkey } }: Channel
): AssetExtensionCode | null => {
	const own = (
		node as { getLocalFeatures?: () => unknown }
	).getLocalFeatures?.();
	const theirs = connection(core, peerPubkey)?.features;
	if (!states(own, CLOSE_FEATURE) || !states(theirs, CLOSE_FEATURE))
		return 'CLOSE_NOT_OFFERED';
	try {
		service.checkClose(channelId);
		return null;
	} catch (error) {
		if (isFenced(error)) throw error;
		const code = closeCodeFor(error);
		// Only the log can say which record it was.
		if (code === 'RECORDS_UNREADABLE' || isOpenQuestion(code))
			core.fault(error);
		return code;
	}
};

/** What a close waits for that the two have not both signed. Null while they agree on it. */
const waitsFor = (
	core: ExtensionCore,
	node: IAssetNode,
	service: AssetLightningService,
	channel: Channel
): AssetExtensionCode | null => {
	const { channelId, peerPubkey } = channel.row;
	if (!connection(core, peerPubkey)) return 'PEER_UNREACHABLE';
	if (paymentsIn(node, channelId).moving) return 'PAYMENTS_UNDER_WAY';
	return (
		hinderedBy(core, node, service, channel) ??
		(estimateOf(node, channel)?.short === false ? null : 'CLOSE_FEE_SHORT')
	);
};

/** The engine's words for what the transaction of a close by one side alone waits for beside its block. */
const EXITS = new Map<string | undefined, AssetExtensionCode>([
	['coin', 'EXIT_COIN_SHORT'],
	['fee', 'EXIT_FEES_HIGH'],
	// The server does not take it with the coin that pays more for it.
	['package', 'EXIT_FEES_HIGH'],
	['server', 'CHAIN_NO_ANSWER']
]);
/**
 * How long the server may take to show the transaction, in milliseconds. The
 * engine has the same word for one that did not yet, at the start of every
 * such close, as for one that refuses it, and tries again at each block.
 */
const SHOWN_MS = 600_000;
/** What such a close waits for. Null while only its blocks are missing. */
const exitWaitsFor = (
	core: ExtensionCore,
	{ channelId, exit }: ChannelRow
): AssetExtensionCode | null => {
	const blind = payoutBlindBy(core, hex(channelId));
	const early =
		exit?.waitsFor === 'server' && core.settings.now() - exit.since < SHOWN_MS;
	// Nobody can say how a close stands by an old block.
	return early || blind === 'CHAIN_SILENT'
		? blind
		: (EXITS.get(exit?.waitsFor) ?? blind);
};

/** The transactions that both sides may have signed to close a channel, and the values of their outputs. */
export const signedCloses = (
	{ storage }: ExtensionCore,
	channelId: string
): { txid: string; values: bigint[] }[] =>
	keptCloses(lightningStore(storage, ROWS.lightning), channelId).map(
		({ txid, transaction }) => ({
			txid,
			values: proof
				.decodeTx(unbytes(transaction))
				.txOut.map(({ value }) => value)
		})
	);
/** What the two have signed. Where there are several, the chain says which one counts, and `txid` names it. */
const signedOf = (
	core: ExtensionCore,
	held: Held,
	txid: string | null | undefined
): Pick<Standing, 'txid' | 'sats' | 'feeSats'> => {
	try {
		const closes = signedCloses(core, hex(held.info.channelId));
		const close =
			closes.length > 1 ? closes.find((each) => each.txid === txid) : closes[0];
		const figures =
			close &&
			figuresOf(held, (holds, balances) =>
				closeShares(close.values, holds, balances[1])
			);
		if (figures) {
			const { sats, feeSats } = figures;
			return { txid: close.txid, sats, feeSats };
		}
	} catch (error) {
		if (isFenced(error)) throw error;
		core.fault(error);
	}
	return { txid: null, sats: null, feeSats: null };
};

/**
 * How the close of a channel stands now. `kept` is what its row says so far.
 * Null for a channel that is open or that closed during a switch, and for one
 * that a side closed alone and that was over before anybody looked.
 */
const closeNow = (
	core: ExtensionCore,
	node: IAssetNode,
	service: AssetLightningService,
	channel: Channel,
	kept?: CloseAct
): Standing | null => {
	const { word, conversion, over, left } = channel;
	const held = heldOf(node, channel);
	if (word !== 'closing' || conversion || !held) return null;
	const { state, assets } = held.view;
	const together = state === 'CLOSED';
	if (over && !left && !kept && !together) return null;
	const [units] = assets;
	const standing: Standing = {
		phase: 'waiting',
		// Where its ledger does not read, the switch that made it says which.
		assetId: units
			? hex(units.assetId)
			: (kept?.assetId ??
				switchesByChannel(core).get(hex(channel.row.channelId))?.row.assetId ??
				null),
		units: units?.local === undefined ? null : String(units.local),
		sats: null,
		feeSats: null,
		txid: null,
		confirmations: null,
		needed: CLOSE_BLOCKS,
		reason: null
	};
	if (together) {
		// Its proofs can be long: they are read at its start, and at its end.
		const read = !over && kept?.txid && kept.sats !== null;
		const { txid, sats, feeSats } = read
			? kept
			: signedOf(core, held, kept?.txid);
		const blocks = txid && txid === kept?.txid ? kept.confirmations : null;
		return {
			...standing,
			phase: over ? 'done' : 'confirming',
			txid,
			sats,
			feeSats,
			confirmations: over ? CLOSE_BLOCKS : blocks,
			reason: over ? null : blindBy(core)
		};
	}
	if (state === 'FORCE_CLOSED')
		return {
			...standing,
			phase: over ? 'done' : 'forced',
			// What was said to stay there has not come back either.
			sats:
				left || kept?.sats === 0
					? 0
					: Number(held.info.localBalanceMsat / 1000n),
			reason: over ? null : exitWaitsFor(core, channel.row)
		};
	return { ...standing, reason: waitsFor(core, node, service, channel) };
};

/**
 * Writes down how each close of these channels stands: the engine's own
 * record says which close, whoever asked for it. True where any of it is new.
 */
export const noteCloses = (
	core: ExtensionCore,
	node: IAssetNode,
	service: AssetLightningService,
	channels: readonly Channel[]
): boolean => {
	let news = false;
	const acts = new Map(closesOf(core).map((act) => [act.row.id, act]));
	for (const channel of channels) {
		const id = hex(channel.row.channelId);
		const act = acts.get(id);
		if (act?.open === false) continue;
		const row = closeNow(core, node, service, channel, act?.row);
		if (!row) continue;
		// What stays there is over at once, and is looked at for a while
		// still: the chain can take another close, or none.
		const open =
			row.phase !== 'done' || (channel.left && !isSettled(core, act));
		if (act) {
			if (core.history.change(act, { row, open })) news = true;
			continue;
		}
		core.history.add<CloseAct, CloseOwn>(
			{ kind: 'close', id, ...row },
			{ peer: channel.row.peerPubkey },
			open
		);
		news = true;
	}
	return news;
};

/** The close of a channel as an app is told of it: null where `closeNow` has none. One that is done stays as it ended. */
export const closeOf = (
	core: ExtensionCore,
	node: IAssetNode,
	service: AssetLightningService,
	channel: Channel
): AssetExtensionClose | null => {
	const channelId = hex(channel.row.channelId);
	const act = closesByChannel(core).get(channelId);
	const now =
		act?.open === false
			? act.row
			: closeNow(core, node, service, channel, act?.row);
	if (!now) return null;
	const { phase, assetId, units, sats, feeSats } = now;
	const { txid, confirmations, needed, reason } = now;
	const written = reason !== null && act?.row.reason === reason;
	return {
		channelId,
		phase,
		assetId,
		units,
		sats,
		feeSats,
		txid,
		confirmations,
		needed,
		reason,
		since: written ? act.row.since : null,
		at: act?.row.at ?? null,
		now: core.settings.now()
	};
};
