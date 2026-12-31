import { createHash } from 'crypto';
import { EAddressType } from 'beignet';
import { Transaction } from 'bitcoinjs-lib';
import { proof, rfq, store, type tapgarden } from 'doberge';
import { unwrap } from '../src';
import type {
	AssetExtensionOffer,
	AssetExtensionPrimary,
	AssetPrice,
	AssetPrimaryOptions
} from '../src/extension';
import { assetBackend } from '../src/extension-rows';
import { ownedScript } from '../src/lightning-dual-funding-data';
import type {
	IAuxiliaryChannelConfig,
	IAuxiliaryForwardLegResolution,
	IAuxiliaryForwardRequest,
	IAuxiliaryForwardTerms
} from '../src/lightning-engine';
import {
	boot,
	hostStore,
	PRIMARY,
	viewOf,
	type Booted,
	type Rows
} from './extension-harness';
import { conversionRequest } from './lightning-conversion-fixture';
import { mintedCoin } from './lightning-conversion-world';
import { FUNDED_ASSET } from './lightning-fakes';
import { alias } from './lightning-profile-fixture';

/** The one peer there is: a wallet of the primary's. */
export const WALLET = PRIMARY;
/** Noon of a UTC day, in milliseconds. */
export const NOON = Date.UTC(2026, 11, 27, 12);
export const DAY = '2026-12-27';
export const MIDNIGHT = Date.UTC(2026, 11, 28);
/** The asset that the channels of the tests hold. */
export const ASSET = FUNDED_ASSET.toString('hex');
/** One unit a satoshi. */
export const RATE = 100_000_000;
/** The ordinary channel, with a third node, that a payment in bitcoin comes in on. */
const STREET = {
	channelId: Buffer.alloc(32, 0x31),
	peer: '03' + 'cd'.repeat(32)
};

export const offerOf = (
	more: Partial<AssetExtensionOffer> = {}
): AssetExtensionOffer => ({
	assetId: ASSET,
	spreadPpm: 0,
	maxUnitsOut: '5000000',
	maxUnitsIn: '5000000',
	dailyUnits: { out: '10000000', in: '10000000' },
	room: { sharePpm: 0, maxUnits: '0' },
	...more
});

export const storesOf = (rows: Rows): store.KeyValueStores['stores'] =>
	store.keyValueStores(assetBackend(viewOf(rows))).stores;

/** A coin with units, the transaction it is on, and the history that proves it. */
export interface Coin {
	record: tapgarden.OwnedAssetRecord;
	file: Buffer;
	transaction: string;
}
export const coinOf = async (
	n: number,
	units: bigint,
	sats = 1_000n,
	/** Of its block. */
	height?: number,
	/** Of its transaction: the expiry of a payment out that ran out, where it is the claim of one. */
	lockTime = 0
): Promise<Coin> => {
	const { file, record } = await mintedCoin();
	const last = proof.fileLastProof(proof.decodeFile(file));
	const [{ pkScript }] = last.anchorTx.txOut;
	const moved: proof.Proof = {
		...last,
		...(height === undefined ? {} : { blockHeight: height }),
		anchorTx: {
			...last.anchorTx,
			txIn: last.anchorTx.txIn.map((each) => ({ ...each, sequence: n })),
			txOut: [{ value: sats, pkScript }],
			lockTime
		},
		inclusionProof: { ...last.inclusionProof, outputIndex: 0 }
	};
	const txid = Buffer.from(proof.txid(moved.anchorTx)).reverse();
	return {
		record: {
			...record,
			assetId: ASSET,
			amount: String(units),
			anchorOutPoint: `${txid.toString('hex')}:0`,
			scriptKey: ownedScript(record.scriptKeyDescriptor!).toString('hex')
		},
		file: proof.encodeFile(proof.newFile(0, [moved])),
		transaction: proof.encodeTx(moved.anchorTx).toString('hex')
	};
};
/** Puts such a coin in the primary's wallet, or changes what is said of it there. */
export const put = async (
	{ rows }: Pick<Primary, 'rows'>,
	coin: Coin,
	more: Partial<tapgarden.OwnedAssetRecord> = {}
): Promise<Coin> => {
	const { assets, proofs } = storesOf(rows);
	const { assetId, scriptKey, anchorOutPoint } = { ...coin.record, ...more };
	await assets.putAsset({ ...coin.record, ...more });
	await proofs.putProofFile(assetId, scriptKey, coin.file, anchorOutPoint);
	return coin;
};
/** The coin by the claim of a payment that came in, which shows its preimage. */
export const showing = (coin: Coin, preimage: Buffer): Coin => {
	const claiming = Transaction.fromHex(coin.transaction);
	claiming.setWitness(0, [
		Buffer.alloc(64, 1),
		preimage,
		Buffer.alloc(80, 2),
		Buffer.alloc(65, 3)
	]);
	return { ...coin, transaction: claiming.toHex() };
};
/** The row of a claim of a closed channel, as the host signs it, and with the block it is in once there is one. */
export const claim = (
	{ rows }: Pick<Primary, 'rows'>,
	channelId: string,
	index: number,
	{ transaction, record }: Pick<Coin, 'transaction' | 'record'>,
	height?: number,
	/** The transaction that it spends. */
	parent = 'cc'.repeat(32)
): void =>
	hostStore(rows).transaction((tx) =>
		tx.put(
			`dual-opening/payout/${channelId}/${parent}/${index}`,
			JSON.stringify({
				transaction,
				files: [],
				script: record.scriptKeyDescriptor,
				anchor: record.anchorKeyDescriptor,
				...(height === undefined
					? {}
					: { confirmed: { height, header: '00'.repeat(80) } })
			})
		)
	);
