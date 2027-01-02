import { AssetRefusal, codeFor } from './extension-codes';
import type { KeptAct, SendAct } from './extension-history';
import { assetIdOf, idOf, textOf, unitsOf } from './extension-params';
import { within } from './extension-pass';
import { begunBy, Quotes, serviceOf } from './extension-quotes';
import { assetIn, stateOf } from './extension-reads';
import type { ExtensionCore, ExtensionRequest } from './extension-types';
import { native } from './lightning-engine';
import { primaryRates } from './lightning-payments';
import type {
	AssetLightningService,
	AssetPaymentView
} from './lightning-service';

/** `POST /send/quote`: all that paying an invoice takes from the wallet. */
export interface AssetExtensionSendQuote {
	quoteId: string;
	paymentHash: string;
	assetId: string;
	/** What the invoice asks for. */
	amountUnits: string;
	/** What the way there costs. */
	feeUnits: string;
	/** All that leaves in units: `amountUnits + feeUnits`. */
	totalUnits: string;
	/** The invoice's amount in bitcoin. A part of a sat counts as a sat. */
	sats: number;
	/** The bitcoin that leaves this side of the channel beside the units, counted alike. */
	carrierSats: number;
	/** No payment starts from then on, in milliseconds. */
	expiresAt: number;
	/** The wallet's own time when it answered: the clock of an app may be off. */
	now: number;
}

/** `POST /send` and `GET /send`: a payment out, and how it stands. */
export interface AssetExtensionSend {
	/** The ID of its row in the history, too: an invoice can be tried again. */
	quoteId: string;
	paymentHash: string;
	phase: SendAct['phase'];
	assetId: string;
	amountUnits: string;
	feeUnits: string;
	totalUnits: string;
	sats: number;
	/** The proof of payment, null until it is paid. `GET /send` says it. */
	preimage?: string | null;
}

/** What the module keeps of a payment beside its row of the history. */
interface Own {
	key?: string;
	/** The try of the invoice that the host had on record before this one. */
	before?: string;
	/** The host has had this one on record, so it may have left. */
	seen?: true;
	preimage?: string;
}
type Send = KeptAct<SendAct, Own>;
type Quote = Omit<AssetExtensionSendQuote, 'now'> & {
	description: string | null;
};

/** How long the end of a payment is waited for. */
const END_MS = 8_000;
const MSAT_PER_BTC = 100_000_000_000n;
/**
 * The most the way of a payment may cost, where the host's own limit of one
 * percent and a sat is less: one hop asks more than that for a small payment.
 * The quote says the cost before anything is paid.
 */
const SMALL_FEE_LIMIT_MSAT = 10_000n;
/**
 * The longest a price is good. It must not grow: an app that has lost the
 * answer to a start calls it failed once this and a margin of its own are over.
 */
const PRICE_MS = 60_000;

const hex = (bytes: Buffer): string => bytes.toString('hex');
const satsUp = (msat: bigint): number => Number((msat + 999n) / 1000n);

const INVOICE = /^ln(bc|tb)/i;
/** The invoice an app was handed: alone, after `lightning:`, or in a BIP 21 link. */
const invoiceIn = (request: string): string => {
	const text = request.replace(/^lightning:/i, '');
	const link = /^bitcoin:[^?]*\?(.*)$/i.exec(text);
	const invoice = link
		? [...new URLSearchParams(link[1])].find(([name]) =>
				/^lightning$/i.test(name)
			)?.[1]
		: text;
	if (!invoice || !INVOICE.test(invoice))
		throw new AssetRefusal('PAYMENT_UNSUPPORTED');
	return invoice;
};

const readInvoice = (
	bolt11: string,
	network: native.invoice.Network
): native.invoice.IInvoice => {
	try {
		const invoice = native.invoice.decode(bolt11);
		if (invoice.network === network) return invoice;
	} catch {
		// The same as one of another network.
	}
	throw new AssetRefusal('BAD_INVOICE');
};

/** Which try of an invoice a record of the host's is about. */
const tryOf = ({ attempt, channelId, htlcId }: AssetPaymentView): string =>
	`${attempt}/${hex(channelId)}/${htlcId ?? ''}`;
