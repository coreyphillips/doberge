import {
	ASSET_EXTENSION_CODES,
	AssetRefusal,
	codeFor,
	dayEnds,
	isOpenQuestion,
	type AssetExtensionCode
} from './extension-codes';
import type { HoldAct } from './extension-history';
import {
	channelOfHold,
	holdsOf,
	type Hold,
	type HoldOwn
} from './extension-holding';
import { assetIdOf, idOf, unitsOf } from './extension-params';
import { Quotes, serviceOf } from './extension-quotes';
import {
	assetIn,
	everyChannel,
	stateOf,
	stoppedBy,
	type AssetExtensionChannel,
	type AssetExtensionState,
	type Channel
} from './extension-reads';
import { switchesOf, type Switch } from './extension-standing';
import type {
	ExtensionCore,
	ExtensionPart,
	ExtensionRequest
} from './extension-types';
import { Again, blocksOf, connection, switchRate } from './extension-wait';
import { listingFacts } from './lightning-conversion-start';
import {
	CONVERSION_LOCK_DEPTH,
	conversionFeeSats,
	conversionKeepMsat,
	conversionNeedsMsat
} from './lightning-conversion-terms';
import type { AssetHoldAnswer, AssetHoldAsk } from './lightning-discovery';
import {
	native,
	type ConversionChannelInfo,
	type IPaymentInfo
} from './lightning-engine';

/** `POST /hold/quote`: what it takes to hold an asset that the wallet has no channel for. */
export interface AssetExtensionHoldQuote {
	quoteId: string;
	assetId: string;
	/** What goes over from the bitcoin channel into the new one. */
	movesSats: number;
	/** All fees together: that of the switch, which is in `movesSats`, and what the primary takes for the payment. */
	feeSats: number;
	/** What stays the wallet's bitcoin in the new channel. */
	keepsSats: number;
	/** What buys the first units in the switch: max(0, inside + movesSats - keepsSats - switchFee). */
	buysSats: number;
	/** About how many units it can receive in it at once. */
	receiveUnits: string;
	/** How many blocks it takes at the least. */
	blocks: number;
	/** In milliseconds. */
	expiresAt: number;
	/** The wallet's own time when it answered: the clock of an app may be off. */
	now: number;
}
/** `POST /hold`: an asset that gets its first channel, and how far that is. */
export interface AssetExtensionHold extends Omit<
	HoldAct,
	'kind' | 'updatedAt'
> {
	/** The wallet's own time when it answered: the clock of an app may be off. */
	now: number;
}

interface Quote {
	quoteId: string;
	expiresAt: number;
	blocks: number;
	row: Pick<
		HoldAct,
		| 'assetId'
		| 'movesSats'
		| 'feeSats'
		| 'keepsSats'
		| 'buysSats'
		| 'receiveUnits'
	>;
	own: HoldOwn;
}
/** What the primary says of a channel, all of it there. */
type Terms = Required<Omit<AssetHoldAnswer, 'refusal' | 'channelId'>> & {
	channelId?: Buffer;
};

const QUOTE_MS = 600_000;
/** How long an act waits for what passes by itself, before its channel is switched. */
const LONG_MS = 172_800_000;
/** How long for sats that other payments hold, or that have only just come. */
const SHORT_MS = 600_000;
/** How many payments may come to nothing. */
const TRIES = 3;
/** How many switches may, where none says why: a stop of either side ends one like that. */
const SWITCH_TRIES = 10;
/** What an engine asks of every opening that does not say. */
const OPENING_BLOCKS = 3;

