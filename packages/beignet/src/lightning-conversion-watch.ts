import type { lightning } from 'doberge';
import { listedClosed } from './lightning-conversion-closed';
import type { AssetConversionStatusView } from './lightning-conversion-start';
import { conversionInProgress } from './lightning-dual-conversion';
import {
	conversionToldKey,
	putToldConversion,
	readToldConversion
} from './lightning-dual-conversion-store';
import type { ConversionChannelInfo } from './lightning-engine';

/*
 * Says each change of a conversion once. The engine has no event for one, so
 * this looks: at each block over the listing `resume()` reads anyway, and
 * between blocks at the channels of the `told/` rows alone, each by the
 * node's read of that one row. A row is written when this side agrees to a
 * conversion and goes with its last change, so a node that converts nothing
 * has nothing to look at. That of a channel that closed stays: a node that
 * started again names a peer's close only once it has read it from the chain
 * again, and lists the conversion as before until then.
 */

const TOLD = conversionToldKey('');
/**
 * When to look after the engine called a conversion member of the host, or a
 * peer connected, in ms: it writes a state after its call has returned, by
 * the peer's next message.
 */
const LOOKS = [0, 1_000, 2_000, 4_000, 8_000, 16_000, 32_000];
/** The states a message of the peer ends. */
const MOVING: readonly string[] = ['pending', 'released', 'funded'];

/** What an event says of a conversion. */
export type AssetConversionChange = Pick<
	AssetConversionStatusView,
	'channelId' | 'state' | 'held' | 'close'
> &
	Required<Pick<AssetConversionStatusView, 'attempt' | 'direction'>>;

/** Whether there is no more to say of the conversion, but for a new hold. */
const over = (
	row: ConversionChannelInfo,
	view: AssetConversionStatusView
): boolean => {
	if (view.close) return view.close !== 'open';
	return (
		listedClosed(row) ||
		(!view.held && !MOVING.includes(view.state) && view.state !== 'cancelled')
	);
};

export class ConversionWatch {
	private timer?: ReturnType<typeof setTimeout>;
	private looks = LOOKS.length;
	private stopped = false;

	constructor(
		private readonly store: lightning.LightningStore,
		/** One row of the node's listing. */
		private readonly read: (
			channelId: Buffer
		) => ConversionChannelInfo | undefined,
		/** The conversion this side agreed to, of the channel of `row`. */
		private readonly status: (
			row: ConversionChannelInfo
		) => AssetConversionStatusView | undefined,
		private readonly tell: (change: AssetConversionChange) => void,
		private readonly onError: (error: unknown) => void
	) {}

	/** Something moved: looks in the next turn, then at growing intervals for a minute. */
	moved(): void {
		// The first look of an earlier call is still ahead.
		if (this.stopped || (this.timer && this.looks === 1)) return;
		clearTimeout(this.timer);
		this.looks = 0;
		this.next();
	}

	/**
	 * One look at a listing just read: each channel a row names, and each
	 * whose conversion runs or holds it with no row yet, as an earlier
	 * version or the reorganisation of a finished one leaves it.
	 */
	listed(rows: readonly ConversionChannelInfo[]): void {
		const told = new Set(this.told());
		for (const row of rows)
			if (
				told.has(row.channelId.toString('hex')) ||
				conversionInProgress(row.conversion) ||
				row.conversion?.state === 'cancelled'
			)
				this.look(row);
	}

	stop(): void {
		this.stopped = true;
		clearTimeout(this.timer);
		this.timer = undefined;
	}

	private next(): void {
		this.timer = undefined;
		const wait = LOOKS[this.looks];
		if (wait === undefined) return;
		this.looks++;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			if (
				this.told(true).filter((id) => this.lookAt(id)).length &&
				!this.stopped
			)
				this.next();
		}, wait);
		this.timer.unref?.();
	}

	/** The channels with a row, or only those that are not over. */
	private told(running = false): string[] {
		try {
			return this.store.transaction((tx) =>
				tx
					.keys(TOLD)
					.map((key) => key.slice(TOLD.length))
					.filter((id) => !running || !readToldConversion(tx, id)?.over)
			);
		} catch (error) {
			this.onError(error);
			return [];
		}
	}

	private lookAt(id: string): boolean {
		try {
			const row = this.read(Buffer.from(id, 'hex'));
			if (row) return this.look(row);
			// The node has no such channel any more.
			this.store.transaction((tx) => tx.remove(conversionToldKey(id)));
		} catch (error) {
			this.onError(error);
		}
		return false;
	}

	/**
	 * Says what is new of one channel, stored before it is said, so it is
	 * never said twice. Gives whether a message may move it on.
	 */
	private look(row: ConversionChannelInfo): boolean {
		const id = row.channelId.toString('hex');
		try {
			const view = this.status(row);
			// Only what this side agreed to: not a start that was refused, and
			// not a status that does not read now.
			if (!view?.host || !view.attempt || !view.direction) return false;
			const { state, held, close, direction } = view;
			const attempt = view.attempt.toString('hex');
			const news = this.store.transaction((tx) => {
				const said = readToldConversion(tx, id);
				const ended = over(row, view);
				// One that was over before any row named it is no news.
				if (ended && !said) return false;
				const ours = said?.attempt === attempt;
				const closed = listedClosed(row);
				const known = ours && said.state === state;
				// The close was told, and the node has not read it again yet. One
				// that was open can be gone, and the conversion go on.
				if (!closed && ((ours && said.over) || (known && said.close)))
					return false;
				const same = known && said.held === held && said.close === close;
				if (ended && !closed) tx.remove(conversionToldKey(id));
				else if (!same)
					putToldConversion(tx, id, {
						attempt,
						state,
						...(held && { held }),
						...(close && { close }),
						...(ended && { over: true })
					});
				return !same;
			});
			if (news)
				this.tell({
					channelId: view.channelId,
					attempt: view.attempt,
					direction,
					state,
					...(held && { held }),
					...(close && { close })
				});
			return MOVING.includes(state) && !close;
		} catch (error) {
			this.onError(error);
			return false;
		}
	}
}
