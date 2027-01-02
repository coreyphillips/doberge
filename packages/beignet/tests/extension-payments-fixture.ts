import * as native from 'beignet/lightning';
import { createHash } from 'crypto';
import { asset as taproot, encoding, proof, rfq } from 'doberge';
import { formatHeight } from '../../../tests/unit/joint_format';
import type { AssetExtensionOptions } from '../src/extension';
import {
	createAssetLightningHost,
	lightningStore,
	type AssetDescription,
	type AssetLightningHost,
	type PrimaryAssetPrice
} from '../src/lightning';
import type { IAuxiliaryChannelConfig } from '../src/lightning-engine';
import { AssetLightningService } from '../src/lightning-service';
import {
	asset,
	boot,
	newRows,
	PRIMARY,
	type Booted,
	type Rows
} from './extension-harness';
import {
	fakeBackend,
	fakeChannel,
	fakeNode,
	fakeWallet,
	FUNDED_ASSET,
	KEY,
	quotingPeer,
	type FakeChannel,
	type FakeNode,
	type Started
} from './lightning-fakes';
import {
	HINT_SCID,
	HINT_TERMS,
	PAYEE_PRIVATE,
	PEER_PAYEE,
	relayDiscovery,
	TEN_SAT,
	WALLET_KEY
} from './lightning-profile-fixture';

/** The asset the wallet's channel holds. */
export const HELD = FUNDED_ASSET.toString('hex');
/** An asset of that name and metadata, with the ID that commits to both. */
export type Issued = AssetDescription & { assetId: Buffer };
export const issued = (
	tag: string,
	metadata?: object,
	decimalDisplay?: number
): Issued => {
	const meta: proof.MetaReveal | undefined = metadata && {
		type: proof.MetaType.Json,
		data: Buffer.from(JSON.stringify(metadata)),
		universeCommitments: false,
		unknownOddTypes: [],
		...(decimalDisplay === undefined ? {} : { decimalDisplay })
	};
	const genesis: taproot.Genesis = {
		firstPrevOut: { hash: Buffer.alloc(32, 0x11), index: 0 },
		tag,
		metaHash: meta ? proof.metaHash(meta) : Buffer.alloc(32),
		outputIndex: 0,
		type: taproot.AssetType.Normal
	};
	return {
		assetId: taproot.genesisId(genesis),
		genesis,
		...(meta ? { meta } : {})
	};
};

/** What the wallet's primary says and quotes, by the messages of the wire. */
export interface FakePrimary {
	offers: {
		assetId: Buffer;
		/** What it says the asset is, true or not. */
		says?: AssetDescription;
		bid?: rfq.FixedPoint;
		ask?: rfq.FixedPoint;
	}[];
	/** Units for a bitcoin, both ways. Undefined for no price. */
	rate?: rfq.FixedPoint;
	/** What it says it takes of each quote, where that is not all of it. */
	fill?: bigint;
	/** Its words where it refuses each quote with some. */
	refuses?: string;
	/** Connected, and answers nothing. */
	silent: boolean;
	/** What it was asked, in order. */
	asked: ('ids' | 'terms' | 'offer' | 'price' | 'quote')[];
}
const PAGE = 54991;
const HEADER = 17;
/** Has a stand-in for the primary answer what `node` asks it. */
export const primaryOf = (node: FakeNode): FakePrimary => {
	const primary: FakePrimary = {
		offers: [],
		rate: TEN_SAT,
		silent: false,
		asked: []
	};
	const pages = node as unknown as {
		sendRawCustomMessage(peer: string, type: number, payload: Buffer): void;
	};
	quotingPeer(
		{ node } as Started,
		() => primary.rate,
		undefined,
		() =>
			primary.refuses === undefined
				? primary.rate && { rate: primary.rate, fill: primary.fill }
				: { reject: { code: 1, message: primary.refuses } }
	);
	const quote = pages.sendRawCustomMessage;
	pages.sendRawCustomMessage = (peer, type, payload): void => {
		if (type === rfq.RFQ_REQUEST_TYPE) primary.asked.push('quote');
		if (type !== PAGE) {
			if (!primary.silent) quote(peer, type, payload);
			return;
		}
		const kind = payload[0];
		const known = payload[payload.length - 1] === 1;
		primary.asked.push(
			kind === 1 ? 'ids' : kind === 2 ? 'terms' : known ? 'price' : 'offer'
		);
		if (primary.silent) return;
		const about = primary.offers.find(({ assetId }) =>
			assetId.equals(payload.subarray(HEADER, HEADER + 32))
		);
		const records: [number, Buffer][] = [];
		if (kind === 3 && about) {
			const { says, bid, ask } = about;
			if (says && !known) {
				records.push([1, taproot.encodeGenesis(says.genesis)]);
				if (says.meta) records.push([3, proof.encodeMetaReveal(says.meta)]);
			}
			if (bid) records.push([5, rfq.encodeFixedPoint(bid)]);
			if (ask) records.push([7, rfq.encodeFixedPoint(ask)]);
		}
		const body =
			kind === 1
				? // In the order the wire asks for.
					Buffer.concat(
						primary.offers
							.map(({ assetId }) => assetId)
							.sort((a, b) => a.compare(b))
					)
				: encoding.encodeTlvStreamSorted(
						records.map(([tag, value]) => ({ type: BigInt(tag), value }))
					);
		setImmediate(() =>
			node.emit('raw-custom-message', {
				peerPubkey: peer,
				type: PAGE + 2,
				payload: Buffer.concat([payload.subarray(0, HEADER), body])
			})
		);
	};
	return primary;
};

