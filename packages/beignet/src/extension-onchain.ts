import {
	address,
	asset,
	encoding,
	isTapError,
	proof,
	tapfreighter,
	tapsend,
	WalletErrorCode
} from 'doberge';
import {
	AssetRefusal,
	codeFor,
	isNotYet,
	type AssetExtensionCode
} from './extension-codes';
import type { ProofServers } from './extension-couriers';
import type { ChainSendAct, KeptAct } from './extension-history';
import type { AssetExtensionUnit } from './extension-names';
import { assetIdOf, feeRateOf, idOf, satsOf, textOf } from './extension-params';
import { waits, within } from './extension-pass';
import { Quotes, serviceOf } from './extension-quotes';
import { assetIn, everyChannel, stateOf } from './extension-reads';
import type {
	ExtensionCore,
	ExtensionPart,
	ExtensionRequest
} from './extension-types';
import {
	arrivingOf,
	finalDepth,
	Moving,
	outputsOf,
	owedOf,
	type OnChainOutput
} from './extension-units';
import { blocksOf, hasFees } from './extension-wait';
import { BeignetErrorCode } from './keys';
import { DEFAULT_MAX_FEE_RATE } from './wallet';

/*
 * Units that lie on chain, sent to an address. The library makes, signs, sends
 * and proves a transfer. This chooses the outputs, keeps one row for each
 * payment however many tries it takes, and decides after a stop. Every try of
 * a payment spends the same outputs, so only one of them can ever be in a
 * block. And nothing goes out that nobody asked for: what a stop leaves short
 * of the library's `Broadcast` is taken back, never carried on.
 */

const { SendState, TapfreighterErrorCode } = tapfreighter;
type Parcel = tapfreighter.SendParcel;

/** `POST /onchain/send/quote`: all that sending units to an address takes from the wallet. */
export interface AssetExtensionChainSendQuote {
	quoteId: string;
	assetId: string;
	unit: AssetExtensionUnit;
	/** What the address asks for. */
	units: string;
	/** What the miners get. */
	feeSats: number;
	/**
	 * The bitcoin that goes with the units. It is twice as much where no unit
	 * stays on the outputs that are spent: an output goes with what stays all
	 * the same.
	 */
	alongSats: number;
	/** `feeSats + alongSats`. */
	totalSats: number;
	/** The bitcoin that lay with the units and comes back to the wallet. */
	freedSats: number;
	/** What the wallet's balance pays. Above 0 the send takes a coin of the wallet, whose change has no block at first. */
	fromBalanceSats: number;
	satsPerVbyte: number;
	/** The proof server, as the app's own option names it. */
	courier: string;
	/** The quote of the refused send to this address whose place this one takes. */
	replaces: string | null;
	/** No send starts from then on, in milliseconds. */
	expiresAt: number;
	/** The wallet's own time when it answered: the clock of an app may be off. */
	now: number;
}

/** `POST /onchain/send` and `GET /onchain/send`: a send from the chain, and how it stands. */
export type AssetExtensionChainSend = Omit<ChainSendAct, 'kind'> & {
	/** The wallet's own time when it answered: the clock of an app may be off. */
	now: number;
};

/** `GET /onchain/send/proof`: what shows whoever was paid that it was. */
export interface AssetExtensionChainSendProof {
	quoteId: string;
	assetId: string;
	scriptKey: string;
	outPoint: string;
	/** The proof file, in hex. */
	file: string;
}

/** What an address asks for, of one that this wallet can pay. */
interface Asked {
	/** As the caller has it. */
	text: string;
	to: address.TapAddress;
	assetId: string;
	courier: string;
}
type Quote = Omit<AssetExtensionChainSendQuote, 'now'> & {
	own: { asked: Asked } & Pick<Own, 'pays' | 'outputs' | 'stays'>;
};

/** One try of a payment. */
interface Try {
	quoteId: string;
	/** Of the request that began it. */
	key?: string;
	/** The library's ID of it. */
	transfer?: string;
	feeSats: number;
	/** What the caller agreed to. */
	maxFeeSats: number;
	satsPerVbyte: number;
	/** Why it came to nothing before it could go out. */
	ended?: AssetExtensionCode;
}
/** What the module keeps of a send beside its row of the history. */
interface Own {
	/** The script that the address pays, in hex: its text can be written in more than one way. */
	pays: string;
	/** What each of the tries spends. */
	outputs: string[];
	/** What stays of it with the wallet, by asset. */
	stays: [assetId: string, units: string][];
	tries: Try[];
	/** The transfer that had the most blocks when they were counted last. */
	leads?: string;
	/** A transaction that spends the outputs and that no try of this copy has made. `output` is the one that pays the address. */
	other?: { txid: string; output: number | null };
	/** The outputs are spent for good by something else, and the library keeps a try that it does not let go of. */
	gone?: true;
	/** No later look finds anything else. */
	settled?: true;
}
type Send = KeptAct<ChainSendAct, Own>;

interface Found {
	its: Try;
	parcel?: Parcel;
}
type Known = Required<Found>;

/** Who spent the outputs of a send. */
interface Spender {
	txid: string;
	tx: proof.MsgTx;
	height: number;
}

/** The signs that an address may have: one that a wallet makes has far fewer. */
const LONGEST = 1_500;
const MAILBOX = 'authmailbox+universerpc';
const COURIERS = ['universerpc', MAILBOX];
const GOOD_MS = 120_000;
/** How long the way of a send to the network is waited for. */
const END_MS = 8_000;
const ESTIMATE_MS = 3_000;
/** So many blocks are not replaced any more. */
const DEEP = 6;
/** The bitcoin on each of the two outputs that a send makes. */
const ALONG = tapsend.DUMMY_AMT_SATS;
/** While a send is in one of these, no other goes out. */
const BUSY: readonly ChainSendAct['phase'][] = [
	'sending',
	'confirming',
	'uncertain'
];
const REFUSED: Readonly<
	Record<NonNullable<Parcel['refusedWith']>, AssetExtensionCode>
> = {
	[WalletErrorCode.FeeTooLow]: 'SEND_FEE_LOW',
	[WalletErrorCode.InputGone]: 'SEND_INPUT_GONE'
};
/** The outputs of a send are not what they were at the quote. */
const CHANGED: readonly string[] = [
	TapfreighterErrorCode.AnchorSpent,
	TapfreighterErrorCode.InputUnavailable,
	TapfreighterErrorCode.InsufficientBalance,
	TapfreighterErrorCode.ReservationConflict
];

const hex = (bytes: Buffer): string => bytes.toString('hex');
const idOfTx = (tx: proof.MsgTx): string =>
	hex(Buffer.from(proof.txid(tx)).reverse());
const txidOf = ({ signedTx }: Parcel): string | null =>
	signedTx === undefined
		? null
		: idOfTx(proof.decodeTx(Buffer.from(signedTx, 'hex')));

