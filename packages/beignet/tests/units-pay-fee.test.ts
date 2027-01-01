import { strict as assert } from 'node:assert';
import { EAddressType, type createMemoryStorage, type Wallet } from 'beignet';
import { address, networks, Psbt, Transaction } from 'bitcoinjs-lib';
import { proof, TapError, WalletErrorCode, type tapfreighter } from 'doberge';
import {
	BeignetErrorCode,
	BeignetKeys,
	BeignetWallet,
	MemoryKeyIndexStore,
	unwrap,
	type FeeLimits
} from '../src';
import { offlineWallet, Sources } from './offline-wallet';

/*
 * What a send of units pays its fee from: the bitcoin that lies on them, and a
 * coin of the wallet only for what that does not cover. The wallet is a real
 * one without a server, and each transaction is signed, so its size is real.
 */
const { p2wpkh, p2tr, p2sh, p2pkh } = EAddressType;
const RATES = [1, 2, 10, 20, 100];
/** The virtual size of a transfer of that many outputs into two, and nothing else. */
const BARE: Record<number, number> = { 1: 154, 5: 384 };
/** The size below which Beignet prices none of its transactions under 2 sat/vB. */
const FLOOR = 256;
/** An output of nobody here. */
const TAPROOT = Buffer.from(
	'512079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
	'hex'
);
const KIND: Record<string, { dust: number; output: number }> = {
	[p2wpkh]: { dust: 294, output: 31 },
	[p2tr]: { dust: 330, output: 43 },
	[p2sh]: { dust: 540, output: 32 },
	[p2pkh]: { dust: 546, output: 34 }
};

interface Sent {
	fee: number;
	/** What each coin that it takes is worth. */
	coins: number[];
	/** 0 without a change output. */
	change: number;
	funded: tapfreighter.FundedTransfer;
}