/**
 * A node of this package in the place of the stand-in, with its own server of
 * quotes and its own price: ten sats a unit, and `units` on its side of the
 * wallet's channel. `limits` are how much it trades.
 */
export const realPrimary = (
	{ node, clock }: Pick<Wallet, 'node' | 'clock'>,
	units: bigint,
	limits: Partial<PrimaryAssetPrice> = {}
): AssetLightningHost<unknown> => {
	const key = WALLET_KEY.toString('hex');
	const now = (): bigint => BigInt(Math.floor(clock.ms / 1000));
	const host = createAssetLightningHost<unknown>({
		store: lightningStore(fakeBackend()),
		hrp: 'taprt',
		...formatHeight(),
		fixedOutputFees: {},
		forwards: true,
		now
	});
	const other = fakeNode([{ pubkey: key, remoteInit: {} }], now);
	other.hooks = host.attachment
		.auxiliaryChannels as unknown as IAuxiliaryChannelConfig;
	const channel = fakeChannel(1, key, 'NORMAL', units);
	other.channels.push(channel);
	host.attachment.bind(other);
	host.start(fakeWallet(), {
		fetchProvenance: async () => {
			throw new Error('not reached in this test');
		},
		forwarding: true,
		primary: {
			assets: [
				{
					asset: { assetId: FUNDED_ASSET },
					rate: (): rfq.FixedPoint => TEN_SAT,
					spreadPpm: 0,
					maxUnitsOut: 10_000n,
					maxUnitsIn: 10_000n,
					...limits
				}
			]
		}
	});
	relayDiscovery({ node, key }, { node: other, key: PRIMARY });
	return host;
};

/** A daemon's life over its database, which a test can end between two commits. */
export interface Life {
	rows: Rows;
	commits: number;
	/** It ends as soon as this many are done. */
	endsAfter?: number;
	over: boolean;
	/** The HTLCs that went out: the quote each was sent under, and its number in the channel. */
	sent: { quoteId: string; htlcId: bigint }[];
	/** The HTLCs the primary has offered. */
	offered: bigint;
}
const lifeOf = (inner: Rows): Life => {
	const life: Life = {
		rows: inner,
		commits: 0,
		over: false,
		sent: [],
		offered: 0n
	};
	let inTransaction = false;
	let wrote = false;
	const commit = (): void => {
		life.commits++;
		if (life.commits === life.endsAfter) life.over = true;
	};
	const calls: Record<string, (run: () => unknown) => unknown> = {
		// One that only read is no commit.
		transaction: (run) => {
			inTransaction = true;
			wrote = false;
			try {
				const answer = run();
				if (wrote) commit();
				return answer;
			} finally {
				inTransaction = false;
			}
		}
	};
	calls.saveMetadata = calls.deleteMetadata = (run): unknown => {
		const answer = run();
		wrote = true;
		if (!inTransaction) commit();
		return answer;
	};
	life.rows = new Proxy(inner, {
		get(target, name): unknown {
			const value: unknown = Reflect.get(target, name);
			if (typeof value !== 'function') return value;
			const call = calls[String(name)];
			return call
				? (...args: unknown[]): unknown => call(() => value.apply(target, args))
				: value.bind(target);
		}
	});
	return life;
};

