import { expect } from 'chai';
import type { rfq } from 'doberge';
import {
	allRows,
	asset,
	engineFits,
	plain,
	PRIMARY,
	unnamed,
	viewOf
} from './extension-harness';
import {
	again,
	cutShort,
	HELD,
	issued,
	openWallet,
	standIns,
	WAITS,
	type Wallet
} from './extension-payments-fixture';
import { single } from './extension-single';

const DOLLAR = issued('Test dollar', { ticker: 'TUSD' }, 2);
const PLAIN = issued('No metadata');
const ID = DOLLAR.assetId.toString('hex');
const NAMED = {
	assetId: ID,
	shortId: `${ID.slice(0, 6)}\u{2026}${ID.slice(-6)}`,
	name: 'Test dollar',
	ticker: 'TUSD',
	decimals: 2,
	source: 'issuer'
};
const NO_PRICE = { bid: null, ask: null, priceAt: null };
const HOUR = 3_600_000;
const rate = (coefficient: bigint, scale = 0): rfq.FixedPoint => ({
	coefficient,
	scale
});
type Rows = Record<string, unknown>[];

describe('what an asset is called, in @doberge/beignet/extension', function () {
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
	/** The first pass has asked for a name, and got none: the answer comes a turn after the ask. */
	const asked = async (wallet: Wallet): Promise<void> => {
		await wallet.until(() => wallet.primary.asked.length > 0, 'the ask');
		await new Promise((resolve) => setImmediate(resolve));
	};
	/** A wallet whose channel holds the dollar, which its primary offers, and an hour ago did not. */
	const dollars = async (): Promise<Wallet> => {
		const wallet = await up({ channel: { assetId: DOLLAR.assetId } });
		await asked(wallet);
		wallet.clock.ms += HOUR;
		wallet.primary.offers = [
			{
				assetId: DOLLAR.assetId,
				says: DOLLAR,
				bid: rate(9_900_000_000n, 2),
				ask: rate(101_000_000n)
			}
		];
		return wallet;
	};
	/** The list without the wallet's own time, which each entry has. */
	const assets = async (wallet: Wallet): Promise<Rows> =>
		(await wallet.get<Rows>('/assets')).map(({ now, ...row }) => {
			expect(now).to.equal(wallet.clock.ms);
			return row;
		});
	const unit = async (wallet: Wallet): Promise<unknown> =>
		(await single(wallet)).unit;
	const pass = (wallet: Wallet): unknown =>
		wallet.node.emit('block:processed', 121);
	/** A pass has learned what the asset in the channel is called. */
	const learned = (wallet: Wallet): Promise<void> =>
		wallet.until(
			async () =>
				((await unit(wallet)) as { name: string | null }).name !== null,
			'the name'
		);
	const away = (wallet: Wallet): Wallet['node']['peers'] =>
		wallet.node.peers.splice(0);
	/** The primary has just said what it offers: a pass asks it only what the asset in the channel is called. */
	const listed = ({ rows, clock }: Wallet): void =>
		viewOf(rows).set(
			'app/1/offers',
			JSON.stringify({ peer: PRIMARY, at: clock.ms, ids: [ID] })
		);

	it('is what the issuer wrote, with its price both ways and the time of it', async () => {
		const wallet = await dollars();
		expect(await assets(wallet)).to.deep.equal([
			{
				...NAMED,
				bid: '99000000',
				ask: '101000000',
				priceAt: wallet.clock.ms
			}
		]);
		expect(await unit(wallet)).to.deep.equal(NAMED);
		// The name was asked for once.
		wallet.primary.asked = [];
		await assets(wallet);
		expect(wallet.primary.asked).to.deep.equal(['ids', 'price']);
	});

	it('is not known until somebody proved it, and no decimals are not 0 decimals', async () => {
		const wallet = await dollars();
		const { assetId } = PLAIN;
		wallet.primary.offers = [
			// Another asset's name, for this ID.
			{ assetId: DOLLAR.assetId, says: PLAIN, ask: rate(5n) },
			{ assetId, says: PLAIN }
		];
		expect(await assets(wallet)).to.have.deep.members([
			{ ...unnamed(ID), ...NO_PRICE, ask: '5', priceAt: wallet.clock.ms },
			{
				...unnamed(assetId.toString('hex')),
				name: 'No metadata',
				decimals: 0,
				source: 'issuer',
				...NO_PRICE
			}
		]);
		expect(await unit(wallet)).to.deep.equal(unnamed(ID));
		expect(await unit(await up())).to.deep.equal(unnamed(HELD));
	});

	it('is learned of what the channel holds without anybody asking, and then never again', async () => {
		const wallet = await dollars();
		listed(wallet);
		wallet.primary.asked = [];
		pass(wallet);
		await learned(wallet);
		expect(await unit(wallet)).to.deep.equal(NAMED);
		expect(wallet.primary.asked).to.deep.equal(['offer']);
		pass(wallet);
		// A pass that had something to ask has asked by then.
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(wallet.primary.asked).to.deep.equal(['offer']);
		expect(wallet.log.filter(({ level }) => level !== 'info')).to.deep.equal(
			[]
		);
	});

	it('is asked for again after an hour where the answer left it open, and at the next pass where none came', async () => {
		const wallet = await dollars();
		const [offer] = wallet.primary.offers;
		delete offer.says;
		const asks = async (): Promise<string[]> => {
			listed(wallet);
			wallet.primary.asked = [];
			pass(wallet);
			// A pass that had something to ask has asked by then.
			await new Promise((resolve) => setTimeout(resolve, 40));
			return wallet.primary.asked;
		};
		expect(await asks()).to.deep.equal(['offer']);
		wallet.clock.ms += HOUR - 1;
		expect(await asks()).to.deep.equal([]);
		offer.says = DOLLAR;
		wallet.clock.ms += 1;
		const peers = away(wallet);
		expect(await asks()).to.deep.equal([]);
		wallet.node.peers.push(...peers);
		expect(await asks()).to.deep.equal(['offer']);
		expect(await unit(wallet)).to.deep.equal(NAMED);
	});

	describe('of a wallet with a closed channel, whose asset nobody names', () => {
		const both = async (): Promise<Wallet> => {
			const closed = { state: 'CLOSED' } as const;
			const wallet = await up({ channel: { info: closed, row: closed } });
			await asked(wallet);
			asset(wallet, 3, { assetId: DOLLAR.assetId });
			return wallet;
		};

		it('is learned for the channel it has now', async () => {
			const wallet = await both();
			wallet.primary.offers = [{ assetId: DOLLAR.assetId, says: DOLLAR }];
			pass(wallet);
			await learned(wallet);
			expect(await unit(wallet)).to.deep.equal(NAMED);
		});

		it('is asked of the peer of each channel that holds it', async () => {
			const closed = {
				state: 'CLOSED',
				peerPubkey: `02${'ab'.repeat(32)}`
			} as const;
			const wallet = await up({
				channel: { assetId: DOLLAR.assetId, info: closed, row: closed }
			});
			asset(wallet, 3, { assetId: DOLLAR.assetId });
			calls.put('peerAssetOffer', async (_real, peer: Buffer) => ({
				assetId: DOLLAR.assetId,
				// The peer of the closed one knows nothing of it.
				...(peer.toString('hex') === PRIMARY
					? { name: 'Test dollar', ticker: 'TUSD', decimalDisplay: 2 }
					: {}),
				receivedAt: 0n
			}));
			pass(wallet);
			await learned(wallet);
			expect(await unit(wallet)).to.deep.equal(NAMED);
		});

		it('is not asked for by a module whose database has gone meanwhile, and the daemon goes on', async () => {
			const wallet = await both();
			const ends: (() => void)[] = [];
			calls.put(
				'peerAssetOffer',
				() =>
					new Promise((_, reject) => {
						ends.push(() => reject(new Error('it failed')));
					})
			);
			pass(wallet);
			await wallet.until(() => ends.length > 0);
			await wallet.rebuild();
			ends[0]();
			// Whatever that throws is thrown by then, and the stop says it.
			await new Promise((resolve) => setTimeout(resolve, 40));
			expect(await unit(wallet)).to.deep.equal(unnamed(ID));
		});
	});

	it('stays known with the primary away, after a restart, and once it is not offered any more', async () => {
		const wallet = await dollars();
		await assets(wallet);
		away(wallet);
		const next = await restarted(wallet);
		expect(await unit(next)).to.deep.equal(NAMED);
		next.node.peers.push({ pubkey: PRIMARY, remoteInit: {} } as never);
		next.primary.offers = [{ assetId: DOLLAR.assetId }];
		expect(await assets(next)).to.deep.equal([{ ...NAMED, ...NO_PRICE }]);
		next.primary.offers = [];
		expect(await assets(next)).to.deep.equal([]);
		expect(await unit(next)).to.deep.equal(NAMED);
	});

	it('has nothing in it that hides or turns the text around it', async () => {
		const wallet = await dollars();
		const says = (name: string, ticker: string): void =>
			calls.put('peerAssetOffer', async () => ({
				assetId: DOLLAR.assetId,
				name,
				ticker,
				decimalDisplay: 2,
				receivedAt: 0n
			}));
		// Letters that are drawn as nothing are no name.
		says('\u{3164}\u{115f}\u{2800} \u{1d159}', '\u{ffa0}\u{34f}');
		const [blank] = await assets(wallet);
		expect(blank).to.include({ name: null, ticker: null, decimals: 2 });
		says(
			'\u{202e}Test\u{0}\u{a}\u{3164}dollar \u{200b}\u{2066}',
			'\u{2028}\u{feff}'
		);
		const [row] = await assets(wallet);
		expect(row).to.include({ name: 'Testdollar', ticker: null, decimals: 2 });
		// What is known stands, whatever is said later.
		says('Bitcoin', 'BTC');
		expect((await assets(wallet))[0]).to.include({ name: 'Testdollar' });
	});

	it('is kept for a hundred assets, and for the one the wallet holds beside them', async () => {
		const wallet = await dollars();
		const offer = (from: number, count: number): void => {
			wallet.primary.offers = Array.from({ length: count }, (_, i) => {
				const says = issued(`Asset ${from + i}`);
				return { assetId: says.assetId, says };
			});
		};
		const kept = (): string[] =>
			Object.keys(allRows(wallet.rows)).filter((key) =>
				key.startsWith('app/1/asset/')
			);
		// A primary may list tens of thousands.
		offer(0, 103);
		expect(await assets(wallet)).to.have.length(100);
		expect(kept()).to.have.length(100);
		offer(200, 3);
		expect(await assets(wallet)).to.have.length(3);
		expect(kept()).to.have.length(100);
		wallet.primary.offers.push({ assetId: DOLLAR.assetId, says: DOLLAR });
		// A pass asked for it meanwhile, and heard that it is not offered.
		wallet.clock.ms += HOUR;
		pass(wallet);
		await learned(wallet);
		expect(await unit(wallet)).to.deep.equal(NAMED);
		expect(kept()).to.include(`app/1/asset/${ID}`);
	});

	describe('its price', () => {
		it('is an exact number, whatever its scale', async () => {
			const wallet = await dollars();
			const [offer] = wallet.primary.offers;
			for (const [given, shown] of [
				[rate(12_345n, 3), '12.345'],
				[rate(5n, 4), '0.0005'],
				[rate(1_000n, 2), '10'],
				[rate(1_050n, 2), '10.5'],
				[rate(2n ** 70n, 0), String(2n ** 70n)]
			] as const) {
				Object.assign(offer, { bid: given, ask: undefined });
				expect((await assets(wallet))[0]).to.include({ bid: shown, ask: null });
			}
		});

		it('is dropped after two minutes, and the asset is not', async () => {
			const wallet = await dollars();
			const at = wallet.clock.ms;
			await assets(wallet);
			away(wallet);
			wallet.clock.ms = at + 120_000;
			expect(await assets(wallet)).to.deep.equal([
				{ ...NAMED, bid: '99000000', ask: '101000000', priceAt: at }
			]);
			wallet.clock.ms = at + 120_001;
			expect(await assets(wallet)).to.deep.equal([{ ...NAMED, ...NO_PRICE }]);
		});

		it('of a primary that has none any more is none', async () => {
			const wallet = await dollars();
			await assets(wallet);
			wallet.primary.offers = [{ assetId: DOLLAR.assetId, says: DOLLAR }];
			expect(await assets(wallet)).to.deep.equal([{ ...NAMED, ...NO_PRICE }]);
		});
	});

	describe('a primary that does not answer', () => {
		it('is waited for no longer than four seconds, and gives way to its last list', async () => {
			const wallet = await dollars();
			const list = await assets(wallet);
			wallet.primary.silent = true;
			const undo = cutShort(WAITS.list);
			try {
				// By the ends of the asks themselves, five seconds each, this would
				// still wait.
				const began = Date.now();
				expect(await assets(wallet)).to.deep.equal(list);
				const next = await restarted(wallet);
				expect(await next.refused('/assets')).to.include({
					code: 'PEER_UNREACHABLE',
					status: 502
				});
				expect(Date.now() - began).to.be.lessThan(4_000);
			} finally {
				undo();
			}
		});

		it('gives way to its last list also where the new one does not read, which is logged', async () => {
			const wallet = await dollars();
			const list = await assets(wallet);
			calls.put('listPeerAssetIds', async () => {
				throw new Error('a page that does not read');
			});
			expect(await assets(wallet)).to.deep.equal(list);
			expect(wallet.log.filter(({ level }) => level === 'warn')).to.have.length(
				1
			);
			expect(await (await restarted(wallet)).refused('/assets')).to.include({
				code: 'WALLET_ERROR'
			});
		});

		it('is asked once by all who wait at the same time', async () => {
			const wallet = await dollars();
			wallet.primary.asked = [];
			const [first, second] = await Promise.all([
				assets(wallet),
				assets(wallet)
			]);
			expect(first).to.deep.equal(second);
			expect(wallet.primary.asked).to.deep.equal(['ids', 'offer']);
		});

		it('about one asset leaves that one without a price, and no other', async () => {
			const wallet = await dollars();
			const other = PLAIN.assetId.toString('hex');
			wallet.primary.offers.push({ assetId: PLAIN.assetId, ask: rate(7n) });
			calls.put('peerAssetOffer', async (real, peer, id: Buffer, options) => {
				if (DOLLAR.assetId.equals(id)) throw new Error('it failed');
				return real(peer, id, options);
			});
			expect(await assets(wallet)).to.have.deep.members([
				{ ...unnamed(ID), ...NO_PRICE },
				{ ...unnamed(other), ...NO_PRICE, ask: '7', priceAt: wallet.clock.ms }
			]);
		});
	});

	describe('the primary as the app names it', () => {
		it('is waited for so shortly that /state answers within two seconds, by the peer named last', async () => {
			let answers = true;
			const wallet = await up({
				channel: null,
				options: {
					primaryPeer: () => (answers ? PRIMARY : new Promise(() => undefined))
				}
			});
			plain(wallet, 5);
			expect(await unit(wallet)).to.equal('bitcoin');
			answers = false;
			const began = Date.now();
			// Known as the wallet's channel only by who the primary is.
			expect(await unit(wallet)).to.equal('bitcoin');
			expect(Date.now() - began).to.be.lessThan(2_000);
		});

		it('has a list of its own: that of the primary before is not shown for it', async () => {
			let peer = PRIMARY;
			const wallet = await up({ options: { primaryPeer: () => peer } });
			wallet.primary.offers = [{ assetId: DOLLAR.assetId, says: DOLLAR }];
			expect(await assets(wallet)).to.have.length(1);
			peer = `02${'ab'.repeat(32)}`;
			expect(await wallet.refused('/assets')).to.include({
				code: 'PEER_UNREACHABLE'
			});
		});

		it('is nobody once the app says so', async () => {
			let peer: string | undefined = PRIMARY;
			const wallet = await up({ options: { primaryPeer: () => peer } });
			await assets(wallet);
			peer = undefined;
			expect((await wallet.get('/info')).primary).to.include({ peer: null });
		});
	});
});
