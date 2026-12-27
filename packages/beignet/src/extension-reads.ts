import { AssetRefusal, type AssetExtensionCode } from './extension-codes';
import type { AssetExtensionRole } from './extension-networks';
import type { FailingStep } from './extension-pass';
import type { ExtensionCore, ExtensionPart } from './extension-types';
import { carrierMsat } from './lightning-carrier';
import type { IAssetNode, IConversionStatus } from './lightning-engine';
import type {
	AssetChannelView,
	AssetLightningService
} from './lightning-service';

/*
 * What the three reads answer. A value that is not known is null, never 0,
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
	/** Whether this node can switch a channel between bitcoin and an asset. */
	converts: boolean | null;
	/** Null for a primary, which has none. */
	primary: {
		peer: string | null;
		connected: boolean;
		converts: boolean | null;
		reason: Reason;
	} | null;
	backup: {
		/** `missing` when the app keeps none. Whether one is due is not followed yet. */
		state: 'missing' | 'unknown';
		dueSince: number | null;
		/** A backup repairs this wallet. None moves it to another device. */
		movesWallet: false;
	};
	/** What is left of the option `limits`. No claim of a switched channel draws on it. */
	feeBudget: {
		totalSats: number | null;
		reservedSats: number | null;
		spentSats: number | null;
		remainingSats: number | null;
		reason: Reason;
	};
	/** What the module could not do, and tries again. */
	failing: FailingStep[];
}

export interface AssetExtensionLimit {
	/** The most units one payment can carry now. */
	maxUnits: string | null;
	reason: Reason;
}

/** `GET /state`: what the wallet holds, and what it can do with it now. */
export interface AssetExtensionState {
	/**
	 * What the wallet's channel holds: an asset's ID, or `'bitcoin'`. Null
	 * without a channel, and where it cannot be told: the wallet may then well
	 * hold an asset, and `send.maxUnits` is null too, with the `reason`.
	 */
	unit: string | null;
	/** Null too where it cannot be told which channel is the wallet's one. */
	channel: {
		channelId: string;
		state: ChannelWord;
		/** Kept from payments until the wallet has taken over a switch that is on chain. */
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
		 * How many more payments this side's bitcoin in the channel carries: 0
		 * when it holds too little for one. Null where that is not known, which
		 * is so for any more than that, and while `availableUnits` says none.
		 */
		sendablePayments: number | null;
		/** The wallet's units of this asset on chain, which are not in the channel. */
		onChainUnits: string | null;
		reason: Reason;
	} | null;
	/** Every asset the wallet has units of on chain. */
	onChain: {
		assets: { assetId: string; units: string }[] | null;
		reason: Reason;
	};
	send: AssetExtensionLimit;
	receive: AssetExtensionLimit;
	/** How many other channels that held an asset close, with something still to come back. */
	othersClosing: number;
	/** The switch of the channel, while one is under way. */
	conversion: {
		/** The ID of the quote it was agreed under. */
		id: string | null;
		phase: SwitchPhase;
		/** An asset's ID, or `'bitcoin'`. */
		to: string | null;
		/** The transaction that makes the switch, once there is one. */
		txid: string | null;
	} | null;
}

/** `GET /assets`: what the wallet can switch to, or what a primary offers. */
export type AssetExtensionAssets = {
	assetId: string;
	/** Its first 8 characters, to tell assets apart by eye. */
	shortId: string;
}[];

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
/** The states of a channel that is over, once nothing of it has to come back. */
const OVER = ['CLOSED', 'FORCE_CLOSED'];

type SwitchPhase =
	'agreeing' | 'confirming' | 'cancelling' | 'stuck' | 'uncertain';
/** The engine's states of a switch in the words of `/state`. Null for one that has ended. */
const PHASES: Readonly<Record<IConversionStatus['state'], SwitchPhase | null>> =
	{
		pending: 'agreeing',
		released: 'confirming',
		funded: 'confirming',
		cancelled: 'cancelling',
		stuck: 'stuck',
		unreadable: 'uncertain',
		adopted: null,
		withdrawn: null,
		reverted: null,
		'parent-closed': null
	};
/** A state this version does not know may well be of a switch that is open. */
const phaseOf = ({ conversion }: ChannelRow): SwitchPhase | null => {
	if (!conversion) return null;
	const phase = PHASES[conversion.state];
	return phase === undefined ? 'uncertain' : phase;
};

/** The engine sets it, required or optional, only for a wallet that can switch. */
const CONVERSION_FEATURE = 462;

const hex = (bytes: Buffer): string => bytes.toString('hex');

const converts = (features: unknown): boolean | null => {
	const flags = features as
		{ hasFeature?: (bit: number) => boolean } | undefined;
	return typeof flags?.hasFeature === 'function'
		? flags.hasFeature(CONVERSION_FEATURE)
		: null;
};

const connection = (
	core: ExtensionCore,
	peer: string | undefined
): { features?: unknown } | undefined =>
	core
		.node()
		?.listPeers()
		.find(({ pubkey }) => pubkey === peer)?.remoteInit as
		{ features?: unknown } | undefined;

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

