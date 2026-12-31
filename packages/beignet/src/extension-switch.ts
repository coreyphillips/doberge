import {
	AssetRefusal,
	dayEnds,
	isOpenQuestion,
	SWITCH_CODES,
	switchCodeFor,
	type AssetExtensionCode
} from './extension-codes';
import type { SwitchAct } from './extension-history';
import { blindBy } from './extension-blocks';
import { feeRateOf, idOf, targetOf } from './extension-params';
import { within } from './extension-pass';
import { stateOf } from './extension-reads';
import { ROWS } from './extension-rows';
import {
	answerOf,
	changeOf,
	NEW_SWITCH,
	sidesOf,
	switchesOf,
	type AssetExtensionSwitch,
	type Switch,
	type SwitchChange,
	type SwitchOwn,
	type SwitchPhase
} from './extension-standing';
import type {
	ExtensionCore,
	ExtensionHandler,
	ExtensionPart,
	ExtensionRequest
} from './extension-types';
import { Again, blocksOf } from './extension-wait';
import { CONVERSION_FEERATE_MIN_PER_KW } from './lightning-conversion-quote';
import type { AssetConversionNeeds } from './lightning-conversion-reasons';
import {
	givesAbout,
	type AssetConversionCheck,
	type AssetConversionQuoteView
} from './lightning-conversion-start';
import { conversionFeeSats } from './lightning-conversion-terms';
import { listedChannel } from './lightning-dual-conversion';
import { native } from './lightning-engine';
import type { AssetLightningService } from './lightning-service';
import { DEFAULT_MAX_FEE_RATE } from './wallet';

/** Something a person should know before the switch, which stands in its way no more than that. */
interface Warning {
	code: AssetExtensionCode;
	/** Of how many. */
	count?: number;
	/** What is missing, and on whose side of the channel. */
	needs?: NonNullable<AssetExtensionSwitchCheck['needs']>;
}

/** The least and the most that one switch to an asset takes, the fee included. */
interface Bounds {
	leastSats: number;
	mostSats: number;
}

/** `GET /switch`: whether the channel could switch now, as far as the wallet can tell without asking its primary. */
export interface AssetExtensionSwitchCheck {
	can: boolean;
	reason: AssetExtensionCode | null;
	/** To an asset, what this network allows. Null where nothing limits it, as on every way back. */
	limits: Bounds | null;
	/**
	 * To an asset, about what would leave the wallet now, the fee included. The
	 * quote says it exactly. Null where no channel holds bitcoin that could.
	 */
	givesAbout: { sats: number } | null;
	/** The bitcoin that is missing for it, at least, and on whose side of the channel. */
	needs: { side: 'wallet' | 'primary'; sats: number } | null;
	/** When a quote that is in the way has ended, in milliseconds. */
	retryAt: number | null;
	/** The wallet's own time beside it: the clock of an app may be off. */
	now: number | null;
	warnings: Warning[];
}

/** `POST /switch/quote`: what a switch would do. A start gives what `gives` says, or begins nothing. */
export interface AssetExtensionSwitchQuote {
	/** The ID of the quote, and of the switch that is started with it. */
	quoteId: string;
	/** To an asset, what this network allows `gives` to be. Null where nothing limits it, as on every way back. */
	limits: Bounds | null;
	/** What leaves the wallet, the fee included. */
	gives: NonNullable<SwitchAct['gives']>;
	/** 0 sats where the units are worth less than the fee, or there are none. */
	getsAbout: NonNullable<SwitchAct['gets']>;
	feeSats: number;
	/** What of the fee the units do not cover: the wallet's bitcoin in the channel pays it. */
	feeFromBalanceSats: number;
	/** The wallet's bitcoin in the channel that is no part of the trade. */
	keepsSats: number;
	/** About what the wallet can be paid right after a switch to an asset. */
	receiveUnits: string | null;
	/** Milliseconds since the Unix epoch. No switch starts from then on. */
	expiresAt: number;
	/** The wallet's own time when it answered: the clock of an app may be off. */
	now: number;
	warnings: Warning[];
}

/** The last quote as it is kept: a restart ends none. */
interface Quote extends Omit<
	AssetExtensionSwitchQuote,
	'now' | 'warnings' | 'limits'