/** The module over a wallet that holds units in its channel with the primary. */
export interface Wallet extends Booted {
	clock: { ms: number };
	life: Life;
	primary: FakePrimary;
	channel: FakeChannel;
}
/** The clock of every wallet here, in milliseconds. */
export const START = 1_800_000_000_000;
export const DAY = 86_400_000;

export const openWallet = async (
	given: {
		options?: object;
		online?: boolean;
		rows?: Rows;
		/** The wallet that ran before over the same database and node. */
		after?: Wallet;
		/** Of its channel. Null for a wallet without one. */
		channel?: Parameters<typeof asset>[2] | null;
	} = {}
): Promise<Wallet> => {
	const { after } = given;
	const clock = after?.clock ?? { ms: START };
	const life = after?.life ?? lifeOf(given.rows ?? newRows());
	const booted = await boot(
		{
			role: 'wallet',
			primaryPeer: () => PRIMARY,
			now: () => clock.ms,
			...given.options
		} as AssetExtensionOptions,
		{
			rows: life.rows,
			closed: () => life.over,
			...(given.online === undefined ? {} : { online: given.online }),
			...(after ? { node: after.node, channels: after.channels } : {})
		}
	);
	const { node } = booted;
	if (!after) {
		node.getNodeId = (): string => WALLET_KEY.toString('hex');
		const graph = new native.gossip.NetworkGraph();
		node.getGraph = (): native.gossip.NetworkGraph => graph;
		const calls = node as unknown as Record<
			string,
			(...args: unknown[]) => unknown
		>;
		for (const name of ['sendPaymentToRoute', 'createInvoice']) {
			const real = calls[name];
			calls[name] = (...args): unknown => {
				if (life.over) throw new Error('the daemon has stopped');
				return real(...args);
			};
		}
		const pay = calls.sendPaymentToRoute;
		calls.sendPaymentToRoute = (...args): unknown => {
			const before = node.channels.map(({ info }) => info.nextLocalHtlcId);
			try {
				return pay(...args);
			} finally {
				const { hostRecord } = (
					args[8] as { assetPayment: { hostRecord: Buffer } }
				).assetPayment;
				for (const [n, { info }] of node.channels.entries())
					if (info.nextLocalHtlcId > before[n])
						life.sent.push({
							quoteId: hostRecord.toString('hex'),
							htlcId: before[n]
						});
			}
		};
		if (given.channel !== null) asset(booted, 2, given.channel);
	}
	const wallet: Wallet = Object.assign(booted, {
		clock,
		life,
		primary: after?.primary ?? primaryOf(node),
		channel: node.channels[0]
	});
	const supply = booted.supply();
	node.hooks = supply!.auxiliaryChannels as unknown as IAuxiliaryChannelConfig;
	await booted.until(
		async () => (await booted.get<{ ready: boolean }>('/info')).ready,
		'the start'
	);
	return wallet;
};
/** The same wallet after the daemon was stopped, if it still ran, and started. */
export const again = async (
	wallet: Wallet,
	options: object = {}
): Promise<Wallet> => {
	await wallet.stop();
	wallet.life.over = false;
	delete wallet.life.endsAfter;
	return openWallet({ after: wallet, options });
};

/** An invoice of somebody past the primary, whose hint names the way. */
export const invoiceFor = (
	{ clock }: Pick<Wallet, 'clock'>,
	amountMsat: bigint | undefined,
	seed: number,
	options: {
		description?: string;
		/** Whose key signs it. The primary's own invoice names no way to it. */
		payee?: Buffer;
		network?: native.invoice.Network;
		/** What the hop past the primary asks, where that is not the usual. */
		terms?: Partial<typeof HINT_TERMS>;
		/** How long it is good, in seconds. An hour where nobody says. */
		expiry?: number;
	} = {}
): { bolt11: string; paymentHash: string; preimage: Buffer } => {
	const { payee = PAYEE_PRIVATE } = options;
	const preimage = Buffer.alloc(32, seed);
	const paymentHash = createHash('sha256').update(preimage).digest();
	const { Feature, FeatureFlags } = native.features;
	const featureBits = FeatureFlags.empty();
	featureBits.setCompulsory(Feature.TLV_ONION);
	featureBits.setCompulsory(Feature.PAYMENT_SECRET);
	const bolt11 = native.invoice.encode({
		network: options.network ?? native.invoice.Network.REGTEST,
		...(amountMsat === undefined ? {} : { amountMsat }),
		timestamp: Math.floor(clock.ms / 1000),
		paymentHash,
		paymentSecret: Buffer.alloc(32, 9),
		description: options.description ?? 'Lunch',
		expiry: options.expiry ?? 3600,
		minFinalCltvExpiry: 18,
		featureBits,
		...(payee.equals(PEER_PAYEE)
			? {}
			: {
					routingHints: [
						[
							{
								pubkey: KEY,
								shortChannelId: HINT_SCID,
								...HINT_TERMS,
								...options.terms
							}
						]
					]
				}),
		privateKey: payee
	});
	return { bolt11, paymentHash: paymentHash.toString('hex'), preimage };
};

