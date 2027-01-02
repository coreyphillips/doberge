import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { createHash } from 'crypto';
import { encoding, rfq } from 'doberge';
import type {
	AssetExtensionHistory,
	AssetExtensionOptions,
	AssetExtensionState,
	AssetExtensionSwap,
	AssetExtensionSwapQuote
} from '../src/extension';
import {
	asset,
	boot,
	engineFits,
	hostStore,
	newRows,
	ordinary,
	PRIMARY,
	until,
	viewOf,
	type Booted,
	type Rows
} from './extension-harness';
import { stored } from './extension-units-fixture';
import { profileStore, TEN_SAT } from './lightning-profile-fixture';
import { statesApi } from './lightning-close-service-fixture';
import {
	fakeNode,
	quotingPeer,
	type FakeNode,
	type Started
} from './lightning-fakes';

const ASSET_A = Buffer.alloc(32, 0xaa);
const ASSET_B = Buffer.alloc(32, 0xbb);
const TWENTY_SAT: rfq.FixedPoint = { coefficient: 5_000_000n, scale: 0 };
const A = ASSET_A.toString('hex');
const B = ASSET_B.toString('hex');
const UNKNOWN = 'ee'.repeat(32);
const PAGE = 54991;
const PAGE_REPLY = 54993;
const HEADER = 17;
const BTC_MSAT = 100_000_000_000n;
const CARRIER_MSAT = 355_000n;
const { INCOMING, OUTGOING } = native.node.PaymentDirection;
const { COMPLETED, FAILED, PENDING } = native.node.PaymentStatus;
const { OFFERED } = native.channel.HtlcDirection;

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

type Outcome =
	| 'done'
	| 'done-silent'
	| 'pending'
	| 'fail-out'
	| 'fail-in-declined'
	| 'fail-in-rejected'
	| 'fail-in-other'
	| 'fail-lost'
	| 'fail-taken-unpaid'
	| 'throw-unsent';

interface SwapCall {
	route: {
		hops: {
			pubkey: Buffer;
			shortChannelId: Buffer;
			amountToForwardMsat: bigint;
			outgoingCltvValue: number;
		}[];
	};
	paymentHash: Buffer;
	finalCltvExpiry: number;
	paymentSecret?: Buffer;
	totalMsat?: bigint;
	options?: { toItself?: boolean; assetPayment?: Record<string, unknown> };
}

interface SwapWorld {
	booted: Booted;
	rows: Rows;
	clock: { ms: number };
	calls: SwapCall[];
	outcome: Outcome;
	failureReason: string;
	forwardingTerms: {
		feeBaseMsat: number;
		feeProportionalMillionths: number;
		cltvExpiryDelta: number;
	};
	rates: Map<string, { bid: rfq.FixedPoint; ask: rfq.FixedPoint }>;
	ordChannelId: string;
	assetAChannelId: string;
	assetBChannelId: string;
	finishPending(outcome: Exclude<Outcome, 'pending' | 'throw-unsent'>): void;
	restart(): Promise<void>;
	quote(body: object): Promise<AssetExtensionSwapQuote>;
	swap(body: object, idempotencyKey?: string): Promise<AssetExtensionSwap>;
	read(id: string): Promise<AssetExtensionSwap>;
	history(unit: string): Promise<AssetExtensionHistory>;
	stop(): Promise<void>;
}

