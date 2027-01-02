import { expect } from 'chai';
import { tapfreighter } from 'doberge';
import type {
	AssetExtensionHistory,
	AssetExtensionInfo,
	AssetExtensionOnChain,
	AssetExtensionOptions,
	AssetExtensionSendQuote,
	AssetExtensionState
} from '../src/extension';
import type { StoredHtlc } from '../src/lightning-dual-update-state';
import {
	asset,
	boot,
	engineFits,
	hostStore,
	plain,
	PRIMARY,
	unnamed,
	viewOf,
	type Booted,
	type ChannelRow
} from './extension-harness';
import {
	again,
	cutShort,
	end,
	HELD,
	invoiceFor,
	offerUnits,
	settle,
	standIns,
	takeBack,
	START,
	WAITS
} from './extension-payments-fixture';
import {
	claim,
	coinOf,
	firstOfTwo,
	put,
	showing,
	storesOf,
	type Coin
} from './extension-primary-fixture';
import {
	asks,
	EXPIRY,
	gone,
	home,
	moved,
	openCase,
	over,
	pays,
	phase,
	placesOf,
	preimageOf,
	randomOf,
	round,
	says,
	stored,
	TIP,
	type Case,
	type Places
} from './extension-units-fixture';
import { keptClose, takenIn } from './lightning-close-service-fixture';
import { FUNDED_ASSET } from './lightning-fakes';
import { single, type Single } from './extension-single';

const UNIT = unnamed(HELD);
const ATTEMPT = 'a1'.repeat(32);