/**
 * The row of the first of the two transactions that take a payment from this
 * side's own commitment. Answers its ID: the claim of the units spends it.
 */
export const firstOfTwo = (
	{ rows }: Pick<Primary, 'rows'>,
	channelId: string,
	{ transaction }: Pick<Coin, 'transaction'>
): string => {
	const txid = Transaction.fromHex(transaction).getId();
	hostStore(rows).transaction((tx) =>
		tx.put(
			`dual-opening/htlc-child/${channelId}/${txid}`,
			JSON.stringify({ transaction, files: [] })
		)
	);
	return txid;
};
export interface Listed {
	tx_hash: string;
	tx_pos: number;
	value: number;
	height: number;
	address: string;
}
/** The wallet's coins that carry no units: confirmed ones, by their sats, and any other. */
export const coins = async (
	{ wallet }: Pick<Primary, 'wallet'>,
	confirmed: number[],
	others: Partial<Listed>[] = []
): Promise<Listed[]> => {
	const own = wallet.data.addressIndex[EAddressType.p2wpkh];
	const utxos = [...confirmed.map((value) => ({ value })), ...others].map(
		(coin, i) => ({
			...own,
			tx_hash: Buffer.alloc(32, i + 1).toString('hex'),
			tx_pos: 0,
			value: 0,
			height: 1,
			...coin
		})
	);
	const balance = utxos.reduce((sum, { value }) => sum + value, 0);
	unwrap(await wallet.updateData({ utxos, balance }));
	return utxos;
};
/** The callbacks that the module wants called every 30 seconds. */
const looks = new Set<() => void>();
/**
 * Keeps the module's own timer for a test to call, and the steady clock where it
 * is: a test sets the module's clock to where it wants it. Answers what puts the
 * real ones back.
 */
export const catchLooks = (): (() => void) => {
	const { setInterval, clearInterval } = globalThis;
	const caught = new Map<unknown, () => void>();
	// A test that has a steady clock of its own keeps that one.
	const isOwn = Object.getOwnPropertyNames(performance).includes('now');
	const steady = performance.now();
	if (!isOwn) performance.now = (): number => steady;
	globalThis.setInterval = ((run: () => void, ms?: number) => {
		if (ms !== 30_000) return setInterval(run, ms);
		const timer = { unref: (): void => undefined };
		caught.set(timer, run);
		looks.add(run);
		return timer;
	}) as typeof setInterval;
	globalThis.clearInterval = ((timer: NodeJS.Timeout) => {
		const run = caught.get(timer);
		if (run) looks.delete(run);
		else clearInterval(timer);
	}) as typeof clearInterval;
	return (): void => {
		Object.assign(globalThis, { setInterval, clearInterval });
		if (!isOwn) delete (performance as { now?: unknown }).now;
		looks.clear();
	};
};
export const looking = (): number => looks.size;

/** The requests and the payments there were, over all primaries: a restart begins no new count. */
let seed = 0;
let paid = 0;

/** A payment under way, as the engine hands it to the host. It ends at the primary that runs then. */
export interface Paying {
	fulfil(at?: Primary): void;
	fail(at?: Primary): void;
}

