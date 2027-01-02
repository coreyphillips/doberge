import {
	asset as taprootAsset,
	encoding,
	isTapError,
	keys,
	lightning,
	proof,
	rfq,
	TapError,
	tapfreighter
} from 'doberge';
import type { IAssetNode } from './lightning-engine';
import { BeignetLightningErrorCode as E, refuse } from './lightning-errors';
import {
	primaryRates,
	type AssetDescription,
	type AssetForwardingTerms,
	type PrimaryAssetPrice,
	type PrimaryPricePolicy
} from './lightning-payments';
import { BeignetPeerTransport } from './lightning-transport';

const REQUEST = 54991;
const RESPONSE = 54993;
const HEADER = 17; // The page kind and a random 16-byte token for this page.
/** Page kind 1: the explicit asset IDs of the policy. */
const IDS = 1;
/**
 * Page kind 2: the primary's forwarding terms, behind the payments opt-in.
 * The reply is the header, then the base fee and proportional fee (u32
 * each) and the CLTV delta (u16), big-endian as BOLT 7 sizes them, or the
 * header alone when the peer states none. A reader takes the first 27
 * bytes, so later fields are appended without a new kind.
 */
const TERMS = 2;
const TERMS_BYTES = HEADER + 10;
const TERMS_TIMEOUT_MS = 2_000;
/** The least CLTV delta a forward of an asset leg takes (`ASSET_FORWARD_MIN_CLTV_DELTA`). */
const MIN_DELTA = 40;
const ID_BYTES = 32;
const ZERO = Buffer.alloc(ID_BYTES);
/**
 * Page kind 3: what the primary says of one asset it offers by its ID. The
 * request is the header, the asset ID and a flag, 1 when the wallet has the
 * description already. The reply is the header and a TLV stream, each
 * record of it optional: later ones take odd types and no new kind.
 */
const OFFER = 3;
const OFFER_BYTES = HEADER + ID_BYTES + 1;
/** The rates are encoded as a quote's accept carries them. */
const OfferRecord = {
	Genesis: 1n,
	/** Empty for metadata over `META_MOST`. */
	Meta: 3n,
	Bid: 5n,
	Ask: 7n
} as const;
const OFFER_RECORDS: ReadonlySet<bigint> = new Set(Object.values(OfferRecord));
/** The most encoded metadata a reply carries, which leaves room for the rest of its frame. */
const META_MOST = 65_000;
const TICKER_MOST = 16;
/**
 * Page kind 4: a wallet asks the primary for a channel to hold an asset in,
 * or with no `Id` what such a channel would be. The request and the reply are
 * each the header and a TLV stream. A primary whose policy has no `hold`
 * drops the request, as one from before this kind does.
 */
const HOLD = 4;
const HoldAskRecord = {
	Asset: 1n,
	Id: 3n,
	Units: 5n,
	Channel: 7n
} as const;
const HoldRecord = {
	Refusal: 1n,
	Capacity: 3n,
	Units: 5n,
	Channel: 7n,
	Unit: 9n,
	FeeBase: 11n,
	FeePpm: 13n
} as const;
const HOLD_ASK_RECORDS: ReadonlySet<bigint> = new Set(
	Object.values(HoldAskRecord)
);
const HOLD_RECORDS: ReadonlySet<bigint> = new Set(Object.values(HoldRecord));
/** The most bytes of an ask: its four records, and some that a later wallet adds. */
const HOLD_ASK_MOST = 1_024;
/** A refusal is one word, which the wallet has its own text for. */
const WORD = /^[A-Z][A-Z_]{1,63}$/;
/** How long after a wallet read that found nothing, or failed, an ask may start another. */
const READ_AGAIN_MS = 60_000;
// A Lightning frame has room for 65,533 payload bytes after its type.
const PAGE_IDS = Math.floor((65_533 - HEADER) / ID_BYTES);
const MAX_READS = 8;
const MAX_IDS = 65_536;
const TIMEOUT_MS = 5_000;

interface TermsRead {
	read?: Promise<AssetForwardingTerms | undefined>;
}

