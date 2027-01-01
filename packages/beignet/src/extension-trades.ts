import { lightning, rfq } from 'doberge';
import { ROWS } from './extension-rows';
import {
	conversionMarkerOf,
	isConversionQuote,
	isConversionRequest
} from './lightning-conversion-quote';
import {
	conversionAttemptKey,
	type ConversionAttemptRecord,
	conversionNamespace,
	conversionQuotaKey,
	conversionQuoteOver,
	type ConversionRevertRow,
	conversionTermsKey,
	quotedConversionCoins
} from './lightning-dual-conversion-store';
import type { IAssetConversionTerms } from './lightning-engine';
import { quotedUnits, type PrimarySale } from './lightning-payments';
import { lightningStore, type LightningStoreBackend } from './lightning-store';

/** `out`: the primary sells units. `in`: it buys them. */
export type Direction = 'out' | 'in';

interface Switched {
	assetId: string;
	direction: Direction;
	units: string;
}
/** What was traded on one UTC day. */
interface Day {
	version: 1;
	/** By payments, for good. */
	paid: Record<string, Record<Direction, string>>;
	/** By switches, each under its attempt: one that ends without a trade is taken out again. */
	switched: Record<string, Switched>;
}

/** A quote as this module keeps it. */
interface Quote extends lightning.StoredQuote {
	/** Of one this node gave: the run it was given in, and is good in. */
	run?: string;
	/** Of one for a switch to an asset, where the wallets' units are limited: how many it was counted with. */
	sells?: string;
}

const DAYS = `${ROWS.app}day/`;
const STOPPED = `${ROWS.app}stopped`;
const NAMED = `${ROWS.app}wallets`;
/** How far a clock may be set back, in milliseconds, before every quote ends. */
const STEP_MS = 1_000;
const QUOTES = 'tap/quotes/';
const quoteKey = (peer: string, id: string): string => `${QUOTES}${peer}/${id}`;
const ATTEMPT = new RegExp(`^${conversionAttemptKey('[0-9a-f]{64}')}$`);
const TERMS = new RegExp(`^${conversionTermsKey('([0-9a-f]{64})')}$`);
const REVERTS = `${conversionNamespace}revert/`;
/** The host counts each quote of a switch here as soon as it has read the rate. */
const PRICED = conversionQuotaKey('');

const parsed = <T>(raw: string | undefined): T | undefined =>
	raw === undefined ? undefined : (JSON.parse(raw) as T);
const settled = (row?: ConversionRevertRow): boolean =>
	row?.settle?.status === 'settled';

/**
 * What a primary traded today, whether its operator stopped it, whom it sells
 * to, and which of its quotes are good. What was traded, the stop and the names
 * are read from the database at every use, and what is traded is written inside
 * the host's own transactions, so that an act and its count are kept together
 * or not at all.
 *
 * A quote is good in the run it was given in. A run ends with the process, at
 * a stop, and when the clock is set back: by that clock a quote whose time is
 * over would be good once more, beside those that were given its room.
 */
export class Trades {
	/** The host's own records, past the counting. */
	private readonly store: lightning.LightningStore;
	private readonly book: lightning.QuoteBook;
	private run = newRun();
	/** The run whose elders are out of the book. */
	private cleared = '';
	/** By channel: the run in which a switch of it was priced last. */
	private readonly priced = new Map<string, string>();
	/** By channel: what the quote was counted with that is made for it. */
	private readonly counts = new Map<
		string,
		{ quoteId: string; units: bigint }
	>();
	/** What the clock said last, and the steady clock then. */
	private last = -Infinity;
	private looked = 0;

	constructor(
		private readonly rows: LightningStoreBackend,
		private readonly now: () => number,
		/** How long a quote may be good, in seconds. */
		private readonly longest: number,
		/** Whether the network limits what the wallets hold: units are sold then only as they were counted, and only to the wallets that are named. */
		private readonly limited = false,
		/** Told of a quote that does not read: it is passed over. */
		onUnreadable?: (key: string, error: unknown) => void
	) {
		this.store = lightningStore(rows, ROWS.lightning);
		this.book = new lightning.QuoteBook(this.counted(), { onUnreadable });
	}