export interface Primary extends Booted {
	/** The clock of the module and the engine, in milliseconds. */
	clock: { now: number };
	/** What the app's price answers, by asset. */
	prices: Map<string, AssetPrice | null>;
	/** Sets the price of the asset, as read now, and has the module ask for it. */
	price(rate?: number, time?: number): Promise<void>;
	/** The module looks, as it does every 30 seconds. */
	look(): Promise<void>;
	view(): Promise<AssetExtensionPrimary>;
	offer(...offers: AssetExtensionOffer[]): Promise<AssetExtensionPrimary>;
	/** What a wallet is answered that asks for this. Undefined for a refusal. */
	ask(
		request: rfq.QuoteRequest,
		wallet?: string
	): Promise<rfq.QuoteAccept | undefined>;
	/** What it reads in the refusal of this. Undefined for a quote. */
	word(request: rfq.QuoteRequest, wallet?: string): Promise<string | undefined>;
	/** A wallet's request to be paid so many units. */
	toBePaid(units: number, assetId?: string): rfq.QuoteRequest;
	/** A wallet's request to pay so many sats with units. */
	toPay(sats: number, assetId?: string): rfq.QuoteRequest;
	/** A wallet's request to switch a channel to the asset. */
	toAsset(channelId: string, assetId?: string): rfq.QuoteRequest;
	/** A wallet's request to switch a channel back to bitcoin. */
	toBitcoin(channelId: string, assetId?: string): rfq.QuoteRequest;
	/** Somebody pays a wallet's invoice: bitcoin in, units out over the channel. */
	paid(quote: rfq.QuoteAccept, units: number, channelId: string): Paying;
	/** A wallet pays with units, which come in over the channel. */
	pays(
		quote: rfq.QuoteAccept,
		units: number,
		channelId: string,
		assetId?: string
	): Paying;
}