/** What passes by itself, and is waited for. Anything else ends an act. */
const PASSING: readonly AssetExtensionCode[] = [
	'ASSETS_STARTING',
	'WALLET_ERROR',
	'CHAIN_NO_ANSWER',
	'CHAIN_SILENT',
	'PEER_UNREACHABLE',
	'PEER_GAVE_NO_PRICE',
	// Another channel took its coins, and what is left of them comes with a block.
	'PRIMARY_SHORT',
	'QUOTES_OUT',
	'QUOTE_EXPIRED',
	'CHANNEL_SETTLING',
	'SWITCH_BUSY',
	'SWITCH_CHANGED',
	'SWITCH_FEERATE'
];
const OPEN = ['starting', 'agreeing', 'confirming', 'cancelling'];

const { PaymentDirection, PaymentStatus } = native.node;

const hex = (bytes: Buffer): string => bytes.toString('hex');
const bytes = (id: string): Buffer => Buffer.from(id, 'hex');
/** The wallet's sats in a channel. */
const satsIn = ({ row }: Channel): number =>
	Number((row.localBalanceMsat ?? 0n) / 1000n);
/** Whether `value` is at most a tenth more than what was agreed to. */
const isAgreed = (value: number, agreed: number): boolean =>
	10 * value <= 11 * agreed;
/** Whether what is in a channel is about what a hold needs there. All above it is switched too. */
const isLittle = (sats: number, needs: number): boolean => sats <= 2 * needs;

/** What a hold takes of the wallet, in sats. */
interface Amounts {
	/** What has to be the wallet's in the channel: what stays, the switch's fee, and what buys a unit. */
	needs: number;
	keeps: number;
	switchFee: number;
}

/** An asset that gets its first channel, in one act that goes on over restarts. */
class Holds {
	private readonly quotes: Quotes<Quote>;
	private readonly again: Again;
	/** The payment of one act at a time. */
	private paying = false;
	private over = false;

	constructor(private readonly core: ExtensionCore) {
		this.quotes = new Quotes(core.settings.now, core.history);
		this.again = new Again(core);
	}
	stop(): void {
		this.over = true;
		this.again.after(undefined);
	}

	/** `POST /hold/quote` */
	async quote({ body }: ExtensionRequest): Promise<AssetExtensionHoldQuote> {
		const assetId = assetIdOf(body.assetId);
		const wants =
			body.receiveUnits === undefined
				? undefined
				: unitsOf('receiveUnits', body.receiveUnits);
		const { quoteId, row, blocks, expiresAt, now } = await this.quotes.give(
			this.ask(assetId, wants)
		);
		return { quoteId, ...row, blocks, expiresAt, now };
	}

	/** `POST /hold`. A quote begins one act, however often it is asked for. */
	async begin({ body }: ExtensionRequest): Promise<AssetExtensionHold> {
		const id = idOf('quoteId', body.quoteId);
		const begun = this.find(id);
		if (begun) return this.answer(begun);
		const { row, own } = this.quotes.take(id);
		const state = await stateOf(this.core);
		// Another ask may have begun it meanwhile. From here on nothing is waited for.
		const other = this.find(id);
		if (other) return this.answer(other);
		this.requireNew(state, row.assetId);
		const isFree = ({ channelId }: AssetExtensionChannel): boolean =>
			channelId === own.there;
		// Another act has taken the channel that it was worked out for.
		if (own.there && !state.bitcoinChannels.some(isFree))
			throw new AssetRefusal('QUOTE_EXPIRED');
		if (row.movesSats)
			this.sourceFor(
				own.peer,
				row.movesSats + own.forwardSats,
				this.promised()
			);
		const act = this.core.history.add<HoldAct, HoldOwn>(
			{
				kind: 'hold',
				id,
				phase: 'asking',
				...row,
				units: null,
				channelId: null,
				txid: null,
				confirmations: null,
				needed: this.openingBlocks(),
				reason: null
			},
			own,
			true
		);
		this.emit(act);
		this.core.ask();
		return this.answer(act);
	}