interface PendingPage {
	resolve: (payload: Buffer) => void;
	reject: (error: unknown) => void;
}

// A peer's reply can already be queued when synchronous work on this
// thread runs past the deadline. Give the transport a turn before failing.
const afterPoll = (expire: () => void): (() => void) => {
	if (typeof setImmediate === 'function') {
		const handle = setImmediate(expire);
		return () => clearImmediate(handle);
	}
	const handle = setTimeout(expire, 0);
	return () => clearTimeout(handle);
};

/** One read of the wallet's own proofs, which every ask shares. */
interface OwnRead {
	records: Promise<encoding.TlvRecord[]>;
	/** Set once it found nothing or failed: when an ask may start another, by `performance.now()`. */
	again?: number;
}

/**
 * What a connected peer says of one asset. Of its description only what the
 * asset ID proves is here. An asset the peer does not offer by its ID comes
 * back without a description or a price.
 */
export interface PeerAssetOffer {
	assetId: Buffer;
	/**
	 * The asset's name, its genesis tag: 1 to 64 bytes of printable
	 * characters, as every asset's is. The ID proves that the issuer wrote
	 * it, not that it is true: anyone may issue an asset of any name. It
	 * comes as it was written, so clean it before you draw it.
	 */
	name?: string;
	/**
	 * The `ticker` of its JSON metadata, 1 to 16 characters of any kind:
	 * clean it of line breaks, invisible characters and text that runs the
	 * other way.
	 */
	ticker?: string;
	/** Decimal places to show amounts with, 0 when the issuer set none. Absent when they are not known. */
	decimalDisplay?: number;
	/**
	 * Base units, not shifted by `decimalDisplay`, that the peer gives for a
	 * bitcoin: what its quotes start from now, before a payment's size moves
	 * it. Only a quote holds a price.
	 */
	bid?: rfq.FixedPoint;
	/** Base units the peer takes for a bitcoin, as `bid`. */
	ask?: rfq.FixedPoint;
	/** When the answer came, in Unix seconds by this wallet's clock. */
	receivedAt: bigint;
}

/** What a wallet asks its primary for: a channel that it can hold an asset in. */
export interface AssetHoldAsk {
	assetId: Buffer;
	/** The wallet's act, 32 bytes: the same one is always answered with the same channel. Left out, nothing is opened. */
	id?: Buffer;
	/** How many units the wallet wants to be able to receive. */
	units?: bigint;
	/** A bitcoin channel between the two that is there already, and that the wallet has no other use for. */
	channelId?: Buffer;
}
/** What the primary says to it. */
export interface AssetHoldAnswer {
	/** Why not, in one word of capitals. Nothing else counts beside it. */
	refusal?: string;
	capacitySats?: bigint;
	/** About how many units the wallet can receive in it, once it holds the asset. */
	units?: bigint;
	/** The channel, once it has an ID. */
	channelId?: Buffer;
	/** What one unit costs now, in msat and rounded up. */
	unitMsat?: bigint;
	/** What the primary takes for a payment that it forwards into the channel. */
	feeBaseMsat?: bigint;
	feePpm?: bigint;
}

export interface PeerAssetOfferOptions {
	/** Asks for the price alone, for an app that has the description: it never changes. */
	skipDescription?: boolean;
}

/** What the offer page needs of the wallet around it. */
interface DiscoveryWallet {
	/** The description of an asset from the wallet's own proofs. */
	lookup?: (assetId: Buffer) => Promise<AssetDescription>;
	/** Unix seconds. */
	now?: () => bigint;
	onError?: (error: unknown) => void;
}

/** What an asset is called, by a description that its ID proves. */
export const calledBy = ({
	genesis,
	meta
}: AssetDescription): Pick<
	PeerAssetOffer,
	'name' | 'ticker' | 'decimalDisplay'