const makeSwapWorld = async (
	given: {
		ordinary?: boolean;
		ordinaryOutMsat?: bigint;
		ordinaryInMsat?: bigint;
		unitsA?: [bigint, bigint];
		unitsB?: [bigint, bigint];
		msatA?: [bigint, bigint];
		msatB?: [bigint, bigint];
		connected?: boolean;
		rates?: Map<string, { bid: rfq.FixedPoint; ask: rfq.FixedPoint }>;
		forwardingTerms?: SwapWorld['forwardingTerms'];
	} = {}
): Promise<SwapWorld> => {
	const rows = newRows();
	const clock = { ms: 1_800_000_000_000 };
	const seconds = (): bigint => BigInt(Math.floor(clock.ms / 1000));
	const calls: SwapCall[] = [];
	const rates =
		given.rates ??
		new Map([
			[A, { bid: TEN_SAT, ask: TEN_SAT }],
			[B, { bid: TWENTY_SAT, ask: TWENTY_SAT }]
		]);
	const forwardingTerms = given.forwardingTerms ?? {
		feeBaseMsat: 1_000,
		feeProportionalMillionths: 100,
		cltvExpiryDelta: 40
	};
	const state = {
		outcome: 'done' as Outcome,
		failureReason: 'peer disconnected',
		pending: new Map<
			string,
			{ finish: (o: Exclude<Outcome, 'pending' | 'throw-unsent'>) => void }
		>(),
		payments: new Map<string, Record<string, unknown>>(),
		invoices: new Map<string, Record<string, unknown>>()
	};
	let ordChannelId = '';
	let assetAChannelId = '';
	let assetBChannelId = '';

	const setupNode = (booted: Booted): void => {
		const node = booted.node as FakeNode & {
			sendRawCustomMessage(peer: string, type: number, payload: Buffer): void;
			createInvoice(params: Record<string, unknown>): {
				bolt11: string;
				paymentHash: Buffer;
				paymentSecret: Buffer;
			};
			sendPaymentToRoute(...args: unknown[]): unknown;
			on(event: string, cb: (msg: { paymentHash: Buffer }) => void): void;
			off(event: string, cb: (msg: { paymentHash: Buffer }) => void): void;
		};
		// Preserve engine payments and invoices across restarts.
		for (const [k, v] of state.payments) node.payments.set(k, v as never);
		for (const [k, v] of state.invoices) node.invoices.set(k, v as never);

		if (given.ordinary !== false) {
			const outMsat = given.ordinaryOutMsat ?? 100_000_000n;
			const inMsat = given.ordinaryInMsat ?? 100_000_000n;
			ordChannelId = ordinary(booted, 1, {
				peerPubkey: PRIMARY,
				localBalanceMsat: outMsat,
				remoteBalanceMsat: inMsat,
				fundingSatoshis: (outMsat + inMsat) / 1000n,
				spendableOutboundMsat: outMsat
			} as never);
			const raw = node.channels.find((c) =>
				c.info.channelId.equals(Buffer.from(ordChannelId, 'hex'))
			)!;
			Object.assign(raw.state, {
				shortChannelId: Buffer.from('0000640000010001', 'hex'),
				remoteScidAlias: Buffer.from('8000000000000001', 'hex'),
				localBalanceMsat: outMsat,
				remoteBalanceMsat: inMsat,
				localConfig: {
					...(raw.state.localConfig as object),
					channelReserveSatoshis: 1_000n,
					maxHtlcValueInFlightMsat: 500_000_000n
				},
				remoteConfig: {
					...(raw.state.remoteConfig as object),
					dustLimitSatoshis: 354n,
					maxHtlcValueInFlightMsat: 500_000_000n
				},
				remoteForwardingPolicy: { ...forwardingTerms }
			});
		}
		assetAChannelId = asset(booted, 2, {
			assetId: ASSET_A,
			units: given.unitsA ?? [50_000n, 50_000n],
			msat: given.msatA ?? [10_000_000n, 290_000_000n],
			theirs: true,
			row: { peerPubkey: PRIMARY, fundingSatoshis: 300_000n, feeratePerKw: 253 }
		});
		assetBChannelId = asset(booted, 3, {
			assetId: ASSET_B,
			units: given.unitsB ?? [20_000n, 80_000n],
			msat: given.msatB ?? [10_000_000n, 290_000_000n],
			theirs: true,
			row: { peerPubkey: PRIMARY, fundingSatoshis: 300_000n, feeratePerKw: 253 }
		});

		// Answer RFQ quotes like a real primary (ReceivePayment includes carrier, PayInvoice uses ceilDiv at ask).
		quotingPeer(
			{ node: booted.node } as Started,
			undefined,
			undefined,
			(request) => {
				const id =
					request.transferType === rfq.TransferType.ReceivePayment
						? request.inAsset.assetId?.toString('hex')
						: request.outAsset.assetId?.toString('hex');
				const entry = id && rates.get(id);
				if (!entry) return undefined;
				if (request.transferType === rfq.TransferType.ReceivePayment) {
					const units = request.maxInAsset;
					const { scale } = entry.bid;
					const btc = BTC_MSAT * 10n ** BigInt(scale);
					const target =
						rfq.unitsToMilliSatoshi(
							{ coefficient: units, scale: 0 },
							entry.bid
						) + CARRIER_MSAT;
					const coefficient = (units * btc) / target;
					return {
						rate: { coefficient, scale },
						fill: units,
						expiry: seconds() + 600n
					};
				}
				const msat = request.maxInAsset;
				const { scale } = entry.ask;
				const btc = BTC_MSAT * 10n ** BigInt(scale);
				const need = ceilDiv(msat * entry.ask.coefficient, btc);
				return {
					rate: { coefficient: ceilDiv(need * btc, msat), scale },
					fill: msat,
					expiry: seconds() + 600n
				};
			}
		);

		// Answer the primary's three discovery pages.
		const origSendRaw = node.sendRawCustomMessage;
		node.sendRawCustomMessage = (peer, type, payload): void => {
			if (type !== PAGE) return origSendRaw(peer, type, payload);
			let reply = Buffer.alloc(0);
			if (payload[0] === 1)
				reply = Buffer.concat(
					[...rates.keys()].sort().map((id) => Buffer.from(id, 'hex'))
				);
			if (payload[0] === 2) {
				reply = Buffer.alloc(10);
				reply.writeUInt32BE(forwardingTerms.feeBaseMsat);
				reply.writeUInt32BE(forwardingTerms.feeProportionalMillionths, 4);
				reply.writeUInt16BE(forwardingTerms.cltvExpiryDelta, 8);
			}
			if (payload[0] === 3) {
				const rate = rates.get(
					payload.subarray(HEADER, HEADER + 32).toString('hex')
				);
				if (rate)
					reply = Buffer.from(
						encoding.encodeTlvStreamSorted([
							{ type: 5n, value: rfq.encodeFixedPoint(rate.bid) },
							{ type: 7n, value: rfq.encodeFixedPoint(rate.ask) }
						])
					);
			}
			setImmediate(() =>
				node.emit('raw-custom-message', {
					peerPubkey: peer,
					type: PAGE_REPLY,
					payload: Buffer.concat([payload.subarray(0, HEADER), reply])
				})
			);
		};
		// Track createInvoice so the engine has an INCOMING PENDING record before sendPaymentToRoute.
		const origCreateInvoice = node.createInvoice;
		node.createInvoice = (
			params: Record<string, unknown>
		): { bolt11: string; paymentHash: Buffer; paymentSecret: Buffer } => {
			const res = origCreateInvoice(params as never) as {
				bolt11: string;
				paymentHash: Buffer;
				paymentSecret: Buffer;
			};
			const hashHex = res.paymentHash.toString('hex');
			const inv = node.invoices.get(hashHex);
			if (inv) state.invoices.set(hashHex, inv as never);
			const incoming = {
				paymentHash: res.paymentHash,
				direction: INCOMING,
				status: PENDING,
				amountMsat: params.amountMsat as bigint,
				createdAt: clock.ms
			};
			node.payments.set(hashHex, incoming as never);
			state.payments.set(hashHex, incoming);
			return res;
		};

		// Implement sendPaymentToRoute with toItself support + waitForPayment.
		const origSend = node.sendPaymentToRoute;
		node.sendPaymentToRoute = (...args: unknown[]): unknown => {
			const options = args[8] as
				| { toItself?: boolean; assetPayment?: Record<string, unknown> }
				| undefined;
			if (!options?.toItself) return origSend(...args);
			const route = args[0] as SwapCall['route'];
			const paymentHash = args[1] as Buffer;
			const finalCltvExpiry = args[2] as number;
			const paymentSecret = args[3] as Buffer | undefined;
			const totalMsat = args[4] as bigint | undefined;
			calls.push({
				route,
				paymentHash,
				finalCltvExpiry,
				paymentSecret,
				totalMsat,
				options
			});
			if (state.outcome === 'throw-unsent')
				throw new Error('channel cannot take payment');
			const hashHex = paymentHash.toString('hex');
			const outHop = route.hops[0];
			const inHop = route.hops[route.hops.length - 1];
			const feeMsat = outHop.amountToForwardMsat - inHop.amountToForwardMsat;
			const ap = options.assetPayment as
				| {
						channelId: Buffer;
						wireAmountMsat: bigint;
						expectedHtlcId?: bigint;
						allocations?: { assetId: string; units: bigint }[];
						hostRecord?: Buffer;
				  }
				| undefined;
			let offeredHtlcId: bigint | undefined;
			if (ap) {
				const ch = node.channels.find((c) =>
					c.info.channelId.equals(ap.channelId)
				);
				if (ch) {
					offeredHtlcId = ch.info.nextLocalHtlcId;
					ch.info.nextLocalHtlcId += 1n;
				}
			}
			const outChannelHex = ap ? ap.channelId.toString('hex') : ordChannelId;
			const record: Record<string, unknown> = {
				paymentHash,
				direction: OUTGOING,
				status: PENDING,
				amountMsat: ap ? ap.wireAmountMsat : outHop.amountToForwardMsat,
				...(ap
					? { auxiliary: true, auxiliaryValueMsat: inHop.amountToForwardMsat }
					: {}),
				itself: {
					out: {
						channelId: outChannelHex,
						msat: ap ? ap.wireAmountMsat : outHop.amountToForwardMsat,
						...(ap?.allocations ? { units: ap.allocations } : {})
					},
					feeMsat
				},
				createdAt: clock.ms
			};
			node.payments.set(hashHex, record as never);
			state.payments.set(hashHex, record);

			const finish = (
				o: Exclude<Outcome, 'pending' | 'throw-unsent'>
			): void => {
				state.pending.delete(hashHex);
				const itself = record.itself as Record<string, unknown>;
				if (o === 'done' || o === 'done-silent') {
					record.status = COMPLETED;
					record.completedAt = clock.ms;
					itself.in = {
						channelId: inHop.shortChannelId.toString('hex'),
						msat: inHop.amountToForwardMsat
					};
					const inv = node.invoices.get(hashHex) as
						Record<string, unknown> | undefined;
					if (inv) inv.settledAt = Math.floor(clock.ms / 1000);
					if (ap && offeredHtlcId !== undefined)
						node.hooks?.onHtlcResolved?.({
							channelId: ap.channelId,
							peerPubkey: PRIMARY,
							direction: OFFERED,
							htlcId: offeredHtlcId,
							paymentHash,
							outcome: 'fulfilled',
							auxiliaryAmount: (ap.allocations ?? []).reduce(
								(s, i) => s + i.units,
								0n
							),
							allocations: ap.allocations
						} as never);
					if (o === 'done') node.emit('payment:itself', record);
				} else {
					record.status = FAILED;
					record.completedAt = clock.ms;
					if (o === 'fail-out') {
						itself.failed = 'out';
						record.failureReason = state.failureReason;
					} else if (o === 'fail-in-declined') {
						itself.failed = 'in';
						record.failureCode = 0x1007;
						record.failureSourceIndex = 0;
					} else if (o === 'fail-in-rejected') {
						itself.failed = 'in';
						record.failureCode = 0x400f;
						record.failureSourceIndex = 1;
					} else if (o === 'fail-in-other') {
						itself.failed = 'in';
						record.failureCode = 0x100c;
						record.failureSourceIndex = 0;
					} else if (o === 'fail-lost') {
						itself.in = {
							channelId: assetBChannelId,
							msat: CARRIER_MSAT,
							lost: true
						};
					} else if (o === 'fail-taken-unpaid') {
						// Neither itself.failed nor itself.in.
					}
					if (ap && offeredHtlcId !== undefined)
						node.hooks?.onHtlcResolved?.({
							channelId: ap.channelId,
							peerPubkey: PRIMARY,
							direction: OFFERED,
							htlcId: offeredHtlcId,
							paymentHash,
							outcome: 'failed',
							auxiliaryAmount: (ap.allocations ?? []).reduce(
								(s, i) => s + i.units,
								0n
							),
							allocations: ap.allocations
						} as never);
					node.emit('payment:failed', record);
				}
			};
			if (state.outcome === 'pending') {
				state.pending.set(hashHex, { finish });
			} else {
				const chosen = state.outcome;
				setImmediate(() => finish(chosen));
			}
			return { ...record };
		};

		node.waitForPayment = (
			paymentHash: Buffer,
			timeoutMs = 5_000
		): Promise<unknown> => {
			const hashHex = paymentHash.toString('hex');
			const cur = node.payments.get(hashHex) as
				{ status?: string; failureCode?: number } | undefined;
			if (cur?.status === COMPLETED) return Promise.resolve(cur);
			if (cur?.status === FAILED)
				return Promise.reject(
					new Error(`Payment failed (${cur.failureCode ?? ''})`)
				);
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => {
					cleanup();
					reject(new Error(`waitForPayment timed out after ${timeoutMs}ms`));
				}, timeoutMs);
				const onDone = (info: { paymentHash: Buffer }): void => {
					if (info.paymentHash.toString('hex') !== hashHex) return;
					cleanup();
					resolve(info);
				};
				const onFail = (info: {
					paymentHash: Buffer;
					failureCode?: number;
				}): void => {
					if (info.paymentHash.toString('hex') !== hashHex) return;
					cleanup();
					reject(new Error(`Payment failed (${info.failureCode ?? ''})`));
				};
				const cleanup = (): void => {
					clearTimeout(timer);
					node.off('payment:itself', onDone as never);
					node.off('payment:failed', onFail as never);
				};
				node.on('payment:itself', onDone as never);
				node.on('payment:failed', onFail as never);
			});
		};
	};

	const start = async (): Promise<Booted> => {
		const booted = await boot(
			{
				role: 'wallet',
				primaryPeer: () => PRIMARY,
				now: () => clock.ms
			} as AssetExtensionOptions,
			{
				rows,
				node: fakeNode(
					given.connected === false
						? []
						: [{ pubkey: PRIMARY, remoteInit: {} }],
					seconds
				)
			}
		);
		setupNode(booted);
		await booted.until(
			async () => (await booted.get<{ ready: boolean }>('/info')).ready
		);
		if (given.connected !== false) {
			await booted.get('/assets');
		}
		return booted;
	};

	let booted = await start();
	const world: SwapWorld = {
		get booted() {
			return booted;
		},
		rows,
		clock,
		calls,
		get outcome() {
			return state.outcome;
		},
		set outcome(v) {
			state.outcome = v;
		},
		get failureReason() {
			return state.failureReason;
		},
		set failureReason(v) {
			state.failureReason = v;
		},
		forwardingTerms,
		rates,
		get ordChannelId() {
			return ordChannelId;
		},
		get assetAChannelId() {
			return assetAChannelId;
		},
		get assetBChannelId() {
			return assetBChannelId;
		},
		finishPending(o) {
			for (const entry of [...state.pending.values()]) entry.finish(o);
		},
		async restart() {
			await booted.stop();
			booted = await start();
		},
		quote: (body) => booted.post('/swap/quote', body),
		swap: (body, key) => booted.post('/swap', body, key),
		read: (id) => booted.get(`/swap?id=${id}`),
		history: (unit) => booted.get(`/history?unit=${unit}`),
		stop: () => booted.stop()
	};
	return world;
};

