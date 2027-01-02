import { createHash } from 'crypto';
import { expect } from 'chai';
import { store, tapfreighter } from 'doberge';
import { assetRows, refuseOlderRows } from '../src/extension-rows';
import type { LightningStoreBackend } from '../src/lightning-store';
import {
	allRows,
	engineFits,
	newRows,
	newSqliteRows,
	plain,
	viewOf,
	type Rows
} from './extension-harness';
import {
	ASSET,
	catchLooks,
	coinOf,
	coins,
	offerOf,
	primaryUp,
	type Coin,
	type Primary
} from './extension-primary-fixture';

/*
 * An app's own page for assets is an extension of the same name, so it writes
 * among the rows that the engine gives the module: the records of units by the
 * same library and with the same keys, its own rows, and long keys that it puts
 * elsewhere.
 */

/** As that page has put a long key: under its head and its hash, the key itself before the value. */
const long = (key: string): string =>
	`T/${key.slice(0, 160)}/${createHash('sha256').update(key).digest('hex')}`;
/** The store of such a page before it shared the module's. */
const pageRows = (view: LightningStoreBackend): store.KeyValueBackend => {
	const at = (key: string): string =>
		key.length <= 300 ? `t/${key}` : long(key);
	return {
		get: async (key) => {
			const raw = view.get(at(key));
			if (raw === null || key.length <= 300) return raw ?? undefined;
			const cut = raw.indexOf('\n');
			return raw.slice(0, cut) === key ? raw.slice(cut + 1) : undefined;
		},
		keys: async (prefix) => [
			...view.list(`t/${prefix}`).map((row) => row.key.slice(2)),
			...view
				.list(`T/${prefix.slice(0, 160)}`)
				.map(({ value }) => value.slice(0, value.indexOf('\n')))
				.filter((key) => key.startsWith(prefix))
		],
		write: async (writes) =>
			view.transaction(() => {
				for (const { key, value } of writes)
					if (value === undefined) view.delete(at(key));
					else
						view.set(at(key), key.length <= 300 ? value : `${key}\n${value}`);
			})
	};
};
/** A receive at an address that is longer than the engine lets a key be. */
const receive = (n: number): tapfreighter.ReceiveRecord => {
	const address = `taprt1${String(n).padEnd(700, 'q')}`;
	return {
		id: address,
		address,
		genesis: `00${'1a'.repeat(32)}`,
		scriptKey: { pubKey: `02${'2b'.repeat(32)}`, family: 212, index: 10 + n },
		anchorKey: { pubKey: `02${'3c'.repeat(32)}`, family: 212, index: n },
		state: tapfreighter.ReceiveState.Registered
	};
};
const putIn = async (
	{ stores }: store.KeyValueStores,
	{ record, file }: Coin
): Promise<void> => {
	await stores.assets.putAsset(record);
	await stores.proofs.putProofFile(
		record.assetId,
		record.scriptKey,
		file,
		record.anchorOutPoint
	);
};
/** What such a page leaves: units, its own rows, and two receives with long keys. */
const leaves = async (rows: Rows, units: readonly Coin[]): Promise<void> => {
	const view = viewOf(rows);
	const page = store.keyValueStores(pageRows(view));
	for (const coin of units) await putIn(page, coin);
	for (const n of [1, 2]) await page.stores.receives.putReceive(receive(n));
	view.set('h/activity/1', 'not even JSON');
	view.set('h/answers/1', '{"kept":true}');
};
const under = (rows: Rows, prefix: string): string[] =>
	Object.keys(allRows(rows)).filter((key) => key.startsWith(prefix));