> => {
	const ticker = proof.metaJson(meta)?.ticker;
	return {
		name: genesis.tag,
		...(typeof ticker === 'string' && ticker && ticker.length <= TICKER_MOST
			? { ticker }
			: {}),
		// A genesis without metadata commits to a hash of zeros.
		...(meta || genesis.metaHash.equals(ZERO)
			? { decimalDisplay: proof.displayDecimals(meta) }
			: {})
	};
};

const pageKey = (peer: Buffer, header: Buffer): string =>
	peer.toString('hex') + ':' + header.subarray(1, HEADER).toString('hex');

const descriptionRecords = ({
	genesis,
	meta
}: AssetDescription): encoding.TlvRecord[] => {
	const records = [
		{ type: OfferRecord.Genesis, value: taprootAsset.encodeGenesis(genesis) }
	];
	if (!meta) return records;
	const value = proof.encodeMetaReveal(meta);
	return [
		...records,
		{
			type: OfferRecord.Meta,
			value: value.length > META_MOST ? Buffer.alloc(0) : value
		}
	];
};

/** The bid and the ask of `entry` now, or none while its mid cannot be read. */
const priceRecords = (entry: PrimaryAssetPrice): encoding.TlvRecord[] => {
	try {
		const { bid, ask } = primaryRates(entry);
		return (
			[
				[OfferRecord.Bid, bid],
				[OfferRecord.Ask, ask]
			] as const
		)
			.filter(([, rate]) => rate.coefficient > 0n) // A bid can round down to none.
			.map(([type, rate]) => ({ type, value: rfq.encodeFixedPoint(rate) }));
	} catch {
		return [];
	}
};

const readRate = (value: Buffer | undefined): rfq.FixedPoint | undefined => {
	if (value === undefined) return undefined;
	const rate = rfq.decodeFixedPoint(value);
	rfq.requirePositiveRate(rate);
	return rate;
};

const readOffer = (
	page: Buffer
): {
	genesis?: Buffer;
	meta?: Buffer;
	bid?: rfq.FixedPoint;
	ask?: rfq.FixedPoint;
} => {
	// Replies match their request by peer and token alone: the reply's own
	// kind is checked here.
	if (page[0] !== OFFER)
		return refuse(E.Invalid, 'invalid peer asset offer page');
	try {
		const { known } = encoding.partitionTlv(
			encoding.decodeTlvStream(page.subarray(HEADER)),
			OFFER_RECORDS
		);
		return {
			genesis: known.get(OfferRecord.Genesis),
			meta: known.get(OfferRecord.Meta),
			bid: readRate(known.get(OfferRecord.Bid)),
			ask: readRate(known.get(OfferRecord.Ask))
		};
	} catch (error) {
		return refuse(E.Invalid, 'invalid peer asset offer page', error);
	}
};

const u64 = (value: bigint): Buffer => {
	const bytes = Buffer.alloc(8);
	bytes.writeBigUInt64BE(value);
	return bytes;
};
const readU64 = (value: Buffer | undefined): bigint | undefined =>
	value && sized(value, 8).readBigUInt64BE();
const sized = (value: Buffer, bytes: number): Buffer => {
	if (value.length !== bytes)
		throw new Error(`a record of the hold page is not of ${bytes} bytes`);
	return value;
};
/** The records of a hold page that are there, sorted. */
const holdStream = (
	records: readonly (readonly [bigint, Buffer | undefined])[]
): Buffer =>
	encoding.encodeTlvStreamSorted(
		records.flatMap(([type, value]) => (value ? [{ type, value }] : []))
	);
const readHold = (
	page: Buffer,
	types: ReadonlySet<bigint>
): ReadonlyMap<bigint, Buffer> =>
	encoding.partitionTlv(encoding.decodeTlvStream(page.subarray(HEADER)), types)
		.known;
