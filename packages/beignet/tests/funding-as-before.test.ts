import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { EAddressType, type Wallet } from 'beignet';
import { TapError } from 'doberge';
import { BeignetKeys, BeignetWallet, MemoryKeyIndexStore } from '../src';
import { offlineWallet, Sources } from './offline-wallet';

/*
 * A send of units pays its fee from what lies on them. A mint, the funding of
 * a channel, its preview, a switch and the way back out of one keep what they
 * built before that, byte for byte: a digest for each, taken before the change.
 */
const RATES = [1, 2, 10, 20, 100];
const { p2wpkh, p2tr, p2sh, p2pkh } = EAddressType;
type Coins = Parameters<Sources['coins']>;
const COINS: Record<string, Coins> = {
	one: [[2_000_000, 1]],
	many: [
		[300_000, 1],
		[41_000, 1],
		[250_000, 0],
		[9_000, 1],
		[600_000, 1]
	],
	mixed: [
		[500_000, 1, p2wpkh],
		[450_000, 1, p2tr],
		[400_000, 1, p2sh],
		[700_000, 1, p2pkh]
	],
	small: [
		[2_300, 1],
		[4_400, 1]
	]
};
/** What the anchors of a channel hold, and what its transaction pays. */
const CHANNELS = [
	{ held: [1_000], paid: [200_000] },
	{ held: [5_550, 1_000, 173_560], paid: [200_000, 1_000] },
	{ held: [173_560], paid: [20_000] }
];

const AS_BEFORE: Record<string, string> = {
	'mint 1000 p2wpkh': 'c709c8f4efbd2f4c42f6841fd3a3d3e1',
	'mint 5550 p2wpkh': '79c38e6e13bfdddd5f31a90f61e2b1b2',
	'funding 0 p2wpkh': '0a5c00ef60a2f16145560b93e8fb4224',
	'preview 0 p2wpkh': '7b7f3558cfe5d64643117e796f3e2055',
	'reclaim 0 p2wpkh': '9507c95afe2d800f5beaea39ad9d4091',
	'funding 1 p2wpkh': '798e8fbb270ca3afd0b56907667edc6e',
	'preview 1 p2wpkh': 'eff2e3ad7ebb267479b62db8404d7a5c',
	'reclaim 1 p2wpkh': 'b41a1d02bb412cd8f7fcd1bd8e53665b',
	'funding 2 p2wpkh': '8a9b7b0813c3bcb2333f81a9d30f31f0',
	'preview 2 p2wpkh': '30e97cc6d0b9ecffa5768ad058bbc99d',
	'reclaim 2 p2wpkh': '1b976fce9ffd963099cb744235383756',
	'mint 1000 p2tr': '51b066a995316150b59ab5c776c542cc',
	'mint 5550 p2tr': '1deb5809fbd0ef6d58d801db47312078',
	'funding 0 p2tr': '444b90d98f6c2ba0cdb3e44454dc4777',
	'preview 0 p2tr': '3d07bea6f4a5a5ca91324b11394e2456',
	'reclaim 0 p2tr': 'e5698d9350b976efc70926d3164ae92c',
	'funding 1 p2tr': '59cdd4d871e48958713e01a6bda23280',
	'preview 1 p2tr': '5ac7384e28310ca7caeb3449c0181b43',
	'reclaim 1 p2tr': '0e4d7bffad9a88e9575217809211464a',
	'funding 2 p2tr': '27108b82e5232e7c4043ab6c1be0a6b1',
	'preview 2 p2tr': '5d311781b1aaf7e22c7c0a0c60cef809',
	'reclaim 2 p2tr': 'c32fc57d603ac4abc2ae5fd88e2599ab'
};

const digest = (what: unknown): string =>
	createHash('sha256')
		.update(
			JSON.stringify(what, (_, value) =>
				typeof value === 'bigint' ? `${value}` : value
			)
		)
		.digest('hex')
		.slice(0, 32);

describe('What does not pay from units is built as before', function () {
	this.timeout(60_000);
	for (const type of [p2wpkh, p2tr]) {
		let wallet: Wallet;
		let keys: BeignetKeys;
		let anchor: BeignetWallet;
		let sources: Sources;
		before(async () => {
			wallet = await offlineWallet(type);
			keys = new BeignetKeys(wallet, new MemoryKeyIndexStore());
			anchor = new BeignetWallet(wallet, keys, { maxFee: 100_000 });
			sources = new Sources(wallet);
		});
		after(() => wallet.stop());

		/** What `build` answers, or how it is refused, for each rate over each set of coins. */
		const same = async (
			name: string,
			build: (feeRate: number, id: string) => Promise<unknown>
		): Promise<void> => {
			const all: unknown[] = [];
			for (const [set, coins] of Object.entries(COINS))
				for (const feeRate of RATES) {
					await sources.coins(...coins);
					const id = `${set}/${feeRate}`;
					all.push([
						id,
						await build(feeRate, id).catch((error: unknown) => {
							assert(error instanceof TapError, String(error));
							return [error.code, error.details];
						})
					]);
					await anchor.releaseFunding(id);
				}
			assert.equal(digest(all), AS_BEFORE[`${name} ${type}`]);
		};

		for (const anchorValue of [1000n, 5550n])
			it(`a mint of ${anchorValue} sats, ${type}`, () =>
				same(`mint ${anchorValue}`, (feeRate, reservationId) =>
					anchor.fundGenesis({ feeRate, reservationId, anchorValue })
				));
		for (const [i, { held, paid }] of CHANNELS.entries()) {
			const limits = { nativeWitnessOnly: true, maxFee: 60_000n };
			it(`the funding of channel ${i}, and of a switch, ${type}`, () =>
				same(`funding ${i}`, async (feeRate, id) =>
					anchor.fundTransfer(
						await sources.template(keys, held, paid),
						feeRate,
						id,
						limits
					)
				));
			it(`its preview, ${i}, ${type}`, () =>
				same(`preview ${i}`, async (feeRate) => {
					const { tx } = await sources.template(keys, held, paid);
					return anchor.previewFunding(
						tx.txOut,
						held.map(BigInt),
						feeRate,
						limits
					);
				}));
			it(`the way back out of it, ${i}, ${type}`, () =>
				same(`reclaim ${i}`, async (feeRate, id) => {
					await anchor.fundTransfer(
						await sources.template(keys, held, paid),
						1,
						id,
						limits
					);
					return anchor.reclaimFunding(id, feeRate);
				}));
		}
	}
});