const phaseOf = (record: AssetPaymentView): SendAct['phase'] =>
	record.status === 'complete'
		? 'paid'
		: record.status === 'failed'
			? 'failed'
			: record.engineHasNoRecord
				? 'uncertain'
				: 'sending';
/** What a payment took in the end: its way can cost less than the quote said. */
const figuresOf = (
	{ units }: SendAct,
	{ assetAmount }: AssetPaymentView
): Pick<SendAct, 'units' | 'feeUnits'> => {
	const amount = BigInt(units) < assetAmount ? BigInt(units) : assetAmount;
	return { units: String(amount), feeUnits: String(assetAmount - amount) };
};

const answerOf = ({ row }: Send): AssetExtensionSend => ({
	quoteId: row.quoteId,
	paymentHash: row.paymentHash,
	phase: row.phase,
	assetId: row.assetId,
	amountUnits: row.units,
	feeUnits: row.feeUnits,
	totalUnits: String(BigInt(row.units) + BigInt(row.feeUnits)),
	sats: row.sats
});
const alreadyPaid = (phase: string): AssetRefusal =>
	new AssetRefusal('ALREADY_PAID', undefined, { phase });

/** Paying in units. */
export class Sends {
	private readonly quotes: Quotes<Quote>;
	/** The payments that begin: the host may have no record of them yet. */
	private readonly leaving = new Set<Send>();
	/** Who waits for a payment to end. */
	private readonly waiting = new Map<Send, (() => void)[]>();

	constructor(private readonly core: ExtensionCore) {
		this.quotes = new Quotes(core.settings.now, core.history);
	}

	async quote({ body }: ExtensionRequest): Promise<AssetExtensionSendQuote> {
		const assetId = assetIdOf(body.assetId);
		const invoice = invoiceIn(textOf('request', body.request));
		const units =
			body.amountUnits === undefined
				? undefined
				: unitsOf('amountUnits', body.amountUnits);
		const quote = await this.quotes.give(this.ask(assetId, invoice, units));
		const { description: _description, ...answer } = quote;
		return answer;
	}

	/** Pays, once for a quote. It refuses only where nothing has left the wallet. */
	async start({
		body,
		idempotencyKey
	}: ExtensionRequest): Promise<AssetExtensionSend> {
		const quoteId = idOf('quoteId', body.quoteId);
		const most = unitsOf('maxUnits', body.maxUnits);
		const known = begunBy(this.acts(), quoteId, idempotencyKey);
		if (known) {
			await within(this.end(known), END_MS, undefined);
			return answerOf(known);
		}
		const service = serviceOf(this.core);
		const quote = this.quotes.take(quoteId);
		this.refuseAgain(service, quote.paymentHash);
		if (most < BigInt(quote.totalUnits))
			throw new AssetRefusal('QUOTE_CHANGED');
		// Nothing waits between the look at what is paid and the row that says it.
		const act = this.begin(service, quote, idempotencyKey);
		const paid = this.handOver(service, act, most).then(() => this.end(act));
		await within(paid, END_MS, undefined);
		return answerOf(act);
	}

	/** The newest try of an invoice. */
	find({ query }: ExtensionRequest): AssetExtensionSend {
		const hash = idOf('paymentHash', query.get('paymentHash'));
		const act = this.acts().find(({ row }) => row.paymentHash === hash);
		if (!act) throw this.core.history.none('NOT_FOUND');
		return { ...answerOf(act), preimage: act.own.preimage ?? null };
	}

	acts(): Send[] {
		return this.core.history.of<'send', Own>('send');
	}

