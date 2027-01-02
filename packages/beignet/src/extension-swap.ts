import { rfq } from 'doberge';
import { carrierMsat } from './lightning-carrier';
import {
	ASSET_EXTENSION_CODES,
	AssetRefusal,
	type AssetExtensionCode
} from './extension-codes';
import type { KeptAct, SwapAct } from './extension-history';
import { idOf, satsOf, unitOf, unitsOf } from './extension-params';
import { within } from './extension-pass';
import { Quotes, serviceOf } from './extension-quotes';
import {
	assetIn,
	everyChannel,
	stateOf,
	type Channel
} from './extension-reads';
import type {
	ExtensionCore,
	ExtensionPart,
	ExtensionRequest
} from './extension-types';
import { connection } from './extension-wait';
import {
	engineApi,
	native,
	refusedUnsent,
	type IAssetNode,
	type IAssetRoute,
	type IPaymentInfo
} from './lightning-engine';
import {
	ASSET_FORWARD_MIN_CLTV_DELTA,
	ASSET_HINT_DEFAULT_TERMS,
	type AssetForwardingTerms
} from './lightning-payments';
import type { AssetLightningService } from './lightning-service';

/** `POST /swap/quote`: what a swap between bitcoin and an asset, or two assets, takes and delivers. */
export interface AssetExtensionSwapQuote {
	quoteId: string;
	from: string;
	to: string;
	/** Amount leaving: satoshis as a number for bitcoin, base units as text for an asset. */
	gives: number | string;
	/** Amount arriving: satoshis as a number for bitcoin, base units as text for an asset. */
	gets: number | string;
	/** Routing fee charged by the primary, rounded up to whole satoshis. */
	feeSats: number;
	/** Effective swap rate as a decimal string. */
	rate: string;
	/** Expiry of the quote, in milliseconds. */
	expiresAt: number;
	/** The wallet's own time when it answered: the clock of an app may be off. */
	now: number;
}

/** `POST /swap` and `GET /swap`: a swap paid to this wallet itself through its primary. */
export interface AssetExtensionSwap extends Omit<
	SwapAct,
	'kind' | 'updatedAt' | 'assetId' | 'txid'
> {
	/** The wallet's own time when it answered: the clock of an app may be off. */
	now: number;
}

interface SwapOwn {
	key?: string;
}
type Swap = KeptAct<SwapAct, SwapOwn>;

interface StoredSwapQuote {
	quoteId: string;
	from: string;
	to: string;
	gives: number | string;
	gets: number | string;
	feeSats: number;
	rate: string;
	expiresAt: number;
	peer: string;
	fromChannelId: string;

	hop0Scid: string;
	hop1Scid: string;
	routedMsat: bigint;
	inMsat: bigint;
	feeMsat: bigint;
	hop2CltvDelta: number;
	payQuoteId?: string;
	recvQuoteId?: string;
}

const BTC_MSAT = 100_000_000_000n;
const QUOTE_SECONDS = 60;
const PRICE_MS = 60_000;
const FINAL_CLTV_PADDING = 6;
const END_MS = 8_000;
const POLL_MS = 50;
const DEFAULT_BITCOIN_MIN_FINAL_CLTV = 18;
const DEFAULT_ASSET_MIN_FINAL_CLTV = 40;

const { PaymentStatus } = native.node;

const hex = (bytes: Buffer): string => bytes.toString('hex');
const unhex = (value: string): Buffer => Buffer.from(value, 'hex');
const satsUp = (msat: bigint): number => Number((msat + 999n) / 1000n);

const forwardFeeMsat = (
	amountMsat: bigint,
	base: number,
	ppm: number
): bigint => BigInt(base) + (amountMsat * BigInt(ppm)) / 1_000_000n;

/** Largest `inMsat >= 1n` such that `inMsat + forwardFeeMsat(inMsat, base, ppm) <= availMsat`. */
const maxInAfterFee = (
	availMsat: bigint,
	base: number,
	ppm: number
): bigint => {
	if (availMsat <= BigInt(base)) throw new AssetRefusal('RATE_TOO_COARSE');
	let inMsat =
		((availMsat - BigInt(base)) * 1_000_000n) / (1_000_000n + BigInt(ppm));
	while (inMsat + 1n + forwardFeeMsat(inMsat + 1n, base, ppm) <= availMsat)
		inMsat++;
	while (inMsat > 0n && inMsat + forwardFeeMsat(inMsat, base, ppm) > availMsat)
		inMsat--;
	if (inMsat <= 0n) throw new AssetRefusal('RATE_TOO_COARSE');
	return inMsat;
};

