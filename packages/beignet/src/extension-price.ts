import type { rfq } from 'doberge';
import { AssetRefusal } from './extension-codes';
import { within } from './extension-pass';

/** What an asset trades at, as the app read it. */
export interface AssetPrice {
	/** The asset's smallest units for one bitcoin. */
	rate: number;
	/** When it was read, in milliseconds since the Unix epoch. */
	time: number;
}
/** The app's own prices: null for an asset that has none now. */
export type AssetPriceSource = (
	assetId: string
) => AssetPrice | null | undefined | Promise<AssetPrice | null | undefined>;

/** No quote is given on an older price. */
export const PRICE_MOST_MS = 120_000;
/** How long the app may take to answer. */
const ANSWER_MS = 10_000;
/** How many prices of an asset are known when they come again: a day of them. */
const KNOWN = 2_880;

/** Why an asset has no price that counts, and since when. */
export interface PriceGap {
	reason: 'PRICE_MISSING' | 'PRICE_STALE';
	since: number;
}

interface Kept extends AssetPrice {
	point: rfq.FixedPoint;
	/** When it was read, by the steady clock, or when it came if that lay ahead. */
	read: number;
}

/** The digits a number is sure of, and the finest scale the host prices at. */
const DIGITS = 15;
const FINEST = 18;
/** The rate as the host takes it. Undefined for what is no positive number. */
export const pricePoint = (rate: unknown): rfq.FixedPoint | undefined => {
	if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0)
		return undefined;
	const [digits, exponent] = rate.toExponential(DIGITS).split('e');
	const whole = BigInt(digits.replace('.', ''));
	const scale = DIGITS - Number(exponent);
	if (scale < 0)
		return { coefficient: whole * 10n ** BigInt(-scale), scale: 0 };
	if (scale <= FINEST) return { coefficient: whole, scale };
	const coefficient = whole / 10n ** BigInt(scale - FINEST);
	return coefficient ? { coefficient, scale: FINEST } : undefined;
};

/**
 * The app's prices of the assets a primary offers. How old each one is stays
 * known, whatever comes after it: the app may give it again, by a clock that
 * was set back.
 */
export class Prices {
	private readonly kept = new Map<string, Kept>();
	/** By asset and time: when each price was read, by the steady clock. */
	private readonly known = new Map<string, Map<number, number>>();
	private readonly gaps = new Map<string, PriceGap>();
	/** By asset: the question that the app has not answered yet. */
	private readonly asking = new Map<string, symbol>();
	private stopped = false;

	constructor(
		private readonly given: {
			source?: AssetPriceSource;
			now(): number;
			/** The assets that are offered. */
			assets(): readonly string[];
			/** A price went missing, or is back. */
			changed(): void;
			fault(error: unknown): void;
		}
	) {}

	/** Asks for the price of every asset that is offered. Settles once each was answered, or was late. */
	async ask(): Promise<void> {
		await Promise.all(this.given.assets().map((each) => this.askFor(each)));
	}
	stop(): void {
		this.stopped = true;
	}
	/** No price counts from here on but one the app is asked for anew, except for the assets in `stay`. */
	forget(stay: readonly string[] = []): void {
		for (const assetId of [...this.kept.keys(), ...this.asking.keys()])
			if (!stay.includes(assetId)) {
				this.kept.delete(assetId);
				this.asking.delete(assetId);
			}
	}

	/** The rate to quote by. Throws while there is none that counts. */
	rate(assetId: string): rfq.FixedPoint {
		const gap = this.check(assetId);
		if (gap) throw new AssetRefusal(gap.reason);
		return this.kept.get(assetId)!.point;
	}
	/** The last price the app gave, also once it is too old to quote by. */
	last(assetId: string): (AssetPrice & { point: rfq.FixedPoint }) | undefined {
		return this.kept.get(assetId);
	}
	gap(assetId: string): PriceGap | undefined {
		const kept = this.kept.get(assetId);
		const now = this.given.now();
		const known = this.gaps.get(assetId);
		if (!kept || now < kept.time) {
			if (known?.reason === 'PRICE_MISSING') return known;
			return this.gapFrom(assetId, 'PRICE_MISSING', known?.since ?? now);
		}
		// The clock of the app can be set back, which makes no price younger.
		const age = Math.max(now - kept.time, performance.now() - kept.read);
		if (age > PRICE_MOST_MS) {
			if (known?.reason === 'PRICE_STALE') return known;
			const over = Math.min(now, kept.time + PRICE_MOST_MS);
			return this.gapFrom(assetId, 'PRICE_STALE', known?.since ?? over);
		}
		this.gaps.delete(assetId);
		return undefined;
	}

	private gapFrom(
		assetId: string,
		reason: PriceGap['reason'],
		since: number
	): PriceGap {
		const gap = { reason, since };
		this.gaps.set(assetId, gap);
		return gap;
	}
	/** `gap`, and tells when it is another than the last look found. */
	private check(assetId: string): PriceGap | undefined {
		const before = this.gaps.get(assetId)?.reason;
		const gap = this.gap(assetId);
		if (gap?.reason !== before) this.given.changed();
		return gap;
	}
	private async askFor(assetId: string): Promise<void> {
		const { source, fault } = this.given;
		if (source && !this.asking.has(assetId)) {
			const question = Symbol(assetId);
			const isOpen = (): boolean => this.asking.get(assetId) === question;
			this.asking.set(assetId, question);
			try {
				const answer = await within(
					(async (): Promise<unknown> => source(assetId))(),
					ANSWER_MS,
					'late'
				);
				if (answer === 'late')
					throw new Error('price() did not answer in time');
				const price = this.priceOf(assetId, answer);
				if (!this.stopped && isOpen()) this.take(assetId, price);
			} catch (error) {
				fault(error);
			} finally {
				if (isOpen()) this.asking.delete(assetId);
			}
		}
		if (!this.stopped && this.given.assets().includes(assetId))
			this.check(assetId);
	}
	private priceOf(assetId: string, answer: unknown): Kept | undefined {
		const { rate, time } = (answer ?? {}) as Partial<AssetPrice>;
		const point = pricePoint(rate);
		if (!point || !Number.isFinite(time)) return undefined;
		const known = this.known.get(assetId) ?? new Map<number, number>();
		this.known.set(assetId, known);
		// One that lies ahead counts from its time on, and gets old from now on.
		const age = Math.max(this.given.now() - time!, 0);
		const read = known.get(time!) ?? performance.now() - age;
		known.set(time!, read);
		if (known.size > KNOWN) known.delete(known.keys().next().value!);
		return { rate: rate!, time: time!, point, read };
	}
	private take(assetId: string, price: Kept | undefined): void {
		const last = this.kept.get(assetId);
		if (!price) this.kept.delete(assetId);
		else if (!last || last.time <= price.time || last.time > this.given.now())
			this.kept.set(assetId, price);
	}
}