const readHoldAsk = (page: Buffer): AssetHoldAsk => {
	const known = readHold(page, HOLD_ASK_RECORDS);
	const [assetId, id, channelId] = [
		HoldAskRecord.Asset,
		HoldAskRecord.Id,
		HoldAskRecord.Channel
	].map((type) => known.get(type) && sized(known.get(type)!, ID_BYTES));
	if (!assetId) throw new Error('a hold ask names no asset');
	return {
		assetId,
		id,
		channelId,
		units: readU64(known.get(HoldAskRecord.Units))
	};
};
const readHoldAnswer = (page: Buffer): AssetHoldAnswer => {
	if (page[0] !== HOLD) return refuse(E.Invalid, 'invalid peer hold page');
	try {
		const known = readHold(page, HOLD_RECORDS);
		const channelId = known.get(HoldRecord.Channel);
		const refusal = known.get(HoldRecord.Refusal)?.toString('latin1');
		if (refusal !== undefined && !WORD.test(refusal))
			throw new Error('the refusal is no word');
		return {
			refusal,
			capacitySats: readU64(known.get(HoldRecord.Capacity)),
			units: readU64(known.get(HoldRecord.Units)),
			channelId: channelId && sized(channelId, ID_BYTES),
			unitMsat: readU64(known.get(HoldRecord.Unit)),
			feeBaseMsat: readU64(known.get(HoldRecord.FeeBase)),
			feePpm: readU64(known.get(HoldRecord.FeePpm))
		};
	} catch (error) {
		return refuse(E.Invalid, 'invalid peer hold page', error);
	}
};

/** A genesis of a name a proof can verify with. */
const readGenesis = (bytes: Buffer): taprootAsset.Genesis => {
	const genesis = taprootAsset.decodeGenesis(bytes);
	taprootAsset.validateAssetName(genesis.tag);
	return genesis;
};

/** Metadata a proof can verify with: JSON that does not parse is some. */
const readMeta = (bytes: Buffer): proof.MetaReveal => {
	const meta = proof.decodeMetaReveal(bytes);
	try {
		proof.validateMetaReveal(meta);
	} catch (error) {
		if (!isTapError(error, proof.ProofErrorCode.InvalidJson)) throw error;
	}
	return meta;
};

/** What `bytes` decode to, when that hashes to `hash`. */
const committed = <T>(
	bytes: Buffer | undefined,
	decode: (bytes: Buffer) => T,
	hashOf: (value: T) => Buffer,
	hash: Buffer
): T | undefined => {
	if (!bytes) return undefined;
	try {
		const value = decode(bytes);
		return hashOf(value).equals(hash) ? value : undefined;
	} catch {
		return undefined;
	}
};

/** Reads the current offer policy over an authenticated peer connection. */
export class PeerAssetDiscovery {
	private readonly transport: BeignetPeerTransport;
	private readonly pending = new Map<string, PendingPage>();
	private reads = 0;
	private closed = false;
	/** The terms read waiting on each peer: one in flight per peer. */
	private readonly termsReads = new Map<string, TermsRead>();
	private offerReads = 0;
	/** The last read of the wallet's own proofs for each asset of `describedList`. */
	private readonly descriptions = new Map<string, OwnRead>();
	private describedList?: readonly PrimaryAssetPrice[];
	/** How many asks of each peer wait for a description, or for a channel. */
	private readonly waiting = new Map<string, number>();

	private readonly disconnected = (peer: string): void => {
		const id = peer.toLowerCase();
		this.termsReads.delete(id);
		for (const [key, page] of this.pending) {
			if (!key.startsWith(id + ':')) continue;
			this.pending.delete(key);
			page.reject(new TapError(E.PeerOffline, 'the peer is not connected'));
		}
	};