/** Floor of `msat * rate.coefficient / (BTC_MSAT * 10^rate.scale)`. */
const unitsFromMsatFloor = (msat: bigint, rate: rfq.FixedPoint): bigint =>
	(msat * rate.coefficient) / (BTC_MSAT * 10n ** BigInt(rate.scale));

/** Format a FixedPoint rate cleanly as a decimal string. */
const formatRate = ({ coefficient, scale }: rfq.FixedPoint): string => {
	if (scale <= 0) return coefficient.toString();
	const raw = coefficient.toString().padStart(scale + 1, '0');
	const head = raw.slice(0, -scale);
	const tail = raw.slice(-scale).replace(/0+$/, '');
	return tail ? `${head}.${tail}` : head;
};

const formatCrossRate = (
	fromRate: rfq.FixedPoint,
	toRate: rfq.FixedPoint
): string => {
	// Keep at least six significant digits when six places would show zero.
	const num = toRate.coefficient * 10n ** BigInt(fromRate.scale);
	const den = fromRate.coefficient * 10n ** BigInt(toRate.scale);
	if (den <= 0n || num <= 0n) throw new AssetRefusal('RATE_TOO_COARSE');
	const scale =
		num * 1_000_000n < den
			? 6 + den.toString().length - num.toString().length
			: 6;
	return formatRate({ coefficient: (num * 10n ** BigInt(scale)) / den, scale });
};

/** Short channel ID that the peer recognizes for an inbound ordinary hop (BOLT 2). */
const inboundOrdinaryScid = (state: Record<string, unknown>): Buffer | null =>
	(state.remoteScidAlias as Buffer | null | undefined) ??
	(state.shortChannelId as Buffer | null | undefined) ??
	(state.scidAlias as Buffer | null | undefined) ??
	null;

/** Short channel ID that this node uses to dispatch an outbound ordinary hop. */
const outboundOrdinaryScid = (state: Record<string, unknown>): Buffer | null =>
	(state.shortChannelId as Buffer | null | undefined) ??
	(state.scidAlias as Buffer | null | undefined) ??
	(state.remoteScidAlias as Buffer | null | undefined) ??
	null;

const ordinaryState = (
	node: IAssetNode,
	channel: Channel
): Record<string, unknown> =>
	(node.getRawChannel(channel.row.channelId)?.getFullState() ?? {}) as Record<
		string,
		unknown
	>;

const ordinaryOutboundMsat = (node: IAssetNode, channel: Channel): bigint => {
	const fromRow = (channel.row as { spendableOutboundMsat?: bigint })
		.spendableOutboundMsat;
	if (typeof fromRow === 'bigint') return fromRow;
	const raw = node.getRawChannel(channel.row.channelId) as
		{ getSpendableOutboundMsat?(): bigint } | undefined;
	if (typeof raw?.getSpendableOutboundMsat === 'function')
		return raw.getSpendableOutboundMsat();
	return channel.row.localBalanceMsat ?? 0n;
};

const ordinaryInboundMsat = (node: IAssetNode, channel: Channel): bigint => {
	const state = ordinaryState(node, channel);
	const remote =
		(state.remoteBalanceMsat as bigint | undefined) ??
		channel.row.remoteBalanceMsat ??
		0n;
	const localConfig = state.localConfig as
		| {
				channelReserveSatoshis?: bigint;
				maxHtlcValueInFlightMsat?: bigint;
		  }
		| undefined;
	const reserveMsat = (localConfig?.channelReserveSatoshis ?? 0n) * 1000n;
	const usable = remote > reserveMsat ? remote - reserveMsat : 0n;
	const cap = localConfig?.maxHtlcValueInFlightMsat;
	return cap !== undefined && cap < usable ? cap : usable;
};

const hintScidOf = (quoteId: Buffer): Buffer => {
	const out = Buffer.alloc(8);
	out.writeBigUInt64BE(rfq.quoteIdToScid(quoteId));
	return out;
};

