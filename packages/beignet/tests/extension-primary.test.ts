import { expect } from 'chai';
import { lightning, rfq } from 'doberge';
import { inFormat } from '../../../tests/unit/joint_format';
import type { AssetExtensionOffer, AssetPrice } from '../src/extension';
import { Trades } from '../src/extension-trades';
import {
	conversionTermsDigest,
	conversionTermsOf
} from '../src/lightning-conversion-terms';
import {
	allRows,
	asset,
	engineFits,
	hostStore,
	plain,
	viewOf,
	type ChannelRow
} from './extension-harness';
import {
	ASSET,
	catchLooks,
	coinOf,
	coins,
	DAY,
	MIDNIGHT,
	NOON,
	offerOf,
	primaryUp,
	put,
	RATE,
	WALLET,
	type Coin,
	type Primary
} from './extension-primary-fixture';
import { NOW, termsContext } from './lightning-conversion-fixture';
import { COINS, ctxOf, retained, sign } from './lightning-conversion-signing';
import { FUNDED_ASSET, startedService } from './lightning-fakes';
import { OTHER, relayDiscovery } from './lightning-profile-fixture';

const B = 'b2'.repeat(32);
const DAY_KEY = `app/1/day/${DAY}`;
/** A channel of a million sats, half of them each side's. */
const MILLION: Partial<ChannelRow> = {
	fundingSatoshis: 1_000_000n,
	localBalanceMsat: 500_000_000n,
	remoteBalanceMsat: 500_000_000n,
	isOpener: false
};
/** The text of a refusal. */
const rejected = async (work: () => unknown): Promise<string> => {
	try {
		await work();
	} catch (error) {
		return (error as Error).message;
	}
	throw new Error('it was not refused');
};

