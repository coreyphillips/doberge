import { AssetRefusal, codeFor } from './extension-codes';
import type { KeptAct, ReceiveAct } from './extension-history';
import { assetIdOf, descriptionOf, idOf, unitsOf } from './extension-params';
import { begunBy, Quotes, serviceOf } from './extension-quotes';
import { assetIn, stateOf } from './extension-reads';
import type { ExtensionCore, ExtensionRequest } from './extension-types';
import type { AssetLightningService } from './lightning-service';

/** `POST /receive/quote`: what an invoice for exactly these units asks for. */
export interface AssetExtensionReceiveQuote {
	quoteId: string;
	assetId: string;
	amountUnits: string;
	/** What it costs to open a channel for the payment. */
	openingFeeUnits: string;
	/** What the wallet has more of then: `netUnits + openingFeeUnits = amountUnits`. */
	netUnits: string;
	/** The invoice's amount in bitcoin, without a part of a sat. */
	invoiceSats: number;
	opensChannel: boolean;
	/** The end of the quote, and of the invoice made of it, in milliseconds. */
	expiresAt: number;
	/** The wallet's own time when it answered: the clock of an app may be off. */
	now: number;
}

/** `POST /receive` and `GET /receive`: an invoice of the wallet's, and what came of it. */
export interface AssetExtensionReceive {
	/** The ID of its row in the history, too. */
	quoteId: string;
	paymentHash: string;
	phase: ReceiveAct['phase'];
	assetId: string;
	amountUnits: string;
	/** What came and stayed. */
	receivedUnits: string;
	bolt11: string;
	expiresAt: number;
	/** The wallet's own time when it answered: the clock of an app may be off. */
	now: number;
}

type Quote = Omit<AssetExtensionReceiveQuote, 'now'>;
/** What the module keeps of an invoice beside its row of the history. */
interface Own {
	key?: string;
	bolt11: string;
	expiresAt: number;
	asked: string;
	received: string;
	/** Nothing more can come of it. */
	over?: true;
}
type Receive = KeptAct<ReceiveAct, Own>;

/** How long a quote lives, and the invoice made of it. */
const LIFE_SECONDS = 600;

const hex = (bytes: Buffer): string => bytes.toString('hex');

const answerOf = (
	{ settings }: ExtensionCore,
	{ row, own }: Receive
): AssetExtensionReceive => ({
	quoteId: row.id,
	paymentHash: row.paymentHash,
	phase: row.phase,
	assetId: row.assetId,
	amountUnits: own.asked,
	receivedUnits: own.received,
	bolt11: own.bolt11,
	expiresAt: own.expiresAt,
	now: settings.now()
});

/** Being paid in units. */
export class Receives {
	private readonly quotes: Quotes<Quote>;
	/** The invoices that are being made, by quote: who asks for one again waits for it. */
	private readonly making = new Map<string, Promise<Receive>>();

	constructor(private readonly core: ExtensionCore) {
		this.quotes = new Quotes(core.settings.now, core.history);
	}

	async quote({ body }: ExtensionRequest): Promise<AssetExtensionReceiveQuote> {
		const assetId = assetIdOf(body.assetId);
		const amount = unitsOf('amountUnits', body.amountUnits);
		return this.quotes.give(this.ask(assetId, amount));
	}

	async start({
		body,
		idempotencyKey
	}: ExtensionRequest): Promise<AssetExtensionReceive> {
		const quoteId = idOf('quoteId', body.quoteId);
		const description = descriptionOf(body.description);
		const known = begunBy(this.acts(), quoteId, idempotencyKey);
		if (known) return answerOf(this.core, known);
		let made = this.making.get(quoteId);
		if (!made) {
			const quote = this.quotes.take(quoteId);
			made = this.make(quote, description, idempotencyKey).finally(() =>
				this.making.delete(quoteId)
			);
			this.making.set(quoteId, made);
		}
		return answerOf(this.core, await made);
	}