const mapFailure = (
	record: IPaymentInfo | undefined,
	paymentHash: string
): { reason: AssetExtensionCode; message: string } => {
	const itself = record?.itself;
	if (!record || !itself)
		return {
			reason: 'SWAP_NOT_SENT',
			message: ASSET_EXTENSION_CODES.SWAP_NOT_SENT.message
		};
	if (itself.in?.lost)
		return {
			reason: 'SWAP_LOST',
			message: ASSET_EXTENSION_CODES.SWAP_LOST.message
		};
	if (itself.failed === 'out') {
		const extra = record.failureReason ? ` (${record.failureReason})` : '';
		return {
			reason: 'SWAP_NOT_SENT',
			message: `Nothing was sent${extra}.`
		};
	}
	if (itself.failed === 'in') {
		const code = record.failureCode;
		if (code === 0x1007 && record.failureSourceIndex === 0)
			return {
				reason: 'SWAP_DECLINED',
				message: ASSET_EXTENSION_CODES.SWAP_DECLINED.message
			};
		if (code === 0x400f && record.failureSourceIndex === 1)
			return {
				reason: 'SWAP_REJECTED',
				message: ASSET_EXTENSION_CODES.SWAP_REJECTED.message
			};
		const hexCode = typeof code === 'number' ? ` (0x${code.toString(16)})` : '';
		return {
			reason: 'SWAP_FAILED',
			message: `The swap failed before it finished${hexCode}, so nothing moved.`
		};
	}
	if (itself.in)
		return {
			reason: 'SWAP_FAILED',
			message: 'The swap failed. Check the payment record for both sides.'
		};
	return {
		reason: 'SWAP_TAKEN_UNPAID',
		message: `The other side took it and sent nothing back (payment hash ${paymentHash}).`
	};
};

const answerOf = (
	{ settings }: ExtensionCore,
	{ row }: Swap
): AssetExtensionSwap => {
	const {
		kind: _kind,
		updatedAt: _updatedAt,
		assetId: _assetId,
		txid: _txid,
		...rest
	} = row;
	return { ...rest, now: settings.now() };
};

/** Swapping between bitcoin and an asset, or between two assets, through the primary over `toItself`. */
class Swaps {
	private readonly quotes: Quotes<StoredSwapQuote>;
	/** Active in-flight starts so `look()` does not prematurely mark a swap unsent before `sendPaymentToRoute` returns. */
	private readonly leaving = new Set<Swap>();
	/** An invoice may take a turn to create. Concurrent calls join the first one by either identifier. */
	private readonly starting = new Map<string, Promise<AssetExtensionSwap>>();
	private over = false;

	constructor(private readonly core: ExtensionCore) {
		this.quotes = new Quotes(core.settings.now, core.history);
	}

	stop(): void {
		this.over = true;
	}

	// Completed swaps remain in history. Index the records once and keep
	// only pending swaps in the work list for each pass.
	private indexed = false;
	private readonly byHash = new Map<string, Swap>();
	private readonly byId = new Map<string, Swap>();
	private readonly byKey = new Map<string, Swap>();
	private readonly pending = new Set<Swap>();

	private remember(act: Swap): void {
		this.byHash.set(act.row.paymentHash, act);
		this.byId.set(act.row.id, act);
		if (act.own?.key !== undefined) this.byKey.set(act.own.key, act);
		if (act.open) this.pending.add(act);
	}
	private index(): void {
		if (this.indexed) return;
		for (const act of this.core.history.of<'swap', SwapOwn>('swap').reverse())
			this.remember(act);
		this.indexed = true;
	}
	lookSwap(hash: string): SwapAct | undefined {
		this.index();
		const act = this.byHash.get(hash);
		const node = this.core.node();
		if (act && node) this.reconcile(node, act);
		return act?.row;
	}
	lookAll(): boolean {
		const node = this.core.node();
		if (!node) return false;
		this.index();
		for (const act of this.pending) this.reconcile(node, act);
		return this.pending.size > 0;
	}

	/** `POST /swap/quote` */
	async quote({ body }: ExtensionRequest): Promise<AssetExtensionSwapQuote> {
		this.requireSurface();
		const from = unitOf(body.from);
		const to = unitOf(body.to);
		if (from === to)
			throw new AssetRefusal(
				'INVALID_PARAMS',
				'from and to must be different units'
			);
		const hasGives = body.gives !== undefined;
		const hasGets = body.gets !== undefined;
		if (hasGives === hasGets)
			throw new AssetRefusal(
				'INVALID_PARAMS',
				'provide exactly one of gives or gets'
			);
		const givenAmount = hasGives
			? from === 'bitcoin'
				? BigInt(satsOf('gives', body.gives))
				: unitsOf('gives', body.gives)
			: to === 'bitcoin'
				? BigInt(satsOf('gets', body.gets))
				: unitsOf('gets', body.gets);
		const stored = await this.quotes.give(
			this.ask(from, to, hasGives ? 'gives' : 'gets', givenAmount)
		);
		return {
			quoteId: stored.quoteId,
			from: stored.from,
			to: stored.to,
			gives: stored.gives,
			gets: stored.gets,
			feeSats: stored.feeSats,
			rate: stored.rate,
			expiresAt: stored.expiresAt,
			now: stored.now
		};
	}