	constructor(
		private readonly node: IAssetNode,
		private readonly policy: PrimaryPricePolicy | undefined,
		private readonly connected: (peer: Buffer) => boolean,
		/** The host declares the payments version: it answers the terms page. */
		private readonly profile = false,
		private readonly wallet: DiscoveryWallet = {}
	) {
		this.transport = new BeignetPeerTransport(node, [REQUEST, RESPONSE]);
		try {
			node.on('peer:disconnect', this.disconnected);
		} catch (error) {
			this.transport.close();
			throw error;
		}
		this.transport.subscribe(({ peer, type, payload }) => {
			if (payload.length < HEADER) return;
			if (type === RESPONSE) {
				this.pending.get(pageKey(peer, payload))?.resolve(payload);
				return;
			}
			// Without the opt-in a terms request is dropped, as before it existed.
			if (payload[0] === TERMS) {
				if (this.profile && payload.length === HEADER && this.connected(peer))
					this.answerTerms(peer, payload);
				return;
			}
			if (payload[0] === OFFER) {
				if (
					payload.length === OFFER_BYTES &&
					payload[OFFER_BYTES - 1] <= 1 &&
					this.connected(peer)
				)
					// As for the other pages, an answer that cannot be sent is dropped.
					void this.answerOffer(peer, payload).catch(() => undefined);
				return;
			}
			if (payload[0] === HOLD) {
				if (payload.length <= HOLD_ASK_MOST && this.connected(peer))
					void this.answerHold(peer, payload).catch(() => undefined);
				return;
			}
			if (
				payload[0] !== IDS ||
				(payload.length !== HEADER && payload.length !== HEADER + ID_BYTES) ||
				!this.connected(peer)
			)
				return;
			this.answer(peer, payload);
		});
	}

	private answer(peer: Buffer, request: Buffer): void {
		const after = request.length === HEADER ? ZERO : request.subarray(HEADER);
		const ids: Buffer[] = [];
		for (const { asset } of this.policy?.assets ?? []) {
			const id = asset.assetId;
			if (id?.length === ID_BYTES && id.compare(after) > 0) ids.push(id);
		}
		ids.sort(Buffer.compare);
		const page = [request.subarray(0, HEADER)];
		for (const id of ids) {
			if (id.equals(page[page.length - 1])) continue;
			page.push(id);
			if (page.length === PAGE_IDS + 1) break;
		}
		this.transport.send({ peer, type: RESPONSE, payload: Buffer.concat(page) });
	}

	/** The started primary's terms, the delta at least 40, or the header alone for none. */
	private answerTerms(peer: Buffer, request: Buffer): void {
		const terms = this.policy?.forwardingTerms;
		const page = Buffer.alloc(terms ? TERMS_BYTES : HEADER);
		request.copy(page, 0, 0, HEADER);
		if (terms) {
			page.writeUInt32BE(terms.feeBaseMsat, HEADER);
			page.writeUInt32BE(terms.feeProportionalMillionths, HEADER + 4);
			page.writeUInt16BE(
				Math.max(terms.cltvExpiryDelta, MIN_DELTA),
				HEADER + 8
			);
		}
		this.transport.send({ peer, type: RESPONSE, payload: page });
	}

	/** An offered asset's description, unless the wallet has it, and its price now, or the header alone. */
	private async answerOffer(peer: Buffer, request: Buffer): Promise<void> {
		const id = request.subarray(HEADER, HEADER + ID_BYTES);
		const offered = (): PrimaryAssetPrice | undefined =>
			id.equals(ZERO)
				? undefined
				: this.offers().find(({ asset }) => asset.assetId?.equals(id));
		let entry = offered();
		let records: encoding.TlvRecord[] = [];
		if (entry && request[OFFER_BYTES - 1] === 0) {
			const described = await this.inTurn(peer, () =>
				this.describe(entry!, id)
			);
			if (!described) return;
			records = described;
			// Withdrawn or priced anew, or the peer gone, while the wallet was read.
			entry = offered();
			if (!this.connected(peer)) return;
		}
		this.transport.send({
			peer,
			type: RESPONSE,
			payload: Buffer.concat([
				request.subarray(0, HEADER),
				encoding.encodeTlvStreamSorted(
					entry ? [...records, ...priceRecords(entry)] : []
				)
			])
		});
	}

	/** What `work` answers, or nothing where the peer waits for as many answers as a wallet itself does. */
	private async inTurn<T>(
		peer: Buffer,
		work: () => T | Promise<T>
	): Promise<T | undefined> {
		const key = peer.toString('hex');
		const waiting = this.waiting.get(key) ?? 0;
		if (waiting >= MAX_READS) return undefined;
		this.waiting.set(key, waiting + 1);
		try {
			return await work();
		} finally {
			const left = this.waiting.get(key)! - 1;
			if (left) this.waiting.set(key, left);
			else this.waiting.delete(key);
		}
	}

