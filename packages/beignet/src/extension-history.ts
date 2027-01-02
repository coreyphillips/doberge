import type { ClosePhase } from './extension-closing';
import { AssetRefusal, type AssetExtensionCode } from './extension-codes';
import type { AssetExtensionUnit } from './extension-names';
import { numberOf, unitOf } from './extension-params';
import { assetIn, stateOf } from './extension-reads';
import { ROWS } from './extension-rows';
import type { SwitchPhase } from './extension-standing';
import type { ExtensionCore, ExtensionRequest } from './extension-types';
import type { LightningStoreBackend } from './lightning-store';

interface Act {
	/** The ID of the quote it was begun under, and of a close its channel's. */
	id: string;
	/** When it began, in milliseconds. */
	at: number;
	/** When what the row says last changed. */
	updatedAt: number;
	/** Of the one transaction an act makes on chain. A payment makes none. */
	txid: string | null;
}
interface PaymentAct extends Act {
	assetId: string;
	units: string;
	/** The invoice's amount in bitcoin. */
	sats: number;
	paymentHash: string;
	feeUnits: string;
	/** The invoice's words, null when it has none. */
	description: string | null;
}
/** A payment out. `units` is without the fee. */
export interface SendAct extends PaymentAct {
	kind: 'send';
	/** `uncertain`: it may have been paid, and nothing tells yet. */
	phase: 'sending' | 'paid' | 'failed' | 'uncertain';
	quoteId: string;
}
/** An invoice of the wallet's. `units` is what came and stayed of a paid one, and what any other asked for. */
export interface ReceiveAct extends PaymentAct {
	kind: 'receive';
	/** `lost`: it was paid, and the payer took all of it back on chain. */
	phase: 'waiting' | 'paid' | 'expired' | 'lost';
}
type Side = { sats: number } | { assetId: string; units: string };
/** A switch of the channel between bitcoin and an asset. What is not known yet is null. */
export interface SwitchAct extends Act {
	kind: 'switch';
	phase: SwitchPhase;
	/** The asset it trades, and the two amounts. */
	assetId: string | null;
	units: string | null;
	sats: number | null;
	gives: Side | null;
	gets: Side | null;
	feeSats: number | null;
	/** What of the fee the units did not cover, on the way back to bitcoin: the wallet's bitcoin in the channel paid it. */
	feeFromBalanceSats: number | null;
	/** What the channel held before, and what it holds after it: an asset's ID, or `'bitcoin'`. */
	from: string | null;
	to: string;
	/** What the wallet can be paid right after a switch to an asset. */
	receiveUnits: string | null;
	/** The feerate of its transaction, in sat/vB, as the wallet chose it at the quote. */
	satPerVbyte: number | null;
	/** The blocks its transaction has, up to `needed`. */
	confirmations: number | null;
	needed: number;
	held: boolean;
	/** Why nothing was traded, of one that was returned, or what one under way waits for beside its blocks. */
	reason: AssetExtensionCode | null;
	/** When that began to be the reason. */
	since: number | null;
}
/** The close of a channel that held an asset. What is not known is null. */
export interface CloseAct extends Act {
	kind: 'close';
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
	/** What this side paid of the fee of a close that both sides made. */
	feeSats: number | null;
	/** The blocks its transaction has, up to `needed`. */
	confirmations: number | null;
	needed: number;
	/** What it waits for. */
	reason: AssetExtensionCode | null;
	/** When that began to be the reason. */
	since: number | null;
}
/** Units that lay on chain, sent to an address: one for each payment, however many tries it took. */
export interface ChainSendAct extends Act {
	kind: 'onchain';
	/** The quote of the try that counts now. */
	quoteId: string;
	/**
	 * `uncertain`: its outputs were spent by a transaction that this copy of
	 * the wallet does not know.
	 */
	phase:
		'sending' | 'confirming' | 'delivering' | 'done' | 'failed' | 'uncertain';
	/** When it came to this phase. */
	phaseAt: number;
	address: string;
	assetId: string;
	units: string;
	feeSats: number;
	/** The bitcoin that goes with the units, to the receiver and to what stays. */
	alongSats: number;
	totalSats: number;
	satsPerVbyte: number;
	/** The blocks its transaction has, up to `needed`. Null before it may be out. */
	confirmations: number | null;
	needed: number;
	/** The proof server, as the app's own option names it. */
	courier: string;
	/** Why it failed, or what one under way waits for beside its blocks. */
	reason: AssetExtensionCode | null;
	/** When that began to be the reason. */
	since: number | null;
}
/**
 * An asset that gets its first channel: one that the primary opens, a payment
 * of the wallet's to itself into it, and a switch of it. The switch has no row
 * of its own.
 */
