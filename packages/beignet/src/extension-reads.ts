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
import type { AssetExtensionUnit } from './extension-names';
import type { AssetExtensionRole, AssetNetwork } from './extension-networks';
import type { FailingStep } from './extension-pass';
import {
	OVER,
	switchOf,
	type AssetExtensionSwitch
} from './extension-standing';
import type { ExtensionCore, ExtensionPart } from './extension-types';
import {
	owedOf,
	unitsOf,
	type AssetExtensionArriving,
	type AssetExtensionOnChain,
	type AssetExtensionSending
} from './extension-units';
import { connection, states } from './extension-wait';
import { carrierMsat } from './lightning-carrier';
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
		/** What one switch to an asset takes, the fee included. No limit is on the way back. */
		leastSats: number;
		mostSats: number;
		/** What all the wallets of one primary may hold of its asset together. */
		walletsSats: number;
		/** How many assets a primary sells. */
		assets: 1;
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

/** `GET /state`: what the wallet holds, and what it can do with it now. */
export interface AssetExtensionState {
	/**
	 * What the wallet's channel holds: an asset, or `'bitcoin'`. Null without
	 * a channel, and where it cannot be told: the wallet may then well hold an
	 * asset, and `send.maxUnits` is null too, with the `reason`.
	 */
	unit: AssetExtensionUnit | 'bitcoin' | null;
	/** Null too where it cannot be told which channel is the wallet's one. */
	channel: {
		channelId: string;
		state: ChannelWord;
		/** It carries no payment because of a switch. Most such holds last until it is closed by force. */
		held: boolean;
		closing: boolean;
	} | null;
	/** What a channel that holds an asset has. Null for any other, and for one that closed during its switch. */
	assetBalance: {
		/** This side's units, without those that payments under way carry. */
		totalUnits: string | null;
		/** Of them, what no payment has set aside. None while the channel is held, switched or closing, or has failed. */
		availableUnits: string | null;
		/** The other side's units, by the same rule. */
		receivableUnits: string | null;
		/**
		 * How many more payments this side's bitcoin in the channel carries, one
		 * after the other. Null where that is not known, and while
		 * `availableUnits` says none for the channel's sake.
		 */
		sendablePayments: number | null;
		/** The wallet's units of this asset on chain, which are not in the channel. */
		onChainUnits: string | null;
		/**
		 * The channel closes: `totalUnits` still says what it had, and each of
		 * these units is in `arriving` or `onChain`. Else they are in the
		 * channel, and in neither of the two. What payments out carry is in
		 * `sending` either way.
		 */
		countedElsewhere: boolean;
		reason: Reason;
	} | null;
	/**
	 * What payments out carry that nobody has decided, also once their channel
	 * closes, until the wallet has it on chain. And what a send from the chain
	 * takes to its address, until it has its confirmations.
	 */
	sending: AssetExtensionSending[];
	/** A row for each channel that closes and of which units have still to come back, or may have. */
	arriving: AssetExtensionArriving[];
	/** Every asset the wallet has units of on chain, without those that a send takes away. */
	onChain: {
		assets: AssetExtensionOnChain[] | null;
		reason: Reason;
	};
	send: AssetExtensionLimit;
	receive: AssetExtensionLimit;
	/** How many other channels that held an asset close, with units or bitcoin that has still to come back, or may have. */
	othersClosing: number;
	/** The switch of the channel, while one is under way. */
	conversion: AssetExtensionSwitch | null;
	/** How the channel closes. Null for one that is open, that never held an asset, or that closed during its switch. */
	close: AssetExtensionClose | null;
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

/** The engine sets it, required or optional, only for a wallet that can switch. */
const CONVERSION_FEATURE = 462;

const hex = (bytes: Buffer): string => bytes.toString('hex');

const converts = (features: unknown): boolean | null =>
	states(features, CONVERSION_FEATURE);

const primaryOf = async (
	core: ExtensionCore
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
	const { leastSats, mostSats, walletsSats, issuedFrom } = limits;
	const { height, time } = issuedFrom;
	return {
		leastSats,
		mostSats,
		walletsSats,
		assets: 1,
		mintedSince: { height, time: 1000 * time }
	};
};

const infoOf = async (core: ExtensionCore): Promise<AssetExtensionInfo> => {
	const { role, backup } = core.settings;
	const primary = role === 'wallet' ? await primaryOf(core) : null;
	const node = core.node() as { getLocalFeatures?: () => unknown } | undefined;
	const ready = !!core.service();
	return {
		role,
		ready,
		reason: ready ? null : 'ASSETS_STARTING',
		network: core.network.name,
		open: true,
		// The host asks its node at its start.
		provesBlocks: ready ? !!core.adapter.chain.provenBlocks : null,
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
		const { shown: conversion = null, decided } = switchOf(core, service, row);
		const id = hex(row.channelId);
		const view = row.auxiliary ? views.get(id) : undefined;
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

const live = ({ word }: Channel): boolean => word !== 'closing';
/**
 * It closed before its switch was done. Which side of the switch the chain
 * takes decides what comes back, and nothing here says which.
 */
const undecided = (each: Channel): boolean => !live(each) && !!each.conversion;
/** Whether units may still come back of a channel that closes. */
const unitsLeft = ({ view }: Channel): boolean => view?.assets[0]?.local !== 0n;
/**
 * The channels `/state` could be about: those that hold an asset, else the
 * bitcoin channel that is being switched, else the bitcoin channels with the
 * primary. One that closes counts only where no other of its kind is left.
 * One that closed during its switch, whatever it holds, comes after an open
 * bitcoin channel too, since the engine may never say that it is over. So does
 * one that closes without units: it is in the way of no switch.
 */
const candidates = (
	channels: readonly Channel[],
	primary: string | undefined
): Channel[] => {
	const asset = channels.filter(({ row }) => row.auxiliary);
	const plain = channels.filter(({ row }) => !row.auxiliary);
	const home = plain.filter(({ row }) => row.peerPubkey === primary);
	const kinds = [
		asset.filter(live),
		asset.filter((each) => !undecided(each) && unitsLeft(each)),
		plain.filter((each) => each.conversion && live(each)),
		home.filter(live),
		asset,
		plain.filter(({ conversion }) => conversion),
		home
	];
	return kinds.find((kind) => kind.length) ?? [];
};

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

/** The units of a channel that holds an asset, and what a payment can carry. */
const assetSideOf = (
	core: ExtensionCore,
	channel: Channel,
	service: AssetLightningService,
	node: IAssetNode,
	connected: boolean
): Pick<AssetExtensionState, 'unit' | 'assetBalance' | 'send' | 'receive'> => {
	const { row, view } = channel;
	const [units, ...more] = view?.assets ?? [];
	const { local, remote } = units ?? {};
	const stopped = stoppedBy(channel, connected);
	const countedElsewhere = channel.word === 'closing';
	// The host gives no units of a ledger it cannot read, and this module
	// makes no channel that holds units of several issuances.
	if (!view || more.length || local === undefined || remote === undefined) {
		// Until the host has taken a switch to an asset over, no record has them.
		const { conversion } = channel;
		const reason =
			conversion && conversion.to !== 'bitcoin'
				? stopped
				: 'RECORDS_UNREADABLE';
		return {
			unit: null,
			assetBalance: {
				totalUnits: null,
				availableUnits: null,
				receivableUnits: null,
				sendablePayments: null,
				onChainUnits: null,
				countedElsewhere,
				reason
			},
			send: unknown(reason),
			receive: unknown(reason)
		};
	}
	const unit = core.names.of(hex(units.assetId));
	const usable = !stopped || PASSING.includes(stopped);
	const available = local > view.reserved ? local - view.reserved : 0n;
	// Of a channel that has failed, the engine may list no bitcoin at all.
	const carried = usable
		? carriedBy(core, row, view, node)
		: { here: null, there: null };
	const assetBalance = {
		totalUnits: String(local),
		availableUnits: usable ? String(available) : '0',
		receivableUnits: usable ? String(remote) : '0',
		sendablePayments: carried.here,
		onChainUnits: null,
		countedElsewhere,
		reason: null
	};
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
	if (!limit) {
		const nothing = none(stopped ?? 'CHANNEL_SETTLING');
		return { unit, assetBalance, send: nothing, receive: nothing };
	}
	const { maxSend, maxReceive } = limit;
	const noSend = !available
		? 'INSUFFICIENT_OUTBOUND'
		: carried.here === 0
			? 'CHANNEL_BITCOIN_SHORT'
			: maxSend
				? null
				: 'CHANNEL_PAYMENTS_FULL';
	const noReceive = !remote
		? 'INSUFFICIENT_INBOUND'
		: carried.there === 0
			? 'PEER_CHANNEL_BITCOIN_SHORT'
			: null;
	return {
		unit,
		assetBalance,
		send: noSend ? none(noSend) : { maxUnits: String(maxSend), reason: null },
		receive: noReceive
			? none(noReceive)
			: { maxUnits: String(maxReceive), reason: null }
	};
};

/** What the wallet's channel holds, and what it can do now. */
const channelSideOf = (
	core: ExtensionCore,
	channels: readonly Channel[],
	service: AssetLightningService,
	node: IAssetNode,
	primary: string | undefined
): Omit<AssetExtensionState, 'sending' | 'arriving' | 'onChain' | 'now'> => {
	const [channel, ...more] = candidates(channels, primary);
	const shown = more.length ? undefined : channel;
	const othersClosing = channels.filter(
		(each) =>
			!live(each) &&
			each !== shown &&
			// The host says when the switch of a closed channel is over, but for
			// a channel that was held for an earlier one.
			(each.row.auxiliary ||
				service.conversionStatus(each.row.channelId)?.close === 'open')
	).length;
	if (!channel || more.length) {
		// Which of a wallet's bitcoin channels is the one, only its primary says.
		const unnamed =
			core.settings.role === 'wallet' &&
			!channel &&
			!primary &&
			channels.some(live);
		const units = !!channel && (channel.row.auxiliary || undecided(channel));
		// No sum of several: each has its own bitcoin to pay with.
		const limit = units
			? unknown('SEVERAL_CHANNELS')
			: unnamed
				? unknown('NO_PRIMARY')
				: none('NO_CHANNEL');
		return {
			unit: channel && !units ? 'bitcoin' : null,
			channel: null,
			assetBalance: null,
			send: limit,
			receive: limit,
			othersClosing,
			conversion: null,
			close: null
		};
	}
	const { row, word, held, conversion } = channel;
	const plain = none(
		held ? 'CHANNEL_HELD' : conversion ? 'SWITCH_IN_PROGRESS' : 'NO_CHANNEL'
	);
	return {
		...(undecided(channel)
			? {
					unit: null,
					assetBalance: null,
					send: unknown('CHANNEL_CLOSING'),
					receive: unknown('CHANNEL_CLOSING')
				}
			: row.auxiliary
				? assetSideOf(
						core,
						channel,
						service,
						node,
						!!connection(core, row.peerPubkey)
					)
				: {
						unit: 'bitcoin',
						assetBalance: null,
						send: plain,
						receive: plain
					}),
		channel: {
			channelId: hex(row.channelId),
			state: word,
			held,
			closing: word === 'closing'
		},
		othersClosing,
		conversion,
		close: closeOf(core, node, service, channel)
	};
};

export const stateOf = async (
	core: ExtensionCore,
	/** An app waits for the answer. A pass, which asks too, writes the closes down in a step of its own. */
	isAsked = false
): Promise<AssetExtensionState> => {
	const primary = await core.primaryPeer();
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
	const side = channelSideOf(
		core,
		channels.filter(({ over }) => !over),
		service,
		node,
		primary
	);
	const { sending, arriving, onChain } = await unitsOf(
		core,
		owed,
		node.getCurrentBlockHeight()
	);
	const { unit, assetBalance } = side;
	if (assetBalance && unit && unit !== 'bitcoin') {
		const home = onChain.assets?.find((row) => row.assetId === unit.assetId);
		assetBalance.onChainUnits = onChain.assets && (home?.units ?? '0');
		assetBalance.reason = onChain.reason;
	}
	return { ...side, sending, arriving, onChain, now: core.settings.now() };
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
	attach(core) {
		let last: string | undefined;
		return {
			handlers: {
				'GET /info': () => infoOf(core),
				'GET /state': () => stateOf(core, true)
			},
			steps: [
				{
					name: 'state',
					async run(): Promise<void> {
						if (!core.service()) return;
						// The wallet's own time beside a switch is no change of it.
						const state = JSON.stringify(
							await stateOf(core),
							(name, value: unknown) => (name === 'now' ? undefined : value)
						);
						if (state !== last) core.emit('state', {});
						last = state;
					}
				}
			]
		};
	}
};