/** What the primary was asked for a caller. A pass asks for the name of the wallet's asset by itself. */
export const askedFor = ({ primary }: Wallet): string[] =>
	primary.asked.filter((what) => what !== 'offer');

/** The HTLCs of its own the wallet has out, by their number in the channel. */
export const out = ({ channel }: Wallet): bigint[] =>
	[...(channel.state.htlcs as Map<string, { id: bigint }>)]
		.filter(([name]) => name.startsWith('offered-'))
		.map(([, { id }]) => id);
/** Ends what the wallet has out, or one of it: paid with a preimage, and failed without. */
export const end = (
	wallet: Wallet,
	preimage?: Buffer,
	ids: readonly bigint[] = out(wallet)
): void => {
	for (const id of ids)
		wallet.node.endHtlc(
			wallet.channel,
			id,
			preimage ? 'fulfilled' : 'failed',
			preimage ? { preimage } : {}
		);
};

const { RECEIVED } = native.channel.HtlcDirection;
const { INCOMING } = native.node.PaymentDirection;
const { COMPLETED, FAILED } = native.node.PaymentStatus;
export interface Asked {
	quoteId: string;
	paymentHash: string;
	/** The channel that the units come over, and their asset. Left out, those of `wallet.channel`. */
	over?: { channel: FakeChannel; assetId: string };
}
const landed = (
	wallet: Wallet,
	{ paymentHash, over }: Asked,
	htlcId: bigint,
	units: bigint,
	more: object
): void =>
	wallet.node.hooks!.onHtlcResolved!({
		htlcId,
		direction: RECEIVED,
		paymentHash: Buffer.from(paymentHash, 'hex'),
		auxiliaryAmount: units,
		allocations: [{ assetId: over?.assetId ?? HELD, units }],
		peerPubkey: PRIMARY,
		channelId: (over?.channel ?? wallet.channel).info.channelId,
		...more
	} as never);
