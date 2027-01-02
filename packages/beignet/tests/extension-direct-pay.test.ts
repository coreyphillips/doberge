import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { createHash } from 'crypto';
import { lightning } from 'doberge';
import type {
	AssetExtensionHistory,
	AssetExtensionOptions,
	AssetExtensionPrimary,
	AssetExtensionReceive,
	AssetExtensionReceiveQuote,
	AssetExtensionSend,
	AssetExtensionSendQuote,
	AssetExtensionState
} from '../src/extension';
import {
	asset,
	boot,
	engineFits,
	hostStore,
	newRows,
	ordinary,
	PRIMARY,
	type Booted,
	type Rows
} from './extension-harness';
import {
	ASSET,
	catchLooks,
	coinOf,
	coins,
	NOON,
	offerOf,
	primaryUp,
	put,
	type Primary
} from './extension-primary-fixture';
import {
	fakeBackend,
	nodeOn,
	type FakeChannel,
	type FakeNode
} from './lightning-fakes';
import { lightningStore } from '../src/lightning-store';
import { profileStore } from './lightning-profile-fixture';

const WALLET_KEY = Buffer.from(
	'0000000000000000000000000000000000000000000000000000000000000002',
	'hex'
);
const WALLET_PUB =
	'02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5';
const WALLET2_KEY = Buffer.from(
	'0000000000000000000000000000000000000000000000000000000000000003',
	'hex'
);
const WALLET2_PUB =
	'02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9';
const PRIMARY_KEY = Buffer.from(
	'0000000000000000000000000000000000000000000000000000000000000001',
	'hex'
);

const { COMPLETED, FAILED, PENDING } = native.node.PaymentStatus;
const { OUTGOING } = native.node.PaymentDirection;
const { OFFERED, RECEIVED } = native.channel.HtlcDirection;

interface Side {
	booted: Booted;
	node: FakeNode & Record<string, unknown>;
	pubkey: string;
	privkey: Buffer;
	rows: Rows;
}

/**
 * Links a primary and one or two wallets over shared profile asset channels
 * (plus an ordinary bitcoin channel) so direct asset payments run end-to-end
 * across both hosts' real RFQ, invoice, valueIncomingHtlc, and extension code.
 */
class DirectWorld {
	private readonly ledgers = new Map<
		FakeChannel,
		{ local: bigint; peer: bigint; round: bigint }
	>();
	clock = {
		ms: NOON,
		get now(): number {
			return this.ms;
		},
		set now(v: number) {
			this.ms = v;
		}
	};
	primary!: Primary;
	wallet!: Booted;
	wallet2?: Booted;
	sides = new Map<string, Side>();
	sentRoutes: {
		from: string;
		hops: {
			pubkey: Buffer;
			shortChannelId: Buffer;
			amountToForwardMsat: bigint;
		}[];
		assetPayment?: Record<string, unknown>;
	}[] = [];

	async open(
		given: {
			walletUnits?: [bigint, bigint];
			wallet2Units?: [bigint, bigint];
			wallet2Online?: boolean;
		} = {}
	): Promise<this> {
		const seconds = (): bigint => BigInt(Math.floor(this.clock.ms / 1000));
		const peersForPrimary = [
			{ pubkey: WALLET_PUB, remoteInit: {} },
			...(given.wallet2Units && given.wallet2Online !== false
				? [{ pubkey: WALLET2_PUB, remoteInit: {} }]
				: [])
		];
		const primaryNode = nodeOn('regtest', peersForPrimary, seconds);
		primaryNode.getChannelPolicy = (): {
			feeBaseMsat: number;
			feeProportionalMillionths: number;
			cltvExpiryDelta: number;
			source: string;
		} => ({
			feeBaseMsat: 1_000,
			feeProportionalMillionths: 1,
			cltvExpiryDelta: 40,
			source: 'default'
		});
		this.primary = await primaryUp({
			node: primaryNode,
			clock: this.clock
		});
		await put(this.primary, await coinOf(1, 500_000n));
		await coins(this.primary, [2_000_000]);
		await this.primary.offer(
			offerOf({
				assetId: ASSET,
				spreadPpm: 5_000,
				maxUnitsOut: '100000',
				maxUnitsIn: '100000',
				dailyUnits: { out: '200000', in: '200000' }
			})
		);

		const walletRows = newRows();
		const walletNode = nodeOn(
			'regtest',
			[{ pubkey: PRIMARY, remoteInit: {} }],
			seconds
		);
		walletNode.getNodeId = (): string => WALLET_PUB;
		this.wallet = await boot(
			{
				role: 'wallet',
				primaryPeer: () => PRIMARY,
				now: () => this.clock.ms
			} as AssetExtensionOptions,
			{ rows: walletRows, node: walletNode }
		);

		this.sides.set(PRIMARY, {
			booted: this.primary,
			node: primaryNode as FakeNode & Record<string, unknown>,
			pubkey: PRIMARY,
			privkey: PRIMARY_KEY,
			rows: this.primary.rows
		});
		this.sides.set(WALLET_PUB, {
			booted: this.wallet,
			node: walletNode as FakeNode & Record<string, unknown>,
			pubkey: WALLET_PUB,
			privkey: WALLET_KEY,
			rows: walletRows
		});

		// Shared ordinary bitcoin channel (must never be used for asset invoices).
		ordinary(this.primary, 10, {
			peerPubkey: WALLET_PUB,
			localBalanceMsat: 100_000_000n,
			remoteBalanceMsat: 100_000_000n
		});
		ordinary(this.wallet, 10, {
			peerPubkey: PRIMARY,
			localBalanceMsat: 100_000_000n,
			remoteBalanceMsat: 100_000_000n
		});

		// Shared profile asset channel between primary and wallet 1.
		const [wLocal, pLocal] = given.walletUnits ?? [4_000n, 6_000n];
		this.addSharedChannel(2, WALLET_PUB, [wLocal, pLocal]);

		if (given.wallet2Units) {
			const w2Rows = newRows();
			const w2Node = nodeOn(
				'regtest',
				given.wallet2Online === false
					? []
					: [{ pubkey: PRIMARY, remoteInit: {} }],
				seconds
			);
			w2Node.getNodeId = (): string => WALLET2_PUB;
			this.wallet2 = await boot(
				{
					role: 'wallet',
					primaryPeer: () => PRIMARY,
					now: () => this.clock.ms
				} as AssetExtensionOptions,
				{ rows: w2Rows, node: w2Node }
			);
			this.sides.set(WALLET2_PUB, {
				booted: this.wallet2,
				node: w2Node as FakeNode & Record<string, unknown>,
				pubkey: WALLET2_PUB,
				privkey: WALLET2_KEY,
				rows: w2Rows
			});
			this.addSharedChannel(3, WALLET2_PUB, given.wallet2Units);
		}

		this.wire();
		await this.primary.until(
			async () => (await this.primary.get<{ ready: boolean }>('/info')).ready
		);
		await this.wallet.until(
			async () => (await this.wallet.get<{ ready: boolean }>('/info')).ready
		);
		await this.wallet.get('/assets');
		if (this.wallet2 && given.wallet2Online !== false) {
			await this.wallet2.until(
				async () => (await this.wallet2!.get<{ ready: boolean }>('/info')).ready
			);
			await this.wallet2.get('/assets');
		}
		return this;
	}

