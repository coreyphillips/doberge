import { expect } from 'chai';
import { lightning, type rfq } from 'ts-tap';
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

describe('the primary of @ts-tap/beignet/extension', function () {
	this.timeout(60000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	/** What a switch takes of the primary's: units, and a coin that pays for it. */
	let stock: Coin;
	before(async () => {
		stock = await coinOf(1, 9_000_000n);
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
		await put(primary, stock);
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
	const OUT = ['to be paid', 'to switch to the asset'];
	const IN = ['to pay', 'to switch to bitcoin'];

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
				[{ sharePpm: 200_000, maxUnits: '1000000' }, 200_000n]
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
			const trades = new Trades(viewOf(p.rows), () => clock.now);
			const x = await retained(
				{ toAsset: true, giverStore: () => trades.counted() },
				COINS
			);
			await sign(x.giver);
			// 582 units for the wallet's 600,000 sats.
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
				used: '582',
				left: '418'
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
				out: { units: '582', sats: 585_000 },
				in: { units: '0', sats: 0 }
			});
			p.channels.pop();
			expect(await p.ask(p.toBePaid(419, assetId))).to.equal(undefined);
			const quote = await p.ask(p.toBePaid(300, assetId));
			p.paid(quote!, 300, channel).fulfil();
			p = await again(p);
			expect((await p.view()).assets[0].today.out).to.deep.equal({
				used: '882',
				left: '118'
			});
			expect(await p.ask(p.toBePaid(119, assetId))).to.equal(undefined);
			expect(await p.ask(p.toBePaid(118, assetId))).not.to.equal(undefined);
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

		it('or a limit at a time of 0 stops one direction, and leaves the other', async () => {
			const p = await up();
			for (const [more, kinds] of [
				[{ maxUnitsOut: '0' }, IN],
				[{ maxUnitsIn: '0' }, OUT],
				[{ dailyUnits: { out: '0', in: '10000000' } }, IN],
				[{ dailyUnits: { out: '10000000', in: '0' } }, OUT]
			] as [Partial<AssetExtensionOffer>, string[]][]) {
				await p.offer(offerOf(more));
				expect(await quoted(p), JSON.stringify(more)).to.deep.equal(kinds);
			}
		});

		it('leaves the limit at a time where that is the smaller', async () => {
			const p = await up();
			await p.offer(capped(10_000, { maxUnitsOut: '500', maxUnitsIn: '700' }));
			units(p);
			await left(p, 'out', 500);
			await left(p, 'in', 700);
		});
	});

	describe('a stop', () => {
		/** The host of the primary is asked for a switch on a quote it gave. */
		const begin = async (
			p: Primary,
			channelId: string,
			quote: rfq.QuoteAccept
		): Promise<unknown> => {
			const context = termsContext({
				channelId,
				peer: WALLET,
				isOpener: false,
				isInitiator: false,
				attempt: quote.id
			});
			const { dualFunding } = p.supply()!.auxiliaryChannels;
			const stored = new lightning.QuoteBook(hostStore(p.rows)).get(
				Buffer.from(WALLET, 'hex'),
				quote.id
			);
			const terms = conversionTermsOf(context, context.facts, stored!);
			return dualFunding.verifyConversionTerms(
				context,
				terms,
				conversionTermsDigest(JSON.stringify(terms))
			);
		};

		it('ends all but what is under way, for good, and over a restart', async () => {
			let p = await up();
			await p.offer(offerOf());
			const channel = units(p);
			const home = bitcoin(p);
			const [under, invoice, toPay, toSwitch] = [
				(await p.ask(p.toBePaid(1_000)))!,
				(await p.ask(p.toBePaid(2_000)))!,
				(await p.ask(p.toPay(3_000)))!,
				(await p.ask(p.toAsset(home)))!
			];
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
			const ended = async (text: RegExp): Promise<void> => {
				for (const attempt of [
					(): unknown => p.paid(invoice, 2_000, channel),
					(): unknown => p.pays(toPay, 3_000, channel),
					(): unknown => begin(p, home, toSwitch)
				])
					expect(await rejected(attempt)).to.match(text);
			};
			await ended(/is stopped/);
			expect(await quoted(p)).to.deep.equal([]);
			paying.fulfil();
			p.clock.now += 1_000;
			p = await again(p);
			// A second stop keeps the time of the first.
			await p.post('/primary/stop', {});
			expect((await p.view()).stopped).to.equal(NOON);
			expect((await p.view()).assets[0].today.out.used).to.equal('1000');
			await ended(/is stopped/);
			expect(await quoted(p)).to.deep.equal([]);
			expect(await onList(p)).to.deep.equal([ASSET]);
			const answer = await p.post<typeof p>('/primary/resume', {});
			expect(answer).to.include({ stopped: null });
			// The quotes from before it are over, and a new one is given at once.
			await ended(/was used|has ended/);
			expect(await quoted(p)).to.deep.equal(ALL);
			const fresh = bitcoin(p);
			expect(await begin(p, fresh, (await p.ask(p.toAsset(fresh)))!)).to.equal(
				true
			);
		});

		it('lets the operator change the offers, which are none until it is lifted', async () => {
			const p = await up();
			await p.post('/primary/stop', {});
			await p.offer(offerOf());
			expect(await quoted(p)).to.deep.equal([]);
			await p.post('/primary/resume', {});
			expect(await quoted(p)).to.deep.equal(ALL);
		});
	});
});
