import {
	AssetRefusal,
	isFenced,
	SWITCH_CODES,
	type AssetExtensionCode
} from './extension-codes';
import { blindBy } from './extension-blocks';
import type { KeptAct, SwitchAct } from './extension-history';
import { ROWS } from './extension-rows';
import type { ExtensionCore } from './extension-types';
import type {
	AssetConversionStatusView,
	AssetConversionTrade
} from './lightning-conversion-start';
import { CONVERSION_LOCK_DEPTH } from './lightning-conversion-terms';
import { listedChannel } from './lightning-dual-conversion';
import {
	readConversionAttempt,
	readConversionDigest,
	readConversionOfQuote,
	type ConversionAttemptRecord
} from './lightning-dual-conversion-store';
import type { IConversionStatus } from './lightning-engine';
import type { AssetLightningService } from './lightning-service';
import { lightningStore } from './lightning-store';

/*
 * How a switch of a channel stands, by the host's word on it. `/state` and
 * the routes of a switch both read it here, so they say the same.
 */

export type SwitchPhase =
	| 'starting'
	| 'agreeing'
	| 'confirming'
	| 'done'
	/** Nothing was traded, and the channel is as it was. */
	| 'returned'
	| 'cancelling'
	/** The channel closed before the switch was done. */
	| 'closed'
	| 'stuck'
	/** Nobody can tell now what became of it. */
	| 'uncertain';

/**
 * `POST /switch/start`, `GET /switch/status` and the `switch` of a channel in
 * `/state`: a switch, and how it stands. What is not known is null.
 */
export interface AssetExtensionSwitch {
	/** The ID of the quote it was begun under. */
	id: string | null;
	channelId: string;
	phase: SwitchPhase;
	/** The asset it trades. */
	assetId: string | null;
	/** What the channel held before, and what it holds after it: an asset's ID, or `'bitcoin'`. */
	from: string | null;
	to: string | null;
	/** What leaves the wallet, the fee included, exactly as agreed. */
	gives: SwitchAct['gives'];
	/** What comes in, without the fee. */
	gets: SwitchAct['gets'];
	/** What the wallet can be paid right after a switch to an asset. */
	receiveUnits: string | null;
	feeSats: number | null;
	/** What of the fee the units did not cover, on the way back to bitcoin: the wallet's bitcoin in the channel paid it. */
	feeFromBalanceSats: number | null;
	/** The feerate of its transaction, in sat/vB. Nobody can raise it any more. */
	satPerVbyte: number | null;
	/** The transaction that makes the switch, once there is one. */
	txid: string | null;
	/** The blocks it has, up to `needed`. */
	confirmations: number | null;
	needed: number;
	/** The channel carries no payment because of a switch. Most such holds last until it is closed by force. */
	held: boolean;
	/** Why nothing was traded, of one that was returned, or what one under way waits for beside its blocks. */
	reason: AssetExtensionCode | null;
	/** When that began to be the reason, in milliseconds. */
	since: number | null;
	/** When it began, in milliseconds. */
	at: number | null;
	/** The wallet's own time when it answered: the clock of an app may be off. */
	now: number;
}

/** What the module keeps of a switch beside its row. */
export interface SwitchOwn {
	channelId: string;
	peer: string;
	/** The host's attempt, once it has named it. */
	attempt?: string;
}
export type Switch = KeptAct<SwitchAct, SwitchOwn>;

/** What `history.change` takes. */
export interface SwitchChange {
	row?: Partial<SwitchAct>;
	own?: Partial<SwitchOwn>;
	open?: boolean;
}

/** The row of a switch that has only just begun. */
export const NEW_SWITCH = {
	kind: 'switch',
	phase: 'starting',
	units: null,
	sats: null,
	gives: null,
	gets: null,
	receiveUnits: null,
	feeFromBalanceSats: null,
	satPerVbyte: null,
	txid: null,
	confirmations: null,
	needed: CONVERSION_LOCK_DEPTH,
	held: false,
	reason: null
} as const;

const hex = (bytes: Buffer): string => bytes.toString('hex');

export const switchesOf = ({ history }: ExtensionCore): Switch[] =>
	history.of<'switch', SwitchOwn>('switch');
/** The newest of each channel, by its ID. None where a row does not read, which the routes of a switch say. */
export const switchesByChannel = (
	core: ExtensionCore
): ReadonlyMap<string, Switch> => {
	try {
		return new Map(
			switchesOf(core)
				.map((act): [string, Switch] => [act.own.channelId, act])
				.reverse()
		);
	} catch (error) {
		if (!(error instanceof AssetRefusal)) throw error;
		return new Map();
	}
};

/** Null where it is over: what it traded the host says apart, as far as it is known. */
const PHASES: Readonly<Record<IConversionStatus['state'], SwitchPhase | null>> =
	{
		pending: 'agreeing',
		released: 'confirming',
		funded: 'confirming',
		cancelled: 'cancelling',
		adopted: null,
		withdrawn: null,
		reverted: null,
		'parent-closed': 'closed',
		stuck: 'stuck',
		unreadable: 'uncertain'
	};