/** Nothing of it has reached the network. */
const isShort = ({ state }: Parcel): boolean => state < SendState.Broadcast;
const isOut = ({ state }: Parcel): boolean =>
	state === SendState.Broadcast || state === SendState.WaitTxConf;
/** It has its confirmations. */
const isProven = ({ state }: Parcel): boolean =>
	state > SendState.WaitTxConf && state <= SendState.Complete;
const mayBeOut = (parcel: Parcel): boolean =>
	parcel.state === SendState.Cancelled ? !!parcel.mayBeOut : !isShort(parcel);

const alreadySent = (phase: ChainSendAct['phase']): AssetRefusal =>
	new AssetRefusal('ALREADY_SENT', undefined, { phase });
/** What an app's own transfer is in the way with, of which only the app can say more. */
const OWN = { quoteId: null, phase: 'confirming', reason: null };
const busyWith = (act?: Send): AssetRefusal => {
	const { quoteId, phase, reason } = act?.row ?? OWN;
	return new AssetRefusal('SEND_BUSY', undefined, { quoteId, phase, reason });
};

/** The units that an address asks for on an output: of the same group, or of none. */
const unitsAt = (
	{ assetId, groupKey }: address.TapAddress,
	{ coin }: OnChainOutput
): bigint =>
	coin.assets
		.filter(
			(each) =>
				each.assetId === hex(assetId) &&
				(each.groupKey ?? '') === (groupKey ? hex(groupKey) : '')
		)
		.reduce((sum, { amount }) => sum + amount, 0n);

const short = (units: bigint): AssetRefusal =>
	new AssetRefusal('ONCHAIN_UNITS_SHORT', undefined, {
		sendableUnits: String(units)
	});

/** Sending units from the chain, and what becomes of each send. */
export class OnChainSends {
	private readonly quotes: Quotes<Quote>;
	/** The starts that have no row yet, by their quote. */
	private readonly starts = new Map<string, Promise<Send>>();
	/** The rows whose last try is on its way to the network, each with what its caller is refused with. */
	private readonly running = new Map<Send, Promise<AssetRefusal | undefined>>();
	/** What came of the last attempt to carry a transfer on: null where nothing was wrong. */
	private readonly said = new Map<string, AssetExtensionCode | null>();
	/** The blocks that a transfer had at the last count. */
	private readonly blocks = new Map<string, number>();
	/** One look after the other: the one that read first must not have the last word. */
	private looks: Promise<void> = Promise.resolve();
	private stopped = false;

	constructor(
		private readonly core: ExtensionCore,
		private readonly servers: ProofServers
	) {
		this.quotes = new Quotes(core.settings.now, core.history);
	}

	async quote({
		body
	}: ExtensionRequest): Promise<AssetExtensionChainSendQuote> {
		const id = assetIdOf(body.assetId);
		const text = textOf('address', body.address);
		const { own: _own, ...answer } = await this.quotes.give(
			this.ask(id, text, body.satsPerVbyte),
			'CHAIN_NO_ANSWER'
		);
		return answer;
	}

	/** Sends, once for a quote. It refuses only where nothing of it has left the wallet. */
	async start({
		body,
		idempotencyKey: key
	}: ExtensionRequest): Promise<AssetExtensionChainSend> {
		const until = Date.now() + END_MS;
		const quoteId = idOf('quoteId', body.quoteId);
		const maxFeeSats = satsOf('maxFeeSats', body.maxFeeSats);
		const act =
			this.begun(quoteId, key) ?? (await this.begin(quoteId, maxFeeSats, key));
		const its = this.last(act);
		const refusal = await within(
			this.running.get(act),
			Math.max(0, until - Date.now()),
			undefined
		);
		// The row says what became of an earlier try.
		if (refusal && (its.quoteId === quoteId || (key && its.key === key)))
			throw refusal;
		return this.answer(act);
	}

	async find({ query }: ExtensionRequest): Promise<AssetExtensionChainSend> {
		return this.answer(await this.sendOf(query));
	}

	/** The wallet keeps the proof of what it has sent for good. */
	async proof({
		query
	}: ExtensionRequest): Promise<AssetExtensionChainSendProof> {
		const act = await this.sendOf(query);
		const counted = act.own.other
			? undefined
			: this.counted(act, await this.found(act));
		const made =
			counted &&
			counted.parcel.state >= SendState.TransferProofs &&
			isProven(counted.parcel)
				? counted.parcel.proofs?.find((each) => each.address !== undefined)
				: undefined;
		if (!made) throw new AssetRefusal('PROOF_MISSING');
		const { assetId, scriptKey, anchorOutPoint: outPoint } = made.locator;
		const { proofs } = this.core.adapter.stores;
		const file = await proofs.getProofFile(assetId, scriptKey, outPoint);
		if (!file) throw new AssetRefusal('PROOF_MISSING');
		return {
			quoteId: act.row.quoteId,
			assetId,
			scriptKey,
			outPoint,
			file: hex(file)
		};
	}

	/**
	 * Carries on what the library has out, an app's own transfers too, and looks
	 * after each send that is not over. True while something is open.
	 */
	async pass(): Promise<boolean> {
		const { freighter } = this.core.adapter;
		this.servers.again();
		let unread: unknown;
		let named: Map<string, Send> | undefined;
		try {
			named = this.named();
		} catch (error) {
			unread = error;
		}
		const outcomes = await freighter.resume({
			filter: (parcel) => {
				if (isShort(parcel)) return false;
				const act = (named && this.named())?.get(parcel.id);
				return !act || !(act.own.gone || this.running.has(act));
			}
		});
		// Without its row nobody can tell whose a transfer is.
		if (unread) throw unread;
		const others = this.sift(
			outcomes.filter(
				({ state, error }) =>
					// A block was replaced: the step `proofs` makes the proof again.
					state !== SendState.TransferProofs ||
					!isTapError(error, TapfreighterErrorCode.InvalidState)
			)
		);
		let fault: unknown;
		for (const act of this.watched()) {
			if (this.stopped) return true;
			if (this.running.has(act)) continue;
			try {
				await this.dropOvertaken(act, outcomes);
				await this.tend(act);
				await this.count(act);
				await this.look(act);
				await this.settle(act);
			} catch (error) {
				fault ??= error;
			}
		}
		if (fault !== undefined) throw fault;
		return waits(others) || this.sends().some(({ open }) => open);
	}

	/** Another try of the same send has the block. */
	private async dropOvertaken(
		{ own }: Send,
		outcomes: readonly { id: string; error?: unknown }[]
	): Promise<void> {
		for (const { transfer } of own.tries)
			if (
				isTapError(
					outcomes.find(({ id }) => id === transfer)?.error,
					TapfreighterErrorCode.ParcelOvertaken
				)
			)
				await this.core.adapter.freighter
					.cancel(transfer!)
					.catch(this.core.fault);
	}