	async restartPrimary(): Promise<void> {
		const { channels, rows, node, prices } = this.primary;
		await this.primary.stop();
		this.primary = await primaryUp({
			channels,
			rows,
			node,
			prices,
			clock: this.clock
		});
		this.sides.get(PRIMARY)!.booted = this.primary;
		this.wire();
		await this.primary.until(
			async () => (await this.primary.get<{ ready: boolean }>('/info')).ready
		);
	}

	private addSharedChannel(
		seed: number,
		walletPub: string,
		[walletUnits, primaryUnits]: [bigint, bigint]
	): void {
		const wSide = this.sides.get(walletPub)!;
		asset(this.primary, seed, {
			assetId: Buffer.from(ASSET, 'hex'),
			units: [primaryUnits, walletUnits],
			msat: [290_000_000n, 10_000_000n],
			row: {
				peerPubkey: walletPub,
				fundingSatoshis: 300_000n,
				feeratePerKw: 253
			}
		});
		const pCh =
			this.primary.node.channels[this.primary.node.channels.length - 1];
		pCh.info.peerPubkey = walletPub;
		this.ledgers.set(pCh, {
			local: primaryUnits,
			peer: walletUnits,
			round: 1n
		});
		asset(wSide.booted, seed, {
			assetId: Buffer.from(ASSET, 'hex'),
			units: [walletUnits, primaryUnits],
			msat: [10_000_000n, 290_000_000n],
			theirs: true,
			row: { peerPubkey: PRIMARY, fundingSatoshis: 300_000n, feeratePerKw: 253 }
		});
		this.ledgers.set(wSide.node.channels.at(-1)!, {
			local: walletUnits,
			peer: primaryUnits,
			round: 1n
		});
	}