	/** `POST /hold/cancel`. Cancels a hold in `asking` or `opening`, idempotently. */
	cancel({ body }: ExtensionRequest): AssetExtensionHold {
		const hasId = body.id !== undefined;
		const hasAsset = body.assetId !== undefined;
		if (hasId === hasAsset)
			throw new AssetRefusal(
				'INVALID_PARAMS',
				'provide exactly one of id or assetId'
			);
		let act: Hold | undefined;
		if (hasId) {
			const id = idOf('id', body.id);
			act = this.find(id);
		} else {
			const assetId = assetIdOf(body.assetId);
			act = holdsOf(this.core).find(({ row }) => row.assetId === assetId);
		}
		if (!act) throw this.core.history.none('NOT_FOUND');
		if (act.row.phase === 'cancelled') return this.answer(act);
		if (act.row.phase !== 'asking' && act.row.phase !== 'opening')
			throw new AssetRefusal('HOLD_CANNOT_CANCEL');
		this.change(act, {
			row: { phase: 'cancelled', reason: null, confirmations: null },
			open: false
		});
		this.core.emit('state', {});
		return this.answer(act);
	}

	private find(id: string): Hold | undefined {
		return holdsOf(this.core).find(({ row }) => row.id === id);
	}
	private answer({
		row: { kind: _kind, updatedAt: _updatedAt, ...row }
	}: Hold): AssetExtensionHold {
		return { ...row, now: this.core.settings.now() };
	}
	private emit({ row }: Hold): void {
		const { id, phase, confirmations, assetId } = row;
		this.core.emit('hold', { id, phase, confirmations, assetId });
	}
	/** Writes down what changed, and tells the app when it is something it shows. */
	private change(
		act: Hold,
		change: { row?: Partial<HoldAct>; own?: Partial<HoldOwn>; open?: boolean }
	): void {
		const shown = ({ row }: Hold): string =>
			[row.phase, row.confirmations, row.reason].join();
		const before = shown(act);
		this.core.history.change(act, change);
		if (shown(act) !== before) this.emit(act);
	}

	/** Refuses an asset that is no new one. */
	private requireNew(state: AssetExtensionState, assetId: string): void {
		const { history } = this.core;
		const reason = state.offers?.reason;
		if (reason === 'NO_PRIMARY' || reason === 'PRIMARY_UNSUPPORTED')
			throw new AssetRefusal(reason);
		const { channels } = assetIn(state, assetId);
		// It may be one whose row does not read.
		const acts = holdsOf({ history: history.whole() });
		if (acts.some(({ row, open }) => open && row.assetId === assetId))
			throw new AssetRefusal('HOLD_IN_PROGRESS');
		if (channels.some(({ closing }) => !closing))
			throw new AssetRefusal('ASSET_HELD');
	}