const feeBudgetOf = (core: ExtensionCore): AssetExtensionInfo['feeBudget'] => {
	const unknownFor = (reason: Reason): AssetExtensionInfo['feeBudget'] => ({
		totalSats: null,
		reservedSats: null,
		spentSats: null,
		remainingSats: null,
		reason
	});
	try {
		const status = core.host.fixedOutputFeeStatus();
		if (!status) return unknownFor('ASSETS_STARTING');
		if (!status.available) return unknownFor('FEE_POLICY_REFUSED');
		const { budget } = status;
		return {
			totalSats: Number(budget.totalSatoshis),
			reservedSats: Number(budget.reservedSatoshis),
			spentSats: Number(budget.spentSatoshis),
			remainingSats: Number(budget.remainingSatoshis),
			reason: null
		};
	} catch (error) {
		core.fault(error);
		return unknownFor('RECORDS_UNREADABLE');
	}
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
		converts: converts(node?.getLocalFeatures?.()),
		primary,
		backup: {
			state: backup === undefined ? 'missing' : 'unknown',
			dueSince: null,
			movesWallet: false
		},
		feeBudget: feeBudgetOf(core),
		failing: core.failing()
	};
};

/** A row of the engine's channel list, as far as it is read here. */
interface ChannelRow {
	channelId: Buffer;
	peerPubkey: string;
	state: string;
	/** It holds an asset. */
	auxiliary?: boolean;
	conversion?: IConversionStatus;
}
interface Channel {
	row: ChannelRow;
	/** The host's view, of a channel that holds an asset. */
	view?: AssetChannelView;
	word: ChannelWord;
	held: boolean;
	/** Null when no switch is open. */
	phase: SwitchPhase | null;
}

const channelsOf = (
	rows: readonly ChannelRow[],
	service: AssetLightningService
): Channel[] => {
	const views = new Map(
		service
			.channels()
			.map((view) => [view.channelId && hex(view.channelId), view])
	);
	return rows
		.map((row): Channel => {
			const view = row.auxiliary ? views.get(hex(row.channelId)) : undefined;
			const held = view?.held === true || row.conversion?.held === true;
			const phase = phaseOf(row);
			// A channel that takes payments of an asset is open by the host's
			// view alone: the engine lists it as ready.
			const word = WORDS.get(view?.state ?? row.state) ?? 'waiting';
			// The engine lists a channel it holds for a switch as failed too.
			const waits = word === 'failed' && (held || phase);
			return { row, view, word: waits ? 'waiting' : word, held, phase };
		})
		.filter(({ row, view, phase }) =>
			view ? view.recovery !== 'complete' : phase || !OVER.includes(row.state)
		);
};

const live = ({ word }: Channel): boolean => word !== 'closing';
/**
 * It closed before its switch was done. Which side of the switch the chain
 * takes decides what comes back, and nothing here says which.
 */
const undecided = (each: Channel): boolean => !live(each) && !!each.phase;
/**
 * The channels `/state` could be about: those that hold an asset, else the
 * bitcoin channel that is being switched, else the bitcoin channels with the
 * primary. One that closes counts only where no other of its kind is left.
 * One that closed during its switch comes after an open bitcoin channel too,
 * since the engine may never say that it is over.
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
		asset,
		plain.filter((each) => each.phase && live(each)),
		home.filter(live),
		plain.filter(({ phase }) => phase),
		home
	];
	return kinds.find((kind) => kind.length) ?? [];
};

/** What ends by itself, and leaves the units of a channel as good as usable. */
const PASSING: Reason[] = ['PEER_UNREACHABLE', 'CHANNEL_SETTLING'];
/** Why the channel carries no payment now, whatever it holds. */
const stoppedBy = (
	{ word, held, phase }: Channel,
	connected: boolean
): Reason => {
	if (word === 'closing') return 'CHANNEL_CLOSING';
	if (held) return 'CHANNEL_HELD';
	if (phase) return 'SWITCH_IN_PROGRESS';
	if (word === 'failed') return 'CHANNEL_FAILED';
	if (!connected) return 'PEER_UNREACHABLE';
	return word === 'open' ? null : 'CHANNEL_SETTLING';
};

const conversionOf = (
	{ row, phase }: Channel,
	service: AssetLightningService
): AssetExtensionState['conversion'] => {
	if (!phase) return null;
	const status = service.conversionStatus(row.channelId);
	const asset = status?.host?.trade?.assetId;
	return {
		id: status?.host ? hex(status.host.quoteId) : null,
		phase,
		to:
			status?.direction === 'to-bitcoin'
				? 'bitcoin'
				: asset
					? hex(asset)
					: null,
		txid: status?.candidateTxid ?? null
	};
};

const onChainOf = async (
	core: ExtensionCore
): Promise<AssetExtensionState['onChain']> => {
	try {
		const balances = await core.adapter.freighter.listBalances();
		return {
			assets: balances.map(({ assetId, balance }) => ({
				assetId,
				units: String(balance)
			})),
			reason: null
		};
	} catch (error) {
		core.fault(error);
		return { assets: null, reason: 'RECORDS_UNREADABLE' };
	}
};