export interface HoldAct extends Act {
	kind: 'hold';
	phase: 'asking' | 'opening' | 'filling' | 'switching' | 'done' | 'failed';
	assetId: string;
	/** What goes over from the bitcoin channel, by the quote. */
	movesSats: number;
	/** What of it, and beside it, is gone in the end. */
	feeSats: number;
	/** What of it stays the wallet's bitcoin in the new channel. */
	keepsSats: number;
	/** About how many units it can receive in it at once. */
	receiveUnits: string;
	/** The few that its switch buys. Null before that is agreed. */
	units: string | null;
	/** Null before the primary has named it. */
	channelId: string | null;
	/** The blocks that the opening or the switch has, up to `needed`. */
	confirmations: number | null;
	needed: number;
	/** Why it failed, or what one under way waits for beside its blocks. */
	reason: AssetExtensionCode | null;
	/** When that began to be the reason. */
	since: number | null;
}
export type AssetAct =
	SendAct | ReceiveAct | SwitchAct | CloseAct | ChainSendAct | HoldAct;

/** `GET /history`: the wallet's acts in one unit, the one that began last first. */
export interface AssetExtensionHistory {
	rows: (AssetAct & {
		/** What the asset is called. */
		unit: AssetExtensionUnit | null;
	})[];
	/** What the next page is asked with, as `before`. Null at the end. */
	next: string | null;
	/** The wallet's own time when it answered: the clock of an app may be off. */
	now: number;
}

/** An act as it is kept. */
export interface KeptAct<Row extends AssetAct = AssetAct, Own = unknown> {
	/** Its place among all of them: a later act has a higher number. */
	number: number;
	row: Row;
	/** What its writer keeps beside the row, which no route tells. */
	own: Own;
	/** Something may still come of it: it is kept, however old it is. */
	open: boolean;
}

const KEPT = 2_000;
const STAYS: readonly AssetAct['kind'][] = [
	'switch',
	'close',
	'onchain',
	'hold'
];
const PAGE = 100;
const PREFIX = `${ROWS.app}history/`;
/** Wide enough for any number, so that the keys sort as the numbers do. */
const keyOf = (number: number): string =>
	PREFIX + String(number).padStart(16, '0');

interface StoredRow {
	key: string;
	value: string;
}
const numberedBy = ({ key }: StoredRow): number =>
	Number(key.slice(PREFIX.length)) || 0;
/** Undefined for a row that does not read. */
const read = (stored: StoredRow): KeptAct | undefined => {
	const number = numberedBy(stored);
	try {
		const { row, own, open } = JSON.parse(stored.value) as KeptAct;
		// What an earlier version kept has no word on it.
		if (row.kind === 'switch') {
			row.feeFromBalanceSats ??= null;
			row.satPerVbyte ??= null;
			// It named no asset for one that came to nothing.
			if (row.to !== 'bitcoin') row.assetId ??= row.to;
			row.from ??= row.to === 'bitcoin' ? row.assetId : 'bitcoin';
		}
		if (row.kind === 'switch' || row.kind === 'close') row.since ??= null;
		if (number > 0 && typeof row.id === 'string' && row.kind && row.phase)
			return { number, row, own, open };
	} catch {
		// As every other row that is none.
	}
	return undefined;
};

/**
 * One row for each act of the wallet, from its start, changed in place. A
 * row that cannot be read stays as it is, and every other act goes on. But
 * nobody can say then that an invoice was never paid, or that a switch never
 * began: `lacks` says so, and what would claim it refuses.
 */
export class ActHistory {
	/** The newest first. What is in here is on disk. */
	private acts?: KeptAct[];
	/** The highest number of a row, and how many of them do not read. */
	private last = 0;
	private unread = 0;

	constructor(
		private readonly storage: LightningStoreBackend,
		private readonly now: () => number
	) {}

	/** Whether a row does not read. */
	get lacks(): boolean {
		this.all();
		return this.unread > 0;
	}

	/** Refuses while one does not: for what may be done only where an act never was. */
	whole(): this {
		if (this.lacks) throw new AssetRefusal('RECORDS_UNREADABLE');
		return this;
	}

	/** What refuses an act that is not found. While a row does not read, it may be that one. */
	none(code: AssetExtensionCode): AssetRefusal {
		return new AssetRefusal(this.lacks ? 'RECORDS_UNREADABLE' : code);
	}