	find({ query }: ExtensionRequest): AssetExtensionReceive {
		const hash = idOf('paymentHash', query.get('paymentHash'));
		const act = this.acts().find(({ row }) => row.paymentHash === hash);
		if (!act) throw this.core.history.none('NOT_FOUND');
		return answerOf(this.core, act);
	}

	acts(): Receive[] {
		return this.core.history.of<'receive', Own>('receive');
	}

	/** Takes in what the host knows of an invoice now. */
	look(
		service: AssetLightningService,
		act: Receive,
		batch: { direct?: Set<string> }
	): void {
		const { row, own } = act;
		if (own.over) return;
		const said = service.invoice(Buffer.from(row.paymentHash, 'hex'), batch);
		if (!said) return;
		const { status, receivedAssetAmount, held, dropped } = said;
		// Units have come once they are counted. Before that the engine may have
		// taken the payment where the primary has not, and a part can be taken
		// back while another is still held.
		const phase =
			status === 'open' ||
			(!receivedAssetAmount && !dropped && (held || status === 'paid'))
				? 'waiting'
				: status;
		const received =
			phase === 'paid' ? String(receivedAssetAmount || own.asked) : '0';
		const news = phase !== row.phase || received !== own.received;
		this.core.history.change(act, {
			row: { phase, units: phase === 'paid' ? received : own.asked },
			own: {
				received,
				...(phase === 'lost' || dropped ? { over: true } : {})
			},
			open: phase === 'waiting'
		});
		if (news) this.tell(act);
	}

	private async ask(assetId: string, amount: bigint): Promise<Quote> {
		const { receive } = assetIn(await stateOf(this.core), assetId);
		if (receive.reason) throw new AssetRefusal(receive.reason);
		// The primary would refuse it too, and could not say how much fits.
		const { maxUnits } = receive;
		if (amount > BigInt(maxUnits!))
			throw new AssetRefusal('INSUFFICIENT_INBOUND', undefined, { maxUnits });
		const quote = await serviceOf(this.core).quoteInvoice({
			asset: { assetId: Buffer.from(assetId, 'hex') },
			amount,
			expirySeconds: LIFE_SECONDS
		});
		if (quote.assetAmount !== amount) throw new AssetRefusal('RATE_TOO_COARSE');
		return {
			quoteId: hex(quote.quoteId),
			assetId,
			amountUnits: String(amount),
			openingFeeUnits: '0',
			netUnits: String(amount),
			invoiceSats: Number(quote.milliSatoshi / 1000n),
			opensChannel: false,
			expiresAt: Number(quote.expiresAt) * 1000
		};
	}

	private async make(
		quote: Quote,
		description: string,
		key?: string
	): Promise<Receive> {
		const { quoteId, assetId, amountUnits } = quote;
		const { core } = this;
		try {
			const { bolt11, paymentHash, expiresAt } = await serviceOf(
				core
			).createInvoice({ quoteId: Buffer.from(quoteId, 'hex'), description });
			const act = core.history.add<ReceiveAct, Own>(
				{
					id: quoteId,
					kind: 'receive',
					phase: 'waiting',
					assetId,
					units: amountUnits,
					sats: quote.invoiceSats,
					txid: null,
					paymentHash: hex(paymentHash),
					feeUnits: quote.openingFeeUnits,
					description: description || null
				},
				{
					key,
					bolt11,
					expiresAt: Number(expiresAt) * 1000,
					asked: amountUnits,
					received: '0'
				},
				true
			);
			this.tell(act);
			return act;
		} catch (error) {
			// The words of that code are for a payment out.
			if (codeFor(error) !== 'PAYMENT_NOT_SENT') throw error;
			core.fault(error);
			throw new AssetRefusal('WALLET_ERROR');
		}
	}

	private tell({ row: { paymentHash, phase, assetId } }: Receive): void {
		this.core.emit('receive', { paymentHash, phase, assetId });
	}
}
