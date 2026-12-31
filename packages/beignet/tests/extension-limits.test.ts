import { expect } from 'chai';
import { proof, rfq } from 'doberge';
import { inFormat } from '../../../tests/unit/joint_format';
import type {
	AssetExtensionInfo,
	AssetExtensionPrimary,
	AssetExtensionSwitchCheck,
	AssetExtensionWarning
} from '../src/extension';
import { Trades } from '../src/extension-trades';
import {
	allRows,
	asset,
	boot,
	engineFits,
	plain,
	PRIMARY,
	viewOf,
	type Booted,
	type ChannelRow
} from './extension-harness';
import {
	ASSET,
	catchLooks,
	coinOf,
	coins,
	offerOf,
	primaryUp,
	put,
	RATE,
	WALLET,
	type Coin,
	type Primary
} from './extension-primary-fixture';
import { FEE, world, type World } from './extension-world-fixture';
import { ASSET_HEX, NOW } from './lightning-conversion-fixture';
import { COINS, ctxOf, retained, sign } from './lightning-conversion-signing';
import { KEY } from './lightning-fakes';

/*
 * What the limits of a network refuse and what they never do, on a regtest
 * wallet that runs by mainnet's rules. A wallet and a primary each hold to
 * them alone: the other side knows none in any test here.
 */
const LEAST = 100_000;
const MOST = 200_000;
const ALL = 1_000_000;
const BOUNDS = { leastSats: LEAST, mostSats: MOST };
const RULES = { mainnetRules: true };
const HOUR = 3_600_000;
/** Without mainnet's rules a wallet makes the older format. */
const older = <T>(run: () => Promise<T>): Promise<T> => inFormat('older', run);