/** The invoice as the engine makes it where it can collect parts. The fake node makes none like that here. */
const inParts = (bolt11: string): string => {
	const { featureBits, ...invoice } = native.invoice.decode(bolt11);
	featureBits!.setOptional(native.features.Feature.BASIC_MPP);
	return native.invoice.encode({
		...invoice,
		featureBits,
		privateKey: PAYEE_PRIVATE
	});
};
/** The primary offers these units for an invoice, each an HTLC of its own. Throws where the wallet refuses one. */
export const offerUnits = (
	wallet: Wallet,
	{ quoteId, paymentHash, over }: Asked,
	parts: readonly bigint[]
): bigint[] => {
	const { node, life } = wallet;
	const { channel, assetId } = over ?? { ...wallet, assetId: HELD };
	const invoice = node.invoices.get(paymentHash)!;
	const bolt11 = parts.length > 1 ? inParts(invoice.bolt11) : invoice.bolt11;
	const total = parts.reduce((sum, units) => sum + units, 0n);
	const worth = (units: bigint): bigint => (invoice.amountMsat * units) / total;
	const taken: { channelId: Buffer; htlcId: bigint; amountMsat: bigint }[] = [];
	for (const units of parts) {
		const htlcId = life.offered++;
		node.hooks!.valueIncomingHtlc!({
			peerPubkey: PRIMARY,
			channelId: channel.info.channelId,
			htlcId,
			paymentHash: Buffer.from(paymentHash, 'hex'),
			wireAmountMsat: 355_000n,
			customRecords: new Map(),
			allocations: [{ assetId, units }],
			hostRecord: Buffer.from(quoteId, 'hex'),
			hopPayload: {
				amountToForwardMsat: worth(units),
				...(parts.length > 1 ? { totalMsat: invoice.amountMsat } : {})
			},
			isFinalHop: true,
			acceptedHtlcs: [...taken],
			invoice: { paymentHash, bolt11 }
		} as never);
		taken.push({
			channelId: channel.info.channelId,
			htlcId,
			amountMsat: worth(units)
		});
	}
	return taken.map(({ htlcId }) => htlcId);
};
/** The node calls an invoice paid, which it does before the units of `offerUnits` are the wallet's for good. */
export const claimed = (
	{ node, clock }: Wallet,
	{ paymentHash }: Asked
): void => {
	node.invoices.get(paymentHash)!.settledAt = Math.floor(clock.ms / 1000);
	node.payments.set(paymentHash, {
		paymentHash: Buffer.from(paymentHash, 'hex'),
		direction: INCOMING,
		status: COMPLETED
	});
};
/** Units of `offerUnits` arrive for good. */
export const settle = (
	wallet: Wallet,
	asked: Asked,
	htlcId: bigint,
	units: bigint
): void => {
	claimed(wallet, asked);
	landed(wallet, asked, htlcId, units, { outcome: 'fulfilled' });
};
/** Units for an invoice arrive: one HTLC of each number. */
export const payIn = (
	wallet: Wallet,
	asked: Asked,
	...parts: bigint[]
): bigint[] => {
	const ids = offerUnits(wallet, asked, parts);
	ids.forEach((id, index) => settle(wallet, asked, id, parts[index]));
	return ids;
};
/** The payer takes units back on the chain that had arrived. */
export const takeBack = (
	wallet: Wallet,
	asked: Asked,
	htlcId: bigint,
	units: bigint,
	last = true
): void => {
	if (last)
		wallet.node.payments.set(asked.paymentHash, {
			paymentHash: Buffer.from(asked.paymentHash, 'hex'),
			direction: INCOMING,
			status: FAILED
		});
	landed(wallet, asked, htlcId, units, {
		outcome: 'failed',
		preimageRevealed: true
	});
};
/** What a cancel by the daemon's own route does: the record says failed, whatever is out. */
export const cancelled = (
	{ node }: Wallet,
	{ paymentHash }: { paymentHash: string }
): void => {
	Object.assign(node.payments.get(paymentHash) as object, {
		status: FAILED,
		failureReason: 'Payment failed locally'
	});
};
/** The daemon pays or has paid an invoice by a route of its own. */
export const paidByDaemon = (
	wallet: Wallet,
	paymentHash: string,
	status: keyof typeof native.node.PaymentStatus,
	preimage?: Buffer
): void => {
	wallet.node.payments.set(paymentHash, {
		paymentHash: Buffer.from(paymentHash, 'hex'),
		direction: native.node.PaymentDirection.OUTGOING,
		status: native.node.PaymentStatus[status],
		preimage
	});
};

type Call = (...args: never[]) => unknown;
/** Puts something in the place of a call of the host, which it is handed, until `undo`. */
export const standIns = (): {
	put(
		name: keyof AssetLightningService,
		run: (real: (...args: unknown[]) => unknown, ...args: never[]) => unknown
	): void;
	undo(): void;
} => {
	const host = AssetLightningService.prototype as unknown as Record<
		string,
		Call | undefined
	>;
	const undo: (() => void)[] = [];
	return {
		put(name, run): void {
			const real = host[name];
			host[name] = function (this: unknown, ...args: never[]): unknown {
				return run(
					(...given) => (real as Call).apply(this, given as never[]),
					...args
				);
			};
			undo.unshift(() => {
				if (real) host[name] = real;
				else delete host[name];
			});
		},
		undo: () => undo.splice(0).forEach((back) => back())
	};
};

/** The module's own waits, in milliseconds. */
export const WAITS = {
	/** For what a primary offers. */
	list: 4_000,
	/** For a quote. */
	quote: 9_000,
	/** For the end of a payment that was started. */
	end: 8_000
};
/** Ends each wait of exactly one of these lengths at once, until the answer is called. */
export const cutShort = (...waits: number[]): (() => void) => {
	const real = globalThis.setTimeout;
	globalThis.setTimeout = ((run: () => void, ms?: number) =>
		real(run, waits.includes(ms!) ? 20 : ms)) as typeof setTimeout;
	return () => {
		globalThis.setTimeout = real;
	};
};

/** What the events of one kind said, in order. */
export const told = (
	{ events }: Pick<Booted, 'events'>,
	kind: 'payment' | 'receive'
): unknown[] =>
	events
		.filter(({ name }) => name === `assets:${kind}`)
		.map(({ data }) => data);