	/** Notes what came of the module's own transfers, and answers the others. */
	sift<Outcome extends { id: string; error?: unknown }>(
		outcomes: readonly Outcome[]
	): Outcome[] {
		if (!outcomes.length) return [];
		const named = this.named();
		return outcomes.filter((outcome) => {
			if (!named.has(outcome.id)) return true;
			this.note(outcome);
			return false;
		});
	}

	/** Takes in what the library has of each send that is not over. */
	async lookAll(): Promise<void> {
		let acts: Send[];
		try {
			acts = this.watched();
		} catch {
			// The pass says that the rows do not read.
			return;
		}
		for (const act of acts) await this.look(act);
	}

	/**
	 * What the sends that are under way make of the wallet's outputs. To be
	 * asked before the outputs are read.
	 */
	async moving(): Promise<Moving> {
		const moving = new Moving();
		let acts: Send[];
		try {
			acts = this.sends();
		} catch (error) {
			const { parcels } = this.core.adapter.stores;
			const active = await parcels.listParcels({ activeOnly: true });
			if (active.some(({ state }) => state < SendState.Complete)) throw error;
			return moving;
		}
		for (const act of acts)
			if (act.open || act.own.gone) await this.move(act, moving);
		return moving;
	}

	stop(): void {
		this.stopped = true;
		this.servers.stop();
	}

	/** Every send, the newest first. Refuses where a row does not read: an address that has none is taken for one never paid. */
	private sends(): Send[] {
		return this.core.history.whole().of<'onchain', Own>('onchain');
	}

	/** Those that can still change. */
	private watched(): Send[] {
		return this.sends().filter(
			({ row, own, open }) => open || (row.phase === 'done' && !own.settled)
		);
	}

	/** The sends by the transfers of their tries. */
	private named(): Map<string, Send> {
		return new Map(
			this.sends().flatMap((act) =>
				act.own.tries.flatMap(({ transfer }) =>
					transfer === undefined ? [] : [[transfer, act] as const]
				)
			)
		);
	}

	/** The send that a request has begun before: by the quote of any of its tries, or by the key of the request. */
	private begun(quoteId: string, key?: string): Send | undefined {
		const acts = this.sends();
		const has = (is: (its: Try) => boolean): Send | undefined =>
			acts.find(({ own }) => own.tries.some(is));
		return (
			has((its) => its.quoteId === quoteId) ??
			(key === undefined ? undefined : has((its) => its.key === key))
		);
	}

	private async sendOf(query: URLSearchParams): Promise<Send> {
		const quoteId = idOf('quoteId', query.get('quoteId'));
		// One that is about to get its row is not one that never began.
		await this.starts.get(quoteId)?.catch(() => undefined);
		const act = this.begun(quoteId);
		if (!act) throw new AssetRefusal('NOT_FOUND');
		return act;
	}

	private async answer(act: Send): Promise<AssetExtensionChainSend> {
		try {
			await this.look(act);
		} catch (error) {
			// The row says what was so before.
			this.core.fault(error);
		}
		const { kind: _kind, ...row } = act.row;
		return { ...row, now: this.core.settings.now() };
	}

	/** What the library has of the tries of a send. */
	private async found({ own }: Send): Promise<Found[]> {
		const { parcels } = this.core.adapter.stores;
		return Promise.all(
			own.tries.map(async (its) => ({
				its,
				parcel:
					its.transfer === undefined
						? undefined
						: await parcels.getParcel(its.transfer)
			}))
		);
	}

	// The quote.

