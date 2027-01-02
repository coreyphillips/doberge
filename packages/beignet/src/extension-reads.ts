import {
	closeOf,
	closesByChannel,
	feerateOf,
	isLeft,
	isOver,
	noteCloses,
	type AssetExtensionClose
} from './extension-closing';
import { AssetRefusal, type AssetExtensionCode } from './extension-codes';
import { channelOfHold, holdsOf, stageOfHold } from './extension-holding';
import type { AssetExtensionUnit } from './extension-names';
import type { AssetExtensionRole, AssetNetwork } from './extension-networks';
import type { FailingStep, PassStep } from './extension-pass';
import {
	OVER,
	switchesByChannel,
	switchOf,
	type AssetExtensionSwitch,
	type SwitchPhase
} from './extension-standing';
import type { ExtensionCore, ExtensionPart } from './extension-types';
import {
	owedOf,
	unitsOf,
	type AssetExtensionArriving,
	type AssetExtensionOnChain,
	type Elsewhere
} from './extension-units';
import { connection, converts } from './extension-wait';
import { carrierMsat } from './lightning-carrier';
import { CLOSE_BLOCKS } from './lightning-close-import';
import { paymentsLeft } from './lightning-conversion-terms';
import type { IAssetNode, IConversionStatus } from './lightning-engine';
import type {
	AssetChannelView,
	AssetLightningService
} from './lightning-service';

/*
 * What the two reads answer. A value that is not known is null, never 0,
 * and the `reason` beside it says why; `reason` is null where the values
 * stand. Units are decimal strings, sats are numbers.
 */

type Reason = AssetExtensionCode | null;

/** `GET /info`: how the module is doing. */
export interface AssetExtensionInfo {
	role: AssetExtensionRole;
	/** Whether the wallet's asset channels can be used now. */
	ready: boolean;
	reason: Reason;
	/** As the daemon names it. */
	network: string;
	/** Whether assets run on it. Always so where there is an answer: a network that is not open has none. */
	open: true;
	/** Whether this node proves the blocks that a proof names, and takes no server's word for them. */
	provesBlocks: boolean | null;
	/** Whether this node can switch a channel between bitcoin and an asset. */
	converts: boolean | null;
	/** How much may be at stake on this network, in sats. Null where nothing limits it. */
	limits: {
		/** The most that one switch to an asset takes, the fee included. No limit is on the way back. */
		switchSats: number;
		/** What all the asset channels of one primary may hold for its wallets together. */
		heldSats: number;
		/**
		 * The first block in which an asset may have been issued: its height, and
		 * the time in its header, in milliseconds. One with a group is not taken.
		 */
		mintedSince: { height: number; time: number };
	} | null;
	/** Null for a primary, which has none. */
	primary: {
		peer: string | null;
		connected: boolean;
		converts: boolean | null;
		reason: Reason;
	} | null;
	/** `missing` when the app keeps none. Whether one is due is not followed yet. */
	backup: { state: 'missing' | 'unknown' };
	/** What the module could not do, and tries again. */
	failing: FailingStep[];
	/** The wallet's own time when it answered: the clock of an app may be off. */
	now: number;
}

export interface AssetExtensionLimit {
	/** The most units one payment can carry now. */
	maxUnits: string | null;
	reason: Reason;
}

/** How far an asset is in a wallet. */
export type AssetExtensionStage =
	/** It has no channel. */
	| 'none'
	/** It gets its first channel, or one is being switched to it. */
	| 'setting-up'
	| 'ready'
	/** Its last channel is being switched back to bitcoin, or closes. */
	| 'closing'
	/** Something that does not pass by itself, or that came to nothing within a day: the `reason` of the row says what. */
	| 'wrong';

/** What is under way while an asset is set up, or closes. */
export interface AssetExtensionProgress {
	/** An asset that gets its first channel goes through the first four. */
	step:
		| 'asking'
		| 'opening'
		| 'filling'
		| 'switching'
		| 'switching-back'
		| 'closing';
	/** The blocks that its transaction has, up to `needed`. Null where there is none yet, and of a channel that one side closed alone. */
	confirmations: number | null;
	needed: number;
	/** What it waits for beside its blocks, and since when in milliseconds. */
	reason: Reason;
	since: number | null;
}

