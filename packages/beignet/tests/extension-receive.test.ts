import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { TapError } from 'doberge';
import type {
	AssetExtensionHistory,
	AssetExtensionReceive,
	AssetExtensionReceiveQuote
} from '../src/extension';
import { BeignetLightningErrorCode } from '../src/lightning';
import { engineFits, plain, PRIMARY } from './extension-harness';
import {
	again,
	askedFor,
	claimed,
	cutShort,
	DAY,
	HELD,
	invoiceFor,
	offerUnits,
	openWallet,
	payIn,
	realPrimary,
	settle,
	standIns,
	START,
	takeBack,
	told,
	WAITS,
	type Wallet
} from './extension-payments-fixture';
import { GROUP } from './lightning-fakes';
import { single } from './extension-single';

const MINUTES = 60_000;
const HOURS = 60 * MINUTES;
const HEX = /^[0-9a-f]{64}$/;

describe('receiving units, in @doberge/beignet/extension', function () {
	this.timeout(60000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	const calls = standIns();
	let running: Wallet[] = [];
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
	afterEach(async () => {
		calls.undo();
		for (const wallet of running) await wallet.stop();
		running = [];
	});
	const quote = (
		wallet: Wallet,
		amountUnits = '25'
	): Promise<AssetExtensionReceiveQuote> =>
		wallet.post('/receive/quote', { assetId: HELD, amountUnits });
	const receive = (
		wallet: Wallet,
		quoteId: string,
		more: object = {},
		key?: string
	): Promise<AssetExtensionReceive> =>
		wallet.post('/receive', { quoteId, ...more }, key);
	const made = async (wallet: Wallet): Promise<AssetExtensionReceive> =>
		receive(wallet, (await quote(wallet)).quoteId);
	const found = (
		wallet: Wallet,
		{ paymentHash }: { paymentHash: string }
	): Promise<AssetExtensionReceive> =>
		wallet.get(`/receive?paymentHash=${paymentHash}`);
	const history = (wallet: Wallet): Promise<AssetExtensionHistory> =>
		wallet.get(`/history?unit=${HELD}`);
	const phases = (wallet: Wallet): string[] =>
		told(wallet, 'receive').map((data) => (data as { phase: string }).phase);
	/** The daemon stops before the module has written what just happened. */
	const stops = ({ life }: Wallet): void => {
		life.over = true;
	};

	describe('POST /receive/quote', () => {
		it('answers for exactly the units asked for, and says what the invoice asks for in bitcoin', async () => {
			const wallet = await up();
			const { quoteId, ...answer } = await quote(wallet);
			expect(quoteId).to.match(HEX);
			expect(answer).to.deep.equal({
				assetId: HELD,
				amountUnits: '25',
				openingFeeUnits: '0',
				netUnits: '25',
				invoiceSats: 250,
				opensChannel: false,
				expiresAt: START + 10 * MINUTES,
				now: START
			});
			// Three units for a sat: the invoice asks for a part of one, too.
			wallet.primary.rate = { coefficient: 300_000_000n, scale: 0 };
			expect(await quote(wallet)).to.include({
				amountUnits: '25',
				netUnits: '25',
				invoiceSats: 8
			});
		});

		it('works for an asset of a group too', async () => {
			const wallet = await up({ channel: { group: GROUP } });
			expect(await quote(wallet)).to.include({ amountUnits: '25' });
		});

		it('refuses where no quote can name exactly those units', async () => {
			const wallet = await up();
			// 25 units are worth 3 millisatoshis, and those 21 units.
			wallet.primary.rate = { coefficient: 7n * 10n ** 11n, scale: 0 };
			const ask = { assetId: HELD, amountUnits: '25' };
			const coarse = { code: 'RATE_TOO_COARSE', status: 409 };
			expect(await wallet.refused('/receive/quote', ask)).to.include(coarse);
			// They are worth less than one.
			wallet.primary.rate = { coefficient: 26n * 10n ** 11n, scale: 0 };
			expect(await wallet.refused('/receive/quote', ask)).to.include(coarse);
			wallet.primary.rate = { coefficient: 10_000_000n, scale: 0 };
			calls.put('quoteInvoice', async (real, params) => ({
				...((await real(params)) as object),
				assetAmount: 24n
			}));
			expect(await wallet.refused('/receive/quote', ask)).to.include(coarse);
		});

		it('says why there is none, and asks nobody where the wallet knows it itself', async () => {
			for (const [code, given, body] of [
				['NO_CHANNEL', { channel: null }],
				['PEER_UNREACHABLE', { online: false }],
				[
					'CHANNEL_SETTLING',
					{ channel: { info: { state: 'AWAITING_REESTABLISH' } } }
				],
				['CHANNEL_CLOSING', { channel: { info: { state: 'SHUTTING_DOWN' } } }],
				[
					'PEER_CHANNEL_BITCOIN_SHORT',
					{ channel: { msat: [10_000_000n, 1_000n] } }
				],
				['INSUFFICIENT_INBOUND', { channel: { units: [1000n, 0n] } }],
				['INSUFFICIENT_INBOUND', {}, { amountUnits: '401' }],
				['NO_CHANNEL', {}, { assetId: 'c3'.repeat(32) }]
			] as [string, Parameters<typeof openWallet>[0], object?][]) {
				const wallet = await up(given);
				const { receive: now } = await single(wallet);
				// What stops every receive, /state says too.
				if (!body) expect(now.reason).to.equal(code);
				expect(
					await wallet.refused('/receive/quote', {
						assetId: HELD,
						amountUnits: '25',
						...body
					})
				).to.include({ code });
				expect(askedFor(wallet)).to.deep.equal([]);
			}
		});

		it('is not for a wallet that holds bitcoin', async () => {
			const wallet = await up({ channel: null });
			plain(wallet, 5);
			expect(
				await wallet.refused('/receive/quote', {
					assetId: HELD,
					amountUnits: '25'
				})
			).to.include({ code: 'NO_CHANNEL', status: 409 });
		});

		it('says that the primary gives no price, or does not answer in time', async () => {
			const wallet = await up();
			const ask = { assetId: HELD, amountUnits: '25' };
			delete wallet.primary.rate;
			expect(await wallet.refused('/receive/quote', ask)).to.include({
				code: 'PEER_GAVE_NO_PRICE',
				status: 502
			});
			wallet.primary.silent = true;
			const undo = cutShort(WAITS.quote);
			try {
				expect(await wallet.refused('/receive/quote', ask)).to.include({
					code: 'PEER_UNREACHABLE',
					status: 502
				});
			} finally {
				undo();
			}
		});

		it('says what a primary of this package refuses: too little at its price, and units it holds for the quotes and invoices before', async () => {
			const wallet = await up();
			const primary = realPrimary(wallet, 400n);
			try {
				const refused = (amountUnits: string): ReturnType<Wallet['refused']> =>
					wallet.refused('/receive/quote', { assetId: HELD, amountUnits });
				// A payer who rounds down would send none.
				expect(await refused('1')).to.include({
					code: 'RATE_TOO_COARSE',
					status: 409
				});
				// Of 400 units an invoice holds 200, and a quote nobody uses 150.
				await receive(wallet, (await quote(wallet, '200')).quoteId);
				await quote(wallet, '150');
				expect(await refused('51')).to.include({
					code: 'INSUFFICIENT_INBOUND',
					status: 409
				});
				expect(await quote(wallet, '50')).to.include({ amountUnits: '50' });
				wallet.clock.ms += 10 * MINUTES;
				expect(await quote(wallet, '400')).to.include({ amountUnits: '400' });
			} finally {
				primary.close();
			}
		});

		it('says when the primary pays out no more of so many units today, and when never so many', async () => {
			const wallet = await up();
			const primary = realPrimary(wallet, 4_000n, {
				maxUnitsOut: 100n,
				startOfDay: { out: 300n, in: 0n }
			});
			try {
				const refused = (amountUnits: string): ReturnType<Wallet['refused']> =>
					wallet.refused('/receive/quote', { assetId: HELD, amountUnits });
				const never = await refused('301');
				expect(never).to.include({ code: 'PRIMARY_LIMIT', status: 409 });
				expect(never.details).to.equal(undefined);
				for (const [now, retryAt] of [
					// START is 08:00 of a day by UTC.
					[START, START + 16 * HOURS],
					// The day of a primary may last a little longer.
					[START + 16 * HOURS + 59_999, START + 16 * HOURS],
					[START + 16 * HOURS + 60_000, START + 40 * HOURS]
				]) {
					wallet.clock.ms = now;
					const today = await refused('300');
					expect(today).to.include({
						code: 'PRIMARY_DAILY_LIMIT',
						status: 409
					});
					expect(today.details).to.deep.equal({ retryAt, now });
				}
				expect(await quote(wallet, '100')).to.include({ amountUnits: '100' });
				// That one is in the way, for minutes.
				expect(await refused('100')).to.include({ code: 'PEER_GAVE_NO_PRICE' });
			} finally {
				primary.close();
			}
		});

		it('heeds four words of a refusal, and says none of what a primary writes', async () => {
			const wallet = await up();
			for (const [says, code] of [
				['rate-too-coarse', 'RATE_TOO_COARSE'],
				['channel-short', 'INSUFFICIENT_INBOUND'],
				['primary-short', 'PRIMARY_LIMIT'],
				['daily-limit', 'PRIMARY_DAILY_LIMIT'],
				...[
					'Quote is unavailable',
					'no-price',
					'live-quote',
					'below-reserve',
					'channel-short: 5 units',
					'Rate-too-coarse',
					'constructor',
					''
				].map((other) => [other, 'PEER_GAVE_NO_PRICE'])
			]) {
				wallet.primary.refuses = says;
				const refused = await wallet.refused('/receive/quote', {
					assetId: HELD,
					amountUnits: '25'
				});
				expect(refused, says).to.include({ code });
				if (says) expect(JSON.stringify(refused)).to.not.include(says);
			}
		});

		it('takes an asset ID and units of 64 bits, as text, and says which of them is wrong', async () => {
			const wallet = await up();
			for (const [name, code, values] of [
				[
					'assetId',
					'ASSET_UNKNOWN',
					[undefined, null, 5, '', 'c3', `${HELD}00`, 'zz'.repeat(32)]
				],
				[
					'amountUnits',
					'INVALID_PARAMS',
					[
						undefined,
						null,
						25,
						'',
						'0',
						'-1',
						'+1',
						'1.5',
						'025',
						'1e3',
						' 5',
						String(2n ** 64n)
					]
				]
			] as const)
				for (const value of values) {
					const refused = await wallet.refused('/receive/quote', {
						assetId: HELD,
						amountUnits: '25',
						[name]: value
					});
					expect(refused, `${name} ${String(value)}`).to.include({
						code,
						status: 400
					});
					if (code === 'INVALID_PARAMS')
						expect(refused.message).to.include(name);
				}
			// What does fit in 64 bits is only more than the channel can take.
			expect(
				await wallet.refused('/receive/quote', {
					assetId: HELD.toUpperCase(),
					amountUnits: String(2n ** 64n - 1n)
				})
			).to.include({ code: 'INSUFFICIENT_INBOUND' });
		});
	});

	describe('POST /receive', () => {
		it("makes the quote's invoice, in the wallet's own words", async () => {
			const wallet = await up();
			const { quoteId, expiresAt } = await quote(wallet);
			const answer = await receive(wallet, quoteId, {
				description: 'Two caf\u{e9}s, \u{1f9c3}'
			});
			const { paymentHash, bolt11 } = answer;
			expect(answer).to.deep.equal({
				quoteId,
				paymentHash,
				phase: 'waiting',
				assetId: HELD,
				amountUnits: '25',
				receivedUnits: '0',
				bolt11,
				expiresAt,
				now: START
			});
			const invoice = native.invoice.decode(bolt11);
			expect(invoice.paymentHash.toString('hex')).to.equal(paymentHash);
			expect(invoice.amountMsat).to.equal(250_000n);
			expect(invoice.description).to.equal('Two caf\u{e9}s, \u{1f9c3}');
			wallet.clock.ms += 3_000;
			expect(await found(wallet, answer)).to.deep.equal({
				...answer,
				now: START + 3_000
			});
			expect(told(wallet, 'receive')).to.deep.equal([
				{ assetId: HELD, paymentHash, phase: 'waiting' }
			]);
		});

		it('leaves out words nobody gave, and refuses those an invoice cannot hold', async () => {
			const wallet = await up();
			const { bolt11 } = await made(wallet);
			expect(native.invoice.decode(bolt11).description || '').to.equal('');
			const { quoteId } = await quote(wallet);
			for (const description of [
				5,
				null,
				'\u{e9}'.repeat(320),
				'a\u{0}b',
				'a\u{202e}b',
				'a\u{2028}b'
			]) {
				const refused = await wallet.refused('/receive', {
					quoteId,
					description
				});
				expect(refused).to.include({ code: 'INVALID_PARAMS' });
				expect(refused.message).to.include('description');
			}
			// None of them used up the quote.
			const longest = 'x'.repeat(639);
			const answer = await receive(wallet, quoteId, { description: longest });
			expect(native.invoice.decode(answer.bolt11).description).to.equal(
				longest
			);
		});

		it('answers the same invoice however often it is asked, at once or after a restart', async () => {
			const wallet = await up();
			const { quoteId } = await quote(wallet);
			const [first, second] = await Promise.all([
				receive(wallet, quoteId),
				receive(wallet, quoteId, { description: 'other words' })
			]);
			expect(second).to.deep.equal(first);
			expect(await receive(wallet, quoteId)).to.deep.equal(first);
			const next = await restarted(wallet);
			expect(await receive(next, quoteId)).to.deep.equal(first);
			expect(next.node.invoiceCalls).to.have.length(1);
			expect((await history(next)).rows).to.have.length(1);
		});

		it('answers by the key of the request too, whatever quote comes with it', async () => {
			const wallet = await up();
			const { quoteId } = await quote(wallet);
			const answer = await receive(wallet, quoteId, {}, 'a key');
			const other = await quote(wallet);
			const next = await restarted(wallet);
			for (const at of [other.quoteId, quoteId])
				expect(await receive(next, at, {}, 'a key')).to.deep.equal(answer);
			expect(next.node.invoiceCalls).to.have.length(1);
		});

		it('takes no quote that has run out, was never given, or was given before a restart', async () => {
			const wallet = await up();
			const { quoteId, expiresAt } = await quote(wallet);
			const expired = { code: 'QUOTE_EXPIRED', status: 410 };
			wallet.clock.ms = expiresAt;
			expect(await wallet.refused('/receive', { quoteId })).to.include(expired);
			expect(
				await wallet.refused('/receive', { quoteId: 'ab'.repeat(32) })
			).to.include(expired);
			const { quoteId: later } = await quote(wallet);
			const next = await restarted(wallet);
			expect(await next.refused('/receive', { quoteId: later })).to.include(
				expired
			);
			expect(next.node.invoiceCalls).to.have.length(0);
			expect(await next.refused('/receive', { quoteId: 'ab' })).to.include({
				code: 'INVALID_PARAMS'
			});
		});

		it('keeps the quote while the primary is away', async () => {
			const wallet = await up();
			const { quoteId } = await quote(wallet);
			wallet.node.peers.length = 0;
			expect(await wallet.refused('/receive', { quoteId })).to.include({
				code: 'PEER_UNREACHABLE'
			});
			wallet.node.peers.push({ pubkey: PRIMARY, remoteInit: {} } as never);
			expect(await receive(wallet, quoteId)).to.include({ phase: 'waiting' });
		});

		it('says that the wallet failed, not that a payment did, where the host cannot make the invoice', async () => {
			const wallet = await up();
			const { quoteId } = await quote(wallet);
			calls.put('createInvoice', async () => {
				throw new TapError(BeignetLightningErrorCode.Payment, 'it was not');
			});
			expect(await wallet.refused('/receive', { quoteId })).to.include({
				code: 'WALLET_ERROR'
			});
			expect(wallet.log.filter(({ level }) => level === 'warn')).to.have.length(
				1
			);
		});

		it('leaves no invoice that anybody has seen where the daemon stops, at any write', async () => {
			const first = await up();
			const at = first.life.commits;
			const { quoteId } = await quote(first);
			const quoted = first.life.commits - at;
			await receive(first, quoteId);
			const writes = first.life.commits - at - quoted;
			expect(writes).to.be.greaterThan(1);
			for (let n = 1; n <= writes; n++) {
				const wallet = await up();
				const { quoteId: id } = await quote(wallet);
				wallet.life.endsAfter = wallet.life.commits + n;
				const answer = await receive(wallet, id).catch(() => undefined);
				const next = await restarted(wallet);
				const { rows } = await history(next);
				// Whoever has an invoice finds it, and it is the only one.
				expect(rows).to.have.length(n === writes ? 1 : 0);
				if (answer) expect(await found(next, answer)).to.deep.equal(answer);
				else
					expect(await next.refused('/receive', { quoteId: id })).to.include({
						code: 'QUOTE_EXPIRED'
					});
				expect(await made(next)).to.include({ phase: 'waiting' });
			}
		});
	});

	describe('what comes of it', () => {
		it('is paid with the units that came, and is told once, without a figure', async () => {
			const wallet = await up();
			const asked = await made(wallet);
			payIn(wallet, asked, 25n);
			await wallet.until(() => phases(wallet).length > 1, 'the word of it');
			expect(await found(wallet, asked)).to.deep.equal({
				...asked,
				phase: 'paid',
				receivedUnits: '25'
			});
			wallet.node.emit('block:processed', 121);
			await new Promise((resolve) => setTimeout(resolve, 40));
			expect(told(wallet, 'receive')).to.deep.equal([
				{ assetId: HELD, paymentHash: asked.paymentHash, phase: 'waiting' },
				{ assetId: HELD, paymentHash: asked.paymentHash, phase: 'paid' }
			]);
			const [row] = (await history(wallet)).rows;
			expect(row).to.include({ phase: 'paid', units: '25' });
		});

		it('is taken in later where it cannot be when the host tells it, and that is logged', async () => {
			const wallet = await up();
			const asked = await made(wallet);
			calls.put('invoice' as never, () => {
				throw new Error('a row that does not read');
			});
			payIn(wallet, asked, 25n);
			await wallet.until(
				() => wallet.log.some(({ level }) => level === 'warn'),
				'the word of it'
			);
			expect(phases(wallet)).to.deep.equal(['waiting']);
			calls.undo();
			wallet.node.emit('block:processed', 121);
			await wallet.until(() => phases(wallet).length > 1, 'the end');
			expect(phases(wallet)).to.deep.equal(['waiting', 'paid']);
		});

		it('says what came so far of a payment in parts, and tells each', async () => {
			const wallet = await up();
			const asked = await made(wallet);
			const [first, second] = offerUnits(wallet, asked, [12n, 13n]);
			claimed(wallet, asked);
			expect(await found(wallet, asked)).to.include({
				phase: 'waiting',
				receivedUnits: '0'
			});
			settle(wallet, asked, first, 12n);
			expect(await found(wallet, asked)).to.include({
				phase: 'paid',
				amountUnits: '25',
				receivedUnits: '12'
			});
			settle(wallet, asked, second, 13n);
			expect(await found(wallet, asked)).to.include({
				phase: 'paid',
				receivedUnits: '25'
			});
			expect(phases(wallet)).to.deep.equal(['waiting', 'paid', 'paid']);
		});

		it('waits until the units are counted, and then says those that came, not those asked for', async () => {
			const wallet = await up();
			const asked = await made(wallet);
			let receivedAssetAmount = 0n;
			calls.put('invoice' as never, () => ({
				status: 'paid',
				receivedAssetAmount
			}));
			for (const [phase, receivedUnits, units] of [
				['waiting', '0', '25'],
				['paid', '26', '26']
			]) {
				expect(await found(wallet, asked)).to.include({
					phase,
					amountUnits: '25',
					receivedUnits
				});
				expect((await history(wallet)).rows[0]).to.include({ phase, units });
				receivedAssetAmount = 26n;
			}
			expect(phases(wallet)).to.deep.equal(['waiting', 'paid']);
		});

		it('waits while the node calls it paid and its units can still go back, also for days and over a restart, and is then what became of them', async () => {
			for (const [phase, units, came] of [
				['paid', '25', '25'],
				['lost', '25', '0']
			]) {
				const wallet = await up();
				const asked = await made(wallet);
				const [htlc] = offerUnits(wallet, asked, [25n]);
				claimed(wallet, asked);
				const waits = async (at: Wallet): Promise<void> => {
					const { ms: now } = at.clock;
					expect(await found(at, asked)).to.deep.equal({ ...asked, now });
					const [row] = (await history(at)).rows;
					expect(row).to.include({ phase: 'waiting', units: '25' });
				};
				await waits(wallet);
				wallet.clock.ms += 3 * DAY;
				await waits(wallet);
				const next = await restarted(wallet);
				await waits(next);
				(phase === 'paid' ? settle : takeBack)(next, asked, htlc, 25n);
				expect(await found(next, asked)).to.deep.equal({
					...asked,
					phase,
					receivedUnits: came,
					now: next.clock.ms
				});
				expect((await history(next)).rows[0]).to.include({ phase, units });
				expect([...phases(wallet), ...phases(next)]).to.deep.equal([
					'waiting',
					phase
				]);
			}
		});

		it('is expired by the clock alone, and not while a payment that came in before is held', async () => {
			const wallet = await up();
			const asked = await made(wallet);
			const alone = await made(wallet);
			const [htlc] = offerUnits(wallet, asked, [25n]);
			wallet.clock.ms = asked.expiresAt - 1;
			expect(await found(wallet, alone)).to.include({ phase: 'waiting' });
			wallet.clock.ms = asked.expiresAt;
			expect(await found(wallet, alone)).to.include({
				phase: 'expired',
				receivedUnits: '0'
			});
			expect(await found(wallet, asked)).to.include({
				phase: 'waiting',
				receivedUnits: '0'
			});
			settle(wallet, asked, htlc, 25n);
			expect(await found(wallet, asked)).to.include({
				phase: 'paid',
				receivedUnits: '25'
			});
			expect(phases(wallet)).to.deep.equal([
				'waiting',
				'waiting',
				'expired',
				'paid'
			]);
		});

		it('is lost for good once the payer took it back on the chain, and says what had come', async () => {
			const wallet = await up();
			const asked = await made(wallet);
			const [htlc] = payIn(wallet, asked, 25n);
			expect(await found(wallet, asked)).to.include({ phase: 'paid' });
			takeBack(wallet, asked, htlc, 25n);
			const lost = { ...asked, phase: 'lost', receivedUnits: '0' };
			expect(await found(wallet, asked)).to.deep.equal(lost);
			expect(phases(wallet)).to.deep.equal(['waiting', 'paid', 'lost']);
			expect((await history(wallet)).rows[0]).to.include({
				phase: 'lost',
				units: '25'
			});
			// Whatever is said of it later.
			calls.put('invoice' as never, () => ({
				status: 'paid',
				receivedAssetAmount: 25n
			}));
			expect(await found(wallet, asked)).to.deep.equal(lost);
			const next = await restarted(wallet);
			expect(await found(next, asked)).to.deep.equal(lost);
		});

		it('says fewer units, and is still paid, once a part of it was taken back', async () => {
			const wallet = await up();
			const asked = await made(wallet);
			let receivedAssetAmount = 25n;
			calls.put('invoice' as never, () => ({
				status: 'paid',
				receivedAssetAmount
			}));
			expect(await found(wallet, asked)).to.include({ receivedUnits: '25' });
			receivedAssetAmount = 13n;
			expect(await found(wallet, asked)).to.include({
				phase: 'paid',
				amountUnits: '25',
				receivedUnits: '13'
			});
			expect((await history(wallet)).rows[0]).to.include({ units: '13' });
			expect(phases(wallet)).to.deep.equal(['waiting', 'paid', 'paid']);
		});

		it('is not lost while another part of it is still held, which can come', async () => {
			for (const comes of [true, false]) {
				const wallet = await up();
				const asked = await made(wallet);
				const [first, second] = offerUnits(wallet, asked, [12n, 13n]);
				settle(wallet, asked, first, 12n);
				takeBack(wallet, asked, first, 12n, false);
				expect(await found(wallet, asked)).to.include({
					phase: 'waiting',
					receivedUnits: '0'
				});
				expect((await history(wallet)).rows[0]).to.include({
					phase: 'waiting',
					units: '25'
				});
				if (comes) settle(wallet, asked, second, 13n);
				else takeBack(wallet, asked, second, 13n);
				const phase = comes ? 'paid' : 'lost';
				expect(await found(wallet, asked)).to.include({
					phase,
					receivedUnits: comes ? '13' : '0'
				});
				// Of a lost one, what it asked for.
				expect((await history(wallet)).rows[0]).to.include({
					phase,
					units: comes ? '13' : '25'
				});
				expect(phases(wallet).filter((each) => each === 'lost')).to.have.length(
					comes ? 0 : 1
				);
			}
		});

		it('is not lost while the end of another part is only half on record, which the wallet is told again', async () => {
			const wallet = await up();
			const asked = await made(wallet);
			const [first, second] = offerUnits(wallet, asked, [12n, 13n]);
			settle(wallet, asked, first, 12n);
			takeBack(wallet, asked, first, 12n, false);
			// The daemon stops between the two things the host writes of an end.
			wallet.life.endsAfter = wallet.life.commits + 1;
			expect(() => settle(wallet, asked, second, 13n)).to.throw();
			// It starts again after the quote has ended, which is kept for the end.
			wallet.clock.ms += 11 * MINUTES;
			const next = await restarted(wallet);
			for (const toldAgain of [false, true]) {
				if (toldAgain) settle(next, asked, second, 13n);
				expect(await found(next, asked)).to.include({
					phase: 'paid',
					receivedUnits: '13'
				});
			}
		});

		for (const [name, days] of [
			['at the next start', 0],
			[
				'by a wallet that was off for days, whose host has dropped the invoice',
				3
			]
		] as const)
			it(`is found ${name}, and told then`, async () => {
				for (const [phase, units, came] of [
					['paid', '25', '25'],
					['lost', '25', '0'],
					['expired', '25', '0']
				]) {
					const wallet = await up();
					const asked = await made(wallet);
					if (phase !== 'expired') {
						const [htlc] = payIn(wallet, asked, 25n);
						if (phase === 'lost') takeBack(wallet, asked, htlc, 25n);
					}
					stops(wallet);
					wallet.clock.ms += days * DAY + 11 * MINUTES;
					const next = await restarted(wallet);
					await next.until(() => phases(next).length > 0, phase);
					expect(phases(next)).to.deep.equal([phase]);
					expect(await found(next, asked)).to.deep.equal({
						...asked,
						phase,
						receivedUnits: came,
						now: next.clock.ms
					});
					expect((await history(next)).rows[0]).to.include({ phase, units });
				}
			});

		it('has a request look at what is still open and at the one asked for, however many have ended', async () => {
			const wallet = await up();
			const ended = await made(wallet);
			payIn(wallet, ended, 25n);
			await found(wallet, ended);
			const open = await made(wallet);
			const looked: string[] = [];
			calls.put('invoice' as never, (real, paymentHash: Buffer) => {
				looked.push(paymentHash.toString('hex'));
				return real(paymentHash);
			});
			await history(wallet);
			expect(looked.splice(0)).to.deep.equal([open.paymentHash]);
			await found(wallet, ended);
			expect(looked).to.deep.equal([open.paymentHash, ended.paymentHash]);
		});

		it('is paid with the units asked for where the host has dropped the invoice and never counted them', async () => {
			const wallet = await up();
			const asked = await made(wallet);
			calls.put('invoice' as never, () => ({
				status: 'paid',
				receivedAssetAmount: 0n,
				dropped: true
			}));
			expect(await found(wallet, asked)).to.include({
				phase: 'paid',
				receivedUnits: '25'
			});
		});

		it('stays as it was once the host has nothing more to say of it', async () => {
			const wallet = await up();
			const asked = await made(wallet);
			payIn(wallet, asked, 25n);
			await found(wallet, asked);
			calls.put('invoice' as never, () => undefined);
			expect(await found(wallet, asked)).to.include({ phase: 'paid' });
			wallet.clock.ms += 30 * DAY;
			const next = await restarted(wallet);
			expect(await found(next, asked)).to.include({ phase: 'paid' });
		});
	});

	describe('GET /receive', () => {
		it('knows the invoices this module made, and no other hash', async () => {
			const wallet = await up();
			await made(wallet);
			for (const paymentHash of [
				'ab'.repeat(32),
				invoiceFor(wallet, 1_000n, 0x41).paymentHash
			])
				expect(
					await wallet.refused(`/receive?paymentHash=${paymentHash}`)
				).to.include({ code: 'NOT_FOUND', status: 404 });
			for (const query of ['', '?paymentHash=', '?paymentHash=ab'])
				expect(await wallet.refused(`/receive${query}`)).to.include({
					code: 'INVALID_PARAMS'
				});
		});
	});
});
