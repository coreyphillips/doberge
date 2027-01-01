import * as native from 'beignet/lightning';
import { expect } from 'chai';
import {
	ASSET_EXTENSION_CODES,
	type AssetExtensionSwitch,
	type AssetExtensionSwitchCheck
} from '../src/extension';
import { SWITCH_CODES } from '../src/extension-codes';
import {
	ASSET_CONVERSION_REASONS,
	BeignetLightningErrorCode
} from '../src/lightning';
import { DualConversionHost } from '../src/lightning-dual-conversion';
import { AssetLightningService } from '../src/lightning-service';
import {
	allRows,
	engineFits,
	plain,
	PRIMARY,
	switchPath,
	unnamed,
	viewOf,
	wayTo
} from './extension-harness';
import {
	again,
	ASSET,
	cutShort,
	DAY,
	FEE_SATS,
	gate,
	holdsNow,
	LISTED,
	openWallet,
	OTHER,
	pass,
	pathOf,
	PEER_TEXT,
	quote,
	standInHosts,
	START,
	start,
	status,
	takenOver,
	told,
	TXID,
	WAITS,
	type Attempt,
	type Wallet
} from './extension-switch-fixture';
import { single } from './extension-single';

const NO_QUOTE = { quoteId: 'f'.repeat(64) };
const STRANGER = '02' + 'ab'.repeat(32);