/** One asset: what the wallet has of it, and what it can do with it now. */
export interface AssetExtensionRow {
	assetId: string;
	unit: AssetExtensionUnit;
	/** Whether the primary offers it. Null while it has never said what it offers. */
	offered: boolean | null;
	stage: AssetExtensionStage;
	/** Of `wrong`, why. What passes by itself is the reason of `send` and `receive`. */
	reason: Reason;
	/** With `setting-up` and `closing`. */
	progress: AssetExtensionProgress | null;
	/** Each unit is in one of `inChannels`, `arriving` and `onChain`. */
	balance: {
		/** All three together. */
		units: string | null;
		/** In channels that do not close, without those that payments under way carry. */
		inChannels: string | null;
		/** On their way back from channels that close. */
		arriving: string | null;
		/** On chain, without those that a send takes away. */
		onChain: string | null;
		/**
		 * What payments out carry that nobody has decided, also once their channel
		 * closes, until the wallet has it on chain. And what a send from the chain
		 * takes to its address, until it has its confirmations. It is not in `units`.
		 */
		sending: string;
		/** Why one of these is not known. */
		reason: Reason;
	};
	/** The most that one payment carries now. */
	send: AssetExtensionLimit;
	receive: AssetExtensionLimit;
	/** Of its units on chain. Null where there are none. */
	onChain: AssetExtensionOnChain | null;
	/** The one that `send`, `receive` and `stage` go by first, and those that close last. */
	channels: AssetExtensionChannel[];
}

/** A channel, as far as it has to do with assets. */
export interface AssetExtensionChannel {
	channelId: string;
	/** The node ID of the other side. */
	peer: string;
	state: ChannelWord;
	/** It carries no payment because of a switch. Most such holds last until it is closed by force. */
	held: boolean;
	closing: boolean;
	/** This side's bitcoin in it. Of one that closes, what it had. */
	sats: number | null;
	/** This side's units in it, without those that payments under way carry. Of one that closes, what it had. Null for one that holds bitcoin. */
	units: string | null;
	/** The other side's, by the same rule. None while the channel carries no payment for a reason that does not pass. */
	receivableUnits: string | null;
	/**
	 * How many more payments this side's bitcoin in it carries, one after the
	 * other. Null where that is not known, and while it carries none for a
	 * reason that does not pass.
	 */
	sendablePayments: number | null;
	/** Of one that closes, what has still to come back of its units, or may have. */
	arriving: AssetExtensionArriving | null;
	/** The switch that is under way in it. */
	switch: AssetExtensionSwitch | null;
	/** How it closes. Null for one that is open, that never held an asset, or that closed during its switch. */
	close: AssetExtensionClose | null;
}

/** `GET /state`: what the wallet holds, and what it can do with it now. */
export interface AssetExtensionState {
	/**
	 * One for each asset that the primary offers, in the order it names them, and
	 * then one for each other asset that the wallet has a channel or units of.
	 */
	assets: AssetExtensionRow[];
	/**
	 * The channels with the primary that hold bitcoin and can switch, and in
	 * which no switch is under way: the first is the one that the next switch
	 * takes, unless a live quote for another asset keeps it. An ordinary channel
	 * can never switch, and is in no answer. One that is there for an asset that
	 * is being set up stands in the row of that.
	 */
	bitcoinChannels: AssetExtensionChannel[];
	/** Channels that hold or held an asset which no record names. */
	unknown: AssetExtensionChannel[];
	/** What the rows know of the primary's offers. Null for a primary. */
	offers: {
		/** When it last said what it offers, in milliseconds. Null before it ever did. */
		at: number | null;
		/** Why it has not since. `PRIMARY_UNSUPPORTED`: it is connected, and has no assets at all. */
		reason: Reason;
	} | null;
	/** The wallet's own time when it answered: the clock of an app may be off. */
	now: number;
}