	private wire(): void {
		const seconds = (): bigint => BigInt(Math.floor(this.clock.ms / 1000));
		for (const side of this.sides.values()) {
			const { node, pubkey, privkey } = side;
			node.hooks = side.booted.supply()!
				.auxiliaryChannels as unknown as FakeNode['hooks'];
			// Relay raw custom messages between peers.
			node.sendRawCustomMessage = (
				peer: string,
				type: number,
				payload: Buffer
			): void => {
				const target = this.sides.get(peer);
				if (!target) return;
				setImmediate(() => {
					target.node.emit('raw-custom-message', {
						peerPubkey: pubkey,
						type,
						payload
					});
				});
			};

			// Sign invoices with each node's own key and enforce engine assetInvoiceTerms.
			let made = node.invoices.size;
			node.createInvoice = (params: {
				amountMsat: bigint;
				description?: string;
				expiry?: number;
				minFinalCltvExpiry?: number;
				paymentMetadata?: Buffer;
				extraRoutingHints?: native.invoice.IRoutingHintHop[][];
				assetInvoice?: { inParts?: boolean };
			}): { bolt11: string; paymentHash: Buffer; paymentSecret: Buffer } => {
				node.invoiceCalls.push({ ...params });
				const assetInv = !!params.assetInvoice;
				if (assetInv) {
					const hints = params.extraRoutingHints;
					if (!Array.isArray(hints) || !hints.length)
						throw new Error('ASSET_INVOICE_INVALID: empty extraRoutingHints');
					for (const hint of hints) {
						const peerHex = hint[hint.length - 1].pubkey.toString('hex');
						const hasProfile = node.channels.some(
							(c) =>
								c.info.peerPubkey === peerHex &&
								c.info.kind === 'profile' &&
								c.info.state === 'NORMAL'
						);
						if (!hasProfile)
							throw new Error(
								`ASSET_INVOICE_INVALID: no asset channel with ${peerHex}`
							);
					}
					if ((params.minFinalCltvExpiry ?? 0) <= 24)
						throw new Error('ASSET_INVOICE_INVALID: minFinalCltvExpiry <= 24');
				}
				const preimage = createHash('sha256')
					.update(`${pubkey}:${++made}:${this.clock.ms}`)
					.digest();
				const paymentHash = createHash('sha256').update(preimage).digest();
				const paymentSecret = createHash('sha256')
					.update(`secret:${pubkey}:${made}`)
					.digest();
				const { Feature, FeatureFlags } = native.features;
				const featureBits = FeatureFlags.empty();
				featureBits.setCompulsory(Feature.TLV_ONION);
				featureBits.setCompulsory(Feature.PAYMENT_SECRET);
				if (params.paymentMetadata)
					featureBits.setOptional(Feature.PAYMENT_METADATA);
				const bolt11 = native.invoice.encode({
					metadata: params.paymentMetadata,
					network: native.invoice.Network.REGTEST,
					amountMsat: params.amountMsat,
					timestamp: Number(seconds()),
					paymentHash,
					paymentSecret,
					description: params.description ?? '',
					expiry: params.expiry ?? 3600,
					minFinalCltvExpiry: params.minFinalCltvExpiry ?? 40,
					routingHints: params.extraRoutingHints?.length
						? params.extraRoutingHints
						: undefined,
					featureBits,
					privateKey: privkey
				});
				node.invoices.set(paymentHash.toString('hex'), {
					bolt11,
					description: params.description ?? '',
					amountMsat: params.amountMsat,
					preimage
				});
				return { bolt11, paymentHash, paymentSecret };
			};

			// Deliver direct 1-hop asset HTLCs to peer's real valueIncomingHtlc and settle both sides.
			node.sendPaymentToRoute = (...args: unknown[]): unknown => {
				const route = args[0] as {
					hops: {
						pubkey: Buffer;
						shortChannelId: Buffer;
						amountToForwardMsat: bigint;
						outgoingCltvValue: number;
					}[];
				};
				const paymentHash = args[1] as Buffer;
				const options = args[8] as
					| {
							assetPayment?: {
								channelId: Buffer;
								wireAmountMsat: bigint;
								expectedHtlcId?: bigint;
								allocations?: { assetId: string; units: bigint }[];
								hostRecord?: Buffer;
							};
					  }
					| undefined;
				const ap = options?.assetPayment;
				this.sentRoutes.push({
					from: pubkey,
					hops: route.hops,
					assetPayment: ap as unknown as Record<string, unknown>
				});
				if (!ap) throw new Error('expected assetPayment on direct asset send');
				if (route.hops.length !== 1)
					throw new Error(
						`expected direct 1-hop route, got ${route.hops.length}`
					);
				const targetPub = route.hops[0].pubkey.toString('hex');
				const target = this.sides.get(targetPub);
				if (!target) throw new Error(`unknown peer ${targetPub}`);

				const senderCh = node.channels.find((c) =>
					c.info.channelId.equals(ap.channelId)
				)!;
				const receiverCh = target.node.channels.find((c) =>
					c.info.channelId.equals(ap.channelId)
				)!;
				const htlcId = senderCh.info.nextLocalHtlcId;
				senderCh.info.nextLocalHtlcId += 1n;
				const hashHex = paymentHash.toString('hex');
				const record: Record<string, unknown> = {
					paymentHash,
					direction: OUTGOING,
					status: PENDING,
					auxiliary: true,
					auxiliaryValueMsat: route.hops[0].amountToForwardMsat,
					amountMsat: ap.wireAmountMsat,
					metadata: { _auxiliaryChannelId: ap.channelId.toString('hex') }
				};
				node.payments.set(hashHex, record as never);

				const expected = target.node.invoices.get(hashHex)?.bolt11;
				if (expected && native.invoice.decode(expected).metadata)
					expect(args[7]).to.deep.equal(
						native.invoice.decode(expected).metadata
					);
				const units = (ap.allocations ?? []).reduce((s, a) => s + a.units, 0n);
				const inv = target.node.invoices.get(hashHex) as
					| { amountMsat: bigint; preimage: Buffer; settledAt?: number }
					| undefined;

				setImmediate(() => {
					let settled = false;
					const credited = target.node.hooks?.valueIncomingHtlc?.({
						channelId: ap.channelId,
						peerPubkey: pubkey,
						htlcId,
						paymentHash,
						wireAmountMsat: ap.wireAmountMsat,
						customRecords: new Map(),
						allocations: ap.allocations,
						hostRecord: ap.hostRecord,
						hopPayload: {
							amountToForwardMsat: route.hops[0].amountToForwardMsat
						},
						isFinalHop: true,
						invoice: inv
							? {
									paymentHash: hashHex,
									bolt11: target.node.invoices.get(hashHex)!.bolt11
								}
							: undefined,
						acceptedHtlcs: []
					} as never);
					if (
						typeof credited === 'bigint' &&
						inv &&
						credited >= inv.amountMsat
					) {
						settled = true;
						inv.settledAt = Number(seconds());
						// Update both sides' profile channel ledgers and carrier sats.
						this.moveUnits(
							side,
							target,
							senderCh,
							receiverCh,
							units,
							ap.wireAmountMsat
						);
					}

					if (settled && inv) {
						record.status = COMPLETED;
						record.preimage = inv.preimage;
						target.node.payments.set(hashHex, {
							paymentHash,
							direction: native.node.PaymentDirection.INCOMING,
							status: COMPLETED
						});
						target.node.hooks?.onHtlcResolved?.({
							channelId: ap.channelId,
							peerPubkey: pubkey,
							direction: RECEIVED,
							htlcId,
							paymentHash,
							outcome: 'fulfilled',
							auxiliaryAmount: units,
							allocations: ap.allocations
						} as never);
						node.hooks?.onHtlcResolved?.({
							channelId: ap.channelId,
							peerPubkey: targetPub,
							direction: OFFERED,
							htlcId,
							paymentHash,
							outcome: 'fulfilled',
							auxiliaryAmount: units,
							allocations: ap.allocations
						} as never);
					} else {
						record.status = FAILED;
						record.failureReason = 'rejected by receiver';
						node.hooks?.onHtlcResolved?.({
							channelId: ap.channelId,
							peerPubkey: targetPub,
							direction: OFFERED,
							htlcId,
							paymentHash,
							outcome: 'failed',
							auxiliaryAmount: units,
							allocations: ap.allocations
						} as never);
					}
					node.emit(settled ? 'payment:sent' : 'payment:failed', record);
				});
				return { ...record };
			};
		}
	}