const none = (reason: Reason): AssetExtensionLimit => ({
	maxUnits: '0',
	reason
});
const unknown = (reason: Reason): AssetExtensionLimit => ({
	maxUnits: null,
	reason
});

/** How many payments each side's bitcoin carries. A side below one carrier is sure to carry none. */
const carriedBy = (
	view: AssetChannelView,
	node: IAssetNode
): { here: number | null; there: number | null } => {
	const info = node.getAuxiliaryChannelInfo(view.channelId!);
	const least = info && carrierMsat(info.dustLimitSatoshis);
	const count = (said?: number, holds?: bigint): number | null =>
		least !== undefined && holds !== undefined && holds < least
			? 0
			: (said ?? null);
	return {
		here: count(view.sendablePayments, info?.localBalanceMsat),
		there: count(view.receivablePayments, info?.remoteBalanceMsat)
	};
};

/** The units of a channel that holds an asset, and what a payment can carry. */
const assetSideOf = (
	channel: Channel,
	onChain: AssetExtensionState['onChain'],
	service: AssetLightningService,
	node: IAssetNode,
	connected: boolean
): Pick<AssetExtensionState, 'unit' | 'assetBalance' | 'send' | 'receive'> => {
	const { view } = channel;
	const [units, ...more] = view?.assets ?? [];
	const { local, remote } = units ?? {};
	// The host gives no units of a ledger it cannot read, and this module
	// makes no channel that holds units of several issuances.
	if (!view || more.length || local === undefined || remote === undefined)
		return {
			unit: null,
			assetBalance: {
				totalUnits: null,
				availableUnits: null,
				receivableUnits: null,
				sendablePayments: null,
				onChainUnits: null,
				reason: 'RECORDS_UNREADABLE'
			},
			send: unknown('RECORDS_UNREADABLE'),
			receive: unknown('RECORDS_UNREADABLE')
		};
	const unit = hex(units.assetId);
	const stopped = stoppedBy(channel, connected);
	const usable = !stopped || PASSING.includes(stopped);
	const available = local > view.reserved ? local - view.reserved : 0n;
	const home = onChain.assets?.find(({ assetId }) => assetId === unit);
	// Of a channel that has failed, the engine may list no bitcoin at all.
	const carried = usable ? carriedBy(view, node) : { here: null, there: null };
	const assetBalance = {
		totalUnits: String(local),
		availableUnits: usable ? String(available) : '0',
		receivableUnits: usable ? String(remote) : '0',
		sendablePayments: carried.here,
		onChainUnits: onChain.assets ? (home?.units ?? '0') : null,
		reason: onChain.reason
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

const stateOf = async (core: ExtensionCore): Promise<AssetExtensionState> => {
	const primary = await core.primaryPeer();
	const onChain = await onChainOf(core);
	const service = core.service();
	const node = core.node();
	if (!service || !node) throw new AssetRefusal('ASSETS_STARTING');
	// Nothing waits from here on: all of it is of one moment.
	const channels = channelsOf(
		node.listChannels() as unknown as ChannelRow[],
		service
	);
	const [channel, ...more] = candidates(channels, primary);
	const shown = more.length ? undefined : channel;
	const othersClosing = channels.filter(
		(each) => each.row.auxiliary && each !== shown && !live(each)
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
			onChain,
			send: limit,
			receive: limit,
			othersClosing,
			conversion: null
		};
	}
	const { row, word, held, phase } = channel;
	const plain = none(
		held ? 'CHANNEL_HELD' : phase ? 'SWITCH_IN_PROGRESS' : 'NO_CHANNEL'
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
						channel,
						onChain,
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
		onChain,
		othersClosing,
		conversion: conversionOf(channel, service)
	};
};

const assetsOf = async (core: ExtensionCore): Promise<AssetExtensionAssets> => {
	const service = core.service();
	if (!service) throw new AssetRefusal('ASSETS_STARTING');
	const ids = async (): Promise<Buffer[]> => {
		if (core.policy)
			return core.policy.assets.flatMap(({ asset }) => asset.assetId ?? []);
		const peer = await core.primaryPeer();
		if (!peer) throw new AssetRefusal('NO_PRIMARY');
		return service.listPeerAssetIds(Buffer.from(peer, 'hex'));
	};
	return (await ids()).map(hex).map((assetId) => ({
		assetId,
		shortId: assetId.slice(0, 8)
	}));
};

/** The three reads, and the cue that `/state` answers something else now. */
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
		},
		{
			method: 'GET',
			path: '/assets',
			scopes: ['readonly'],
			summary: 'The assets the wallet can switch to, or that a primary offers'
		}
	],
	events: ['state'],
	attach(core) {
		let last: string | undefined;
		return {
			handlers: {
				'GET /info': () => infoOf(core),
				'GET /state': () => stateOf(core),
				'GET /assets': () => assetsOf(core)
			},
			steps: [
				{
					name: 'state',
					async run(): Promise<void> {
						if (!core.service()) return;
						const state = JSON.stringify(await stateOf(core));
						if (state !== last) core.emit('state', {});
						last = state;
					}
				}
			]
		};
	}
};