> {
	channelId: string;
	peer: string;
	to: string;
	assetId: string;
	satPerVbyte: number;
	/** All that the wallet had to trade. A start trades all of it, or nothing. */
	holds: string;
}
const QUOTE = `${ROWS.app}switch/quote`;

/** How long the host's own check may take. */
const CHECK_MS = 3_000;
/** How long the host is waited for before a start answers with the phase so far. */
const START_MS = 6_000;
/** How long a quote is waited for, and the asks before it. */
const ASK_MS = 20_000;
/** How long the chain server may take to have a block proved. */
const CHAIN_MS = 8_000;
/** How long the wallet's fee estimates may take to be read again. */
const ESTIMATE_MS = 5_000;
/** How old an estimate may be. */
const ESTIMATE_AGE_MS = 1_800_000;
/** How much above the fast estimate a switch pays: nobody can raise its fee once it is agreed. */
const FAST = 1.5;
/** On a network with limits, a fee of more than this part of the amount needs a word of the person's. */
const FEE_PART = 10;
/** How long after its end a switch still wants the peer back: each side ends the connection as it takes the switch over. */
const BACK_MS = 600_000;

/** The phases in which a message or a block moves a switch on. */
const MOVING: readonly SwitchPhase[] = ['agreeing', 'confirming', 'cancelling'];

const hex = (bytes: Buffer): string => bytes.toString('hex');
const bytes = (id: string): Buffer => Buffer.from(id, 'hex');

/** What the wallet gives by a quote, as the host's start takes it. */
const givenBy = ({ gives }: Quote): bigint =>
	BigInt('sats' in gives ? gives.sats : gives.units);

const missing = (
	needs: AssetConversionNeeds | undefined
): Pick<AssetExtensionSwitchCheck, 'needs'> | undefined =>
	needs && {
		needs: {
			side: needs.side === 'local' ? 'wallet' : 'primary',
			sats: Number(needs.satoshis)
		}
	};

/** The one refusal that this module looks into further. */
const BELOW: AssetExtensionCode = 'SWITCH_BELOW_LIMIT';

/** Why the host would refuse a start now, by its answer. */
const refusedBy = (
	answer: AssetConversionCheck | undefined
): AssetRefusal | undefined => {
	if (!answer) return new AssetRefusal('SWITCH_BUSY');
	if (answer.ok) return undefined;
	const { reason, needs } = answer;
	return new AssetRefusal(SWITCH_CODES[reason], undefined, missing(needs));
};

/** The refusal of a start that began nothing. The primary gives no other quote before `quote` has ended. */
const unstarted = (
	{ extensionCode, details }: AssetRefusal,
	quote?: Quote
): AssetRefusal =>
	new AssetRefusal(extensionCode, undefined, {
		...details,
		...(quote && { retryAt: quote.expiresAt }),
		started: false
	});

class Switches {
	/** The last ask for a quote: the next one waits for it. */
	private line: Promise<unknown> = Promise.resolve();
	/** The starts that run, by their quote's ID. */
	private readonly starts = new Map<string, Promise<AssetExtensionSwitch>>();
	private readonly again: Again;

	constructor(private readonly core: ExtensionCore) {
		this.again = new Again(core);
	}

	/** `GET /switch?to=` */
	async check({ query }: ExtensionRequest): Promise<AssetExtensionSwitchCheck> {
		const to = targetOf('to', query.get('to'));
		const found = await this.channel();
		let refusal = found instanceof AssetRefusal ? found : undefined;
		let spare: bigint | undefined;
		let about: ReturnType<typeof givesAbout> | undefined;
		const limits = this.boundsOf(to);
		if (!(found instanceof AssetRefusal)) {
			const answer = await this.asked(found, to);
			refusal = refusedBy(answer);
			spare = answer?.ok ? answer.spareSats : undefined;
			about = this.about(found, to);
			// The host goes by the lowest fee rate there is, and a quote by today's.
			if (limits && (answer?.ok || refusal?.extensionCode === BELOW))
				refusal = refusedBy(about?.check) ?? refusal;
			const quote = this.counted(found);
			if (!refusal && quote && !this.fits(quote, to))
				refusal = this.after(quote);
		}
		const blind = blindBy(this.core);
		const back = to === 'bitcoin';
		// Such a switch could not end, and would keep the bitcoin from being used.
		// Units come home by the way back, and they wait with it or without it.
		if (!refusal && blind && !back) refusal = new AssetRefusal(blind);
		const { needs = null, retryAt = null } = (refusal?.details ??
			{}) as Partial<AssetExtensionSwitchCheck>;
		return {
			can: !refusal,
			reason: refusal?.extensionCode ?? null,
			limits,
			givesAbout: about ? { sats: Number(about.sats) } : null,
			needs,
			retryAt,
			now: retryAt && this.core.settings.now(),
			warnings: refusal
				? []
				: [
						...this.unpaid(to),
						...this.feeShort(spare),
						...(blind ? [{ code: blind }] : [])
					]
		};
	}