describe('the units that a close brings home, in @doberge/beignet/extension', function () {
	this.timeout(60000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	const calls = standIns();
	let running: Pick<Booted, 'stop'>[] = [];
	let slow: () => void;
	beforeEach(() => {
		slow = cutShort(WAITS.end);
	});
	afterEach(async () => {
		slow();
		calls.undo();
		for (const wallet of running) await wallet.stop();
		running = [];
	});

	const open = async (units = 600n): Promise<Case> => {
		const c = await openCase(units);
		running.push(c.wallet);
		return c;
	};
	/** The places now, and again after the daemon was stopped and started. What is left out is 0. */
	const at = async (
		c: Case,
		step: string,
		places: Partial<Places>
	): Promise<void> => {
		const all = { channel: 0, sending: 0, arriving: 0, onChain: 0, ...places };
		expect(await placesOf(c.wallet), step).to.deep.equal(all);
		c.wallet = await again(c.wallet);
		running.push(c.wallet);
		expect(await placesOf(c.wallet), `${step}, after a restart`).to.deep.equal(
			all
		);
	};
	/** The primary offers units for an invoice. `arrive` makes them the wallet's for good. */
	const paidIn = async (
		c: Case,
		units = 40n
	): Promise<{
		htlc: StoredHtlc;
		preimage: Buffer;
		arrive(): Promise<void>;
		lose(): Promise<void>;
	}> => {
		const { preimage, ...asked } = await asks(c, units);
		const [id] = offerUnits(c.wallet, asked, [units]);
		return {
			htlc: stored('peer', Number(id), asked.paymentHash, units),
			preimage,
			async arrive(): Promise<void> {
				settle(c.wallet, asked, id, units);
				await phase(c, asked.paymentHash, 'paid');
			},
			async lose(): Promise<void> {
				takeBack(c.wallet, asked, id, units);
				await phase(c, asked.paymentHash, 'lost');
			}
		};
	};
	/** The chain has given a payment out back, as deep as the engine wants it. */
	const fails = async (c: Case, htlc: StoredHtlc): Promise<void> => {
		end(c.wallet, undefined, [BigInt(htlc.id)]);
		c.ends[htlc.id] = 'timed-out';
		await phase(c, htlc.paymentHash, 'failed');
	};

	describe('are in the channel, in a payment out, on their way or home, by one answer', () => {
		it('where this wallet closes alone, with a payment out under way', async () => {
			const c = await open();
			await at(c, 'open', { channel: 600 });
			const htlc = await pays(c);
			await at(c, 'sent', { channel: 450, sending: 150 });
			round(c, 450n, htlc);
			await at(c, 'in a round', { channel: 450, sending: 150 });
			says(c, 'FORCE_CLOSED');
			await at(c, 'closed', { sending: 150, arriving: 450 });
			const parent = firstOfTwo(
				c.wallet,
				c.channelId,
				await coinOf(9, 150n, 330n, c.tip, EXPIRY)
			);
			await at(c, 'its time is up', { sending: 150, arriving: 450 });
			// The first of its two transactions is deep enough. The engine says so
			// before the row in the history does.
			c.ends[htlc.id] = 'timed-out';
			await at(c, 'about to be given back', { arriving: 600 });
			await fails(c, htlc);
			await at(c, 'given back', { arriving: 600 });
			const balance = await coinOf(1, 450n, 5_000n, c.tip);
			const payment = await coinOf(2, 150n, 330n, c.tip);
			claim(c.wallet, c.channelId, 0, balance);
			claim(c.wallet, c.channelId, 1, payment, undefined, parent);
			await at(c, 'claimed', { arriving: 600 });
			await put(c.wallet, balance);
			await at(c, 'its block not written down yet', { arriving: 600 });
			await home(c, 0, balance);
			await at(c, 'the balance home', { arriving: 150, onChain: 450 });
			await home(c, 1, payment, parent);
			await at(c, 'both home', { onChain: 600 });
			for (const goes of [gone, moved]) {
				await goes(c, 0, balance);
				await at(c, `${goes.name}`, { arriving: 450, onChain: 150 });
				await home(c, 0, balance);
				await at(c, 'in the next block', { onChain: 600 });
			}
			over(c);
			await at(c, 'over', { onChain: 600 });
			// So deep that nobody looks for it, and still it goes.
			for (const goes of [gone, moved]) {
				await goes(c, 0, balance);
				await at(c, `${goes.name} after that`, { arriving: 450, onChain: 150 });
				await home(c, 0, balance);
				await at(c, 'home for good', { onChain: 600 });
			}
			await put(c.wallet, balance, { spent: true });
			await at(c, 'sent on', { onChain: 150 });
		});

		it('where this wallet closes alone, with a payment in under way', async () => {
			const c = await open();
			const { htlc, preimage, arrive } = await paidIn(c);
			round(c, 600n, htlc);
			await at(c, 'offered', { channel: 600 });
			says(c, 'FORCE_CLOSED');
			await at(c, 'closed', { arriving: 600 });
			const parent = firstOfTwo(
				c.wallet,
				c.channelId,
				showing(await coinOf(9, 40n), preimage)
			);
			await at(c, 'its preimage shown', { arriving: 640 });
			await arrive();
			await at(c, 'paid', { arriving: 640 });
			await home(c, 0, await coinOf(1, 600n));
			await at(c, 'the balance home', { arriving: 40, onChain: 600 });
			await home(c, 1, await coinOf(2, 40n), parent);
			await at(c, 'both home', { onChain: 640 });
		});

		it('where the payer takes a payment back that this wallet has shown the preimage of', async () => {
			const c = await open();
			const { htlc, preimage, lose } = await paidIn(c);
			round(c, 600n, htlc);
			says(c, 'FORCE_CLOSED');
			const late = showing(await coinOf(1, 40n), preimage);
			claim(c.wallet, c.channelId, 1, late);
			await at(c, 'claimed', { arriving: 640 });
			await lose();
			await at(c, 'taken back', { arriving: 600 });
			await home(c, 0, await coinOf(2, 600n));
			await at(c, 'the balance home', { onChain: 600 });
		});

		it('where the other side closes alone, which pays every claim at once, long before the engine has a payment as ended', async () => {
			const c = await open();
			const out = await pays(c);
			const { htlc, preimage, arrive } = await paidIn(c);
			round(c, 450n, out, htlc);
			await at(c, 'open', { channel: 450, sending: 150 });
			says(c, 'FORCE_CLOSED');
			await at(c, 'closed', { sending: 150, arriving: 450 });
			const balance = await coinOf(1, 450n, 1_000n, TIP);
			const payment = await coinOf(2, 150n, 1_000n, TIP, EXPIRY);
			const paid = showing(await coinOf(3, 40n, 1_000n, TIP), preimage);
			claim(c.wallet, c.channelId, 2, paid);
			await at(c, 'one claimed', { sending: 150, arriving: 490 });
			for (const [index, coin] of [balance, payment, paid].entries())
				await home(c, index, coin);
			await at(c, 'all home', { onChain: 640 });
			// All of it can be sent, whatever the rows of the payments say.
			const row = async (): Promise<AssetExtensionOnChain> => {
				const { onChain } = await single(c.wallet);
				expect(onChain).to.have.length(1);
				return onChain![0];
			};
			expect(await row()).to.include({
				units: '640',
				sendableUnits: '640',
				sats: 3_000
			});
			moved(c, 1, payment);
			await at(c, 'one block replaced', { sending: 150, onChain: 490 });
			expect(await row()).to.include({ units: '490', sats: 2_000 });
			await home(c, 1, payment);
			c.tip = TIP + 5;
			await at(c, 'six confirmations', { onChain: 640 });
			await fails(c, out);
			await arrive();
			await at(c, 'both decided', { onChain: 640 });
		});

		it('where a payment has failed and the other side has not revoked the round before, in the channel and after a close there', async () => {
			for (const last of [true, false]) {
				const c = await open();
				const htlc = await pays(c);
				round(c, 450n, htlc);
				await at(c, 'in a round', { channel: 450, sending: 150 });
				// The engine lists it until the other side revokes, and its row says so.
				round(c, 600n);
				await at(c, 'failed', { channel: 600 });
				says(c, 'FORCE_CLOSED');
				await at(c, 'closed', { arriving: 600 });
				if (last) await home(c, 0, await coinOf(1, 600n, 5_000n, c.tip));
				else {
					// The round before confirms, with the payment on it.
					await home(c, 3, await coinOf(1, 450n, 5_000n, c.tip));
					await at(c, 'the balance home', { arriving: 150, onChain: 450 });
					c.tip = EXPIRY + 1;
					await at(c, 'its time up', { arriving: 150, onChain: 450 });
					await home(c, 2, await coinOf(2, 150n, 355n, c.tip, EXPIRY));
				}
				await at(c, 'home', { onChain: 600 });
				c.tip += 6;
				await at(c, 'deep', { onChain: 600 });
				await fails(c, htlc);
				await at(c, 'ended', { onChain: 600 });
			}
		});

		it('where the balance and two payments are of one size, whichever comes home first', async () => {
			for (const early of [true, false]) {
				const c = await open(450n);
				const first = await pays(c);
				round(c, 300n, first);
				const second = await pays(c, 1);
				round(c, 150n, first, second);
				await at(c, 'open', { channel: 150, sending: 300 });
				says(c, 'FORCE_CLOSED');
				await at(c, 'closed', { sending: 300, arriving: 150 });
				const balance = await coinOf(3, 150n, 1_000n, TIP);
				if (early) {
					await home(c, 3, balance);
					c.tip = TIP + 40;
					await at(c, 'the balance home', { sending: 300, onChain: 150 });
				}
				const at1 = early ? { onChain: 150 } : { arriving: 150 };
				const on = (units: number): Partial<Places> => ({
					...at1,
					onChain: (at1.onChain ?? 0) + units
				});
				c.tip = EXPIRY + 1;
				await home(c, 1, await coinOf(1, 150n, 1_000n, c.tip, EXPIRY));
				await at(c, 'one back', { ...on(150), sending: 150 });
				await fails(c, first);
				await at(c, 'which is decided', { ...on(150), sending: 150 });
				await home(c, 2, await coinOf(2, 150n, 1_000n, c.tip, EXPIRY));
				await at(c, 'both back', on(300));
				await fails(c, second);
				await at(c, 'both decided', on(300));
				await home(c, 3, balance);
				await at(c, 'all home', { onChain: 450 });
			}
		});

		it('where the other side takes one of two payments of one size, and the second comes back', async () => {
			const c = await open(1_000n);
			const first = await pays(c);
			const second = await pays(c, 1);
			round(c, 700n, first, second);
			says(c, 'FORCE_CLOSED');
			await home(c, 3, await coinOf(1, 700n, 5_000n, c.tip));
			await at(c, 'the balance home', { sending: 300, onChain: 700 });
			end(c.wallet, preimageOf(0), [0n]);
			await phase(c, first.paymentHash, 'paid');
			await at(c, 'one taken', { sending: 150, onChain: 700 });
			c.tip = EXPIRY + 1;
			await home(c, 2, await coinOf(2, 150n, 355n, c.tip, EXPIRY));
			await at(c, 'the other back', { onChain: 850 });
			await fails(c, second);
			await at(c, 'ended', { onChain: 850 });
		});

		it('where the claims of two payments and the balance are alike, by what each claim is of', async () => {
			// Of this wallet's own commitment the first of two transactions tells it.
			const c = await open(300n);
			round(c, 150n, await pays(c));
			says(c, 'FORCE_CLOSED');
			await at(c, 'closed', { sending: 150, arriving: 150 });
			await home(
				c,
				1,
				await coinOf(1, 150n),
				firstOfTwo(
					c.wallet,
					c.channelId,
					await coinOf(9, 150n, 330n, 1, EXPIRY)
				)
			);
			await at(c, 'the payment home', { arriving: 150, onChain: 150 });
			await home(c, 0, await coinOf(2, 150n));
			await at(c, 'both home', { onChain: 300 });

			// One that came in shows its preimage. An engine gives its claim a lock time too.
			const d = await open(300n);
			const out = await pays(d);
			const { htlc, preimage } = await paidIn(d, 150n);
			round(d, 150n, out, htlc);
			says(d, 'FORCE_CLOSED');
			const paid = showing(await coinOf(1, 150n, 1_000n, TIP, TIP), preimage);
			await home(d, 1, paid);
			await at(d, 'one in home', { sending: 150, arriving: 150, onChain: 150 });
			await home(d, 0, await coinOf(2, 150n));
			await at(d, 'the balance home', { sending: 150, onChain: 300 });
		});

		it('where a payment under way is on no commitment, and comes home inside the balance', async () => {
			const c = await open();
			const htlc = await pays(c);
			says(c, 'FORCE_CLOSED');
			await at(c, 'closed', { sending: 150, arriving: 450 });
			await home(c, 0, await coinOf(1, 600n, 1_000n, TIP));
			await at(c, 'home', { onChain: 600 });
			await fails(c, htlc);
			await at(c, 'decided', { onChain: 600 });
		});

		it('where a payment has no row in the history, and where nobody can tell how one ended', async () => {
			const c = await open();
			const hash = 'd4'.repeat(32);
			round(c, 450n, stored('local', 0, hash, 150n));
			await at(c, 'sent past the module', { channel: 450, sending: 150 });
			says(c, 'FORCE_CLOSED');
			await at(c, 'closed', { sending: 150, arriving: 450 });
			c.ends['0'] = 'timed-out';
			await at(c, 'back', { arriving: 600 });

			const d = await open();
			const htlc = await pays(d);
			round(d, 450n, htlc);
			calls.put('payment', (real, which) => ({
				...(real(which) as object),
				status: 'pending',
				engineHasNoRecord: true
			}));
			d.wallet.node.emit('block:processed', d.tip);
			await phase(d, htlc.paymentHash, 'uncertain');
			await at(d, 'uncertain', { channel: 450, sending: 150 });
			says(d, 'FORCE_CLOSED');
			await at(d, 'uncertain and closed', { sending: 150, arriving: 450 });
			await home(d, 1, await coinOf(1, 150n, 355n, TIP, EXPIRY));
			await at(d, 'its claim home', { arriving: 450, onChain: 150 });
			await home(d, 0, await coinOf(2, 450n));
			over(d);
			await at(d, 'over', { onChain: 600 });

			// The other side takes one on the chain, and only a row would say it.
			const e = await open();
			round(e, 450n, stored('local', 0, hash, 150n));
			says(e, 'FORCE_CLOSED');
			const balance = await coinOf(1, 450n);
			await home(e, 0, balance);
			await at(e, 'taken', { sending: 150, onChain: 450 });
			over(e);
			await at(e, 'taken, and over', { onChain: 450 });
			await gone(e, 0, balance);
			await at(e, 'the block of the balance gone', { arriving: 450 });
		});

		it('where a payment that was taken comes back all the same, since nobody claimed it on chain in time', async () => {
			const c = await open();
			const htlc = await pays(c);
			round(c, 450n, htlc);
			says(c, 'FORCE_CLOSED');
			end(c.wallet, preimageOf(0), [0n]);
			await phase(c, htlc.paymentHash, 'paid');
			await at(c, 'paid', { arriving: 450 });
			c.ends['0'] = 'timed-out';
			await at(c, 'back', { arriving: 600 });
			await home(c, 1, await coinOf(1, 150n, 355n, TIP, EXPIRY));
			await at(c, 'its claim home', { arriving: 450, onChain: 150 });
			await home(c, 0, await coinOf(2, 450n));
			await at(c, 'all of it', { onChain: 600 });
		});

		it('where a payment that failed is made again elsewhere', async () => {
			const c = await open();
			const htlc = await pays(c);
			round(c, 450n, htlc);
			says(c, 'FORCE_CLOSED');
			await fails(c, htlc);
			c.wallet.node.emit('block:processed', c.tip);
			await c.wallet.until(async () => {
				const { rows } = await c.wallet.get<AssetExtensionHistory>(
					`/history?unit=${HELD}`
				);
				return rows.some(({ kind }) => kind === 'close');
			}, 'the row of the close');
			c.wallet.clock.ms += 60_000;
			const next = Buffer.alloc(32, 0x77);
			asset(c.wallet, 0x77, { units: [500n, 500n] });
			// The primary's channel that pays is the new one.
			c.wallet.node.channels.unshift(...c.wallet.node.channels.splice(-1));
			c.wallet.channels.unshift(...c.wallet.channels.splice(-1));
			expect(c.wallet.channels[0].channelId).to.deep.equal(next);
			const { bolt11 } = invoiceFor(
				{ clock: { ms: START } },
				1_499_900n,
				preimageOf(0)[0]
			);
			const { quoteId, totalUnits } =
				await c.wallet.post<AssetExtensionSendQuote>('/send/quote', {
					assetId: HELD,
					request: bolt11
				});
			await c.wallet.post('/send', { quoteId, maxUnits: totalUnits });
			// What the first try took is on its way still.
			await at(c, 'the second try', {
				channel: 350,
				sending: 150,
				arriving: 600
			});
		});

		it('where the other side closes on an old state: what comes home comes off, and it can be more', async () => {
			const c = await open();
			round(c, 450n, await pays(c));
			says(c, 'FORCE_CLOSED');
			await home(c, 0, await coinOf(1, 500n, 1_000n, TIP));
			await at(c, 'the balance of then', { sending: 100, onChain: 500 });
			await home(c, 1, await coinOf(2, 400n, 1_000n, TIP));
			await at(c, 'and the penalty', { onChain: 900 });
		});

		it('where another transaction closes the channel after a reorganisation, and the claims of the first are in no block for good', async () => {
			for (const goes of [gone, moved]) {
				const c = await open();
				says(c, 'FORCE_CLOSED');
				c.tip = TIP + 2;
				const theirs = await coinOf(1, 600n, 5_000n, c.tip);
				await home(c, 0, theirs);
				await at(c, 'home', { onChain: 600 });
				await goes(c, 0, theirs);
				await at(c, `the blocks ${goes.name}`, { arriving: 600 });
				c.tip = TIP + 150;
				const ours = await coinOf(2, 600n, 5_000n, c.tip);
				await home(c, 1, ours);
				await at(c, 'home by the other', { onChain: 600 });
				c.tip += 6;
				over(c);
				await at(c, 'over', { onChain: 600 });
				// Of the claims that are in no block no more comes than is missing.
				await goes(c, 1, ours);
				await at(c, 'gone again', { arriving: 600 });
				await home(c, 1, ours);
				c.tip += 5_000;
				await at(c, 'a month later', { onChain: 600 });
			}
		});

		it('where both sides close, from the asking on until the host has taken them in', async () => {
			const c = await open();
			for (const word of ['SHUTTING_DOWN', 'NEGOTIATING_CLOSING']) {
				says(c, word);
				await at(c, word, { arriving: 600 });
			}
			const coin = await coinOf(1, 600n, 330n, TIP);
			const [txid] = coin.record.anchorOutPoint.split(':');
			const attempt = keptClose(
				hostStore(c.wallet.rows),
				c.channelId,
				{
					transaction: Buffer.from(coin.transaction, 'hex').toString('base64'),
					txid
				},
				{
					units: {
						index: 0,
						assetId: HELD,
						key: coin.record.scriptKeyDescriptor!
					}
				}
			);
			says(c, 'CLOSED');
			await at(c, 'signed', { arriving: 600 });
			await put(c.wallet, coin);
			await at(c, 'taken in', { onChain: 600 });
			takenIn(hostStore(c.wallet.rows), c.channelId, attempt, txid);
			await at(c, 'over', { onChain: 600 });
		});

		it('where the last of them comes home, and the channel is over, while the wallet makes its answer', async () => {
			const { prototype } = tapfreighter.Freighter;
			const { listUtxos } = prototype;
			for (const when of ['before', 'after'] as const) {
				const c = await open();
				says(c, 'FORCE_CLOSED');
				const coin = await coinOf(1, 600n);
				const comes = async (): Promise<void> => {
					await home(c, 0, coin);
					over(c);
				};
				let asked = 0;
				prototype.listUtxos = async function () {
					if (asked++) return listUtxos.call(this);
					if (when === 'before') await comes();
					const coins = await listUtxos.call(this);
					if (when === 'after') await comes();
					return coins;
				};
				try {
					expect(await placesOf(c.wallet), when).to.deep.equal({
						channel: 0,
						sending: 0,
						arriving: when === 'before' ? 0 : 600,
						onChain: when === 'before' ? 600 : 0
					});
				} finally {
					prototype.listUtxos = listUtxos;
				}
				expect(asked).to.be.above(0);
				await at(c, 'and then', { onChain: 600 });
			}
		});

		it('where another copy of the wallet spends them: until the engine calls the close recovered it looks like a block that is gone', async () => {
			const c = await open();
			round(c, 450n, await pays(c));
			says(c, 'FORCE_CLOSED');
			const balance = await coinOf(1, 450n);
			const payment = await coinOf(2, 150n, 355n, TIP, EXPIRY);
			await home(c, 0, balance);
			await home(c, 1, payment);
			await put(c.wallet, balance, { spentExternally: true });
			await at(c, 'one spent elsewhere', { arriving: 450, onChain: 150 });
			over(c);
			await at(c, 'over', { onChain: 150 });
			await gone(c, 1, payment);
			await at(c, 'the block of the other gone', { arriving: 150 });
		});
	});

	describe('what payments out carry', () => {
		it('has a row for each asset, over every channel, beside what the channel has', async () => {
			const c = await open();
			const state = (): Promise<Single> => single(c.wallet);
			expect((await state()).sending).to.deep.equal([]);
			round(c, 450n, await pays(c));
			const row = { assetId: HELD, unit: UNIT };
			const { sending, assetBalance } = await state();
			expect(sending).to.deep.equal([{ ...row, units: '150' }]);
			expect(assetBalance).to.include({ totalUnits: '450' });
			const hash = 'd4'.repeat(32);
			asset(c.wallet, 0x55, {
				units: [60n, 0n],
				htlcs: [
					stored('local', 0, hash, 7n),
					stored('peer', 0, 'd5'.repeat(32), 5n)
				],
				info: { state: 'FORCE_CLOSED' },
				row: { state: 'FORCE_CLOSED' }
			});
			expect((await state()).sending).to.deep.equal([{ ...row, units: '157' }]);
		});

		it('is known of an open channel also where nobody can say what is home', async () => {
			const c = await open();
			round(c, 450n, await pays(c));
			asset(c.wallet, 0x55, {
				htlcs: [stored('local', 0, 'd4'.repeat(32), 7n)],
				info: { state: 'FORCE_CLOSED' },
				row: { state: 'FORCE_CLOSED' }
			});
			await put(c.wallet, await coinOf(1, 5n));
			const view = viewOf(c.wallet.rows);
			for (const { key } of view.list('t/asset/')) view.set(key, '{');
			const { sending, arriving, onChain } = await single(c.wallet);
			expect(onChain).to.equal(null);
			// The row of the one that closes stands for all of it, its payment too.
			expect(arriving.map(({ units }) => units)).to.deep.equal([null]);
			expect(sending).to.deep.equal([
				{ assetId: HELD, unit: UNIT, units: '150' }
			]);
		});
	});

	/** A wallet over a fake node, without payments. */
	const up = async (
		given: Parameters<typeof boot>[1] = {},
		options: object = {}
	): Promise<Booted> => {
		const chain = given.chain ?? { height: TIP, down: false };
		const booted = await boot(
			{
				role: 'wallet',
				primaryPeer: () => PRIMARY,
				now: () => START,
				...options
			} as AssetExtensionOptions,
			{ ...given, chain }
		);
		running.push(booted);
		Object.assign(booted.node, { getCurrentBlockHeight: () => chain.height });
		await booted.until(
			async () => (await booted.get<AssetExtensionInfo>('/info')).ready
		);
		return booted;
	};
	const FORCED = {
		info: { state: 'FORCE_CLOSED' },
		row: { state: 'FORCE_CLOSED' }
	} as const;

	describe('what arrives', () => {
		it('has a row for each channel of which something is to come, since when, and by which clock', async () => {
			let now = START;
			const booted = await up({}, { now: () => now });
			// The pass of its start is over, and nothing tells the module of a close.
			await new Promise((resolve) => setTimeout(resolve, 60));
			const one = asset(booted, 1, { units: [600n, 400n], ...FORCED });
			// Nothing in it is this side's, and its bitcoin is still to come.
			asset(booted, 2, { units: [0n, 400n], ...FORCED });
			const two = asset(booted, 3, { units: [7n, 0n], ...FORCED });
			asset(booted, 4, { units: [10n, 20n] });
			const row = {
				assetId: HELD,
				unit: UNIT,
				since: START,
				reason: null
			};
			for (const restarted of [false, true]) {
				const { assets } = await booted.get<AssetExtensionState>('/state');
				const { arriving, now: told, assetBalance } = await single(booted);
				expect(told).to.equal(now);
				expect(arriving).to.deep.equal([
					{ channelId: one, ...row, units: '600' },
					{ channelId: two, ...row, units: '7' }
				]);
				// The channel that is shown is the open one, and none counts twice.
				expect(assetBalance).to.include({ totalUnits: '10' });
				expect(assets.map(({ balance }) => balance)).to.deep.equal([
					{
						units: '617',
						inChannels: '10',
						arriving: '607',
						onChain: '0',
						sending: '0',
						reason: null
					}
				]);
				if (restarted) break;
				now += 60_000;
				await booted.rebuild();
			}
		});

		it('is empty without a close, and leaves the row of the channel as it was', async () => {
			const booted = await up();
			expect((await single(booted)).arriving).to.deep.equal([]);
			asset(booted, 1, FORCED);
			const { assets } = await booted.get<AssetExtensionState>('/state');
			const { assetBalance, close } = await single(booted);
			expect(assetBalance).to.include({ totalUnits: '600' });
			expect(assets[0].balance).to.include({
				units: '600',
				inChannels: '0',
				arriving: '600'
			});
			expect(close).to.include({ phase: 'forced', units: '600' });
		});

		it('is not known where the records do not read, and says so', async () => {
			for (const units of [null, 'several'] as const) {
				const booted = await up();
				const channelId = asset(booted, 1, {
					...(units === null
						? { units }
						: {
								more: [{ assetId: Buffer.alloc(32, 0xc3), local: 5n, peer: 5n }]
							}),
					...FORCED
				});
				const row = {
					channelId,
					// A ledger that does not read does not name its asset either.
					...(units === null
						? { assetId: null, unit: null }
						: { assetId: HELD, unit: UNIT }),
					units: null,
					since: START,
					reason: 'RECORDS_UNREADABLE'
				};
				expect((await single(booted)).arriving).to.deep.equal([row]);
				// Once it is over only a claim can come that has lost its block.
				const coin = await put(booted, await coinOf(1, 600n));
				claim(booted, channelId, 0, coin, 1);
				Object.assign(booted.node.channels[0].info, { closeRecovered: true });
				expect((await single(booted)).arriving).to.deep.equal([]);
				claim(booted, channelId, 0, coin);
				const { arriving, onChain } = await single(booted);
				expect(arriving).to.deep.equal([row]);
				expect(onChain).to.deep.equal([]);
			}
			// Nobody can say what is home either.
			const booted = await up();
			asset(booted, 1, FORCED);
			asset(booted, 2, { units: [0n, 400n], ...FORCED });
			await put(booted, await coinOf(1, 600n));
			const view = viewOf(booted.rows);
			for (const { key } of view.list('t/asset/')) view.set(key, '{');
			const { arriving, onChain } = await single(booted);
			expect(arriving).to.have.length(1);
			expect(arriving[0]).to.include({
				assetId: HELD,
				units: null,
				reason: 'RECORDS_UNREADABLE'
			});
			expect(onChain).to.equal(null);
			const { assets } = await booted.get<AssetExtensionState>('/state');
			expect(assets).to.have.length(1);
			expect(assets[0].onChain).to.deep.equal({
				sendableUnits: null,
				sats: null,
				confirmations: null,
				reason: 'RECORDS_UNREADABLE'
			});
			expect(assets[0].balance).to.include({
				units: null,
				arriving: null,
				onChain: null,
				reason: 'RECORDS_UNREADABLE'
			});
		});

		describe('of a switch that the close cut off', () => {
			const TRADE = {
				assetId: FUNDED_ASSET,
				units: 5_000n,
				bitcoinMsat: 70_000_000n,
				feeSats: 900n,
				receiveUnits: 200n
			};
			/** `done`: it was, and then its block left the chain. */
			const cut = (
				booted: Booted,
				direction: 'to-asset' | 'to-plain',
				done = false
			): string => {
				const row: Partial<ChannelRow> = {
					state: 'FORCE_CLOSED',
					conversion: {
						...(done
							? { state: 'adopted', held: true }
							: { state: 'released' }),
						attempt: ATTEMPT,
						direction
					}
				};
				return (direction === 'to-asset') === done
					? asset(booted, 1, { units: [600n, 400n], ...FORCED, row })
					: plain(booted, 1, row);
			};
			const saying = (more: object): void =>
				calls.put('conversionStatus', (real, id: Buffer) => ({
					...(real(id) as object),
					close: 'open',
					...more
				}));
			const host = (role: 'taker' | 'giver'): object => ({
				host: {
					state: 'released',
					role,
					quoteId: Buffer.alloc(32, 0x4e),
					trade: TRADE
				}
			});

			it('is not known until the chain has taken one side of it', async () => {
				for (const [direction, close] of [
					['to-asset', 'open'],
					['to-plain', 'open'],
					// No word of it at all: the channel holds the asset.
					['to-plain', undefined]
				] as const) {
					const booted = await up();
					const channelId = cut(booted, direction);
					saying({ ...host('taker'), close });
					expect((await single(booted)).arriving).to.deep.equal([
						{
							channelId,
							assetId: HELD,
							unit: UNIT,
							units: null,
							since: null,
							reason: 'CHANNEL_CLOSING'
						}
					]);
					calls.undo();
				}
			});

			it('is what that side gives, less what is home, and nothing where it is bitcoin', async () => {
				for (const [direction, traded, role, units, done] of [
					['to-asset', 'everything', 'taker', 5_000n],
					['to-asset', 'everything', 'giver', 200n],
					['to-asset', 'nothing', 'taker', 0n],
					['to-plain', 'nothing', 'taker', 600n],
					['to-plain', 'everything', 'taker', 0n],
					// The primary has the units of both sides.
					['to-plain', 'everything', 'giver', 5_600n],
					// Payments have moved the units since it was done.
					['to-asset', 'everything', 'taker', 600n, true],
					['to-plain', 'nothing', 'taker', 5_000n, true]
				] as const) {
					const name = `${direction}, ${traded}, ${role}, ${done}`;
					const booted = await up();
					const channelId = cut(booted, direction, done);
					saying({ traded, ...host(role) });
					const coming = async (): Promise<(string | null)[]> =>
						(await single(booted)).arriving.map((row) => row.units);
					expect(await coming(), name).to.deep.equal(
						units ? [String(units)] : []
					);
					if (units) {
						const part = await coinOf(1, 100n);
						claim(booted, channelId, 0, part, TIP);
						await put(booted, part);
						expect(await coming(), name).to.deep.equal([String(units - 100n)]);
						const rest = await coinOf(2, units - 100n);
						claim(booted, channelId, 1, rest, TIP);
						await put(booted, rest);
						expect(await coming(), name).to.deep.equal([]);
					}
					calls.undo();
				}
			});

			it('is right after any order of claims, of blocks that go, and of the one side of it and the other', async () => {
				for (let seed = 1; seed <= 60; seed++) {
					const { below, chance, pick } = randomOf(seed);
					const direction = pick(['to-asset', 'to-plain'] as const);
					const role = pick(['taker', 'giver'] as const);
					const gives = {
						nothing: direction === 'to-asset' ? 0n : 600n,
						everything:
							direction === 'to-asset'
								? role === 'taker'
									? 5_000n
									: 200n
								: role === 'taker'
									? 0n
									: 5_600n
					};
					const chain = { height: TIP, down: false };
					const booted = await up({ chain });
					const channelId = cut(booted, direction);
					let side = pick(['nothing', 'everything'] as const);
					let claims: { index: number; coin: Coin; isHome: boolean }[] = [];
					let made = 0;
					const taken = async (): Promise<void> => {
						claims = [];
						const all = gives[side];
						const parts = chance(0.5) ? [all] : [all - 100n, 100n];
						for (const units of all ? parts : []) {
							const coin = await coinOf(++made, units);
							claim(booted, channelId, made, coin);
							claims.push({ index: made, coin, isHome: false });
						}
					};
					const comes = async (each: (typeof claims)[0]): Promise<void> => {
						each.isHome = true;
						await put(booted, each.coin, { spentExternally: false });
						claim(booted, channelId, each.index, each.coin, chain.height);
					};
					const goes = async (each: (typeof claims)[0]): Promise<void> => {
						if (!each.isHome) return;
						each.isHome = false;
						claim(booted, channelId, each.index, each.coin);
						// Where the node proves blocks the host cannot mark it.
						if (chance(0.5))
							await put(booted, each.coin, { spentExternally: true });
					};
					const look = async (step: string, isSure: boolean): Promise<void> => {
						if (chance(0.1)) await booted.rebuild();
						const { arriving, onChain } = await single(booted);
						const name = `${step}, seed ${seed}: ${direction}, ${role}, ${side}`;
						if (!isSure) {
							expect(arriving, name).to.have.length(1);
							expect(arriving[0].reason, name).to.equal('CHANNEL_CLOSING');
							return;
						}
						const all = [...arriving, ...onChain!];
						expect(
							all.reduce((sum, { units }) => sum + BigInt(units!), 0n),
							name
						).to.equal(gives[side]);
						const late = claims.filter(({ isHome }) => !isHome);
						expect(
							arriving.map(({ units }) => units),
							name
						).to.deep.equal(
							late.length
								? [
										String(
											late.reduce(
												(sum, { coin }) => sum + BigInt(coin.record.amount),
												0n
											)
										)
									]
								: []
						);
					};
					saying(host(role));
					await look('closed', false);
					await taken();
					for (let block = 0; block < 5; block++) {
						chain.height++;
						for (const each of claims)
							if (!each.isHome && chance(0.5)) await comes(each);
						await look('a block', false);
						if (!chance(0.3)) continue;
						for (const each of claims) if (chance(0.7)) await goes(each);
						if (chance(0.5)) {
							for (const each of claims) await goes(each);
							side = side === 'nothing' ? 'everything' : 'nothing';
							await taken();
						}
						await look('blocks gone', false);
					}
					chain.height += 6;
					saying({ ...host(role), traded: side });
					await look('decided', true);
					for (const each of claims)
						if (!each.isHome) {
							await comes(each);
							await look('one more home', true);
						}
					saying({
						...host(role),
						traded: side,
						close: gives[side] ? 'asset' : 'bitcoin'
					});
					await look('over', true);
					const late = claims[below(2)];
					if (late) {
						await goes(late);
						await look('a block gone after that', true);
						await comes(late);
						await look('home for good', true);
					}
					calls.undo();
					await booted.stop();
				}
			});

			it('is not known where the payments of the channel do not read', async () => {
				const booted = await up();
				const channelId = cut(booted, 'to-asset');
				saying({ traded: 'everything', ...host('taker') });
				calls.put('profileChannel', () => ({ unreadable: true }));
				expect((await single(booted)).arriving).to.deep.equal([
					{
						channelId,
						assetId: HELD,
						unit: UNIT,
						units: null,
						since: null,
						reason: 'RECORDS_UNREADABLE'
					}
				]);
			});

			it('is nothing any more once the host says that all of it is back, and where nobody will ever say', async () => {
				const booted = await up();
				cut(booted, 'to-asset');
				saying({ close: 'asset', traded: 'everything', ...host('taker') });
				expect((await single(booted)).arriving).to.deep.equal([]);
				calls.undo();
				// It was held for an earlier switch than its newest.
				booted.channels[0].conversion = {
					state: 'reverted',
					attempt: ATTEMPT,
					direction: 'to-asset',
					held: true
				};
				expect((await single(booted)).arriving).to.deep.equal([]);
			});
		});
	});

	describe('what is on chain', () => {
		const rows = async (booted: Booted): Promise<Single['onChain']> =>
			(await single(booted)).onChain;

		it('says of each asset what can be sent, its bitcoin, and the confirmations of its youngest output that is not final', async () => {
			// By the rules of mainnet units are final with six confirmations.
			const chain = { height: TIP, down: false };
			const booted = await up({ chain, mainnetRules: true });
			await put(booted, await coinOf(1, 600n, 5_000n, TIP));
			await put(booted, await coinOf(2, 30n, 330n, TIP - 3));
			await put(booted, await coinOf(3, 7n, 1_000n, TIP - 200));
			const row = {
				assetId: HELD,
				unit: UNIT,
				units: '637',
				sats: 6_330,
				reason: null
			};
			for (const [height, sendableUnits, confirmations] of [
				[TIP, '7', 1],
				[TIP + 1, '7', 2],
				[TIP + 2, '37', 3],
				[TIP + 4, '37', 5],
				[TIP + 5, '637', null],
				[TIP + 6, '637', null]
			] as const) {
				chain.height = height;
				expect(await rows(booted), String(height)).to.deep.equal([
					{ ...row, sendableUnits, confirmations }
				]);
			}
		});

		it('takes one confirmation for final on a plain regtest, as the library does', async () => {
			const booted = await up();
			await put(booted, await coinOf(1, 600n, 5_000n, TIP));
			expect(await rows(booted)).to.deep.equal([
				{
					assetId: HELD,
					unit: UNIT,
					units: '600',
					sendableUnits: '600',
					sats: 5_000,
					confirmations: null,
					reason: null
				}
			]);
			// The node may hear of a block later than the wallet's proof has it.
			booted.chain.height = TIP - 1;
			expect((await rows(booted))![0]).to.include({ sendableUnits: '600' });
		});

		it('counts for no sending what a send, a switch or a claim holds, nor what shares its output, and refused units nowhere', async () => {
			const booted = await up();
			const { assets, proofs } = storesOf(booted.rows);
			const other = 'c3'.repeat(32);
			/** Units of another asset on the output of a coin. */
			const beside = async (
				{ record, file }: Coin,
				more: object = {}
			): Promise<void> => {
				const { scriptKey, anchorOutPoint } = record;
				await assets.putAsset({
					...record,
					assetId: other,
					amount: '5',
					...more
				});
				await proofs.putProofFile(other, scriptKey, file, anchorOutPoint);
			};
			const free = await put(booted, await coinOf(1, 600n, 1_000n, TIP - 9));
			await beside(free);
			const byAsset = async (): Promise<unknown[]> =>
				(await rows(booted))!.map(({ assetId, units, sendableUnits, sats }) => [
					assetId,
					units,
					sendableUnits,
					sats
				]);
			// The bitcoin of an output is counted once, whatever lies on it.
			expect(await byAsset()).to.deep.equal([
				[HELD, '600', '600', 1_000],
				[other, '5', '5', 0]
			]);
			const kept = await coinOf(2, 30n, 330n, TIP - 9);
			await put(booted, kept);
			const { anchorOutPoint } = kept.record;
			const listed = await assets.listAssets();
			const reserved = await assets.reserveAssets!(
				'a parcel',
				listed.filter((record) => record.anchorOutPoint === anchorOutPoint)
			);
			expect(reserved).to.equal(true);
			expect(await byAsset()).to.deep.equal([
				[HELD, '630', '600', 1_330],
				[other, '5', '5', 0]
			]);
			// A send moves all that lies on an output, so none takes one with units that nobody takes.
			await beside(free, { refused: 'old-format' });
			expect(await byAsset()).to.deep.equal([[HELD, '630', '0', 1_330]]);
		});

		it('says why a value is not known, and stands by the units', async () => {
			const booted = await up();
			const { record } = await coinOf(1, 600n);
			await storesOf(booted.rows).assets.putAsset(record);
			const unread = {
				assetId: HELD,
				unit: UNIT,
				units: '600',
				sendableUnits: null,
				sats: null,
				confirmations: null
			};
			expect(await rows(booted)).to.deep.equal([
				{ ...unread, reason: 'RECORDS_UNREADABLE' }
			]);
			const coin = await coinOf(1, 600n, 1_000n, TIP);
			await storesOf(booted.rows).proofs.putProofFile(
				HELD,
				coin.record.scriptKey,
				Buffer.from('no proof at all'),
				coin.record.anchorOutPoint
			);
			expect(await rows(booted)).to.deep.equal([
				{ ...unread, reason: 'RECORDS_UNREADABLE' }
			]);
			await put(booted, coin);
			Object.assign(booted.node, { getCurrentBlockHeight: () => 0 });
			expect(await rows(booted)).to.deep.equal([
				{ ...unread, sats: 1_000, reason: 'CHAIN_NO_ANSWER' }
			]);
		});

		it('reads the proof of an output at every look until its block is deep, and then no more while the wallet has it', async () => {
			const booted = await up();
			const coin = await coinOf(1, 600n, 1_000n, TIP);
			const none = { ...coin, file: Buffer.from('no proof at all') };
			const looks = async (): Promise<(number | null)[]> => {
				const [before] = (await rows(booted))!;
				await put(booted, none);
				const [after] = (await rows(booted))!;
				await put(booted, coin);
				return [before.sats, after.sats];
			};
			await put(booted, coin);
			// Another block can have it as long as this one is young.
			for (const height of [TIP, TIP + 5]) {
				booted.chain.height = height;
				expect(await looks(), String(height)).to.deep.equal([1_000, null]);
			}
			booted.chain.height = TIP + 6;
			expect(await looks()).to.deep.equal([1_000, 1_000]);
			// Its block went after all, and it comes back in another.
			await put(booted, coin, { spentExternally: true });
			expect(await rows(booted)).to.deep.equal([]);
			await put(booted, none, { spentExternally: false });
			expect((await rows(booted))![0].sats).to.equal(null);
		});
	});
});