	private async answerHold(peer: Buffer, request: Buffer): Promise<void> {
		const ask = readHoldAsk(request);
		const answer = await this.inTurn(peer, () =>
			this.policy?.hold?.(Buffer.from(peer), ask)
		);
		if (!answer || !this.connected(peer)) return;
		const { refusal, channelId } = answer;
		const number = (value: bigint | undefined): Buffer | undefined =>
			value === undefined ? undefined : u64(value);
		this.transport.send({
			peer,
			type: RESPONSE,
			payload: Buffer.concat([
				request.subarray(0, HEADER),
				holdStream(
					refusal
						? [[HoldRecord.Refusal, Buffer.from(refusal, 'latin1')]]
						: [
								[HoldRecord.Capacity, number(answer.capacitySats)],
								[HoldRecord.Units, number(answer.units)],
								[HoldRecord.Channel, channelId],
								[HoldRecord.Unit, number(answer.unitMsat)],
								[HoldRecord.FeeBase, number(answer.feeBaseMsat)],
								[HoldRecord.FeePpm, number(answer.feePpm)]
							]
				)
			])
		});
	}

	/** The policy's list, the descriptions of what has left it forgotten. */
	private offers(): readonly PrimaryAssetPrice[] {
		const list = this.policy?.assets ?? [];
		if (list !== this.describedList && this.descriptions.size) {
			const ids = new Set(
				list.map(({ asset }) => asset.assetId?.toString('hex'))
			);
			for (const id of this.descriptions.keys())
				if (!ids.has(id)) this.descriptions.delete(id);
		}
		this.describedList = list;
		return list;
	}

	/**
	 * The policy's description, or else the wallet's own: kept once found
	 * while the asset is offered, and otherwise read at most once a minute,
	 * however many ask. A primary can take its first units after the first ask.
	 */
	private describe(
		{ description }: PrimaryAssetPrice,
		assetId: Buffer
	): encoding.TlvRecord[] | Promise<encoding.TlvRecord[]> {
		if (description) return descriptionRecords(description);
		const key = assetId.toString('hex');
		const last = this.descriptions.get(key);
		if (last && (last.again === undefined || performance.now() < last.again))
			return last.records;
		const read: OwnRead = { records: this.ownDescription(assetId) };
		this.descriptions.set(key, read);
		// It never rejects.
		void read.records.then((records) => {
			if (!records.length) read.again = performance.now() + READ_AGAIN_MS;
		});
		return read.records;
	}

	private async ownDescription(assetId: Buffer): Promise<encoding.TlvRecord[]> {
		try {
			const own = await this.wallet.lookup?.(assetId);
			return own ? descriptionRecords(own) : [];
		} catch (error) {
			// A wallet may well offer an asset it holds no proof of yet.
			if (
				!this.closed &&
				!isTapError(error, tapfreighter.TapfreighterErrorCode.ProofNotFound)
			)
				this.report(error);
			return [];
		}
	}

	private report(error: unknown): void {
		try {
			this.wallet.onError?.(error);
		} catch {
			// A reporter that throws changes no answer.
		}
	}