	/** The time that quotes and days go by, in milliseconds. It waits where the clock was set back a little. */
	clock(): number {
		const now = this.now();
		const steady = performance.now();
		if (this.last + steady - this.looked - now > STEP_MS) this.run = newRun();
		else if (now < this.last) return this.last;
		this.looked = steady;
		return (this.last = now);
	}
	/** The UTC day it is now. */
	date(): string {
		return new Date(this.clock()).toISOString().slice(0, 10);
	}
	/** The units that moved today, by asset. Throws when the day's row does not read. */
	today(): Map<string, Record<Direction, bigint>> {
		const { paid, switched } = dayOf(this.rows.get(DAYS + this.date()));
		const sums = new Map<string, Record<Direction, bigint>>();
		const add = ({ assetId, direction, units }: Switched): void => {
			const sum = sums.get(assetId) ?? { out: 0n, in: 0n };
			sum[direction] += BigInt(units);
			sums.set(assetId, sum);
		};
		for (const [assetId, { out, in: bought }] of Object.entries(paid)) {
			add({ assetId, direction: 'out', units: out });
			add({ assetId, direction: 'in', units: bought });
		}
		Object.values(switched).forEach(add);
		return sums;
	}
	/** What the payments under way may still move. No stop ends them. */
	underWay(): {
		assetId: string;
		direction: Direction;
		units: bigint;
		msat: bigint;
	}[] {
		return this.given().flatMap((quote) =>
			quote.reservations
				.filter(({ state }) => state === 'reserved')
				.map(({ assetAmount, milliSatoshi }) => ({
					...tradeOf(quote),
					units: BigInt(assetAmount),
					msat: BigInt(milliSatoshi)
				}))
		);
	}
	/** What each quote holds of the limits now, as the host counts it. */
	quoted(): {
		assetId: string;
		direction: Direction;
		units: bigint;
		forSwitch: boolean;
	}[] {
		const now = BigInt(Math.floor(this.clock() / 1000));
		return this.given().map((quote) => ({
			...tradeOf(quote),
			forSwitch: isConversionQuote(quote),
			units: this.holds(quote, now)
		}));
	}
	private holds(quote: lightning.StoredQuote, now: bigint): bigint {
		return quotedUnits(quote, now, (peer, id) =>
			this.store.transaction((tx) => conversionQuoteOver(tx, peer, id))
		);
	}
	/** The coins of units that live quotes count on. */
	quotedCoins(): Set<string> {
		return quotedConversionCoins(
			this.store,
			this.given(),
			BigInt(Math.floor(this.clock() / 1000))
		);
	}

	/** What the quotes for switches to an asset may sell, as each was counted, until their time is over. One that was used counts until then too. */
	sales(): PrimarySale[] {
		const now = BigInt(Math.floor(this.clock() / 1000));
		return this.given().flatMap((quote: Quote) => {
			if (!quote.sells || !this.holds(quote, now)) return [];
			const { channelId } = conversionMarkerOf(requestOf(quote));
			const { assetId } = tradeOf(quote);
			return [{ channelId, assetId, units: BigInt(quote.sells) }];
		});
	}
	/** Counts what a quote sells that is about to be given. */
	sell({ channelId, quoteId, units }: PrimarySale & { quoteId: string }): void {
		this.counts.set(channelId, { quoteId, units });
	}

	/** The node IDs of the wallets that units are sold to. Null without a list. Throws when it does not read. */
	named(): string[] | null {
		const raw = this.rows.get(NAMED);
		return raw === null ? null : (JSON.parse(raw) as string[]).map(String);
	}
	name(wallets: readonly string[] | null): void {
		if (wallets) this.rows.set(NAMED, JSON.stringify(wallets));
		else this.rows.delete(NAMED);
	}
	/** Whether units are sold to a wallet: without a list to any, where nothing is limited. */
	sellsTo(peer: string): boolean {
		try {
			return this.named()?.includes(peer) ?? !this.limited;
		} catch {
			// A list that does not read names nobody.
			return false;
		}
	}

	/** When the operator stopped the primary, in milliseconds. Null while it runs. */
	stoppedAt(): number | null {
		const since = this.rows.get(STOPPED);
		// A row that does not read is a stop all the same.
		return since === null ? null : Number(since) || 0;
	}
	/** From this write on `counted` refuses whatever would begin something. */
	stop(): void {
		if (this.stoppedAt() !== null) return;
		this.rows.set(STOPPED, String(this.now()));
		this.run = newRun();
	}
	resume(): void {
		this.rows.delete(STOPPED);
	}

