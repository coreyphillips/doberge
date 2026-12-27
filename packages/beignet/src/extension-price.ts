import type { rfq } from 'ts-tap';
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

/** Why an asset has no price that counts, and since when. */
export interface PriceGap {
	reason: 'PRICE_MISSING' | 'PRICE_STALE';
	since: number;
}

interface Kept extends AssetPrice {
	point: rfq.FixedPoint;
	/** How old it was when it came, and the steady clock then. */
	age: number;
	came: number;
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

/** The app's prices of the assets a primary offers, kept for as long as they count. */
export class Prices {
	private readonly kept = new Map<string, Kept>();
	private readonly gaps = new Map<string, PriceGap>();
	private readonly asking = new Set<string>();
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
	/** Forgets the assets that are not offered any more. */
	drop(): void {
		const assets = this.given.assets();
		for (const known of [...this.kept.keys(), ...this.gaps.keys()])
			if (!assets.includes(known)) {
				this.kept.delete(known);
				this.gaps.delete(known);
			}
	}
	stop(): void {
		this.stopped = true;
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
		const steady = kept.age + performance.now() - kept.came;
		if (Math.max(now - kept.time, steady) > PRICE_MOST_MS) {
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
			this.asking.add(assetId);
			try {
				const price = await within(
					(async (): Promise<unknown> => source(assetId))(),
					ANSWER_MS,
					'late'
				);
				if (price === 'late') throw new Error('price() did not answer in time');
				if (!this.stopped) this.take(assetId, price);
			} catch (error) {
				fault(error);
			} finally {
				this.asking.delete(assetId);
			}
		}
		if (!this.stopped && this.given.assets().includes(assetId))
			this.check(assetId);
	}
	private take(assetId: string, price: unknown): void {
		if (!this.given.assets().includes(assetId)) return;
		const now = this.given.now();
		const { rate, time } = (price ?? {}) as Partial<AssetPrice>;
		const point = pricePoint(rate);
		if (!point || !Number.isFinite(time)) {
			this.kept.delete(assetId);
			return;
		}
		const kept = this.kept.get(assetId);
		if (kept?.time === time) {
			// Read when the kept one was, so it is as old as that is.
			this.kept.set(assetId, { ...kept!, rate: rate!, point });
			return;
		}
		if (kept && kept.time > time! && kept.time <= now) return;
		this.kept.set(assetId, {
			rate: rate!,
			time: time!,
			point,
			// One that lies ahead counts from its time on, and gets old from now on.
			age: Math.max(now - time!, 0),
			came: performance.now()
		});
	}
}