	private moveUnits(
		from: Side,
		to: Side,
		fromCh: FakeChannel,
		toCh: FakeChannel,
		units: bigint,
		carrier: bigint
	): void {
		const chId = fromCh.info.channelId;
		fromCh.info.localBalanceMsat -= carrier;
		fromCh.info.remoteBalanceMsat += carrier;
		toCh.info.localBalanceMsat += carrier;
		toCh.info.remoteBalanceMsat -= carrier;

		for (const [side, ch, delta] of [
			[from, fromCh, -units],
			[to, toCh, units]
		] as const) {
			const store = hostStore(side.rows);
			const b = this.ledgers.get(ch)!;
			b.local += delta;
			b.peer -= delta;
			const nextLocal = b.local;
			const nextPeer = b.peer;
			profileStore(store, {
				channelId: chId,
				initiator: side.pubkey === PRIMARY,
				fundingSatoshis: 300_000,
				assets: [
					{
						assetId: Buffer.from(ASSET, 'hex'),
						local: 1n,
						peer: nextLocal + nextPeer - 1n
					}
				],
				head: {
					stateNumber: ++b.round,
					balances: [
						{
							assetId: Buffer.from(ASSET, 'hex'),
							local: nextLocal,
							peer: nextPeer
						}
					]
				}
			});
			const row = side.booted.channels.find((c) => c.channelId.equals(chId));
			if (row) {
				row.localBalanceMsat = ch.info.localBalanceMsat;
				row.remoteBalanceMsat = ch.info.remoteBalanceMsat;
			}
		}
	}

	async stop(): Promise<void> {
		if (this.wallet2) await this.wallet2.stop();
		if (this.wallet) await this.wallet.stop();
		if (this.primary) await this.primary.stop();
	}
}