	/** The store of the host, which counts each trade in the write that makes it. */
	counted(): lightning.LightningStore {
		return {
			transaction: (operation) => {
				const { run } = this;
				const result = this.store.transaction((tx) => {
					if (this.cleared !== run) this.clear(tx);
					return operation({
						get: (key) => tx.get(key),
						keys: (prefix) => tx.keys(prefix),
						remove: (key) => tx.remove(key),
						put: (key, value) => {
							if (key.startsWith(QUOTES))
								value = this.quote(tx.get(key), value);
							else if (ATTEMPT.test(key)) this.attempt(tx, key, value);
							else if (TERMS.test(key)) this.terms(tx, key, value);
							else if (key.startsWith(REVERTS)) this.revert(tx, key, value);
							else if (key.startsWith(PRICED))
								this.priced.set(key.slice(PRICED.length), this.run);
							tx.put(key, value);
						}
					});
				});
				this.cleared = run;
				return result;
			}
		};
	}
	/** Takes the quotes of earlier runs out of the book, where they would hold their room until their time is over. */
	private clear(tx: lightning.LightningStoreTransaction): void {
		for (const key of tx.keys(QUOTES))
			try {
				const quote = JSON.parse(tx.get(key)!) as Quote;
				if (quote.origin !== 'local' || quote.run === this.run) continue;
				// The host still ends what was taken under one.
				if (quote.reservations.length)
					tx.put(key, JSON.stringify({ ...quote, spent: true }));
				else tx.remove(key);
			} catch {
				// It has ended all the same, and holds nothing else up.
			}
	}

	/** Answers the row to write. */
	private quote(raw: string | undefined, value: string): string {
		const quote = JSON.parse(value) as Quote;
		if (quote.origin !== 'local') return value;
		const last = parsed<Quote>(raw);
		const before = new Map(
			last?.reservations.map(({ circuit, state }) => [circuit, state])
		);
		if (!last) {
			this.refuseStopped();
			// The host sets the end first, and then looks whether it can fund a
			// switch: the clock may have been set back in between.
			const { expiry } = rfq.decodeAccept(Buffer.from(quote.accept, 'hex'));
			if (Number(expiry) > this.clock() / 1000 + this.longest)
				throw new Error('The clock was set back while the quote was priced');
			// Nor does a stop let one through that was priced before it, when it
			// was lifted meanwhile.
			const request = requestOf(quote);
			const channelId =
				isConversionRequest(request) && conversionMarkerOf(request).channelId;
			const priced = channelId && this.priced.get(channelId);
			if (priced && priced !== this.run)
				throw new Error('The primary was stopped while the quote was priced');
			quote.run = this.run;
			const count = channelId && this.counts.get(channelId);
			if (count && count.quoteId === quote.id)
				quote.sells = String(count.units);
		} else if (quote.reservations.some(({ circuit }) => !before.has(circuit)))
			this.requireGood(last);
		const units = quote.reservations
			.filter(
				({ circuit, state }) =>
					state === 'settled' && before.get(circuit) !== 'settled'
			)
			.reduce((sum, { assetAmount }) => sum + BigInt(assetAmount), 0n);
		if (units)
			this.change(({ paid }) => {
				const { assetId, direction } = tradeOf(quote);
				const each = (paid[assetId] ??= { out: '0', in: '0' });
				each[direction] = String(BigInt(each[direction]) + units);
				return true;
			});
		return JSON.stringify(quote);
	}

	private attempt(
		tx: lightning.LightningStoreTransaction,
		key: string,
		value: string
	): void {
		const record = JSON.parse(value) as ConversionAttemptRecord;
		const before = parsed<ConversionAttemptRecord>(tx.get(key))?.state;
		const { state, role, peer, reference, attempt, direction } = record;
		if (role !== 'giver' || state === before) return;
		if (state === 'verified' || state === 'signed') {
			this.requireGood(parsed<Quote>(tx.get(quoteKey(peer, reference!))));
			if (direction === 'to-asset' && !this.sellsTo(peer))
				throw new Error('The operator has not named the wallet');
		}
		if (state === 'signed') {
			// Past this time the quote holds no room under the limits.
			const { expiresAt } = termsOf(tx, attempt).agreement;
			if (Number(expiresAt) * 1000 <= this.clock())
				throw new Error('The quote of the switch ran out while it was signed');
			this.count(tx, record);
		} else if (state === 'abandoned') this.uncount(attempt);
	}