	/** `POST /swap` (`idempotent: true`) */
	async start({
		body,
		idempotencyKey
	}: ExtensionRequest): Promise<AssetExtensionSwap> {
		this.requireSurface();
		const quoteId = idOf('quoteId', body.quoteId);
		this.index();
		const known =
			this.byId.get(quoteId) ??
			(idempotencyKey === undefined
				? undefined
				: this.byKey.get(idempotencyKey));
		if (known) {
			const node = this.core.node();
			if (node) this.reconcile(node, known);
			return answerOf(this.core, known);
		}
		this.core.history.whole();
		const keys = ['quote/' + quoteId];
		if (idempotencyKey !== undefined) keys.push('key/' + idempotencyKey);
		for (const key of keys) {
			const begun = this.starting.get(key);
			if (begun) return begun;
		}
		const making = this.dispatch(quoteId, idempotencyKey).finally(() => {
			for (const key of keys) this.starting.delete(key);
		});
		for (const key of keys) this.starting.set(key, making);
		return making;
	}
	private async dispatch(
		quoteId: string,
		idempotencyKey?: string
	): Promise<AssetExtensionSwap> {
		const service = serviceOf(this.core);
		const node = this.core.node()!;
		const quote = this.quotes.take(quoteId);
		if (quote.expiresAt <= this.core.settings.now())
			throw new AssetRefusal('QUOTE_EXPIRED');

		// 1. Create this wallet's own circular invoice (without creating a ReceiveAct).
		const { paymentHash, paymentSecret, minFinalCltvExpiry } =
			await this.createCircularInvoice(service, node, quote);
		if (this.over || node !== this.core.node())
			throw new AssetRefusal('SERVICE_DRAINING');
		if (quote.expiresAt <= this.core.settings.now())
			throw new AssetRefusal('QUOTE_EXPIRED');
		const paymentHashHex = hex(paymentHash);
		const finalCltvExpiry = minFinalCltvExpiry + FINAL_CLTV_PADDING;

		// 2. Write SwapAct row BEFORE calling sendPaymentToRoute so a disk failure sends nothing.
		const act = this.core.history.add<SwapAct, SwapOwn>(
			{
				id: quoteId,
				kind: 'swap',
				from: quote.from,
				to: quote.to,
				assetId: quote.from === 'bitcoin' ? quote.to : quote.from,
				gives: quote.gives,
				gets: quote.gets,
				feeSats: quote.feeSats,
				rate: quote.rate,
				paymentHash: paymentHashHex,
				status: 'pending',
				reason: null,
				message: null,
				txid: null
			},
			{ key: idempotencyKey },
			true
		);
		this.remember(act);
		this.leaving.add(act);
		this.emitSwap(act);

		// 3. Dispatch circular 2-hop payment over sendPaymentToRoute with toItself: true.
		const route: IAssetRoute = {
			hops: [
				{
					pubkey: unhex(quote.peer),
					shortChannelId: unhex(quote.hop0Scid),
					amountToForwardMsat: quote.routedMsat,
					outgoingCltvValue: finalCltvExpiry + quote.hop2CltvDelta
				},
				{
					pubkey: unhex(node.getNodeId()),
					shortChannelId: unhex(quote.hop1Scid),
					amountToForwardMsat: quote.inMsat,
					outgoingCltvValue: finalCltvExpiry
				}
			],
			totalFeeMsat: quote.feeMsat
		};

		let dispatchError: unknown;
		try {
			if (quote.from === 'bitcoin') {
				node.sendPaymentToRoute(
					route,
					paymentHash,
					finalCltvExpiry,
					paymentSecret,
					quote.inMsat,
					undefined,
					undefined,
					undefined,
					{ toItself: true }
				);
			} else {
				service.sendToItself({
					channelId: unhex(quote.fromChannelId),
					quoteId: unhex(quote.payQuoteId!),
					route,
					paymentHash,
					finalCltvExpiry,
					paymentSecret,
					totalMsat: quote.inMsat,
					maxAssetAmount: BigInt(quote.gives)
				});
			}
		} catch (error) {
			dispatchError = error;
		} finally {
			this.leaving.delete(act);
		}

		if (dispatchError !== undefined) {
			this.core.fault(dispatchError);
			const record = node.getPayment(paymentHash);
			if (refusedUnsent(dispatchError) || !record?.itself) {
				const reasonText =
					dispatchError instanceof Error ? dispatchError.message : '';
				this.finish(act, 'failed', 'SWAP_NOT_SENT', {
					message: reasonText
						? `Nothing was sent (${reasonText}).`
						: ASSET_EXTENSION_CODES.SWAP_NOT_SENT.message
				});
				return answerOf(this.core, act);
			}
		}

		// 4. Wait briefly for settlement, checking both waitForPayment and getPayment.
		await this.awaitSettlement(node, act, paymentHash);
		return answerOf(this.core, act);
	}