	/** `POST /switch/quote` */
	async quote({ body }: ExtensionRequest): Promise<AssetExtensionSwitchQuote> {
		const to = targetOf('to', body.to);
		const named = feeRateOf(
			'satPerVbyte',
			body.satPerVbyte,
			DEFAULT_MAX_FEE_RATE
		);
		let waits = true;
		// Nobody waits any more for one whose turn comes late.
		const asked = this.line.then(() =>
			waits ? this.ask(to, named) : undefined
		);
		this.line = asked.catch(() => undefined);
		const quote = await within(asked, ASK_MS, undefined).finally(() => {
			waits = false;
		});
		if (!quote) throw new AssetRefusal('PEER_GAVE_NO_PRICE');
		if (named === undefined) this.requireFee(quote);
		const { quoteId, gives, getsAbout, feeSats, feeFromBalanceSats } = quote;
		const { keepsSats, receiveUnits, expiresAt } = quote;
		return {
			quoteId,
			limits: this.boundsOf(to),
			gives,
			getsAbout,
			feeSats,
			feeFromBalanceSats,
			keepsSats,
			receiveUnits,
			expiresAt,
			now: this.core.settings.now(),
			warnings: this.unpaid(to)
		};
	}

	/** `POST /switch/start`. A quote starts one switch, however often it is asked for. */
	async start({ body }: ExtensionRequest): Promise<AssetExtensionSwitch> {
		const id = idOf('quoteId', body.quoteId);
		const begun = this.begun(id);
		if (begun) return answerOf(this.core, begun.row);
		// Whoever asks meanwhile hears the same: that nothing began must not be
		// said of a quote that another ask is about to start.
		let start = this.starts.get(id);
		if (!start) {
			start = this.begin(id).finally(() => this.starts.delete(id));
			this.starts.set(id, start);
		}
		return start;
	}

	/** `GET /switch/status?id=` */
	find({ query }: ExtensionRequest): AssetExtensionSwitch {
		const id = idOf('id', query.get('id'));
		const act = this.begun(id);
		// A start that is still at its check may begin it in a moment.
		if (!act)
			throw new AssetRefusal(this.starts.has(id) ? 'SWITCH_BUSY' : 'NOT_FOUND');
		return answerOf(this.core, act.row);
	}

	/** Takes in what the host says now of the switches it may still say something of. */
	look(): void {
		const service = this.core.service();
		if (!service) return;
		for (const act of this.watched())
			this.tell(act, changeOf(this.core, service, act));
	}

	/** What a pass does for them. True while one moves, or waits for its peer. */
	async pass(): Promise<boolean> {
		this.look();
		const acts = this.watched();
		const away = acts.filter((act) => this.dial(act));
		for (const act of acts) await this.count(act);
		// Nothing says when the host has taken over one that has all its blocks.
		const full = acts.find(
			({ row: { phase, confirmations, needed } }) =>
				phase === 'confirming' && confirmations === needed
		);
		this.again.after(full?.row.updatedAt);
		return (
			away.length > 0 || acts.some(({ row }) => MOVING.includes(row.phase))
		);
	}

	private service(): AssetLightningService {
		const service = this.core.service();
		if (!service) throw new AssetRefusal('ASSETS_STARTING');
		return service;
	}

	/**
	 * The open ones, the newest, and the newest that has an attempt, which is
	 * the one the engine names: a reorganization can still hold one that has
	 * ended, or have one confirm that came to nothing.
	 */
	private watched(): Switch[] {
		const acts = switchesOf(this.core);
		const last = acts.findIndex(({ own }) => own.attempt);
		return acts.filter(({ open }, index) => open || !index || index === last);
	}