	/** Every act of one kind, the newest first. */
	of<Kind extends AssetAct['kind'], Own>(
		kind: Kind
	): KeptAct<Extract<AssetAct, { kind: Kind }>, Own>[] {
		return this.all().filter(({ row }) => row.kind === kind) as KeptAct<
			Extract<AssetAct, { kind: Kind }>,
			Own
		>[];
	}

	/** Writes down an act that begins, and drops what is too old. */
	add<Row extends AssetAct, Own>(
		given: Omit<Row, 'at' | 'updatedAt' | 'since'>,
		own: Own,
		open: boolean
	): KeptAct<Row, Own> {
		const acts = this.all();
		const at = this.now();
		const act: KeptAct<Row, Own> = {
			number: this.last + 1,
			row: {
				...given,
				...('reason' in given && { since: given.reason ? at : null }),
				at,
				updatedAt: at
			} as unknown as Row,
			own,
			open
		};
		// A switch stays: that there is none of an ID says that none began. So
		// does a close, whose channel the engine lists for good, and a send on
		// chain: that there is none to an address says that it was never paid.
		const old = new Set(
			acts
				.slice(KEPT - 1)
				.filter((each) => !each.open && !STAYS.includes(each.row.kind))
		);
		this.storage.transaction(() => {
			this.write(act);
			for (const { number } of old) this.storage.delete(keyOf(number));
		});
		this.acts = [act, ...acts.filter((each) => !old.has(each))];
		this.last = act.number;
		return act;
	}

	/** Writes down what changed of an act. False where nothing did. */
	change<Row extends AssetAct, Own>(
		act: KeptAct<Row, Own>,
		{
			row,
			own,
			open = act.open
		}: {
			row?: Partial<Row>;
			own?: Partial<Own>;
			open?: boolean;
		}
	): boolean {
		const next = { ...act, open, own: { ...act.own, ...own } };
		next.row = { ...act.row, ...row };
		if ('reason' in next.row && 'reason' in act.row) {
			const { reason } = next.row;
			if (reason !== act.row.reason)
				next.row.since = reason === null ? null : this.now();
		}
		if (JSON.stringify(next) === JSON.stringify(act)) return false;
		if (JSON.stringify(next.row) !== JSON.stringify(act.row))
			next.row.updatedAt = this.now();
		this.write(next);
		Object.assign(act, next);
		return true;
	}

	/** Whether an asset was ever in an act. */
	knows(assetId: string): boolean {
		return this.all().some(({ row }) => row.assetId === assetId);
	}

	/** The acts of one unit: those of an asset, or what moved bitcoin through the module. */
	page(
		unit: string,
		before: number,
		limit: number
	): { rows: AssetAct[]; next: string | null } {
		const acts = this.all().filter(
			({ number, row, own }) =>
				number < before &&
				(unit === 'bitcoin'
					? row.kind === 'switch' || row.kind === 'hold'
					: row.assetId === unit) &&
				// The switch of a hold is told by the row of that.
				!(own as { hold?: string } | undefined)?.hold
		);
		const shown = acts.slice(0, limit);
		return {
			rows: shown.map(({ row }) => row),
			next: acts.length > limit ? String(shown[shown.length - 1].number) : null
		};
	}

	private write({ number, ...kept }: KeptAct): void {
		this.storage.set(keyOf(number), JSON.stringify(kept));
	}

	private all(): KeptAct[] {
		if (!this.acts) {
			const rows = this.storage.list(PREFIX);
			this.acts = rows
				.flatMap((row) => read(row) ?? [])
				.sort((a, b) => b.number - a.number);
			this.unread = rows.length - this.acts.length;
			this.last = Math.max(0, ...rows.map(numberedBy));
		}
		return this.acts;
	}
}

/** `GET /history?unit=&before=&limit=` */
export const historyOf = async (
	core: ExtensionCore,
	{ query }: ExtensionRequest
): Promise<AssetExtensionHistory> => {
	const { history, names, settings } = core;
	const unit = unitOf(query.get('unit'));
	const before = numberOf(query, 'before', Number.MAX_SAFE_INTEGER);
	const limit = numberOf(query, 'limit', PAGE) ?? PAGE;
	// Before the host has started nobody can say what the wallet holds.
	if (unit !== 'bitcoin' && !history.knows(unit) && core.service())
		assetIn(await stateOf(core), unit);
	const { rows, next } = history.page(unit, before ?? Infinity, limit);
	return {
		rows: rows.map((row) => ({
			...row,
			unit: row.assetId === null ? null : names.of(row.assetId)
		})),
		next,
		now: settings.now()
	};
};