	/** Takes in what the host has on record of a payment. */
	look(service: AssetLightningService, act: Send): void {
		if (!act.open || this.leaving.has(act)) return;
		const { row, own } = act;
		const kept = service.payment(Buffer.from(row.paymentHash, 'hex'));
		const record = kept && tryOf(kept) !== own.before ? kept : undefined;
		// The host writes its record before anything leaves the wallet: without
		// one nothing did, unless there was one and it has gone.
		const phase = record ? phaseOf(record) : own.seen ? 'uncertain' : 'failed';
		const news = phase !== row.phase;
		this.core.history.change(act, {
			row: {
				phase,
				...(record && phase === 'paid' ? figuresOf(row, record) : {})
			},
			own: {
				...(record ? { seen: true } : {}),
				...(record?.preimage ? { preimage: hex(record.preimage) } : {})
			},
			open: phase === 'sending' || phase === 'uncertain'
		});
		if (news) this.tell(act);
	}

	private async ask(
		id: string,
		bolt11: string,
		units?: bigint
	): Promise<Quote> {
		const { core } = this;
		const service = serviceOf(core);
		const node = core.node()!;
		const invoice = readInvoice(bolt11, node.getNodeInfo().network);
		if (invoice.amountMsat !== undefined && units !== undefined)
			throw new AssetRefusal(
				'INVALID_PARAMS',
				'amountUnits is for an invoice that names no amount'
			);
		if (invoice.amountMsat === undefined && units === undefined)
			throw new AssetRefusal('AMOUNT_REQUIRED');
		const payee = invoice.payeeNodeKey ?? invoice.recoveredPubkey;
		if (payee && hex(payee) === node.getNodeId())
			throw new AssetRefusal('OWN_INVOICE');
		const paymentHash = hex(invoice.paymentHash);
		this.refuseAgain(service, paymentHash);
		const ends = (invoice.timestamp + (invoice.expiry ?? 3600)) * 1000;
		if (ends <= core.settings.now()) throw new AssetRefusal('INVOICE_EXPIRED');
		const { channels, send } = assetIn(await stateOf(core), id);
		if (send.reason) throw new AssetRefusal(send.reason);
		const assetId = Buffer.from(id, 'hex');
		const amountMsat =
			invoice.amountMsat ??
			(await this.worth(service, channels[0].peer, assetId, units!));
		const usual = amountMsat / 100n + 1000n;
		const quote = await service
			.quotePayment({
				invoice: bolt11,
				asset: { assetId },
				amountMsat,
				maxFeeMsat: usual > SMALL_FEE_LIMIT_MSAT ? usual : SMALL_FEE_LIMIT_MSAT
			})
			.catch((error: unknown) => {
				throw this.explained(service, paymentHash, error);
			});
		const { assetAmount: total, assetRate, feeMsat } = quote;
		const asked =
			(amountMsat * assetRate.coefficient) /
			(MSAT_PER_BTC * 10n ** BigInt(assetRate.scale));
		// Where nothing is charged, what is more than asked for is no fee: each
		// part of a payment has its units rounded up.
		const amount = !feeMsat || asked > total ? total : asked || 1n;
		return {
			quoteId: hex(quote.quoteId),
			paymentHash,
			assetId: id,
			amountUnits: String(amount),
			feeUnits: String(total - amount),
			totalUnits: String(total),
			sats: satsUp(amountMsat),
			carrierSats: satsUp(quote.carrierMsat),
			expiresAt: Math.min(
				Number(quote.expiresAt) * 1000,
				core.settings.now() + PRICE_MS,
				ends
			),
			description: invoice.description || null
		};
	}

	/** The sats that units are worth to the primary now: whole ones, and no more than was typed. */
	private async worth(
		service: AssetLightningService,
		peer: string,
		assetId: Buffer,
		units: bigint
	): Promise<bigint> {
		let ask;
		if (this.core.policy) {
			const entry = this.core.policy.assets.find((candidate) =>
				candidate.asset.assetId?.equals(assetId)
			);
			if (!entry) throw new AssetRefusal('PEER_GAVE_NO_PRICE');
			try {
				ask = primaryRates(entry).ask;
			} catch {
				throw new AssetRefusal('PEER_GAVE_NO_PRICE');
			}
		} else {
			({ ask } = await service.peerAssetOffer(
				Buffer.from(peer, 'hex'),
				assetId,
				{ skipDescription: true }
			));
		}
		if (!ask) throw new AssetRefusal('PEER_GAVE_NO_PRICE');
		const msat =
			(units * MSAT_PER_BTC * 10n ** BigInt(ask.scale)) / ask.coefficient;
		if (msat < 1000n) throw new AssetRefusal('RATE_TOO_COARSE');
		return msat - (msat % 1000n);
	}