	private begun(id: string): Switch | undefined {
		return switchesOf(this.core).find(({ row }) => row.id === id);
	}

	/** Writes down what changed, and tells the app when it is something it shows. */
	private tell(act: Switch, change: SwitchChange): void {
		const shown = (): string => {
			const { id, phase, confirmations, held, reason } = act.row;
			return JSON.stringify({ id, phase, confirmations, held, reason });
		};
		const before = shown();
		this.core.history.change(act, change);
		if (shown() !== before) this.emit(act);
	}

	private emit({ row: { id, phase, confirmations, held } }: Switch): void {
		this.core.emit('switch', { id, phase, confirmations, held });
	}

	/** The last quote, until it ends. */
	private last(): Quote | undefined {
		const kept = this.core.storage.get(QUOTE);
		let quote: Quote | undefined;
		try {
			quote = kept ? (JSON.parse(kept) as Quote) : undefined;
		} catch {
			// The primary still knows it, and refuses the next ask.
		}
		return quote && quote.expiresAt > this.core.settings.now()
			? quote
			: undefined;
	}

	/** The quote a start names, where nothing of this module's is in its way. */
	private startable(id: string): Quote {
		const quote = this.last();
		if (quote?.quoteId !== id) throw new AssetRefusal('QUOTE_EXPIRED');
		const refusal = this.inTheWay(quote.channelId);
		if (refusal) throw refusal;
		return quote;
	}

	/** What refuses every other switch of the channel while one is open. */
	private inTheWay(channelId: string): AssetRefusal | undefined {
		const act = switchesOf(this.core).find(
			({ own, open }) => open && own.channelId === channelId
		);
		return (
			act &&
			new AssetRefusal(act.row.held ? 'CHANNEL_HELD' : 'SWITCH_IN_PROGRESS')
		);
	}

	/** The last quote, while the primary gives the channel no other: until it ends, or the host has used it. */
	private counted(channelId: string): Quote | undefined {
		const quote = this.last();
		if (quote?.channelId !== channelId) return undefined;
		return this.begun(quote.quoteId)?.own.attempt ? undefined : quote;
	}

	/** Whether a quote answers an ask too. One that has started a switch answers none. */
	private fits(quote: Quote, to: string, named?: number): boolean {
		return (
			quote.to === to &&
			(named === undefined || named === quote.satPerVbyte) &&
			!this.begun(quote.quoteId) &&
			this.stands(quote)
		);
	}

	/** Whether the wallet has what a quote was made for. A payment changes that. */
	private stands({ channelId, to, holds }: Quote): boolean {
		return this.holds(channelId, to) === holds;
	}

	/** All that a switch would trade now: the units, or the bitcoin in msat. */
	private holds(channelId: string, to: string): string {
		const id = bytes(channelId);
		return String(
			to === 'bitcoin'
				? this.service()
						.channels()
						.find((view) => view.channelId?.equals(id))?.assets?.[0]?.local
				: listedChannel(this.core.node()!, id)?.localBalanceMsat
		);
	}

	/** The limits of a switch to `to`. */
	private boundsOf(to: string): Bounds | null {
		const { limits } = this.core.network;
		if (!limits || to === 'bitcoin') return null;
		const { leastSats, mostSats } = limits;
		return { leastSats, mostSats };
	}

	/** Of a channel that holds bitcoin: what a switch to an asset would take now, at the fee rate that a quote goes by. */
	private about(
		channelId: string,
		to: string
	): ReturnType<typeof givesAbout> | undefined {
		const { node, network } = this.core;
		const row = listedChannel(node()!, bytes(channelId));
		return !row || row.auxiliary || to === 'bitcoin'
			? undefined
			: givesAbout(row, this.feeratePerKw(), network.limits);
	}

	/**
	 * Refuses a quote whose fee is much for its amount, until the rate of it is
	 * named: the primary holds to the quote, and a second ask is given the same.
	 */
	private requireFee(quote: Quote): void {
		if (!this.core.network.limits) return;
		const { gives, getsAbout, feeSats, feeFromBalanceSats } = quote;
		const { satPerVbyte, expiresAt: retryAt } = quote;
		const amount =
			'sats' in gives
				? gives.sats
				: // What the units are worth.
					(getsAbout as { sats: number }).sats + feeSats - feeFromBalanceSats;
		if (feeSats * FEE_PART > amount)
			throw new AssetRefusal('SWITCH_FEE_HIGH', undefined, {
				feeSats,
				satPerVbyte,
				retryAt
			});
	}

