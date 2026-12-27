import { lightning, rfq } from 'ts-tap';
import { ROWS } from './extension-rows';
import {
	conversionAttemptKey,
	conversionNamespace,
	conversionTermsKey,
	type ConversionAttemptRecord,
	type ConversionRevertRow
} from './lightning-dual-conversion-store';
import type { IAssetConversionTerms } from './lightning-engine';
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

const DAYS = `${ROWS.app}day/`;
const STOPPED = `${ROWS.app}stopped`;
/** The switches that the last stop ended between their agreement and their signature. */
const ENDED = `${ROWS.app}ended`;
const QUOTES = 'tap/quotes/';
const quoteKey = (peer: string, id: string): string => `${QUOTES}${peer}/${id}`;
const ATTEMPT = new RegExp(`^${conversionAttemptKey('[0-9a-f]{64}')}$`);
const REVERTS = `${conversionNamespace}revert/`;

const parsed = <T>(raw: string | undefined): T | undefined =>
	raw === undefined ? undefined : (JSON.parse(raw) as T);
const settled = (row?: ConversionRevertRow): boolean =>
	row?.settle?.status === 'settled';

/**
 * What a primary traded today, and whether its operator stopped it. Both are
 * read from the database at every use and written inside the host's own
 * transactions, so that an act and its count are kept together or not at all.
 */
export class Trades {
	/** The host's own records, past the counting. */
	private readonly store: lightning.LightningStore;
	private readonly book: lightning.QuoteBook;

	constructor(
		private readonly rows: LightningStoreBackend,
		private readonly now: () => number
	) {
		this.store = lightningStore(rows, ROWS.lightning);
		this.book = new lightning.QuoteBook(this.store);
	}

	/** The UTC day it is now. */
	date(): string {
		return new Date(this.now()).toISOString().slice(0, 10);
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

	/** When the operator stopped the primary, in milliseconds. Null while it runs. */
	stoppedAt(): number | null {
		const since = this.rows.get(STOPPED);
		// A row that does not read is a stop all the same.
		return since === null ? null : Number(since) || 0;
	}
	/** From this write on `counted` refuses whatever would begin something. */
	stop(): void {
		if (this.stoppedAt() === null) this.rows.set(STOPPED, String(this.now()));
	}
	/** Ends what was quoted and agreed before the stop, so that none of it lives on at the old price. */
	resume(): void {
		if (this.stoppedAt() === null) return;
		const given = this.given();
		this.store.transaction((tx) => {
			for (const { peer, id } of given)
				this.book.spendIn(tx, Buffer.from(peer, 'hex'), Buffer.from(id, 'hex'));
			const agreed = tx
				.keys(conversionAttemptKey(''))
				.filter((key) => ATTEMPT.test(key))
				.map((key) => parsed<ConversionAttemptRecord>(tx.get(key))!)
				.filter(({ state }) => state !== 'signed' && state !== 'abandoned');
			this.rows.set(ENDED, JSON.stringify(agreed.map((each) => each.attempt)));
			this.rows.delete(STOPPED);
		});
	}

	/** The store of the host, which counts each trade in the write that makes it. */
	counted(): lightning.LightningStore {
		return {
			transaction: (operation) =>
				this.store.transaction((tx) =>
					operation({
						get: (key) => tx.get(key),
						keys: (prefix) => tx.keys(prefix),
						remove: (key) => tx.remove(key),
						put: (key, value) => {
							if (key.startsWith(QUOTES)) this.quote(tx.get(key), value);
							else if (ATTEMPT.test(key)) this.attempt(tx, key, value);
							else if (key.startsWith(REVERTS)) this.revert(tx, key, value);
							tx.put(key, value);
						}
					})
				)
		};
	}

	private quote(raw: string | undefined, value: string): void {
		const quote = JSON.parse(value) as lightning.StoredQuote;
		if (quote.origin !== 'local') return;
		const before = new Map(
			parsed<lightning.StoredQuote>(raw)?.reservations.map((each) => [
				each.circuit,
				each.state
			])
		);
		if (
			raw === undefined ||
			quote.reservations.some(({ circuit }) => !before.has(circuit))
		)
			this.refuseStopped();
		const units = quote.reservations
			.filter(
				({ circuit, state }) =>
					state === 'settled' && before.get(circuit) !== 'settled'
			)
			.reduce((sum, { assetAmount }) => sum + BigInt(assetAmount), 0n);
		if (!units) return;
		this.change(({ paid }) => {
			const { assetId, direction } = tradeOf(quote);
			const each = (paid[assetId] ??= { out: '0', in: '0' });
			each[direction] = String(BigInt(each[direction]) + units);
			return true;
		});
	}

	private attempt(
		tx: lightning.LightningStoreTransaction,
		key: string,
		value: string
	): void {
		const record = JSON.parse(value) as ConversionAttemptRecord;
		const before = parsed<ConversionAttemptRecord>(tx.get(key))?.state;
		const { state, role, peer, reference, attempt } = record;
		if (role !== 'giver' || state === before) return;
		if (state === 'verified') {
			this.refuseStopped();
			// The host asks whether a switch used its quote, not whether it ended.
			const quote = parsed<lightning.StoredQuote>(
				tx.get(quoteKey(peer, reference!))
			);
			if (quote?.spent) throw new Error('The quote of the switch has ended');
		} else if (state === 'signed') {
			this.refuseStopped();
			if (this.rows.get(ENDED)?.includes(attempt))
				throw new Error('The switch was agreed before the stop');
			// Past this time the quote holds no room under the limits.
			const { expiresAt } = termsOf(tx, attempt).agreement;
			if (Number(expiresAt) * 1000 <= this.now())
				throw new Error('The quote of the switch ran out while it was signed');
			this.count(tx, record);
		} else if (state === 'abandoned') this.uncount(attempt);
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

const tradeOf = (
	quote: lightning.StoredQuote
): { assetId: string; direction: Direction } => {
	const request = rfq.decodeRequest(Buffer.from(quote.request, 'hex'));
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