type ChannelWord = 'opening' | 'open' | 'waiting' | 'closing' | 'failed';
/** The engine's channel states in the words of `/state`. One that is not here is `waiting`. */
const WORDS = new Map<string, ChannelWord>([
	['NONE', 'opening'],
	['SENT_OPEN', 'opening'],
	['SENT_ACCEPT', 'opening'],
	['SENT_FUNDING_CREATED', 'opening'],
	['SENT_FUNDING_SIGNED', 'opening'],
	['DUAL_FUNDING_V2', 'opening'],
	['AWAITING_TX_SIGNATURES', 'opening'],
	['AWAITING_FUNDING_CONFIRMED', 'opening'],
	['AWAITING_CHANNEL_READY', 'opening'],
	['CHANNEL_READY', 'waiting'],
	['AWAITING_REESTABLISH', 'waiting'],
	['SPLICING', 'waiting'],
	['NORMAL', 'open'],
	['SHUTTING_DOWN', 'closing'],
	['NEGOTIATING_CLOSING', 'closing'],
	['CLOSED', 'closing'],
	['FORCE_CLOSED', 'closing'],
	['ERRORED', 'failed']
]);

const hex = (bytes: Buffer): string => bytes.toString('hex');

const primaryOf = async (
	core: Pick<ExtensionCore, 'node' | 'primaryPeer'>
): Promise<AssetExtensionInfo['primary']> => {
	const peer = await core.primaryPeer();
	const init = connection(core, peer);
	return {
		peer: peer ?? null,
		connected: !!init,
		converts: converts(init?.features),
		reason: init ? null : peer ? 'PEER_UNREACHABLE' : 'NO_PRIMARY'
	};
};

const limitsOf = ({ limits }: AssetNetwork): AssetExtensionInfo['limits'] => {
	if (!limits) return null;
	const { mostSats, heldSats, issuedFrom } = limits;
	const { height, time } = issuedFrom;
	return {
		switchSats: mostSats,
		heldSats,
		mintedSince: { height, time: 1000 * time }
	};
};

export const infoOf = async (
	core: Pick<
		ExtensionCore,
		'settings' | 'network' | 'node' | 'primaryPeer' | 'failing'
	>,
	can: Pick<AssetExtensionInfo, 'ready' | 'reason' | 'provesBlocks'>
): Promise<AssetExtensionInfo> => {
	const { role, backup } = core.settings;
	const primary = role === 'wallet' ? await primaryOf(core) : null;
	const node = core.node() as { getLocalFeatures?: () => unknown } | undefined;
	return {
		role,
		...can,
		network: core.network.name,
		open: true,
		converts: converts(node?.getLocalFeatures?.()),
		limits: limitsOf(core.network),
		primary,
		backup: { state: backup === undefined ? 'missing' : 'unknown' },
		failing: core.failing(),
		now: core.settings.now()
	};
};

/** A row of the engine's channel list, as far as it is read here. */
export interface ChannelRow {
	channelId: Buffer;
	peerPubkey: string;
	state: string;
	/** It holds an asset. */
	auxiliary?: boolean;
	conversion?: IConversionStatus;
	fundingSatoshis?: bigint;
	/** This side opened it. */
	isOpener?: boolean;
	/** What each side has in it, before any fee. Both are 0 where the engine lost the last state. */
	localBalanceMsat?: bigint;
	remoteBalanceMsat?: bigint;
	/** Of its commitments. Absent where the engine lost the last state. */
	feeratePerKw?: number;
	/**
	 * What the transaction that closes it for this side alone waits for, until a
	 * block has it, and since when in milliseconds. An engine that does not say
	 * so has none.
	 */
	exit?: { waitsFor: string; since: number };
}
export interface Channel {
	row: ChannelRow;
	/** The host's view, of a channel that holds an asset. */
	view?: AssetChannelView;
	word: ChannelWord;
	held: boolean;
	/** The switch that is under way in it. */
	conversion: AssetExtensionSwitch | null;
	/** It has closed, and nothing of it has to come back any more. */
	over: boolean;
	/** This side's bitcoin is too little to pay for its own claim, and stays in the closed channel. */
	left: boolean;
}

