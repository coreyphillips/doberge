import { expect } from 'chai';
import type { AssetExtensionOptions } from '../src/extension';
import {
	asset,
	boot,
	engineFits,
	viewOf,
	plain,
	PRIMARY,
	type Booted
} from './extension-harness';
import {
	coinsUp,
	watchPasses,
	type CoinsPrimary,
	type Wish
} from './extension-coins-fixture';
import { catchLooks, coinOf, offerOf, put } from './extension-primary-fixture';
import { openCase, over, says } from './extension-units-fixture';
import { fakeNode } from './lightning-fakes';

const ASSET_A = Buffer.alloc(32, 0xaa);
const ASSET_B = Buffer.alloc(32, 0xbb);
const A = ASSET_A.toString('hex');

const WISH: Wish = { channels: 2, sats: 200_000 };

const claimCoinsOf = (
	booted: Pick<Booted, 'supply'>
): { count: number; mostSatoshis: bigint } | undefined => {
	const hook = booted.supply()?.auxiliaryChannels.claimCoins as
		(() => { count: number; mostSatoshis: bigint } | undefined) | undefined;
	expect(hook).to.be.a('function');
	return hook!();
};

describe('claimCoins() host hook', function () {
	this.timeout(60000);
	before(function () {
		if (!engineFits()) this.skip();
	});

	let running: (Booted | CoinsPrimary)[] = [];
	let undo: (() => void)[] = [];
	beforeEach(() => {
		undo = [catchLooks(), watchPasses()];
	});
	afterEach(async () => {
		for (const item of running) await item.stop();
		running = [];
		for (const fn of undo) fn();
		undo = [];
	});

	it('releases the reserve once the last force close is recovered', async () => {
		const c = await openCase(0n);
		running.push(c.wallet);
		says(c, 'FORCE_CLOSED');
		expect(claimCoinsOf(c.wallet)?.count).to.equal(4);
		over(c);
		expect(claimCoinsOf(c.wallet)).to.equal(undefined);
	});
	it('wallet returns undefined with no asset channel or assets, and {count, mostSatoshis} while holding channels or assets', async () => {
		const node = fakeNode([{ pubkey: PRIMARY, remoteInit: {} }]);
		const coinSatoshis = 4_030n;
		(node as unknown as Record<string, unknown>).getFinalSponsorStatus =
			(): import('../src/lightning-engine').SponsorStatus => ({
				needed: 0,
				ready: 4,
				shortfall: 0,
				coinSatoshis,
				ratePerVbyte: 10
			});
		const booted = await boot(
			{
				role: 'wallet',
				primaryPeer: () => PRIMARY
			} as AssetExtensionOptions,
			{ node }
		);
		running.push(booted);
		await booted.until(
			async () => (await booted.get<{ ready: boolean }>('/info')).ready
		);

		// No asset channel and no on-chain assets -> undefined (all coins free).
		expect(claimCoinsOf(booted)).to.equal(undefined);

		// Plain bitcoin channel only -> still undefined.
		plain(booted, 1);
		expect(claimCoinsOf(booted)).to.equal(undefined);

		// One open asset channel -> 4 small coins up to 3 * coinSatoshis.
		asset(booted, 2, { assetId: ASSET_A, units: [100n, 200n] });
		expect(claimCoinsOf(booted)).to.deep.equal({
			count: 4,
			mostSatoshis: 3n * coinSatoshis
		});

		// Two open asset channels -> 6 small coins.
		asset(booted, 3, { assetId: ASSET_B, units: [100n, 200n] });
		expect(claimCoinsOf(booted)).to.deep.equal({
			count: 6,
			mostSatoshis: 3n * coinSatoshis
		});

		// Closing (not over) channel still keeps claim coins.
		booted.channels[1].state = 'SHUTTING_DOWN';
		booted.channels[2].state = 'FORCE_CLOSED';
		expect(claimCoinsOf(booted)).to.deep.equal({
			count: 6,
			mostSatoshis: 3n * coinSatoshis
		});

		// Once all asset channels are gone, returns undefined again.
		booted.channels.splice(1, 2);
		node.channels.splice(0, node.channels.length);
		expect(claimCoinsOf(booted)).to.equal(undefined);

		// Unspent on-chain asset alone still keeps 4 claim coins.
		viewOf(booted.rows).set('t/asset.unspent/aa:bb:cc:0', '');
		expect(claimCoinsOf(booted)).to.deep.equal({
			count: 4,
			mostSatoshis: 3n * coinSatoshis
		});
		viewOf(booted.rows).delete('t/asset.unspent/aa:bb:cc:0');
		expect(claimCoinsOf(booted)).to.equal(undefined);
	});

	it('primary keeps coins while offers, wish, or asset channels exist, preserves made small coin cap when fees drop, and returns undefined when off', async () => {
		const p = await coinsUp();
		running.push(p);

		// Initially no offers, no wish, no asset channels -> undefined.
		expect(claimCoinsOf(p)).to.equal(undefined);

		// Setting offers turns claimCoins on (count >= 4).
		const coin = await put(p, await coinOf(1, 500_000n));
		await p.offer(offerOf({ assetId: A }));
		expect(claimCoinsOf(p)).to.deep.equal({
			count: 4,
			mostSatoshis: 12_090n
		});

		// Setting a wish for 2 channels raises count to 6 and triggers a split making 12,090-sat small coins.
		await p.receives(1_000_000);
		await p.keep(WISH);
		expect(p.splits()).to.have.length(1);
		expect(claimCoinsOf(p)).to.deep.equal({
			count: 6,
			mostSatoshis: 12_090n
		});

		// A rise in fees does not count larger coins as part of the split.
		p.claims!.rate = 20;
		expect(claimCoinsOf(p)?.mostSatoshis).to.equal(12_090n);

		// Even if fee rate later falls to 2 sat/vB (coinSatoshis = 1070, 3x = 3210), mostSatoshis stays at least 12,090n (size of coins made)!
		p.claims!.rate = 2;
		expect(claimCoinsOf(p)).to.deep.equal({
			count: 6,
			mostSatoshis: 12_090n
		});

		// While an on-chain holding remains, some coins still stay aside.
		await p.post('/primary/offers', { offers: [] });
		await p.keep(null);
		expect(claimCoinsOf(p)?.count).to.equal(4);
		await put(p, coin, { spent: true });
		expect(claimCoinsOf(p)).to.equal(undefined);

		// If an asset channel is still open even with offers off, claimCoins stays active until the channel ends.
		asset(p, 5, { assetId: ASSET_A, units: [500n, 500n] });
		expect(claimCoinsOf(p)).to.deep.equal({
			count: 4,
			mostSatoshis: 12_090n
		});
	});
});

describe('a primary that already set aside its claim coins', () => {
	it('keeps every reserved claim coin when projecting change of an opening', async () => {
		const { canOpen } = await import('../src/extension-coins');
		const coin = (
			sats: number,
			claims = true
		): import('../src/extension-coins').BitcoinCoin => ({
			sats,
			claims,
			height: 1,
			txid: '30'.repeat(32),
			vout: 0,
			script: Buffer.alloc(0)
		});
		const held = Array.from({ length: 8 }, () => coin(12090));
		const free = [
			coin(5_300_000, false),
			coin(160_000),
			coin(160_000),
			coin(160_000)
		];
		const sponsor = {
			ready: 11,
			needed: 0,
			shortfall: 0,
			ratePerVbyte: 10,
			coinSatoshis: 4030n
		};
		const wish = { channels: 3, sats: 300_000 };
		expect(
			canOpen(
				{ free, kept: held, unconfirmed: [] },
				[300_000],
				6,
				sponsor,
				wish
			)
		).to.equal(true);
		expect(
			canOpen(
				{ free, kept: held, unconfirmed: [] },
				[5_300_000],
				6,
				sponsor,
				wish
			)
		).to.equal(false);
	});
});