	/** `GET /swap?id=` */
	find({ query }: ExtensionRequest): AssetExtensionSwap {
		const id = idOf('id', query.get('id'));
		this.index();
		const act = this.byId.get(id);
		if (!act) throw this.core.history.none('NOT_FOUND');
		const node = this.core.node();
		if (node) this.reconcile(node, act);
		return answerOf(this.core, act);
	}

	private requireSurface(): void {
		if (!engineApi()?.surfaces.includes('sendPaymentToRoute:toItself'))
			throw new AssetRefusal('ENGINE_UNSUPPORTED');
	}

	private async createCircularInvoice(
		service: AssetLightningService,
		node: IAssetNode,
		quote: StoredSwapQuote
	): Promise<{
		paymentHash: Buffer;
		paymentSecret?: Buffer;
		minFinalCltvExpiry: number;
	}> {
		const remaining = Math.max(
			1,
			Math.ceil((quote.expiresAt - this.core.settings.now()) / 1000)
		);
		let bolt11: string;
		let paymentHash: Buffer;
		if (quote.to === 'bitcoin') {
			const created = node.createInvoice({
				amountMsat: quote.inMsat,
				description: 'Swap to bitcoin',
				expiry: remaining
			});
			bolt11 = created.bolt11;
			paymentHash = Buffer.from(created.paymentHash);
		} else {
			const created = await service.createInvoice({
				quoteId: unhex(quote.recvQuoteId!),
				description: `Swap to ${quote.to.slice(0, 8)}`,
				expirySeconds: remaining,
				inParts: false
			});
			bolt11 = created.bolt11;
			paymentHash = Buffer.from(created.paymentHash);
		}
		const decoded = native.invoice.decode(bolt11);
		return {
			paymentHash,
			paymentSecret: decoded.paymentSecret,
			minFinalCltvExpiry:
				decoded.minFinalCltvExpiry ??
				(quote.to === 'bitcoin'
					? DEFAULT_BITCOIN_MIN_FINAL_CLTV
					: DEFAULT_ASSET_MIN_FINAL_CLTV)
		};
	}