/** Every channel in the engine's list, with the host's view of it. */
export const everyChannel = (
	core: ExtensionCore,
	node: IAssetNode,
	service: AssetLightningService
): Channel[] => {
	const rows = node.listChannels() as unknown as ChannelRow[];
	const closes = closesByChannel(core);
	const views = new Map(
		service
			.channels()
			.map((view) => [view.channelId && hex(view.channelId), view])
	);
	return rows.map((row): Channel => {
		const id = hex(row.channelId);
		const view = row.auxiliary ? views.get(id) : undefined;
		const asset = view?.assets[0]?.assetId;
		const { shown: conversion = null, decided } = switchOf(
			core,
			service,
			row,
			asset && hex(asset)
		);
		const close = closes.get(id);
		const back =
			decided === true ||
			// Once said it stays so, whatever becomes of the last blocks.
			close?.open === false ||
			(view
				? isOver(core, node, view)
				: !conversion && OVER.includes(row.state));
		const left =
			!!view && !back && !conversion && isLeft(core, node, row, view, close);
		// A channel that takes payments of an asset is open by the host's
		// view alone: the engine lists it as ready.
		const word = WORDS.get(view?.state ?? row.state) ?? 'waiting';
		// The engine goes on saying so of one that has closed.
		const held =
			word !== 'closing' &&
			(view?.held === true || row.conversion?.held === true);
		// The engine lists a channel it holds for a switch as failed too.
		const waits = word === 'failed' && (held || conversion);
		return {
			row,
			view,
			word: waits ? 'waiting' : word,
			held,
			conversion,
			over: back || left,
			left
		};
	});
};
/** The channels that are not over yet. */
export const channelsOf = (
	...given: Parameters<typeof everyChannel>
): Channel[] => everyChannel(...given).filter(({ over }) => !over);

/** What ends by itself, and leaves the units of a channel as good as usable. */
const PASSING: Reason[] = ['PEER_UNREACHABLE', 'CHANNEL_SETTLING'];
/** Why the channel carries no payment now, whatever it holds. */
export const stoppedBy = (
	{ word, held, conversion }: Channel,
	connected: boolean
): Reason => {
	if (word === 'closing') return 'CHANNEL_CLOSING';
	if (held) return 'CHANNEL_HELD';
	if (conversion) return 'SWITCH_IN_PROGRESS';
	if (word === 'failed') return 'CHANNEL_FAILED';
	if (!connected) return 'PEER_UNREACHABLE';
	return word === 'open' ? null : 'CHANNEL_SETTLING';
};

const none = (reason: Reason): AssetExtensionLimit => ({
	maxUnits: '0',
	reason
});
const unknown = (reason: Reason): AssetExtensionLimit => ({
	maxUnits: null,
	reason
});

/**
 * How many more payments each side's bitcoin carries. Of a switched channel
 * the engine does not say it. It is counted here by what the engine and the
 * host refuse, so that a person hears of it before a payment fails.
 */
export const carriedBy = (
	core: Pick<ExtensionCore, 'storage'>,
	row: ChannelRow,
	view: AssetChannelView,
	node: IAssetNode
): { here: number | null; there: number | null } => {
	const info = node.getAuxiliaryChannelInfo(row.channelId);
	const { sendablePayments: here, receivablePayments: there } = view;
	if (!info) return { here: here ?? null, there: there ?? null };
	const dust = info.dustLimitSatoshis;
	const rate = feerateOf(core, row);
	const count = (holds: bigint, opener: boolean): number | null => {
		// A side below one carrier is sure to carry none.
		if (holds < carrierMsat(dust)) return 0;
		if (info.kind !== 'profile' || rate === undefined) return null;
		const limit = String(dust);
		return paymentsLeft(
			holds,
			opener,
			view.fundingSatoshis,
			{
				dustLimitSats: { opener: limit, acceptor: limit },
				commitmentFeeratePerKw: rate
			},
			info.htlcs.length
		);
	};
	return {
		here: here ?? count(info.localBalanceMsat, view.initiator),
		there: there ?? count(info.remoteBalanceMsat, !view.initiator)
	};
};

/** Whether that is over only once somebody does something, or the channel is no more. */
const isLasting = (stopped: Reason): boolean =>
	stopped !== null && !PASSING.includes(stopped);