	private async ask(assetId: string, wants?: bigint): Promise<Quote> {
		const { core } = this;
		serviceOf(core);
		const state = await stateOf(core);
		this.requireNew(state, assetId);
		const peer = (await core.primaryPeer())!;
		const satPerVbyte = await switchRate(core);
		// The smallest channel there is says what is little, at any price.
		const there = state.bitcoinChannels.find(({ channelId, closing, sats }) => {
			const channel = this.channel(channelId);
			return (
				channel?.word !== 'failed' &&
				!closing &&
				isLittle(
					sats ?? Infinity,
					this.amounts(Number(channel?.row.fundingSatoshis), 0n, satPerVbyte)
						.needs
				)
			);
		})?.channelId;
		const terms = await this.termsOf(peer, {
			assetId: bytes(assetId),
			units: wants,
			channelId: there ? bytes(there) : undefined
		}).catch(async (error: unknown) => {
			// An older primary leaves this question alone, and answers every other.
			const isSilent = codeFor(error) === 'PEER_UNREACHABLE';
			if (isSilent && connection(core, peer) && (await this.lists(peer)))
				throw new AssetRefusal('PRIMARY_OUTDATED');
			throw error;
		});
		const channel = terms.channelId && this.channel(hex(terms.channelId));
		const amounts = this.amounts(
			Number(terms.capacitySats),
			terms.unitMsat,
			satPerVbyte,
			channel
		);
		const inside = channel ? satsIn(channel) : 0;
		const movesSats = Math.max(0, amounts.needs - inside);
		const buysSats = Math.max(
			0,
			inside + movesSats - amounts.keeps - amounts.switchFee
		);
		const forwardSats = forwardFor(terms, movesSats);
		if (movesSats)
			this.sourceFor(peer, movesSats + forwardSats, this.promised());
		const isOpen = channel && channel.word !== 'opening';
		return {
			quoteId: hex(
				Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32)))
			),
			expiresAt: core.settings.now() + QUOTE_MS,
			blocks: (isOpen ? 0 : this.openingBlocks()) + CONVERSION_LOCK_DEPTH,
			row: {
				assetId,
				movesSats,
				feeSats: amounts.switchFee + forwardSats,
				keepsSats: amounts.keeps,
				buysSats,
				receiveUnits: String(terms.units)
			},
			own: {
				peer,
				...(wants && { wants: String(wants) }),
				needs: amounts.needs,
				forwardSats,
				...(channel && { there: hex(channel.row.channelId) })
			}
		};
	}
	private async lists(peer: string): Promise<boolean> {
		try {
			await serviceOf(this.core).listPeerAssetIds(bytes(peer));
			return true;
		} catch {
			return false;
		}
	}

	/** What the primary says to an ask. A refusal, its silence too, is thrown. */
	private async termsOf(peer: string, ask: AssetHoldAsk): Promise<Terms> {
		const { core } = this;
		if (!connection(core, peer)) {
			core.dial(peer);
			throw new AssetRefusal('PEER_UNREACHABLE');
		}
		let answer: AssetHoldAnswer;
		try {
			answer = await serviceOf(core).askToHold(bytes(peer), ask);
		} catch (error) {
			core.fault(error);
			throw new AssetRefusal('PEER_UNREACHABLE');
		}
		const { refusal, ...terms } = answer;
		if (refusal === 'PRIMARY_DAILY_LIMIT')
			throw new AssetRefusal(refusal, undefined, {
				retryAt: dayEnds(core.settings.now())
			});
		const isWhole = [
			terms.capacitySats,
			terms.units,
			terms.unitMsat,
			terms.feeBaseMsat,
			terms.feePpm
		].every((value) => value !== undefined);
		if (refusal !== undefined || !isWhole)
			throw new AssetRefusal(
				Object.keys(ASSET_EXTENSION_CODES).includes(refusal!)
					? (refusal as AssetExtensionCode)
					: 'PRIMARY_DECLINED'
			);
		return terms as Terms;
	}

	/** What the switch of a channel takes, its fee and the price of a unit as they are now. */
	private amounts(
		capacity: number,
		unitMsat: bigint,
		satPerVbyte: number,
		channel?: Channel
	): Amounts {
		const { limits } = this.core.network;
		const feeratePerKw = Math.ceil(250 * satPerVbyte);
		const switchFee = Number(conversionFeeSats(feeratePerKw));
		// A tenth more than a unit costs now, in whole sats.
		const buys = Number((11n * unitMsat + 9_999n) / 10_000n) || 1;
		const gives = Math.max(switchFee + buys, limits?.leastSats ?? 0);
		const facts = listingFacts(
			{
				isOpener: false,
				fundingSatoshis: BigInt(capacity),
				localBalanceMsat: 0n,
				remoteBalanceMsat: 0n,
				...channel?.row
			} as ConversionChannelInfo,
			feeratePerKw
		);
		const size = [
			channel?.row.isOpener === true,
			BigInt(capacity),
			facts
		] as const;
		return {
			needs: Number(
				(conversionNeedsMsat(...size, feeratePerKw, BigInt(gives)) + 999n) /
					1000n
			),
			keeps: Number(conversionKeepMsat(...size, true) / 1000n),
			switchFee
		};
	}

	/** The blocks that this node asks of a channel that its peer opens alone. */
	private openingBlocks(): number {
		return this.core.node()?.finalOpeningDepth?.(0n) ?? OPENING_BLOCKS;
	}
	private channel(id: string | null): Channel | undefined {
		const { core } = this;
		const node = core.node()!;
		return everyChannel(core, node, serviceOf(core)).find(
			({ row }) => hex(row.channelId) === id
		);
	}

	/** What the open acts that have not paid yet take of the bitcoin channel. */
	private promised(): number {
		return holdsOf(this.core)
			.filter(
				({ open, row, own }) =>
					open && row.phase !== 'switching' && !own.payment?.hash
			)
			.reduce(
				(sum, { row, own }) =>
					sum + (row.movesSats ? row.movesSats + own.forwardSats : 0),
				0
			);
	}
	/** The ordinary channel with the primary that has the most to spend. Refuses where that is too little. */
	private sourceFor(peer: string, sats: number, promised = 0): Buffer {
		const { core } = this;
		const node = core.node()!;
		const ordinary = everyChannel(core, node, serviceOf(core)).filter(
			({ row, word, over }) =>
				row.peerPubkey === peer &&
				!row.auxiliary &&
				!!node.getRawChannel(row.channelId) &&
				!over &&
				word !== 'closing' &&
				word !== 'failed'
		);
		if (!ordinary.length) throw new AssetRefusal('BITCOIN_CHANNEL_MISSING');
		const spendable = ({ row }: Channel): bigint =>
			(row as { spendableOutboundMsat?: bigint }).spendableOutboundMsat ?? 0n;
		const [most] = ordinary
			.filter(({ word }) => word === 'open')
			.sort((a, b) => Number(spendable(b) - spendable(a)));
		if (!most) throw new AssetRefusal('CHANNEL_SETTLING');
		const missing = 1000n * BigInt(sats + promised) - spendable(most);
		if (missing > 0n)
			throw new AssetRefusal('BITCOIN_CHANNEL_SHORT', undefined, {
				needs: { side: 'wallet', sats: Number((missing + 999n) / 1000n) }
			});
		return most.row.channelId;
	}

	/** Takes every act as far as it goes now. True while one is open. */
	async pass(): Promise<boolean> {
		const { core } = this;
		if (!core.service()) return false;
		const open = holdsOf(core)
			.filter((act) => act.open)
			.reverse();
		let fault: unknown;
		for (const act of open)
			try {
				while (!this.over && act.open && (await this.step(act)));
			} catch (error) {
				// The others go on all the same.
				fault ??= error;
			}
		if (this.over) return false;
		// Nobody tells of an answer, and of a payment's end, that came late.
		const waiting = open.filter(
			({ row: { phase }, open: isOpen }) =>
				isOpen && (phase === 'asking' || phase === 'filling')
		);
		this.again.after(
			waiting.length
				? Math.max(...waiting.map(({ row }) => row.updatedAt))
				: undefined
		);
		if (fault !== undefined) throw fault;
		return open.some((act) => act.open);
	}

	/** One step of an act. True where the next can be tried at once. */
	private async step(act: Hold): Promise<boolean> {
		try {
			switch (act.row.phase) {
				case 'asking':
					return await this.asking(act);
				case 'opening':
					return await this.opening(act);
				case 'filling':
					return await this.filling(act);
				default:
					return await this.switching(act);
			}
		} catch (error) {
			if (this.over || !act.open) return false;
			const code = codeFor(error);
			if (!PASSING.includes(code)) return this.fail(act, code);
			this.wait(act, code);
			// A fault of the wallet's own stands in `failing` too.
			if (isOpenQuestion(code)) throw error;
			return false;
		}
	}

	private fail(act: Hold, reason: AssetExtensionCode): false {
		this.change(act, {
			row: { phase: 'failed', reason, confirmations: null },
			open: false
		});
		return false;
	}
	/** Says what an act waits for, if it is more than blocks or an answer. Nothing waits for ever. */
	private wait(act: Hold, reason: AssetExtensionCode | null): false {
		const age = Math.abs(this.core.settings.now() - act.row.at);
		if (age >= LONG_MS) return this.fail(act, reason ?? 'HOLD_FAILED');
		this.change(act, { row: { reason } });
		return false;
	}

	/** Whether an act has waited for the same for some minutes. */
	private hasWaited({ row }: Hold, reason: AssetExtensionCode): boolean {
		const { reason: known, since } = row;
		const age = Math.abs(this.core.settings.now() - (since ?? 0));
		return known === reason && age >= SHORT_MS;
	}

	/** Asks for the channel until the primary has named it. */
	private async asking(act: Hold): Promise<boolean> {
		const { channelId: named } = await this.agreed(act);
		if (!act.open) return false;
		const channelId = named && hex(named);
		// One that the act has just missed is not here now either: only a later ask may help.
		if (
			!channelId ||
			(channelId === act.row.channelId && !this.channel(channelId))
		)
			return this.wait(act, null);
		this.change(act, {
			row: { phase: 'opening', channelId, reason: null }
		});
		return true;
	}
	/** What the primary says to the act now: nothing is paid over its refusal. */
	private agreed(act: Hold): Promise<Terms> {
		const { row, own } = act;
		const channelId = channelOfHold(act);
		return this.termsOf(own.peer, {
			assetId: bytes(row.assetId),
			id: bytes(row.id),
			units: own.wants === undefined ? undefined : BigInt(own.wants),
			channelId: channelId ? bytes(channelId) : undefined
		});
	}

	/** Waits for the blocks of the channel. */
	private async opening(act: Hold): Promise<boolean> {
		const { core } = this;
		const channel = this.channel(act.row.channelId);
		if (!channel) {
			if (act.row.confirmations) return this.fail(act, 'CHANNEL_CLOSING');
			this.wait(act, null);
			// The engine forgets an opening that it has not signed. The next ask
			// names it all the same: so the primary learns that it is not here.
			if (act.open) this.change(act, { row: { phase: 'asking', txid: null } });
			return false;
		}
		const { word } = channel;
		if (word === 'opening') {
			const { fundingTxid: txid = null, minimumDepth } = channel.row as {
				fundingTxid?: string;
				minimumDepth?: number;
			};
			const needed = minimumDepth ?? this.openingBlocks();
			const confirmations =
				txid && (await blocksOf(core, txid, needed, !!act.row.confirmations));
			if (!act.open) return false;
			this.change(act, {
				row: { txid, needed, confirmations: confirmations || 0 }
			});
			return this.wait(act, this.unlinked(act.own));
		}
		if (this.stopped(act, channel)) return false;
		const { channelId, peerPubkey } = channel.row;
		if (peerPubkey !== act.own.peer || core.node()!.getRawChannel(channelId))
			return this.fail(act, 'PRIMARY_DECLINED');
		this.change(act, {
			row: { phase: 'filling', reason: null, confirmations: null }
		});
		return true;
	}
	/** Why nothing moves, where the primary is away. It is called. */
	private unlinked({ peer }: HoldOwn): 'PEER_UNREACHABLE' | null {
		if (connection(this.core, peer)) return null;
		this.core.dial(peer);
		return 'PEER_UNREACHABLE';
	}
	/** Whether the channel of an act takes nothing now. Where it never will the act is over. */
	private stopped(act: Hold, channel: Channel | undefined): boolean {
		if (!channel || channel.over || channel.word === 'closing')
			return !this.fail(act, 'CHANNEL_CLOSING');
		const reason = stoppedBy(channel, !this.unlinked(act.own));
		if (!reason) return false;
		if (PASSING.includes(reason)) this.wait(act, reason);
		else this.fail(act, reason);
		return true;
	}

	/** Brings the sats over that the switch takes, once. */
	private async filling(act: Hold): Promise<boolean> {
		const { core } = this;
		const { payment } = act.own;
		const status = this.sent(payment?.hash);
		// However long that takes: it is out.
		if (this.paying || status === PaymentStatus.PENDING) {
			this.change(act, { row: { reason: this.unlinked(act.own) } });
			return false;
		}
		const channel = this.channel(act.row.channelId);
		if (this.stopped(act, channel)) return false;
		const inside = satsIn(channel!);
		// What is in the channel tells it, whatever became of the record.
		if (payment && inside >= payment.needs) return this.filled(act);
		const isSettled = this.hasWaited(act, 'CHANNEL_SETTLING');
		if (status === PaymentStatus.COMPLETED && !isSettled)
			return this.wait(act, 'CHANNEL_SETTLING');
		const terms = await this.agreed(act);
		if (terms.channelId && hex(terms.channelId) !== act.row.channelId)
			throw new AssetRefusal('PRIMARY_DECLINED');
		const satPerVbyte = await switchRate(core);
		const { needs, switchFee } = this.amounts(
			Number(channel!.row.fundingSatoshis),
			terms.unitMsat,
			satPerVbyte,
			channel
		);
		const moves = needs - inside;
		const { feeSats } = act.row;
		const forward = forwardFor(terms, moves);
		if (
			!isAgreed(switchFee + forward, feeSats) ||
			!isAgreed(needs, act.own.needs)
		)
			throw new AssetRefusal('HOLD_COSTS_MORE');
		if (moves <= 0) {
			this.change(act, { own: { satPerVbyte } });
			return this.filled(act);
		}
		// One that the process ended before is none.
		const tries = (payment?.tries ?? 0) + Number(status !== undefined);
		if (tries >= TRIES) throw new AssetRefusal('HOLD_FAILED');
		let from: Buffer;
		try {
			from = this.sourceFor(act.own.peer, moves + forward);
		} catch (error) {
			const code = codeFor(error);
			// Other payments hold it, and may give it back.
			if (code !== 'BITCOIN_CHANNEL_SHORT' || this.hasWaited(act, code))
				throw error;
			return this.wait(act, code);
		}
		this.change(act, { row: { reason: null } });
		// The pass goes on meanwhile.
		this.paying = true;
		void this.pay(act, {
			from,
			moves,
			most: Math.floor((11 * feeSats) / 10) - switchFee,
			payment: { needs, tries },
			satPerVbyte
		})
			.catch(core.fault)
			.finally(() => {
				this.paying = false;
				if (!this.over) core.ask();
			});
		return false;
	}
	/** How a payment is. Undefined where none was sent: until then the engine has a request of this node's own by that hash. */
	private sent(hash?: string | null): IPaymentInfo['status'] | undefined {
		const record = hash && this.core.node()!.getPayment(bytes(hash));
		return record && record.direction === PaymentDirection.OUTGOING
			? record.status
			: undefined;
	}
	private filled(act: Hold): true {
		this.change(act, {
			row: {
				phase: 'switching',
				reason: null,
				txid: null,
				confirmations: null,
				needed: CONVERSION_LOCK_DEPTH
			}
		});
		return true;
	}
	private async pay(
		act: Hold,
		{
			from,
			moves,
			most,
			payment,
			satPerVbyte
		}: {
			from: Buffer;
			moves: number;
			most: number;
			payment: { needs: number; tries: number };
			satPerVbyte: number;
		}
	): Promise<void> {
		const { core } = this;
		let hash: string | null = null;
		try {
			await core.node()!.rebalanceChannel!({
				fromChannelId: from,
				toChannelId: bytes(act.row.channelId!),
				amountSats: BigInt(moves),
				maxFeeSats: BigInt(most),
				// What it throws keeps the payment from being sent.
				onPaymentHash: (paymentHash) => {
					hash = hex(paymentHash);
					this.change(act, {
						own: { payment: { hash, ...payment }, satPerVbyte }
					});
				}
			});
		} catch (error) {
			core.fault(error);
			if (!this.over && this.sent(hash) === undefined)
				this.change(act, {
					own: {
						payment: { ...payment, hash: null, tries: payment.tries + 1 }
					}
				});
		}
	}

	/** Switches the channel as one that the person switches, and follows that to its end. */
	private async switching(act: Hold): Promise<boolean> {
		const { core } = this;
		const switched = this.switchOf(act);
		if (switched) return this.follow(act, switched);
		const channel = this.channel(act.row.channelId);
		if (this.stopped(act, channel)) return false;
		// Somebody else has paid the wallet over it, and that is no part of this.
		if (!isLittle(satsIn(channel!), act.own.needs))
			return this.fail(act, 'SWITCH_CHANGED');
		try {
			const switchId = await core.switches!.quoteFor(
				act.row.id,
				act.row.channelId!,
				act.row.assetId,
				act.own.satPerVbyte!
			);
			this.change(act, { own: { switchId } });
			await core.switches!.startOf(switchId);
		} catch (error) {
			// Where it has begun all the same, its own row says more.
			if (!this.switchOf(act)) throw error;
		}
		return true;
	}
	private switchOf({ own }: Hold): Switch | undefined {
		return own.switchId === undefined
			? undefined
			: switchesOf(this.core).find(({ row }) => row.id === own.switchId);
	}
	private follow(act: Hold, { row }: Switch): boolean {
		const { phase, units, txid, confirmations, needed, reason } = row;
		if (phase === 'done') {
			this.change(act, {
				row: { phase, units, txid, confirmations, needed, reason: null },
				open: false
			});
			return false;
		}
		if (phase === 'returned') {
			// So ends one that a stop of either side came across, too.
			const isOdd = !reason || reason === 'SWITCH_FAILED';
			const failed = (act.own.failed ?? 0) + Number(isOdd);
			if (isOdd ? failed >= SWITCH_TRIES : !PASSING.includes(reason))
				return this.fail(act, reason ?? 'SWITCH_FAILED');
			this.change(act, { own: { switchId: undefined, failed } });
			return this.wait(act, reason);
		}
		if (phase === 'closed') return this.fail(act, reason ?? 'CHANNEL_CLOSING');
		this.change(act, {
			row: {
				units,
				txid,
				confirmations: OPEN.includes(phase) ? confirmations : null,
				needed,
				reason
			}
		});
		return false;
	}
}

