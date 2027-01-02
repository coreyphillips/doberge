import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { TapError } from 'doberge';
import type {
	AssetExtensionHistory,
	AssetExtensionSend,
	AssetExtensionSendQuote
} from '../src/extension';
import { BeignetLightningErrorCode as E } from '../src/lightning';
import { engineFits, plain } from './extension-harness';
import {
	again,
	askedFor,
	cancelled,
	cutShort,
	DAY,
	end,
	HELD,
	invoiceFor,
	openWallet,
	out,
	paidByDaemon,
	standIns,
	START,
	told,
	WAITS,
	type Wallet
} from './extension-payments-fixture';
import { PAYEE, PEER_PAYEE, TEN_SAT } from './lightning-profile-fixture';
import { single } from './extension-single';

const HEX = /^[0-9a-f]{64}$/;

describe('sending units, in @doberge/beignet/extension', function () {
	this.timeout(60000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	const calls = standIns();
	let running: Wallet[] = [];
	let slow: () => void;
	const up = async (
		given: Parameters<typeof openWallet>[0] = {}
	): Promise<Wallet> => {
		const wallet = await openWallet(given);
		running.push(wallet);
		return wallet;
	};
	const restarted = async (wallet: Wallet): Promise<Wallet> => {
		const next = await again(wallet);
		running.push(next);
		return next;
	};
	beforeEach(() => {
		slow = cutShort(WAITS.end);
	});
	afterEach(async () => {
		slow();
		calls.undo();
		for (const wallet of running) await wallet.stop();
		running = [];
	});
	const quote = (
		wallet: Wallet,
		request: string,
		more: object = {}
	): Promise<AssetExtensionSendQuote> =>
		wallet.post('/send/quote', { assetId: HELD, request, ...more });
	const send = (
		wallet: Wallet,
		{ quoteId, totalUnits }: { quoteId: string; totalUnits: string },
		more: object = {},
		key?: string
	): Promise<AssetExtensionSend> =>
		wallet.post('/send', { quoteId, maxUnits: totalUnits, ...more }, key);
	const lookup = (paymentHash: string): string =>
		`/send?paymentHash=${paymentHash}`;
	const found = (
		wallet: Wallet,
		{ paymentHash }: { paymentHash: string }
	): Promise<AssetExtensionSend> => wallet.get(lookup(paymentHash));
	const history = (wallet: Wallet): Promise<AssetExtensionHistory> =>
		wallet.get(`/history?unit=${HELD}`);
	/** Ends each payment as soon as it is out. */
	const endsAtOnce = (wallet: Wallet, preimage?: Buffer): void => {
		// The answer waits for that end, however busy the machine is.
		slow();
		const node = wallet.node as unknown as {
			sendPaymentToRoute(...args: unknown[]): unknown;
		};
		const real = node.sendPaymentToRoute;
		node.sendPaymentToRoute = (...args): unknown => {
			const answer = real(...args);
			setImmediate(() => end(wallet, preimage));
			return answer;
		};
	};
	/** What a call answers while the primary says nothing, without the wait for it. */
	const unanswered = async <T>(
		{ primary }: Wallet,
		call: () => Promise<T>
	): Promise<T> => {
		const undo = cutShort(WAITS.quote);
		primary.silent = true;
		try {
			return await call();
		} finally {
			undo();
		}
	};
	/** An invoice that asks for less than a unit more than the units it names. */
	const FACE = 1_499_900n;
	/** Its signed text with one character changed. */
	const damaged = (bolt11: string): string =>
		bolt11.slice(0, -1) + (bolt11.endsWith('q') ? 'p' : 'q');

	describe('POST /send/quote', () => {
		it('says all that leaves the wallet, in units and in bitcoin, and until when', async () => {
			const wallet = await up();
			const { bolt11, paymentHash } = invoiceFor(wallet, FACE, 0x41);
			const { quoteId, ...answer } = await quote(wallet, bolt11);
			expect(quoteId).to.match(HEX);
			expect(answer).to.deep.equal({
				paymentHash,
				assetId: HELD,
				// 149.99 units, and 150.2 with what the route charges.
				amountUnits: '149',
				feeUnits: '1',
				totalUnits: '150',
				// 1,499.9 of them: what leaves is rounded up.
				sats: 1_500,
				carrierSats: 355,
				expiresAt: START + 60_000,
				now: START
			});
			expect(out(wallet)).to.deep.equal([]);
		});

		it('rounds a part of a sat up, and says no payment of 0 sats', async () => {
			const wallet = await up();
			// A unit for 10 msat, and an invoice of the primary itself: no fee is
			// too much for so little.
			wallet.primary.rate = { coefficient: 10_000_000_000n, scale: 0 };
			const options = { payee: PEER_PAYEE };
			for (const [msat, sats] of [
				[500n, 1],
				[1_000n, 1],
				[1_001n, 2],
				[2_000n, 2]
			] as const)
				expect(
					await quote(wallet, invoiceFor(wallet, msat, 0x41, options).bolt11)
				).to.include({ sats });
			wallet.primary.rate = TEN_SAT;
			calls.put('quotePayment', async (real, params) => ({
				...((await real(params)) as object),
				carrierMsat: 710_001n
			}));
			expect(
				await quote(wallet, invoiceFor(wallet, FACE, 0x41).bolt11)
			).to.include({ carrierSats: 711 });
		});

		it('charges no fee where none is taken, and none for a part of a unit', async () => {
			const wallet = await up();
			for (const [msat, options, amountUnits] of [
				// To the primary itself, whose invoice names no other way.
				[FACE, { payee: PEER_PAYEE }, '149'],
				[1_500_250n, {}, '150']
			] as const) {
				const { bolt11 } = invoiceFor(wallet, msat, 0x42, options);
				expect(await quote(wallet, bolt11)).to.include({
					amountUnits,
					feeUnits: '0',
					totalUnits: amountUnits
				});
			}
			// What is worth a little less than a unit takes one, and not as a fee.
			wallet.primary.rate = { coefficient: 100_000n, scale: 0 };
			const { bolt11 } = invoiceFor(wallet, 999_500n, 0x43);
			expect(await quote(wallet, bolt11)).to.include({
				amountUnits: '1',
				feeUnits: '0',
				totalUnits: '1'
			});
		});

		it('is good for a minute from its answer at most, which an app counts on, and says the time of the wallet for whoever has another', async () => {
			const wallet = await up();
			calls.put('quotePayment', async (real, params) => {
				const quoted = (await real(params)) as { expiresAt: bigint };
				// The primary took a while, and the host holds to it for an hour.
				wallet.clock.ms += 2_500;
				return { ...quoted, expiresAt: quoted.expiresAt + 3_600n };
			});
			const { bolt11 } = invoiceFor(wallet, FACE, 0x41);
			expect(await quote(wallet, bolt11)).to.include({
				now: START + 2_500,
				expiresAt: START + 62_500
			});
		});

		it('is good no longer than the invoice', async () => {
			const wallet = await up();
			const { bolt11 } = invoiceFor(wallet, FACE, 0x41);
			const ends = START + 3_600_000;
			wallet.clock.ms = ends - 30_000;
			expect(await quote(wallet, bolt11)).to.include({ expiresAt: ends });
			wallet.clock.ms = ends;
			expect(
				await wallet.refused('/send/quote', { assetId: HELD, request: bolt11 })
			).to.include({ code: 'INVOICE_EXPIRED', status: 400 });
		});

		it('reads an invoice however an app was handed it', async () => {
			const wallet = await up();
			const { bolt11, paymentHash } = invoiceFor(wallet, FACE, 0x41);
			for (const request of [
				`lightning:${bolt11}`,
				` LIGHTNING:${bolt11.toUpperCase()}\n`,
				`bitcoin:bcrt1qexample?amount=0.00001&lightning=${bolt11}`,
				`BITCOIN:?LIGHTNING=${bolt11.toUpperCase()}&LNO=LNO1QC`
			])
				expect(await quote(wallet, request), request).to.include({
					paymentHash
				});
		});

		it('refuses what is no Lightning invoice as that, before the primary is asked for anything', async () => {
			const wallet = await up();
			for (const request of [
				'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080',
				'bitcoin:bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080?amount=0.001',
				'bitcoin:?lno=lno1qcp4256ypq',
				'bitcoin:bcrt1qexample?lightning=lno1qcp4256ypq',
				'lno1qcp4256ypq',
				'lightning:lno1qcp4256ypq',
				'lnurl1dp68gurn8ghj7',
				'someone@example.com',
				'sp1qqexample',
				'https://example.com/pay',
				'anything'
			])
				expect(
					await wallet.refused('/send/quote', { assetId: HELD, request }),
					request
				).to.deep.equal({
					code: 'PAYMENT_UNSUPPORTED',
					status: 409,
					message: 'This wallet pays Lightning invoices only.'
				});
			const { bolt11 } = invoiceFor(wallet, FACE, 0x41);
			const mainnet = invoiceFor(wallet, FACE, 0x41, {
				network: native.invoice.Network.MAINNET
			}).bolt11;
			for (const request of [damaged(bolt11), 'lnbcrt1', mainnet])
				expect(
					await wallet.refused('/send/quote', { assetId: HELD, request }),
					request
				).to.include({ code: 'BAD_INVOICE', status: 400 });
			for (const request of [undefined, null, 5, '', '  '])
				expect(
					await wallet.refused('/send/quote', { assetId: HELD, request })
				).to.include({
					code: 'INVALID_PARAMS'
				});
			expect(askedFor(wallet)).to.deep.equal([]);
		});

		it("refuses the wallet's own invoice, which it cannot pay to itself", async () => {
			const wallet = await up();
			const { bolt11 } = invoiceFor(wallet, FACE, 0x41);
			// The node is the payee.
			wallet.node.getNodeId = (): string => PAYEE.toString('hex');
			const refused = await wallet.refused('/send/quote', {
				assetId: HELD,
				request: bolt11
			});
			expect(refused).to.include({ code: 'OWN_INVOICE', status: 409 });
			expect(askedFor(wallet)).to.deep.equal([]);
		});

		it('says why nothing can be sent, by the reason of /state, before the primary is asked', async () => {
			for (const [given, change] of [
				[{ channel: null }, undefined],
				[{ channel: null }, (wallet: Wallet): string => plain(wallet, 5)],
				[{ online: false }, undefined],
				[{ channel: { info: { state: 'AWAITING_REESTABLISH' } } }, undefined],
				[{ channel: { info: { state: 'SHUTTING_DOWN' } } }, undefined],
				[{ channel: { units: [0n, 1000n] } }, undefined],
				[{ channel: { msat: [1_000n, 10_000_000n] } }, undefined]
			] as [
				Parameters<typeof openWallet>[0],
				((wallet: Wallet) => unknown) | undefined
			][]) {
				const wallet = await up(given);
				change?.(wallet);
				const { send: now } = await single(wallet);
				expect(now.reason).to.be.a('string');
				const { bolt11 } = invoiceFor(wallet, FACE, 0x41);
				expect(
					await wallet.refused('/send/quote', {
						assetId: HELD,
						request: bolt11
					})
				).to.include({ code: now.reason });
				expect(askedFor(wallet)).to.deep.equal([]);
			}
		});

		it("goes through at the last payment that the wallet's bitcoin carries, and is refused after it before the primary is asked", async () => {
			const wallet = await up({
				channel: {
					msat: [1_355_000n, 98_645_000n],
					theirs: true,
					row: { feeratePerKw: 253 }
				}
			});
			const { bolt11, preimage } = invoiceFor(wallet, FACE, 0x41);
			endsAtOnce(wallet, preimage);
			const last = await quote(wallet, bolt11);
			expect(await send(wallet, last)).to.include({ phase: 'paid' });
			// As the engine: the bitcoin of a payment stays with the other side.
			const { info } = wallet.channel;
			info.localBalanceMsat -= BigInt(last.carrierSats) * 1000n;
			info.remoteBalanceMsat += BigInt(last.carrierSats) * 1000n;
			const { send: now, assetBalance } = await single(wallet);
			expect(now).to.deep.equal({
				maxUnits: '0',
				reason: 'CHANNEL_BITCOIN_SHORT'
			});
			expect(assetBalance).to.include({ sendablePayments: 0 });
			expect(Number(assetBalance!.totalUnits)).to.be.greaterThan(0);
			const before = askedFor(wallet).length;
			for (const [amount, more] of [
				[FACE, {}],
				[undefined, { amountUnits: '1' }]
			] as const)
				expect(
					await wallet.refused('/send/quote', {
						assetId: HELD,
						request: invoiceFor(wallet, amount, 0x42).bolt11,
						...more
					})
				).to.include({ code: 'CHANNEL_BITCOIN_SHORT', status: 409 });
			expect(askedFor(wallet)).to.have.length(before);
		});

		it('leaves a small payment room for what its way costs, which the quote says, and refuses a way that costs more', async () => {
			const wallet = await up({ channel: { units: [5_000n, 0n] } });
			// A unit for a sat.
			wallet.primary.rate = { coefficient: 100_000_000n, scale: 0 };
			const invoiced = (
				msat: bigint,
				feeBaseMsat: number,
				seed: number
			): ReturnType<typeof invoiceFor> =>
				invoiceFor(wallet, msat, seed, {
					terms: { feeBaseMsat, feeProportionalMillionths: 0 }
				});
			for (const [index, [msat, cost]] of (
				[
					[5_000n, 2_000],
					[100_000n, 2_000],
					// Ten sats are the limit, and one percent and a sat where that is more.
					[5_000n, 10_000],
					[900_000n, 10_000],
					[1_000_000n, 11_000]
				] as const
			).entries()) {
				const request = invoiced(msat, cost + 1_000, 0x21 + index);
				if (cost >= 10_000) {
					const refused = { code: 'NO_ROUTE', status: 409 };
					expect(
						await wallet.refused('/send/quote', {
							assetId: HELD,
							request: request.bolt11
						})
					).to.include(refused);
				}
				const { bolt11, preimage } = invoiced(msat, cost, 0x41 + index);
				const quoted = await quote(wallet, bolt11);
				expect(quoted).to.include({
					amountUnits: String(msat / 1_000n),
					feeUnits: String(cost / 1_000)
				});
				endsAtOnce(wallet, preimage);
				expect(await send(wallet, quoted)).to.include({ phase: 'paid' });
			}
			expect((await history(wallet)).rows).to.have.length(5);
		});

		it('refuses an invoice without a way to it, before the primary is asked', async () => {
			const wallet = await up();
			// The one there is would hold the payment for more than two weeks.
			const { bolt11 } = invoiceFor(wallet, FACE, 0x41, {
				terms: { cltvExpiryDelta: 2_000 }
			});
			const refused = await wallet.refused('/send/quote', {
				assetId: HELD,
				request: bolt11
			});
			expect(refused).to.include({ code: 'NO_ROUTE', status: 409 });
			expect(askedFor(wallet)).to.deep.equal([]);
			expect((await history(wallet)).rows).to.deep.equal([]);
		});

		it('says of an invoice worth less than a unit that it is, and not that there is no price', async () => {
			const wallet = await up();
			const refused = (msat: bigint): ReturnType<Wallet['refused']> =>
				wallet.refused('/send/quote', {
					assetId: HELD,
					request: invoiceFor(wallet, msat, 0x41).bolt11
				});
			// A unit for ten sats, and two sats for the way.
			for (const rate of [TEN_SAT, { coefficient: 1_000_000_000n, scale: 2 }]) {
				wallet.primary.rate = rate;
				expect(await refused(7_999n)).to.include({
					code: 'RATE_TOO_COARSE',
					status: 409
				});
				expect(
					await quote(wallet, invoiceFor(wallet, 8_000n, 0x41).bolt11)
				).to.include({ amountUnits: '1', feeUnits: '0' });
			}
			// The primary has a price, and takes less than was asked for.
			wallet.primary.fill = 7_999n;
			expect(await refused(8_000n)).to.include({
				code: 'PEER_GAVE_NO_PRICE'
			});
		});

		it('says when the channel has too few units, or the primary no price or no answer', async () => {
			const wallet = await up();
			const refused = (msat: bigint): ReturnType<Wallet['refused']> =>
				wallet.refused('/send/quote', {
					assetId: HELD,
					request: invoiceFor(wallet, msat, 0x41).bolt11
				});
			expect(await refused(9_000_000n)).to.include({
				code: 'INSUFFICIENT_OUTBOUND'
			});
			for (const [says, code] of [
				['channel-short', 'INSUFFICIENT_OUTBOUND'],
				// This one is about being paid, and means nothing here.
				['rate-too-coarse', 'PEER_GAVE_NO_PRICE']
			]) {
				wallet.primary.refuses = says;
				expect(await refused(FACE), says).to.include({ code });
			}
			delete wallet.primary.refuses;
			delete wallet.primary.rate;
			expect(await refused(FACE)).to.include({ code: 'PEER_GAVE_NO_PRICE' });
			expect(await unanswered(wallet, () => refused(FACE))).to.include({
				code: 'PEER_UNREACHABLE'
			});
		});

		it('says when the primary takes in no more of so many units today, and when never so many', async () => {
			const wallet = await up();
			const refused = (): ReturnType<Wallet['refused']> =>
				wallet.refused('/send/quote', {
					assetId: HELD,
					request: invoiceFor(wallet, FACE, 0x41).bolt11
				});
			wallet.primary.refuses = 'primary-short';
			const never = await refused();
			expect(never).to.include({ code: 'PRIMARY_LIMIT', status: 409 });
			expect(never.details).to.equal(undefined);
			wallet.primary.refuses = 'daily-limit';
			const today = await refused();
			expect(today).to.include({ code: 'PRIMARY_DAILY_LIMIT', status: 409 });
			// START is 08:00 of a day by UTC.
			const { ms: now } = wallet.clock;
			expect(today.details).to.deep.equal({
				retryAt: START + 16 * 3_600_000,
				now
			});
		});

		describe('for an invoice without an amount', () => {
			const ask = (wallet: Wallet, coefficient: bigint, scale = 0): void => {
				wallet.primary.offers = [
					{ assetId: Buffer.from(HELD, 'hex'), ask: { coefficient, scale } }
				];
			};

			it('turns the units given into whole sats at the price of now, and says what they come to', async () => {
				const wallet = await up();
				const { bolt11, preimage } = invoiceFor(wallet, undefined, 0x41);
				ask(wallet, 10_000_000n);
				expect(await quote(wallet, bolt11, { amountUnits: '25' })).to.include({
					sats: 250,
					amountUnits: '25',
					totalUnits: '25'
				});
				// 25 units are worth 8,333.3 sats at three units for a thousand.
				ask(wallet, 300_000n);
				wallet.primary.rate = { coefficient: 300_000n, scale: 0 };
				const answer = await quote(wallet, bolt11, { amountUnits: '25' });
				expect(answer).to.include({
					sats: 8_333,
					amountUnits: '24',
					feeUnits: '1',
					totalUnits: '25'
				});
				endsAtOnce(wallet, preimage);
				expect(await send(wallet, answer)).to.include({ phase: 'paid' });
				const [route, , , , total] = wallet.node.sends[0] as [
					{ hops: { amountToForwardMsat: bigint }[] },
					...unknown[]
				];
				expect(route.hops[route.hops.length - 1].amountToForwardMsat).to.equal(
					8_333_000n
				);
				expect(total).to.be.oneOf([8_333_000n, undefined]);
			});

			it('needs the units, and takes none for an invoice that names its amount', async () => {
				const wallet = await up();
				ask(wallet, 10_000_000n);
				const open = invoiceFor(wallet, undefined, 0x41).bolt11;
				expect(
					await wallet.refused('/send/quote', { assetId: HELD, request: open })
				).to.include({ code: 'AMOUNT_REQUIRED', status: 400 });
				for (const amountUnits of ['0', '2.5', 25, null])
					expect(
						await wallet.refused('/send/quote', {
							assetId: HELD,
							request: open,
							amountUnits
						})
					).to.include({ code: 'INVALID_PARAMS' });
				const named = invoiceFor(wallet, FACE, 0x42).bolt11;
				expect(
					await wallet.refused('/send/quote', {
						assetId: HELD,
						request: named,
						amountUnits: '149'
					})
				).to.include({ code: 'INVALID_PARAMS' });
				expect(askedFor(wallet)).to.deep.equal([]);
			});

			it('is refused without a price, and for less than a sat', async () => {
				const wallet = await up();
				const { bolt11 } = invoiceFor(wallet, undefined, 0x41);
				const refused = (): ReturnType<Wallet['refused']> =>
					wallet.refused('/send/quote', {
						assetId: HELD,
						request: bolt11,
						amountUnits: '25'
					});
				expect(await refused()).to.include({ code: 'PEER_GAVE_NO_PRICE' });
				ask(wallet, 26n * 100_000_000n);
				expect(await refused()).to.include({ code: 'RATE_TOO_COARSE' });
				expect(await unanswered(wallet, refused)).to.include({
					code: 'PEER_UNREACHABLE'
				});
				expect(wallet.primary.asked).to.not.include('quote');
			});
		});
	});

	describe('POST /send', () => {
		it('pays, and answers with the end and all that left', async () => {
			const wallet = await up();
			const { bolt11, paymentHash, preimage } = invoiceFor(wallet, FACE, 0x41);
			const quoted = await quote(wallet, bolt11);
			endsAtOnce(wallet, preimage);
			const answer = await send(wallet, quoted);
			expect(answer).to.deep.equal({
				quoteId: quoted.quoteId,
				paymentHash,
				phase: 'paid',
				assetId: HELD,
				amountUnits: '149',
				feeUnits: '1',
				totalUnits: '150',
				sats: 1_500
			});
			expect(await found(wallet, answer)).to.deep.equal({
				...answer,
				preimage: preimage.toString('hex')
			});
			expect(wallet.node.sends).to.have.length(1);
			expect(told(wallet, 'payment')).to.deep.equal([
				{ assetId: HELD, paymentHash, phase: 'sending' },
				{ assetId: HELD, paymentHash, phase: 'paid' }
			]);
			// The figures and the proof stay when the host has dropped its record.
			wallet.clock.ms += 30 * DAY;
			const next = await restarted(wallet);
			calls.put('payment', () => undefined);
			expect(await found(next, answer)).to.deep.equal({
				...answer,
				preimage: preimage.toString('hex')
			});
		});

		it('says what left in the end, where that was less than the quote', async () => {
			for (const [left, amountUnits, feeUnits] of [
				[149n, '149', '0'],
				[140n, '140', '0']
			] as const) {
				const wallet = await up();
				const { bolt11, preimage } = invoiceFor(wallet, FACE, 0x41);
				const quoted = await quote(wallet, bolt11);
				calls.put('payment', (real, hash) => {
					const record = real(hash) as object | undefined;
					return record && { ...record, assetAmount: left };
				});
				endsAtOnce(wallet, preimage);
				const figures = { amountUnits, feeUnits, totalUnits: String(left) };
				expect(await send(wallet, quoted)).to.include({
					phase: 'paid',
					...figures
				});
				expect(await found(wallet, quoted)).to.include(figures);
				calls.undo();
			}
		});

		it('says that it is on its way when there is no end within ten seconds, and the end when it comes', async () => {
			const wallet = await up();
			const { bolt11, paymentHash, preimage } = invoiceFor(wallet, FACE, 0x41);
			const quoted = await quote(wallet, bolt11);
			const answer = await send(wallet, quoted);
			expect(answer).to.include({ phase: 'sending', totalUnits: '150' });
			expect(await found(wallet, answer)).to.deep.equal({
				...answer,
				preimage: null
			});
			end(wallet, preimage);
			// Nobody asks for it.
			await wallet.until(() => told(wallet, 'payment').length > 1, 'the word');
			expect(told(wallet, 'payment')).to.deep.equal([
				{ assetId: HELD, paymentHash, phase: 'sending' },
				{ assetId: HELD, paymentHash, phase: 'paid' }
			]);
			expect(await found(wallet, answer)).to.include({ phase: 'paid' });
		});

		it('is on its way also for a listener that asks for it in the moment it is told', async () => {
			const wallet = await up();
			const { bolt11, paymentHash, preimage } = invoiceFor(wallet, FACE, 0x41);
			const quoted = await quote(wallet, bolt11);
			const asked: Promise<AssetExtensionSend>[] = [];
			wallet.host.onEvent((name) => {
				if (name === 'assets:payment') asked.push(found(wallet, quoted));
			});
			endsAtOnce(wallet, preimage);
			expect(await send(wallet, quoted)).to.include({ phase: 'paid' });
			expect(
				(await Promise.all(asked)).map(({ phase }) => phase)
			).to.deep.equal(['sending', 'paid']);
			expect(told(wallet, 'payment')).to.deep.equal([
				{ assetId: HELD, paymentHash, phase: 'sending' },
				{ assetId: HELD, paymentHash, phase: 'paid' }
			]);
		});

		it('answers a payment that failed as failed, and the invoice can be tried again', async () => {
			const wallet = await up();
			const { bolt11, preimage } = invoiceFor(wallet, FACE, 0x41);
			const first = await quote(wallet, bolt11);
			endsAtOnce(wallet);
			expect(await send(wallet, first)).to.include({ phase: 'failed' });
			const second = await quote(wallet, bolt11);
			expect(second.quoteId).to.not.equal(first.quoteId);
			const { node } = wallet;
			node.sends.length = 0;
			const answer = await send(wallet, second);
			expect(node.sends).to.have.length(1);
			// The hash alone does not say which try: the newest is answered.
			expect(await found(wallet, answer)).to.include({
				quoteId: second.quoteId
			});
			expect((await history(wallet)).rows.map(({ id }) => id)).to.deep.equal([
				second.quoteId,
				first.quoteId
			]);
			expect(preimage).to.have.length(32);
		});

		it('takes no more than the person agreed to', async () => {
			const wallet = await up();
			const { bolt11, paymentHash } = invoiceFor(wallet, FACE, 0x41);
			const quoted = await quote(wallet, bolt11);
			const changed = { code: 'QUOTE_CHANGED', status: 409 };
			expect(
				await wallet.refused('/send', {
					quoteId: quoted.quoteId,
					maxUnits: '149'
				})
			).to.include(changed);
			// Nothing was begun, so the quote still stands and nothing is found.
			expect(await wallet.refused(lookup(paymentHash))).to.include({
				code: 'NOT_FOUND',
				status: 404
			});
			let most: unknown;
			calls.put('payInvoice', async (_real, params) => {
				most = (params as { maxAssetAmount: bigint }).maxAssetAmount;
				throw new TapError(E.PriceBound, 'the route takes 151 units now');
			});
			expect(
				await wallet.refused('/send', {
					quoteId: quoted.quoteId,
					maxUnits: '150'
				})
			).to.include(changed);
			expect(most).to.equal(150n);
			expect(await found(wallet, quoted)).to.include({
				quoteId: quoted.quoteId,
				phase: 'failed'
			});
			expect(wallet.node.sends).to.deep.equal([]);
		});

		it('starts nothing at the end of the quote or after it, or after a restart', async () => {
			const wallet = await up();
			const { bolt11, paymentHash } = invoiceFor(wallet, FACE, 0x41);
			const quoted = await quote(wallet, bolt11);
			const body = { quoteId: quoted.quoteId, maxUnits: '150' };
			const expired = { code: 'QUOTE_EXPIRED', status: 410 };
			wallet.clock.ms = quoted.expiresAt;
			expect(await wallet.refused('/send', body)).to.include(expired);
			// By the module's clock, also when it goes back.
			wallet.clock.ms = quoted.expiresAt - 1;
			const next = await restarted(wallet);
			expect(await next.refused('/send', body)).to.include(expired);
			expect(await next.refused(lookup(paymentHash))).to.include({
				code: 'NOT_FOUND'
			});
			expect(next.node.sends).to.deep.equal([]);
		});

		it('starts up to the last moment of the quote', async () => {
			const wallet = await up();
			const { bolt11, preimage } = invoiceFor(wallet, FACE, 0x41);
			const quoted = await quote(wallet, bolt11);
			endsAtOnce(wallet, preimage);
			wallet.clock.ms = quoted.expiresAt - 1_000;
			expect(await send(wallet, quoted)).to.include({ phase: 'paid' });
		});

		it('says which of its two values is not one', async () => {
			const wallet = await up();
			const { bolt11 } = invoiceFor(wallet, FACE, 0x41);
			const { quoteId } = await quote(wallet, bolt11);
			for (const [name, value] of [
				['quoteId', undefined],
				['quoteId', 'ab'],
				['maxUnits', undefined],
				['maxUnits', 150],
				['maxUnits', '0'],
				['maxUnits', '1.5']
			] as const) {
				const refused = await wallet.refused('/send', {
					quoteId,
					maxUnits: '150',
					[name]: value
				});
				expect(refused).to.include({ code: 'INVALID_PARAMS' });
				expect(refused.message).to.include(name);
			}
			expect(wallet.node.sends).to.deep.equal([]);
		});
	});

	describe('one payment', () => {
		it('is made of one quote, however often it is asked for: at once, later, and after a restart', async () => {
			const wallet = await up();
			const { bolt11, preimage } = invoiceFor(wallet, FACE, 0x41);
			const quoted = await quote(wallet, bolt11);
			const [first, second] = await Promise.all([
				send(wallet, quoted),
				send(wallet, quoted)
			]);
			expect(first).to.include({ phase: 'sending' });
			expect(second).to.deep.equal(first);
			const next = await restarted(wallet);
			expect(await send(next, quoted)).to.deep.equal(first);
			end(next, preimage);
			const paid = { ...first, phase: 'paid' };
			expect(await send(next, quoted)).to.deep.equal(paid);
			next.clock.ms += DAY;
			expect(await send(next, quoted, { maxUnits: '1' })).to.deep.equal(paid);
			expect(next.node.sends).to.have.length(1);
			expect((await history(next)).rows).to.have.length(1);
		});

		it('is made of one key, whatever quote comes with it', async () => {
			const wallet = await up();
			const { bolt11 } = invoiceFor(wallet, FACE, 0x41);
			const other = invoiceFor(wallet, FACE, 0x42);
			const quoted = await quote(wallet, bolt11);
			const answer = await send(wallet, quoted, {}, 'a key');
			const second = await quote(wallet, other.bolt11);
			expect(await send(wallet, second, {}, 'a key')).to.deep.equal(answer);
			const next = await restarted(wallet);
			expect(await send(next, second, {}, 'a key')).to.deep.equal(answer);
			expect(next.node.sends).to.have.length(1);
			expect(await next.refused(lookup(other.paymentHash))).to.include({
				code: 'NOT_FOUND'
			});
		});

		it('is not repeated once refused: the same quote says how it stands', async () => {
			const wallet = await up();
			const { bolt11 } = invoiceFor(wallet, FACE, 0x41);
			const quoted = await quote(wallet, bolt11);
			wallet.node.answer = 'refuse';
			expect(
				await wallet.refused('/send', {
					quoteId: quoted.quoteId,
					maxUnits: '150'
				})
			).to.include({ code: 'PAYMENT_NOT_SENT' });
			wallet.node.answer = 'take';
			expect(await send(wallet, quoted)).to.include({ phase: 'failed' });
			expect(out(wallet)).to.deep.equal([]);
		});

		/** Refused with the phase, at a quote and at the start of one given before. */
		const inTheWay = async (
			wallet: Wallet,
			bolt11: string,
			earlier: AssetExtensionSendQuote,
			phase: string
		): Promise<void> => {
			const already = { code: 'ALREADY_PAID', status: 409, details: { phase } };
			expect(
				await wallet.refused('/send/quote', { assetId: HELD, request: bolt11 })
			).to.deep.include(already);
			expect(
				await wallet.refused('/send', {
					quoteId: earlier.quoteId,
					maxUnits: '150'
				})
			).to.deep.include(already);
		};

		it('is made of one invoice: the way is shut while it is out, once it is paid, and while nobody can tell', async () => {
			const wallet = await up();
			const { bolt11, preimage } = invoiceFor(wallet, FACE, 0x41);
			const quotes = [];
			for (let i = 0; i < 4; i++) quotes.push(await quote(wallet, bolt11));
			await send(wallet, quotes[0]);
			await inTheWay(wallet, bolt11, quotes[1], 'sending');
			// The engine forgot it without a word of its end.
			const forgotten = { value: true };
			calls.put('payment', (real, hash) => {
				const record = real(hash) as object;
				return forgotten.value
					? { ...record, status: 'pending', engineHasNoRecord: true }
					: record;
			});
			expect(await found(wallet, quotes[0])).to.include({
				phase: 'uncertain'
			});
			await inTheWay(wallet, bolt11, quotes[2], 'uncertain');
			forgotten.value = false;
			end(wallet, preimage);
			expect(await found(wallet, quotes[0])).to.include({ phase: 'paid' });
			await inTheWay(wallet, bolt11, quotes[3], 'paid');
			expect(wallet.node.sends).to.have.length(1);
			expect((await history(wallet)).rows).to.have.length(1);
		});

		it('is on its way for as long as its units can still be taken, also once the daemon has cancelled it', async () => {
			for (const phase of ['paid', 'failed']) {
				const wallet = await up();
				const { bolt11, paymentHash, preimage } = invoiceFor(
					wallet,
					FACE,
					0x41
				);
				const quoted = await quote(wallet, bolt11);
				const other = await quote(wallet, bolt11);
				await send(wallet, quoted);
				cancelled(wallet, quoted);
				expect(await found(wallet, quoted)).to.include({ phase: 'sending' });
				await inTheWay(wallet, bolt11, other, 'sending');
				const next = await restarted(wallet);
				expect(await found(next, quoted)).to.include({ phase: 'sending' });
				end(next, phase === 'paid' ? preimage : undefined);
				expect(await found(next, quoted)).to.include({
					quoteId: quoted.quoteId,
					phase
				});
				expect([
					...told(wallet, 'payment'),
					...told(next, 'payment')
				]).to.deep.equal([
					{ assetId: HELD, paymentHash, phase: 'sending' },
					{ assetId: HELD, paymentHash, phase }
				]);
				expect(next.node.sends).to.have.length(1);
				// What came back can be tried again.
				if (phase === 'paid') continue;
				await send(next, await quote(next, bolt11));
				expect(next.node.sends).to.have.length(2);
			}
		});

		it("is not made of an invoice the daemon's own route has paid, or is paying", async () => {
			const wallet = await up();
			const { bolt11, paymentHash } = invoiceFor(wallet, FACE, 0x41);
			const first = await quote(wallet, bolt11);
			paidByDaemon(wallet, paymentHash, 'PENDING');
			await inTheWay(wallet, bolt11, first, 'sending');
			paidByDaemon(wallet, paymentHash, 'COMPLETED');
			await inTheWay(wallet, bolt11, first, 'paid');
			expect(await wallet.refused(lookup(paymentHash))).to.include({
				code: 'NOT_FOUND'
			});
			// One of its payments that failed is not in the way.
			paidByDaemon(wallet, paymentHash, 'FAILED');
			expect(await send(wallet, first)).to.include({ phase: 'sending' });
		});

		it("has failed where it never reached the engine and the daemon's own route has paid the invoice since", async () => {
			const wallet = await up();
			const { bolt11, paymentHash, preimage } = invoiceFor(wallet, FACE, 0x41);
			const quoted = await quote(wallet, bolt11);
			const other = await quote(wallet, bolt11);
			await send(wallet, quoted);
			wallet.node.payments.delete(paymentHash);
			(wallet.channel.state.htlcs as Map<string, unknown>).clear();
			for (const status of ['PENDING', 'FAILED'] as const) {
				paidByDaemon(wallet, paymentHash, status);
				expect(await found(wallet, quoted)).to.include({ phase: 'uncertain' });
				await inTheWay(wallet, bolt11, other, 'uncertain');
			}
			paidByDaemon(wallet, paymentHash, 'COMPLETED', preimage);
			const failed = {
				phase: 'failed',
				totalUnits: quoted.totalUnits,
				preimage: null
			};
			expect(await found(wallet, quoted)).to.include(failed);
			await inTheWay(wallet, bolt11, other, 'paid');
			const next = await restarted(wallet);
			expect(await found(next, quoted)).to.include(failed);
			expect(
				await next.refused('/send/quote', { assetId: HELD, request: bolt11 })
			).to.include({
				code: 'ALREADY_PAID'
			});
			expect([
				...told(wallet, 'payment'),
				...told(next, 'payment')
			]).to.deep.equal(
				['sending', 'uncertain', 'failed'].map((phase) => ({
					assetId: HELD,
					paymentHash,
					phase
				}))
			);
			expect(next.node.sends).to.have.length(1);
		});

		it('nor of one that is paid while the quote is waited for', async () => {
			const wallet = await up();
			const { bolt11, paymentHash } = invoiceFor(wallet, FACE, 0x41);
			calls.put('quotePayment', async () => {
				paidByDaemon(wallet, paymentHash, 'PENDING');
				throw new TapError(E.AlreadyPaid, 'this wallet is paying it');
			});
			expect(
				await wallet.refused('/send/quote', { assetId: HELD, request: bolt11 })
			).to.deep.include({
				code: 'ALREADY_PAID',
				details: { phase: 'sending' }
			});
		});

		it('nor after the node has forgotten that, by what its database still refuses', async () => {
			const wallet = await up();
			const { bolt11 } = invoiceFor(wallet, FACE, 0x41);
			const quoted = await quote(wallet, bolt11);
			(
				wallet.node as unknown as { sendPaymentToRoute: () => never }
			).sendPaymentToRoute = (): never => {
				throw Object.assign(new Error('the hash was paid before'), {
					code: 'DUPLICATE_PAYMENT'
				});
			};
			expect(
				await wallet.refused('/send', {
					quoteId: quoted.quoteId,
					maxUnits: '150'
				})
			).to.deep.include({ code: 'ALREADY_PAID', details: { phase: 'paid' } });
			expect(await found(wallet, quoted)).to.include({ phase: 'failed' });
		});

		it('goes to the first of two starts for one invoice at the same time', async () => {
			const wallet = await up();
			const { bolt11 } = invoiceFor(wallet, FACE, 0x41);
			const first = await quote(wallet, bolt11);
			const second = await quote(wallet, bolt11);
			const [answer, refused] = await Promise.all([
				send(wallet, first),
				wallet.refused('/send', { quoteId: second.quoteId, maxUnits: '150' })
			]);
			expect(answer).to.include({ phase: 'sending' });
			expect(refused).to.deep.include({
				code: 'ALREADY_PAID',
				details: { phase: 'sending' }
			});
			expect(wallet.node.sends).to.have.length(1);
		});
	});

	describe('a start that is refused', () => {
		for (const [error, code, details] of [
			[E.PeerOffline, 'PEER_UNREACHABLE'],
			[E.ChannelSettling, 'CHANNEL_SETTLING'],
			[E.QuoteExpired, 'QUOTE_EXPIRED'],
			[E.PriceBound, 'QUOTE_CHANGED'],
			[E.InsufficientOutbound, 'INSUFFICIENT_OUTBOUND'],
			[E.CarrierUnfunded, 'CHANNEL_BITCOIN_SHORT'],
			[E.HtlcLimit, 'CHANNEL_PAYMENTS_FULL'],
			[E.HtlcNotAdmitted, 'PAYMENT_NOT_ADMITTED'],
			[E.OutcomesUndelivered, 'OUTCOMES_UNDELIVERED'],
			[E.SpendingLimit, 'SPENDING_LIMIT'],
			[E.ServiceDraining, 'SERVICE_DRAINING'],
			[E.InvoiceExpired, 'INVOICE_EXPIRED'],
			[E.PaymentUnsupported, 'PAYMENT_NOT_SENT'],
			[E.Payment, 'PAYMENT_NOT_SENT'],
			[E.Payment, 'NO_ROUTE', { noRoute: true }]
		] as [E, string, Record<string, unknown>?][])
			it(`has left nothing, is failed, and says ${code} for ${error}`, async () => {
				const wallet = await up();
				const { bolt11 } = invoiceFor(wallet, FACE, 0x41);
				const quoted = await quote(wallet, bolt11);
				calls.put('payInvoice', async () => {
					throw new TapError(error, 'what the peer wrote', { details });
				});
				const refused = await wallet.refused('/send', {
					quoteId: quoted.quoteId,
					maxUnits: '150'
				});
				expect(refused.code).to.equal(code);
				expect(JSON.stringify(refused)).to.not.include('the peer wrote');
				expect(await found(wallet, quoted)).to.include({
					quoteId: quoted.quoteId,
					phase: 'failed',
					preimage: null
				});
				expect(wallet.node.sends).to.deep.equal([]);
				// The invoice can be tried again at once.
				calls.undo();
				expect(await quote(wallet, bolt11)).to.include({ totalUnits: '150' });
			});

		it('is no refusal where the units may have left, whatever was thrown', async () => {
			for (const lose of [
				async (wallet: Wallet): Promise<void> => {
					// The engine took it, and its answer was lost.
					wallet.node.answer = 'lose';
				},
				async (): Promise<void> =>
					calls.put('payInvoice', async (real, params) => {
						await real(params);
						throw new TapError(E.RecordsUnconfirmed, 'not confirmed');
					})
			]) {
				const wallet = await up();
				const { bolt11, preimage } = invoiceFor(wallet, FACE, 0x41);
				const quoted = await quote(wallet, bolt11);
				await lose(wallet);
				expect(await send(wallet, quoted)).to.include({ phase: 'sending' });
				end(wallet, preimage);
				expect(await found(wallet, quoted)).to.include({ phase: 'paid' });
				calls.undo();
			}
		});

		it('is no refusal where the units had left and came back', async () => {
			const wallet = await up();
			const { bolt11 } = invoiceFor(wallet, FACE, 0x41);
			const quoted = await quote(wallet, bolt11);
			calls.put('payInvoice', async (real, params) => {
				await real(params);
				end(wallet);
				throw new TapError(E.Payment, 'it failed on its way');
			});
			expect(await send(wallet, quoted)).to.include({
				quoteId: quoted.quoteId,
				phase: 'failed'
			});
		});

		it('says why, and not how an earlier try of the invoice ended', async () => {
			const wallet = await up();
			const { bolt11 } = invoiceFor(wallet, FACE, 0x41);
			endsAtOnce(wallet);
			await send(wallet, await quote(wallet, bolt11));
			const { quoteId } = await quote(wallet, bolt11);
			calls.put('payInvoice', async () => {
				throw new TapError(E.PeerOffline, 'gone');
			});
			expect(
				await wallet.refused('/send', { quoteId, maxUnits: '150' })
			).to.include({ code: 'PEER_UNREACHABLE' });
		});

		it('is not one while the host cannot be read, and is looked at again', async () => {
			const wallet = await up();
			const { bolt11 } = invoiceFor(wallet, FACE, 0x41);
			const quoted = await quote(wallet, bolt11);
			let broken = false;
			calls.put('payment', (real, hash) => {
				if (broken) throw new Error('the disk');
				return real(hash);
			});
			calls.put('payInvoice', async () => {
				broken = true;
				throw new TapError(E.PeerOffline, 'gone');
			});
			// It did not leave, but nobody could look.
			expect(await send(wallet, quoted)).to.include({ phase: 'sending' });
			broken = false;
			expect(await found(wallet, quoted)).to.include({ phase: 'failed' });
		});
	});

	describe('GET /send', () => {
		it('says that no payment was started only where the rows were read', async () => {
			const wallet = await up();
			const path = lookup('ab'.repeat(32));
			expect(await wallet.refused(path)).to.include({ code: 'NOT_FOUND' });
			for (const query of ['', '?paymentHash=', '?paymentHash=xyz'])
				expect(await wallet.refused(`/send${query}`)).to.include({
					code: 'INVALID_PARAMS'
				});
			// A payment of the daemon's own is none of the module's.
			paidByDaemon(wallet, 'ab'.repeat(32), 'COMPLETED');
			expect(await wallet.refused(path)).to.include({ code: 'NOT_FOUND' });
		});

		it('finds a hash in either case', async () => {
			const wallet = await up();
			const { bolt11, paymentHash } = invoiceFor(wallet, FACE, 0x41);
			await send(wallet, await quote(wallet, bolt11));
			expect(await wallet.get(lookup(paymentHash.toUpperCase()))).to.include({
				paymentHash
			});
		});
	});
});