describe('the limits of @doberge/beignet/extension', function () {
	this.timeout(60000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	const running: Pick<Booted, 'stop'>[] = [];
	let done: () => void;
	beforeEach(() => {
		// What a wallet with those rules makes, for as long as the test runs.
		void inFormat(
			'newer',
			() =>
				new Promise<void>((resolve) => {
					done = resolve;
				})
		);
	});
	afterEach(async () => {
		for (const booted of running.splice(0)) await booted.stop();
		done();
	});

	describe('GET /info', () => {
		const limitsOf = async (
			options: Parameters<typeof boot>[0],
			given: Parameters<typeof boot>[1]
		): Promise<AssetExtensionInfo['limits']> => {
			const booted = await boot(options, given);
			running.push(booted);
			return (await booted.get<AssetExtensionInfo>('/info')).limits;
		};

		it('names them before there is any channel, and none where nothing is limited', async () => {
			for (const options of [
				{ role: 'wallet', primaryPeer: (): string => PRIMARY },
				{ role: 'primary', price: (): null => null }
			] as const) {
				const all = { ...BOUNDS, walletsSats: ALL, assets: 1 };
				expect(await limitsOf(options, RULES)).to.deep.equal({
					...all,
					mintedSince: { height: 1, time: 0 }
				});
				expect(
					await limitsOf(options, { ...RULES, network: 'mainnet' })
				).to.deep.equal({
					...all,
					mintedSince: { height: 978_493, time: 1_796_229_686_000 }
				});
				for (const mainnetRules of [false, undefined])
					expect(await limitsOf(options, { mainnetRules })).to.equal(null);
			}
		});
	});

	describe('of a wallet', () => {
		const up = async (...given: Parameters<typeof world>): Promise<World> => {
			const made = await world(...given);
			running.push(made.booted);
			return made;
		};
		/** One that holds so many msat in its channel. */
		const holding = (
			msat: bigint,
			given: Parameters<typeof boot>[1] = RULES
		): Promise<World> =>
			up('bitcoin', { msat: [msat, 1_000_000_000n - msat], given });
		const check = (
			{ booted }: World,
			to = ASSET_HEX
		): Promise<AssetExtensionSwitchCheck> =>
			booted.get<AssetExtensionSwitchCheck>(`/switch?to=${to}`);
		const fastest = ({ booted: { wallet } }: World, fast: number): void => {
			wallet.feeEstimates = {
				...wallet.feeEstimates,
				fast,
				timestamp: Date.now()
			};
		};

		// It keeps 14,498 sats and the 4,500 of a way back, and one unit is a sat.
		it('takes no less than the least of a switch, and says what is missing before it asks', async () => {
			const short = await holding(118_997_000n);
			expect(await check(short)).to.deep.include({
				can: false,
				reason: 'SWITCH_BELOW_LIMIT',
				limits: BOUNDS,
				givesAbout: { sats: LEAST - 1 },
				needs: { side: 'wallet', sats: 1 }
			});
			expect(
				await short.booted.refused('/switch/quote', { to: ASSET_HEX })
			).to.deep.include({
				code: 'SWITCH_BELOW_LIMIT',
				status: 409,
				details: { needs: { side: 'wallet', sats: 1 } }
			});
			expect(short.asked).to.deep.equal([]);

			// Without the price it can look like enough by up to one unit. The
			// quote knows, and is not given.
			const near = await holding(118_997_001n);
			expect(await check(near)).to.deep.include({
				can: true,
				givesAbout: { sats: LEAST }
			});
			expect(
				await near.booted.refused('/switch/quote', { to: ASSET_HEX })
			).to.include({ code: 'SWITCH_BELOW_LIMIT' });
			expect(near.asked.length).to.equal(1);

			const enough = await holding(118_998_000n);
			expect(await check(enough)).to.deep.include({
				can: true,
				reason: null,
				limits: BOUNDS,
				givesAbout: { sats: LEAST }
			});
			const { quoteId, gives, feeSats, limits } = await enough.quote(ASSET_HEX);
			expect({ gives, feeSats, limits }).to.deep.equal({
				gives: { sats: LEAST },
				feeSats: FEE,
				limits: BOUNDS
			});
			expect(await enough.start(quoteId)).to.include({ phase: 'agreeing' });
		});

		it('takes no more than the most', async () => {
			const full = await holding(218_998_000n);
			expect(await check(full)).to.deep.include({
				can: true,
				givesAbout: { sats: MOST }
			});
			const quote = await full.quote(ASSET_HEX);
			expect(quote.gives).to.deep.equal({ sats: MOST });
			expect(await full.start(quote.quoteId)).to.include({
				phase: 'agreeing'
			});

			const over = await holding(218_999_000n);
			expect(await check(over)).to.deep.include({
				can: false,
				reason: 'SWITCH_ABOVE_LIMIT',
				limits: BOUNDS,
				givesAbout: { sats: MOST + 1 },
				needs: null
			});
			expect(
				await over.booted.refused('/switch/quote', { to: ASSET_HEX })
			).to.include({ code: 'SWITCH_ABOVE_LIMIT', status: 409 });
			await older(async () => {
				const free = await holding(218_999_000n, {});
				expect(await check(free)).to.deep.include({ can: true, limits: null });
				expect(await free.quote(ASSET_HEX)).to.deep.include({
					gives: { sats: MOST + 1 },
					limits: null
				});
			});
		});

		it('takes the way back of any amount', async () => {
			for (const units of [900_000n, 20_000n]) {
				const wallet = await up('asset', {
					units: [units, 1_000n],
					given: RULES
				});
				expect(await check(wallet, 'bitcoin')).to.deep.include({
					can: true,
					limits: null,
					givesAbout: null
				});
				// At a rate that is named, whatever its fee is to the amount.
				const { quoteId, gives, limits } = await wallet.booted.post<
					Awaited<ReturnType<World['quote']>>
				>('/switch/quote', { to: 'bitcoin', satPerVbyte: 6 });
				expect({ gives, limits }).to.deep.equal({
					gives: { assetId: ASSET_HEX, units: String(units) },
					limits: null
				});
				expect(await wallet.start(quoteId)).to.include({ phase: 'agreeing' });
			}
		});

		it('gives a quote whose fee is above a tenth of the amount only at a rate that was named', async () => {
			// At 13.5 sats a vbyte the fee is 10,125.
			const tenth = await holding(125_873_000n);
			fastest(tenth, 9);
			expect(await tenth.quote(ASSET_HEX)).to.deep.include({
				gives: { sats: 101_250 },
				feeSats: 10_125
			});
			const more = await holding(125_872_000n);
			fastest(more, 9);
			for (const _ of [1, 2])
				expect(
					await more.booted.refused('/switch/quote', { to: ASSET_HEX })
				).to.deep.include({
					code: 'SWITCH_FEE_HIGH',
					status: 409,
					details: {
						feeSats: 10_125,
						satPerVbyte: 13.5,
						retryAt: (Math.floor(more.clock.ms / 1000) + 120) * 1000,
						now: more.clock.ms
					}
				});
			// The same quote waits for the word: the primary is asked once.
			expect(more.asked.length).to.equal(1);
			const [{ id }] = more.asked;
			const quote = await more.booted.post('/switch/quote', {
				to: ASSET_HEX,
				satPerVbyte: 13.5
			});
			expect(quote).to.deep.include({
				quoteId: id.toString('hex'),
				gives: { sats: 101_249 }
			});
			expect(await more.start(id.toString('hex'))).to.include({
				phase: 'agreeing'
			});
			await older(async () => {
				const free = await holding(125_872_000n, {});
				fastest(free, 9);
				expect(await free.quote(ASSET_HEX)).to.include({ feeSats: 10_125 });
			});
		});

		it('counts that fee against what the units are worth, on the way back', async () => {
			const tenth = await up('asset', { given: RULES });
			fastest(tenth, 44.4);
			expect(await tenth.quote('bitcoin')).to.deep.include({
				gives: { assetId: ASSET_HEX, units: '500000' },
				feeSats: 49_950
			});
			const more = await up('asset', { given: RULES });
			fastest(more, 44.5);
			expect(await more.booted.refused('/switch/quote', { to: 'bitcoin' }))
				.to.include({ code: 'SWITCH_FEE_HIGH' })
				.with.property('details')
				.that.includes({ feeSats: 50_064, satPerVbyte: 66.75 });
			expect(
				await more.booted.post('/switch/quote', {
					to: 'bitcoin',
					satPerVbyte: 66.75
				})
			).to.include({ feeSats: 50_064 });
			expect(more.asked.length).to.equal(1);
		});
	});

	describe('of a primary', () => {
		/** What switches take of the primary's: units, a coin for each quote, and one that pays for it. */
		let stock: Coin[];
		before(async () => {
			stock = await Promise.all(
				Array.from({ length: 12 }, (_, n) => coinOf(n + 1, 9_000_000n))
			);
		});
		let undo: () => void;
		beforeEach(() => {
			undo = catchLooks();
		});
		afterEach(() => undo());
		const made = async (
			given: Parameters<typeof primaryUp>[0]
		): Promise<Primary> => {
			const primary = await primaryUp(given);
			running.push(primary);
			await coins(primary, [9_000_000]);
			return primary;
		};
		/** One that sells the asset of the tests, to the wallets that are named. */
		const up = async (
			given: Parameters<typeof primaryUp>[0] = RULES,
			named: string[] | null = [WALLET]
		): Promise<Primary> => {
			const primary = await made(given);
			for (const coin of stock) await put(primary, coin);
			if (named) await primary.post('/primary/wallets', { wallets: named });
			await primary.offer(offerOf());
			return primary;
		};
		/** The same without mainnet's rules, and with no list. */
		const free = (run: (p: Primary) => Promise<void>): Promise<void> =>
			older(async () => run(await up({}, null)));
		/** The daemon of such a one is started with those rules. */
		const ruled = async ({
			rows,
			prices,
			clock
		}: Primary): Promise<Primary> => {
			const primary = await made({ ...RULES, rows, prices, clock });
			await primary.post('/primary/wallets', { wallets: [WALLET] });
			return primary;
		};

		let seed = 0x40;
		/** The channel of a wallet, which opened it. It keeps 14,498 sats and the 3,000 of a way back. */
		const row = (gives: number): Partial<ChannelRow> => {
			const wallets = 1000n * BigInt(gives + 17_498);
			return {
				isOpener: false,
				fundingSatoshis: 1_000_000n,
				localBalanceMsat: 1_000_000_000n - wallets,
				remoteBalanceMsat: wallets,
				feeratePerKw: 253
			};
		};
		/** One in bitcoin whose switch gives so many sats, and buys 3,000 fewer. */
		const bitcoin = (p: Primary, gives: number): string =>
			plain(p, ++seed, row(gives));
		/** One that holds so many units of its wallet's. */
		const units = (
			p: Primary,
			theirs: number,
			more: Parameters<typeof asset>[2] = {}
		): string =>
			asset(p, ++seed, {
				units: [600_000n, BigInt(theirs)],
				row: row(MOST),
				...more
			});
		/** What a wallet reads that asks for a switch to the asset of so many sats. Undefined for a quote. */
		const word = (
			p: Primary,
			gives = MOST,
			assetId?: string
		): Promise<string | undefined> =>
			p.word(p.toAsset(bitcoin(p, gives), assetId));
		/** The way back, and payments each way, are for whoever has a channel. */
		const goesOn = async (p: Primary, holds = 5_000): Promise<void> => {
			for (const request of [
				p.toBitcoin(units(p, holds)),
				p.toBePaid(1_000),
				p.toPay(1_000)
			])
				expect(await p.word(request)).to.equal(undefined);
		};
		const codes = ({ warnings }: AssetExtensionPrimary): string[] =>
			warnings.map(({ code }) => code);
		const warned = (
			{ warnings }: AssetExtensionPrimary,
			code: string
		): AssetExtensionWarning | undefined =>
			warnings.find((each) => each.code === code);

		it('are a switch of 100,000 to 200,000 sats, the fee in it, whatever the wallet knows of them', async () => {
			const p = await up();
			for (const [gives, said] of [
				[LEAST - 1, 'below-limit'],
				[LEAST, undefined],
				[MOST, undefined],
				[MOST + 1, 'above-limit']
			] as const)
				expect(await word(p, gives), String(gives)).to.equal(said);
			// A refusal takes no quote of the channel's day, and leaves none in its way.
			const channel = bitcoin(p, MOST + 1);
			for (const _ of [1, 2])
				expect(await p.word(p.toAsset(channel))).to.equal('above-limit');
			await goesOn(p, 900_000);
			await free(async (q) => {
				for (const gives of [LEAST - 1, MOST + 1])
					expect(await word(q, gives)).to.equal(undefined);
			});
		});

		it('leave it with units enough where the largest switch finds them, however large the channel is', async () => {
			for (const [held, short] of [
				[200_000n, undefined],
				[199_999n, { has: '199999', needs: '200000' }]
			] as const) {
				const p = await made(RULES);
				await put(p, await coinOf(1, held));
				await p.offer(offerOf());
				bitcoin(p, MOST);
				const said = warned(await p.view(), 'UNITS_SHORT');
				if (short) expect(said).to.include(short);
				else expect(said).to.equal(undefined);
			}
			await older(async () => {
				const p = await made({});
				await put(p, await coinOf(1, 200_000n));
				await p.offer(offerOf());
				bitcoin(p, MOST);
				expect(warned(await p.view(), 'UNITS_SHORT')).to.include({
					needs: '1000000'
				});
			});
		});

		describe('all the wallets together', () => {
			it('have 1,000,000 sats at the most, to the one: what they hold, and what a switch would add', async () => {
				const p = await up();
				units(p, 803_000 - 63, {
					// In a payment the units are still the wallets'.
					htlcs: [
						{
							id: '0',
							offeredBy: 'peer',
							amountMsat: '355000',
							paymentHash: 'ab'.repeat(32),
							cltvExpiry: 600,
							allocations: [{ assetId: ASSET, units: '63' }]
						}
					]
				});
				// 197,000 units, one a sat.
				expect(await word(p)).to.equal(undefined);
				expect(await p.view()).to.include({
					walletsSats: ALL,
					mostWalletsSats: ALL
				});
				// Nor is there room for the least beside it.
				expect(await word(p, LEAST)).to.equal('primary-full');

				const q = await up();
				units(q, 803_001);
				expect(await word(q)).to.equal('primary-full');
				expect(await q.view()).to.include({ walletsSats: 803_001 });
				await goesOn(q, 900_000);
			});

			it('are counted at the last price without the spread, however old it is, and no switch goes where one is missing', async () => {
				const p = await up();
				await p.offer(offerOf({ spreadPpm: 50_000 }));
				units(p, 300_000);
				expect(await p.view()).to.include({ walletsSats: 300_000 });
				await p.price(2 * RATE);
				expect(await p.view()).to.include({ walletsSats: 150_000 });
				p.clock.now += 48 * HOUR;
				expect(await p.view()).to.include({ walletsSats: 150_000 });
				// One of another asset, of which nobody says a price.
				units(p, 5, { assetId: Buffer.alloc(32, 0xb2) });
				await p.price(2 * RATE);
				const view = await p.view();
				expect(view).to.include({ walletsSats: null, mostWalletsSats: ALL });
				expect(warned(view, 'PRICE_MISSING')).to.include({
					assetId: 'b2'.repeat(32)
				});
				expect(await word(p)).to.equal('no-price');
				await goesOn(p);
			});

			it('are full with the quotes that are out until these have ended, a channel counted once', async () => {
				const p = await up();
				units(p, ALL - 2 * 197_000);
				const [one, two, three] = [MOST, MOST, LEAST].map((gives) =>
					bitcoin(p, gives)
				);
				for (const channel of [one, two])
					expect(await p.word(p.toAsset(channel))).to.equal(undefined);
				expect(await p.view()).to.include({ walletsSats: ALL });
				expect(await p.word(p.toAsset(three))).to.equal('primary-full');
				// The first was switched with its quote, and holds the units.
				p.channels.splice(
					p.channels.findIndex(
						({ channelId }) => channelId.toString('hex') === one
					),
					1
				);
				asset(p, Buffer.from(one, 'hex')[0], {
					units: [0n, 197_000n],
					row: row(MOST)
				});
				expect(await p.view()).to.include({ walletsSats: ALL });
				// A quote is good for ten minutes.
				p.clock.now += 600_000;
				await p.price();
				expect(await p.view()).to.include({ walletsSats: ALL - 197_000 });
				// Nor is one that has asked before in its own way.
				expect(await p.word(p.toAsset(two))).to.equal(undefined);
				expect(await p.word(p.toAsset(three))).to.equal('primary-full');
			});

			it('are not passed by requests that come at the same time', async () => {
				const p = await up();
				units(p, 803_000);
				const answers: boolean[] = [];
				p.node.sendRawCustomMessage = (_peer: string, type: number): void =>
					void answers.push(type === rfq.RFQ_ACCEPT_TYPE);
				for (const request of [1, 2, 3].map(() => p.toAsset(bitcoin(p, MOST))))
					p.node.emit('raw-custom-message', {
						peerPubkey: WALLET,
						type: rfq.RFQ_REQUEST_TYPE,
						payload: rfq.encodeRequest(request)
					});
				await p.until(() => answers.length === 3, 'every answer');
				expect(answers.filter((given) => given).length).to.equal(1);
				expect(await p.view()).to.include({ walletsSats: ALL });
			});

			it('are full with a switch that was signed weeks ago and is not over', async () => {
				const clock = { now: Number(NOW) * 1000 };
				const p = await up({ ...RULES, clock, prices: new Map() });
				const trades = new Trades(viewOf(p.rows), () => clock.now, 600);
				const x = await retained(
					{ toAsset: true, giverStore: () => trades.counted() },
					COINS
				);
				await sign(x.giver);
				// 579 units, each worth 1,000 sats.
				const [{ assetId }] = x.w.terms.units.issuances;
				for (const n of [0x61, 0x62, 0x63])
					await put(p, await coinOf(n, 9_000_000n), { assetId });
				clock.now += 40 * 24 * HOUR;
				p.prices.set(assetId, { rate: RATE / 1000, time: clock.now });
				await p.offer(offerOf({ assetId }));
				expect(await p.view()).to.include({ walletsSats: 0 });
				for (const state of ['pending', 'released', 'funded']) {
					p.channels.splice(0);
					p.channels.push({
						...row(MOST),
						channelId: Buffer.from(ctxOf(x.w.giver).channelId, 'hex'),
						peerPubkey: WALLET,
						state: 'NORMAL',
						conversion: {
							state,
							attempt: x.w.attempt.toString('hex'),
							direction: 'to-asset'
						}
					} as ChannelRow);
					expect(await p.view(), state).to.include({ walletsSats: 579_000 });
				}
				// With 224 in another channel there is room for these 197 and no more.
				units(p, 224, { assetId: Buffer.from(assetId, 'hex') });
				expect(await word(p, MOST, assetId)).to.equal(undefined);
				expect(await p.view()).to.include({ walletsSats: ALL });
				expect(await word(p, LEAST, assetId)).to.equal('primary-full');
			});

			it('count a channel that closes until what is this side\u{2019}s own there is home', async () => {
				const p = await up();
				const channelId = units(p, 803_001, {
					info: { state: 'FORCE_CLOSED' },
					row: { ...row(MOST), state: 'FORCE_CLOSED' }
				});
				expect(await p.view()).to.include({ walletsSats: 803_001 });
				expect(await word(p)).to.equal('primary-full');
				viewOf(p.rows).set(
					`ln/tap/recovery/v1/job/${channelId}/${'5a'.repeat(32)}`,
					JSON.stringify({ version: 1, status: 'complete', outputs: [] })
				);
				p.node.emit('block:processed', ++p.chain.height);
				await p.until(
					async () => (await p.view()).walletsSats === 0,
					'the end of the close'
				);
				expect(await word(p)).to.equal(undefined);
			});

			it('are warned of from four fifths on', async () => {
				const p = await up();
				units(p, 799_999);
				expect(codes(await p.view())).not.to.include('PRIMARY_FULL');
				units(p, 1);
				expect(warned(await p.view(), 'PRIMARY_FULL')).to.deep.equal({
					code: 'PRIMARY_FULL',
					assetId: null,
					direction: 'out',
					since: null,
					has: 800_000,
					needs: ALL
				});
			});

			it('have no most where nothing is limited, and are counted all the same', () =>
				free(async (p) => {
					units(p, 3_000_000);
					const view = await p.view();
					expect(view).to.include({
						walletsSats: 3_000_000,
						mostWalletsSats: null
					});
					expect(codes(view)).not.to.include('PRIMARY_FULL');
					expect(await word(p)).to.equal(undefined);
				}));
		});

		describe('POST /primary/wallets', () => {
			const OTHER = '03' + 'cd'.repeat(32);
			const name = (
				p: Primary,
				wallets: string[] | null
			): Promise<AssetExtensionPrimary> =>
				p.post('/primary/wallets', { wallets });

			it('names whom units are sold to by a switch, and on a network with limits nobody is without it', async () => {
				const p = await up(RULES, null);
				const view = await p.view();
				expect(view.named).to.equal(null);
				expect(warned(view, 'WALLET_NOT_NAMED')).to.include({
					direction: 'out'
				});
				expect(await word(p)).to.equal('not-named');
				await goesOn(p);

				const others = await name(p, [OTHER]);
				expect(others.named).to.deep.equal([OTHER]);
				expect(codes(others)).not.to.include('WALLET_NOT_NAMED');
				expect(await word(p)).to.equal('not-named');
				await goesOn(p);
				expect(
					(await name(p, [OTHER, WALLET.toUpperCase(), WALLET])).named
				).to.deep.equal([OTHER, WALLET]);
				expect(await word(p)).to.equal(undefined);
				expect((await name(p, null)).named).to.equal(null);
				expect(await word(p)).to.equal('not-named');
				// An offer that sells nothing needs nobody.
				await p.offer(offerOf({ maxUnitsOut: '0' }));
				expect(codes(await p.view())).not.to.include('WALLET_NOT_NAMED');
			});

			it('holds on every other network too once there is a list, and one that does not read names nobody', () =>
				free(async (p) => {
					expect(await word(p)).to.equal(undefined);
					expect(codes(await p.view())).not.to.include('WALLET_NOT_NAMED');
					await name(p, []);
					expect(await word(p)).to.equal('not-named');
					await name(p, [WALLET]);
					expect(await word(p)).to.equal(undefined);
					viewOf(p.rows).set('app/1/wallets', '["02');
					expect(await word(p)).to.equal('not-named');
					const view = await p.view();
					expect(view.named).to.equal(null);
					expect(codes(view)).to.include('RECORDS_UNREADABLE');
				}));

			it('is there after a restart, and takes a whole list of node IDs and nothing else', async () => {
				const p = await up();
				for (const body of [
					{},
					{ wallets: WALLET },
					{ wallets: [WALLET.slice(2)] },
					{ wallets: ['04' + WALLET.slice(2)] },
					{ wallets: [7] },
					{ wallets: [WALLET], more: 1 },
					{ wallets: Array.from({ length: 1_001 }, () => WALLET) }
				])
					expect(await p.refused('/primary/wallets', body)).to.include({
						code: 'INVALID_PARAMS'
					});
				await p.rebuild();
				expect((await p.view()).named).to.deep.equal([WALLET]);
			});
		});

		describe('one asset', () => {
			const B = 'b2'.repeat(32);
			const both = (more: object = {}): Parameters<Primary['offer']> => [
				offerOf(),
				offerOf({ assetId: B, ...more })
			];

			it('is all that a primary sells, beside any number that it only takes back', async () => {
				const p = await up();
				const before = allRows(p.rows);
				expect(
					await p.refused('/primary/offers', { offers: both() })
				).to.include({ code: 'ONE_ASSET_ONLY', status: 409 });
				expect(allRows(p.rows)).to.deep.equal(before);
				for (const more of [
					{ maxUnitsOut: '0' },
					{ dailyUnits: { out: '0', in: '10000000' } }
				]) {
					const view = await p.offer(...both(more));
					expect(view.assets.map(({ offer }) => !!offer)).to.deep.equal([
						true,
						true
					]);
					expect(codes(view)).not.to.include('ONE_ASSET_ONLY');
					expect(await word(p)).to.equal(undefined);
				}
				await free(async (q) => {
					const view = await q.offer(...both());
					expect(view.assets.length).to.equal(2);
					expect(codes(view)).not.to.include('ONE_ASSET_ONLY');
				});
			});

			it('is none of two that were offered before there were limits, which it still takes back', () =>
				free(async (before) => {
					await before.offer(...both());
					before.prices.set(B, { rate: RATE, time: before.clock.now });
					await inFormat('newer', async () => {
						const p = await ruled(before);
						const view = await p.view();
						expect(warned(view, 'ONE_ASSET_ONLY')).to.include({
							assetId: null,
							direction: 'out'
						});
						expect(view.assets.map(({ offer }) => !!offer)).to.deep.equal([
							true,
							true
						]);
						const holds = units(p, 5_000);
						// What it says of an asset that it does not sell.
						expect(await word(p)).to.equal('no-price');
						expect(await p.word(p.toBePaid(1_000))).not.to.equal(undefined);
						expect(await p.word(p.toPay(1_000))).to.equal(undefined);
						expect(await p.word(p.toBitcoin(holds))).to.equal(undefined);
						await p.offer(offerOf());
						expect(await word(p)).to.equal(undefined);
					});
				}));
		});

		describe('the asset', () => {
			/** The one coin of a primary, of an asset that was issued otherwise. */
			const issued = async (
				change: (first: proof.Proof) => Partial<proof.Proof>
			): Promise<Coin> => {
				const coin = await coinOf(0x70, 5_000_000n);
				const first = proof.fileLastProof(proof.decodeFile(coin.file));
				return {
					...coin,
					file: proof.encodeFile(
						proof.newFile(0, [{ ...first, ...change(first) }])
					)
				};
			};

			it('was issued since 2 December 2026, by the height of its block and by the time in it', async () => {
				for (const [blockHeight, timestamp, taken] of [
					[978_493, 1_796_229_686, true],
					[978_492, 1_796_229_686, false],
					[978_493, 1_796_229_685, false]
				] as const) {
					const p = await made({ ...RULES, network: 'mainnet' });
					await put(
						p,
						await issued(({ blockHeader }) => ({
							blockHeight,
							blockHeader: { ...blockHeader, timestamp }
						}))
					);
					if (taken) {
						const view = await p.offer(offerOf());
						expect(codes(view)).not.to.include('ASSET_NOT_TAKEN');
						continue;
					}
					expect(
						await p.refused('/primary/offers', { offers: [offerOf()] })
					).to.include({ code: 'ASSET_NOT_TAKEN', status: 409 });
					// It is taken back all the same.
					const view = await p.offer(offerOf({ maxUnitsOut: '0' }));
					expect(codes(view)).not.to.include('ASSET_NOT_TAKEN');
				}
			});

			it('has no group: one with a group that was offered before is sold no more, and still taken back', async () => {
				const grouped = await issued((first) => ({
					asset: { ...first.asset, groupKey: { groupPubKey: KEY } }
				}));
				await older(async () => {
					const before = await made({});
					await put(before, grouped);
					expect(codes(await before.offer(offerOf()))).not.to.include(
						'ASSET_NOT_TAKEN'
					);
					await inFormat('newer', async () => {
						const p = await ruled(before);
						expect(warned(await p.view(), 'ASSET_NOT_TAKEN')).to.include({
							assetId: ASSET,
							direction: 'out'
						});
						expect(await word(p)).to.equal('asset-not-taken');
						await goesOn(p);
						expect(
							await p.refused('/primary/offers', { offers: [offerOf()] })
						).to.include({ code: 'ASSET_NOT_TAKEN' });
					});
				});
			});
		});
	});
});