	/** Refuses a start that sells more than its quote was counted with: the wallet can have been paid since. */
	private terms(
		tx: lightning.LightningStoreTransaction,
		key: string,
		value: string
	): void {
		const [, attempt] = TERMS.exec(key)!;
		const record = parsed<ConversionAttemptRecord>(
			tx.get(conversionAttemptKey(attempt))
		);
		if (!this.limited || record?.role !== 'giver') return;
		const { direction, units } = switchedBy(
			record,
			JSON.parse(value) as IAssetConversionTerms
		);
		const quote = parsed<Quote>(
			tx.get(quoteKey(record.peer, record.reference!))
		);
		if (direction === 'out' && BigInt(units) > BigInt(quote?.sells ?? 0))
			throw new Error('The switch takes more than its quote was counted with');
	}

	private revert(
		tx: lightning.LightningStoreTransaction,
		key: string,
		value: string
	): void {
		const row = JSON.parse(value) as ConversionRevertRow;
		const before = parsed<ConversionRevertRow>(tx.get(key));
		if (!before && row.cause !== 'stuck') this.uncount(row.attempt);
		// Its transaction confirmed after all.
		else if (settled(row) && !settled(before)) {
			const record = parsed<ConversionAttemptRecord>(
				tx.get(conversionAttemptKey(row.attempt))
			);
			if (record?.role === 'giver') this.count(tx, record);
		}
	}

	private count(
		tx: lightning.LightningStoreTransaction,
		record: ConversionAttemptRecord
	): void {
		this.change(({ switched }) => {
			switched[record.attempt] = switchedBy(
				record,
				termsOf(tx, record.attempt)
			);
			return true;
		});
	}
	private uncount(attempt: string): void {
		this.change(
			({ switched }) => attempt in switched && delete switched[attempt]
		);
	}

	private refuseStopped(): void {
		if (this.stoppedAt() !== null) throw new Error('The primary is stopped');
	}
	private requireGood(quote: Quote | undefined): void {
		this.refuseStopped();
		// The clock may have been set back since the host looked at the time.
		this.clock();
		if (quote?.run !== this.run) throw new Error('The quote has ended');
	}
	/** The quotes this node gave. */
	private given(): lightning.StoredQuote[] {
		return this.book.list().filter(({ origin }) => origin === 'local');
	}
	/** Writes what `edit` changed, when it says that it did. */
	private change(edit: (day: Day) => boolean): void {
		const key = DAYS + this.date();
		const raw = this.rows.get(key);
		let day: Day;
		try {
			day = dayOf(raw);
			if (!edit(day)) return;
		} catch {
			// It is left as it is. Nothing is offered while it does not read, and
			// what is under way goes on.
			return;
		}
		this.rows.set(key, JSON.stringify(day));
	}
}

const newRun = (): string => globalThis.crypto.randomUUID();
const UNREADABLE = 'The count of the day does not read';
const dayOf = (raw: string | null): Day => {
	if (raw === null) return { version: 1, paid: {}, switched: {} };
	const day = JSON.parse(raw) as Day;
	const units = [
		...Object.values(day.paid).flatMap((each) => [each.out, each.in]),
		...Object.values(day.switched).map((each) => each.units)
	];
	if (day.version !== 1 || !units.every((each) => /^\d+$/.test(each)))
		throw new Error(UNREADABLE);
	return day;
};

const requestOf = ({ request }: lightning.StoredQuote): rfq.QuoteRequest =>
	rfq.decodeRequest(Buffer.from(request, 'hex'));
const tradeOf = (
	quote: lightning.StoredQuote
): { assetId: string; direction: Direction } => {
	const request = requestOf(quote);
	return {
		// The offers name their assets by ID, and so does every quote on one.
		assetId: lightning.quoteAssetSpecifier(request).assetId!.toString('hex'),
		direction:
			request.transferType === rfq.TransferType.ReceivePayment ? 'out' : 'in'
	};
};

const termsOf = (
	tx: lightning.LightningStoreTransaction,
	attempt: string
): IAssetConversionTerms =>
	JSON.parse(tx.get(conversionTermsKey(attempt))!) as IAssetConversionTerms;
/** What the wallet gets or gives. Units of the primary's own in the channel are not traded. */
const switchedBy = (
	{ direction, takerUnits }: ConversionAttemptRecord,
	{ giver, units, firstCommitment }: IAssetConversionTerms
): Switched => {
	const [{ assetId, amount }] = units.issuances;
	return direction === 'to-asset'
		? {
				assetId,
				direction: 'out',
				units:
					firstCommitment.units![0][giver === 'opener' ? 'acceptor' : 'opener']
			}
		: { assetId, direction: 'in', units: takerUnits ?? amount };
};