/** What the primary takes for a payment of so many sats, in whole ones. */
const forwardFor = (
	{ feeBaseMsat, feePpm }: Pick<Terms, 'feeBaseMsat' | 'feePpm'>,
	sats: number
): number => {
	if (sats <= 0) return 0;
	const msat = feeBaseMsat + (1000n * BigInt(sats) * feePpm) / 1_000_000n;
	return Number((msat + 999n) / 1000n);
};

/** Holding an asset that the wallet has no channel for. */
export const holds: ExtensionPart = {
	role: 'wallet',
	routes: [
		{
			method: 'POST',
			path: '/hold/quote',
			summary:
				'What it takes to hold an asset that the wallet has no channel for'
		},
		{
			method: 'POST',
			path: '/hold',
			idempotent: true,
			summary:
				'Sets up the asset of a quote: its channel, and all that goes with it'
		},
		{
			method: 'POST',
			path: '/hold/cancel',
			idempotent: true,
			summary:
				'Cancels a hold that is still in asking or opening, before funds move'
		}
	],
	events: ['hold'],
	attach(core) {
		const all = new Holds(core);
		return {
			handlers: {
				'POST /hold/quote': (request) => all.quote(request),
				'POST /hold': (request) => all.begin(request),
				'POST /hold/cancel': (request) => all.cancel(request)
			},
			steps: [{ name: 'hold', run: () => all.pass() }],
			stop: () => all.stop()
		};
	}
};
