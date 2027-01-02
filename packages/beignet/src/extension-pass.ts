import {
	codeFor,
	isFenced,
	isNotYet,
	type AssetExtensionCode
} from './extension-codes';
import type { ExtensionCore } from './extension-types';
import type { IAssetNode, IPaymentInfo } from './lightning-engine';

/** How long a pass is waited for when the daemon stops. The engine waits 5 seconds. */
const STOP_MS = 4_000;
/** How soon the next pass is while something is open or failing, and no block comes. */
const AGAIN_MS = 60_000;

/** What `work` answers, or `late` once `ms` have passed. */
export const within = async <T, L>(
	work: T | Promise<T>,
	ms: number,
	late: L
): Promise<T | L> => {
	let limit: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<L>((resolve) => {
				limit = setTimeout(() => resolve(late), ms);
			})
		]);
	} finally {
		clearTimeout(limit);
	}
};

/** One look at one thing the wallet has under way. */
export interface PassStep {
	name: string;
	/** Left out of the later passes once it worked and left nothing open. */
	once?: true;
	/** Answers true while something is still open, such as a wait for a confirmation. */
	run(): unknown;
}

/** Whether what a flow looked after is still open. The first real fault among it is thrown. */
export const waits = (results: readonly { error?: unknown }[]): boolean => {
	const errors = results
		.map(({ error }) => error)
		.filter((error) => error !== undefined);
	const fault = errors.find((error) => !isNotYet(error));
	if (fault !== undefined) throw fault;
	return errors.length > 0;
};

/** A step that failed and has not worked since. */
export interface FailingStep {
	step: string;
	code: AssetExtensionCode;
	/** Milliseconds since the Unix epoch. */
	since: number;
}

/**
 * Asks for a pass at each block, when an ordinary channel emits `channel:ready`,
 * and when the primary comes or goes. Channels that can switch do not emit
 * `channel:ready` and advance on `block:processed` instead. Answers what ends that.
 */
export const followed = (
	node: IAssetNode,
	core: Pick<ExtensionCore, 'ask' | 'primaryPeer' | 'lookSwap'>
): (() => void) => {
	const onNews = (): void => core.ask();
	const onPayment = (record: IPaymentInfo): void => {
		if (record?.itself && record.paymentHash)
			core.lookSwap?.(record.paymentHash.toString('hex'));
		core.ask();
	};
	const onPeer = async (peer: unknown): Promise<void> => {
		if (peer === (await core.primaryPeer())) core.ask();
	};
	const onLink = (peer: unknown): void => void onPeer(peer);
	node.on('block:processed', onNews);
	node.on('channel:ready', onNews);
	node.on('payment:itself', onPayment);
	node.on('payment:failed', onPayment);
	node.on('peer:connect', onLink);
	node.on('peer:disconnect', onLink);
	return (): void => {
		node.off('block:processed', onNews);
		node.off('channel:ready', onNews);
		node.off('payment:itself', onPayment);
		node.off('payment:failed', onPayment);
		node.off('peer:connect', onLink);
		node.off('peer:disconnect', onLink);
	};
};

export interface PassReport {
	now(): number;
	/** A step that worked before, or never ran, failed. */
	failed(failing: FailingStep, error: unknown): void;
	/** A step that failed works again. */
	mended(step: string): void;
	/** Every step had its turn. */
	ended(): void;
}

/**
 * Runs the steps in order, one at a time and one pass at a time. A step that
 * fails is told once, until it works again, and the next one runs all the
 * same.
 */
export class Pass {
	private readonly failures = new Map<string, FailingStep>();
	private readonly over = new Set<PassStep>();
	private running?: Promise<void>;
	private again = false;
	private stopped = false;
	private timer?: ReturnType<typeof setTimeout>;

	constructor(
		private readonly steps: readonly PassStep[],
		private readonly report: PassReport
	) {}

	/** Runs a pass, or one more after the one that runs, however often it is asked for. */
	ask(): void {
		if (this.stopped) return;
		this.again = true;
		this.running ??= this.passes();
	}

	failing(): FailingStep[] {
		return [...this.failures.values()].map((each) => ({ ...each }));
	}

	/** No step begins from here on. Settles once the one that runs has ended, or after `limitMs`. */
	async stop(limitMs = STOP_MS): Promise<void> {
		this.stopped = true;
		clearTimeout(this.timer);
		await within(this.running, limitMs, undefined);
	}

	private async passes(): Promise<void> {
		// Not before ask() has returned: a step may ask for a pass too.
		await undefined;
		clearTimeout(this.timer);
		let open = false;
		try {
			while (this.again && !this.stopped) {
				this.again = false;
				// Until every step had its turn there is something left to look at.
				open = true;
				let left = false;
				for (const step of this.steps) {
					if (this.over.has(step)) continue;
					if (await this.run(step)) left = true;
					if (this.stopped) return;
				}
				open = left;
				this.report.ended();
			}
		} finally {
			// Whatever a report threw, such as an app's clock: it ends this pass alone.
			this.running = undefined;
			if (open && !this.stopped) {
				this.timer = setTimeout(() => this.ask(), AGAIN_MS);
				// A process that has nothing else to do may end.
				(this.timer as { unref?: () => void }).unref?.();
			}
		}
	}

	/** Whether the step has to be run again soon: it failed, or left something open. */
	private async run(step: PassStep): Promise<boolean> {
		try {
			const open = (await step.run()) === true;
			if (step.once && !open) this.over.add(step);
			if (this.failures.delete(step.name)) this.report.mended(step.name);
			return open;
		} catch (error) {
			// A database that is taken away is no fault of the step's.
			if (this.stopped || isFenced(error)) return true;
			const code = codeFor(error);
			const known = this.failures.get(step.name);
			if (known) known.code = code;
			else {
				const failing = { step: step.name, code, since: this.report.now() };
				this.failures.set(step.name, failing);
				this.report.failed({ ...failing }, error);
			}
			return true;
		}
	}
}