	private async page(
		peer: Buffer,
		kind: number,
		body: Buffer | undefined,
		until: number
	): Promise<Buffer> {
		const late =
			kind === TERMS
				? "the peer's forwarding terms page timed out"
				: kind === OFFER
					? "the peer's asset offer page timed out"
					: kind === HOLD
						? "the peer's hold page timed out"
						: 'asset discovery timed out';
		if (this.closed) return refuse(E.NotReady, 'asset discovery has closed');
		if (!this.connected(peer))
			return refuse(E.PeerOffline, 'the peer is not connected');
		const wait = until - performance.now();
		if (wait <= 0) return refuse(E.Timeout, late);
		const header = Buffer.alloc(HEADER);
		header[0] = kind;
		globalThis.crypto.getRandomValues(header.subarray(1));
		const key = pageKey(peer, header);
		let timer: ReturnType<typeof setTimeout> | undefined;
		let cancelExpiry: (() => void) | undefined;
		try {
			return await new Promise<Buffer>((resolve, reject) => {
				timer = setTimeout(() => {
					cancelExpiry = afterPoll(() => reject(new TapError(E.Timeout, late)));
				}, wait);
				this.pending.set(key, { resolve, reject });
				this.transport.send({
					peer,
					type: REQUEST,
					payload: body ? Buffer.concat([header, body]) : header
				});
			});
		} finally {
			clearTimeout(timer);
			cancelExpiry?.();
			this.pending.delete(key);
		}
	}

	async list(peer: Buffer): Promise<Buffer[]> {
		if (!Buffer.isBuffer(peer))
			return refuse(E.Invalid, 'expected a compressed peer public key');
		const identity = keys.parseCompressedPubKey(peer, 'asset discovery peer');
		if (this.reads >= MAX_READS)
			throw new TapError(lightning.LightningErrorCode.TooManyRequests);
		const until = performance.now() + TIMEOUT_MS;
		const ids: Buffer[] = [];
		this.reads++;
		try {
			while (true) {
				const payload = await this.page(
					identity,
					IDS,
					ids[ids.length - 1],
					until
				);
				const count = (payload.length - HEADER) / ID_BYTES;
				if (payload[0] !== 1 || !Number.isInteger(count) || count > PAGE_IDS)
					return refuse(E.Invalid, 'invalid peer asset list page');
				if (ids.length + count > MAX_IDS)
					return refuse(
						E.Invalid,
						'the peer asset list exceeds the wallet read limit'
					);
				let previous = ids[ids.length - 1] ?? ZERO;
				for (let offset = HEADER; offset < payload.length; offset += ID_BYTES) {
					const id = payload.subarray(offset, offset + ID_BYTES);
					if (id.compare(previous) <= 0)
						return refuse(
							E.Invalid,
							'peer asset IDs must be nonzero and strictly increasing'
						);
					ids.push(id);
					previous = id;
				}
				if (count < PAGE_IDS) return ids;
			}
		} finally {
			this.reads--;
		}
	}

	/**
	 * The forwarding terms a connected peer states on its terms page, the
	 * delta at least 40, or `undefined` when it states none. A call while a
	 * read of that peer waits shares its answer. Terms reads do not count
	 * toward the bound on concurrent asset list reads.
	 */
	terms(peer: Buffer): Promise<AssetForwardingTerms | undefined> {
		if (!Buffer.isBuffer(peer))
			return refuse(E.Invalid, 'expected a compressed peer public key');
		const identity = keys.parseCompressedPubKey(peer, 'asset discovery peer');
		const key = identity.toString('hex');
		const waiting = this.termsReads.get(key)?.read;
		if (waiting) return waiting;
		// Sending can itself disconnect the peer. Reserve this read before
		// sending and leave any immediate replacement on reconnect alone.
		const current: TermsRead = {};
		this.termsReads.set(key, current);
		current.read = this.page(
			identity,
			TERMS,
			undefined,
			performance.now() + TERMS_TIMEOUT_MS
		)
			.then((payload): AssetForwardingTerms | undefined => {
				// Replies match their request by peer and token alone: the
				// reply's own kind is checked here.
				if (
					payload[0] !== TERMS ||
					(payload.length !== HEADER && payload.length < TERMS_BYTES)
				)
					return refuse(E.Invalid, 'invalid peer forwarding terms page');
				if (payload.length === HEADER) return undefined;
				return {
					feeBaseMsat: payload.readUInt32BE(HEADER),
					feeProportionalMillionths: payload.readUInt32BE(HEADER + 4),
					cltvExpiryDelta: Math.max(payload.readUInt16BE(HEADER + 8), MIN_DELTA)
				};
			})
			.finally(() => {
				if (this.termsReads.get(key) === current) this.termsReads.delete(key);
			});
		return current.read;
	}

