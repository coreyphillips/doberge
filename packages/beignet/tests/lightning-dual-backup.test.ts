import assert from 'node:assert/strict';
import { lightning } from '../../../src';
import {
	assetLightningBackup,
	restoreAssetLightningBackup,
	type AssetLightningBackup
} from '../src/lightning-backup';
import type { IAssetOpenContext } from '../src/lightning-engine';
import { point } from '../src/lightning-dual-funding-data';
import { openingFixture } from './lightning-dual-splice-fixture';
import { dualFundingWallet } from './lightning-joint-hosts';

describe('a backup of an enrolled dual-funded asset channel', function () {
	this.timeout(30000);

	it('declines new dual openings from a recovery-only host before consulting its live funding policy', async () => {
		const opening = await openingFixture();
		const device = await opening.device(0, 5);
		const restored = new lightning.MemoryLightningStore();
		const backup = assetLightningBackup(device.store);
		restoreAssetLightningBackup(restored, backup);
		const touched = (): never => {
			throw Error('Live funding policy was consulted');
		};
		const provider = dualFundingWallet(
			device.wallet,
			restored,
			{
				assetSpliceRecovery: true,
				selectSplice: touched,
				contribution: touched,
				selectContribution: touched
			},
			{ fetchProvenance: touched }
		);
		const ctx = {
			walletGeneration: 5,
			isInitiator: true,
			peer: device.local.peer,
			channelId: Buffer.alloc(32, 18),
			attempt: Buffer.alloc(32, 19),
			open: { fundingSatoshis: 400000n }
		} as IAssetOpenContext;
		try {
			assert.equal(provider.contribution(ctx.peer, true, 400000n), undefined);
			await assert.rejects(
				async () => provider.propose(ctx),
				/restored.*open/i
			);
			assert.deepEqual(assetLightningBackup(restored), backup);
			assert.deepEqual(
				restored.transaction((tx) => tx.keys('dual-opening/')),
				[]
			);
		} finally {
			provider.close();
		}
	});

	it('carries the opening outpoint and wallet payout locator while excluding live signing state', async () => {
		const opening = await openingFixture();
		const device = await opening.device(0, 4);
		const backup = assetLightningBackup(device.store);
		const key = 'tap/recovery/v1/dual-opening/' + device.local.channelId;
		assert.deepEqual(
			backup.rows.map((row) => row.key),
			[key]
		);
		const record = JSON.parse(backup.rows[0].value);
		assert.deepEqual(record, {
			version: 1,
			channelId: device.local.channelId,
			openingOutpoint: point(opening.oldOutpoint),
			payout: device.local.payout
		});
		const restored = new lightning.MemoryLightningStore();
		assert.equal(restoreAssetLightningBackup(restored, backup), 1);
		assert.deepEqual(assetLightningBackup(restored), backup);
		for (const changed of [
			{ ...record, joint: device.local.joint },
			{ ...record, channelId: 'ff'.repeat(32) },
			{ ...record, openingOutpoint: 'ff' },
			{ ...record, payout: { ...record.payout, index: -1 } }
		]) {
			const empty = new lightning.MemoryLightningStore();
			assert.throws(() =>
				restoreAssetLightningBackup(empty, {
					version: 1,
					rows: [{ key, value: JSON.stringify(changed) }]
				})
			);
			assert.deepEqual(
				empty.transaction((tx) => tx.keys('')),
				[]
			);
		}
		const historical = await opening.device(0);
		assert.deepEqual(assetLightningBackup(historical.store).rows, []);
	});

	it('names its network where that is not regtest, and goes back there alone', async () => {
		const NAME = 'tap/network/v1';
		const opening = await openingFixture();
		const { store: own } = await opening.device(0, 4);
		const rowsOf = (store: lightning.LightningStore): string[] =>
			store.transaction((tx) => tx.keys(''));
		const unnamed = assetLightningBackup(own);
		assert.deepEqual(Object.keys(unnamed), ['version', 'rows']);
		assert.equal(unnamed.rows.length, 1);
		// What a backup has the name from.
		own.transaction((tx) => tx.put(NAME, 'mainnet'));
		const named = assetLightningBackup(own);
		assert.deepEqual(named, { ...unnamed, network: 'mainnet' });
		const plain = {
			version: 1 as const,
			rows: [{ key: 'tap/recovery/v1/channel/1', value: 'x' }]
		};

		const refuses = (
			backup: AssetLightningBackup,
			network: string | undefined,
			text: RegExp,
			store = new lightning.MemoryLightningStore()
		): void => {
			const before = rowsOf(store);
			assert.throws(
				() =>
					restoreAssetLightningBackup(
						store,
						backup,
						network === undefined ? {} : { network }
					),
				(error: { code?: unknown; message?: unknown }) =>
					error.code === 'ERR_BEIGNET_LN_INVALID' &&
					text.test(String(error.message))
			);
			assert.deepEqual(rowsOf(store), before);
		};
		for (const network of [undefined, 'regtest', 'bitcoin'])
			refuses(named, network, /the backup is of channels on mainnet/);
		refuses(unnamed, 'mainnet', /names no network.*are not on mainnet/);

		const restored = new lightning.MemoryLightningStore();
		const at = { network: 'mainnet', now: (): bigint => 7n };
		assert.equal(restoreAssetLightningBackup(restored, named, at), 1);
		assert.deepEqual(assetLightningBackup(restored), named);
		// Channels that were not funded together may be on any network.
		for (const network of ['mainnet', 'regtest', undefined]) {
			const store = new lightning.MemoryLightningStore();
			assert.equal(
				restoreAssetLightningBackup(store, plain, network ? { network } : {}),
				1
			);
			assert.deepEqual(assetLightningBackup(store), plain);
		}
		// A host has started over this one, and it holds nothing yet.
		const started = new lightning.MemoryLightningStore();
		started.transaction((tx) => tx.put(NAME, 'mainnet'));
		for (const backup of [unnamed, plain])
			refuses(backup, 'regtest', /one for channels on mainnet/, started);
		assert.equal(restoreAssetLightningBackup(started, named, at), 1);
		assert.deepEqual(assetLightningBackup(started), named);
	});
});