for (const [kind, open] of [
	['memory', newRows],
	['SQLite', newSqliteRows]
] as const)
	describe(`the rows of an app's own page for assets, in ${kind}`, () => {
		it('become the module\u{2019}s: each long key is put where the module looks for it, once, and nothing else changes', async () => {
			const rows = open();
			await leaves(rows, []);
			const before = allRows(rows);
			const longs = under(rows, 'T/');
			// The record of each, and what finds it by its key.
			expect(longs).to.have.length(4);
			for (const n of [1, 2])
				expect(longs).to.include(long(`receive/${receive(n).id}`));
			const { stores } = store.keyValueStores(assetRows(viewOf(rows)));
			for (const n of [1, 2])
				expect(await stores.receives.getReceive(receive(n).id)).to.deep.equal(
					receive(n)
				);
			expect(await stores.receives.listReceives({})).to.have.length(2);
			const after = allRows(rows);
			for (const key of longs) {
				expect(after).to.not.have.property(key);
				expect(after[`t/~/${key.slice(2)}`]).to.equal(before[key]);
			}
			const moved = (all: Record<string, string>): Record<string, string> =>
				Object.fromEntries(
					Object.entries(all).filter(
						([key]) => !key.startsWith('T/') && !key.startsWith('t/~/')
					)
				);
			expect(moved(after)).to.deep.equal(moved(before));
			// Another start finds nothing to do.
			assetRows(viewOf(rows));
			expect(allRows(rows)).to.deep.equal(after);
		});

		it('are all where they were after a stop in the middle, and the next start goes on', async () => {
			const rows = open();
			await leaves(rows, []);
			const before = allRows(rows);
			const view = viewOf(rows);
			let writes = 0;
			expect(() =>
				assetRows({
					...view,
					set: (key, value) => {
						if (++writes > 1) throw new Error('stopped');
						view.set(key, value);
					}
				})
			).to.throw('stopped');
			expect(allRows(rows)).to.deep.equal(before);
			assetRows(viewOf(rows));
			expect(under(rows, 'T/')).to.deep.equal([]);
			expect(under(rows, 't/~/')).to.have.length(4);
		});

		it('are taken over too where a backup brings them after the start', async () => {
			const rows = open();
			const view = viewOf(rows);
			const { stores } = store.keyValueStores(assetRows(view));
			await leaves(rows, []);
			assetRows(view);
			for (const n of [1, 2])
				expect(await stores.receives.getReceive(receive(n).id)).to.deep.equal(
					receive(n)
				);
			expect(under(rows, 'T/')).to.deep.equal([]);
		});

		it('win over the module\u{2019}s where an older page has written since', async () => {
			const rows = open();
			await leaves(rows, []);
			assetRows(viewOf(rows));
			const page = store.keyValueStores(pageRows(viewOf(rows)));
			const later = {
				...receive(1),
				state: tapfreighter.ReceiveState.Located
			};
			await page.stores.receives.putReceive(later);
			const { stores } = store.keyValueStores(assetRows(viewOf(rows)));
			expect(await stores.receives.getReceive(later.id)).to.deep.equal(later);
		});

		it('have one store for the page and the module: neither gives a key or takes a coin that the other did', async () => {
			const rows = open();
			const view = viewOf(rows);
			const keepers = [1, 2].map(() => store.keyValueStores(assetRows(view)));
			const coin = await coinOf(1, 100n);
			await putIn(keepers[0], coin);
			const indexes = await Promise.all(
				[...keepers, ...keepers].map(({ keyIndexes }) =>
					keyIndexes.reserveNext(212)
				)
			);
			expect(indexes.sort()).to.deep.equal([0, 1, 2, 3]);
			const took = await Promise.all(
				keepers.map(async ({ stores }, n) =>
					stores.assets.reserveAssets!(
						`send ${n}`,
						await stores.assets.listAssets(),
						1
					)
				)
			);
			expect(took.sort()).to.deep.equal([false, true]);
		});

		it('of its own asset channels are refused, by name, until the module has a channel\u{2019}s records too', () => {
			const rows = open();
			const view = viewOf(rows);
			for (const key of ['t/batch/1', 'h/chain', 'T/x', 'app/1/x', 'lx/1'])
				view.set(key, '');
			refuseOlderRows(view);
			view.set('l/quote/1', '');
			const before = allRows(rows);
			expect(() => refuseOlderRows(view)).to.throw(/under l\/\.$/);
			expect(allRows(rows)).to.deep.equal(before);
			// With a channel of its own that holds an asset the daemon starts by it alone.
			view.set('ln/dual-opening/v1/channel/1', '');
			refuseOlderRows(view);
		});
	});

describe('a primary over the rows of an app\u{2019}s own page for assets', function () {
	this.timeout(60000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	let stock: Coin[];
	before(async () => {
		stock = await Promise.all([1, 2].map((n) => coinOf(n, 5_000_000n)));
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
	const up = async (rows: Rows): Promise<Primary> => {
		const primary = await primaryUp({ rows });
		running.push(primary);
		await coins(primary, [9_000_000]);
		return primary;
	};
	const free = async (p: Primary): Promise<unknown> =>
		(await p.view()).assets[0].units!.free;

	it('sells the units that lie there as they are, and leaves the page its own rows', async () => {
		const rows = newRows();
		await leaves(rows, stock);
		const own = under(rows, 'h/').map((key) => [key, allRows(rows)[key]]);
		const p = await up(rows);
		await p.offer(offerOf());
		expect(await free(p)).to.equal('10000000');
		const channel = plain(p, 0x41, {
			fundingSatoshis: 1_000_000n,
			localBalanceMsat: 500_000_000n,
			remoteBalanceMsat: 500_000_000n
		});
		expect(await p.word(p.toAsset(channel))).to.equal(undefined);
		expect(
			under(rows, 'h/').map((key) => [key, allRows(rows)[key]])
		).to.deep.equal(own);
		expect(p.log.filter(({ level }) => level === 'error')).to.deep.equal([]);
	});

	it('does not sell what a send of the page has taken, until that send gives it back', async () => {
		const rows = newRows();
		await leaves(rows, stock);
		const p = await up(rows);
		await p.offer(offerOf());
		const { assets } = store.keyValueStores(assetRows(viewOf(rows))).stores;
		const [first] = await assets.listAssets();
		expect(await assets.reserveAssets!('a send', [first], 1)).to.equal(true);
		const view = await p.view();
		expect(view.assets[0].units).to.include({ free: '5000000' });
		expect(view.assets[0].can.out.units).to.equal('5000000');
		await assets.releaseAssets!('a send');
		expect(await free(p)).to.equal('10000000');
	});

	it('does not sell what the page mints before that has its blocks', async () => {
		const rows = newRows();
		await leaves(rows, stock);
		const page = store.keyValueStores(pageRows(viewOf(rows)));
		await page.stores.batches.putBatch({
			id: 'a mint',
			state: 3,
			seedlings: [{ name: 'more', amount: '77' }],
			createdAt: 1
		} as unknown as Parameters<typeof page.stores.batches.putBatch>[0]);
		const p = await up(rows);
		await p.offer(offerOf());
		expect((await p.view()).assets.map(({ assetId }) => assetId)).to.deep.equal(
			[ASSET]
		);
		expect(await free(p)).to.equal('10000000');
	});
});