/** A channel as the rows add it up. */
interface Part {
	shown: AssetExtensionChannel;
	/** Its place among those that hold the same: 0 where it works, and 3 where it closes. */
	rank: number;
	/** What it holds, gets or held: null for bitcoin, undefined where no record names it. */
	assetId: string | null | undefined;
	send: AssetExtensionLimit;
	receive: AssetExtensionLimit;
	stage: Pick<AssetExtensionRow, 'stage' | 'reason' | 'progress'>;
}

/** What an asset is like whose channel is this one. `isRead`: its units are known. */
const stageOf = (
	{ word, held, conversion }: Channel,
	close: AssetExtensionClose | null,
	isRead: boolean
): Part['stage'] => {
	const wrong = (reason: Reason): Part['stage'] => ({
		stage: 'wrong',
		reason,
		progress: null
	});
	const going = (
		stage: 'setting-up' | 'closing',
		step: 'switching' | 'switching-back' | 'closing',
		act: Omit<AssetExtensionProgress, 'step'> | null
	): Part['stage'] => ({
		stage,
		reason: null,
		progress: {
			step,
			confirmations: act?.confirmations ?? null,
			needed: act?.needed ?? CLOSE_BLOCKS,
			reason: act?.reason ?? null,
			since: act?.since ?? null
		}
	});
	if (word === 'closing') return going('closing', 'closing', close);
	if (held) return wrong('CHANNEL_HELD');
	if (conversion?.phase === 'stuck') return wrong('SWITCH_FAILED');
	if (conversion?.phase === 'uncertain') return wrong('RECORDS_UNREADABLE');
	if (conversion)
		return conversion.to === 'bitcoin'
			? going('closing', 'switching-back', conversion)
			: going('setting-up', 'switching', conversion);
	if (word === 'failed') return wrong('CHANNEL_FAILED');
	return isRead
		? { stage: 'ready', reason: null, progress: null }
		: wrong('RECORDS_UNREADABLE');
};

/** The phases of a switch in which the channel is as it was before. */
const BEFORE: readonly SwitchPhase[] = [
	'starting',
	'agreeing',
	'confirming',
	'cancelling'
];
/** What a channel holds, and what a payment of it can carry. `named`: the asset, where its ledger does not say it. */
const partOf = (
	core: ExtensionCore,
	node: IAssetNode,
	service: AssetLightningService,
	channel: Channel,
	named: (channelId: string) => string | null | undefined
): Part => {
	const { row, view, word, held, conversion } = channel;
	const { localBalanceMsat: own, remoteBalanceMsat: others } = row;
	const channelId = hex(row.channelId);
	const stopped = stoppedBy(channel, !!connection(core, row.peerPubkey));
	const close = closeOf(core, node, service, channel);
	const shown: AssetExtensionChannel = {
		channelId,
		peer: row.peerPubkey,
		state: word,
		held,
		closing: word === 'closing',
		sats: own === undefined || !(own || others) ? null : Number(own / 1000n),
		units: null,
		receivableUnits: null,
		sendablePayments: null,
		arriving: null,
		switch: conversion,
		close
	};
	const lasting = isLasting(stopped);
	const rank = (waits: number): number =>
		word === 'closing' ? 3 : lasting ? 2 : waits;
	if (!row.auxiliary && !conversion) {
		const nothing = none(stopped ?? 'NO_CHANNEL');
		return {
			shown,
			rank: rank(0),
			assetId: null,
			send: nothing,
			receive: nothing,
			stage: stageOf(channel, close, true)
		};
	}
	const [units, ...more] = view?.assets ?? [];
	const { local, remote } = units ?? {};
	// The host gives no units of a ledger it cannot read, and this module
	// makes no channel that holds units of several issuances.
	if (!view || more.length || local === undefined || remote === undefined) {
		// Until a switch to an asset is over, the channel has none of it.
		const count =
			conversion &&
			conversion.to !== 'bitcoin' &&
			BEFORE.includes(conversion.phase)
				? '0'
				: null;
		const limit = lasting ? none(stopped) : unknown('RECORDS_UNREADABLE');
		return {
			shown: { ...shown, units: count, receivableUnits: count },
			rank: rank(2),
			assetId: conversion?.assetId ?? named(channelId) ?? undefined,
			send: limit,
			receive: limit,
			stage: stageOf(channel, close, false)
		};
	}
	const available = local > view.reserved ? local - view.reserved : 0n;
	// Of a channel that has failed, the engine may list no bitcoin at all.
	const carried = lasting
		? { here: null, there: null }
		: carriedBy(core, row, view, node);
	// The host counts no channel a payment cannot take now.
	const limit = stopped
		? undefined
		: service
				.paymentLimits()
				.find(({ assetId, groupKey }) =>
					groupKey
						? view.groupKey?.equals(groupKey)
						: assetId?.equals(units.assetId)
				);
	const noSend = !limit
		? (stopped ?? 'CHANNEL_SETTLING')
		: !available
			? 'INSUFFICIENT_OUTBOUND'
			: carried.here === 0
				? 'CHANNEL_BITCOIN_SHORT'
				: limit.maxSend
					? null
					: 'CHANNEL_PAYMENTS_FULL';
	const noReceive = !limit
		? (stopped ?? 'CHANNEL_SETTLING')
		: !remote
			? 'INSUFFICIENT_INBOUND'
			: carried.there === 0
				? 'PEER_CHANNEL_BITCOIN_SHORT'
				: null;
	return {
		shown: {
			...shown,
			units: String(local),
			receivableUnits: lasting ? '0' : String(remote),
			sendablePayments: carried.here
		},
		rank: rank(stopped ? 1 : 0),
		assetId: hex(units.assetId),
		send: noSend
			? none(noSend)
			: { maxUnits: String(limit!.maxSend), reason: null },
		receive: noReceive
			? none(noReceive)
			: { maxUnits: String(limit!.maxReceive), reason: null },
		stage: stageOf(channel, close, true)
	};
};