	private after({ expiresAt: retryAt }: Quote): AssetRefusal {
		return new AssetRefusal('SWITCH_BUSY', undefined, { retryAt });
	}

	/** The ID of the wallet's one channel, or why it has none to switch now. */
	private async channel(): Promise<string | AssetRefusal> {
		const { unit, channel, send } = await stateOf(this.core);
		if (!channel)
			// Without a channel, `send` always says why.
			return new AssetRefusal(unit ? 'SEVERAL_CHANNELS' : send.reason!);
		if (channel.closing) return new AssetRefusal('CHANNEL_CLOSING');
		return this.inTheWay(channel.channelId) ?? channel.channelId;
	}

	/** What the host says of a start now, or nothing in time. Its primary is not asked. */
	private asked(
		channelId: string,
		to: string
	): Promise<AssetConversionCheck | undefined> {
		return within(
			this.service().canConvert(
				bytes(channelId),
				to === 'bitcoin' ? 'to-bitcoin' : bytes(to)
			),
			CHECK_MS,
			undefined
		);
	}

	/** What a caller is refused with for an error of the host's. */
	private refusal(error: unknown): AssetRefusal {
		const { details } = error as {
			details?: { needs?: AssetConversionNeeds; wait?: 'day' };
		};
		if (details?.wait)
			return new AssetRefusal('PRIMARY_DAILY_LIMIT', undefined, {
				retryAt: dayEnds(this.core.settings.now())
			});
		const code = switchCodeFor(error);
		// Only the log can say which step of the host's it was.
		if (code === 'SWITCH_FAILED' || isOpenQuestion(code))
			this.core.fault(error);
		return new AssetRefusal(code, undefined, missing(details?.needs));
	}

	/** What the next ask of the line is given: the quote the primary holds to, or a new one. */
	private async ask(to: string, named?: number): Promise<Quote> {
		const { core } = this;
		const id = await this.channel();
		if (id instanceof AssetRefusal) throw id;
		const given = this.counted(id);
		if (given && this.fits(given, to, named)) return given;
		const refusal = refusedBy(await this.asked(id, to));
		if (refusal) throw refusal;
		if (given) throw this.after(given);
		const back = to === 'bitcoin';
		if (!back) await this.seesBlocks();
		const satPerVbyte = await this.feeRate(named);
		const channelId = bytes(id);
		// The host refuses a channel that is gone by now, and estimates by what is
		// there at the call.
		const row = listedChannel(core.node()!, channelId);
		const holds = this.holds(id, to);
		let view: AssetConversionQuoteView;
		try {
			view = await this.service().quoteConversion({
				channelId,
				...(back ? {} : { asset: bytes(to) }),
				feeRate: satPerVbyte
			});
		} catch (error) {
			const said = this.refusal(error);
			const last = this.last();
			throw said.extensionCode === 'SWITCH_BUSY' && last
				? this.after(last)
				: said;
		}
		const { assetId, estimate } = view;
		const { bitcoinMsat } = estimate;
		const { gives, gets, feeFromBalanceSats } = sidesOf(to, assetId, estimate);
		/** What leaves the wallet's bitcoin: the trade to an asset, and on the way back what of the fee the units do not cover. */
		const spent = back ? -bitcoinMsat : bitcoinMsat;
		const kept = BigInt(row!.localBalanceMsat) - (spent > 0n ? spent : 0n);
		const quote: Quote = {
			quoteId: hex(view.quoteId),
			gives,
			getsAbout: gets,
			feeSats: Number(view.feeSats),
			feeFromBalanceSats,
			keepsSats: Number(kept / 1000n),
			receiveUnits: back ? null : String(view.receiveUnits),
			expiresAt: Number(view.expiresAt) * 1000,
			channelId: id,
			peer: hex(view.peer),
			to,
			assetId: hex(assetId),
			satPerVbyte,
			holds
		};
		core.storage.set(QUOTE, JSON.stringify(quote));
		return quote;
	}