describe('the primary of @doberge/beignet/extension', function () {
	this.timeout(60000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	/** What switches take of the primary's: units, a coin for each quote, and one that pays for it. */
	let stock: Coin[];
	before(async () => {
		stock = await Promise.all(
			Array.from({ length: 12 }, (_, n) => coinOf(n + 1, 9_000_000n))
		);
	});
	let undo: () => void;
	let running: Primary[];
	beforeEach(() => {
		undo = catchLooks();
		running = [];
	});
	afterEach(async () => {
		for (const primary of running) await primary.stop();
		undo();
	});
	const up = async (
		given: Parameters<typeof primaryUp>[0] = {}
	): Promise<Primary> => {
		const primary = await primaryUp(given);
		running.push(primary);
		for (const coin of stock) await put(primary, coin);
		await coins(primary, [9_000_000]);
		return primary;
	};
	/** The daemon starts again, over what the last one left. */
	const again = async (old: Primary): Promise<Primary> => {
		await old.stop();
		running = running.filter((each) => each !== old);
		const { clock, prices, rows, channels, node } = old;
		return up({ clock, prices, rows, channels, node });
	};

	let seed = 0x40;
	/** A bitcoin channel of a wallet's, of a million sats. */
	const bitcoin = (p: Primary): string => plain(p, ++seed, MILLION);
	/** A channel of a wallet's that holds so many units of this side's, and of the wallet's. */
	const units = (p: Primary, ours = 600_000n, theirs = 400_000n): string =>
		asset(p, ++seed, { units: [ours, theirs], row: MILLION });

	/** Each kind of quote there is, for a wallet with a channel of its own. */
	const KINDS: [
		name: string,
		direction: 'out' | 'in',
		request: (p: Primary) => rfq.QuoteRequest
	][] = [
		[
			'to be paid',
			'out',
			(p): rfq.QuoteRequest => {
				units(p);
				return p.toBePaid(1_000);
			}
		],
		[
			'to pay',
			'in',
			(p): rfq.QuoteRequest => {
				units(p);
				return p.toPay(1_000);
			}
		],
		[
			'to switch to the asset',
			'out',
			(p): rfq.QuoteRequest => p.toAsset(bitcoin(p))
		],
		[
			'to switch to bitcoin',
			'in',
			(p): rfq.QuoteRequest => p.toBitcoin(units(p))
		]
	];
	/** The kinds of quote that a wallet gets now. */
	const quoted = async (p: Primary): Promise<string[]> => {
		const got: string[] = [];
		for (const [name, , request] of KINDS)
			if (await p.ask(request(p))) got.push(name);
		return got;
	};
	/** The assets on the list that the daemon shows. */
	const onList = async (p: Primary): Promise<string[]> =>
		(await p.get<{ assetId: string }[]>('/assets')).map(
			({ assetId }) => assetId
		);
	const ALL = KINDS.map(([name]) => name);

	describe('what it offers', () => {
		it('is nothing until its operator says so', async () => {
			const p = await up();
			expect(await quoted(p)).to.deep.equal([]);
			expect(await onList(p)).to.deep.equal([]);
		});

		it('is the whole list that was given last, also after a restart', async () => {
			let p = await up({
				prices: new Map([
					[ASSET, { rate: RATE, time: NOON }],
					[B, { rate: RATE, time: NOON }]
				])
			});
			const offers = [offerOf(), offerOf({ assetId: B, maxUnitsIn: '0' })];
			const listed = async (): Promise<unknown[]> =>
				(await p.view()).assets.map(({ offer }) => offer);
			expect((await p.offer(...offers)).assets[1].offer).to.deep.equal(
				offers[1]
			);
			p = await again(p);
			expect(await listed()).to.deep.equal(offers);
			expect(await quoted(p)).to.deep.equal(ALL);
			await p.offer(offers[1]);
			expect(await quoted(p)).to.deep.equal([]);
			expect(await onList(p)).to.deep.equal([B]);
			await p.offer();
			p = await again(p);
			expect(await onList(p)).to.deep.equal([]);
		});

		it('takes one number for the day, and names half a channel where no room is named', async () => {
			const p = await up();
			const { room: _room, ...offer } = offerOf({ maxUnitsOut: '7' });
			const answer = await p.post<Awaited<ReturnType<Primary['view']>>>(
				'/primary/offers',
				{
					offers: [{ ...offer, assetId: ASSET.toUpperCase(), dailyUnits: '9' }]
				}
			);
			expect(answer.assets[0].offer).to.deep.equal({
				...offer,
				dailyUnits: { out: '9', in: '9' },
				room: { sharePpm: 500_000, maxUnits: '7' }
			});
		});

		it('takes the least and the most of each number', async () => {
			const p = await up();
			const most = String(2n ** 64n - 1n);
			for (const offer of [
				offerOf({
					spreadPpm: 0,
					maxUnitsOut: '0',
					maxUnitsIn: '0',
					dailyUnits: { out: '0', in: '0' },
					room: { sharePpm: 0, maxUnits: '0' }
				}),
				offerOf({
					spreadPpm: 500_000,
					maxUnitsOut: most,
					maxUnitsIn: most,
					dailyUnits: { out: most, in: most },
					room: { sharePpm: 1_000_000, maxUnits: most }
				})
			])
				expect((await p.offer(offer)).assets[0].offer).to.deep.equal(offer);
		});

		it('is refused whole for one mistake, by the name of the field and never its value', async () => {
			const p = await up();
			await p.offer(offerOf());
			const before = allRows(p.rows);
			const { dailyUnits: _none, ...uncapped } = offerOf({ assetId: B });
			const wrong = (more: object): object[] => [
				offerOf(),
				{ ...offerOf({ assetId: B }), ...more }
			];
			const UNITS = [
				'-1',
				'1.5',
				'',
				'01',
				'1e3',
				' 1',
				'99999999999999999999',
				5
			];
			for (const [name, offers, code = 'INVALID_PARAMS'] of [
				['offers', undefined],
				['offers', offerOf()],
				['offers', Array.from({ length: 21 }, () => offerOf())],
				['offer', [null]],
				['offers', [offerOf(), offerOf({ assetId: ASSET.toUpperCase() })]],
				['offer', wrong({ price: 5 })],
				...['', 'zz', B + '00', '0'.repeat(64), 5, undefined].map(
					(assetId): [string, unknown] => ['assetId', wrong({ assetId })]
				),
				...[-1, 500_001, 0.5, '5', null, undefined].map(
					(spreadPpm): [string, unknown] => ['spreadPpm', wrong({ spreadPpm })]
				),
				...UNITS.flatMap((value): [string, unknown][] => [
					['maxUnitsOut', wrong({ maxUnitsOut: value })],
					['maxUnitsIn', wrong({ maxUnitsIn: value })],
					['dailyUnits.out', wrong({ dailyUnits: { out: value, in: '1' } })],
					['dailyUnits.in', wrong({ dailyUnits: { out: '1', in: value } })],
					['room.maxUnits', wrong({ room: { sharePpm: 1, maxUnits: value } })]
				]),
				['maxUnitsOut', wrong({ maxUnitsOut: undefined })],
				['dailyUnits', wrong({ dailyUnits: { out: '1', in: '1', all: '1' } })],
				['room', wrong({ room: null })],
				[
					'room.sharePpm',
					wrong({ room: { sharePpm: 1_000_001, maxUnits: '1' } })
				],
				['room.maxUnits', wrong({ room: { sharePpm: 1 } })],
				['limit', [uncapped], 'CAP_MISSING'],
				['limit', wrong({ dailyUnits: null }), 'CAP_MISSING'],
				['limit', wrong({ dailyUnits: { out: '1' } }), 'CAP_MISSING'],
				['limit', wrong({ dailyUnits: { in: '1' } }), 'CAP_MISSING']
			] as [string, unknown, string?][]) {
				const refused = await p.refused('/primary/offers', { offers });
				expect(refused.code, JSON.stringify(offers)).to.equal(code);
				expect(refused.message).to.contain(name);
				expect(refused.message).not.to.match(/99999999|zz|1e3/);
				expect(allRows(p.rows)).to.deep.equal(before);
			}
			expect(await quoted(p)).to.deep.equal(ALL);
		});

		it('is without an offer that does not read any more, which it says', async () => {
			let p = await up();
			await p.offer(offerOf(), offerOf({ assetId: B }));
			viewOf(p.rows).set(`app/1/offer/${B}`, '{"assetId":"');
			p = await again(p);
			expect(await quoted(p)).to.deep.equal(ALL);
			const { assets, warnings } = await p.view();
			expect(assets.map(({ assetId }) => assetId)).to.deep.equal([ASSET]);
			expect(
				warnings.filter(({ code }) => code === 'RECORDS_UNREADABLE')
			).to.deep.equal([
				{
					code: 'RECORDS_UNREADABLE',
					assetId: B,
					direction: null,
					since: null,
					has: null,
					needs: null
				}
			]);
		});

		it('sells below its price and buys above it, by the spread', async () => {
			const p = await up();
			await p.offer(offerOf({ spreadPpm: 10_000 }));
			const sold = await p.ask(p.toAsset(bitcoin(p)));
			const bought = await p.ask(p.toBitcoin(units(p)));
			const perBitcoin = ({ coefficient, scale }: rfq.FixedPoint): number =>
				Number(coefficient) / 10 ** scale;
			expect(perBitcoin(sold!.inAssetRate)).to.equal(99_000_000);
			expect(perBitcoin(bought!.outAssetRate)).to.equal(101_000_000);
		});

		it('brings units of its own to a switch, by the room of the offer', async () => {
			const p = await up();
			for (const [room, expected] of [
				[{ sharePpm: 0, maxUnits: '100000' }, undefined],
				[{ sharePpm: 500_000, maxUnits: '100000' }, 100_000n],
				// It sells 479,501, and brings 250,000 to 720,499 beside them: of a
				// coin that is larger, the middle.
				[{ sharePpm: 200_000, maxUnits: '1000000' }, 485_249n]
			] as [AssetExtensionOffer['room'], bigint?][]) {
				await p.offer(offerOf({ room }));
				const request = p.toAsset(bitcoin(p));
				const ask = {
					type: 65_539n,
					value: Buffer.from('01' + 'ff'.repeat(8), 'hex')
				};
				const answer = await p.ask({
					...request,
					unknownOddTypes: [...request.unknownOddTypes!, ask]
				});
				const [brought] = answer!.unknownOddTypes ?? [];
				expect(
					brought && brought.value.readBigUInt64BE(1),
					JSON.stringify(room)
				).to.equal(expected);
			}
		});
	});

	describe('an old price', () => {
		for (const [name, , request] of KINDS)
			it(`gives no quote ${name}, and the next price does`, async () => {
				const p = await up();
				await p.offer(offerOf());
				const [first, second] = [request(p), request(p)];
				p.clock.now = NOON + 120_000;
				expect(await p.ask(first)).not.to.equal(undefined);
				p.clock.now += 1;
				expect(await p.ask(second)).to.equal(undefined);
				await p.price();
				expect(await p.ask(second)).not.to.equal(undefined);
				// The app has none now: that counts from its answer on.
				p.prices.set(ASSET, null);
				await p.look();
				expect(await p.ask(request(p))).to.equal(undefined);
			});

		it('is not shown to a wallet, which still finds the asset on the list', async () => {
			const p = await up();
			await p.offer(offerOf());
			const wallet = startedService([
				{ pubkey: OTHER.toString('hex'), remoteInit: {} }
			]);
			const shown = async (): Promise<boolean[]> => {
				relayDiscovery(
					{ node: wallet.node, key: WALLET },
					{ node: p.node, key: OTHER.toString('hex') }
				);
				const listed = await wallet.service.listPeerAssetIds(OTHER);
				expect(listed).to.deep.equal([FUNDED_ASSET]);
				const { bid, ask } = await wallet.service.peerAssetOffer(
					OTHER,
					FUNDED_ASSET
				);
				return [!!bid, !!ask];
			};
			expect(await shown()).to.deep.equal([true, true]);
			p.clock.now += 120_001;
			expect(await shown()).to.deep.equal([false, false]);
			await p.price();
			await p.post('/primary/stop', {});
			expect(await shown()).to.deep.equal([false, false]);
			await p.post('/primary/resume', {});
			expect(await shown()).to.deep.equal([true, true]);
			wallet.service.close();
		});

		it('leaves the quotes from before it as they are', async () => {
			const p = await up();
			await p.offer(offerOf());
			const channel = units(p);
			const quote = await p.ask(p.toBePaid(1_000));
			const unused = await p.ask(p.toBePaid(1_000));
			p.clock.now += 599_000;
			expect(await p.ask(p.toBePaid(1_000))).to.equal(undefined);
			p.paid(quote!, 1_000, channel).fulfil();
			expect((await p.view()).assets[0].today.out.used).to.equal('1000');
			p.clock.now += 1_000;
			expect(await rejected(() => p.paid(unused!, 1_000, channel))).to.match(
				/expired/
			);
		});

		it('is asked for as the primary starts, every 30 seconds, and at once for a new asset', async () => {
			const asked: string[] = [];
			const options = {
				price: (assetId: string): AssetPrice => {
					asked.push(assetId);
					return { rate: RATE, time: NOON };
				}
			};
			let p = await up({ options });
			expect(asked).to.deep.equal([]);
			await p.offer(offerOf());
			expect(asked).to.deep.equal([ASSET]);
			await p.look();
			expect(asked).to.deep.equal([ASSET, ASSET]);
			await p.offer(offerOf(), offerOf({ assetId: B }));
			expect(asked.slice(2)).to.include(B);
			await p.stop();
			running = [];
			asked.length = 0;
			p = await up({ options, rows: p.rows });
			expect(asked.sort()).to.deep.equal([ASSET, B].sort());
		});

		it('is asked for anew for an asset that comes back on the list, and for all after a stop, and none counts until the app has answered', async () => {
			let hold: Promise<void> | undefined;
			let go = (): void => undefined;
			const holding = (): void => {
				hold = new Promise((resolve) => (go = resolve));
			};
			const p = await up({
				options: {
					price: async (): Promise<AssetPrice> => {
						await hold;
						return { rate: RATE, time: NOON };
					}
				}
			});
			await p.offer(offerOf(), offerOf({ assetId: B }));
			units(p);
			const reasons = async (): Promise<(string | null | undefined)[]> =>
				(await p.view()).assets.map(({ price }) => price?.reason);
			expect(await reasons()).to.deep.equal([null, null]);
			await p.offer(offerOf({ assetId: B }));
			holding();
			// The one that was on the list goes on.
			await p.offer(offerOf(), offerOf({ assetId: B }));
			expect(await reasons()).to.deep.equal(['PRICE_MISSING', null]);
			expect(await p.ask(p.toBePaid(1_000))).to.equal(undefined);
			go();
			await p.view();
			expect(await reasons()).to.deep.equal([null, null]);
			expect(await p.ask(p.toBePaid(1_000))).not.to.equal(undefined);
			await p.post('/primary/stop', {});
			const resume = (): Promise<Awaited<ReturnType<Primary['view']>>> =>
				p.post('/primary/resume', {});
			holding();
			const resumed = resume();
			expect(await quoted(p)).to.deep.equal([]);
			go();
			// Its answer says that wallets can trade again.
			const { stopped, assets } = await resumed;
			expect(stopped).to.equal(null);
			expect(assets.map(({ price }) => price?.reason)).to.deep.equal([
				null,
				null
			]);
			expect(await quoted(p)).to.deep.equal(ALL);
			// The brake holds that is pulled while a resume waits for a price.
			holding();
			const late = resume();
			await p.post('/primary/stop', {});
			go();
			expect((await late).stopped).to.equal(NOON);
			expect(await quoted(p)).to.deep.equal([]);
		});

		it('is no more what the stop was for once it is lifted, though the app answers late what it was asked before', async () => {
			const answers: ((price: AssetPrice) => void)[] = [];
			const p = await up({
				options: {
					price: (): Promise<AssetPrice> =>
						new Promise((resolve) => void answers.push(resolve))
				}
			});
			const wrong: AssetPrice = { rate: RATE, time: NOON };
			await p.offer(offerOf());
			answers[0](wrong);
			await p.view();
			await p.look();
			expect(await quoted(p)).to.deep.equal(ALL);
			await p.post('/primary/stop', {});
			const resumed = p.post('/primary/resume', {});
			await p.until(() => answers.length === 3, 'a new question');
			answers[1](wrong);
			await p.view();
			expect(await quoted(p)).to.deep.equal([]);
			answers[2]({ rate: 2 * RATE, time: NOON });
			await resumed;
			const { outAssetRate } = (await p.ask(p.toBitcoin(units(p))))!;
			expect(
				Number(outAssetRate.coefficient) / 10 ** outAssetRate.scale
			).to.equal(2 * RATE);
		});

		it('is every price without the option, which the operator is told', async () => {
			const p = await up({ options: { price: undefined } });
			const { warnings } = await p.offer(offerOf());
			expect(await quoted(p)).to.deep.equal([]);
			expect(warnings.find(({ code }) => code === 'PRICE_MISSING')).to.include({
				assetId: ASSET,
				since: NOON
			});
		});
	});

	describe('the cap of a day', () => {
		const capped = (
			cap: number,
			more: Partial<AssetExtensionOffer> = {}
		): AssetExtensionOffer =>
			offerOf({ dailyUnits: { out: String(cap), in: String(cap) }, ...more });
		/** Whether a wallet is still quoted so many units in a direction, and one more is refused. */
		const left = async (
			p: Primary,
			direction: 'out' | 'in',
			most: number
		): Promise<void> => {
			const ask = (count: number): Promise<unknown> =>
				p.ask(direction === 'out' ? p.toBePaid(count) : p.toPay(count));
			expect(await ask(most + 1), `${most + 1} ${direction}`).to.equal(
				undefined
			);
			if (most)
				expect(await ask(most), `${most} ${direction}`).not.to.equal(undefined);
		};

		it('is what payments may move in a direction, with the quotes that are out', async () => {
			const p = await up();
			await p.offer(capped(10_000));
			const channel = units(p);
			const one = await p.ask(p.toBePaid(6_000));
			const two = await p.ask(p.toBePaid(3_000));
			// They hold their room while they live, and once they have traded.
			const paying = p.paid(one!, 6_000, channel);
			paying.fulfil();
			const { today } = (await p.view()).assets[0];
			expect(today).to.deep.equal({
				out: { used: '6000', left: '4000' },
				in: { used: '0', left: '10000' },
				reason: null
			});
			await left(p, 'out', 1_000);
			// One that failed gives its room back once the quote has run out.
			p.paid(two!, 3_000, channel).fail();
			p.clock.now += 600_000;
			await p.price();
			await left(p, 'out', 4_000);
			// Buying has a cap of its own.
			await left(p, 'in', 10_000);
		});

		it('counts what a wallet pays with units too', async () => {
			const p = await up();
			await p.offer(capped(10_000));
			const channel = units(p);
			const quote = await p.ask(p.toPay(7_000));
			p.pays(quote!, 7_000, channel).fulfil();
			await left(p, 'in', 3_000);
			await left(p, 'out', 10_000);
		});

		it('has a word for a payment that it leaves no room: another day, the end of the quotes that are out, or never', async () => {
			const p = await up();
			await p.offer(capped(10_000));
			const channel = units(p);
			for (const [name, ask, trade] of [
				['to be paid', p.toBePaid, p.paid],
				['to pay', p.toPay, p.pays]
			] as const) {
				const word = (amount: number): Promise<string | undefined> =>
					p.word(ask(amount));
				expect(await word(10_001), name).to.equal('primary-short');
				trade((await p.ask(ask(1_000)))!, 1_000, channel).fulfil();
				expect(await word(10_001), name).to.equal('primary-short');
				// All of a whole day's, or one more than is left of this one.
				expect(await word(10_000), name).to.equal('daily-limit');
				expect(await word(9_001), name).to.equal('daily-limit');
				expect(await word(8_999), name).to.equal(undefined);
				expect(await word(9_000), name).to.equal('live-quote');
				expect(await word(9_001), name).to.equal('daily-limit');
				p.clock.now += 600_000;
				await p.price();
				expect(await word(9_000), name).to.equal(undefined);
			}
			p.clock.now = MIDNIGHT + 600_000;
			await p.price();
			expect(await p.word(p.toBePaid(10_000))).to.equal(undefined);
			expect(await p.word(p.toPay(10_000))).to.equal(undefined);
		});

		it('has the same words for a switch, either way', async () => {
			const p = await up();
			// Each is one of a million units.
			for (const [name, request, ask, trade] of [
				[
					'to the asset',
					(): rfq.QuoteRequest => p.toAsset(bitcoin(p)),
					p.toBePaid,
					p.paid
				],
				[
					'to bitcoin',
					(): rfq.QuoteRequest => p.toBitcoin(units(p)),
					p.toPay,
					p.pays
				]
			] as const) {
				await p.offer(capped(999_999));
				expect(await p.word(request()), name).to.equal('primary-short');
				await p.offer(capped(1_000_000));
				const channel = units(p);
				trade((await p.ask(ask(1_000)))!, 1_000, channel).fulfil();
				expect(await p.word(request()), name).to.equal('daily-limit');
				await p.offer(capped(1_001_000));
				expect(await p.word(request()), name).to.equal(undefined);
				expect(await p.word(request()), name).to.equal('live-quote');
			}
		});

		it('is filled by a switch that is quoted, for all that the channel buys', async () => {
			const p = await up();
			await p.offer(capped(1_500_000));
			units(p);
			expect(await p.ask(p.toAsset(bitcoin(p)))).not.to.equal(undefined);
			expect(await p.ask(p.toAsset(bitcoin(p)))).to.equal(undefined);
			await left(p, 'out', 500_000);
		});

		it('is filled by a switch that was signed and by payments together, over a restart', async () => {
			// A switch between two hosts of the package's own fixtures, whose
			// clock begins at 1,000 seconds: the primary's keeps its records
			// where the module does.
			const clock = { now: Number(NOW) * 1000 };
			let p = await up({ clock, prices: new Map() });
			const trades = new Trades(viewOf(p.rows), () => clock.now, 600);
			const x = await retained(
				{ toAsset: true, giverStore: () => trades.counted() },
				COINS
			);
			await sign(x.giver);
			// 579 units for the wallet's 600,000 sats.
			const [{ assetId }] = x.w.terms.units.issuances;
			const id = Buffer.from(assetId, 'hex');
			const channel = asset(p, ++seed, {
				assetId: id,
				units: [5_000n, 5_000n],
				row: MILLION
			});
			clock.now += 120_000;
			p.prices.set(assetId, { rate: RATE, time: clock.now });
			await p.offer(capped(1_000, { assetId }));
			expect((await p.view()).assets[0].today.out).to.deep.equal({
				used: '579',
				left: '421'
			});
			// It is under way for as long as the engine says so.
			p.channels.push({
				...MILLION,
				channelId: Buffer.from(ctxOf(x.w.giver).channelId, 'hex'),
				peerPubkey: WALLET,
				state: 'NORMAL',
				conversion: {
					state: 'released',
					attempt: x.w.attempt.toString('hex'),
					direction: 'to-asset'
				}
			} as ChannelRow);
			expect((await p.view()).assets[0].underWay).to.deep.equal({
				out: { units: '579', sats: 582_000 },
				in: { units: '0', sats: 0 }
			});
			p.channels.pop();
			expect(await p.ask(p.toBePaid(422, assetId))).to.equal(undefined);
			const quote = await p.ask(p.toBePaid(300, assetId));
			p.paid(quote!, 300, channel).fulfil();
			p = await again(p);
			expect((await p.view()).assets[0].today.out).to.deep.equal({
				used: '879',
				left: '121'
			});
			expect(await p.ask(p.toBePaid(122, assetId))).to.equal(undefined);
			expect(await p.ask(p.toBePaid(121, assetId))).not.to.equal(undefined);
		});

		it('a switch back whose units do not pay its fee has no bitcoin under way, and takes none off what else is', async () => {
			const clock = { now: Number(NOW) * 1000 };
			const p = await up({ clock, prices: new Map() });
			const trades = new Trades(viewOf(p.rows), () => clock.now, 600);
			// 410 units worth 10 sats, and a fee of 3,000.
			const x = await retained(
				{
					toAsset: false,
					rate: { coefficient: 4_100_000_000n, scale: 0 },
					giverStore: (made) => {
						made.transaction((tx) => {
							for (const key of tx.keys(''))
								viewOf(p.rows).set(`ln/${key}`, tx.get(key)!);
						});
						return trades.counted();
					}
				},
				COINS
			);
			await sign(x.giver);
			const [{ assetId }] = x.w.terms.units.issuances;
			const channel = asset(p, ++seed, {
				assetId: Buffer.from(assetId, 'hex'),
				units: [5_000n, 5_000n],
				row: MILLION
			});
			clock.now += 120_000;
			p.prices.set(assetId, { rate: RATE, time: clock.now });
			await p.offer(capped(10_000, { assetId }));
			p.channels.push({
				...MILLION,
				channelId: Buffer.from(ctxOf(x.w.giver).channelId, 'hex'),
				peerPubkey: WALLET,
				state: 'NORMAL',
				auxiliary: true,
				conversion: {
					state: 'released',
					attempt: x.w.attempt.toString('hex'),
					direction: 'to-plain'
				}
			} as ChannelRow);
			const under = async (): Promise<unknown> =>
				(await p.view()).assets[0].underWay!.in;
			expect(await under()).to.deep.equal({ units: '410', sats: 0 });
			const quote = await p.ask(p.toPay(1_000, assetId));
			p.pays(quote!, 1_000, channel, assetId);
			expect(await under()).to.deep.equal({ units: '1410', sats: 1_000 });
		});

		it('is a new one at 00:00 UTC, which holds the quotes and payments that go on', async () => {
			const p = await up();
			await p.offer(capped(10_000));
			const channel = units(p);
			p.clock.now = MIDNIGHT - 60_000;
			await p.price();
			const early = p.paid((await p.ask(p.toBePaid(6_000)))!, 6_000, channel);
			const late = p.paid((await p.ask(p.toBePaid(3_000)))!, 3_000, channel);
			early.fulfil();
			expect(await p.ask(p.toBePaid(1_001))).to.equal(undefined);
			p.clock.now = MIDNIGHT;
			await p.price();
			expect(await p.ask(p.toBePaid(7_001))).to.equal(undefined);
			expect((await p.view()).day).to.equal('2026-12-28');
			late.fulfil();
			const { today } = (await p.view()).assets[0];
			expect(today.out).to.deep.equal({ used: '3000', left: '7000' });
			await left(p, 'out', 7_000);
		});

		it('is not passed by a list that is given again, nor by an asset taken off it and put back', async () => {
			const p = await up();
			await p.offer(capped(10_000));
			const channel = units(p);
			p.paid((await p.ask(p.toBePaid(6_000)))!, 6_000, channel).fulfil();
			await p.offer();
			const [gone] = (await p.view()).assets;
			expect([gone.offer, gone.today.out]).to.deep.equal([
				null,
				{ used: '6000', left: null }
			]);
			await p.offer(capped(10_000));
			expect(await p.ask(p.toBePaid(4_001))).to.equal(undefined);
			// Below what is traded already: nothing more, and no less than that.
			await p.offer(capped(5_000));
			expect(await p.ask(p.toBePaid(1))).to.equal(undefined);
			expect((await p.view()).assets[0].today.out.left).to.equal('0');
		});

		it('leaves nothing on a day whose count does not read, and is there again on the next', async () => {
			const p = await up();
			await p.offer(offerOf());
			viewOf(p.rows).set(DAY_KEY, '{');
			expect(await quoted(p)).to.deep.equal([]);
			const { assets, warnings } = await p.view();
			expect(assets[0].today).to.deep.equal({
				out: { used: null, left: null },
				in: { used: null, left: null },
				reason: 'RECORDS_UNREADABLE'
			});
			expect(warnings.map(({ code }) => code)).to.include('RECORDS_UNREADABLE');
			p.clock.now = MIDNIGHT;
			await p.price();
			expect(await quoted(p)).to.deep.equal(ALL);
		});

		it('or a limit at a time of 0 stops one direction, where there is no price then, and leaves the other', async () => {
			const p = await up();
			for (const [more, open] of [
				[{ maxUnitsOut: '0' }, 'in'],
				[{ maxUnitsIn: '0' }, 'out'],
				[{ dailyUnits: { out: '0', in: '10000000' } }, 'in'],
				[{ dailyUnits: { out: '10000000', in: '0' } }, 'out']
			] as [Partial<AssetExtensionOffer>, 'out' | 'in'][]) {
				await p.offer(offerOf(more));
				for (const [name, direction, request] of KINDS)
					expect(
						await p.word(request(p)),
						`${name} ${JSON.stringify(more)}`
					).to.equal(direction === open ? undefined : 'no-price');
			}
		});

		it('is not held by what one wallet was refused, and another one still trades', async () => {
			const p = await up();
			await p.offer(offerOf());
			units(p, 0n, 100_000n);
			// So many may a wallet hold that it has not used.
			for (let n = 0; n < 60; n++)
				expect(await p.word(p.toPay(100_000)), String(n)).to.equal(
					n < 8 ? undefined : 'live-quote'
				);
			expect(await p.word(p.toAsset(bitcoin(p)))).to.equal('live-quote');
			const another = OTHER.toString('hex');
			const channel = asset(p, ++seed, {
				units: [600_000n, 400_000n],
				info: { peerPubkey: another },
				row: { ...MILLION, peerPubkey: another }
			});
			const held = async (): Promise<unknown> =>
				(await p.view()).assets[0].quoted;
			expect(await held()).to.deep.equal({ out: '0', in: '800000' });
			for (const request of [p.toPay(1_000), p.toBitcoin(channel)])
				expect(await p.ask(request, another)).not.to.equal(undefined);
			expect(await held()).to.deep.equal({ out: '0', in: '1801000' });
		});

		it('is one for each asset: with that of one used up, two wallets still trade the other', async () => {
			const trades = async (mainnetRules: boolean): Promise<void> => {
				const p = await up({ mainnetRules });
				const another = OTHER.toString('hex');
				// Its init says which proofs it makes.
				p.node.peers.push({ pubkey: another, remoteInit: {} });
				if (mainnetRules)
					await p.post('/primary/wallets', { wallets: [WALLET, another] });
				for (const n of [0x21, 0x22, 0x23, 0x24])
					await put(p, await coinOf(n, 9_000_000n), { assetId: B });
				p.prices.set(B, { rate: RATE, time: p.clock.now });
				await p.offer(capped(10_000), offerOf({ assetId: B }));
				/** A channel with that wallet, which holds units of an asset or none. */
				const of = (peerPubkey: string, assetId?: string): string => {
					const row = { ...MILLION, peerPubkey };
					return assetId
						? asset(p, ++seed, {
								assetId: Buffer.from(assetId, 'hex'),
								units: [60_000n, 40_000n],
								info: { peerPubkey },
								row
							})
						: plain(p, ++seed, row);
				};
				const paying = of(WALLET, ASSET);
				const day = async (): Promise<unknown[]> =>
					(await p.view()).assets.map(({ today, can }) => [
						today.out,
						today.in,
						can.out.reason,
						can.in.reason
					]);
				// One wallet is paid all that the day has of the first, and the
				// other one is refused it.
				p.paid((await p.ask(p.toBePaid(10_000)))!, 10_000, paying).fulfil();
				const whole = { used: '0', left: '10000000' };
				expect(await day()).to.deep.equal([
					[
						{ used: '10000', left: '0' },
						{ used: '0', left: '10000' },
						'PRIMARY_DAILY_LIMIT',
						null
					],
					[whole, whole, null, null]
				]);
				for (const wallet of [WALLET, another]) {
					of(wallet, ASSET);
					expect(await p.word(p.toBePaid(1_000), wallet)).to.equal(
						'daily-limit'
					);
					expect(await p.word(p.toPay(1_000), wallet)).to.equal(undefined);
					const held = of(wallet, B);
					for (const request of [
						p.toBePaid(1_000, B),
						p.toPay(1_000, B),
						p.toBitcoin(held, B),
						p.toAsset(of(wallet), B)
					])
						expect(await p.word(request, wallet), wallet).to.equal(undefined);
				}
				// A payment in one counts to no other.
				const quote = await p.ask(p.toPay(500, B));
				p.pays(quote!, 500, of(WALLET, B), B).fulfil();
				const [first, second] = await day();
				expect(first).to.deep.include.members([{ used: '10000', left: '0' }]);
				expect(second).to.deep.equal([
					whole,
					{ used: '500', left: '9999500' },
					null,
					null
				]);
			};
			await inFormat('older', () => trades(false));
			await inFormat('newer', () => trades(true));
		});

		it('is not passed by a quote that was over and the one that got its room, when the clock is set back', async () => {
			for (const [back, restarts] of [
				...[1_000, 1_001, 300_000, 10_800_000].map(
					(ms) => [ms, false] as const
				),
				...[1_000, 300_000].map((ms) => [ms, true] as const)
			]) {
				let p = await up();
				await p.offer(capped(10_000));
				const channel = units(p);
				// The wallet picks how long its request is good for.
				const request = p.toBePaid(10_000);
				const over = await p.ask({
					...request,
					expiry: request.expiry + 3_600n
				});
				p.clock.now += 600_000;
				await p.price();
				const next = await p.ask(p.toBePaid(10_000));
				p.clock.now -= back;
				if (restarts) p = await again(p);
				const took = [over!, next!].map((quote) => {
					try {
						p.paid(quote, 10_000, channel).fulfil();
						return true;
					} catch {
						return false;
					}
				});
				// The module waits out a step of a second.
				expect(took, `${back} ${restarts}`).to.deep.equal([
					false,
					back === 1_000 && !restarts
				]);
			}
		});

		it('is not passed by requests that come at the same time', async () => {
			const p = await up();
			await p.offer(capped(1_500_000));
			units(p);
			const given: boolean[] = [];
			p.node.sendRawCustomMessage = (_peer: string, type: number): void =>
				void given.push(type === rfq.RFQ_ACCEPT_TYPE);
			const requests = [
				p.toAsset(bitcoin(p)),
				p.toAsset(bitcoin(p)),
				p.toBePaid(500_000),
				p.toBePaid(500_000)
			];
			for (const request of requests)
				p.node.emit('raw-custom-message', {
					peerPubkey: WALLET,
					type: rfq.RFQ_REQUEST_TYPE,
					payload: rfq.encodeRequest(request)
				});
			await p.until(() => given.length === requests.length, 'every answer');
			const { out } = (await p.view()).assets[0].quoted!;
			expect(Number(out)).to.be.within(500_000, 1_500_000);
		});

		it('leaves the limit at a time where that is the smaller', async () => {
			const p = await up();
			await p.offer(capped(10_000, { maxUnitsOut: '500', maxUnitsIn: '700' }));
			units(p);
			await left(p, 'out', 500);
			await left(p, 'in', 700);
		});
	});

	describe('a quote', () => {
		/** What is begun on a quote of each kind but the one to switch back. Each answers whether it was taken. */
		interface Begun {
			(p: Primary): Promise<boolean>;
		}
		const quotes = async (p: Primary): Promise<Begun[]> => {
			const channel = units(p);
			const home = bitcoin(p);
			const invoice = (await p.ask(p.toBePaid(2_000)))!;
			const toPay = (await p.ask(p.toPay(3_000)))!;
			const toSwitch = (await p.ask(p.toAsset(home)))!;
			const context = termsContext({
				channelId: home,
				peer: WALLET,
				isOpener: false,
				isInitiator: false,
				attempt: toSwitch.id
			});
			const stored = new lightning.QuoteBook(hostStore(p.rows)).get(
				Buffer.from(WALLET, 'hex'),
				toSwitch.id
			);
			const terms = conversionTermsOf(context, context.facts, stored!);
			const digest = conversionTermsDigest(JSON.stringify(terms));
			const taken =
				(work: (p: Primary) => unknown): Begun =>
				async (at) => {
					try {
						return (await work(at)) !== false;
					} catch {
						return false;
					}
				};
			return [
				taken((at) => at.paid(invoice, 2_000, channel)),
				taken((at) => at.pays(toPay, 3_000, channel)),
				taken((at) =>
					at
						.supply()!
						.auxiliaryChannels.dualFunding.verifyConversionTerms(
							context,
							terms,
							digest
						)
				)
			];
		};
		const taken = async (p: Primary, all: Begun[]): Promise<boolean[]> => {
			const was: boolean[] = [];
			for (const begin of all) was.push(await begin(p));
			return was;
		};
		const NONE = [false, false, false];

		it('is good while the primary runs', async () => {
			const p = await up();
			await p.offer(offerOf());
			expect(await taken(p, await quotes(p))).to.deep.equal([true, true, true]);
		});

		it('is over after ten minutes, also when the clock goes back by a second then, and however long was asked for', async () => {
			const p = await up();
			await p.offer(offerOf());
			const channel = units(p);
			const ask = (): Promise<rfq.QuoteAccept | undefined> => {
				const request = p.toBePaid(1_000);
				return p.ask({ ...request, expiry: request.expiry + 3_600n });
			};
			const quote = (await ask())!;
			p.clock.now += 600_000;
			await p.price();
			for (const back of [0, 1_000]) {
				p.clock.now -= back;
				expect(
					await rejected(() => p.paid(quote, 1_000, channel)),
					String(back)
				).to.match(/expired/);
			}
			await p.price();
			// The host stands still with the module until the clock is there again.
			expect((await ask())!.expiry - quote.expiry).to.equal(600n);
		});

		it('is none where the clock is set back while the host looks whether it can fund the switch', async () => {
			const p = await up();
			await p.offer(offerOf());
			const home = bitcoin(p);
			// The host reads the proofs of its units once the end of the quote is set.
			const { rows } = p;
			const { loadMetadata } = rows;
			rows.loadMetadata = (key): string | null => {
				if (key.includes('/proof/')) {
					rows.loadMetadata = loadMetadata;
					p.clock.now -= 3 * 3_600_000;
				}
				return loadMetadata.call(rows, key);
			};
			expect(await p.ask(p.toAsset(home))).to.equal(undefined);
			expect(p.clock.now).to.equal(NOON - 3 * 3_600_000);
			await p.price();
			const { expiry } = (await p.ask(p.toAsset(home)))!;
			expect(Number(expiry)).to.be.at.most(p.clock.now / 1000 + 600);
		});

		it('is none where a stop came and was lifted while the host looks whether it can fund the switch', async () => {
			const p = await up();
			await p.offer(offerOf());
			await p.price(2 * RATE);
			const home = bitcoin(p);
			const { wallet } = p as unknown as {
				wallet: { withSendLock<T>(work: () => Promise<T>): Promise<T> };
			};
			// The host waits while the wallet sends something else.
			let sent = (): void => undefined;
			const sending = wallet.withSendLock(
				() => new Promise<void>((resolve) => (sent = resolve))
			);
			const counted = p.ask(p.toAsset(home));
			for (let i = 0; i < 20; i++)
				await new Promise((resolve) => setImmediate(resolve));
			await p.post('/primary/stop', {});
			await p.price();
			await p.post('/primary/resume', {});
			sent();
			await sending;
			expect(await counted).to.equal(undefined);
			await p.price();
			const { inAssetRate } = (await p.ask(p.toAsset(home)))!;
			expect(
				Number(inAssetRate.coefficient) / 10 ** inAssetRate.scale
			).to.equal(RATE);
		});

		const ENDS: [what: string, end: (p: Primary) => Promise<Primary>][] = [
			['when the daemon starts again', (p) => again(p)],
			[
				'when the clock of the machine is set back',
				async (p): Promise<Primary> => {
					p.clock.now -= 1_001;
					return p;
				}
			]
		];
		for (const [what, end] of ENDS)
			it(`is over ${what}, and holds no room, while a payment under way goes on`, async () => {
				let p = await up();
				await p.offer(offerOf({ maxUnitsOut: '1500000' }));
				const channel = units(p);
				const under = (await p.ask(p.toBePaid(1_000)))!;
				const paying = p.paid(under, 1_000, channel);
				const before = await quotes(p);
				p = await end(p);
				await p.price();
				expect(await taken(p, before)).to.deep.equal(NONE);
				const [{ quoted: held, underWay }] = (await p.view()).assets;
				expect(held).to.deep.equal({ out: '1000', in: '0' });
				expect(underWay!.out.units).to.equal('1000');
				paying.fulfil(p);
				expect((await p.view()).assets[0].today.out.used).to.equal('1000');
				expect(await taken(p, await quotes(p))).to.deep.equal([
					true,
					true,
					true
				]);
			});

		it('is over with a stop, all but what is under way, for good, and over a restart', async () => {
			let p = await up();
			await p.offer(offerOf());
			const channel = units(p);
			const under = (await p.ask(p.toBePaid(1_000)))!;
			const before = await quotes(p);
			const paying = p.paid(under, 1_000, channel);
			const { stopped, assets } = await p.post<
				Awaited<ReturnType<Primary['view']>>
			>('/primary/stop', {});
			expect(stopped).to.equal(NOON);
			// What goes on, and no more than that.
			expect(assets[0].underWay).to.deep.equal({
				out: { units: '1000', sats: 1_355 },
				in: { units: '0', sats: 0 }
			});
			expect(await taken(p, before)).to.deep.equal(NONE);
			expect(await quoted(p)).to.deep.equal([]);
			paying.fulfil();
			p.clock.now += 1_000;
			p = await again(p);
			// A second stop keeps the time of the first.
			await p.post('/primary/stop', {});
			expect((await p.view()).stopped).to.equal(NOON);
			expect((await p.view()).assets[0].today.out.used).to.equal('1000');
			expect(await taken(p, before)).to.deep.equal(NONE);
			expect(await quoted(p)).to.deep.equal([]);
			expect(await onList(p)).to.deep.equal([ASSET]);
			const answer = await p.post<typeof p>('/primary/resume', {});
			expect(answer).to.include({ stopped: null });
			expect(await taken(p, before)).to.deep.equal(NONE);
			expect(await quoted(p)).to.deep.equal(ALL);
			expect(await taken(p, await quotes(p))).to.deep.equal([true, true, true]);
		});

		it('is none while a stop lasts, also after a change of the offers', async () => {
			const p = await up();
			await p.post('/primary/stop', {});
			await p.offer(offerOf());
			expect(await quoted(p)).to.deep.equal([]);
			await p.post('/primary/resume', {});
			expect(await quoted(p)).to.deep.equal(ALL);
		});
	});
});