/** Null where one of them is not known. */
const sumOf = (all: readonly (string | null)[]): string | null =>
	all.includes(null)
		? null
		: String(all.reduce((sum, each) => sum + BigInt(each!), 0n));

/** The row of an asset, by its channels and by what there is of it elsewhere. */
export const rowOf = (
	{ names }: Pick<ExtensionCore, 'names'>,
	assetId: string,
	offered: boolean | null,
	parts: readonly Part[],
	{ sending, onChain }: Elsewhere,
	/** Why it can do nothing without a channel. */
	without: AssetExtensionCode = 'NO_CHANNEL',
	/** What no channel says of it. */
	stage?: Part['stage']
): AssetExtensionRow => {
	const channels = parts.map(({ shown }) => shown);
	const comes = channels.flatMap(({ arriving }) => arriving ?? []);
	const inChannels = sumOf(
		channels.filter(({ closing }) => !closing).map(({ units }) => units)
	);
	const arriving = sumOf(comes.map(({ units }) => units));
	const home = onChain?.get(assetId);
	const landed = onChain ? String(home?.units ?? 0n) : null;
	/** Several channels carry one payment together, and a single one of them will do. */
	const limitOf = (way: 'send' | 'receive'): AssetExtensionLimit =>
		(parts.find((part) => !part[way].reason) ?? parts[0])?.[way] ??
		none(without);
	return {
		assetId,
		unit: names.of(assetId),
		offered,
		...(stage ??
			parts[0]?.stage ?? { stage: 'none', reason: null, progress: null }),
		balance: {
			units: sumOf([inChannels, arriving, landed]),
			inChannels,
			arriving,
			onChain: landed,
			sending: String(sending.get(assetId) ?? 0n),
			reason:
				inChannels === null || landed === null
					? 'RECORDS_UNREADABLE'
					: (comes.find(({ reason }) => reason)?.reason ?? null)
		},
		send: limitOf('send'),
		receive: limitOf('receive'),
		onChain:
			onChain && !home
				? null
				: {
						sendableUnits: home?.sendableUnits ?? null,
						sats: home?.sats ?? null,
						confirmations: home?.confirmations ?? null,
						reason: home ? home.reason : 'RECORDS_UNREADABLE'
					},
		channels
	};
};