describe('swaps over toItself', function () {
	this.timeout(60000);
	before(function () {
		if (!engineFits()) this.skip();
	});

	let worlds: SwapWorld[] = [];
	const up = async (
		given?: Parameters<typeof makeSwapWorld>[0]
	): Promise<SwapWorld> => {
		const w = await makeSwapWorld(given);
		worlds.push(w);
		return w;
	};
	afterEach(async () => {
		for (const w of worlds) await w.stop();
		worlds = [];
	});

	describe('parameter validation and engine gate', () => {
		it('refuses equal from and to, missing/both gives and gets, and malformed units', async () => {
			const w = await up();
			expect(
				(
					await w.booted.refused('/swap/quote', {
						from: 'bitcoin',
						to: 'bitcoin',
						gives: 1000
					})
				).code
			).to.equal('INVALID_PARAMS');
			expect(
				(
					await w.booted.refused('/swap/quote', {
						from: A,
						to: A,
						gives: '100'
					})
				).code
			).to.equal('INVALID_PARAMS');
			expect(
				(await w.booted.refused('/swap/quote', { from: 'bitcoin', to: A })).code
			).to.equal('INVALID_PARAMS');
			expect(
				(
					await w.booted.refused('/swap/quote', {
						from: 'bitcoin',
						to: A,
						gives: 1000,
						gets: '100'
					})
				).code
			).to.equal('INVALID_PARAMS');
			expect(
				(
					await w.booted.refused('/swap/quote', {
						from: 'bitcoin',
						to: UNKNOWN,
						gets: '100'
					})
				).code
			).to.equal('ASSET_UNKNOWN');
			expect(
				(
					await w.booted.refused('/swap/quote', {
						from: 'bad',
						to: 'bitcoin',
						gets: 1000
					})
				).code
			).to.equal('ASSET_UNKNOWN');
			// Bitcoin amount must be a positive integer number, asset amount must be decimal text.
			expect(
				(
					await w.booted.refused('/swap/quote', {
						from: 'bitcoin',
						to: A,
						gives: '1000'
					})
				).code
			).to.equal('INVALID_PARAMS');
			expect(
				(
					await w.booted.refused('/swap/quote', {
						from: 'bitcoin',
						to: A,
						gets: 100
					})
				).code
			).to.equal('INVALID_PARAMS');
			expect(
				(
					await w.booted.refused('/swap/quote', {
						from: 'bitcoin',
						to: A,
						gives: 0
					})
				).code
			).to.equal('INVALID_PARAMS');
			expect(
				(
					await w.booted.refused('/swap/quote', {
						from: A,
						to: 'bitcoin',
						gives: '0'
					})
				).code
			).to.equal('INVALID_PARAMS');
		});

		it('refuses cleanly when the engine lacks sendPaymentToRoute:toItself', async () => {
			const w = await up();
			const undo = statesApi((own) => ({
				...own,
				surfaces: own.surfaces.filter(
					(s) => s !== 'sendPaymentToRoute:toItself'
				)
			}));
			try {
				const err = await w.booted.refused('/swap/quote', {
					from: 'bitcoin',
					to: A,
					gets: '100'
				});
				expect(err.code).to.equal('ENGINE_UNSUPPORTED');
			} finally {
				undo();
			}
		});
	});

	describe('all three swap directions (gives and gets)', () => {
		it('swaps bitcoin -> asset A by gets and by gives', async () => {
			const w = await up();
			const q1 = await w.quote({ from: 'bitcoin', to: A, gets: '200' });
			expect(q1.from).to.equal('bitcoin');
			expect(q1.to).to.equal(A);
			expect(q1.gets).to.equal('200');
			expect(q1.gives).to.be.a('number').and.above(2000);
			expect(q1.feeSats).to.be.a('number').and.at.least(1);
			expect(q1.rate).to.be.a('string');
			expect(q1.expiresAt).to.be.above(q1.now);

			const done1 = await w.swap({ quoteId: q1.quoteId });
			expect(done1.id).to.equal(q1.quoteId);
			expect(done1.status).to.equal('done');
			expect(done1.from).to.equal('bitcoin');
			expect(done1.to).to.equal(A);
			expect(done1.gives).to.equal(q1.gives);
			expect(done1.gets).to.equal('200');
			expect(done1.reason).to.equal(null);
			expect(done1.message).to.equal(null);
			expect(done1.paymentHash).to.match(/^[0-9a-f]{64}$/);
			expect(w.calls).to.have.length(1);
			expect(w.calls[0].options?.toItself).to.equal(true);
			expect(w.calls[0].options?.assetPayment).to.equal(undefined);
			expect(w.calls[0].route.hops).to.have.length(2);
			expect(w.calls[0].route.hops[0].pubkey.toString('hex')).to.equal(PRIMARY);
			expect(w.calls[0].route.hops[1].pubkey.toString('hex')).to.equal(
				(w.booted.node.getNodeId as () => string)()
			);
			// Final CLTV padding above minFinalCltvExpiry.
			const invCall = w.booted.node.invoiceCalls[0] as {
				minFinalCltvExpiry?: number;
				assetInvoice?: { inParts?: boolean };
			};
			expect(invCall.assetInvoice?.inParts).to.equal(false);
			expect(w.calls[0].finalCltvExpiry).to.be.above(
				invCall.minFinalCltvExpiry ?? 0
			);

			// By gives (sats): delivered amount never exceeds budget.
			const q2 = await w.quote({ from: 'bitcoin', to: A, gives: 5000 });
			expect(q2.gives).to.be.a('number').and.at.most(5000).and.above(0);
			expect(BigInt(q2.gets) > 0n).to.equal(true);
			const done2 = await w.swap({ quoteId: q2.quoteId });
			expect(done2.status).to.equal('done');
		});

		it('swaps asset A -> bitcoin by gets and by gives', async () => {
			const w = await up();
			const q1 = await w.quote({ from: A, to: 'bitcoin', gets: 3000 });
			expect(q1.from).to.equal(A);
			expect(q1.to).to.equal('bitcoin');
			expect(q1.gets).to.equal(3000);
			expect(q1.gives).to.be.a('string');
			expect(BigInt(q1.gives) > 0n).to.equal(true);
			expect(q1.feeSats).to.be.a('number').and.at.least(1);

			const done1 = await w.swap({ quoteId: q1.quoteId });
			expect(done1.status).to.equal('done');
			expect(done1.gets).to.equal(3000);
			expect(w.calls).to.have.length(1);
			expect(w.calls[0].options?.toItself).to.equal(true);
			expect(w.calls[0].options?.assetPayment).to.not.equal(undefined);
			expect(w.calls[0].route.hops).to.have.length(2);
			expect(w.calls[0].route.hops[1].amountToForwardMsat).to.equal(3_000_000n);
			// Hop 1 amount >= Hop 2 amount + forwarding fee (no 1-msat shortfall).
			const hop1 = w.calls[0].route.hops[0].amountToForwardMsat;
			const expectedFee =
				BigInt(w.forwardingTerms.feeBaseMsat) +
				(3_000_000n * BigInt(w.forwardingTerms.feeProportionalMillionths)) /
					1_000_000n;
			expect(hop1 >= 3_000_000n + expectedFee).to.equal(true);

			// By gives (units): spent units never exceed user's gives.
			const q2 = await w.quote({ from: A, to: 'bitcoin', gives: '400' });
			expect(BigInt(q2.gives as string) <= 400n).to.equal(true);
			expect(q2.gets).to.be.a('number').and.above(0);
			const done2 = await w.swap({ quoteId: q2.quoteId });
			expect(done2.status).to.equal('done');
		});

		it('keeps significant digits for a positive cross rate below one millionth', async () => {
			const many = { coefficient: 10000000000n, scale: 0 },
				few = { coefficient: 10000n, scale: 0 };
			const w = await up({
				unitsA: [20000000n, 100n],
				rates: new Map([
					[A, { bid: many, ask: many }],
					[B, { bid: few, ask: few }]
				])
			});
			const quote = await w.quote({ from: A, to: B, gets: '2' });
			expect(Number(quote.rate)).to.be.above(0).and.below(0.000001);
			expect(quote.rate).to.match(/^0\.0{6}[1-9]\d{3,}$/);
		});
		it('swaps asset A -> asset B by gets and by gives without 1-msat rounding shortfall', async () => {
			const w = await up({
				rates: new Map([
					[
						A,
						{
							bid: { coefficient: 9_950_000n, scale: 0 },
							ask: { coefficient: 10_050_000n, scale: 0 }
						}
					],
					[
						B,
						{
							bid: { coefficient: 4_975_000n, scale: 0 },
							ask: { coefficient: 5_025_000n, scale: 0 }
						}
					]
				])
			});
			const q1 = await w.quote({ from: A, to: B, gets: '100' });
			expect(q1.from).to.equal(A);
			expect(q1.to).to.equal(B);
			expect(q1.gets).to.equal('100');
			expect(q1.gives).to.be.a('string');
			const done1 = await w.swap({ quoteId: q1.quoteId });
			expect(done1.status).to.equal('done');
			expect(w.calls[0].options?.toItself).to.equal(true);
			expect(w.calls[0].options?.assetPayment).to.not.equal(undefined);
			const hop1 = w.calls[0].route.hops[0].amountToForwardMsat;
			const hop2 = w.calls[0].route.hops[1].amountToForwardMsat;
			const fee =
				BigInt(w.forwardingTerms.feeBaseMsat) +
				(hop2 * BigInt(w.forwardingTerms.feeProportionalMillionths)) /
					1_000_000n;
			expect(hop1 >= hop2 + fee).to.equal(true);

			// By gives (units of A): spent units <= gives and Hop 1 >= Hop 2 + fee.
			const q2 = await w.quote({ from: A, to: B, gives: '300' });
			expect(BigInt(q2.gives as string) <= 300n).to.equal(true);
			expect(BigInt(q2.gets as string) > 0n).to.equal(true);
			const done2 = await w.swap({ quoteId: q2.quoteId });
			expect(done2.status).to.equal('done');
			const h1 = w.calls[1].route.hops[0].amountToForwardMsat;
			const h2 = w.calls[1].route.hops[1].amountToForwardMsat;
			const f2 =
				BigInt(w.forwardingTerms.feeBaseMsat) +
				(h2 * BigInt(w.forwardingTerms.feeProportionalMillionths)) / 1_000_000n;
			expect(h1 >= h2 + f2).to.equal(true);
		});
	});

	describe('idempotency, GET /swap, history, and events', () => {
		it('is idempotent on quoteId and idempotencyKey before and after restart', async () => {
			const w = await up();
			const q = await w.quote({ from: 'bitcoin', to: A, gets: '100' });
			const first = await w.swap({ quoteId: q.quoteId }, 'idem-1');
			const second = await w.swap({ quoteId: q.quoteId });
			const byKey = await w.swap({ quoteId: 'ab'.repeat(32) }, 'idem-1');
			expect(second.id).to.equal(first.id);
			expect(second.paymentHash).to.equal(first.paymentHash);
			expect(byKey.id).to.equal(first.id);
			expect(w.calls).to.have.length(1);

			await w.restart();
			const afterRestart = await w.swap({ quoteId: q.quoteId });
			expect(afterRestart.id).to.equal(first.id);
			expect(afterRestart.status).to.equal('done');
			expect(afterRestart.paymentHash).to.equal(first.paymentHash);
			expect(w.calls).to.have.length(1);

			const read = await w.read(first.id);
			expect(read.id).to.equal(first.id);
			expect(read.status).to.equal('done');
			expect(
				(await w.booted.refused(`/swap?id=${'11'.repeat(32)}`)).code
			).to.equal('NOT_FOUND');
		});

		it('starts once for overlapping requests using the same quote or key', async () => {
			const w = await up();
			const one = await w.quote({ from: 'bitcoin', to: A, gets: '100' });
			const two = await w.quote({ from: 'bitcoin', to: B, gets: '100' });
			const answers = await Promise.all([
				w.swap(one, 'one'),
				w.swap(one),
				w.swap(two, 'one')
			]);
			expect(w.calls).to.have.length(1);
			expect(answers.map(({ id }) => id)).to.deep.equal([
				one.quoteId,
				one.quoteId,
				one.quoteId
			]);
			expect((await w.history('bitcoin')).rows).to.have.length(1);
		});
		it('refuses when a peer changes the price after advertising it and a quote would exceed the budget', async () => {
			const w = await up();
			const ask = w.booted.node.sendRawCustomMessage as (
				peer: string,
				type: number,
				payload: Buffer
			) => void;
			w.booted.node.sendRawCustomMessage = (
				peer: string,
				type: number,
				payload: Buffer
			): void => {
				if (type === rfq.RFQ_REQUEST_TYPE)
					w.rates.set(A, {
						ask: TEN_SAT,
						bid: { coefficient: 1000000n, scale: 0 }
					});
				ask(peer, type, payload);
			};
			const refused = await w.booted.refused('/swap/quote', {
				from: 'bitcoin',
				to: A,
				gives: 5000
			});
			expect(refused.code).to.equal('QUOTE_CHANGED');
			expect(w.calls).to.have.length(0);
		});
		it('updates the closing balance and emits one loss event before any history read', async () => {
			const w = await up();
			const done = await w.swap(
				await w.quote({ from: 'bitcoin', to: A, gets: '100' })
			);
			expect(done.status).to.equal('done');
			const b = w.booted;
			const rec = b.node.payments.get(done.paymentHash) as {
				status: string;
				itself: { in: { lost?: true } };
			};
			const a = b.node.channels.find(
				(c) => c.info.channelId.toString('hex') === w.assetAChannelId
			)!;
			const item = {
				...stored('peer', 0, done.paymentHash, 100n),
				allocations: [{ assetId: A, units: '100' }]
			};
			profileStore(hostStore(w.rows), {
				channelId: a.info.channelId,
				initiator: false,
				fundingSatoshis: 300000,
				assets: [{ assetId: ASSET_A, local: 1n, peer: 99999n }],
				head: {
					stateNumber: 2n,
					balances: [{ assetId: ASSET_A, local: 50000n, peer: 49900n }],
					htlcs: [item],
					next: { local: 0n, peer: 1n }
				}
			});
			a.info.state = 'FORCE_CLOSED';
			b.channels.find((c) => c.channelId.equals(a.info.channelId))!.state =
				'FORCE_CLOSED';
			const arriving = async (): Promise<string | null> =>
				(await b.get<AssetExtensionState>('/state')).assets.find(
					(r) => r.assetId === A
				)!.balance.arriving;
			expect(await arriving()).to.equal('50100');
			b.events.length = 0;
			rec.status = FAILED;
			rec.itself.in.lost = true;
			b.node.emit('payment:failed', rec);
			b.node.emit('payment:failed', rec);
			expect(await arriving()).to.equal('50000');
			const emitted = b.events
				.filter((e) => e.name === 'assets:swap')
				.map((e) => (e.data as AssetExtensionSwap).reason);
			expect(emitted).to.deep.equal(['SWAP_LOST']);
			expect(
				(await w.history(A)).rows.find((row) => row.id === done.id)
			).to.include({
				status: 'failed',
				reason: 'SWAP_LOST'
			});
		});
		it('shows units taken back on chain even after a completion', async () => {
			const w = await up();
			const q = await w.quote({ from: 'bitcoin', to: A, gets: '100' });
			const done = await w.swap(q);
			expect(done.status).to.equal('done');
			const record = w.booted.node.payments.get(done.paymentHash) as {
				status: string;
				itself: { in: { lost?: true } };
			};
			record.status = FAILED;
			record.itself.in.lost = true;

			expect((await w.history(A)).rows[0]).to.include({
				status: 'failed',
				reason: 'SWAP_LOST'
			});
			expect((await w.read(done.id)).reason).to.equal('SWAP_LOST');
		});
		it('lists swaps in GET /history under both from and to units and emits swap + state events', async () => {
			const w = await up();
			const qBtcA = await w.quote({ from: 'bitcoin', to: A, gets: '150' });
			const sBtcA = await w.swap({ quoteId: qBtcA.quoteId });
			const qAB = await w.quote({ from: A, to: B, gets: '50' });
			const sAB = await w.swap({ quoteId: qAB.quoteId });

			const histBtc = await w.history('bitcoin');
			const histA = await w.history(A);
			const histB = await w.history(B);

			expect(histBtc.rows.map((r) => r.id)).to.deep.equal([sBtcA.id]);
			expect(histA.rows.map((r) => r.id)).to.deep.equal([sAB.id, sBtcA.id]);
			expect(histB.rows.map((r) => r.id)).to.deep.equal([sAB.id]);
			expect(histBtc.rows[0].kind).to.equal('swap');
			expect(histA.rows[0]).to.include({
				kind: 'swap',
				from: A,
				to: B,
				gets: '50',
				status: 'done',
				reason: null
			});

			const swapEvents = w.booted.events
				.filter((e) => e.name === 'assets:swap')
				.map((e) => e.data as Record<string, unknown>);
			expect(
				swapEvents.some((e) => e.id === sBtcA.id && e.status === 'done')
			).to.equal(true);
			expect(
				swapEvents.some(
					(e) =>
						e.id === sAB.id &&
						e.status === 'done' &&
						e.from === A &&
						e.to === B &&
						Array.isArray(e.assets) &&
						(e.assets as string[]).includes(A) &&
						(e.assets as string[]).includes(B)
				)
			).to.equal(true);
			expect(w.booted.events.some((e) => e.name === 'assets:state')).to.equal(
				true
			);
		});

		it('refuses an expired quote and never reuses an invoice hash', async () => {
			const w = await up();
			const q = await w.quote({ from: 'bitcoin', to: A, gets: '100' });
			w.clock.ms += 120_000;
			expect(
				(await w.booted.refused('/swap', { quoteId: q.quoteId })).code
			).to.equal('QUOTE_EXPIRED');
			expect(w.calls).to.have.length(0);
		});
	});

	describe('failure mapping and crash recovery', () => {
		const cases: [Outcome, string, RegExp][] = [
			['fail-out', 'SWAP_NOT_SENT', /Nothing was sent/i],
			['fail-in-declined', 'SWAP_DECLINED', /new quote/i],
			['fail-in-rejected', 'SWAP_REJECTED', /refused the units/i],
			['fail-in-other', 'SWAP_FAILED', /0x100c/i],
			['fail-lost', 'SWAP_LOST', /took the units back on the chain/i],
			['fail-taken-unpaid', 'SWAP_TAKEN_UNPAID', /took it and sent nothing/i]
		];
		for (const [outcome, code, pattern] of cases) {
			it(`maps ${outcome} to ${code} with a plain-language reason`, async () => {
				const w = await up();
				w.outcome = outcome;
				const q = await w.quote({ from: 'bitcoin', to: A, gets: '100' });
				const res = await w.swap({ quoteId: q.quoteId });
				expect(res.status).to.equal('failed');
				expect(res.reason).to.equal(code);
				expect(res.message).to.match(pattern);
				if (outcome === 'fail-taken-unpaid') {
					expect(res.message).to.include(res.paymentHash);
				}
			});
		}

		it('reconciles a silent completion from getPayment(hash) without payment:itself', async () => {
			const w = await up();
			w.outcome = 'done-silent';
			const q = await w.quote({ from: 'bitcoin', to: A, gets: '100' });
			const res = await w.swap({ quoteId: q.quoteId });
			expect(res.status).to.equal('done');
		});

		it('reconciles in-flight pending swap across restart to done or failed', async () => {
			const w = await up();
			w.outcome = 'pending';
			const q = await w.quote({ from: 'bitcoin', to: A, gets: '100' });
			// Trigger swap and let it remain pending while returning after short wait? Start concurrently.
			const started = w.swap({ quoteId: q.quoteId });
			await until(() => w.calls.length === 1);
			// Restart while payment is PENDING.
			await w.restart();
			void started.catch(() => undefined);
			const afterRestart = await w.read(q.quoteId);
			expect(afterRestart.status).to.equal('pending');
			expect(w.calls).to.have.length(1);

			// Now finish payment silently and verify GET /swap reconciles to done.
			w.finishPending('done-silent');
			const finished = await w.read(q.quoteId);
			expect(finished.status).to.equal('done');
			expect(w.calls).to.have.length(1);
		});

		it('marks an unsent swap failed after restart without retrying the same invoice hash', async () => {
			const w = await up();
			w.outcome = 'throw-unsent';
			const q = await w.quote({ from: 'bitcoin', to: A, gets: '100' });
			const res = await w.swap({ quoteId: q.quoteId });
			expect(res.status).to.equal('failed');
			expect(res.reason).to.equal('SWAP_NOT_SENT');
			expect(w.calls).to.have.length(1);

			// Simulate a crash right after writing a pending swap row before sendPaymentToRoute ran.
			const hash = createHash('sha256').update('crashed-unsent').digest('hex');
			const id = 'cc'.repeat(32);
			const rows = viewOf(w.rows);
			const key = 'app/1/history/0000000000000099';
			rows.set(
				key,
				JSON.stringify({
					row: {
						id,
						kind: 'swap',
						from: 'bitcoin',
						to: A,
						assetId: A,
						gives: 2000,
						gets: '100',
						feeSats: 2,
						rate: '10000000',
						paymentHash: hash,
						status: 'pending',
						reason: null,
						message: null,
						since: null,
						txid: null,
						at: w.clock.ms,
						updatedAt: w.clock.ms
					},
					own: {},
					open: true
				})
			);
			await w.restart();
			const reconciled = await w.read(id);
			expect(reconciled.status).to.equal('failed');
			expect(reconciled.reason).to.equal('SWAP_NOT_SENT');
			expect(w.calls).to.have.length(1);
		});

		it('writes the swap row before calling sendPaymentToRoute so a disk failure sends nothing', async () => {
			const w = await up();
			const q = await w.quote({ from: 'bitcoin', to: A, gets: '100' });
			const origSet = w.rows.saveMetadata.bind(w.rows);
			w.rows.saveMetadata = (key: string, value: string): void => {
				if (key.includes('history/')) throw new Error('disk full');
				origSet(key, value);
			};
			const err = await w.booted.refused('/swap', { quoteId: q.quoteId });
			w.rows.saveMetadata = origSet;
			expect(err.code).to.equal('WALLET_ERROR');
			expect(w.calls).to.have.length(0);
		});
	});

	describe('channel and liquidity refusals', () => {
		it('refuses when ordinary bitcoin channel is missing, outbound short, or inbound short', async () => {
			const noBtc = await up({ ordinary: false });
			expect(
				(
					await noBtc.booted.refused('/swap/quote', {
						from: 'bitcoin',
						to: A,
						gets: '100'
					})
				).code
			).to.equal('BITCOIN_CHANNEL_MISSING');
			expect(
				(
					await noBtc.booted.refused('/swap/quote', {
						from: A,
						to: 'bitcoin',
						gets: 1000
					})
				).code
			).to.equal('BITCOIN_CHANNEL_MISSING');

			const shortOut = await up({ ordinaryOutMsat: 500_000n });
			const r1 = await shortOut.booted.refused('/swap/quote', {
				from: 'bitcoin',
				to: A,
				gets: '500'
			});
			expect(r1.code).to.equal('BITCOIN_CHANNEL_SHORT');
			expect(r1.details).to.have.property('maxSats');
			expect(r1.details).to.have.property('needs');

			const shortIn = await up({ ordinaryInMsat: 2_000_000n });
			const r2 = await shortIn.booted.refused('/swap/quote', {
				from: A,
				to: 'bitcoin',
				gets: 5000
			});
			expect(r2.code).to.equal('INSUFFICIENT_INBOUND');
			expect(r2.details).to.have.property('maxSats');
		});

		it('bounds a single payment by one channel even when more units can go out in parts', async () => {
			const w = await up({ unitsA: [200n, 50000n] });
			asset(w.booted, 4, {
				assetId: ASSET_A,
				units: [150n, 20000n],
				msat: [10000000n, 290000000n],
				theirs: true,
				row: {
					peerPubkey: PRIMARY,
					fundingSatoshis: 300000n,
					feeratePerKw: 253
				}
			});
			for (const amount of [{ gets: 2800 }, { gives: '281' }]) {
				const refusal = await w.booted.refused('/swap/quote', {
					from: A,
					to: 'bitcoin',
					...amount
				});
				expect(refusal.code).to.equal('INSUFFICIENT_OUTBOUND');
				expect(refusal.details).to.include({ maxUnits: '200' });
			}
			expect(w.calls).to.be.empty;
			const paid = await w.swap(
				await w.quote({ from: A, to: 'bitcoin', gets: 1900 })
			);
			expect(paid.status).to.equal('done');
		});
		it('refuses when asset outbound or inbound is short, or gives is too small', async () => {
			const w = await up({
				unitsA: [100n, 200n],
				unitsB: [100n, 150n]
			});
			const rIn = await w.booted.refused('/swap/quote', {
				from: 'bitcoin',
				to: A,
				gets: '300'
			});
			expect(rIn.code).to.equal('INSUFFICIENT_INBOUND');
			expect(rIn.details).to.include({ maxUnits: '200' });

			const rOut = await w.booted.refused('/swap/quote', {
				from: A,
				to: 'bitcoin',
				gives: '200'
			});
			expect(rOut.code).to.equal('INSUFFICIENT_OUTBOUND');
			expect(rOut.details).to.include({ maxUnits: '100' });

			const rSmall = await w.booted.refused('/swap/quote', {
				from: 'bitcoin',
				to: A,
				gives: 100
			});
			expect(rSmall.code).to.equal('RATE_TOO_COARSE');
		});

		it('refuses when asset channel bitcoin carrier is short or primary is away', async () => {
			const shortCarrier = await up({ msatA: [100_000n, 299_900_000n] });
			expect(
				(
					await shortCarrier.booted.refused('/swap/quote', {
						from: A,
						to: 'bitcoin',
						gets: 1000
					})
				).code
			).to.equal('CHANNEL_BITCOIN_SHORT');

			const offline = await up({ connected: false });
			expect(
				(
					await offline.booted.refused('/swap/quote', {
						from: 'bitcoin',
						to: A,
						gets: '100'
					})
				).code
			).to.equal('PEER_UNREACHABLE');
		});
	});
});
