import { AssetRefusal, type AssetExtensionCode } from './extension-codes';
import type { ActHistory, AssetAct, KeptAct } from './extension-history';
import { within } from './extension-pass';
import type { ExtensionCore } from './extension-types';
import type { AssetLightningService } from './lightning-service';

/** The host, once it has started. */
export const serviceOf = (core: ExtensionCore): AssetLightningService => {
	const service = core.service();
	if (!service) throw new AssetRefusal('ASSETS_STARTING');
	return service;
};

/** How long a quote is waited for, whoever it is that does not answer. */
const QUOTE_MS = 9_000;

/** What a caller was told of an act that has not begun. A restart ends every quote. */
export class Quotes<Quote extends { quoteId: string; expiresAt: number }> {
	private readonly given = new Map<string, Quote>();

	constructor(
		private readonly now: () => number,
		private readonly history: ActHistory
	) {}

	/** What the asker is told: the quote, and what time it is here. `late` says who did not answer. */
	async give(
		asked: Promise<Quote>,
		late: AssetExtensionCode = 'PEER_UNREACHABLE'
	): Promise<Quote & { now: number }> {
		const quote = await within(asked, QUOTE_MS, undefined);
		if (!quote) throw new AssetRefusal(late);
		for (const { quoteId, expiresAt } of this.given.values())
			if (expiresAt <= this.now()) this.given.delete(quoteId);
		this.given.set(quote.quoteId, quote);
		return { ...quote, now: this.now() };
	}

	/** Refuses one that has run out, and one that nobody was given since the start. */
	take(quoteId: string): Quote {
		const quote = this.given.get(quoteId);
		if (!quote) throw this.history.none('QUOTE_EXPIRED');
		if (quote.expiresAt <= this.now()) throw new AssetRefusal('QUOTE_EXPIRED');
		return quote;
	}
}

/** The act that a request has begun before: by its quote, or by the key of the request. */
export const begunBy = <Act extends KeptAct<AssetAct, { key?: string }>>(
	acts: readonly Act[],
	quoteId: string,
	key?: string
): Act | undefined =>
	acts.find(({ row }) => row.id === quoteId) ??
	(key === undefined ? undefined : acts.find(({ own }) => own.key === key));