/** A module of a primary, started, with a price for the asset unless `prices` says otherwise. */
export const primaryUp = async (
	given: {
		clock?: { now: number };
		prices?: Primary['prices'];
		options?: Partial<AssetPrimaryOptions>;
	} & Parameters<typeof boot>[1] = {}
): Promise<Primary> => {
	const clock = given.clock ?? { now: NOON };
	const prices: Primary['prices'] =
		given.prices ?? new Map([[ASSET, { rate: RATE, time: clock.now }]]);
	const booted = await boot(
		{
			role: 'primary',
			now: () => clock.now,
			price: (assetId) => prices.get(assetId),
			...given.options
		},
		given
	);
	const quote = (
		toAsset: boolean,
		more: Parameters<typeof conversionRequest>[0]
	): rfq.QuoteRequest =>
		conversionRequest({
			toAsset,
			id: createHash('sha256').update(`quote ${++seed}`).digest(),
			expiry: BigInt(Math.floor(clock.now / 1000)) + 600n,
			...more
		});
	const payment = (
		toAsset: boolean,
		assetId: string,
		maxInAsset: bigint
	): rfq.QuoteRequest => ({
		...quote(toAsset, {
			plain: true,
			asset: { assetId: Buffer.from(assetId, 'hex') }
		}),
		maxInAsset,
		executionPolicy: rfq.ExecutionPolicy.FillOrKill
	});
	const hooks = ({
		supply
	}: Pick<Booted, 'supply'>): Required<IAuxiliaryChannelConfig> =>
		supply()!.auxiliaryChannels as unknown as Required<IAuxiliaryChannelConfig>;
	/** What the host has the engine do with an HTLC. */
	const taken = (htlc: IAuxiliaryForwardRequest): IAuxiliaryForwardTerms => {
		const terms = hooks(booted).prepareForward(htlc);
		if (!terms) throw new Error('the host knows no quote of this payment');
		return terms;
	};
	const hashOf = (): Buffer =>
		createHash('sha256').update(`payment ${++paid}`).digest();
	/** The quote, or what a refusal says. */
	const answered = async (
		request: rfq.QuoteRequest,
		wallet = WALLET
	): Promise<rfq.QuoteAccept | string> => {
		let answer: rfq.QuoteAccept | string | undefined;
		booted.node.sendRawCustomMessage = (
			_peer: string,
			type: number,
			payload: Buffer
		): void => {
			if (type === rfq.RFQ_ACCEPT_TYPE) answer = rfq.decodeAccept(payload);
			else if (type === rfq.RFQ_REJECT_TYPE)
				answer = rfq.decodeReject(payload).message.toString();
		};
		booted.node.emit('raw-custom-message', {
			peerPubkey: wallet,
			type: rfq.RFQ_REQUEST_TYPE,
			payload: rfq.encodeRequest(request)
		});
		await booted.until(() => answer !== undefined, 'an answer to the request');
		return answer!;
	};
	const settled = async (): Promise<void> => {
		// What the module does with a price or a look is done by its next answer.
		await booted.get('/primary');
	};
	const primary: Primary = {
		...booted,
		clock,
		prices,
		price: async (rate = RATE, time = clock.now): Promise<void> => {
			prices.set(ASSET, { rate, time });
			await primary.look();
		},
		look: async (): Promise<void> => {
			for (const run of looks) run();
			await new Promise((resolve) => setImmediate(resolve));
			await settled();
		},
		view: () => booted.get<AssetExtensionPrimary>('/primary'),
		offer: async (...offers) => {
			const answer = await booted.post<AssetExtensionPrimary>(
				'/primary/offers',
				{ offers }
			);
			await settled();
			return answer;
		},
		ask: async (request, wallet) => {
			const answer = await answered(request, wallet);
			return typeof answer === 'string' ? undefined : answer;
		},
		word: async (request, wallet) => {
			const answer = await answered(request, wallet);
			return typeof answer === 'string' ? answer : undefined;
		},
		toBePaid: (units, assetId = ASSET) => payment(true, assetId, BigInt(units)),
		toPay: (sats, assetId = ASSET) =>
			payment(false, assetId, 1000n * BigInt(sats)),
		toAsset: (channelId, assetId = ASSET) =>
			quote(true, {
				channelId,
				asset: { assetId: Buffer.from(assetId, 'hex') }
			}),
		toBitcoin: (channelId, assetId = ASSET) =>
			quote(false, {
				channelId,
				asset: { assetId: Buffer.from(assetId, 'hex') }
			}),
		paid: ({ id, inAssetRate }, units, channelId) => {
			const paymentHash = hashOf();
			const htlcId = BigInt(paid);
			const { channelId: street, peer } = STREET;
			// The quote's rate has the sats in it that carry the units.
			const msat = rfq.unitsToMilliSatoshi(
				{ coefficient: BigInt(units), scale: 0 },
				inAssetRate
			);
			const { outgoingHtlc } = taken({
				paymentHash,
				incoming: {
					channelId: street,
					peerPubkey: peer,
					htlcId,
					wireAmountMsat: msat + 1000n,
					cltvExpiry: 600,
					customRecords: new Map(),
					auxiliaryChannel: false
				},
				shortChannelId: alias(id),
				amountToForwardMsat: msat,
				outgoingCltvExpiry: 500
			});
			const allocations = outgoingHtlc!.allocations!;
			const end = (
				outcome: IAuxiliaryForwardLegResolution['outcome'],
				at: Primary = primary
			): void =>
				hooks(at).onForwardLegResolved({
					paymentHash,
					incomingChannelId: street,
					incomingHtlcId: htlcId,
					leg: 'outgoing',
					outcome,
					onChain: false,
					customRecords: new Map(),
					channelId: Buffer.from(channelId, 'hex'),
					htlcId,
					auxiliaryAmount: allocations.reduce(
						(sum, each) => sum + each.units,
						0n
					),
					allocations
				});
			return {
				fulfil: (at) => end('fulfilled', at),
				fail: (at) => end('failed', at)
			};
		},
		pays: ({ id }, units, channelId, assetId = ASSET) => {
			const paymentHash = hashOf();
			const htlcId = BigInt(paid);
			const incoming = {
				channelId: Buffer.from(channelId, 'hex'),
				peerPubkey: WALLET,
				htlcId,
				auxiliaryAmount: BigInt(units),
				allocations: [{ assetId, units: BigInt(units) }]
			};
			taken({
				paymentHash,
				incoming: {
					...incoming,
					wireAmountMsat: 355_000n,
					cltvExpiry: 600,
					customRecords: new Map(),
					auxiliaryChannel: true,
					kind: 'profile',
					hostRecord: Buffer.from(id)
				},
				shortChannelId: Buffer.alloc(8, 0x61),
				amountToForwardMsat: 1000n * BigInt(units) - 1000n,
				outgoingCltvExpiry: 500,
				outgoing: {
					...STREET,
					peerPubkey: STREET.peer,
					auxiliaryChannel: false
				}
			});
			const end = (
				outcome: 'fulfilled' | 'failed',
				at: Primary = primary
			): void =>
				hooks(at).onHtlcResolved({
					...incoming,
					direction: 'RECEIVED',
					paymentHash,
					outcome
				} as never);
			return {
				fulfil: (at) => end('fulfilled', at),
				fail: (at) => end('failed', at)
			};
		}
	};
	await booted.until(() => looks.size > 0, 'the start of the primary');
	await settled();
	return primary;
};