const phaseOf = ({
	state,
	traded,
	close
}: AssetConversionStatusView): SwitchPhase => {
	if (close) return 'closed';
	const phase = PHASES[state] as SwitchPhase | null | undefined;
	if (phase === null && traded)
		return traded === 'everything' ? 'done' : 'returned';
	// A word of a later engine may well be of a switch that is open.
	return phase ?? 'uncertain';
};
/** Whether something may still come of a switch that stands so. */
const isOpen = (
	phase: SwitchPhase,
	{ close, held }: AssetConversionStatusView
): boolean =>
	phase === 'done'
		? held === true
		: phase === 'closed'
			? !close || close === 'open'
			: phase !== 'returned';

/** What a switch waits for beside its blocks, in the phases that only a block ends. */
const waitsFor = (
	core: ExtensionCore,
	phase: SwitchPhase
): AssetExtensionCode | null =>
	phase === 'confirming' || phase === 'cancelling' ? blindBy(core) : null;

/** What a trade is to the wallet. What leaves is rounded up to a sat, what comes in down. */
export const sidesOf = (
	to: string,
	assetId: Buffer,
	{ units, bitcoinMsat }: Pick<AssetConversionTrade, 'units' | 'bitcoinMsat'>
): Pick<SwitchAct, 'units' | 'sats'> &
	Record<'gives' | 'gets', NonNullable<SwitchAct['gives']>> & {
		feeFromBalanceSats: number;
	} => {
	const back = to === 'bitcoin';
	const asset = { assetId: hex(assetId), units: String(units) };
	/** The units pay less than the fee: nothing comes in, and the rest of it leaves. */
	const short = bitcoinMsat < 0n;
	const sats = short ? 0 : Number((bitcoinMsat + (back ? 0n : 999n)) / 1000n);
	return {
		units: asset.units,
		sats,
		gives: back ? asset : { sats },
		gets: back ? { sats } : asset,
		feeFromBalanceSats: short ? Number((999n - bitcoinMsat) / 1000n) : 0
	};
};
const tradeOf = (
	to: string,
	trade: AssetConversionTrade
): Pick<
	SwitchAct,
	| 'units'
	| 'sats'
	| 'gives'
	| 'gets'
	| 'feeSats'
	| 'feeFromBalanceSats'
	| 'receiveUnits'
> => ({
	...sidesOf(to, trade.assetId, trade),
	feeSats: Number(trade.feeSats),
	receiveUnits: to === 'bitcoin' ? null : String(trade.receiveUnits)
});

/** The states of a channel that is over, once nothing of it has to come back. */
export const OVER = ['CLOSED', 'FORCE_CLOSED'];

/** A channel in the engine's list. */
interface Listed {
	channelId: Buffer;
	state?: unknown;
	conversion?: IConversionStatus;
}
/**
 * The host's word on the switch of a channel. It has none on the close of a
 * channel that was held for an earlier switch than its newest: nobody says
 * then which side comes back.
 */
const statusOf = (
	service: AssetLightningService,
	{ channelId, state }: Listed
): AssetConversionStatusView | undefined => {
	const status = service.conversionStatus(channelId);
	return status?.engine.held && OVER.includes(String(state))
		? { close: 'open', ...status }
		: status;
};

/** The host's word on a channel: undefined while it had no attempt, null where nothing reads. */
const wordOn = (
	core: ExtensionCore,
	service: AssetLightningService,
	channelId: Buffer
): AssetConversionStatusView | undefined | null => {
	try {
		const row = listedChannel(core.node()!, channelId);
		if (!row) return null;
		const status = statusOf(service, row);
		return status?.state === 'unreadable' ? null : status;
	} catch (error) {
		if (isFenced(error)) throw error;
		core.fault(error);
		return null;
	}
};

/**
 * The phase of a switch of the module's own. The engine takes one over first,
 * and has the host do so after it. Until the host has, what came in is in no
 * record of the wallet's.
 */
const standingOf = (
	core: ExtensionCore,
	status: AssetConversionStatusView,
	before: SwitchPhase
): SwitchPhase => {
	const phase = phaseOf(status);
	const { state, attempt } = status;
	if (phase !== 'done' || before === phase || state !== 'adopted' || !attempt)
		return phase;
	try {
		return lightningStore(core.storage, ROWS.lightning).transaction((tx) => {
			const digest = readConversionAttempt(tx, hex(attempt))?.finalDigest;
			const word = digest && readConversionDigest(tx, digest)?.status;
			return digest && (!word || word === 'staged') ? 'confirming' : phase;
		});
	} catch (error) {
		if (isFenced(error)) throw error;
		core.fault(error);
		return 'uncertain';
	}
};

/**
 * What the host's word changes of a switch now. `refused` is what the host
 * refused its start with, when that has just come back.
 */