	private async awaitSettlement(
		node: IAssetNode,
		act: Swap,
		paymentHash: Buffer
	): Promise<void> {
		this.reconcile(node, act);
		if (!act.open) return;

		// Race waitForPayment (if present) against a light getPayment poller.
		let stopPolling = false;
		const poller = (async (): Promise<void> => {
			const deadline = Date.now() + END_MS;
			while (!stopPolling && !this.over && act.open && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, POLL_MS));
				if (stopPolling || this.over) break;
				this.reconcile(node, act);
				if (!act.open) break;
			}
		})();
		const waiter = node.waitForPayment
			? node
					.waitForPayment(paymentHash, END_MS)
					.then(() => undefined)
					.catch(() => undefined)
			: poller;
		try {
			await within(Promise.race([waiter, poller]), END_MS, undefined);
		} finally {
			stopPolling = true;
		}
		if (!this.over && act.open) this.reconcile(node, act);
	}

	private reconcile(node: IAssetNode, act: Swap): void {
		if (this.leaving.has(act) || act.row.status === 'failed') return;
		const hash = unhex(act.row.paymentHash);
		const record = node.getPayment(hash);
		if (record?.itself?.in?.lost) {
			const { reason, message } = mapFailure(record, act.row.paymentHash);
			this.finish(act, 'failed', reason, { message });
			return;
		}
		if (!act.open) return;

		// Engine writes payment.itself BEFORE sending the first HTLC. If absent after start/restart,
		// nothing ever left (unless invoice already settled). Never retry with the same invoice hash.
		if (!record?.itself) {
			if (node.getInvoice(act.row.paymentHash)?.settledAt) {
				this.finish(act, 'done', null);
				return;
			}
			this.finish(act, 'failed', 'SWAP_NOT_SENT', {
				message: ASSET_EXTENSION_CODES.SWAP_NOT_SENT.message
			});
			return;
		}
		if (record.status === PaymentStatus.COMPLETED) {
			this.finish(act, 'done', null);
			return;
		}
		if (record.status === PaymentStatus.FAILED) {
			const { reason, message } = mapFailure(record, act.row.paymentHash);
			this.finish(act, 'failed', reason, { message });
		}
	}

	private finish(
		act: Swap,
		status: 'done' | 'failed',
		reason: AssetExtensionCode | null,
		more?: { message?: string | null }
	): void {
		const changed = this.core.history.change(act, {
			row: {
				status,
				reason,
				message: status === 'done' ? null : (more?.message ?? null)
			},
			open: false
		});
		this.pending.delete(act);
		if (changed) {
			this.emitSwap(act);
			this.core.emit('state', {});
		}
	}

	private emitSwap({ row }: Swap): void {
		const assets = [row.from, row.to].filter((u) => u !== 'bitcoin');
		this.core.emit('swap', {
			id: row.id,
			from: row.from,
			to: row.to,
			status: row.status,
			reason: row.reason,
			assetId: row.assetId,
			assets
		});
	}

	private ordinaryChannels(
		node: IAssetNode,
		service: AssetLightningService,
		peerHex: string
	): Channel[] {
		const ordinary = everyChannel(this.core, node, service).filter(
			({ row, word, over }) =>
				row.peerPubkey === peerHex &&
				!row.auxiliary &&
				!!node.getRawChannel(row.channelId) &&
				!over &&
				word !== 'closing' &&
				word !== 'failed'
		);
		if (!ordinary.length) throw new AssetRefusal('BITCOIN_CHANNEL_MISSING');
		const open = ordinary.filter(({ word }) => word === 'open');
		if (!open.length) throw new AssetRefusal('CHANNEL_SETTLING');
		return open;
	}

	private assetChannel(
		node: IAssetNode,
		service: AssetLightningService,
		peerHex: string,
		assetId: string,
		side: 'send' | 'receive'
	): { channelId: Buffer; scid: Buffer; carrier: bigint; units: bigint } {
		const target = unhex(assetId);
		const matching = service
			.channels()
			.filter(
				(ch) =>
					ch.peer.toString('hex') === peerHex &&
					ch.state === native.channel.ChannelState.NORMAL &&
					ch.channelId !== undefined &&
					ch.assets.some((a) => a.assetId.equals(target))
			);
		let units = 0n;
		let best:
			| { channelId: Buffer; scid: Buffer; dustLimitSatoshis: bigint }
			| undefined;
		for (const ch of matching) {
			if (!ch.channelId) continue;
			const info = node.getAuxiliaryChannelInfo(ch.channelId);
			if (info?.kind !== 'profile' || !info.shortChannelId) continue;
			const available =
				side === 'send'
					? service.sendableUnits(ch.channelId)
					: ch.receivablePayments === 0
						? 0n
						: ch.remoteAssetBalance;
			if (!best || available > units) {
				best = {
					channelId: ch.channelId,
					scid: info.shortChannelId,
					dustLimitSatoshis: info.dustLimitSatoshis
				};
				units = available;
			}
		}
		if (!best)
			throw new AssetRefusal(
				matching.length ? 'CHANNEL_SETTLING' : 'NO_CHANNEL'
			);
		const carrier = matching.reduce((most, ch) => {
			const amount = (ch.carrierSatoshis ?? 0n) * 1000n;
			return amount > most ? amount : most;
		}, carrierMsat(best.dustLimitSatoshis));
		return {
			channelId: Buffer.from(best.channelId),
			scid: Buffer.from(best.scid),
			carrier,
			units
		};
	}

	private async forwardingPolicy(
		node: IAssetNode,
		service: AssetLightningService,
		peer: Buffer,
		ordIn?: Channel
	): Promise<AssetForwardingTerms> {
		const valid = (
			terms: Partial<AssetForwardingTerms> | null | undefined
		): terms is AssetForwardingTerms =>
			!!terms &&
			Number.isInteger(terms.feeBaseMsat) &&
			Number.isInteger(terms.feeProportionalMillionths) &&
			Number.isInteger(terms.cltvExpiryDelta) &&
			terms.cltvExpiryDelta! > 0;
		let page: AssetForwardingTerms | undefined;
		try {
			page = await service.peerForwardingTerms(peer);
		} catch (error) {
			this.core.fault(error);
		}
		if (ordIn) {
			const remote = ordinaryState(node, ordIn).remoteForwardingPolicy as
				Partial<AssetForwardingTerms> | null | undefined;
			if (valid(remote)) return remote;
			if (valid(page)) return page;
			return ASSET_HINT_DEFAULT_TERMS;
		}
		const chosen = valid(page) ? page : ASSET_HINT_DEFAULT_TERMS;
		return {
			feeBaseMsat: chosen.feeBaseMsat,
			feeProportionalMillionths: chosen.feeProportionalMillionths,
			cltvExpiryDelta: Math.max(
				chosen.cltvExpiryDelta,
				ASSET_FORWARD_MIN_CLTV_DELTA
			)
		};
	}

	private async ask(
		from: string,
		to: string,
		mode: 'gives' | 'gets',
		amount: bigint
	): Promise<StoredSwapQuote> {
		const { core } = this;
		const service = serviceOf(core);
		const node = core.node()!;
		const state = await stateOf(core);

		const fromRow = from === 'bitcoin' ? undefined : assetIn(state, from);
		const toRow = to === 'bitcoin' ? undefined : assetIn(state, to);
		if (fromRow?.send.reason) throw new AssetRefusal(fromRow.send.reason);
		if (toRow?.receive.reason) throw new AssetRefusal(toRow.receive.reason);

		const peerHex = await core.primaryPeer();
		if (!peerHex) throw new AssetRefusal('NO_PRIMARY');
		if (!connection(core, peerHex)) {
			core.dial(peerHex);
			throw new AssetRefusal('PEER_UNREACHABLE');
		}
		const peer = unhex(peerHex);

		// Resolve ordinary bitcoin channel(s) if either side is bitcoin.
		let ordOut: Channel | undefined;
		let ordOutMsat = 0n;
		let ordIn: Channel | undefined;
		let ordInMsat = 0n;
		if (from === 'bitcoin' || to === 'bitcoin') {
			const open = this.ordinaryChannels(node, service, peerHex);
			if (from === 'bitcoin') {
				ordOut = [...open].sort((a, b) =>
					ordinaryOutboundMsat(node, b) > ordinaryOutboundMsat(node, a) ? 1 : -1
				)[0];
				ordOutMsat = ordinaryOutboundMsat(node, ordOut);
			}
			if (to === 'bitcoin') {
				ordIn = [...open].sort((a, b) =>
					ordinaryInboundMsat(node, b) > ordinaryInboundMsat(node, a) ? 1 : -1
				)[0];
				ordInMsat = ordinaryInboundMsat(node, ordIn);
			}
		}

		// Resolve asset channel(s) if either side is an asset.
		const fromAssetCh =
			from === 'bitcoin'
				? undefined
				: this.assetChannel(node, service, peerHex, from, 'send');
		const toAssetCh =
			to === 'bitcoin'
				? undefined
				: this.assetChannel(node, service, peerHex, to, 'receive');
		const maxOutUnits = fromAssetCh?.units ?? 0n;
		const maxInUnits = toAssetCh?.units ?? 0n;

		if (from !== 'bitcoin' && mode === 'gives' && amount > maxOutUnits)
			throw new AssetRefusal('INSUFFICIENT_OUTBOUND', undefined, {
				maxUnits: String(maxOutUnits)
			});

		const terms = await this.forwardingPolicy(node, service, peer, ordIn);
		const {
			feeBaseMsat: base,
			feeProportionalMillionths: ppm,
			cltvExpiryDelta: hop2CltvDelta
		} = terms;

		// When the wallet names a budget, first price the whole incoming amount.
		// The primary quotes a receive with the channel carrier included. Allow
		// for that before asking for a quote, which ties up the primary's units.
		let wanted = amount;
		if (mode === 'gives') {
			const [outOffer, inOffer] = await Promise.all(
				[from, to].map((id) =>
					id === 'bitcoin'
						? undefined
						: service.peerAssetOffer(peer, unhex(id), { skipDescription: true })
				)
			);
			if (
				(from !== 'bitcoin' && !outOffer?.ask) ||
				(to !== 'bitcoin' && !inOffer?.bid)
			)
				throw new AssetRefusal('PEER_GAVE_NO_PRICE');
			const budget = outOffer?.ask
				? rfq.unitsToMilliSatoshi(
						{ coefficient: amount, scale: 0 },
						outOffer.ask
					)
				: amount * 1000n;
			const available = maxInAfterFee(budget, base, ppm);
			if (toAssetCh) {
				const spendable = available - toAssetCh.carrier;
				wanted =
					spendable > 0n ? unitsFromMsatFloor(spendable, inOffer!.bid!) : 0n;
			} else wanted = available / 1000n;
			if (wanted <= 0n) throw new AssetRefusal('RATE_TOO_COARSE');
		}
		if (toAssetCh && wanted > maxInUnits)
			throw new AssetRefusal('INSUFFICIENT_INBOUND', undefined, {
				maxUnits: String(maxInUnits)
			});
		const receive = toAssetCh
			? await service.quoteInvoice({
					asset: { assetId: unhex(to) },
					amount: wanted,
					peer,
					expirySeconds: QUOTE_SECONDS
				})
			: undefined;
		if (receive && receive.assetAmount !== wanted)
			throw new AssetRefusal('RATE_TOO_COARSE');
		const inMsat = receive?.milliSatoshi ?? wanted * 1000n;
		if (ordIn && inMsat > ordInMsat)
			throw new AssetRefusal('INSUFFICIENT_INBOUND', undefined, {
				maxSats: Number(ordInMsat / 1000n)
			});
		const feeMsat = forwardFeeMsat(inMsat, base, ppm);
		const routedMsat = inMsat + feeMsat;
		if (ordOut && routedMsat > ordOutMsat)
			throw new AssetRefusal('BITCOIN_CHANNEL_SHORT', undefined, {
				maxSats: Number(ordOutMsat / 1000n),
				needs: { side: 'wallet', sats: satsUp(routedMsat - ordOutMsat) }
			});
		const pay = fromAssetCh
			? await service.quotePayForAmount({
					peer,
					asset: { assetId: unhex(from) },
					milliSatoshi: routedMsat,
					quoteLifetimeSeconds: QUOTE_SECONDS
				})
			: undefined;
		if (pay && pay.assetAmount > maxOutUnits)
			throw new AssetRefusal('INSUFFICIENT_OUTBOUND', undefined, {
				maxUnits: String(maxOutUnits)
			});
		const gives = pay ? String(pay.assetAmount) : satsUp(routedMsat);
		const gets = receive ? String(receive.assetAmount) : Number(wanted);
		// The two live prices may have changed since the primary advertised them.
		// Never offer a swap for more than the user chose.
		if (mode === 'gives' && BigInt(gives) > amount)
			throw new AssetRefusal('QUOTE_CHANGED');
		const rateText =
			pay && receive
				? formatCrossRate(pay.rate, receive.assetRate)
				: formatRate(pay?.rate ?? receive!.assetRate);
		const recvQuoteId = receive?.quoteId;
		const payQuoteId = pay?.quoteId;
		const hop0Scid =
			from === 'bitcoin'
				? outboundOrdinaryScid(ordinaryState(node, ordOut!))
				: fromAssetCh!.scid;
		const hop1Scid =
			to === 'bitcoin'
				? inboundOrdinaryScid(ordinaryState(node, ordIn!))
				: hintScidOf(recvQuoteId!);
		if (!hop0Scid || !hop1Scid) throw new AssetRefusal('CHANNEL_SETTLING');

		const fromChannelId =
			from === 'bitcoin'
				? hex(ordOut!.row.channelId)
				: hex(fromAssetCh!.channelId);
		const quoteId = hex(
			Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32)))
		);
		const expiresAt = Math.min(
			receive ? Number(receive.expiresAt) * 1000 : Infinity,
			pay ? Number(pay.expiresAt) * 1000 : Infinity,
			core.settings.now() + PRICE_MS
		);
		return {
			quoteId,
			from,
			to,
			gives,
			gets,
			feeSats: satsUp(feeMsat),
			rate: rateText,
			expiresAt,
			peer: peerHex,
			fromChannelId,

			hop0Scid: hex(hop0Scid),
			hop1Scid: hex(hop1Scid),
			routedMsat,
			inMsat,
			feeMsat,
			hop2CltvDelta,
			...(payQuoteId ? { payQuoteId: hex(payQuoteId) } : {}),
			...(recvQuoteId ? { recvQuoteId: hex(recvQuoteId) } : {})
		};
	}
}

/** Swaps between bitcoin and an asset, or between two assets, over `toItself`. */
export const swaps: ExtensionPart = {
	role: 'wallet',
	routes: [
		{
			method: 'POST',
			path: '/swap/quote',
			summary:
				'Prices a swap between bitcoin and an asset, or between two assets'
		},
		{
			method: 'POST',
			path: '/swap',
			idempotent: true,
			summary:
				'Runs the swap of a quote to this wallet itself through its primary'
		},
		{
			method: 'GET',
			path: '/swap',
			scopes: ['readonly'],
			summary: 'Reads a swap by its quote ID and how it stands'
		}
	],
	events: ['swap'],
	attach(core) {
		const all = new Swaps(core);
		core.lookSwap = (paymentHash): SwapAct | undefined => {
			try {
				return all.lookSwap(paymentHash);
			} catch (error) {
				core.fault(error);
				return undefined;
			}
		};
		return {
			handlers: {
				'POST /swap/quote': (request) => all.quote(request),
				'POST /swap': (request) => all.start(request),
				'GET /swap': (request) => all.find(request)
			},
			steps: [{ name: 'swaps', run: () => all.lookAll() }],
			stop: () => all.stop()
		};
	}
};