describe('the switch of @doberge/beignet/extension', function () {
	this.timeout(60000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	let running: Wallet[] = [];
	const undo: (() => void)[] = [];
	const up = async (
		given: Parameters<typeof openWallet>[0] = {}
	): Promise<Wallet> => {
		const wallet = await openWallet(given);
		running.push(wallet);
		return wallet;
	};
	const restarted = async (
		...given: Parameters<typeof again>
	): Promise<Wallet> => {
		const next = await again(...given);
		running.push(next);
		return next;
	};
	beforeEach(() => {
		undo.push(standInHosts());
	});
	afterEach(async () => {
		for (const wallet of running) await wallet.stop();
		running = [];
		for (const back of undo.splice(0).reverse()) back();
	});

	/** Without the channel that it names: in most tests there is only the one. */
	const check = async (
		wallet: Wallet,
		to: string
	): Promise<Omit<AssetExtensionSwitchCheck, 'channelId'>> => {
		const { channelId: _, ...answer } =
			await wallet.get<AssetExtensionSwitchCheck>(switchPath(to));
		return answer;
	};
	/** A switch whose start the host has taken up. */
	const begun = async (
		wallet: Wallet,
		to = ASSET
	): Promise<AssetExtensionSwitch & { quoteId: string }> => {
		const { quoteId } = await quote(wallet, to);
		return { ...(await start(wallet, { quoteId })), quoteId };
	};
	const warned = ({ log }: Wallet): string[] =>
		log.filter(({ level }) => level === 'warn').map(({ message }) => message);
	const phases = (wallet: Wallet): unknown[] =>
		told(wallet).map((data) => (data as { phase: string }).phase);
	/** The channel is closed by force. */
	const closes = ({ channel, node }: Wallet): void => {
		channel.state = 'FORCE_CLOSED';
		Object.assign(node.channels[0]?.info ?? {}, { state: 'FORCE_CLOSED' });
	};
	const NO = {
		mostSats: null,
		givesAbout: null,
		needs: null,
		retryAt: null,
		now: null,
		warnings: []
	};
	/** To an asset, what the channel has above all that it keeps. */
	const ABOUT = { ...NO, givesAbout: { sats: 581_002 } };

	describe('GET /switch', () => {
		it('says that the channel can switch, and asks the primary for nothing', async () => {
			for (const [holds, to, target] of [
				['bitcoin', ASSET, ASSET],
				['asset', 'bitcoin', 'to-bitcoin']
			] as const) {
				const wallet = await up({ holds });
				expect(await check(wallet, to)).to.deep.equal({
					can: true,
					reason: null,
					...(to === ASSET ? ABOUT : NO)
				});
				expect(wallet.standIn.checks).to.deep.equal([target]);
				expect(wallet.standIn.asks).to.deep.equal([]);
			}
		});

		it('says why not, for every reason of the host, and what is missing on which side', async () => {
			const wallet = await up();
			for (const reason of ASSET_CONVERSION_REASONS) {
				wallet.standIn.no = { reason };
				const answer = await check(wallet, ASSET);
				expect(answer).to.deep.equal({
					can: false,
					reason: SWITCH_CODES[reason],
					...ABOUT
				});
				expect(ASSET_EXTENSION_CODES).to.have.property(answer.reason!);
			}
			for (const [side, whose] of [
				['local', 'wallet'],
				['peer', 'primary']
			] as const) {
				wallet.standIn.no = {
					reason: 'below-reserve',
					needs: { side, satoshis: 1_234n }
				};
				expect(await check(wallet, ASSET)).to.deep.equal({
					can: false,
					reason: 'SWITCH_BELOW_RESERVE',
					...ABOUT,
					needs: { side: whose, sats: 1_234 }
				});
			}
		});

		it('says why there is no channel to switch', async () => {
			const why = async (wallet: Wallet): Promise<unknown> => {
				const { reason } = await check(wallet, ASSET);
				expect(wallet.standIn.checks).to.deep.equal([]);
				// A quote needs the same channel.
				expect(await wallet.refused('/switch/quote', wayTo(ASSET))).to.include({
					code: reason
				});
				return reason;
			};
			const wallet = await up();
			wallet.channel.state = 'SHUTTING_DOWN';
			expect(await why(wallet)).to.equal('CHANNEL_CLOSING');
			wallet.channel.state = 'CLOSED';
			expect(await why(wallet)).to.equal('NO_CHANNEL');
			const alone = await up({ options: { primaryPeer: undefined } });
			expect(await why(alone)).to.equal('NO_PRIMARY');
		});

		it('takes no word for what is neither an asset nor bitcoin, nor for a way that is none', async () => {
			const wallet = await up();
			for (const query of [
				'',
				'?from=bitcoin',
				'?from=bitcoin&to=',
				'?from=bitcoin&to=Bitcoin',
				`?from=bitcoin&to=${ASSET}00`,
				`?to=${ASSET}`
			])
				expect(await wallet.refused(`/switch${query}`), query).to.include({
					code: 'ASSET_UNKNOWN',
					status: 400
				});
			for (const to of [undefined, 1, { to: ASSET }])
				expect(
					await wallet.refused('/switch/quote', { from: 'bitcoin', to })
				).to.include({ code: 'ASSET_UNKNOWN' });
			for (const [from, to] of [
				['bitcoin', 'bitcoin'],
				[ASSET, OTHER]
			]) {
				const none = { code: 'INVALID_PARAMS', status: 400 };
				expect(
					await wallet.refused(`/switch?from=${from}&to=${to}`)
				).to.include(none);
				expect(await wallet.refused('/switch/quote', { from, to })).to.include(
					none
				);
			}
			// In whatever case it is written.
			expect(await check(wallet, ASSET.toUpperCase())).to.include({
				can: true
			});
		});

		it('says that it is busy when the host takes longer than three seconds', async () => {
			undo.push(cutShort(WAITS.check));
			const wallet = await up();
			const { waits, open } = gate();
			wallet.standIn.waits.check = waits;
			expect(await check(wallet, ASSET)).to.deep.equal({
				can: false,
				reason: 'SWITCH_BUSY',
				...ABOUT
			});
			open();
		});
	});

	describe('its warning', () => {
		it('counts the bitcoin invoices that nobody has paid, before a switch to an asset', async () => {
			const wallet = await up();
			const { node, clock } = wallet;
			const { PENDING, COMPLETED } = native.node.PaymentStatus;
			const now = clock.ms / 1000;
			const invoice = (
				seed: number,
				payment: object | undefined,
				more: object = {}
			): object => {
				const paymentHash = Buffer.alloc(32, seed);
				if (payment)
					node.payments.set(paymentHash.toString('hex'), {
						paymentHash,
						direction: native.node.PaymentDirection.INCOMING,
						status: PENDING,
						...payment
					});
				return {
					paymentHash: paymentHash.toString('hex'),
					bolt11: 'lnbcrt1',
					createdAt: now - 60,
					expiry: 3_600,
					...more
				};
			};
			const invoices = [
				invoice(1, {}),
				invoice(2, {}),
				invoice(3, { status: COMPLETED }),
				// The engine forgets the payment a day after its end.
				invoice(4, undefined),
				invoice(5, {}, { expiry: 60 }),
				invoice(6, {}, { cancelledAt: clock.ms }),
				invoice(7, {}, { bolt12: true })
			];
			node.listInvoices = (): unknown[] => invoices;
			// One of the host's own, in units.
			const { invoices: units } = AssetLightningService.prototype;
			undo.push(() => {
				AssetLightningService.prototype.invoices = units;
			});
			AssetLightningService.prototype.invoices = (): never[] =>
				[
					{
						paymentHash: Buffer.alloc(32, 2),
						status: 'open',
						assetId: Buffer.from(ASSET, 'hex')
					}
				] as never[];
			const warnings = [{ code: 'UNPAID_INVOICES', count: 1 }];
			expect(await check(wallet, ASSET)).to.deep.equal({
				can: true,
				reason: null,
				...ABOUT,
				warnings
			});
			expect((await quote(wallet, ASSET)).warnings).to.deep.equal(warnings);
			// It stands in the way of nothing.
			expect(await begun(wallet)).to.include({ phase: 'agreeing' });
		});

		it('counts the invoices in units that nobody has paid, before one to bitcoin', async () => {
			const wallet = await up({ holds: 'asset' });
			const { invoices } = AssetLightningService.prototype;
			undo.push(() => {
				AssetLightningService.prototype.invoices = invoices;
			});
			AssetLightningService.prototype.invoices = (): never[] =>
				['open', 'paid', 'open', 'lost', 'expired'].map((word, index) => ({
					paymentHash: Buffer.alloc(32, index),
					status: word,
					assetId: Buffer.from(ASSET, 'hex')
				})) as never[];
			const warnings = [{ code: 'UNPAID_INVOICES', count: 2 }];
			expect((await check(wallet, 'bitcoin')).warnings).to.deep.equal(warnings);
			expect((await quote(wallet, 'bitcoin')).warnings).to.deep.equal(warnings);
		});
	});

	describe('back to bitcoin with units that do not pay the fee', () => {
		it('says, while units are left, what the bitcoin lacks of the fee of a switch without them', async () => {
			const wallet = await up({ holds: 'asset' });
			const { standIn, wallet: bitcoin } = wallet;
			const short = (sats: number): object => ({
				can: true,
				reason: null,
				...NO,
				warnings: [
					{ code: 'SWITCH_FEE_SHORT', needs: { side: 'wallet', sats } }
				]
			});
			const fine = { can: true, reason: null, ...NO };
			for (const [spareSats, said] of [
				[BigInt(FEE_SATS), fine],
				[BigInt(FEE_SATS) - 1n, short(1)],
				[0n, short(FEE_SATS)]
			] as const) {
				standIn.spareSats = spareSats;
				expect(await check(wallet, 'bitcoin')).to.deep.equal(said);
			}
			// Without an estimate of today, at the least feerate there is.
			bitcoin.feeEstimates = { ...bitcoin.feeEstimates, timestamp: 0 };
			expect(await check(wallet, 'bitcoin')).to.deep.equal(short(759));
			standIn.spareSats = 759n;
			expect(await check(wallet, 'bitcoin')).to.deep.equal(fine);
			// One that cannot switch at all says only why.
			standIn.spareSats = 0n;
			standIn.no = {
				reason: 'fee-short',
				needs: { side: 'local', satoshis: 7n }
			};
			expect(await check(wallet, 'bitcoin')).to.deep.equal({
				can: false,
				reason: 'SWITCH_FEE_SHORT',
				...NO,
				needs: { side: 'wallet', sats: 7 }
			});
			// To an asset it is no matter.
			const other = await up();
			other.standIn.spareSats = 0n;
			expect(await check(other, ASSET)).to.deep.equal({ ...fine, ...ABOUT });
		});

		it('gives those there are, or 0, gets 0 sats, and says what of the fee the bitcoin pays, from the quote to the history', async () => {
			for (const [units, bitcoinMsat, feeFromBalanceSats, keepsSats] of [
				[0n, -4_500_000n, 4_500, 595_500],
				[1_000n, -3_499_300n, 3_500, 596_500],
				// The units pay the fee, and less than a sat is left.
				[4_501n, 999n, 0, 600_000]
			] as const) {
				const wallet = await up({ holds: 'asset' });
				const trade = { units, bitcoinMsat };
				wallet.standIn.trade = { about: trade, exact: trade, receiveUnits: 0n };
				const given = await quote(wallet, 'bitcoin');
				const sides = {
					gives: { assetId: ASSET, units: String(units) },
					feeSats: FEE_SATS,
					feeFromBalanceSats
				};
				expect(given).to.deep.include({
					...sides,
					getsAbout: { sats: 0 },
					keepsSats
				});
				const row = {
					...sides,
					gets: { sats: 0 },
					receiveUnits: null
				};
				expect(await start(wallet, given)).to.deep.include({
					phase: 'agreeing',
					...row
				});
				expect(wallet.standIn.amounts).to.deep.equal([units]);
				wallet.standIn.moves(
					{ state: 'adopted', txid: TXID, traded: 'everything' },
					false
				);
				expect(await status(wallet, given)).to.deep.include({
					phase: 'done',
					...row
				});
				const [act] = Object.entries(allRows(wallet.rows))
					.filter(([key]) => key.startsWith('app/1/history/'))
					.map(([, value]) => JSON.parse(value).row);
				expect(act).to.deep.include({ ...row, units: String(units), sats: 0 });
			}
		});
	});

	describe('POST /switch/quote', () => {
		it('says what leaves, about what comes in, and what stays', async () => {
			const wallet = await up();
			const idIn = ({ channel }: Wallet): string =>
				channel.channelId.toString('hex');
			expect(await quote(wallet, ASSET)).to.deep.equal({
				quoteId: '1'.padStart(64, 'e'),
				channelId: idIn(wallet),
				from: 'bitcoin',
				to: ASSET,
				// What leaves is rounded up to a sat, and has the fee in it.
				gives: { sats: 589_501 },
				getsAbout: { assetId: ASSET, units: '5890000' },
				feeSats: FEE_SATS,
				feeFromBalanceSats: 0,
				keepsSats: 10_499,
				receiveUnits: '2000000',
				mostSats: null,
				expiresAt: START + 120_000,
				now: START,
				warnings: []
			});
			const back = await up({ holds: 'asset' });
			expect(await quote(back, 'bitcoin')).to.deep.equal({
				quoteId: '1'.padStart(64, 'e'),
				channelId: idIn(back),
				from: ASSET,
				to: 'bitcoin',
				gives: { assetId: ASSET, units: '5000000' },
				// What comes in is rounded down, and is without the fee.
				getsAbout: { sats: 495_500 },
				feeSats: FEE_SATS,
				feeFromBalanceSats: 0,
				keepsSats: 600_000,
				receiveUnits: null,
				mostSats: null,
				expiresAt: START + 120_000,
				now: START,
				warnings: []
			});
			expect(wallet.standIn.asks).to.deep.equal([{ to: ASSET, feeRate: 6 }]);
			expect(back.standIn.asks).to.deep.equal([{ to: 'bitcoin', feeRate: 6 }]);
		});

		it('refuses with a code for each reason of the primary, and never with its words', async () => {
			const wallet = await up();
			const { standIn } = wallet;
			const code = async (): Promise<string> => {
				const refused = await wallet.refused('/switch/quote', wayTo(ASSET));
				expect(JSON.stringify(refused)).to.not.include(PEER_TEXT);
				return refused.code;
			};
			for (const reason of ASSET_CONVERSION_REASONS) {
				standIn.declines = { reason };
				expect(await code()).to.equal(SWITCH_CODES[reason]);
			}
			// That it failed says less than most codes do.
			for (const [error, expected] of [
				[BeignetLightningErrorCode.Timeout, 'PEER_UNREACHABLE'],
				[BeignetLightningErrorCode.NotReady, 'ASSETS_STARTING']
			] as const) {
				standIn.declines = { reason: 'failed', code: error };
				expect(await code()).to.equal(expected);
			}
			delete standIn.declines;
			standIn.no = {
				reason: 'nothing',
				needs: { side: 'local', satoshis: 77n }
			};
			expect(
				await wallet.refused('/switch/quote', wayTo(ASSET))
			).to.deep.include({
				code: 'SWITCH_BELOW_LIMIT',
				details: { needs: { side: 'wallet', sats: 77 } }
			});
		});

		it('leaves in the log what failed, which its code does not say', async () => {
			const wallet = await up();
			wallet.standIn.declines = { reason: 'failed' };
			await wallet.refused('/switch/quote', wayTo(ASSET));
			expect(warned(wallet)).to.have.length(1);
			wallet.standIn.declines = { reason: 'primary-short' };
			await wallet.refused('/switch/quote', wayTo(ASSET));
			expect(warned(wallet)).to.have.length(1);
		});

		it('gives the same one again while nobody has used it, after a restart too', async () => {
			let wallet = await up();
			const { standIn, clock } = wallet;
			const first = await quote(wallet, ASSET);
			clock.ms += 1;
			const later = { ...first, now: clock.ms };
			// The primary would refuse another one.
			expect(await quote(wallet, ASSET)).to.deep.equal(later);
			expect(await quote(wallet, ASSET, { satPerVbyte: 6 })).to.deep.equal(
				later
			);
			wallet = await restarted(wallet);
			clock.ms += 119_998;
			// Also while something is in the way, which may be gone at its start.
			standIn.no = { reason: 'busy' };
			expect(await quote(wallet, ASSET)).to.deep.equal({
				...first,
				now: clock.ms
			});
			delete standIn.no;
			expect(standIn.asks).to.have.length(1);
			clock.ms += 1;
			const second = await quote(wallet, ASSET);
			expect(second.quoteId).to.not.equal(first.quoteId);
			expect(second.expiresAt).to.equal(first.expiresAt + 120_000);
			expect(standIn.asks).to.have.length(2);
		});

		it('has the time of its answer beside its end, for an app whose clock is off', async () => {
			const wallet = await up();
			const asked = quote(wallet, ASSET);
			wallet.clock.ms += 3_000;
			expect(await asked).to.include({ now: START + 3_000 });
		});

		it('says until when a live one keeps another from being given', async () => {
			const wallet = await up();
			const { expiresAt } = await quote(wallet, ASSET);
			wallet.clock.ms += 5_000;
			// With the time of the answer beside it, for an app whose clock is off.
			const wait = { retryAt: expiresAt, now: START + 5_000 };
			const busy = { code: 'SWITCH_BUSY', details: wait };
			expect(
				await wallet.refused('/switch/quote', wayTo(OTHER))
			).to.deep.include(busy);
			expect(
				await wallet.refused('/switch/quote', {
					...wayTo(ASSET),
					satPerVbyte: 7
				})
			).to.deep.include(busy);
			expect(await check(wallet, OTHER)).to.deep.equal({
				can: false,
				reason: 'SWITCH_BUSY',
				...ABOUT,
				...wait
			});
			expect(await check(wallet, ASSET)).to.include({ can: true });
			// What the host sees comes first: no time ends that.
			wallet.standIn.no = { reason: 'nothing' };
			expect(await check(wallet, OTHER)).to.include({
				reason: 'SWITCH_NOTHING',
				retryAt: null,
				now: null
			});
			delete wallet.standIn.no;
			wallet.clock.ms = expiresAt;
			expect(await check(wallet, OTHER)).to.include({ can: true });
			expect(await quote(wallet, OTHER)).to.include({
				expiresAt: expiresAt + 120_000
			});
		});

		it('says when the new day begins once the primary has reached a limit for this one', async () => {
			const wallet = await up();
			// The last one is used up, and would have ended long before that.
			await begun(wallet);
			wallet.standIn.moves({ state: 'withdrawn', traded: 'nothing' });
			wallet.standIn.declines = { reason: 'busy', wait: 'day' };
			const midnight = Math.ceil(START / DAY) * DAY;
			for (const [now, retryAt] of [
				[START, midnight],
				[midnight - 1, midnight],
				// The day is the primary's, whose clock may be a little behind.
				[midnight, midnight],
				[midnight + 59_999, midnight],
				[midnight + 60_000, midnight + DAY]
			]) {
				wallet.clock.ms = now;
				expect(
					await wallet.refused('/switch/quote', wayTo(ASSET))
				).to.deep.equal({
					code: 'PRIMARY_DAILY_LIMIT',
					status: 409,
					message:
						'The primary has reached a limit for the day, so nothing was done: a new day begins at 00:00 UTC.',
					details: { retryAt, now }
				});
			}
		});

		it('is not given again once a payment has changed what it was made for', async () => {
			for (const [holds, to, amount] of [
				['bitcoin', ASSET, 600_000_001n],
				['asset', 'bitcoin', 4_999_999n]
			] as const) {
				let wallet = await up({ holds });
				const given = await quote(wallet, to);
				const { expiresAt: retryAt } = given;
				holdsNow(wallet, amount);
				for (let i = 0; i < 2; i++) {
					// The primary gives no other one before it has ended.
					expect(
						await wallet.refused('/switch/quote', wayTo(to))
					).to.deep.include({
						code: 'SWITCH_BUSY',
						details: { retryAt, now: START }
					});
					expect(await check(wallet, to)).to.include({
						can: false,
						reason: 'SWITCH_BUSY',
						retryAt
					});
					wallet = await restarted(wallet);
				}
				expect(wallet.standIn.asks).to.have.length(1);
				wallet.clock.ms = retryAt;
				const next = await quote(wallet, to);
				expect(next.quoteId).to.not.equal(given.quoteId);
				expect(await start(wallet, next)).to.include({ phase: 'agreeing' });
			}
		});

		it('is of one channel: the next one is given another', async () => {
			const wallet = await up();
			const first = await quote(wallet, ASSET);
			wallet.channel.state = 'CLOSED';
			plain(wallet, 3, LISTED);
			expect(await check(wallet, OTHER)).to.include({ can: true });
			expect((await quote(wallet, ASSET)).quoteId).to.not.equal(first.quoteId);
			expect(await wallet.refused('/switch/start', first)).to.include({
				code: 'QUOTE_EXPIRED'
			});
		});

		it('asks once for two who ask at once', async () => {
			const wallet = await up();
			const { waits, open } = gate();
			wallet.standIn.waits.quote = waits;
			const asks = [quote(wallet, ASSET), quote(wallet, ASSET)];
			const other = wallet.refused('/switch/quote', wayTo(OTHER));
			await wallet.until(() => wallet.standIn.asks.length === 1);
			open();
			const [first, second] = await Promise.all(asks);
			expect(second).to.deep.equal(first);
			expect(await other).to.include({ code: 'SWITCH_BUSY' });
			expect(wallet.standIn.asks).to.have.length(1);
		});

		it('waits twenty seconds for the primary, and keeps one that comes later', async () => {
			undo.push(cutShort(WAITS.quote));
			const wallet = await up();
			const { waits, open } = gate();
			wallet.standIn.waits.quote = waits;
			for (let i = 0; i < 2; i++)
				expect(await wallet.refused('/switch/quote', wayTo(ASSET))).to.include({
					code: 'PEER_GAVE_NO_PRICE',
					status: 502
				});
			// Nobody asks the primary for one who has given up.
			expect(wallet.standIn.asks).to.have.length(1);
			open();
			expect(await quote(wallet, ASSET)).to.include({
				quoteId: '1'.padStart(64, 'e')
			});
			expect(wallet.standIn.asks).to.have.length(1);
		});

		it('is not given for one that is kept in a form nobody can read', async () => {
			const wallet = await up();
			const { expiresAt } = await quote(wallet, ASSET);
			const { channelId } = wallet.channel;
			viewOf(wallet.rows).set(
				`app/1/switch/quote/${channelId.toString('hex')}`,
				'{'
			);
			// The primary still counts it.
			expect(await wallet.refused('/switch/quote', wayTo(ASSET))).to.include({
				code: 'SWITCH_BUSY'
			});
			wallet.clock.ms = expiresAt;
			expect(await quote(wallet, ASSET)).to.include({
				expiresAt: expiresAt + 120_000
			});
		});
	});

	describe('the feerate', () => {
		const rates = (wallet: Wallet): number[] =>
			wallet.standIn.asks.map(({ feeRate }) => feeRate);
		it('is one and a half times the fast estimate, read again first, or the one the caller names', async () => {
			const wallet = await up();
			const { wallet: bitcoin } = wallet;
			const estimates = { fast: 11, normal: 5, slow: 2, minimum: 1 };
			bitcoin.updateFeeEstimates = async (): Promise<never> => {
				bitcoin.feeEstimates = { ...estimates, timestamp: Date.now() };
				return undefined as never;
			};
			await quote(wallet, ASSET);
			for (const satPerVbyte of [5, 250]) {
				wallet.clock.ms += 120_000;
				await quote(wallet, ASSET, { satPerVbyte });
			}
			expect(rates(wallet)).to.deep.equal([16.5, 5, 250]);
		});

		it('is a number above 0, and 250 at most', async () => {
			const wallet = await up();
			for (const satPerVbyte of [0, -1, 250.1, '6', null, NaN]) {
				const refused = await wallet.refused('/switch/quote', {
					...wayTo(ASSET),
					satPerVbyte
				});
				expect(refused).to.include({ code: 'INVALID_PARAMS', status: 400 });
				expect(refused.message).to.include('satPerVbyte must be');
			}
			expect(rates(wallet)).to.deep.equal([]);
		});

		it('is not one the host would refuse at the start, nor an old or a wild estimate', async () => {
			const wallet = await up();
			const { wallet: bitcoin } = wallet;
			// A server that fails leaves the wallet the estimates it has.
			bitcoin.updateFeeEstimates = async (): Promise<never> =>
				undefined as never;
			const fresh = bitcoin.feeEstimates;
			const refused = async (more: object = {}): Promise<void> => {
				expect(
					await wallet.refused('/switch/quote', { ...wayTo(ASSET), ...more })
				).to.include({ code: 'SWITCH_FEERATE', status: 409 });
			};
			await refused({ satPerVbyte: fresh.normal - 0.1 });
			bitcoin.feeEstimates = { ...fresh, fast: 167 };
			await refused();
			bitcoin.feeEstimates = { ...fresh, timestamp: Date.now() - 1_860_000 };
			await refused();
			await refused({ satPerVbyte: 6 });
			expect(rates(wallet)).to.deep.equal([]);
			bitcoin.feeEstimates = { ...fresh, timestamp: Date.now() - 1_740_000 };
			await quote(wallet, ASSET, { satPerVbyte: fresh.normal });
			expect(rates(wallet)).to.deep.equal([fresh.normal]);
		});

		it('waits five seconds for the estimates, and goes by those it has', async () => {
			undo.push(cutShort(WAITS.fees));
			const wallet = await up();
			wallet.wallet.updateFeeEstimates = (): Promise<never> =>
				new Promise(() => undefined);
			await quote(wallet, ASSET);
			wallet.clock.ms += 120_000;
			wallet.wallet.updateFeeEstimates = async (): Promise<never> => {
				throw new Error('no server');
			};
			await quote(wallet, ASSET);
			expect(rates(wallet)).to.deep.equal([6, 6]);
			expect(warned(wallet)).to.deep.equal(['[assets] no server']);
		});
	});

	describe('POST /switch/start', () => {
		it('starts the switch, and answers with its phase and the exact trade', async () => {
			for (const [holds, to, trade, amount] of [
				[
					'bitcoin',
					ASSET,
					{
						gives: { sats: 589_501 },
						gets: { assetId: ASSET, units: '5889992' },
						receiveUnits: '2000000'
					},
					589_501n
				],
				[
					'asset',
					'bitcoin',
					{
						gives: { assetId: ASSET, units: '5000000' },
						gets: { sats: 495_400 },
						receiveUnits: null
					},
					5_000_000n
				]
			] as const) {
				const wallet = await up({ holds });
				const given = await quote(wallet, to);
				wallet.clock.ms += 1_000;
				const answer = await start(wallet, given);
				expect(answer).to.deep.equal({
					id: given.quoteId,
					channelId: wallet.channel.channelId.toString('hex'),
					assetId: ASSET,
					phase: 'agreeing',
					from: holds === 'bitcoin' ? 'bitcoin' : ASSET,
					to,
					...trade,
					feeSats: FEE_SATS,
					feeFromBalanceSats: 0,
					satPerVbyte: 6,
					txid: null,
					confirmations: null,
					needed: 3,
					held: false,
					reason: null,
					since: null,
					at: START + 1_000,
					now: START + 1_000
				});
				expect(wallet.standIn.starts).to.deep.equal([given.quoteId]);
				// The host is held to what the quote said that the wallet gives.
				expect(given.gives).to.deep.equal(trade.gives);
				expect(wallet.standIn.amounts).to.deep.equal([amount]);
				// The one form, wherever it is read.
				expect(await status(wallet, given)).to.deep.equal(answer);
				expect(await single(wallet)).to.deep.include({
					conversion: answer,
					send: { maxUnits: '0', reason: 'SWITCH_IN_PROGRESS' },
					receive: { maxUnits: '0', reason: 'SWITCH_IN_PROGRESS' }
				});
				expect(await check(wallet, to)).to.deep.equal({
					can: false,
					reason: 'SWITCH_IN_PROGRESS',
					...NO
				});
				expect(await wallet.refused('/switch/quote', wayTo(to))).to.include({
					code: 'SWITCH_IN_PROGRESS'
				});
			}
		});

		it('answers the row to whoever asks again, at once or a day later, and starts nothing', async () => {
			let wallet = await up();
			const { standIn, clock } = wallet;
			const given = await quote(wallet, ASSET);
			const { waits, open } = gate();
			standIn.waits.start = waits;
			const starts = [start(wallet, given), start(wallet, given)];
			await wallet.until(() => standIn.starts.length > 0);
			// A third one, once the row is there.
			expect(await start(wallet, given)).to.include({ phase: 'starting' });
			open();
			const [first, second] = await Promise.all(starts);
			expect(first).to.include({ phase: 'agreeing' });
			expect(second).to.deep.equal(first);
			standIn.moves({ state: 'released', txid: TXID });
			clock.ms += DAY;
			const later = { phase: 'confirming', at: START, now: START + DAY };
			expect(await start(wallet, given)).to.include(later);
			wallet = await restarted(wallet);
			expect(await start(wallet, given)).to.include(later);
			expect(standIn.starts).to.deep.equal([given.quoteId]);
		});

		it('says the same to two who ask at once when nothing begins', async () => {
			const wallet = await up();
			const given = await quote(wallet, ASSET);
			const { waits, open } = gate();
			wallet.standIn.waits.check = waits;
			const starts = [
				wallet.refused('/switch/start', given),
				wallet.refused('/switch/start', given)
			];
			await wallet.until(() => wallet.standIn.checks.length > 1);
			wallet.standIn.no = { reason: 'busy' };
			open();
			const [first, second] = await Promise.all(starts);
			expect(first).to.deep.include({
				code: 'SWITCH_BUSY',
				details: { started: false }
			});
			expect(second).to.deep.equal(first);
			// The host was asked once for both, and once for the quote.
			expect(wallet.standIn.checks).to.have.length(2);
		});

		it('answers within ten seconds while the host is still at it, and tells the rest later', async () => {
			undo.push(cutShort(WAITS.start));
			for (const goes of ['agreed', 'refused'] as const) {
				const wallet = await up();
				const { standIn } = wallet;
				standIn.goes = goes;
				const given = await quote(wallet, ASSET);
				const { waits, open } = gate();
				standIn.waits.start = waits;
				const answer = await start(wallet, given);
				expect(answer).to.deep.include({
					phase: 'starting',
					to: ASSET,
					gives: null,
					gets: null,
					feeSats: FEE_SATS,
					feeFromBalanceSats: null,
					reason: null
				});
				// It is under way: no pass takes it for one that never was.
				await pass(wallet);
				expect(await status(wallet, given)).to.deep.equal(answer);
				expect((await single(wallet)).conversion).to.deep.equal(answer);
				open();
				await wallet.until(() => phases(wallet).length === 2);
				expect(phases(wallet)).to.deep.equal([
					'starting',
					goes === 'agreed' ? 'agreeing' : 'returned'
				]);
				expect(await status(wallet, given)).to.deep.include(
					goes === 'agreed'
						? { phase: 'agreeing', gives: { sats: 589_501 } }
						: { phase: 'returned', reason: 'SWITCH_FAILED' }
				);
			}
			expect(WAITS.check + WAITS.start).to.be.below(10_000);
		});

		it('starts no quote after its end by the clock of the module, and none it does not know', async () => {
			const wallet = await up();
			const { quoteId, expiresAt } = await quote(wallet, ASSET);
			for (const [id, ms] of [
				[NO_QUOTE.quoteId, START],
				[quoteId, expiresAt]
			] as const) {
				wallet.clock.ms = ms;
				expect(
					await wallet.refused('/switch/start', { quoteId: id })
				).to.deep.include({
					code: 'QUOTE_EXPIRED',
					status: 410,
					details: { started: false }
				});
				expect(await wallet.refused(pathOf({ quoteId: id }))).to.include({
					code: 'NOT_FOUND',
					status: 404
				});
			}
			expect(wallet.standIn.starts).to.deep.equal([]);
			for (const id of [undefined, 1, 'x', quoteId.slice(1)]) {
				expect(
					await wallet.refused('/switch/start', { quoteId: id })
				).to.include({ code: 'INVALID_PARAMS' });
				expect(await wallet.refused(`/switch/status?id=${id}`)).to.include({
					code: 'INVALID_PARAMS'
				});
			}
			wallet.clock.ms = expiresAt - 1;
			expect(await start(wallet, { quoteId })).to.include({
				phase: 'agreeing'
			});
		});

		it('starts no quote that ends while the host looks', async () => {
			const wallet = await up();
			const given = await quote(wallet, ASSET);
			const { waits, open } = gate();
			wallet.standIn.waits.check = waits;
			const refused = wallet.refused('/switch/start', given);
			await wallet.until(() => wallet.standIn.checks.length === 2);
			wallet.clock.ms = given.expiresAt;
			open();
			expect(await refused).to.deep.include({
				code: 'QUOTE_EXPIRED',
				details: { started: false }
			});
			expect(wallet.standIn.starts).to.deep.equal([]);
		});

		it('writes nothing while something is in the way, and the same quote starts a moment later', async () => {
			const wallet = await up();
			const given = await quote(wallet, ASSET);
			wallet.standIn.no = {
				reason: 'below-reserve',
				needs: { side: 'peer', satoshis: 9n }
			};
			expect(await wallet.refused('/switch/start', given)).to.deep.include({
				code: 'SWITCH_BELOW_RESERVE',
				details: { needs: { side: 'primary', sats: 9 }, started: false }
			});
			expect(await wallet.refused(pathOf(given))).to.include({
				code: 'NOT_FOUND'
			});
			expect(wallet.standIn.starts).to.deep.equal([]);
			expect(told(wallet)).to.deep.equal([]);
			delete wallet.standIn.no;
			expect(await start(wallet, given)).to.include({ phase: 'agreeing' });
		});

		it('begins nothing when the host has not looked after three seconds, nor when it has after all', async () => {
			undo.push(cutShort(WAITS.check));
			const wallet = await up();
			const { standIn } = wallet;
			const given = await quote(wallet, ASSET);
			const { waits, open } = gate();
			standIn.waits.check = waits;
			expect(await wallet.refused('/switch/start', given)).to.deep.include({
				code: 'SWITCH_BUSY',
				details: { started: false }
			});
			const { commits } = wallet.life;
			open();
			await pass(wallet);
			expect(wallet.life.commits).to.equal(commits);
			expect(standIn.starts).to.deep.equal([]);
			expect(told(wallet)).to.deep.equal([]);
			expect(await wallet.refused(pathOf(given))).to.include({
				code: 'NOT_FOUND'
			});
			expect(await start(wallet, given)).to.include({ phase: 'agreeing' });
		});

		it('says that nothing began when the host refuses, why, and when to ask again', async () => {
			for (const goes of ['refused', 'reserved'] as const) {
				const wallet = await up();
				wallet.standIn.goes = goes;
				const given = await quote(wallet, ASSET);
				expect(await wallet.refused('/switch/start', given)).to.deep.equal({
					code: 'SWITCH_FAILED',
					status: 502,
					message: 'Something went wrong with the switch.',
					details: { retryAt: given.expiresAt, now: START, started: false }
				});
				expect(await status(wallet, given)).to.deep.include({
					phase: 'returned',
					reason: 'SWITCH_FAILED',
					gives: null
				});
				expect((await single(wallet)).conversion).to.equal(null);
				// Its ID is used up here, and the primary holds to it all the same.
				expect(await start(wallet, given)).to.include({ phase: 'returned' });
				expect(
					await wallet.refused('/switch/quote', wayTo(ASSET))
				).to.deep.include({
					code: 'SWITCH_BUSY',
					details: { retryAt: given.expiresAt, now: START }
				});
				expect(await check(wallet, ASSET)).to.include({
					can: false,
					retryAt: given.expiresAt
				});
				expect(wallet.standIn.starts).to.have.length(1);
				wallet.clock.ms = given.expiresAt;
				wallet.standIn.goes = 'agreed';
				expect(await begun(wallet)).to.include({ phase: 'agreeing' });
			}
		});

		it('names no time to ask again once the primary has used the quote', async () => {
			const wallet = await up();
			wallet.standIn.goes = 'ended';
			const given = await quote(wallet, ASSET);
			expect(await wallet.refused('/switch/start', given)).to.deep.include({
				code: 'PEER_UNREACHABLE',
				details: { started: false }
			});
			wallet.standIn.goes = 'agreed';
			expect(await check(wallet, ASSET)).to.include({ can: true });
			expect(await begun(wallet)).to.include({ phase: 'agreeing' });
		});

		it('says when to ask again also when only the primary knows that it counts the last one', async () => {
			const wallet = await up();
			const given = await quote(wallet, ASSET);
			const { expiresAt } = given;
			await start(wallet, given);
			wallet.standIn.moves({ state: 'withdrawn', traded: 'nothing' }, false);
			expect(await status(wallet, given)).to.include({ phase: 'returned' });
			wallet.standIn.declines = { reason: 'busy' };
			expect(
				await wallet.refused('/switch/quote', wayTo(ASSET))
			).to.deep.include({
				code: 'SWITCH_BUSY',
				details: { retryAt: expiresAt, now: START }
			});
			wallet.clock.ms = expiresAt;
			const refused = await wallet.refused('/switch/quote', wayTo(ASSET));
			expect(refused).to.include({ code: 'SWITCH_BUSY' });
			expect(refused.details ?? {}).to.not.have.any.keys('retryAt', 'now');
		});

		it('answers instead of refusing when the host has it in spite of what it said', async () => {
			const wallet = await up();
			wallet.standIn.goes = 'unsaid';
			expect(await begun(wallet)).to.include({
				phase: 'agreeing',
				reason: null
			});
		});

		it('does not say that nothing began when nobody can tell', async () => {
			for (const unread of ['throws', 'says'] as const)
				for (const goes of ['refused', 'unsaid'] as const) {
					const wallet = await up();
					const { standIn } = wallet;
					standIn.goes = goes;
					const given = await quote(wallet, ASSET);
					const { waits, open } = gate();
					standIn.waits.start = waits;
					const refused = wallet.refused('/switch/start', given);
					await wallet.until(() => standIn.starts.length === 1);
					standIn.unread = unread;
					open();
					const { code, details } = await refused;
					expect(code).to.equal('SWITCH_FAILED');
					expect(details ?? {}).to.not.have.property('started');
					expect(await status(wallet, given)).to.include({
						phase: 'uncertain',
						reason: null
					});
					expect(await check(wallet, ASSET)).to.include({
						reason: 'SWITCH_IN_PROGRESS'
					});
					delete standIn.unread;
					expect(await status(wallet, given)).to.include(
						goes === 'unsaid'
							? { phase: 'agreeing' }
							: { phase: 'returned', reason: 'SWITCH_FAILED' }
					);
				}
		});

		it('keeps no new channel from switching once the old one closed in the middle of it', async () => {
			for (const [holds, to] of [
				['bitcoin', ASSET],
				['asset', 'bitcoin']
			] as const) {
				const wallet = await up({ holds });
				const first = await begun(wallet, to);
				closes(wallet);
				wallet.standIn.moves(
					{ state: 'released', txid: TXID, close: 'open' },
					false
				);
				expect(await status(wallet, first)).to.include({ phase: 'closed' });
				const channelId = plain(wallet, 3, LISTED);
				const { channel, conversion, othersClosing } = await single(wallet);
				expect(channel).to.include({ channelId });
				expect(conversion).to.equal(null);
				// What comes back from it is in no amount, so that there is one is said.
				expect(othersClosing).to.equal(1);
				expect(await check(wallet, ASSET)).to.include({ can: true });
				expect((await quote(wallet, ASSET)).quoteId).to.not.equal(
					first.quoteId
				);
			}
		});

		it('trades what the quote was made for, or nothing', async () => {
			for (const [holds, to, was, ...amounts] of [
				['bitcoin', ASSET, 600_000_000n, 600_000_001n, 200_000_000n],
				['asset', 'bitcoin', 5_000_000n, 5_000_001n, 1n]
			] as const)
				for (const amount of amounts) {
					const wallet = await up({ holds });
					const given = await quote(wallet, to);
					holdsNow(wallet, amount);
					expect(await wallet.refused('/switch/start', given)).to.deep.equal({
						code: 'SWITCH_CHANGED',
						status: 409,
						message: ASSET_EXTENSION_CODES.SWITCH_CHANGED.message,
						details: { retryAt: given.expiresAt, now: START, started: false }
					});
					expect(wallet.standIn.starts).to.deep.equal([]);
					expect(await wallet.refused(pathOf(given))).to.include({
						code: 'NOT_FOUND'
					});
					// A payment that is on its way may still come back.
					wallet.standIn.no = { reason: 'busy' };
					expect(await wallet.refused('/switch/start', given)).to.deep.include({
						code: 'SWITCH_BUSY',
						details: { started: false }
					});
					delete wallet.standIn.no;
					holdsNow(wallet, was);
					expect(await start(wallet, given)).to.include({ phase: 'agreeing' });
				}
		});

		it('trades nothing under a quote that a payment overtook before the primary had answered', async () => {
			for (const [holds, to, amount] of [
				['bitcoin', ASSET, 600_000_001n],
				['asset', 'bitcoin', 4_999_999n]
			] as const) {
				const wallet = await up({ holds });
				const { waits, open } = gate();
				wallet.standIn.waits.quote = waits;
				const asked = quote(wallet, to);
				await wallet.until(() => wallet.standIn.asks.length === 1);
				holdsNow(wallet, amount);
				open();
				const given = await asked;
				expect(await wallet.refused('/switch/start', given)).to.deep.include({
					code: 'SWITCH_CHANGED',
					details: { retryAt: given.expiresAt, now: START, started: false }
				});
				expect(wallet.standIn.starts).to.deep.equal([]);
			}
		});

		it('trades nothing when the host finds another amount once the module has looked, and says the same', async () => {
			for (const [holds, to, now] of [
				['bitcoin', ASSET, 589_500n],
				['asset', 'bitcoin', 5_000_001n]
			] as const) {
				const wallet = await up({ holds });
				const given = await quote(wallet, to);
				wallet.standIn.gives = now;
				const changed = {
					code: 'SWITCH_CHANGED',
					details: { retryAt: given.expiresAt, now: START, started: false }
				};
				expect(await wallet.refused('/switch/start', given)).to.deep.include(
					changed
				);
				expect(await status(wallet, given)).to.deep.include({
					phase: 'returned',
					reason: 'SWITCH_CHANGED',
					gives: null
				});
				expect(wallet.standIn.newest).to.equal(undefined);
				// The primary gives no other one before that, and it is for what
				// there is then.
				expect(
					await wallet.refused('/switch/quote', wayTo(to))
				).to.deep.include({
					code: 'SWITCH_BUSY',
					details: { retryAt: given.expiresAt, now: START }
				});
				wallet.clock.ms = given.expiresAt;
				delete wallet.standIn.gives;
				expect(await begun(wallet, to)).to.include({ phase: 'agreeing' });
			}
		});

		it('is not said to be unknown while its start is still at its check', async () => {
			for (const no of [undefined, { reason: 'busy' }] as const) {
				const wallet = await up();
				const given = await quote(wallet, ASSET);
				const { waits, open } = gate();
				wallet.standIn.waits.check = waits;
				// Nobody hears this answer.
				const lost = start(wallet, given).catch(() => undefined);
				await wallet.until(() => wallet.standIn.checks.length === 2);
				const meanwhile = await wallet.refused(pathOf(given));
				wallet.standIn.no = no;
				open();
				await lost;
				expect(meanwhile).to.include({ code: 'SWITCH_BUSY' });
				if (no)
					expect(await wallet.refused(pathOf(given))).to.include({
						code: 'NOT_FOUND'
					});
				else
					expect(await status(wallet, given)).to.include({ phase: 'agreeing' });
			}
		});

		it('is the only one also after a restart: no price for another, and no start', async () => {
			let wallet = await up();
			const { standIn, clock } = wallet;
			const first = await begun(wallet);
			standIn.moves({ state: 'released', txid: TXID });
			for (const later of [0, 130_000]) {
				clock.ms += later;
				wallet = await restarted(wallet);
				// The bitcoin of its one channel is on its way into the first.
				for (const [to, code] of [
					[ASSET, 'SWITCH_IN_PROGRESS'],
					[OTHER, 'NO_CHANNEL']
				])
					expect(await wallet.refused('/switch/quote', wayTo(to))).to.include({
						code
					});
				expect(await start(wallet, first)).to.include({ phase: 'confirming' });
			}
			expect(standIn.asks).to.have.length(1);
			expect(standIn.starts).to.have.length(1);
			// One that was done, and that a reorganization opens again beside a new quote.
			standIn.moves({ state: 'adopted', traded: 'everything' });
			await wallet.until(
				async () => (await status(wallet, first)).phase === 'done'
			);
			const second = await quote(wallet, ASSET);
			standIn.moves({ state: 'reverted', traded: undefined });
			await status(wallet, first);
			wallet = await restarted(wallet);
			expect(await wallet.refused('/switch/start', second)).to.deep.include({
				code: 'SWITCH_IN_PROGRESS',
				details: { started: false }
			});
			expect(standIn.starts).to.have.length(1);
		});

		it('starts no other switch while one of the channel is open', async () => {
			const wallet = await up();
			const first = await begun(wallet);
			wallet.standIn.moves({
				state: 'adopted',
				txid: TXID,
				traded: 'everything'
			});
			await wallet.until(
				async () => (await status(wallet, first)).phase === 'done'
			);
			const second = await quote(wallet, ASSET);
			// A reorganization has taken the first one back, and may give it again.
			wallet.standIn.moves({ state: 'reverted', traded: undefined });
			expect(await wallet.refused('/switch/start', second)).to.deep.include({
				code: 'SWITCH_IN_PROGRESS',
				details: { started: false }
			});
			expect(wallet.standIn.starts).to.have.length(1);
			expect(await status(wallet, first)).to.include({ phase: 'uncertain' });
		});

		it('begins nothing whose row the disk did not take, and the same quote starts once it does', async () => {
			const wallet = await up();
			const given = await quote(wallet, ASSET);
			wallet.life.full = true;
			const refused = await wallet.refused('/switch/start', given);
			expect(refused).to.include({ code: 'WALLET_ERROR' });
			// Only what the module has reasoned says that nothing began.
			expect(refused.details ?? {}).to.not.have.property('started');
			expect(wallet.standIn.starts).to.deep.equal([]);
			expect(await wallet.refused(pathOf(given))).to.include({
				code: 'NOT_FOUND'
			});
			expect(told(wallet)).to.deep.equal([]);
			wallet.life.full = false;
			expect(await start(wallet, given)).to.include({ phase: 'agreeing' });
		});

		it('answers what is on record before the host has started, and starts nothing', async () => {
			const wallet = await up();
			const given = await begun(wallet);
			const { attach } = DualConversionHost.prototype;
			undo.push(() => {
				DualConversionHost.prototype.attach = attach;
			});
			DualConversionHost.prototype.attach = (): never => {
				throw new Error('down for this test');
			};
			const next = await restarted(wallet, { ready: false });
			for (const answer of [status(next, given), start(next, given)])
				expect(await answer).to.include({ phase: 'agreeing' });
			const starting = { code: 'ASSETS_STARTING', status: 503 };
			expect(await next.refused(switchPath(ASSET))).to.include(starting);
			expect(await next.refused('/switch/quote', wayTo(ASSET))).to.include(
				starting
			);
			expect(next.standIn.starts).to.have.length(1);
		});

		it('does not say that there is no such switch when a row does not read', async () => {
			let wallet = await up();
			const given = await begun(wallet);
			wallet.standIn.moves({ state: 'released', txid: TXID }, false);
			await wallet.stop();
			viewOf(wallet.rows).set(`app/1/history/${'1'.padStart(16, '0')}`, '{');
			wallet = await restarted(wallet);
			for (const refused of [
				await wallet.refused(pathOf(given)),
				await wallet.refused(pathOf(NO_QUOTE)),
				await wallet.refused('/switch/start', given),
				await wallet.refused('/switch/start', NO_QUOTE)
			]) {
				expect(refused).to.include({ code: 'RECORDS_UNREADABLE', status: 500 });
				expect(refused.details ?? {}).to.not.have.property('started');
			}
			expect(wallet.standIn.starts).to.have.length(1);
			// The engine has its own word on it.
			expect((await single(wallet)).conversion).to.deep.include({
				id: given.quoteId,
				phase: 'confirming',
				to: ASSET,
				txid: TXID,
				at: null
			});
		});
	});

	describe('its phases', () => {
		const of = async (
			change: Partial<Attempt>,
			holds: 'bitcoin' | 'asset' = 'bitcoin'
		): Promise<{ row: AssetExtensionSwitch; shown: unknown }> => {
			const wallet = await up({ holds });
			const given = await begun(wallet, holds === 'asset' ? 'bitcoin' : ASSET);
			// Nothing counts its blocks between the two answers.
			wallet.chain.down = true;
			wallet.standIn.moves(change, false);
			const row = await status(wallet, given);
			const { conversion } = await single(wallet);
			expect(JSON.stringify({ row, conversion })).to.not.include(PEER_TEXT);
			return { row, shown: conversion };
		};
		for (const [name, change, row, shown] of [
			['an agreement', {}, { phase: 'agreeing' }, true],
			[
				'one that is signed',
				{ state: 'released', txid: TXID },
				{ phase: 'confirming', txid: TXID, confirmations: null },
				true
			],
			[
				'one that is on chain',
				{ state: 'funded', txid: TXID },
				{ phase: 'confirming', txid: TXID },
				true
			],
			[
				'one that the channel was not taken up on',
				{ state: 'funded', txid: TXID, held: true },
				{ phase: 'confirming', held: true },
				true
			],
			[
				'one that is done',
				{ state: 'adopted', txid: TXID, traded: 'everything' },
				{ phase: 'done', confirmations: 3, reason: null },
				false
			],
			[
				'one whose block has left the chain',
				{ state: 'adopted', txid: TXID, held: true },
				{ phase: 'uncertain', held: true, confirmations: null },
				true
			],
			[
				'one that this side cancels',
				{ state: 'cancelled', txid: TXID },
				{ phase: 'cancelling', reason: null },
				true
			],
			[
				'one that was refused',
				{ state: 'withdrawn', traded: 'nothing', reasonCode: 'declined' },
				{ phase: 'returned', reason: 'PRIMARY_DECLINED' },
				false
			],
			[
				'one that ended beside the hold of an earlier one',
				{ state: 'withdrawn', held: true, reasonCode: 'declined' },
				{ phase: 'uncertain', held: true, reason: null },
				true
			],
			[
				'one that is over with nothing that says what it traded',
				{ state: 'adopted', txid: TXID },
				{ phase: 'uncertain', confirmations: null },
				true
			],
			[
				'one an earlier version ended',
				{ state: 'withdrawn', traded: 'nothing' },
				{ phase: 'returned', reason: 'SWITCH_FAILED' },
				false
			],
			[
				'one that was taken back',
				{
					state: 'reverted',
					txid: TXID,
					traded: 'nothing',
					reasonCode: 'failed'
				},
				{ phase: 'returned', reason: 'SWITCH_FAILED' },
				false
			],
			[
				'one that confirmed after all',
				{ state: 'reverted', txid: TXID, traded: 'everything', held: true },
				{ phase: 'done', held: true, confirmations: null, reason: null },
				false
			],
			[
				'one that may have confirmed after all',
				{ state: 'reverted', txid: TXID, held: true, reasonCode: 'failed' },
				{ phase: 'uncertain', held: true, reason: null },
				true
			],
			[
				'one that is stuck',
				{
					state: 'stuck',
					txid: TXID,
					traded: 'nothing',
					held: true,
					reasonCode: 'held'
				},
				{ phase: 'stuck', held: true, reason: null },
				true
			],
			[
				'one of a later version',
				{ state: 'a later word' as 'pending', txid: TXID },
				{ phase: 'uncertain', reason: null },
				true
			]
		] as const)
			it(`has a word for ${name}`, async () => {
				for (const holds of ['bitcoin', 'asset'] as const) {
					const answer = await of(change as Partial<Attempt>, holds);
					expect(answer.row).to.deep.include(row);
					expect(answer.shown).to.deep.equal(shown ? answer.row : null);
				}
			});

		it('says that the channel closed first, until it is certain which side of the switch came back', async () => {
			for (const word of ['released', 'funded', 'cancelled'] as const)
				for (const [holds, back] of [
					['bitcoin', 'asset'],
					['bitcoin', 'bitcoin'],
					['asset', 'asset'],
					['asset', 'bitcoin']
				] as const) {
					const wallet = await up({ holds });
					const given = await begun(
						wallet,
						holds === 'asset' ? 'bitcoin' : ASSET
					);
					closes(wallet);
					wallet.standIn.moves(
						{ state: word, txid: TXID, close: 'open' },
						false
					);
					const row = await status(wallet, given);
					expect(row).to.include({ phase: 'closed', reason: null });
					const nothing = { maxUnits: '0', reason: 'CHANNEL_CLOSING' };
					expect(await single(wallet)).to.deep.include({
						unit: unnamed(ASSET),
						send: nothing,
						receive: nothing,
						conversion: row
					});
					const { arriving, channel, assetBalance } = await single(wallet);
					// Nobody can say yet how many come back, or whether any do.
					expect(assetBalance).to.include({
						totalUnits: holds === 'asset' ? '5000000' : null
					});
					expect(arriving).to.deep.equal([
						{
							channelId: channel!.channelId,
							assetId: ASSET,
							unit: unnamed(ASSET),
							units: null,
							since: wallet.clock.ms,
							reason: 'CHANNEL_CLOSING'
						}
					]);
					wallet.standIn.moves({ close: back }, false);
					expect(await status(wallet, given)).to.include({ phase: 'closed' });
					// Bitcoin can still be locked then, as after any other close.
					expect(await single(wallet)).to.deep.include({
						unit: null,
						channel: null,
						arriving: [],
						conversion: null,
						othersClosing: 0,
						send: { maxUnits: '0', reason: 'NO_CHANNEL' }
					});
				}
		});

		it('shows what the channel held when the engine closed it as it was before', async () => {
			for (const close of ['open', 'asset'] as const) {
				const wallet = await up({ holds: 'asset' });
				const given = await begun(wallet, 'bitcoin');
				closes(wallet);
				wallet.standIn.moves(
					{ state: 'parent-closed', close, traded: 'nothing' },
					false
				);
				expect(await status(wallet, given)).to.include({ phase: 'closed' });
				const answer = await single(wallet);
				expect(answer).to.deep.include({
					unit: unnamed(ASSET),
					conversion: null
				});
				expect(answer.assetBalance).to.include({ totalUnits: '5000000' });
				expect(answer.send.reason).to.equal('CHANNEL_CLOSING');
			}
		});

		it('is of a channel that has closed, and is held no more, once the one it held was closed by force', async () => {
			for (const [holds, to] of [
				['bitcoin', ASSET],
				['asset', 'bitcoin']
			] as const)
				for (const [change, close] of [
					[{ state: 'adopted' }, 'open'],
					[{ state: 'stuck', traded: 'nothing' }, 'open'],
					[{ state: 'reverted', traded: 'everything' }, 'open'],
					// Held for an earlier one: the host has no word on the close.
					[{ state: 'reverted' }, undefined],
					[{ state: 'withdrawn' }, undefined]
				] as const) {
					const wallet = await up({ holds });
					const given = await begun(wallet, to);
					wallet.standIn.moves({ txid: TXID, held: true, ...change }, false);
					expect(await status(wallet, given)).to.include({ held: true });
					expect((await single(wallet)).channel).to.include({ held: true });
					expect(await check(wallet, to)).to.include({
						reason: 'CHANNEL_HELD'
					});
					// Nor does it close together, though it may hold bitcoin alone.
					const id = wallet.channel.channelId.toString('hex');
					expect(await wallet.get(`/close?channelId=${id}`)).to.include({
						can: false,
						reason: 'CHANNEL_HELD'
					});
					closes(wallet);
					wallet.standIn.moves({ close }, false);
					const over = { phase: 'closed', held: false };
					const row = await status(wallet, given);
					expect(row, change.state).to.include(over);
					expect(told(wallet).at(-1)).to.include(over);
					const { channel, conversion } = await single(wallet);
					expect(channel).to.include({ state: 'closing', held: false });
					expect(conversion).to.deep.equal(row);
					// It is the asset's, whichever way it went: no bitcoin could switch.
					expect((await check(wallet, to)).reason).to.equal(
						to === ASSET ? 'NO_CHANNEL' : 'CHANNEL_CLOSING'
					);
					if (!close) continue;
					for (const back of ['asset', 'bitcoin'] as const) {
						wallet.standIn.moves({ close: back }, false);
						expect(await status(wallet, given)).to.include(over);
						expect(await single(wallet)).to.deep.include({
							unit: null,
							channel: null,
							conversion: null,
							othersClosing: 0
						});
					}
				}
		});

		it('says that nobody can tell while the record does not read, and goes on once it does', async () => {
			for (const unread of ['throws', 'says'] as const) {
				const wallet = await up();
				const given = await begun(wallet);
				wallet.standIn.moves({ state: 'released', txid: TXID });
				await wallet.until(
					async () => (await status(wallet, given)).phase === 'confirming'
				);
				wallet.standIn.unread = unread;
				for (let i = 0; i < 2; i++)
					expect(await status(wallet, given)).to.include({
						phase: 'uncertain',
						txid: TXID,
						reason: null
					});
				expect((await single(wallet)).conversion).to.include({
					phase: 'uncertain'
				});
				delete wallet.standIn.unread;
				expect(await status(wallet, given)).to.include({
					phase: 'confirming'
				});
			}
		});

		it('never says that nothing was traded of one that this side agreed to and that is not over', async () => {
			let wallet = await up();
			let given = await begun(wallet);
			wallet.standIn.moves(
				{ quoteId: OTHER, attempt: '97'.repeat(32), agreed: true },
				false
			);
			expect(await status(wallet, given)).to.include({ phase: 'uncertain' });

			wallet = await up();
			given = await begun(wallet);
			wallet.standIn.moves({ state: 'released', txid: TXID });
			await wallet.until(
				async () => (await status(wallet, given)).phase === 'confirming'
			);
			// The host names a later one, which it refused itself or agreed to.
			for (const change of [
				{ agreed: false, attempt: '99'.repeat(32), state: 'withdrawn' },
				{ quoteId: OTHER, attempt: '98'.repeat(32), agreed: true }
			] as const) {
				wallet.standIn.moves(change as Partial<Attempt>, false);
				for (let i = 0; i < 2; i++)
					expect(await status(wallet, given)).to.include({
						phase: 'uncertain',
						reason: null
					});
			}
			// It is for good then, and keeps no other switch from the channel.
			wallet.standIn.moves({ state: 'adopted', traded: 'everything' }, false);
			await status(wallet, given);
			wallet.clock.ms += 120_000;
			expect(await check(wallet, ASSET)).to.include({ can: true });
			wallet = await restarted(wallet);
			expect(await status(wallet, given)).to.include({ phase: 'uncertain' });
		});

		it('says that nothing began where nobody has it on record, unless its transaction was named', async () => {
			for (const [change, phase] of [
				[{}, 'returned'],
				[{ state: 'released', txid: TXID }, 'uncertain']
			] as const) {
				const wallet = await up();
				const given = await begun(wallet);
				wallet.standIn.moves(change, false);
				await status(wallet, given);
				wallet.standIn.forgets();
				expect(await status(wallet, given)).to.include({ phase });
			}
		});

		it('goes on by the word of the engine where the host has no record of it left', async () => {
			const wallet = await up();
			const given = await begun(wallet);
			wallet.standIn.moves(
				{ state: 'released', txid: TXID, agreed: false },
				false
			);
			expect(await status(wallet, given)).to.include({
				phase: 'confirming',
				txid: TXID
			});
			// The engine names no transaction of one that is over.
			wallet.standIn.moves(
				{ state: 'adopted', txid: undefined, traded: 'everything' },
				false
			);
			expect(await status(wallet, given)).to.include({
				phase: 'done',
				txid: TXID
			});
		});

		it('says that nobody can tell where the node has no such channel left, unless it closed', async () => {
			for (const [close, phase] of [
				[undefined, 'uncertain'],
				['open', 'closed']
			] as const) {
				const wallet = await up();
				const given = await begun(wallet);
				wallet.standIn.moves({ state: 'released', txid: TXID, close }, false);
				await status(wallet, given);
				wallet.channels.length = 0;
				expect(await status(wallet, given)).to.include({ phase, txid: TXID });
			}
		});

		it('takes no switch that is not of this module for the one that never began', async () => {
			const wallet = await up();
			wallet.standIn.moves(
				{
					attempt: '99'.repeat(32),
					quoteId: OTHER,
					to: ASSET,
					state: 'adopted',
					traded: 'everything',
					agreed: true
				},
				false
			);
			wallet.standIn.goes = 'refused';
			const given = await quote(wallet, ASSET);
			expect(await wallet.refused('/switch/start', given)).to.deep.include({
				details: { retryAt: given.expiresAt, now: START, started: false }
			});
			expect(await status(wallet, given)).to.include({ phase: 'returned' });
		});

		it('takes no earlier switch of the channel for the one that never began', async () => {
			const wallet = await up();
			const first = await begun(wallet);
			wallet.standIn.moves({
				state: 'adopted',
				txid: TXID,
				traded: 'everything'
			});
			await wallet.until(
				async () => (await status(wallet, first)).phase === 'done'
			);
			wallet.clock.ms += 120_000;
			wallet.standIn.goes = 'refused';
			const second = await quote(wallet, ASSET);
			expect(await wallet.refused('/switch/start', second)).to.include({
				code: 'SWITCH_FAILED'
			});
			expect(await status(wallet, second)).to.include({
				phase: 'returned',
				txid: null
			});
			expect(await status(wallet, first)).to.include({ phase: 'done' });
		});
	});

	describe('its end', () => {
		const adopted = {
			state: 'adopted',
			txid: TXID,
			traded: 'everything',
			behind: true
		} as const;

		it('comes once the host has taken over what the engine has, and is told though nothing says so', async () => {
			for (const [holds, to] of [
				['bitcoin', ASSET],
				['asset', 'bitcoin']
			] as const) {
				undo.push(cutShort(WAITS.soon));
				const wallet = await up({ holds });
				const given = await begun(wallet, to);
				Object.assign(wallet.chain, { height: 123, blocks: { [TXID]: 121 } });
				wallet.standIn.moves(adopted);
				await wallet.until(
					async () => (await status(wallet, given)).confirmations === 3
				);
				const waiting = { phase: 'confirming', confirmations: 3, held: false };
				expect(await status(wallet, given)).to.include(waiting);
				expect((await single(wallet)).conversion).to.include(waiting);
				viewOf(wallet.rows).set(
					wallet.standIn.digestKey(),
					takenOver('staged')
				);
				expect(await status(wallet, given)).to.include(waiting);
				expect(phases(wallet)).to.not.include('done');
				wallet.standIn.moves({ behind: undefined }, false);
				await wallet.until(() => phases(wallet).includes('done'));
				expect((await single(wallet)).conversion).to.equal(null);
			}
		});

		it('is looked for later each time, and in the end by the pass of each minute', async () => {
			const real = globalThis.setTimeout;
			undo.push(() => {
				globalThis.setTimeout = real;
			});
			const waits = new Set<number | undefined>();
			globalThis.setTimeout = ((run: () => void, ms?: number) => {
				waits.add(ms);
				return real(run, ms);
			}) as typeof setTimeout;
			const wallet = await up();
			const given = await begun(wallet);
			Object.assign(wallet.chain, { height: 123, blocks: { [TXID]: 121 } });
			wallet.standIn.moves(adopted);
			await wallet.until(
				async () => (await status(wallet, given)).confirmations === 3
			);
			for (const [since, looks] of [
				[7_001, true],
				[59_999, true],
				[60_001, false],
				// The clock of the app was set back.
				[-DAY, false]
			] as const) {
				wallet.clock.ms = START + since;
				waits.clear();
				await pass(wallet);
				expect(waits.has(since), String(since)).to.equal(looks);
				expect(waits.has(60_000)).to.equal(true);
			}
		});

		it('is not known while the word of the host on it does not read, and stays once it is told', async () => {
			const wallet = await up();
			const given = await begun(wallet);
			const says = (word: string): void =>
				viewOf(wallet.rows).set(wallet.standIn.digestKey(), word);
			wallet.standIn.moves(adopted, false);
			says('{');
			expect(await status(wallet, given)).to.include({
				phase: 'uncertain',
				held: false
			});
			expect(warned(wallet)).to.have.length(1);
			says(takenOver());
			expect(await status(wallet, given)).to.include({ phase: 'done' });
			says('{');
			expect(await status(wallet, given)).to.include({ phase: 'done' });
		});

		it('is taken back by a reorganization, also with a later one behind it that came to nothing', async () => {
			const wallet = await up();
			const first = await begun(wallet);
			wallet.standIn.moves({ ...adopted, behind: undefined });
			await wallet.until(() => phases(wallet).includes('done'));
			wallet.standIn.goes = 'refused';
			const second = await quote(wallet, ASSET);
			await wallet.refused('/switch/start', second);
			wallet.standIn.moves({ held: true, traded: undefined });
			await wallet.until(() => phases(wallet).at(-1) === 'uncertain');
			expect(told(wallet).at(-1)).to.include({ id: first.quoteId, held: true });
			expect(await status(wallet, second)).to.include({ phase: 'returned' });
		});

		it('is taken back too where it had come to nothing, and confirms after all', async () => {
			const wallet = await up();
			const first = await begun(wallet);
			wallet.standIn.moves({
				state: 'reverted',
				txid: TXID,
				traded: 'nothing',
				reasonCode: 'failed'
			});
			await wallet.until(() => phases(wallet).at(-1) === 'returned');
			wallet.standIn.goes = 'refused';
			const second = await quote(wallet, ASSET);
			await wallet.refused('/switch/start', second);
			wallet.standIn.moves({ held: true, traded: undefined });
			await wallet.until(() => phases(wallet).at(-1) === 'uncertain');
			expect(told(wallet).at(-1)).to.include({ id: first.quoteId, held: true });
			expect(await status(wallet, second)).to.include({ phase: 'returned' });
		});
	});

	describe('its confirmations', () => {
		const confirming = async (wallet: Wallet): Promise<{ quoteId: string }> => {
			const given = await begun(wallet);
			wallet.chain.blocks = { [TXID]: 0 };
			wallet.standIn.moves({ state: 'released', txid: TXID });
			await wallet.until(
				async () => (await status(wallet, given)).confirmations === 0
			);
			return given;
		};
		it('are counted from its block to three, and told one by one', async () => {
			const wallet = await up();
			const given = await confirming(wallet);
			const counts: unknown[] = [];
			wallet.chain.blocks![TXID] = 121;
			for (const height of [121, 122, 123, 124]) {
				wallet.chain.height = height;
				await pass(wallet);
				counts.push((await status(wallet, given)).confirmations);
			}
			expect(counts).to.deep.equal([1, 2, 3, 3]);
			wallet.standIn.moves({ state: 'adopted', traded: 'everything' });
			await wallet.until(
				async () => (await status(wallet, given)).phase === 'done'
			);
			await pass(wallet);
			const of = { id: given.quoteId, assetId: ASSET };
			expect(told(wallet)).to.deep.equal([
				{ ...of, phase: 'starting', confirmations: null, held: false },
				{ ...of, phase: 'agreeing', confirmations: null, held: false },
				{ ...of, phase: 'confirming', confirmations: null, held: false },
				...[0, 1, 2, 3].map((confirmations) => ({
					...of,
					phase: 'confirming',
					confirmations,
					held: false
				})),
				{ ...of, phase: 'done', confirmations: 3, held: false }
			]);
			expect(warned(wallet)).to.deep.equal([]);
		});

		it('go back with a block that is replaced, also after its end', async () => {
			const wallet = await up();
			const given = await confirming(wallet);
			Object.assign(wallet.chain, { height: 122, blocks: { [TXID]: 121 } });
			await pass(wallet);
			expect(await status(wallet, given)).to.include({ confirmations: 2 });
			wallet.chain.blocks![TXID] = 0;
			await pass(wallet);
			expect(await status(wallet, given)).to.include({ confirmations: 0 });
			wallet.chain.blocks![TXID] = 120;
			await pass(wallet);
			wallet.standIn.moves({ state: 'adopted', traded: 'everything' });
			await wallet.until(
				async () => (await status(wallet, given)).phase === 'done'
			);
			wallet.standIn.moves({ held: true, traded: undefined }, false);
			wallet.chain.blocks![TXID] = 0;
			await pass(wallet);
			expect(await status(wallet, given)).to.include({
				phase: 'uncertain',
				held: true,
				confirmations: 0
			});
			Object.assign(wallet.chain, { height: 123, blocks: { [TXID]: 122 } });
			await pass(wallet);
			expect(await status(wallet, given)).to.include({ confirmations: 2 });
			// The hold stays when the block is back, and the phase with it.
			wallet.chain.height = 124;
			await pass(wallet);
			expect(await status(wallet, given)).to.include({
				phase: 'uncertain',
				held: true,
				confirmations: 3
			});
			// No engine ends such a hold so far. Where one does, it is as before.
			wallet.standIn.moves({ held: undefined, traded: 'everything' });
			await wallet.until(() => phases(wallet).at(-1) === 'done');
			expect(await status(wallet, given)).to.include({
				phase: 'done',
				held: false,
				confirmations: 3
			});
		});

		it('stay as they are while the chain server fails, which is a fault', async () => {
			const wallet = await up();
			const given = await confirming(wallet);
			Object.assign(wallet.chain, { height: 122, blocks: { [TXID]: 121 } });
			await pass(wallet);
			const failing = async (): Promise<unknown[]> =>
				(
					await wallet.get<{ failing: { step: string }[] }>('/info')
				).failing.map(({ step }) => step);
			// It has the tip, and not the transaction it had in a block.
			wallet.chain.blocks = {};
			await pass(wallet);
			expect(await failing()).to.deep.equal(['switch']);
			wallet.chain.blocks = { [TXID]: 121 };
			wallet.chain.down = true;
			wallet.chain.height = 123;
			await pass(wallet);
			expect(await failing()).to.include('switch');
			expect(await status(wallet, given)).to.include({ confirmations: 2 });
			wallet.chain.down = false;
			await pass(wallet);
			expect(await failing()).to.deep.equal([]);
			expect(await status(wallet, given)).to.include({ confirmations: 3 });
		});

		it('are not counted into a phase that has begun meanwhile', async () => {
			const wallet = await up();
			const given = await confirming(wallet);
			const { waits, open } = gate();
			const bitcoin = wallet.wallet as unknown as {
				fetchTransactionDetails(txid: string): Promise<unknown>;
			};
			const { fetchTransactionDetails } = bitcoin;
			let asked = false;
			bitcoin.fetchTransactionDetails = async (txid): Promise<unknown> => {
				asked = true;
				await waits;
				return fetchTransactionDetails(txid);
			};
			Object.assign(wallet.chain, { height: 121, blocks: { [TXID]: 121 } });
			wallet.node.emit('block:processed', 121);
			await wallet.until(() => asked);
			wallet.standIn.moves({ state: 'adopted', traded: 'everything' });
			await wallet.until(
				async () => (await status(wallet, given)).phase === 'done'
			);
			open();
			await pass(wallet);
			// The next look mends the row, but not what an app was told.
			const of = { id: given.quoteId, assetId: ASSET, held: false };
			expect(told(wallet).slice(-2)).to.deep.equal([
				{ ...of, phase: 'confirming', confirmations: 0 },
				{ ...of, phase: 'done', confirmations: 3 }
			]);
		});

		it('are none, and no fault, while the server has no such transaction yet', async () => {
			const wallet = await up();
			const given = await begun(wallet);
			// The look that the start asked for is over: this one is by the host's
			// word that the transaction is out, with no block to wait for.
			await pass(wallet);
			wallet.standIn.moves({ state: 'released', txid: TXID });
			await wallet.until(
				async () => (await status(wallet, given)).confirmations === 0
			);
			expect(warned(wallet)).to.deep.equal([]);
		});
	});

	describe('its row', () => {
		it('has both sides, the fee, the transaction, and when, in the one history of the wallet', async () => {
			const wallet = await up();
			const given = await quote(wallet, ASSET);
			wallet.clock.ms += 1_000;
			await start(wallet, given);
			const rows = (): { row: object; open: boolean }[] =>
				Object.entries(allRows(wallet.rows))
					.filter(([key]) => key.startsWith('app/1/history/'))
					.map(([, value]) => JSON.parse(value));
			expect(rows().map(({ open }) => open)).to.deep.equal([true]);
			wallet.clock.ms += DAY;
			wallet.standIn.moves(
				{ state: 'adopted', txid: TXID, traded: 'everything' },
				false
			);
			await status(wallet, given);
			const [{ row, open }, ...more] = rows();
			expect(more).to.deep.equal([]);
			expect(open).to.equal(false);
			expect(row).to.deep.equal({
				kind: 'switch',
				id: given.quoteId,
				phase: 'done',
				assetId: ASSET,
				units: '5889992',
				sats: 589_501,
				gives: { sats: 589_501 },
				gets: { assetId: ASSET, units: '5889992' },
				feeSats: FEE_SATS,
				feeFromBalanceSats: 0,
				satPerVbyte: 6,
				txid: TXID,
				at: START + 1_000,
				updatedAt: START + 1_000 + DAY,
				// What the rows of a payment have not.
				from: 'bitcoin',
				to: ASSET,
				receiveUnits: '2000000',
				confirmations: 3,
				needed: 3,
				held: false,
				reason: null,
				since: null
			});
		});

		it('is kept for good, however much the wallet does after it', async () => {
			let wallet = await up();
			const first = await begun(wallet);
			wallet.standIn.moves({
				state: 'adopted',
				txid: TXID,
				traded: 'everything'
			});
			await wallet.until(
				async () => (await status(wallet, first)).phase === 'done'
			);
			await wallet.stop();
			const rows = viewOf(wallet.rows);
			const keyOf = (number: number): string =>
				`app/1/history/${String(number).padStart(16, '0')}`;
			// As many payments as the history keeps, all of them over.
			for (let number = 2; number <= 2_001; number++)
				rows.set(
					keyOf(number),
					JSON.stringify({
						row: { kind: 'send', id: String(number), phase: 'paid' },
						own: {},
						open: false
					})
				);
			wallet = await restarted(wallet);
			await begun(wallet);
			for (const answer of [status(wallet, first), start(wallet, first)])
				expect(await answer).to.include({ phase: 'done' });
			// It is the payments that make room.
			expect([2, 3].map((number) => !!rows.get(keyOf(number)))).to.deep.equal([
				false,
				true
			]);
		});

		it('is looked at again in a minute while something may move it, and not after that', async () => {
			const real = globalThis.setTimeout;
			undo.push(() => {
				globalThis.setTimeout = real;
			});
			let minutes = 0;
			globalThis.setTimeout = ((run: () => void, ms?: number) => {
				if (ms === 60_000) minutes++;
				return real(run, ms);
			}) as typeof setTimeout;
			const wallet = await up();
			const looksAgain = async (): Promise<boolean> => {
				await pass(wallet);
				minutes = 0;
				await pass(wallet);
				return minutes > 0;
			};
			expect(await looksAgain()).to.equal(false);
			await begun(wallet);
			for (const [change, waits] of [
				[{}, true],
				[{ state: 'released', txid: TXID }, true],
				[{ state: 'cancelled' }, true],
				[{ state: 'stuck' }, false],
				[{ state: 'adopted', traded: 'everything' }, false]
			] as const) {
				wallet.standIn.moves(change, false);
				expect(await looksAgain(), JSON.stringify(change)).to.equal(waits);
			}
		});
	});

	describe('its events', () => {
		it('come once for each change, also for what changed while the daemon was off', async () => {
			const wallet = await up();
			const { quoteId: id } = await begun(wallet);
			await pass(wallet);
			expect(phases(wallet)).to.deep.equal(['starting', 'agreeing']);
			wallet.standIn.moves({ state: 'released', txid: TXID });
			await wallet.until(() => phases(wallet).includes('confirming'));
			await wallet.stop();
			wallet.standIn.moves({ state: 'adopted', traded: 'everything' }, false);
			const next = await restarted(wallet);
			await next.until(() => told(next).length > 0);
			await pass(next);
			expect(told(next)).to.deep.equal([
				{ id, assetId: ASSET, phase: 'done', confirmations: 3, held: false }
			]);
			const last = await restarted(next);
			await pass(last);
			expect(told(last)).to.deep.equal([]);
		});

		it('are true also for a listener that asks in the moment it is told', async () => {
			const wallet = await up();
			const given = await quote(wallet, ASSET);
			const asked: Promise<AssetExtensionSwitch>[] = [];
			wallet.host.onEvent((name) => {
				if (name === 'assets:switch') asked.push(status(wallet, given));
			});
			await start(wallet, given);
			expect(
				(await Promise.all(asked)).map(({ phase }) => phase)
			).to.deep.equal(['starting', 'agreeing']);
			expect(phases(wallet)).to.deep.equal(['starting', 'agreeing']);
		});

		it('cue the state as well, and a hold after its end is told', async () => {
			const wallet = await up();
			const { quoteId: id } = await begun(wallet);
			wallet.standIn.moves({
				state: 'adopted',
				txid: TXID,
				traded: 'everything'
			});
			await wallet.until(() => phases(wallet).includes('done'));
			const cues = wallet.events.filter(({ name }) => name === 'assets:state');
			expect(cues.length).to.be.greaterThan(1);
			wallet.standIn.moves({ held: true, traded: undefined });
			await wallet.until(() => phases(wallet).includes('uncertain'));
			expect(told(wallet)[3]).to.deep.equal({
				id,
				assetId: ASSET,
				phase: 'uncertain',
				confirmations: null,
				held: true
			});
			expect(await check(wallet, ASSET)).to.include({ reason: 'CHANNEL_HELD' });
			wallet.clock.ms += 120_000;
			for (const to of [ASSET, 'bitcoin'])
				expect(
					(await wallet.refused('/switch/quote', wayTo(to))).code
				).to.equal('CHANNEL_HELD');
		});
	});

	describe('the way back to its peer', () => {
		const dialing = async (
			reconnect: (peer: string) => unknown
		): Promise<Wallet> => up({ options: { reconnect } });
		const leaves = (wallet: Wallet): void => {
			wallet.node.peers.length = 0;
			wallet.node.emit('peer:disconnect', PRIMARY);
		};
		const comes = (wallet: Wallet): void => {
			wallet.node.peers.push({ pubkey: PRIMARY, remoteInit: {} } as never);
			wallet.node.emit('peer:connect', PRIMARY);
		};

		it('is asked of the app while a switch needs it, and not for anything else', async () => {
			const asked: string[] = [];
			const wallet = await dialing((peer) => asked.push(peer));
			leaves(wallet);
			await pass(wallet);
			expect(asked).to.deep.equal([]);
			comes(wallet);
			await begun(wallet);
			await pass(wallet);
			expect(asked).to.deep.equal([]);
			// That it went is a reason to look at once.
			leaves(wallet);
			await wallet.until(() => asked.length > 0);
			expect(new Set(asked)).to.deep.equal(new Set([PRIMARY]));
			comes(wallet);
			await pass(wallet);
			const times = asked.length;
			await pass(wallet);
			expect(asked).to.have.length(times);
			// Somebody else who goes is no concern of a switch.
			wallet.node.emit('peer:disconnect', STRANGER);
			await pass(wallet);
			expect(asked).to.have.length(times);
		});

		it('is asked for up to ten minutes after its end, since each side ends the connection in its own time', async () => {
			for (const change of [
				{ state: 'adopted', txid: TXID, traded: 'everything' },
				{ state: 'withdrawn', traded: 'nothing' }
			] as const) {
				let asked = 0;
				const wallet = await dialing(() => asked++);
				await begun(wallet);
				wallet.standIn.moves(change);
				await wallet.until(() => phases(wallet).length === 3);
				await pass(wallet);
				expect(asked).to.equal(0);
				wallet.clock.ms += 599_000;
				leaves(wallet);
				await wallet.until(() => asked > 0);
				wallet.clock.ms += 1_000;
				await pass(wallet);
				const times = asked;
				await pass(wallet);
				expect(asked).to.equal(times);
			}
		});

		it('is one call at a time, and what it throws is logged once', async () => {
			let asked = 0;
			const { waits, open } = gate();
			const wallet = await dialing(async (): Promise<never> => {
				asked++;
				await waits;
				throw new Error('no way there');
			});
			await begun(wallet);
			leaves(wallet);
			await wallet.until(() => asked > 0);
			await pass(wallet);
			expect(asked).to.equal(1);
			open();
			await wallet.until(async () => {
				await pass(wallet);
				return asked > 2;
			});
			expect(warned(wallet)).to.deep.equal(['[assets] no way there']);
			expect(await wallet.get('/info')).to.deep.include({ failing: [] });
		});

		it('is waited for half a minute, and then asked for again', async () => {
			undo.push(cutShort(WAITS.dial));
			let asked = 0;
			const wallet = await dialing(() => {
				asked++;
				return new Promise(() => undefined);
			});
			await begun(wallet);
			leaves(wallet);
			await wallet.until(async () => {
				await pass(wallet);
				return asked > 1;
			});
			expect(warned(wallet)).to.deep.equal([]);
		});

		it('is not asked for where the app gave no way: the daemon dials by itself', async () => {
			const wallet = await up();
			const given = await begun(wallet);
			leaves(wallet);
			await pass(wallet);
			expect(await status(wallet, given)).to.include({ phase: 'agreeing' });
			expect(warned(wallet)).to.deep.equal([]);
		});
	});
});