export const changeOf = (
	core: ExtensionCore,
	service: AssetLightningService,
	{ row, own, open }: Switch,
	refused?: AssetExtensionCode
): SwitchChange => {
	const status = wordOn(core, service, Buffer.from(own.channelId, 'hex'));
	const newest = status?.attempt && hex(status.attempt);
	const quote = status?.host && hex(status.host.quoteId);
	if (status && (quote ? quote === row.id : newest && newest === own.attempt)) {
		const phase = standingOf(core, status, row.phase);
		const held = status.held === true;
		return {
			row: {
				phase,
				held,
				txid: status.candidateTxid ?? row.txid,
				...(status.host?.trade ? tradeOf(row.to, status.host.trade) : {}),
				confirmations:
					phase === 'done' && !held
						? row.needed
						: phase === row.phase
							? row.confirmations
							: null,
				reason:
					phase === 'returned'
						? (refused ??
							(row.phase === phase ? row.reason : null) ??
							(status.reasonCode
								? SWITCH_CODES[status.reasonCode]
								: 'SWITCH_FAILED'))
						: waitsFor(core, phase)
			},
			own: { attempt: newest },
			open: isOpen(phase, status)
		};
	}
	if (!open || core.starting.has(row.id)) return {};
	const ends = (
		phase: SwitchPhase,
		stays: boolean,
		reason: AssetExtensionCode | null = null
	): SwitchChange => ({
		row: { phase, held: false, confirmations: null, reason },
		open: stays
	});
	// A channel that has closed is not listed for ever.
	if (status === null)
		return row.phase === 'closed' ? {} : ends('uncertain', true);
	// The engine names none, or another, which can be older than ours or newer.
	let record: ConversionAttemptRecord | undefined;
	try {
		record = lightningStore(core.storage, ROWS.lightning).transaction((tx) =>
			readConversionOfQuote(tx, row.id)
		);
	} catch (error) {
		if (isFenced(error)) throw error;
		core.fault(error);
		return ends('uncertain', true);
	}
	if (!row.txid && (!record || record.state === 'abandoned'))
		return ends('returned', false, refused ?? 'SWITCH_FAILED');
	// The engine begins another only once ours is over for it.
	return ends('uncertain', !newest);
};

export const answerOf = (
	{ settings }: ExtensionCore,
	channelId: string,
	{
		id,
		phase,
		assetId,
		from,
		to,
		gives,
		gets,
		receiveUnits,
		feeSats,
		feeFromBalanceSats,
		satPerVbyte,
		txid,
		confirmations,
		needed,
		held,
		reason,
		since,
		at
	}: Omit<AssetExtensionSwitch, 'channelId' | 'now'>
): AssetExtensionSwitch => ({
	id,
	channelId,
	phase,
	assetId,
	from,
	to,
	gives,
	gets,
	receiveUnits,
	feeSats,
	feeFromBalanceSats,
	satPerVbyte,
	txid,
	confirmations,
	needed,
	held,
	reason,
	since,
	at,
	now: settings.now()
});

/** The module's own newest switch of a channel, as the host has it now. */
const newestOf = (
	core: ExtensionCore,
	service: AssetLightningService,
	channelId: string
): Pick<Switch, 'row' | 'open'> | undefined => {
	// Where a row does not read, the engine has its own word on the channel.
	const act = switchesByChannel(core).get(channelId);
	if (!act) return undefined;
	const { row, open = act.open } = changeOf(core, service, act);
	return { row: { ...act.row, ...row }, open };
};

/** What `/state` says of the switch of a channel. */
export interface ChannelSwitch {
	/** The one that is under way. */
	shown?: AssetExtensionSwitch;
	/** The channel closed during its switch, and it is certain which side of it came back. */
	decided?: true;
}
export const switchOf = (
	core: ExtensionCore,
	service: AssetLightningService,
	row: Listed,
	/** The asset that the host lists the channel with. */
	listed?: string
): ChannelSwitch => {
	const { conversion } = row;
	const channelId = hex(row.channelId);
	// It closed as it was before, and shows what it held.
	if (conversion?.state === 'parent-closed') return {};
	const own = newestOf(core, service, channelId);
	if (own?.open)
		return own.row.phase === 'done'
			? {}
			: { shown: answerOf(core, channelId, own.row) };
	// The module has none that is open. The engine may.
	if (!conversion || (PHASES[conversion.state] === null && !conversion.held))
		return {};
	const status = statusOf(service, row);
	if (!status) return {};
	if (status.close && status.close !== 'open') return { decided: true };
	const phase = phaseOf(status);
	if (phase === 'done' || phase === 'returned') return {};
	const trade = status.host?.trade;
	const assetId = trade ? hex(trade.assetId) : (listed ?? null);
	const back = status.direction === 'to-bitcoin';
	// Without a direction nobody knows which of the two it held before.
	const from = status.direction ? (back ? assetId : 'bitcoin') : null;
	const to = back ? 'bitcoin' : from && assetId;
	return {
		shown: answerOf(core, channelId, {
			...NEW_SWITCH,
			id: status.host ? hex(status.host.quoteId) : null,
			phase,
			assetId,
			from,
			to,
			feeSats: null,
			// A trade is told as the side that asked for it makes it.
			...(to && trade && status.host?.role === 'taker'
				? tradeOf(to, trade)
				: {}),
			txid: status.candidateTxid ?? null,
			held: status.held === true,
			reason: waitsFor(core, phase),
			since: null,
			at: null
		})
	};
};