	/** How a payment of an invoice stands that is out or paid, by the module, the host or the daemon's own route. */
	private taken(
		service: AssetLightningService,
		paymentHash: string
	): SendAct['phase'] | undefined {
		const act = this.acts().find(
			({ row }) => row.paymentHash === paymentHash && row.phase !== 'failed'
		);
		if (act) return act.row.phase;
		const hash = Buffer.from(paymentHash, 'hex');
		const record = service.payment(hash);
		if (record && record.status !== 'failed') return phaseOf(record);
		const { PaymentDirection, PaymentStatus } = native.node;
		const own = this.core.node()?.getPayment(hash);
		if (
			own?.direction !== PaymentDirection.OUTGOING ||
			own.status === PaymentStatus.FAILED
		)
			return undefined;
		return own.status === PaymentStatus.COMPLETED ? 'paid' : 'sending';
	}

	private refuseAgain(
		service: AssetLightningService,
		paymentHash: string
	): void {
		const phase = this.taken(service, paymentHash);
		if (phase) throw alreadyPaid(phase);
	}

	/** Where the host refuses an invoice as paid, or as being paid: which of the two. */
	private explained(
		service: AssetLightningService,
		paymentHash: string,
		error: unknown
	): unknown {
		const { cause } = error as { cause?: { code?: unknown } };
		return codeFor(error) === 'ALREADY_PAID' ||
			// The engine keeps no payment for long, and pays no hash twice.
			cause?.code === 'DUPLICATE_PAYMENT'
			? alreadyPaid(this.taken(service, paymentHash) ?? 'paid')
			: error;
	}

	private begin(
		service: AssetLightningService,
		quote: Quote,
		key?: string
	): Send {
		const { quoteId, paymentHash } = quote;
		const before = service.payment(Buffer.from(paymentHash, 'hex'));
		const act = this.core.history.add<SendAct, Own>(
			{
				id: quoteId,
				kind: 'send',
				phase: 'sending',
				assetId: quote.assetId,
				units: quote.amountUnits,
				sats: quote.sats,
				txid: null,
				quoteId,
				paymentHash,
				feeUnits: quote.feeUnits,
				description: quote.description
			},
			{ key, before: before && tryOf(before) },
			true
		);
		// Before anybody is told: who hears of it may ask at once how it stands.
		this.leaving.add(act);
		this.tell(act);
		return act;
	}

	/** Has the host pay. What came of it is read from its record, whatever it answers. */
	private async handOver(
		service: AssetLightningService,
		act: Send,
		maxAssetAmount: bigint
	): Promise<void> {
		const { quoteId, paymentHash } = act.row;
		let refusal: unknown;
		try {
			await service.payInvoice({
				quoteId: Buffer.from(quoteId, 'hex'),
				maxAssetAmount
			});
		} catch (error) {
			refusal = error;
		}
		this.leaving.delete(act);
		try {
			this.look(service, act);
		} catch (error) {
			// The next look says it.
			this.core.fault(error);
		}
		if (refusal === undefined) return;
		if (act.row.phase === 'failed' && !act.own.seen)
			throw this.explained(service, paymentHash, refusal);
		this.core.fault(refusal);
	}

	private tell(act: Send): void {
		const { paymentHash, phase, assetId } = act.row;
		this.core.emit('payment', { paymentHash, phase, assetId });
		if (phase === 'sending') return;
		for (const done of this.waiting.get(act) ?? []) done();
		this.waiting.delete(act);
	}

	/** Settles once a payment is on its way no more. */
	private async end(act: Send): Promise<void> {
		if (act.row.phase !== 'sending') return;
		await new Promise<void>((resolve) => {
			this.waiting.set(act, [...(this.waiting.get(act) ?? []), resolve]);
		});
	}
}