describe('primary-wallet direct asset payments both ways', function () {
	this.timeout(60000);
	before(function () {
		if (!engineFits()) this.skip();
	});

	let worlds: DirectWorld[] = [];
	let undoLooks: (() => void) | undefined;
	const up = async (
		given?: Parameters<DirectWorld['open']>[0]
	): Promise<DirectWorld> => {
		const w = await new DirectWorld().open(given);
		worlds.push(w);
		return w;
	};
	beforeEach(() => {
		undoLooks = catchLooks();
	});
	afterEach(async () => {
		for (const w of worlds) await w.stop();
		worlds = [];
		undoLooks?.();
		undoLooks = undefined;
	});

	const invoiceFor = async (
		receiver: Booted,
		amountUnits = '750'
	): Promise<AssetExtensionReceive> => {
		const quote = await receiver.post<AssetExtensionReceiveQuote>(
			'/receive/quote',
			{ assetId: ASSET, amountUnits }
		);
		return receiver.post('/receive', { quoteId: quote.quoteId });
	};
	const request = (invoice: AssetExtensionReceive): object => ({
		assetId: ASSET,
		request: invoice.bolt11
	});
	const quoteFrom = async (
		payer: Booted,
		invoice: AssetExtensionReceive
	): Promise<AssetExtensionSendQuote> =>
		payer.post('/send/quote', request(invoice));
	const order = (quote: AssetExtensionSendQuote): object => ({
		quoteId: quote.quoteId,
		maxUnits: quote.totalUnits
	});

	it('refuses the wrong asset in either direction and keeps the original quote usable', async () => {
		const w = await up();
		const other = Buffer.alloc(32, 0xab);
		asset(w.primary, 4, {
			assetId: other,
			units: [2000n, 8000n],
			msat: [290000000n, 10000000n],
			row: {
				peerPubkey: WALLET_PUB,
				fundingSatoshis: 300000n,
				feeratePerKw: 253
			}
		});
		w.primary.node.channels.at(-1)!.info.peerPubkey = WALLET_PUB;
		asset(w.wallet, 4, {
			assetId: other,
			units: [8000n, 2000n],
			msat: [10000000n, 290000000n],
			theirs: true,
			row: { peerPubkey: PRIMARY, fundingSatoshis: 300000n, feeratePerKw: 253 }
		});
		for (const [receiver, payer] of [
			[w.wallet, w.primary],
			[w.primary, w.wallet]
		]) {
			const invoice = await invoiceFor(receiver);
			const proper = await quoteFrom(payer, invoice);
			const wrong = await payer.refused('/send/quote', {
				assetId: other.toString('hex'),
				request: invoice.bolt11
			});
			expect(wrong.code).to.equal('BAD_INVOICE');
			expect(
				(await payer.post<AssetExtensionSend>('/send', order(proper))).phase
			).to.equal('paid');
		}
	});
	for (const rate of [99000000, 101000000])
		it(
			'requires a new primary invoice after a price change to ' + rate,
			async () => {
				const w = await up();
				const invoice = await invoiceFor(w.primary);
				await w.primary.price(rate);
				expect(
					(await w.wallet.refused('/send/quote', request(invoice))).code
				).to.equal('QUOTE_CHANGED');
				expect(w.sentRoutes).to.be.empty;
				const fresh = await invoiceFor(w.primary);
				const quote = await quoteFrom(w.wallet, fresh);
				expect(quote.totalUnits).to.equal('750');
				expect(
					(await w.wallet.post<AssetExtensionSend>('/send', order(quote))).phase
				).to.equal('paid');
			}
		);
	it('keeps the quoted units when the primary pays a previously priced wallet invoice', async () => {
		const w = await up();
		const invoice = await invoiceFor(w.wallet);
		await w.primary.price(101000000);
		const quote = await quoteFrom(w.primary, invoice);
		expect(quote.totalUnits).to.equal('750');
		expect(
			(await w.primary.post<AssetExtensionSend>('/send', order(quote))).phase
		).to.equal('paid');
	});
	it('uses a fresh direct quote after refusal and keeps the old failure', async () => {
		const w = await up();
		const inv = await invoiceFor(w.wallet);
		const quote = await quoteFrom(w.primary, inv);
		const send = w.primary.node.sendPaymentToRoute;
		w.primary.node.sendPaymentToRoute = (): never => {
			throw Object.assign(new Error('not admitted'), {
				code: 'ASSET_PAYMENT_REFUSED',
				reason: 'SERVICE_DRAINING'
			});
		};
		try {
			await w.primary.refused('/send', order(quote));
		} finally {
			w.primary.node.sendPaymentToRoute = send;
		}
		const fresh = await quoteFrom(w.primary, inv);
		expect(fresh.quoteId).to.not.equal(quote.quoteId);
		expect(
			(await w.primary.post<AssetExtensionSend>('/send', order(fresh))).phase
		).to.equal('paid');
		expect(
			(await w.primary.post<AssetExtensionSend>('/send', order(quote))).phase
		).to.equal('failed');
		expect(w.sentRoutes).to.have.length(1);
	});
	it('does not revive an expired direct quote when asking again', async () => {
		const w = await up();
		const inv = await invoiceFor(w.wallet);
		const quote = await quoteFrom(w.primary, inv);
		w.clock.ms = quote.expiresAt + 1000;
		const fresh = await quoteFrom(w.primary, inv);
		expect(fresh.quoteId).to.not.equal(quote.quoteId);
		expect((await w.primary.refused('/send', order(quote))).code).to.equal(
			'QUOTE_EXPIRED'
		);
		expect(w.sentRoutes).to.be.empty;
		expect(
			(await w.primary.post<AssetExtensionSend>('/send', order(fresh))).phase
		).to.equal('paid');
	});

	it('refuses a sub-sat unit that rounds to zero and pays exactly two units', async () => {
		const w = await up();
		const tooSmall = await w.primary.refused('/receive/quote', {
			assetId: ASSET,
			amountUnits: '1'
		});
		expect(tooSmall.code).to.equal('RATE_TOO_COARSE');
		const inv = await invoiceFor(w.primary, '2');
		const quote = await quoteFrom(w.wallet, inv);
		expect(quote.totalUnits).to.equal('2');
		expect(
			(await w.wallet.post<AssetExtensionSend>('/send', order(quote))).phase
		).to.equal('paid');
		const received = await w.primary.get<AssetExtensionReceive>(
			'/receive?paymentHash=' + inv.paymentHash
		);
		expect(received.receivedUnits).to.equal('2');
	});
	it('allows one payment when two fresh direct quotes start together', async () => {
		const w = await up();
		const inv = await invoiceFor(w.wallet);
		const one = await quoteFrom(w.primary, inv);
		const two = await quoteFrom(w.primary, inv);
		expect(one.quoteId).to.not.equal(two.quoteId);
		const [sent, refused] = await Promise.all([
			w.primary.post<AssetExtensionSend>('/send', order(one)),
			w.primary.refused('/send', order(two))
		]);
		expect(sent.phase).to.equal('paid');
		expect(refused.code).to.equal('ALREADY_PAID');
		expect(w.sentRoutes).to.have.length(1);
	});
	it('keeps the old direct quote expired after restarting the primary', async () => {
		const w = await up();
		const inv = await invoiceFor(w.wallet);
		const old = await quoteFrom(w.primary, inv);
		await w.restartPrimary();
		// A primary drops its unused receive offers on restart. A new
		// request by the wallet can get a new offer.
		expect(
			(await w.primary.refused('/send/quote', request(inv))).code
		).to.equal('PEER_GAVE_NO_PRICE');
		const next = await quoteFrom(w.primary, await invoiceFor(w.wallet));
		expect(next.quoteId).to.not.equal(old.quoteId);
		expect((await w.primary.refused('/send', order(old))).code).to.equal(
			'QUOTE_EXPIRED'
		);
		expect(
			(await w.primary.post<AssetExtensionSend>('/send', order(next))).phase
		).to.equal('paid');
		expect(w.sentRoutes).to.have.length(1);
	});

	it('primary pays its own wallet asset invoice directly over their shared asset channel', async () => {
		const w = await up({ walletUnits: [4_000n, 6_000n] });

		const rQuote = await w.wallet.post<AssetExtensionReceiveQuote>(
			'/receive/quote',
			{
				assetId: ASSET,
				amountUnits: '500'
			}
		);
		const invoice = await w.wallet.post<AssetExtensionReceive>('/receive', {
			quoteId: rQuote.quoteId,
			description: 'from primary'
		});

		const sQuote = await w.primary.post<AssetExtensionSendQuote>(
			'/send/quote',
			{
				assetId: ASSET,
				request: invoice.bolt11
			}
		);
		expect(sQuote.amountUnits).to.equal('500');
		expect(sQuote.feeUnits).to.equal('0');
		expect(sQuote.totalUnits).to.equal('500');

		const sent = await w.primary.post<AssetExtensionSend>('/send', {
			quoteId: sQuote.quoteId,
			maxUnits: sQuote.totalUnits
		});
		expect(sent.phase).to.equal('paid');
		expect(sent.amountUnits).to.equal('500');
		expect(sent.feeUnits).to.equal('0');
		expect(w.sentRoutes).to.have.length(1);
		expect(w.sentRoutes[0].from).to.equal(PRIMARY);
		expect(w.sentRoutes[0].hops).to.have.length(1);
		expect(w.sentRoutes[0].hops[0].pubkey.toString('hex')).to.equal(WALLET_PUB);
		expect(w.sentRoutes[0].assetPayment).to.not.equal(undefined);

		// Verify wallet side settled and balances updated on both sides.
		const received = await w.wallet.get<AssetExtensionReceive>(
			`/receive?paymentHash=${invoice.paymentHash}`
		);
		expect(received.phase).to.equal('paid');
		expect(received.receivedUnits).to.equal('500');

		const wState = await w.wallet.get<AssetExtensionState>('/state');
		const pState = await w.primary.get<AssetExtensionState>('/state');
		const pView = await w.primary.get<AssetExtensionPrimary>('/primary');
		const wRow = wState.assets.find((r) => r.assetId === ASSET)!;
		const pRow = pState.assets.find((r) => r.assetId === ASSET)!;
		const pAsset = pView.assets.find((r) => r.assetId === ASSET)!;

		expect(wRow.balance.inChannels).to.equal('4500');
		expect(pRow.balance.inChannels).to.equal('5500');
		expect(pAsset.units.inChannels).to.equal('5500');
		expect(pAsset.units.inUse).to.equal('4500');
		expect(pAsset.units.free).to.equal('500000');
		expect(pAsset.today.out.used).to.equal('500');

		const pHist = await w.primary.get<AssetExtensionHistory>(
			`/history?unit=${ASSET}`
		);
		const wHist = await w.wallet.get<AssetExtensionHistory>(
			`/history?unit=${ASSET}`
		);
		expect(pHist.rows[0]).to.include({
			kind: 'send',
			phase: 'paid',
			units: '500'
		});
		expect(wHist.rows[0]).to.include({
			kind: 'receive',
			phase: 'paid',
			units: '500'
		});

		// Paying the same wallet invoice again is refused.
		expect(
			(
				await w.primary.refused('/send/quote', {
					assetId: ASSET,
					request: invoice.bolt11
				})
			).code
		).to.equal('ALREADY_PAID');
	});

	it('wallet pays an asset invoice created by its primary directly over their shared asset channel', async () => {
		const w = await up({ walletUnits: [4_000n, 6_000n] });

		const rQuote = await w.primary.post<AssetExtensionReceiveQuote>(
			'/receive/quote',
			{
				assetId: ASSET,
				amountUnits: '750'
			}
		);
		expect(rQuote.amountUnits).to.equal('750');
		expect(rQuote.invoiceSats).to.be.above(0);

		const invoice = await w.primary.post<AssetExtensionReceive>('/receive', {
			quoteId: rQuote.quoteId,
			description: 'to primary'
		});
		expect(invoice.phase).to.equal('waiting');

		const sQuote = await w.wallet.post<AssetExtensionSendQuote>('/send/quote', {
			assetId: ASSET,
			request: invoice.bolt11
		});
		expect(sQuote.amountUnits).to.equal('750');
		expect(sQuote.feeUnits).to.equal('0');
		expect(sQuote.totalUnits).to.equal('750');

		const sent = await w.wallet.post<AssetExtensionSend>('/send', {
			quoteId: sQuote.quoteId,
			maxUnits: sQuote.totalUnits
		});
		expect(sent.phase).to.equal('paid');
		expect(sent.amountUnits).to.equal('750');
		expect(w.sentRoutes).to.have.length(1);
		expect(w.sentRoutes[0].from).to.equal(WALLET_PUB);
		expect(w.sentRoutes[0].hops).to.have.length(1);
		expect(w.sentRoutes[0].hops[0].pubkey.toString('hex')).to.equal(PRIMARY);

		const received = await w.primary.get<AssetExtensionReceive>(
			`/receive?paymentHash=${invoice.paymentHash}`
		);
		expect(received.phase).to.equal('paid');
		expect(received.receivedUnits).to.equal('750');

		// Verify balances: primary's inChannels increased, units.inUse decreased, free unchanged.
		const wState = await w.wallet.get<AssetExtensionState>('/state');
		const pState = await w.primary.get<AssetExtensionState>('/state');
		const pView = await w.primary.get<AssetExtensionPrimary>('/primary');
		const wRow = wState.assets.find((r) => r.assetId === ASSET)!;
		const pRow = pState.assets.find((r) => r.assetId === ASSET)!;
		const pAsset = pView.assets.find((r) => r.assetId === ASSET)!;

		expect(wRow.balance.inChannels).to.equal('3250');
		expect(pRow.balance.inChannels).to.equal('6750');
		expect(pAsset.units.inChannels).to.equal('6750');
		expect(pAsset.units.inUse).to.equal('3250');
		expect(pAsset.units.free).to.equal('500000');
		expect(pAsset.today.in.used).to.equal('750');

		const pHist = await w.primary.get<AssetExtensionHistory>(
			`/history?unit=${ASSET}`
		);
		const wHist = await w.wallet.get<AssetExtensionHistory>(
			`/history?unit=${ASSET}`
		);
		expect(pHist.rows[0]).to.include({
			kind: 'receive',
			phase: 'paid',
			units: '750'
		});
		expect(wHist.rows[0]).to.include({
			kind: 'send',
			phase: 'paid',
			units: '750'
		});
	});

	it('reads the quote book once when looking up a page of open direct invoices', async () => {
		const w = await up();
		for (let i = 0; i < 5; i++) {
			const quote = await w.primary.post<AssetExtensionReceiveQuote>(
				'/receive/quote',
				{ assetId: ASSET, amountUnits: '100' }
			);
			await w.primary.post<AssetExtensionReceive>('/receive', {
				quoteId: quote.quoteId
			});
		}
		let scans = 0;
		const book = lightning.QuoteBook.prototype;
		const list = book.list;
		book.list = function (): lightning.StoredQuote[] {
			scans++;
			return list.call(this);
		};
		try {
			const page = await w.primary.get<AssetExtensionHistory>(
				`/history?unit=${ASSET}`
			);
			expect(page.rows).to.have.length(5);
			expect(scans).to.equal(1);
		} finally {
			book.list = list;
		}
	});
	it('allows a second wallet on the primary to pay a primary direct asset invoice', async () => {
		const w = await up({
			walletUnits: [1_000n, 9_000n],
			wallet2Units: [2_000n, 8_000n]
		});
		const rQuote = await w.primary.post<AssetExtensionReceiveQuote>(
			'/receive/quote',
			{
				assetId: ASSET,
				amountUnits: '500'
			}
		);
		const invoice = await w.primary.post<AssetExtensionReceive>('/receive', {
			quoteId: rQuote.quoteId
		});

		const sQuote = await w.wallet2!.post<AssetExtensionSendQuote>(
			'/send/quote',
			{
				assetId: ASSET,
				request: invoice.bolt11
			}
		);
		expect(sQuote.amountUnits).to.equal('500');
		const sent = await w.wallet2!.post<AssetExtensionSend>('/send', {
			quoteId: sQuote.quoteId,
			maxUnits: sQuote.totalUnits
		});
		expect(sent.phase).to.equal('paid');
		const rec = await w.primary.get<AssetExtensionReceive>(
			`/receive?paymentHash=${invoice.paymentHash}`
		);
		expect(rec.phase).to.equal('paid');
		expect(rec.receivedUnits).to.equal('500');
	});

	it('pins primary->wallet payment to target wallet channel and refuses plain bitcoin invoices', async () => {
		const w = await up({
			walletUnits: [4_000n, 6_000n],
			wallet2Units: [1_000n, 200n]
		});
		// Wallet 2 makes a plain bitcoin invoice (no asset quote): primary must refuse it, never falling back.
		const plainInv = (
			w.wallet2!.node.createInvoice as (p: object) => { bolt11: string }
		)({
			amountMsat: 50_000n,
			description: 'plain btc'
		}) as { bolt11: string };
		const errPlain = await w.primary.refused('/send/quote', {
			assetId: ASSET,
			request: plainInv.bolt11
		});
		expect(errPlain.code).to.equal('NO_ROUTE');

		// Wallet 2 makes an asset invoice for 150 units, then its channel loses outbound capacity on primary.
		const rQuote = await w.wallet2!.post<AssetExtensionReceiveQuote>(
			'/receive/quote',
			{
				assetId: ASSET,
				amountUnits: '150'
			}
		);
		const w2Inv = await w.wallet2!.post<AssetExtensionReceive>('/receive', {
			quoteId: rQuote.quoteId
		});
		// Shrink primary's balance on wallet 2's channel to 50 while wallet 1 still has 6000!
		const ch2Id = Buffer.alloc(32, 3);
		profileStore(hostStore(w.primary.rows), {
			channelId: ch2Id,
			initiator: true,
			fundingSatoshis: 300_000,
			assets: [{ assetId: Buffer.from(ASSET, 'hex'), local: 1n, peer: 1_199n }],
			head: {
				stateNumber: 2n,
				balances: [
					{ assetId: Buffer.from(ASSET, 'hex'), local: 50n, peer: 1_150n }
				]
			}
		});
		const errShort = await w.primary.refused('/send/quote', {
			assetId: ASSET,
			request: w2Inv.bolt11
		});
		// Must fail with INSUFFICIENT_OUTBOUND on wallet 2's channel, NOT try wallet 1 (which would say PEER_GAVE_NO_PRICE).
		expect(errShort.code).to.equal('INSUFFICIENT_OUTBOUND');
	});

	it('refuses plain bitcoin HTLCs and non-PayInvoice quotes against a primary directPeer invoice', async () => {
		const w = await up({ walletUnits: [4_000n, 6_000n] });
		const rQuote = await w.primary.post<AssetExtensionReceiveQuote>(
			'/receive/quote',
			{
				assetId: ASSET,
				amountUnits: '300'
			}
		);
		const invoice = await w.primary.post<AssetExtensionReceive>('/receive', {
			quoteId: rQuote.quoteId
		});

		const chId = Buffer.alloc(32, 2);
		const hash = Buffer.from(invoice.paymentHash, 'hex');
		// Plain bitcoin HTLC (no allocations, overlay/ordinary channel): refused!
		expect(() =>
			w.primary.node.hooks?.valueIncomingHtlc?.({
				channelId: chId,
				peerPubkey: WALLET_PUB,
				htlcId: 0n,
				paymentHash: hash,
				wireAmountMsat: BigInt(rQuote.invoiceSats) * 1000n,
				customRecords: new Map(),
				state: { auxiliaryState: undefined },
				hopPayload: { amountToForwardMsat: BigInt(rQuote.invoiceSats) * 1000n },
				isFinalHop: true,
				invoice: { hold: false },
				acceptedHtlcs: []
			} as never)
		).to.throw(/never with Bitcoin|asset/i);

		// Profile HTLC with unknown/non-PayInvoice quote ID: refused!
		expect(() =>
			w.primary.node.hooks?.valueIncomingHtlc?.({
				channelId: chId,
				peerPubkey: WALLET_PUB,
				htlcId: 0n,
				paymentHash: hash,
				wireAmountMsat: 355_000n,
				customRecords: new Map(),
				allocations: [{ assetId: ASSET, units: 300n }],
				hostRecord: Buffer.from(rQuote.quoteId, 'hex'),
				hopPayload: { amountToForwardMsat: BigInt(rQuote.invoiceSats) * 1000n },
				isFinalHop: true,
				invoice: { hold: false },
				acceptedHtlcs: []
			} as never)
		).to.throw();
	});

	it('serializes and parses directPeer canonically in AssetInvoiceBook without breaking old rows', () => {
		const backend = fakeBackend();
		const book = new lightning.AssetInvoiceBook(lightningStore(backend));
		const hash1 = Buffer.alloc(32, 0x11);
		const hash2 = Buffer.alloc(32, 0x22);
		const base = {
			asset: { assetId: Buffer.from(ASSET, 'hex') },
			amount: 100n,
			milliSatoshi: 1_000_000n,
			expiresAt: 2_000_000_000n,
			quotes: [
				{
					peer: Buffer.from(WALLET_PUB, 'hex'),
					id: Buffer.alloc(32, 0x33),
					rate: { coefficient: 10_000_000n, scale: 0 }
				}
			]
		};
		book.put({ ...base, paymentHash: hash1 });
		book.put({ ...base, paymentHash: hash2, directPeer: true });
		expect(book.get(hash1)?.directPeer).to.equal(undefined);
		expect(book.get(hash2)?.directPeer).to.equal(true);
		// Existing row serialization must NOT contain directPeer key.
		const raw1 = backend.get(`ln/lightning/invoice/${hash1.toString('hex')}`)!;
		expect(raw1).to.not.include('directPeer');
	});
});