	private async ask(id: string, text: string, named: unknown): Promise<Quote> {
		const { core } = this;
		serviceOf(core);
		this.sends();
		assetIn(await stateOf(core), id);
		const asked = this.read(text);
		const { to, assetId } = asked;
		// An address says what it is for, and an app shows one asset at a time.
		if (assetId !== id) throw new AssetRefusal('ADDRESS_ASSET');
		const genesis = await this.genesisOf(assetId);
		if (!genesis) throw new AssetRefusal('ADDRESS_ASSET');
		const pays = hex(address.addressPkScript(to, genesis));
		const outputs = await this.outputs();
		const parcels = await this.parcels();
		const before = this.unpaid(pays, parcels, genesis);
		if (!before && !outputs.some((output) => unitsAt(to, output)))
			throw new AssetRefusal('ADDRESS_ASSET');
		this.refuseBusy(before, parcels);
		const { satsPerVbyte, leastSatsPerVbyte } = await this.rate(named);
		const chosen = before
			? this.same(before, outputs)
			: await this.choose(pays, to, outputs);
		if (!chosen) throw short(0n);
		const own = { asked, pays, ...this.parts(asked, chosen) };
		const { fee, coins, change } = await this.price(
			pays,
			chosen,
			satsPerVbyte,
			before && this.liveIn(before, parcels).pop()?.id
		).catch((error) => {
			throw isTapError(error, WalletErrorCode.FeeAboveLimit)
				? new AssetRefusal('SEND_FEERATE', undefined, { leastSatsPerVbyte })
				: this.refusal(error);
		});
		// The one whose place it takes may be out already, whatever its server does.
		if (!before) await this.servers.check(to.proofCourierAddr);
		const alongSats = Number(own.stays.length ? ALONG : 2n * ALONG);
		return {
			quoteId: hex(
				Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32)))
			),
			assetId,
			unit: core.names.of(assetId),
			units: String(to.amount),
			feeSats: fee,
			alongSats,
			totalSats: fee + alongSats,
			freedSats: Math.max(0, change - coins),
			fromBalanceSats: Math.max(0, coins - change),
			satsPerVbyte,
			courier: asked.courier,
			replaces: before?.row.quoteId ?? null,
			expiresAt: core.settings.now() + GOOD_MS,
			own
		};
	}

	/** Refuses an address that this wallet cannot pay, whatever it holds. */
	private read(text: string): Asked {
		if (text.length > LONGEST) throw new AssetRefusal('BAD_ADDRESS');
		const own = address.TapHrp[this.core.network.tap];
		let to: address.TapAddress;
		try {
			to = address.decodeAddress(text);
		} catch (error) {
			if (!isTapError(error, address.AddressErrorCode.UnknownVersion))
				throw new AssetRefusal('BAD_ADDRESS');
			throw new AssetRefusal(
				text.startsWith(`${own}1`) ? 'ADDRESS_UNSUPPORTED' : 'ADDRESS_NETWORK'
			);
		}
		if (to.hrp !== own) throw new AssetRefusal('ADDRESS_NETWORK');
		const server = encoding.parseRequestUri(to.proofCourierAddr);
		if (
			to.version > address.AddressVersion.V1 ||
			to.amount <= 0n ||
			to.assetId.equals(Buffer.alloc(32)) ||
			!server ||
			!COURIERS.includes(server.scheme)
		)
			throw new AssetRefusal('ADDRESS_UNSUPPORTED');
		const known = this.servers.named(to.proofCourierAddr);
		if (!known)
			throw new AssetRefusal('COURIER_UNKNOWN', undefined, {
				host: server.host.slice(0, 80).replace(/[^A-Za-z0-9.:[\]-]/g, '?')
			});
		return { text, to, assetId: hex(to.assetId), courier: known.host };
	}

	/** How an asset came to be, which its ID and every address for it rest on. Undefined where the wallet never had a unit of it. */
	private async genesisOf(assetId: string): Promise<asset.Genesis | undefined> {
		const { assets } = this.core.adapter.stores;
		const record = (await assets.listAssets({ assetId })).find(
			(each) => each.assetId === assetId
		);
		return (
			record && asset.decodeAsset(Buffer.from(record.asset, 'hex')).genesis
		);
	}

	/** The wallet's outputs with units, as `/state` counts them. */
	private async outputs(): Promise<OnChainOutput[]> {
		const { core } = this;
		const node = core.node()!;
		const service = serviceOf(core);
		const closing = everyChannel(core, node, service).filter(
			({ word }) => word === 'closing'
		);
		const owed = owedOf(core, node, service, closing);
		const listed = await core.adapter.freighter.listUtxos();
		const { coins } = await arrivingOf(core, owed, listed);
		return outputsOf(core, coins, node.getCurrentBlockHeight());
	}

	/** Every transfer of the library's. */
	private parcels(): Promise<Parcel[]> {
		return this.core.adapter.stores.parcels.listParcels();
	}

	/** What the library has of a send's tries that is not taken back. */
	private liveIn({ own }: Send, parcels: readonly Parcel[]): Parcel[] {
		return own.tries.flatMap(({ transfer }) =>
			parcels.filter(
				({ id, state }) => id === transfer && state !== SendState.Cancelled
			)
		);
	}

	/**
	 * Refuses an address that was paid or is being paid. Answers the send to it
	 * that the network has refused, whose place another try can take.
	 */
	private unpaid(
		pays: string,
		parcels: readonly Parcel[],
		genesis: asset.Genesis
	): Send | undefined {
		const act = this.sends().find(
			({ row, own }) => own.pays === pays && row.phase !== 'failed'
		);
		if (act && !this.isRefused(act, parcels)) throw alreadySent(act.row.phase);
		const named = this.named();
		const own = parcels.find(
			(parcel) =>
				!named.has(parcel.id) &&
				parcel.state !== SendState.Cancelled &&
				this.paysTo(parcel, pays, genesis)
		);
		if (own)
			throw alreadySent(
				isShort(own)
					? 'sending'
					: isOut(own)
						? 'confirming'
						: own.state === SendState.Complete
							? 'done'
							: 'delivering'
			);
		return act;
	}

	/** Whether the network takes no try of a send now, and another may take its place. */
	private isRefused(act: Send, parcels: readonly Parcel[]): boolean {
		const { row, own } = act;
		if (row.phase !== 'confirming' || own.other || this.running.has(act))
			return false;
		const live = this.liveIn(act, parcels);
		return live.length
			? live.every((parcel) => isOut(parcel) && parcel.refusedWith)
			: parcels.some(
					(parcel) =>
						mayBeOut(parcel) &&
						own.tries.some(({ transfer }) => transfer === parcel.id)
				);
	}

	private paysTo(
		{ addresses }: Parcel,
		pays: string,
		genesis: asset.Genesis
	): boolean {
		const assetId = asset.genesisId(genesis);
		return addresses.some((text) => {
			const to = address.decodeAddress(text);
			return (
				to.version <= address.AddressVersion.V1 &&
				to.assetId.equals(assetId) &&
				hex(address.addressPkScript(to, genesis)) === pays
			);
		});
	}

	/** Refuses while another send than `act` waits for its confirmations. */
	private refuseBusy(act: Send | undefined, parcels: readonly Parcel[]): void {
		const other = this.sends().find(
			(each) => each !== act && BUSY.includes(each.row.phase)
		);
		if (other) throw busyWith(other);
		const named = this.named();
		if (
			parcels.some(
				(parcel) =>
					!named.has(parcel.id) && mayBeOut(parcel) && !isProven(parcel)
			)
		)
			throw busyWith();
	}

	/** What the caller names, or the engine's for a usual transaction. */
	private async rate(
		value: unknown
	): Promise<{ satsPerVbyte: number; leastSatsPerVbyte: number }> {
		const { wallet, fault } = this.core;
		const named = feeRateOf('satsPerVbyte', value, DEFAULT_MAX_FEE_RATE, 1);
		await within(wallet.updateFeeEstimates(), ESTIMATE_MS, undefined).catch(
			fault
		);
		const { normal, slow, minimum } = wallet.feeEstimates;
		const isKnown = normal > 0 && hasFees(this.core);
		const known = [normal, slow, minimum].filter((each) => each > 0);
		const leastSatsPerVbyte = isKnown ? Math.max(1, Math.min(...known)) : 1;
		const satsPerVbyte =
			named ?? (isKnown ? Math.max(normal, leastSatsPerVbyte) : 0);
		if (satsPerVbyte < leastSatsPerVbyte || satsPerVbyte > DEFAULT_MAX_FEE_RATE)
			throw new AssetRefusal('SEND_FEERATE', undefined, { leastSatsPerVbyte });
		return { satsPerVbyte, leastSatsPerVbyte };
	}

	/** The outputs of a send for another try of it: undefined where one cannot be had. */
	private same(
		{ own }: Send,
		outputs: readonly OnChainOutput[],
		wanted: readonly string[] = own.outputs
	): OnChainOutput[] | undefined {
		const its = own.tries.map(({ transfer }) => transfer);
		const found = wanted.flatMap((outPoint) =>
			outputs.filter(
				({ coin, isFinal }) =>
					coin.outPoint === outPoint &&
					isFinal &&
					coin.assets.every(
						({ refused, reservedBy }) =>
							!refused && (!reservedBy || its.includes(reservedBy))
					)
			)
		);
		return found.length === wanted.length ? found : undefined;
	}

	/**
	 * The outputs for a new send: those of the last one to the address that
	 * failed, should it have got out all the same, and what the library itself
	 * would take once that one never can. Undefined where neither can be had.
	 */
	private async choose(
		pays: string,
		to: address.TapAddress,
		outputs: readonly OnChainOutput[]
	): Promise<OnChainOutput[] | undefined> {
		const free = outputs.filter(
			(output) => output.isSendable && unitsAt(to, output)
		);
		const failed = this.sends().find(({ own }) => own.pays === pays);
		if (failed) {
			const again = this.same(failed, free);
			if (again || !(await this.isOver(failed))) return again;
		}
		const chosen: OnChainOutput[] = [];
		let units = 0n;
		for (const { output, amount } of tapfreighter.orderCandidates(
			free.map((each) => ({
				assetId: hex(to.assetId),
				scriptKey: '',
				anchorOutPoint: each.coin.outPoint,
				amount: String(unitsAt(to, each)),
				output: each
			})),
			to.amount
		)) {
			if (units >= to.amount) break;
			chosen.push(output);
			units += BigInt(amount);
		}
		if (units < to.amount) throw short(units);
		return chosen;
	}

	/**
	 * Whether something else has an output of a failed send for good, so that it
	 * can never pay its address. In an older copy of the wallet it can have paid
	 * already, where the chain server was behind: then the row goes by that.
	 */
	private async isOver(act: Send): Promise<boolean> {
		const { row, own } = act;
		const spender = await this.spenderOf(own, []);
		if (!spender) return false;
		const { txid, tx } = spender;
		const output = paidIn(tx, own.pays);
		if (output === null)
			return (await blocksOf(this.core, txid, DEEP, false)) >= DEEP;
		if (act.row === row)
			this.update(
				act,
				{ phase: 'confirming', txid, confirmations: 0, reason: null },
				{ other: { txid, output } }
			);
		this.core.ask();
		throw alreadySent(act.row.phase);
	}

	/** What a send makes of its outputs. */
	private parts(
		{ to, assetId }: Asked,
		outputs: readonly OnChainOutput[]
	): Pick<Own, 'outputs' | 'stays'> {
		const units = new Map([[assetId, -to.amount]]);
		for (const { coin } of outputs)
			for (const each of coin.assets)
				units.set(each.assetId, (units.get(each.assetId) ?? 0n) + each.amount);
		return {
			outputs: outputs.map(({ coin }) => coin.outPoint),
			stays: [...units]
				.filter(([, amount]) => amount > 0n)
				.map(([id, amount]) => [id, String(amount)])
		};
	}

	/** What the library would take for a send: what stays lies on an output like the one that pays. */
	private async price(
		pays: string,
		outputs: readonly OnChainOutput[],
		satsPerVbyte: number,
		before: string | undefined
	): Promise<{ fee: number; coins: number; change: number }> {
		const made = { value: ALONG, pkScript: Buffer.from(pays, 'hex') };
		const { fee, coins, change } =
			await this.core.adapter.anchor.previewTransfer(
				[made, made],
				outputs.map(({ sats }) => sats ?? 0n),
				satsPerVbyte,
				before === undefined ? {} : { without: `send:${before}` }
			);
		return {
			fee: Number(fee),
			coins: Number(coins),
			change: Number(change)
		};
	}

	// The start.

	/** Writes the row of a quote that has none, once for all who ask for it. */
	private begin(
		quoteId: string,
		maxFeeSats: number,
		key?: string
	): Promise<Send> {
		const begun = this.starts.get(quoteId);
		if (begun) return begun;
		const begins = this.write(quoteId, maxFeeSats, key).finally(() =>
			this.starts.delete(quoteId)
		);
		this.starts.set(quoteId, begins);
		return begins;
	}

	private async write(
		quoteId: string,
		maxFeeSats: number,
		key?: string
	): Promise<Send> {
		const { core } = this;
		serviceOf(core);
		const quote = this.quotes.take(quoteId);
		if (maxFeeSats < quote.feeSats) throw new AssetRefusal('QUOTE_CHANGED');
		const { asked, pays, outputs, stays } = quote.own;
		if (quote.replaces === null)
			await this.servers.check(asked.to.proofCourierAddr);
		const genesis = await this.genesisOf(asked.assetId);
		const now = await this.outputs();
		const parcels = await this.parcels();
		// Nothing waits from here to the row: what it says of the address and the
		// outputs is so when it is written.
		const begun = this.begun(quoteId, key);
		if (begun) return begun;
		this.goesOn();
		this.quotes.take(quoteId);
		const before = this.unpaid(pays, parcels, genesis!);
		this.refuseBusy(before, parcels);
		const free = before
			? this.same(before, now, outputs)
			: outputs.every((outPoint) =>
					now.some(
						({ coin, isSendable }) => isSendable && coin.outPoint === outPoint
					)
				);
		if (!free || (before?.row.quoteId ?? null) !== quote.replaces)
			throw new AssetRefusal('QUOTE_EXPIRED');
		const { feeSats, alongSats, totalSats, satsPerVbyte } = quote;
		const its: Try = { quoteId, key, feeSats, maxFeeSats, satsPerVbyte };
		const figures = { quoteId, feeSats, alongSats, totalSats, satsPerVbyte };
		let act: Send;
		if (before) {
			act = before;
			this.change(
				act,
				{
					...figures,
					phase: 'sending',
					txid: null,
					confirmations: null,
					reason: null
				},
				{ tries: [...act.own.tries, its], leads: undefined }
			);
		} else
			act = core.history.add<ChainSendAct, Own>(
				{
					...figures,
					id: quoteId,
					kind: 'onchain',
					phase: 'sending',
					phaseAt: core.settings.now(),
					address: asked.text,
					assetId: asked.assetId,
					units: quote.units,
					txid: null,
					confirmations: null,
					needed: finalDepth(core.network),
					courier: asked.courier,
					reason: null
				},
				{ pays, outputs, stays, tries: [its] },
				true
			);
		// Before anybody is told: who hears of it may ask at once how it stands.
		this.running.set(act, this.run(act, asked.to));
		this.tell(act);
		return act;
	}

	/**
	 * Takes the last try of a send to the network. Answers what its caller is
	 * refused with, where nothing of it has left the wallet.
	 */
	private async run(
		act: Send,
		to: address.TapAddress
	): Promise<AssetRefusal | undefined> {
		const { freighter } = this.core.adapter;
		const its = this.last(act);
		let id: string | undefined;
		try {
			let error: unknown;
			try {
				for (const { parcel } of await this.found(act))
					if (parcel && parcel.state < SendState.Complete) {
						this.goesOn();
						await freighter.cancel(parcel.id);
					}
				this.goesOn();
				({ id } = await freighter.queueSend({
					addresses: [to],
					feeRate: its.satsPerVbyte,
					maxFee: BigInt(its.maxFeeSats),
					selection: { inputs: act.own.outputs }
				}));
				this.noteTry(act, { transfer: id });
				this.goesOn();
				await freighter.advance(id, SendState.WaitTxConf);
			} catch (caught) {
				error = caught;
			}
			// The next start finds what there is of it.
			if (this.stopped) return undefined;
			return await this.end(act, error);
		} catch (error) {
			this.core.fault(error);
			return undefined;
		} finally {
			this.running.delete(act);
			this.core.ask();
		}
	}

	private goesOn(): void {
		if (this.stopped) throw new AssetRefusal('SEND_STOPPED');
	}

	/** What came of a try is read from the library's record, whatever it has answered. */
	private async end(
		act: Send,
		error: unknown
	): Promise<AssetRefusal | undefined> {
		await this.adopt(act);
		const { transfer } = this.last(act);
		const { parcels } = this.core.adapter.stores;
		const parcel = async (): Promise<Parcel | undefined> =>
			transfer === undefined ? undefined : parcels.getParcel(transfer);
		const made = await parcel();
		if (made && mayBeOut(made)) {
			this.note({ id: made.id, error });
			await this.look(act);
			return undefined;
		}
		const refusal = this.refusal(error, act);
		this.noteTry(act, { ended: refusal.extensionCode });
		await this.tend(act, true);
		await this.look(act);
		const left = await parcel();
		const isOver =
			!left || (left.state === SendState.Cancelled && !mayBeOut(left));
		if (!isOver || act.own.other) return undefined;
		// It says how the address stands now.
		return refusal.extensionCode === 'ALREADY_SENT'
			? alreadySent(act.row.phase)
			: refusal;
	}

	/** What a caller is refused with for an error of the library's. */
	private refusal(error: unknown, act?: Send): AssetRefusal {
		if (error instanceof AssetRefusal) return error;
		const { code, details } = (error ?? {}) as {
			code?: unknown;
			details?: Record<string, unknown>;
		};
		if (isTapError(error, BeignetErrorCode.Funding) && details)
			return new AssetRefusal('COINS_SHORT', undefined, {
				missingSats: Number(details.missingSatoshis),
				keptSats: Number(details.keptSatoshis)
			});
		if (isTapError(error, WalletErrorCode.FeeAboveLimit))
			return new AssetRefusal('QUOTE_CHANGED');
		if (isTapError(error, TapfreighterErrorCode.NotCancellable))
			return alreadySent('confirming');
		const by = details?.by;
		if (
			isTapError(error, TapfreighterErrorCode.ReservationConflict) &&
			typeof by === 'string'
		) {
			const other = this.named().get(by);
			return other && other === act
				? alreadySent('confirming')
				: busyWith(other);
		}
		if (isTapError(error) && CHANGED.includes(String(code)))
			return new AssetRefusal('QUOTE_EXPIRED');
		if (isTapError(error, BeignetErrorCode.Wallet)) {
			this.core.fault(error);
			return new AssetRefusal('CHAIN_NO_ANSWER');
		}
		const said = codeFor(error);
		this.core.fault(error);
		return new AssetRefusal(said);
	}

	// What becomes of it.

	private last({ own }: Send): Try {
		return own.tries[own.tries.length - 1];
	}

	private noteTry(act: Send, more: Partial<Try>): void {
		const { tries } = act.own;
		this.core.history.change(act, {
			own: { tries: [...tries.slice(0, -1), { ...this.last(act), ...more }] }
		});
	}

	/** Writes down what changed of a send. True where it is in another phase. */
	private change(
		act: Send,
		row: Partial<ChainSendAct>,
		own: Partial<Own> = {}
	): boolean {
		const { phase } = act.row;
		const next = row.phase ?? phase;
		this.core.history.change(act, {
			row: {
				...row,
				...(next === phase ? {} : { phaseAt: this.core.settings.now() })
			},
			own,
			open: next !== 'done' && next !== 'failed'
		});
		return next !== phase;
	}

	private update(
		act: Send,
		row: Partial<ChainSendAct>,
		own?: Partial<Own>
	): void {
		if (this.change(act, row, own)) this.tell(act);
	}

	private tell({ row: { id, quoteId, phase, assetId } }: Send): void {
		this.core.emit('onchain', { id, quoteId, phase, assetId });
	}

	/** Notes what came of an attempt to carry a transfer on. */
	private note({ id, error }: { id: string; error?: unknown }): void {
		const isTold =
			error === undefined ||
			isNotYet(error) ||
			// The record of the transfer says so.
			isTapError(error, WalletErrorCode.FeeTooLow) ||
			isTapError(error, WalletErrorCode.InputGone) ||
			isTapError(error, TapfreighterErrorCode.ParcelOvertaken) ||
			// The servers say so.
			error instanceof AssetRefusal;
		if (!isTold) this.core.fault(error);
		this.said.set(
			id,
			isTold
				? null
				: isTapError(error, BeignetErrorCode.Wallet)
					? 'CHAIN_NO_ANSWER'
					: codeFor(error)
		);
	}

	/** The try that a send goes by: undefined while none of them is out, or may be. */
	private counted(act: Send, tries: readonly Found[]): Known | undefined {
		const { own } = act;
		const known = tries.filter((each): each is Known => !!each.parcel);
		const leading = (is: (parcel: Parcel) => boolean): Known | undefined => {
			const those = known.filter(({ parcel }) => is(parcel)).reverse();
			return (
				those.find(({ parcel }) => parcel.id === own.leads) ??
				those.find(({ parcel }) => !parcel.refusedWith) ??
				those[0]
			);
		};
		return (
			leading(isProven) ??
			(this.isStarting(act, tries)
				? undefined
				: (leading(isOut) ??
					(known.some(({ parcel }) => isShort(parcel))
						? undefined
						: leading(mayBeOut))))
		);
	}

	/** Whether the last try is on its way, and nothing of it is out. */
	private isStarting(act: Send, tries: readonly Found[]): boolean {
		const { its, parcel } = tries[tries.length - 1];
		return (
			this.running.has(act) && !its.ended && (!parcel || !mayBeOut(parcel))
		);
	}

	/** Takes in what the library has of a send. */
	look(act: Send): Promise<void> {
		const looks = this.looks.then(() => this.takeIn(act));
		this.looks = looks.catch(() => undefined);
		return looks;
	}

	private async takeIn(act: Send): Promise<void> {
		for (;;) {
			const { row, own } = act;
			if (row.phase === 'failed' || own.other || own.gone) return;
			const tries = await this.found(act);
			if (act.row !== row || act.own !== own) continue;
			const counted = this.counted(act, tries);
			if (counted) this.update(act, this.standing(row, counted));
			else if (this.isStarting(act, tries))
				this.update(act, { phase: 'sending', reason: null });
			return;
		}
	}

	/** What the row of a send says by the try that it goes by. */
	private standing(
		row: ChainSendAct,
		{ its, parcel }: Known
	): Partial<ChainSendAct> {
		const txid = txidOf(parcel);
		const feeSats = parcel.fee === undefined ? its.feeSats : Number(parcel.fee);
		const figures = {
			quoteId: its.quoteId,
			feeSats,
			totalSats: feeSats + row.alongSats,
			satsPerVbyte: its.satsPerVbyte,
			txid
		};
		if (!isProven(parcel))
			return {
				...figures,
				phase: 'confirming',
				confirmations:
					this.blocks.get(parcel.id) ??
					(row.txid === txid ? (row.confirmations ?? 0) : 0),
				reason: this.waitsFor(row, parcel)
			};
		const isDone = parcel.state === SendState.Complete;
		return {
			...figures,
			phase: isDone ? 'done' : 'delivering',
			confirmations: row.needed,
			reason: isDone ? null : this.deliveryWaitsFor(row, parcel)
		};
	}

	private waitsFor(
		{ reason }: ChainSendAct,
		{ id, refusedWith }: Parcel
	): AssetExtensionCode | null {
		if (refusedWith) return REFUSED[refusedWith];
		const said = this.said.get(id);
		// Until this process has tried it once, what the last one said is so.
		return said === undefined
			? reason === 'CHAIN_NO_ANSWER'
				? reason
				: null
			: said;
	}

	private deliveryWaitsFor(
		{ reason }: ChainSendAct,
		{ id, proofs }: Parcel
	): AssetExtensionCode | null {
		const said = this.said.get(id);
		if (said) return said;
		const made = proofs?.find((each) => each.address !== undefined);
		const isFailing =
			(made && this.servers.failing(made.locator)) ??
			reason === 'COURIER_UNREACHABLE';
		return isFailing ? 'COURIER_UNREACHABLE' : null;
	}

	/** Counts the blocks of what is out. */
	private async count(act: Send): Promise<void> {
		if (act.own.other || act.own.gone) return;
		const { needed, txid, confirmations } = act.row;
		let leads: string | undefined;
		const tries = await this.found(act);
		for (const { parcel } of tries) {
			if (!parcel || parcel.refusedWith) continue;
			// Of two that had their blocks the chain can have let go of one.
			if (!isOut(parcel) && !(isProven(parcel) && tries.length > 1)) continue;
			const id = txidOf(parcel);
			if (id === null) continue;
			try {
				const known = id === txid && !!confirmations;
				const blocks = await blocksOf(this.core, id, needed, known);
				this.blocks.set(parcel.id, blocks);
				if (blocks > (this.blocks.get(leads ?? '') ?? 0)) leads = parcel.id;
			} catch (error) {
				this.core.fault(error);
				if (act.own.leads === parcel.id) leads ??= parcel.id;
			}
		}
		if (leads !== act.own.leads && !this.running.has(act))
			this.core.history.change(act, { own: { leads } });
	}

	/** Whether what was sent, and every other try of it, is beyond any change. */
	private async settle(act: Send): Promise<void> {
		if (act.row.phase !== 'done' || act.own.settled || act.own.other) return;
		const tries = await this.found(act);
		if (
			tries.every(
				({ parcel }) =>
					!parcel ||
					(parcel.state === SendState.Cancelled
						? !parcel.mayBeOut
						: parcel.buried)
			)
		)
			this.core.history.change(act, { own: { settled: true } });
	}

	/**
	 * Decides what becomes of a try that did not get out, and of one that the
	 * network refuses. Where the chain does not answer all stays as it is, and
	 * the next pass asks again.
	 */
	private async tend(act: Send, isEnding = false): Promise<void> {
		if (!isEnding) await this.adopt(act);
		if (this.stopped || this.running.has(act) !== isEnding) return;
		const last = this.last(act);
		if (last.transfer === undefined && !last.ended)
			this.noteTry(act, { ended: 'SEND_STOPPED' });
		const { tries, other } = act.own;
		/** Nobody else has decided, or begun another try, while this waited. */
		const stands = (): boolean =>
			!this.stopped &&
			act.own.tries === tries &&
			act.own.other === other &&
			this.running.has(act) === isEnding;
		try {
			await this.decide(act, stands);
		} catch (error) {
			this.core.fault(error);
			// Where the network has refused it the row says that already.
			if (stands() && (other || act.row.phase !== 'confirming'))
				this.update(act, { reason: 'CHAIN_NO_ANSWER' });
		}
	}

	/**
	 * Before a try is taken back the chain says who has spent its outputs: this
	 * copy of the wallet may be older than what it has sent.
	 */
	private async decide(act: Send, stands: () => boolean): Promise<void> {
		const { own } = act;
		const parcels = (await this.found(act)).flatMap(
			({ parcel }) => parcel ?? []
		);
		const isGoing = parcels.some(
			(parcel) =>
				isProven(parcel) ||
				(isOut(parcel) && !parcel.refusedWith && !this.said.get(parcel.id))
		);
		const spender = isGoing ? undefined : await this.spenderOf(own, parcels);
		// One that was taken back for good is out from another copy.
		const mine =
			spender &&
			parcels.find(
				(each) =>
					(isShort(each) || mayBeOut(each)) && txidOf(each) === spender.txid
			);
		if (mine && isShort(mine)) {
			if (!stands()) return;
			await this.core.adapter.freighter.advance(mine.id, SendState.WaitTxConf);
			this.note({ id: mine.id });
			return;
		}
		let isLost = false;
		if (spender && !mine) {
			const blocks = await blocksOf(
				this.core,
				spender.txid,
				Math.max(act.row.needed, DEEP),
				own.other?.txid === spender.txid && !!act.row.confirmations
			);
			if (!(await this.isOfThisWallet(own, spender, parcels))) {
				await this.follow(act, spender, blocks, parcels, stands);
				return;
			}
			isLost = blocks >= DEEP;
		}
		if (!(await this.takeBack(parcels, stands))) return;
		const isOpen = parcels.some((parcel) => mayBeOut(parcel));
		if (isOpen && !isLost) {
			if (own.other)
				this.update(act, {}, { other: undefined, gone: undefined });
			return;
		}
		const gone = isOpen ? await this.letGo(parcels) : undefined;
		if (!stands()) return;
		const reason = isOpen
			? 'SEND_INPUT_GONE'
			: (this.last(act).ended ?? 'SEND_STOPPED');
		this.update(act, { ...OVER, reason }, { other: undefined, gone });
	}

	/** A stop can come between the library's record of a try and the note of its ID. */
	private async adopt(act: Send): Promise<void> {
		const { own } = act;
		const { transfer, ended } = this.last(act);
		if (transfer !== undefined || ended) return;
		const { parcels } = this.core.adapter.stores;
		const genesis = await this.genesisOf(act.row.assetId);
		const active = await parcels.listParcels({ activeOnly: true });
		if (act.own !== own || !genesis) return;
		const named = this.named();
		const found = active.find(
			(parcel) =>
				parcel.state < SendState.Complete &&
				!named.has(parcel.id) &&
				this.paysTo(parcel, own.pays, genesis)
		);
		if (found) this.noteTry(act, { transfer: found.id });
	}

	/** Takes back what did not get out. False where somebody else has the send by now. */
	private async takeBack(
		parcels: readonly Parcel[],
		stands: () => boolean
	): Promise<boolean> {
		for (const { id } of parcels.filter(isShort)) {
			if (!stands()) return false;
			await this.core.adapter.freighter.cancel(id);
		}
		return stands();
	}

	/** Takes back whatever may be out, once it never can be. True where the library keeps one of them. */
	private async letGo(parcels: readonly Parcel[]): Promise<true | undefined> {
		const { freighter, anchor } = this.core.adapter;
		let isKept = false;
		for (const { id } of parcels.filter(isOut))
			try {
				await freighter.cancel(id);
			} catch (error) {
				if (!isTapError(error, TapfreighterErrorCode.NotCancellable))
					throw error;
				isKept = true;
				await anchor.releaseFunding(`send:${id}`);
			}
		// The library sees that the outputs are spent, and lists them no more.
		await freighter.reconcile();
		return isKept || undefined;
	}

	/** Who has spent the outputs of a send: of several the one that pays its address, else the one that is deepest. */
	private async spenderOf(
		{ outputs, pays }: Own,
		parcels: readonly Parcel[]
	): Promise<Spender | undefined> {
		const { chain } = this.core.adapter;
		const own = parcels.map(txidOf);
		let found: Spender | undefined;
		for (const outPoint of outputs) {
			const spent = await chain.spender(asset.parseOutPoint(outPoint));
			if (!spent) continue;
			const { transaction: tx, height } = spent;
			const spender = { txid: idOfTx(tx), tx, height };
			if (own.includes(spender.txid) || paidIn(tx, pays) !== null)
				return spender;
			if (!found || (height && (!found.height || height < found.height)))
				found = spender;
		}
		return found;
	}

	/** Whether this copy's own records know what spent the outputs of a send. */
	private async isOfThisWallet(
		{ outputs }: Own,
		{ txid }: Spender,
		tries: readonly Parcel[]
	): Promise<boolean> {
		if (
			(await this.parcels()).some(
				(parcel) => mayBeOut(parcel) && txidOf(parcel) === txid
			)
		)
			return true;
		const { assets } = this.core.adapter.stores;
		const own = tries.map(({ id }) => id);
		for (const anchorOutPoint of outputs)
			for (const each of await assets.listAssets({ anchorOutPoint }))
				if (
					each.anchorOutPoint === anchorOutPoint &&
					(each.spent || (each.reservedBy && !own.includes(each.reservedBy)))
				)
					return true;
		return false;
	}

	/** Goes by a transaction that another copy of this wallet has made, if it pays the address. */
	private async follow(
		act: Send,
		{ txid, tx }: Spender,
		blocks: number,
		parcels: readonly Parcel[],
		stands: () => boolean
	): Promise<void> {
		const { needed, assetId, address: text } = act.row;
		const output = paidIn(tx, act.own.pays);
		const other = { txid, output };
		if (output === null) {
			if (blocks < DEEP) {
				this.update(
					act,
					{
						phase: 'uncertain',
						txid: null,
						confirmations: null,
						reason: 'SEND_UNKNOWN'
					},
					{ other }
				);
				return;
			}
			if (!(await this.takeBack(parcels, stands))) return;
			const gone = await this.letGo(parcels);
			if (stands())
				this.update(act, { ...OVER, reason: 'SEND_UNKNOWN' }, { other, gone });
			return;
		}
		if (!(await this.takeBack(parcels, stands))) return;
		const confirmations = Math.min(needed, blocks);
		if (confirmations < needed) {
			this.update(
				act,
				{ phase: 'confirming', txid, confirmations, reason: null },
				{ other, gone: undefined }
			);
			return;
		}
		const gone = act.own.gone ?? (await this.letGo(parcels));
		let reason: AssetExtensionCode | null = 'PROOF_MISSING';
		const { proofCourierAddr, scriptKey } = address.decodeAddress(text);
		try {
			const has = await this.servers.has(proofCourierAddr, {
				assetId,
				scriptKey: hex(scriptKey),
				anchorOutPoint: `${txid}:${output}`
			});
			if (has) reason = null;
		} catch (error) {
			reason = codeFor(error);
		}
		if (!stands()) return;
		this.update(
			act,
			{
				phase: reason ? 'delivering' : 'done',
				txid,
				confirmations,
				reason
			},
			{ other, gone, settled: (!reason && blocks >= DEEP) || undefined }
		);
	}

	// Where its units are.

	private async move(act: Send, moving: Moving): Promise<void> {
		const { row, own } = act;
		const units = BigInt(row.units);
		const send = (): void => moving.send(row.assetId, units);
		if (own.other || own.gone) {
			moving.spend(own.outputs);
			if (BUSY.includes(row.phase)) send();
			return;
		}
		const parcel = this.counted(act, await this.found(act))?.parcel;
		if (parcel && isProven(parcel) && parcel.state >= SendState.TransferProofs)
			return;
		if (
			parcel?.state !== SendState.StorePostAnchorTxConf &&
			(parcel?.state !== SendState.WaitTxConf || parcel.refusedWith)
		) {
			moving.hold(own.outputs, row.assetId, units);
			send();
			return;
		}
		// The library gives what stays the first output.
		const outPoint = `${txidOf(parcel)}:0`;
		moving.spend([...own.outputs, outPoint]);
		if (own.stays.length)
			moving.made.push({
				coin: {
					outPoint,
					assets: own.stays.map(([assetId, amount]) => ({
						assetId,
						amount: BigInt(amount)
					}))
				},
				confirmations: this.blocks.get(parcel.id) ?? row.confirmations ?? 0,
				sats: ALONG,
				isFinal: false,
				isSendable: false
			});
		if (parcel.state === SendState.WaitTxConf) send();
	}
}