/** The assets that are offered, where that is known: to a wallet by its primary's word, and by a primary itself. */
export const offersOf = (
	{ offers, policy }: Pick<ExtensionCore, 'offers' | 'policy'>,
	primary: string | undefined,
	init: ReturnType<typeof connection>
): { ids?: readonly string[]; said: AssetExtensionState['offers'] } => {
	if (!offers)
		return {
			ids: policy?.assets.flatMap(({ asset: { assetId } }) =>
				assetId ? hex(assetId) : []
			),
			said: null
		};
	if (!primary) return { said: { at: null, reason: 'NO_PRIMARY' } };
	if (init && converts(init.features) === false)
		return { ids: [], said: { at: null, reason: 'PRIMARY_UNSUPPORTED' } };
	const { at = null, ids } = offers.of(primary) ?? {};
	const isAway = !init || offers.isSilent;
	return { ids, said: { at, reason: isAway ? 'PEER_UNREACHABLE' : null } };
};

const readState = async (
	core: ExtensionCore,
	primary: string | undefined,
	isAsked: boolean
): Promise<AssetExtensionState> => {
	const service = core.service();
	const node = core.node();
	if (!service || !node) throw new AssetRefusal('ASSETS_STARTING');
	// The channels are of one moment, and the wallet's outputs are read after
	// them: units that come home in between are then found there.
	const channels = everyChannel(core, node, service);
	// A close that no pass has seen yet has its time from the first answer on.
	if (isAsked)
		try {
			if (noteCloses(core, node, service, channels)) core.ask();
		} catch (error) {
			core.fault(error);
		}
	const owed = owedOf(core, node, service, channels);
	const closes = closesByChannel(core);
	const switches = switchesByChannel(core);
	const acts = holdsOf(core);
	const holding = new Map(
		acts.flatMap((act) => (act.open ? [[channelOfHold(act), act]] : []))
	);
	const parts = channels
		.filter(
			(channel) =>
				(!channel.over || owed.some((each) => each.channel === channel)) &&
				// The engine gives a raw channel for an ordinary one, which never switches.
				(channel.row.auxiliary ||
					!node.getRawChannel(channel.row.channelId) ||
					// Nor does one that two nodes have only just agreed on, and that one will.
					holding.has(hex(channel.row.channelId)))
		)
		.map((channel) => ({
			...partOf(
				core,
				node,
				service,
				channel,
				(id) => closes.get(id)?.row.assetId ?? switches.get(id)?.row.assetId
			),
			over: channel.over
		}))
		.sort(
			(a, b) => a.rank - b.rank || Number(b.shown.sats) - Number(a.shown.sats)
		);
	const { ids, said } = offersOf(core, primary, connection(core, primary));
	const elsewhere = await unitsOf(core, owed, node.getCurrentBlockHeight());

	const byAsset = new Map<string, Part[]>(ids?.map((id) => [id, []]));
	const partsOf = (assetId: string): Part[] => {
		const all = byAsset.get(assetId) ?? [];
		byAsset.set(assetId, all);
		return all;
	};
	const isAsking = [...holding.values()].some(
		({ row }) => row.phase === 'asking'
	);
	const bitcoinChannels: AssetExtensionChannel[] = [];
	const unnamed: AssetExtensionChannel[] = [];
	for (const part of parts) {
		const { shown } = part;
		const coming = elsewhere.arriving.get(shown.channelId);
		if (part.over && !coming) continue;
		if (coming) {
			const { units, since, reason } = coming;
			shown.arriving = { units, since, reason };
		}
		const assetId = part.assetId ?? coming?.assetId;
		const hold = part.assetId === null && holding.get(shown.channelId);
		if (hold)
			partsOf(hold.row.assetId).push({
				...part,
				shown: { ...shown, units: '0', receivableUnits: '0' },
				send: none('HOLD_IN_PROGRESS'),
				receive: none('HOLD_IN_PROGRESS'),
				stage: stageOfHold(core, hold)!
			});
		// One that has only just come up: the primary is about to name it.
		else if (isAsking && shown.state === 'opening' && !shown.sats) continue;
		else if (assetId) partsOf(assetId).push(part);
		else if (part.assetId === undefined || coming) unnamed.push(shown);
		// Which of a wallet's channels are with its primary, only the app says.
		else if (core.policy || shown.peer === primary) bitcoinChannels.push(shown);
	}
	for (const assetId of [
		...elsewhere.sending.keys(),
		...(elsewhere.onChain?.keys() ?? [])
	])
		partsOf(assetId);
	/** What the newest act says of an asset that it gives no channel yet, or gave none. */
	const saidOf = (
		assetId: string,
		all: readonly Part[]
	): Part['stage'] | undefined => {
		const act = acts.find(({ row }) => row.assetId === assetId);
		const isThere = ({ shown }: Part): boolean =>
			!act?.open || shown.channelId === channelOfHold(act);
		return act && !all.some(isThere) ? stageOfHold(core, act) : undefined;
	};
	for (const { row } of acts) if (saidOf(row.assetId, [])) partsOf(row.assetId);
	return {
		assets: [...byAsset].map(([assetId, all]) => {
			const stage = saidOf(assetId, all);
			return rowOf(
				core,
				assetId,
				ids?.includes(assetId) ?? null,
				all,
				elsewhere,
				stage?.progress ? 'HOLD_IN_PROGRESS' : undefined,
				stage
			);
		}),
		bitcoinChannels,
		unknown: unnamed,
		offers: said,
		now: core.settings.now()
	};
};