	/** Refuses where no block can be proved now: a switch to an asset could not end. */
	private async seesBlocks(): Promise<void> {
		const { core } = this;
		try {
			const late = await within(
				core.lookAtBlocks(() => true),
				CHAIN_MS,
				'late'
			);
			if (late) throw new AssetRefusal('CHAIN_NO_ANSWER');
		} catch (error) {
			// What was found stands in `failing` from the next pass on.
			core.ask();
			throw error;
		}
	}

	/** In sat/vB. The host refuses the start of one below the wallet's estimate for six blocks. */
	private async feeRate(named?: number): Promise<number> {
		const { wallet, fault } = this.core;
		await within(wallet.updateFeeEstimates(), ESTIMATE_MS, undefined).catch(
			fault
		);
		const { fast, normal, timestamp } = wallet.feeEstimates;
		const rate = named ?? fast * FAST;
		// By the clock the wallet notes them with.
		if (
			Date.now() - timestamp <= ESTIMATE_AGE_MS &&
			rate >= normal &&
			rate <= DEFAULT_MAX_FEE_RATE
		)
			return rate;
		throw new AssetRefusal('SWITCH_FEERATE');
	}

	/** Starts the switch of a quote that has no row, and gives its phase after a while. */
	private async begin(id: string): Promise<AssetExtensionSwitch> {
		let act: Switch;
		let service: AssetLightningService;
		let gives: bigint;
		try {
			const { channelId, to } = this.startable(id);
			const refusal = refusedBy(await this.asked(channelId, to));
			// Read again before anything is said: a node that was built anew
			// meanwhile may have begun it, and then this one reads nothing more.
			const given = this.startable(id);
			if (refusal) throw refusal;
			// Nothing is on record of it yet. What changes from here on the host
			// finds, by the amount.
			if (!this.stands(given))
				throw new AssetRefusal('SWITCH_CHANGED', undefined, {
					retryAt: given.expiresAt
				});
			gives = givenBy(given);
			// Nothing is waited for from here to the host's call.
			service = this.service();
			act = this.write(given);
		} catch (error) {
			throw error instanceof AssetRefusal ? unstarted(error) : error;
		}
		const refusal = await within(
			this.run(act, service, gives),
			START_MS,
			undefined
		);
		if (refusal) throw refusal;
		return answerOf(this.core, act.row);
	}

	/** Writes the row of a switch, which has not begun before that. */
	private write({
		quoteId: id,
		to,
		assetId,
		feeSats,
		satPerVbyte,
		channelId,
		peer
	}: Quote): Switch {
		const act = this.core.history.add<SwitchAct, SwitchOwn>(
			{ ...NEW_SWITCH, id, to, assetId, feeSats, satPerVbyte },
			{ channelId, peer },
			true
		);
		// Before anybody is told: who hears of it may ask at once how it stands.
		this.core.starting.add(id);
		this.emit(act);
		return act;
	}

	/** Calls the host for a row, once. Gives what the caller is refused with, if the host refused. */
	private async run(
		act: Switch,
		service: AssetLightningService,
		gives: bigint
	): Promise<AssetRefusal | undefined> {
		const { core } = this;
		const { id } = act.row;
		const { channelId } = act.own;
		let refusal: AssetRefusal | undefined;
		try {
			await service.startConversion({
				channelId: bytes(channelId),
				quoteId: bytes(id),
				gives
			});
		} catch (error) {
			refusal = this.refusal(error);
		}
		core.starting.delete(id);
		try {
			this.tell(act, changeOf(core, service, act, refusal?.extensionCode));
		} catch (error) {
			core.fault(error);
		}
		core.ask();
		const { phase } = act.row;
		if (refusal && phase === 'returned')
			return unstarted(refusal, this.counted(channelId));
		// The host has it in spite of what it said, or nobody can tell now.
		return act.own.attempt && phase !== 'uncertain' ? undefined : refusal;
	}

	/** Counts the blocks of a switch that waits for them. */
	private async count(act: Switch): Promise<void> {
		const { txid, phase, held, needed } = act.row;
		// One that is held may have lost its block, or got one late.
		const waits =
			phase === 'confirming' ||
			(held && (phase === 'uncertain' || phase === 'done'));
		if (!txid || !waits) return;
		const confirmations = await blocksOf(
			this.core,
			txid,
			needed,
			!!act.row.confirmations
		);
		// The host may have moved it on meanwhile.
		if (act.row.phase !== phase || act.row.txid !== txid) return;
		this.tell(act, { row: { confirmations } });
	}