	/** What a connected peer says of one asset. Its reads are counted apart from the list's. */
	async offer(
		peer: Buffer,
		assetId: Buffer,
		options: PeerAssetOfferOptions = {}
	): Promise<PeerAssetOffer> {
		if (!Buffer.isBuffer(peer))
			return refuse(E.Invalid, 'expected a compressed peer public key');
		const identity = keys.parseCompressedPubKey(peer, 'asset discovery peer');
		if (!Buffer.isBuffer(assetId) || assetId.length !== ID_BYTES)
			return refuse(E.Invalid, 'expected an asset ID of 32 bytes');
		if (this.offerReads >= MAX_READS)
			throw new TapError(lightning.LightningErrorCode.TooManyRequests);
		const id = Buffer.from(assetId);
		this.offerReads++;
		try {
			const payload = await this.page(
				identity,
				OFFER,
				Buffer.concat([id, Buffer.of(options.skipDescription ? 1 : 0)]),
				performance.now() + TIMEOUT_MS
			);
			const receivedAt =
				this.wallet.now?.() ?? BigInt(Math.floor(Date.now() / 1000));
			const { genesis, meta, bid, ask } = readOffer(payload);
			return {
				assetId: id,
				...this.proven(identity, id, genesis, meta),
				...(bid ? { bid } : {}),
				...(ask ? { ask } : {}),
				receivedAt
			};
		} finally {
			this.offerReads--;
		}
	}

	/** What a connected peer says to an ask for a channel. Its reads are counted with the offers'. */
	async hold(peer: Buffer, ask: AssetHoldAsk): Promise<AssetHoldAnswer> {
		const { assetId, id, units, channelId } = ask;
		for (const bytes of [assetId, id, channelId])
			if (bytes !== undefined && bytes?.length !== ID_BYTES)
				return refuse(E.Invalid, 'expected IDs of 32 bytes');
		if (this.offerReads >= MAX_READS)
			throw new TapError(lightning.LightningErrorCode.TooManyRequests);
		this.offerReads++;
		try {
			return readHoldAnswer(
				await this.page(
					keys.parseCompressedPubKey(peer, 'asset discovery peer'),
					HOLD,
					holdStream([
						[HoldAskRecord.Asset, assetId],
						[HoldAskRecord.Id, id],
						[HoldAskRecord.Units, units === undefined ? undefined : u64(units)],
						[HoldAskRecord.Channel, channelId]
					]),
					performance.now() + TIMEOUT_MS
				)
			);
		} finally {
			this.offerReads--;
		}
	}

	/** The parts of a description the asset ID proves. The rest is left out, and said. */
	private proven(
		peer: Buffer,
		assetId: Buffer,
		genesisBytes: Buffer | undefined,
		metaBytes: Buffer | undefined
	): Pick<PeerAssetOffer, 'name' | 'ticker' | 'decimalDisplay'> {
		if (!genesisBytes && !metaBytes) return {};
		const drop = (part: string): void =>
			this.report(
				new TapError(
					E.Invalid,
					`the ${part} the peer ${peer.toString('hex')} gave of asset ${assetId.toString('hex')} is not one a proof of it can verify with`
				)
			);
		const genesis = committed(
			genesisBytes,
			readGenesis,
			taprootAsset.genesisId,
			assetId
		);
		if (!genesis) {
			drop('description');
			return {};
		}
		// Empty: the peer has metadata, too large to send.
		const sent = metaBytes?.length ? metaBytes : undefined;
		const meta = committed(sent, readMeta, proof.metaHash, genesis.metaHash);
		if (sent && !meta) drop('metadata');
		return calledBy({ genesis, ...(meta && { meta }) });
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.node.off('peer:disconnect', this.disconnected);
		this.termsReads.clear();
		for (const wait of this.pending.values())
			wait.reject(new TapError(E.NotReady, 'asset discovery has closed'));
		this.pending.clear();
		this.transport.close();
	}
}