/** What the wallet holds, for a caller of a route, who waits for the answer. */
export const stateOf = async (
	core: ExtensionCore,
	/** A close that nobody has seen yet is written down. A route that only looks leaves that to the next pass. */
	isAsked = false
): Promise<AssetExtensionState> =>
	readState(core, await core.primaryPeer(), isAsked);

/** What an act goes by of the asset that it names. Refuses one that is neither offered nor held. */
export const assetIn = (
	{ assets, offers }: AssetExtensionState,
	assetId: string
): Pick<AssetExtensionRow, 'channels' | 'send' | 'receive'> => {
	const row = assets.find((each) => each.assetId === assetId);
	if (row) return row;
	// Before its primary has ever said what it offers, a wallet cannot tell.
	if (!offers || offers.at !== null || offers.reason === 'PRIMARY_UNSUPPORTED')
		throw new AssetRefusal('ASSET_UNKNOWN');
	const nothing = none('NO_CHANNEL');
	return { channels: [], send: nothing, receive: nothing };
};

/** Tells the app that `/state` answers something else now, and has the primary asked again. */
export const stateStep = (
	core: Pick<ExtensionCore, 'emit' | 'offers' | 'primaryPeer'> & {
		service(): unknown;
	},
	read: (
		primary: string | undefined
	) => AssetExtensionState | Promise<AssetExtensionState>
): PassStep => {
	let last: string | undefined;
	return {
		name: 'state',
		async run(): Promise<boolean> {
			if (!core.service()) return false;
			const primary = await core.primaryPeer();
			const { offers, ...state } = await read(primary);
			// The wallet's own time beside a switch is no change of it, nor is
			// it one that the primary has said the same again.
			const shown = JSON.stringify(
				[state, offers?.reason],
				(name, value: unknown) => (name === 'now' ? undefined : value)
			);
			if (shown !== last) core.emit('state', {});
			last = shown;
			return core.offers?.look(primary) ?? false;
		}
	};
};

/** The two reads, and the cue that `/state` answers something else now. */
export const reads: ExtensionPart = {
	routes: [
		{
			method: 'GET',
			path: '/info',
			scopes: ['readonly'],
			summary: 'How the assets of this wallet are doing, and what is failing'
		},
		{
			method: 'GET',
			path: '/state',
			scopes: ['readonly'],
			summary: 'What the wallet holds, and what it can send and receive now'
		}
	],
	events: ['state'],
	attach: (core) => ({
		handlers: {
			'GET /info': () => {
				const ready = !!core.service();
				return infoOf(core, {
					ready,
					reason: ready ? null : 'ASSETS_STARTING',
					// The host asks its node at its start.
					provesBlocks: ready ? !!core.adapter.chain.provenBlocks : null
				});
			},
			'GET /state': () => stateOf(core, true)
		},
		steps: [stateStep(core, (primary) => readState(core, primary, false))]
	})
};