const OVER = {
	phase: 'failed',
	txid: null,
	confirmations: null
} as const;

/** The output of a transaction that pays a script. */
const paidIn = ({ txOut }: proof.MsgTx, pays: string): number | null => {
	const output = txOut.findIndex(({ pkScript }) => hex(pkScript) === pays);
	return output < 0 ? null : output;
};

/** Sending units that lie on chain to an address. */
export const onchain: ExtensionPart = {
	routes: [
		{
			method: 'POST',
			path: '/onchain/send/quote',
			summary: 'What sending units from the chain to an address costs'
		},
		{
			method: 'POST',
			path: '/onchain/send',
			idempotent: true,
			summary: 'Sends the units of a quote, once'
		},
		{
			method: 'GET',
			path: '/onchain/send',
			scopes: ['readonly'],
			summary: 'A send from the chain by its quote, and how it stands'
		},
		{
			method: 'GET',
			path: '/onchain/send/proof',
			summary: 'The file that shows the receiver what was sent'
		}
	],
	events: ['onchain'],
	attach({ sends }) {
		return {
			handlers: {
				'POST /onchain/send/quote': (request) => sends.quote(request),
				'POST /onchain/send': (request) => sends.start(request),
				'GET /onchain/send': (request) => sends.find(request),
				'GET /onchain/send/proof': (request) => sends.proof(request)
			},
			// The step `freighter` looks after them.
			steps: [],
			stop: () => sends.stop()
		};
	}
};