describe('The bitcoin that lies on units pays for sending them', function () {
	this.timeout(60_000);
	let wallet: Wallet;
	let keys: BeignetKeys;
	let anchor: BeignetWallet;
	let sources: Sources;
	let sends = 0;
	const open = async (
		type = p2wpkh,
		limits?: FeeLimits,
		storage?: ReturnType<typeof createMemoryStorage>
	): Promise<void> => {
		await wallet?.stop();
		wallet = await offlineWallet(type, storage);
		keys = new BeignetKeys(wallet, new MemoryKeyIndexStore());
		anchor = new BeignetWallet(wallet, keys, limits);
		sources = new Sources(wallet);
	};
	beforeEach(() => open());
	after(() => wallet.stop());

	const frozen = (): (string | undefined)[] =>
		wallet.listFrozenUtxos().map(({ freezeTag }) => freezeTag);
	const freeze = async (value: number, tag?: string): Promise<void> => {
		const coin = wallet.listUtxos().find((u) => u.value === value)!;
		unwrap(
			await wallet.freezeUtxoIfUnfrozen({
				txid: coin.tx_hash,
				vout: coin.tx_pos,
				...(tag !== undefined && { tag })
			})
		);
	};

	const unfreeze = async (): Promise<void> => {
		for (const { tx_hash: txid, tx_pos: vout } of wallet.listFrozenUtxos())
			unwrap(await wallet.unfreezeUtxo({ txid, vout }));
	};

	/** Funds a transfer of outputs that hold `held`, signs it, and holds it to what is true of each. */
	const send = async (
		held: number[],
		feeRate: number,
		{
			paid = [1_000, 1_000],
			maxFee,
			id = `send:${sends++}`
		}: { paid?: number[]; maxFee?: number; id?: string } = {}
	): Promise<Sent> => {
		const type = wallet.addressType;
		const template = await sources.template(keys, held, paid);
		const before = proof.encodeTx(template.tx);
		const funded = await anchor.fundTransfer(
			template,
			feeRate,
			id,
			maxFee === undefined ? {} : { maxFee: BigInt(maxFee) }
		);
		const { tx, outputs } = funded.template;
		// Its own inputs and outputs first and as they were, then coins, then change.
		const own = {
			...tx,
			txIn: tx.txIn.slice(0, held.length),
			txOut: tx.txOut.slice(0, paid.length)
		};
		assert(proof.encodeTx(own).equals(before));
		const change = tx.txOut.slice(paid.length);
		assert(change.length <= 1);
		for (const { value, pkScript } of change) {
			const to = unwrap(await wallet.getChangeAddress()).address;
			assert(address.toOutputScript(to, networks.regtest).equals(pkScript));
			assert(value >= BigInt(KIND[type].dust), `${value} is dust`);
		}
		assert.equal(outputs.length, tx.txOut.length);
		assert.equal(
			!!outputs[paid.length]?.internalKey,
			type === p2tr && !!change.length
		);
		const listed = new Map(
			wallet.listUtxos().map((u) => [`${u.tx_hash}:${u.tx_pos}`, u.value])
		);
		const coins = tx.txIn.slice(held.length).map(({ prevOut }) => {
			const txid = Buffer.from(prevOut.hash).reverse().toString('hex');
			return listed.get(`${txid}:${prevOut.index}`)!;
		});
		const tag = `ts-tap-fee:${id}`;
		assert.equal(frozen().filter((t) => t === tag).length, coins.length);
		// The fee is what is not paid out, and pays the rate for the real size.
		const sum = (of: readonly (number | bigint)[]): number =>
			of.reduce<number>((total, value) => total + Number(value), 0);
		const fee =
			sum(held) + sum(coins) - sum(tx.txOut.map(({ value }) => value));
		assert.equal(funded.fee, BigInt(fee));
		const signed = Transaction.fromBuffer(
			proof.encodeTx(await anchor.signTransfer(funded.psbt))
		);
		const size = signed.virtualSize();
		assert(size <= funded.vsize! && funded.vsize! <= size + 3 * coins.length);
		assert(fee >= Math.ceil(size * feeRate), `${fee} for ${size} vB`);
		return { fee, coins, change: Number(change[0]?.value ?? 0), funded };
	};
	/** No sat above the rate, but for change that would be dust. */
	const fair = ({ fee, change, funded }: Sent, feeRate: number): void => {
		const { dust, output } = KIND[wallet.addressType];
		const price = (size: number): number =>
			Math.ceil(Math.max(feeRate < 2 ? FLOOR : 0, size) * feeRate);
		const size = funded.vsize!;
		const most = change ? price(size) : price(size + output) + dust - 1;
		assert(fee <= most, `${fee} for ${size} vB, ${most} at the most`);
	};
	const refused = async (
		run: Promise<unknown>,
		code: TapError['code']
	): Promise<TapError> => {
		const error = await run.then(
			() => assert.fail('it was taken'),
			(e: unknown) => e
		);
		assert(error instanceof TapError, String(error));
		assert.equal(error.code, code, error.message);
		return error;
	};
	const short = async (
		run: Promise<unknown>
	): Promise<{ missing: number; kept: number }> => {
		const { details } = await refused(run, BeignetErrorCode.Funding);
		assert(details, 'it does not say how much is missing');
		const { missingSatoshis, keptSatoshis } = details as Record<string, bigint>;
		return { missing: Number(missingSatoshis), kept: Number(keptSatoshis) };
	};

	for (const count of [1, 5])
		for (const value of [1_000, 5_550, 173_560])
			it(`${count} with ${value} sats each pay what they can, and a coin what is short`, async () => {
				const held = Array<number>(count).fill(value);
				const over = count * value - 2_000;
				for (const feeRate of RATES) {
					const enough = over >= BARE[count] * feeRate;
					await sources.coins();
					if (enough) {
						const alone = await send(held, feeRate);
						assert.deepEqual(alone.coins, []);
						fair(alone, feeRate);
					} else {
						const { missing, kept } = await short(send(held, feeRate));
						assert(missing > 0);
						assert.equal(kept, 0);
					}
					// A small coin is there: taken when it is needed and is enough.
					await sources.coins([10_000, 1]);
					const needs = Math.ceil((BARE[count] + 68.25) * feeRate) - over;
					if (enough || needs <= 10_000) {
						const beside = await send(held, feeRate);
						assert.deepEqual(beside.coins, enough ? [] : [10_000]);
						fair(beside, feeRate);
						await anchor.releaseFunding(`send:${sends - 1}`);
					} else await short(send(held, feeRate));
					// One that is kept for something else is never taken.
					await sources.coins([100_000, 1]);
					await freeze(100_000, 'claims');
					if (enough) await send(held, feeRate);
					else assert.equal((await short(send(held, feeRate))).kept, 100_000);
					assert.deepEqual(frozen(), ['claims']);
					await unfreeze();
				}
			});

	it('one sat decides whether a coin is needed, and one whether there is change', async () => {
		await sources.coins([50_000, 1]);
		const at = async (over: number): Promise<number[]> => {
			const id = 'send:edge';
			const { fee, coins, change } = await send([2_000 + over], 2, { id });
			await anchor.releaseFunding(id);
			return [coins.length, fee, change];
		};
		// 154 vB without change, 185 with it, and 294 sats is what is no dust.
		assert.deepEqual(await at(307), [1, 508, 50_000 + 307 - 508]);
		assert.deepEqual(await at(308), [0, 308, 0]);
		assert.deepEqual(await at(309), [0, 309, 0]);
		assert.deepEqual(await at(663), [0, 663, 0]);
		assert.deepEqual(await at(664), [0, 370, 294]);
		assert.deepEqual(await at(5_000), [0, 370, 4_630]);
	});

	it('below 2 sat/vB the price is that of 256 vB, as Beignet prices its own, out of what is left over alone', async () => {
		await sources.coins([50_000, 1]);
		const at = async (over: number, feeRate = 1): Promise<number[]> => {
			const id = 'send:low';
			const { fee, coins, change } = await send([2_000 + over], feeRate, {
				id
			});
			await anchor.releaseFunding(id);
			return [coins.length, fee, change];
		};
		assert.deepEqual(await at(153), [1, 256, 50_000 + 153 - 256]);
		assert.deepEqual(await at(154), [0, 154, 0]);
		// From 185 vB and 294 sats on there is change, and the rest makes up the 256.
		assert.deepEqual(await at(478), [0, 478, 0]);
		assert.deepEqual(await at(479), [0, 185, 294]);
		assert.deepEqual(await at(549), [0, 255, 294]);
		assert.deepEqual(await at(551), [0, 256, 295]);
		assert.deepEqual(await at(3_550), [0, 256, 3_294]);
		assert.deepEqual(await at(3_550, 1.9), [0, 487, 3_063]);
		assert.deepEqual(await at(3_550, 2), [0, 370, 3_180]);
	});

	it('takes the smallest coin that covers what is short', async () => {
		// 1,000 sats short of the outputs, and 222.25 vB with one coin.
		await sources.coins([100_000, 1], [3_229, 1], [3_230, 1], [9_000, 1]);
		assert.deepEqual((await send([1_000], 10)).coins, [3_230]);
		assert.deepEqual((await send([1_000], 10)).coins, [9_000]);
		assert.deepEqual((await send([1_000], 10)).coins, [100_000]);
		// The last one alone is one sat too small.
		await short(send([1_000], 10));
	});

	it('takes the largest first when none covers it alone, and none that costs more than it brings', async () => {
		await sources.coins([680, 1], [1_800, 1], [2_000, 1], [1_900, 1]);
		assert.deepEqual((await send([1_000], 10)).coins, [2_000, 1_900, 1_800]);
		// Each brings about 817 sats of the 2,540 that are short, and the first nothing.
		await sources.coins([680, 1], [1_500, 1], [1_500, 1], [1_500, 1]);
		await short(send([1_000], 10));
		await sources.coins([680, 1], [1_600, 1], [1_600, 1], [1_600, 1]);
		assert.deepEqual((await send([1_000], 10)).coins, [1_600, 1_600, 1_600]);
	});

	it('takes a confirmed coin first, and another only when those are not enough or cost too much', async () => {
		await sources.coins([4_000, 0], [60_000, 1], [70_000, 0]);
		assert.deepEqual((await send([1_000], 10)).coins, [60_000]);
		assert.deepEqual((await send([1_000], 10)).coins, [4_000]);
		await sources.coins([2_500, 1], [2_400, 1], [70_000, 0]);
		assert.deepEqual((await send([1_000], 10)).coins, [2_500, 2_400]);
		await anchor.releaseFunding(`send:${sends - 1}`);
		assert.deepEqual(
			(await send([1_000], 10, { maxFee: 2_600 })).coins,
			[70_000]
		);
	});

	it('never takes a frozen coin, whoever froze it, and says what lies on them', async () => {
		await sources.coins(
			[20_000, 1],
			[30_000, 1],
			[40_000, 1],
			[50_000, 1],
			[60_000, 1]
		);
		await freeze(20_000, 'claims');
		await freeze(30_000);
		// What holds units is no coin that somebody keeps.
		await freeze(60_000, 'ts-tap-anchor');
		assert.deepEqual((await send([1_000], 1)).coins, [40_000]);
		assert.deepEqual((await send([1_000], 1)).coins, [50_000]);
		const before = frozen();
		assert.equal((await short(send([1_000], 1))).kept, 140_000);
		assert.deepEqual(frozen(), before);
	});

	it('takes no coin that is frozen while the transaction is built', async () => {
		await sources.coins([20_000, 1]);
		const built = wallet.transaction.createUnsignedPsbt;
		wallet.transaction.createUnsignedPsbt = async (
			...args
		): ReturnType<typeof built> => {
			const answer = await built(...args);
			await freeze(20_000, 'claims');
			return answer;
		};
		await refused(send([1_000], 1), BeignetErrorCode.Funding);
		assert.deepEqual(frozen(), ['claims']);
	});

	for (const type of [p2wpkh, p2tr, p2sh, p2pkh]) {
		it(`the sum that it asks for is enough, and one sat less is not, with coins of ${type}`, async () => {
			await open(type);
			for (const feeRate of [...RATES, 1.7])
				for (const there of [[], [600], [2_000, 1_900], [900, 900, 700]])
					for (const held of [[1_000], [2_100], [1_000, 1_000, 1_000]]) {
						const id = `${feeRate}/${there.join()}/${held.join()}`;
						const beside = async (more?: number): Promise<Sent> => {
							await anchor.releaseFunding(id);
							await sources.coins(
								...there.map((value): [number, number] => [value, 1]),
								...(more === undefined ? [] : [[more, 0] as [number, number]])
							);
							return send(held, feeRate, { id });
						};
						const enough = await beside().then(
							() => true,
							() => false
						);
						if (enough) continue;
						const { missing } = await short(beside());
						for (const more of [missing, missing + 1_000])
							assert((await beside(more)).coins.includes(more), id);
						await short(beside(missing - 1));
					}
		});
		it(`change goes to an address of its own, ${type}`, async () => {
			await open(type);
			await sources.coins([60_000, 1]);
			const { coins, change } = await send([1_000], 10);
			assert.deepEqual(coins, [60_000]);
			assert(change > 50_000);
			assert((await send([173_560], 10)).change > 160_000);
		});
	}

	it('holds the fee that is paid to both ceilings, in each shape', async () => {
		const shapes: [number[], number][] = [
			[[173_560], 0],
			[[2_400], 0],
			[[1_000], 50_000],
			[[1_000], 1_500]
		];
		for (const [held, coin] of shapes) {
			await open();
			await sources.coins(...(coin ? [[coin, 1] as [number, number]] : []));
			const { fee, coins } = await send(held, 2, { id: 'send:a' });
			assert.equal(coins.length, coin ? 1 : 0);
			await anchor.releaseFunding('send:a');
			await refused(
				send(held, 2, { maxFee: fee - 1 }),
				WalletErrorCode.FeeAboveLimit
			);
			assert.deepEqual(frozen(), []);
			assert.equal((await send(held, 2, { maxFee: fee })).fee, fee);
			await unfreeze();
			const mine = new BeignetWallet(wallet, keys, { maxFee: fee - 1 });
			const template = await sources.template(keys, held, [1_000, 1_000]);
			await refused(
				mine.fundTransfer(template, 2, 'send:b'),
				BeignetErrorCode.Fee
			);
			assert.deepEqual(frozen(), []);
		}
	});

	it('refuses an output that no node would relay', async () => {
		await sources.coins([50_000, 1]);
		for (const paid of [
			[1_000, 329],
			[0, 1_000]
		])
			await refused(send([5_550], 1, { paid }), BeignetErrorCode.Funding);
		assert.equal((await send([5_550], 1, { paid: [1_000, 330] })).fee, 256);
	});

	it('a second funding under the same name chooses anew and lets go of what it does not spend', async () => {
		await sources.coins([5_000, 1], [40_000, 1]);
		const id = 'send:again';
		const first = await send([1_000], 10, { id });
		assert.deepEqual(first.coins, [5_000]);
		assert.deepEqual((await send([1_000], 100, { id })).coins, [40_000]);
		assert.deepEqual((await send([1_000], 2, { id })).coins, [5_000]);
		assert.deepEqual((await send([5_550], 2, { id })).coins, []);
		assert.deepEqual(frozen(), []);
		// The first one lost its coin, so it can no longer be signed.
		await refused(
			anchor.signTransfer(first.funded.psbt),
			WalletErrorCode.FundingLost
		);
	});

	it('signs a transaction without a coin, and none whose record left one out', async () => {
		assert.deepEqual((await send([5_550], 1)).coins, []);
		await sources.coins([5_000, 1]);
		const { funded } = await send([1_000], 1, { id: 'send:x' });
		const psbt = Psbt.fromBase64(funded.psbt);
		const [record] = psbt.data.globalMap.unknownKeyVals!;
		assert.equal(JSON.parse(record.value.toString()).coins.length, 1);
		record.value = Buffer.from(JSON.stringify({ id: 'send:x', coins: [] }));
		await refused(
			anchor.signTransfer(psbt.toBase64()),
			WalletErrorCode.FundingLost
		);
	});

	it('says beforehand which coins it would take, and none where none is needed', async () => {
		await sources.coins([5_000, 1], [40_000, 1]);
		for (const [held, feeRate] of [
			[[1_000], 10],
			[[1_000], 100],
			[[5_550], 10],
			[[1_000, 1_000], 1]
		] as const) {
			const id = 'send:said';
			const { tx } = await sources.template(keys, held, [1_000, 1_000]);
			const said = await anchor.previewFunding(
				tx.txOut,
				held.map(BigInt),
				feeRate
			);
			assert.deepEqual(frozen(), []);
			const { coins } = await send([...held], feeRate, { id });
			await anchor.releaseFunding(id);
			assert.deepEqual(
				said.map(({ value }) => Number(value)),
				coins
			);
		}
	});

	it('says beforehand what a transfer costs, whatever its outputs will pay to', async () => {
		await sources.coins([5_000, 1], [40_000, 1]);
		for (const [held, feeRate] of [
			[[1_000], 10],
			[[1_000], 100],
			[[5_550], 1],
			[[5_550], 10],
			[[1_000, 1_000], 1]
		] as const) {
			const id = 'send:said';
			const outputs = [1_000n, 1_000n].map((value) => ({
				value,
				pkScript: TAPROOT
			}));
			const sats = held.map(BigInt);
			const said = await anchor.previewTransfer(outputs, sats, feeRate);
			assert.deepEqual(frozen(), []);
			const { fee, coins, change } = await send([...held], feeRate, { id });
			assert.deepEqual(said, {
				fee: BigInt(fee),
				coins: BigInt(coins.reduce((sum, value) => sum + value, 0)),
				change: BigInt(change)
			});
			const before = frozen();
			// As it would be in the place of that one.
			assert.deepEqual(
				await anchor.previewTransfer(outputs, sats, feeRate, { without: id }),
				said
			);
			assert.deepEqual(frozen(), before);
			await anchor.releaseFunding(id);
		}
	});

	it('counts no coin as free beforehand but those of the one it takes the place of', async () => {
		await sources.coins([5_000, 1], [6_000, 1]);
		const outputs = [1_000n, 1_000n].map((value) => ({
			value,
			pkScript: TAPROOT
		}));
		await send([1_000], 1, { id: 'send:a' });
		await freeze(6_000, 'claims');
		const preview = (without?: string): Promise<{ coins: bigint }> =>
			anchor.previewTransfer(outputs, [1_000n], 1, { without });
		assert.equal((await preview('send:a')).coins, 5_000n);
		for (const without of [undefined, 'send:b', 'a', 'claims'])
			assert.equal(
				(await refused(preview(without), BeignetErrorCode.Funding)).details
					?.keptSatoshis,
				11_000n
			);
		await refused(
			anchor.previewTransfer(outputs, [900_000n], 9_000),
			BeignetErrorCode.Fee
		);
		await refused(
			anchor.previewTransfer(outputs, [1_000n], 0),
			BeignetErrorCode.Fee
		);
	});
});