	/** Has the app connect the peer that a switch needs. True while it is away. */
	private dial({ row: { phase, updatedAt }, own: { peer } }: Switch): boolean {
		const over =
			(phase === 'done' || phase === 'returned') &&
			this.core.settings.now() - updatedAt < BACK_MS;
		return (over || MOVING.includes(phase)) && this.core.dial(peer);
	}

	/** The fee rate of a quote that names none, in sat/kw, by the estimate at hand. The lowest there is where that is old. */
	private feeratePerKw(): number {
		const { fast, timestamp } = this.core.wallet.feeEstimates;
		const known = Date.now() - timestamp <= ESTIMATE_AGE_MS;
		return Math.max(
			CONVERSION_FEERATE_MIN_PER_KW,
			known ? Math.ceil(250 * fast * FAST) : 0
		);
	}

	/**
	 * What the wallet's bitcoin in the channel lacks of the fee of a switch back
	 * to bitcoin, by the estimate at hand: once its units are spent, it cannot
	 * switch back until it is paid. `spare` is what it can pay of the fee.
	 */
	private feeShort(spare: bigint | undefined): Warning[] {
		if (spare === undefined) return [];
		const fee = conversionFeeSats(this.feeratePerKw());
		return fee > spare
			? [
					{
						code: 'SWITCH_FEE_SHORT',
						needs: { side: 'wallet', sats: Number(fee - spare) }
					}
				]
			: [];
	}

	/** Invoices in the unit the wallet leaves, which nobody can pay after the switch. */
	private unpaid(to: string): Warning[] {
		const { core } = this;
		const node = core.node()!;
		const units = this.service().invoices();
		const now = core.settings.now() / 1000;
		const count =
			to === 'bitcoin'
				? units.filter(({ status }) => status === 'open').length
				: (node.listInvoices?.() ?? []).filter(
						({ paymentHash, createdAt, expiry, cancelledAt, bolt12 }) =>
							!cancelledAt &&
							!bolt12 &&
							createdAt! + expiry! > now &&
							!units.some((unit) => hex(unit.paymentHash) === paymentHash) &&
							// Of one that was paid the engine forgets the record in time.
							node.getPayment(bytes(paymentHash))?.status ===
								native.node.PaymentStatus.PENDING
					).length;
		return count ? [{ code: 'UNPAID_INVOICES', count }] : [];
	}
}

/** Switching the wallet's channel between bitcoin and an asset. */
export const switches: ExtensionPart = {
	role: 'wallet',
	routes: [
		{
			method: 'GET',
			path: '/switch',
			scopes: ['readonly'],
			summary: 'Whether the channel can switch to an asset, or back to bitcoin'
		},
		{
			method: 'POST',
			path: '/switch/quote',
			summary: 'What a switch of the channel gives, gets and costs'
		},
		{
			method: 'POST',
			path: '/switch/start',
			idempotent: true,
			summary: 'Starts the switch of a quote'
		},
		{
			method: 'GET',
			path: '/switch/status',
			scopes: ['readonly'],
			summary: 'A switch by the ID of its quote, and how it stands'
		}
	],
	events: ['switch'],
	attach(core) {
		const all = new Switches(core);
		/** What a route answers is as the host has it now. */
		const looked =
			(handler: ExtensionHandler): ExtensionHandler =>
			(request) => {
				try {
					all.look();
				} catch (error) {
					core.fault(error);
				}
				return handler(request);
			};
		return {
			handlers: {
				'GET /switch': looked((request) => all.check(request)),
				'POST /switch/quote': looked((request) => all.quote(request)),
				'POST /switch/start': looked((request) => all.start(request)),
				'GET /switch/status': looked((request) => all.find(request))
			},
			steps: [{ name: 'switch', run: () => all.pass() }],
			onEvent(event): void {
				if (event.type !== 'conversion') return;
				// The pass counts its blocks, and may wait for the chain server.
				core.ask();
				all.look();
			}
		};
	}
};
