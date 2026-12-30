import { strict as assert } from 'node:assert';
import { mock } from 'node:test';
import {
	asset,
	courier,
	lightning,
	proof,
	tapfreighter,
	tapgarden,
	type tapsend
} from 'doberge';
import { FakeWallet, TestKeys } from '../../../tests/unit/tapgarden_fixtures';
import { BeignetChain, type BlockAnswer, type BlockProver } from '../src/chain';
import { PROVEN_BLOCKS } from '../src/proven-blocks';
import {
	display,
	engineOver,
	headerChain,
	NO_HEADERS,
	payTo,
	proved,
	TestNode,
	TestServer,
	type TestEngine
} from './chain-server';

/*
 * What a node proved is kept, how often it is asked for what it could not
 * prove, and what happens to a kept block that the chain server has elsewhere,
 * and to the files of a wallet that name it.
 */
const { ChainNoAnswer } = tapgarden.TapgardenErrorCode;
const MINUTE = 60_000;

const rowsOf = (store: lightning.LightningStore): string[] =>
	store.transaction((tx) => tx.keys(PROVEN_BLOCKS)).sort();
const rowOf = (header: proof.BlockHeader, height: number): string =>
	`${PROVEN_BLOCKS}${height}/${display(proof.blockHash(header))}`;
/** What runs without a wait of its own ends in between. */
const idle = (): Promise<void> => new Promise((done) => setTimeout(done, 2));

/** Any header, of its own for each number: this node looks at none. */
const headerOf = (nonce: number): proof.BlockHeader => ({
	version: 1,
	prevBlock: Buffer.alloc(32),
	merkleRoot: Buffer.alloc(32),
	timestamp: 0,
	bits: 0,
	nonce
});
/** Blocks so far from each other that no list of headers holds two of them. */
const far = (count: number, from = 0): asset.NamedBlock[] =>
	Array.from({ length: count }, (_, i) => ({
		header: headerOf(from + i),
		height: 1000 * (from + i + 1)
	}));

/** A wallet over a server, where what it sends waits for the next block. */
class Payer extends FakeWallet implements tapfreighter.TransferWallet {
	constructor(private readonly server: TestServer) {
		super();
	}
	override async broadcast(tx: proof.MsgTx): Promise<void> {
		await super.broadcast(tx);
		const { mempool } = this.server;
		if (!mempool.includes(tx)) mempool.push(tx);
	}
	async fundTransfer(
		template: tapsend.AnchorTemplate
	): Promise<{ psbt: string; template: tapsend.AnchorTemplate }> {
		return { psbt: proof.encodeTx(template.tx).toString('hex'), template };
	}
	async signTransfer(psbt: string): Promise<proof.MsgTx> {
		const tx = proof.decodeTx(Buffer.from(psbt, 'hex'));
		for (const input of tx.txIn) input.witness = [Buffer.alloc(64, 1)];
		return tx;
	}
}

describe('What a node proved is kept', () => {
	const now = Date.now;
	let later = 0;
	let server: TestServer;
	let store: lightning.LightningStore;
	beforeEach(() => {
		later = 0;
		Date.now = (): number => now() + later;
		store = new lightning.MemoryLightningStore();
		server = new TestServer();
		while (server.tip < 200) server.mine();
	});
	afterEach(() => {
		Date.now = now;
		server.stop();
	});
	const over = (
		node: BlockProver,
		kept: lightning.LightningStore | undefined = store
	): BeignetChain => {
		const chain = new BeignetChain(server.wallet(), {
			timeoutMs: 0,
			pollIntervalMs: 1
		});
		chain.proveBlocksWith(node, kept);
		return chain;
	};
	const standing = (
		chain: BeignetChain,
		height: number,
		at = height
	): Promise<tapgarden.BlockStanding> =>
		tapgarden.blockStanding(chain, server.headers[height], at);
	const silence = { code: ChainNoAnswer };
	/** A node over no server, which proves whatever `proves` takes. */
	const node = (
		proves: (height: number) => boolean | Promise<boolean>,
		tip = 1_000_000
	): BlockProver & { calls: number[][]; tip: number } => ({
		calls: [],
		tip,
		canProveBlocks: () => true,
		getCurrentBlockHeight(): number {
			return this.tip;
		},
		async proveBlocks(blocks): Promise<BlockAnswer[]> {
			this.calls.push(blocks.map(({ height }) => height));
			return Promise.all(
				blocks.map(async ({ height }) =>
					(await proves(height)) ? proved(this.tip - height + 1) : NO_HEADERS
				)
			);
		}
	});

	/** The second is undefined where the engine that the tests run on proves no blocks. */
	const PROVERS = [
		['a node', (): BlockProver => new TestNode(server)],
		[
			"the engine's own prover",
			(): BlockProver | undefined => engineOver(server)
		]
	] as const;

	it('a block with 144 on it is not asked for again, by the next start neither, and any other is left to the node', async () => {
		const engine = new TestNode(server);
		const chain = over(engine);
		for (const height of [55, 56, 57, 200])
			assert.equal(await standing(chain, height), 'there');
		assert.deepEqual(
			rowsOf(store),
			[55, 56].map((at) => rowOf(server.headers[at], at)).sort()
		);
		engine.calls.length = 0;
		for (const height of [55, 56, 57]) await standing(chain, height);
		assert.deepEqual(engine.calls, [[57]]);

		const next = new TestNode(server);
		next.silent = true;
		const restarted = over(next);
		for (const height of [55, 56])
			assert.equal(await standing(restarted, height), 'there');
		for (const height of [57, 200])
			await assert.rejects(standing(restarted, height), silence);
		assert.deepEqual(next.calls, [[57], [200]]);
		// The same header at another height is another question.
		await assert.rejects(standing(restarted, 55, 54), silence);
		assert.equal(rowsOf(store).length, 2);
	});

	it('its depth is the one that was shown: at least 145, whatever the tip says', async () => {
		const engine = new TestNode(server);
		const { provenBlocks } = over(engine);
		const depth = (height: number): Promise<number> =>
			provenBlocks!.confirmations(server.headers[height], height);
		assert.deepEqual(
			await Promise.all([10, 10, 57, 200].map(depth)),
			[191, 191, 144, 1]
		);
		// The tip falls back, or the server counts less.
		server.off = -120;
		assert.equal(await depth(10), 145);
	});

	it('ten thousand rows are kept, and the oldest go first', async () => {
		store.transaction((tx) => {
			for (let i = 0; i < 10_000; i++)
				tx.put(rowOf(headerOf(i), 10_000 - i), String(1000 + i));
		});
		const chain = over(new TestNode(server));
		await standing(chain, 5);
		await standing(chain, 6);
		const rows = new Set(rowsOf(store));
		assert.equal(rows.size, 10_000);
		for (const [i, there] of [
			[0, false],
			[1, false],
			[2, true],
			[9999, true]
		] as const)
			assert.equal(rows.has(rowOf(headerOf(i), 10_000 - i)), there, String(i));
		for (const at of [5, 6]) assert(rows.has(rowOf(server.headers[at], at)));
	});

	it('a store that takes no row changes nothing for the block', async () => {
		let broken = false;
		const chain = over(new TestNode(server), {
			transaction: (run) => {
				if (broken) throw Error('the disk is full');
				return store.transaction(run);
			}
		});
		broken = true;
		assert.equal(await standing(chain, 10), 'there');
		assert.deepEqual(rowsOf(store), []);
	});

	it('a long list goes out in parts, and what a part proved is kept before the next', async () => {
		const blocks = far(300);
		let stopped = 0;
		const first = node(() => ++stopped <= 120);
		await assert.rejects(
			over(first).provenBlocks!.ahead([...blocks].reverse()),
			silence
		);
		assert.deepEqual(
			first.calls.map((heights) => heights.length),
			[50, 50, 50, 50]
		);
		assert.deepEqual(
			first.calls.flat(),
			blocks.slice(0, 200).map(({ height }) => height)
		);
		assert.equal(rowsOf(store).length, 120);

		const second = node(() => true);
		await over(second).provenBlocks!.ahead(blocks);
		assert.deepEqual(
			second.calls.map((heights) => heights.length),
			[50, 50, 50, 30]
		);
		assert.equal(rowsOf(store).length, 300);
		const third = node(() => false);
		await over(third).provenBlocks!.ahead(blocks);
		assert.deepEqual(third.calls, []);
	});

	it('a block without an answer is asked for again after the next block or a minute', async () => {
		const silent = node(() => false);
		const { provenBlocks } = over(silent);
		const [{ header, height }, other] = far(2);
		const ask = (): Promise<void> =>
			assert.rejects(provenBlocks!.confirmations(header, height), silence);
		await ask();
		await ask();
		// Who needs both is not helped by the other alone.
		const both = (): Promise<void> =>
			assert.rejects(provenBlocks!.ahead([other, { header, height }]), silence);
		await both();
		assert.deepEqual(silent.calls, [[1000]]);
		later += MINUTE - 1000;
		await ask();
		assert.equal(silent.calls.length, 1);
		later += 1000;
		await ask();
		assert.equal(silent.calls.length, 2);
		silent.tip++;
		await both();
		assert.deepEqual(silent.calls.slice(2), [[1000, 2000]]);
	});

	for (const [where, height] of [
		['deep', 1000],
		['near the tip', 999_990]
	] as const)
		it(`an older call without an answer takes nothing of what a newer one proved, ${where}`, async () => {
			let give: (yes: boolean) => void;
			const held = new Promise<boolean>((done) => (give = done));
			let asked = 0;
			const engine = node((at) => (at === 500_000 ? held : asked++ > 0));
			const { provenBlocks } = over(engine);
			const block = { header: headerOf(1), height };
			const both = [block, { header: headerOf(2), height: 500_000 }];
			const older = assert.rejects(provenBlocks!.ahead(both), silence);
			await idle();
			const alone = (): Promise<number> =>
				provenBlocks!.confirmations(block.header, height);
			const depth = await alone();
			give!(true);
			await older;
			assert.equal(await alone(), depth);
			await provenBlocks!.ahead(both);
		});

	it('a start that is refused, and comes again with the same node and store, begins no new count', async () => {
		const silent = node(() => false);
		const chain = over(silent);
		for (let starts = 0; starts < 5; starts++) {
			chain.proveBlocksWith(silent, store);
			await assert.rejects(chain.provenBlocks!.ahead(far(8)), silence);
		}
		assert.equal(silent.calls.length, 1);

		const busy = node(() => true, 1_100_000);
		chain.proveBlocksWith(busy);
		await chain.provenBlocks!.ahead(far(990));
		chain.proveBlocksWith(busy);
		await assert.rejects(
			chain.provenBlocks!.ahead(far(20, 1000)),
			/too many blocks were asked for a while ago/
		);
		// Another store has rows of its own.
		chain.proveBlocksWith(busy, store);
		await chain.provenBlocks!.ahead(far(20, 1000));
		assert.equal(rowsOf(store).length, 20);
	});

	it('what another tip came in the way of goes out again at once, three times at most', async () => {
		/** How many answers come after a block, and say nothing. */
		let late = 3;
		const engine = node((height) => {
			if (height < 3000 || !late) return true;
			late--;
			server.mine();
			return false;
		});
		const { provenBlocks } = over(engine);
		const [one, two, three, four] = far(4);
		await provenBlocks!.ahead([one, two, three]);
		const calls = [[1000, 2000, 3000], [3000], [3000], [3000]];
		assert.deepEqual(engine.calls, calls);
		await provenBlocks!.ahead([three]);
		assert.deepEqual(engine.calls, calls);

		late = 5;
		await assert.rejects(provenBlocks!.ahead([four]), silence);
		assert.deepEqual(
			engine.calls,
			calls.concat(Array.from({ length: 4 }, () => [4000]))
		);
		// It is asked for again after the next block or a minute, as any other.
		await assert.rejects(provenBlocks!.ahead([four]), silence);
		assert.equal(engine.calls.length, 8);
		later += MINUTE;
		await provenBlocks!.ahead([four]);
		assert.equal(engine.calls.length, 10);
	});

	it("the engine's own prover drops what it was reading by the tip before, and is asked again", async function () {
		let late = 2;
		const prover = engineOver(server, (headers) => {
			// Two at once: the tip that it hears of does not build on the last.
			for (let i = 0; late && i < 2; i++) server.mine();
			late = Math.max(0, late - 1);
			return headers;
		});
		if (!prover) return this.skip();
		const [alone] = await prover.proveBlocks([
			{ header: proof.encodeBlockHeader(server.headers[199]), height: 199 }
		]);
		assert.equal(alone.status, 'unavailable');
		assert.equal(await standing(over(prover), 199), 'there');
		assert.deepEqual(prover.lists, [
			[199, 2],
			[199, 4],
			[199, 6]
		]);
	});

	/**
	 * Three calls for the block at 199: the second comes after other blocks, and
	 * the third while it goes out again. `answer` lets go what is on its way.
	 */
	const threeCalls = async (
		chain: BeignetChain,
		answer: () => void
	): Promise<string[]> => {
		const calls = [standing(chain, 199)];
		await idle();
		for (let i = 0; i < 2; i++) server.mine();
		calls.push(standing(chain, 199));
		await idle();
		answer();
		await idle();
		calls.push(standing(chain, 199));
		await idle();
		answer();
		return Promise.all(calls);
	};
	const THERE = ['there', 'there', 'there'];

	it('another tip is as little in the way of other calls for the same block, which get the answer of the one on its way', async () => {
		let onItsWay: Promise<boolean> | undefined;
		let say: (yes: boolean) => void;
		let answers = 0;
		const engine = node(
			() => (onItsWay ??= new Promise((done) => (say = done)))
		);
		const answer = (): void => {
			onItsWay = undefined;
			say(answers++ > 0);
		};
		assert.deepEqual(await threeCalls(over(engine), answer), THERE);
		assert.equal(answers, 2);
		assert.equal(engine.calls.length, 5);
		// A server that says nothing under one tip is not asked again at once,
		// under the next one neither.
		const silent = node(() => false);
		const chain = over(silent, new lightning.MemoryLightningStore());
		for (const calls of [2, 4]) {
			await Promise.all(
				[199, 199].map((at) => assert.rejects(standing(chain, at), silence))
			);
			assert.equal(silent.calls.length, calls);
			server.mine();
			later += MINUTE;
		}
	});

	it("nor have they to do without the answer of the engine's own prover", async function () {
		const held: (() => void)[] = [];
		const prover = engineOver(
			server,
			(headers) => new Promise((done) => held.push(() => done(headers)))
		);
		if (!prover) return this.skip();
		const answer = (): void => held.splice(0).forEach((give) => give());
		assert.deepEqual(await threeCalls(over(prover), answer), THERE);
		assert.deepEqual(prover.lists, [
			[199, 2],
			[199, 4]
		]);
	});

	it('an hour without an answer leaves enough to ask for a long file as soon as there is one', async () => {
		let silent = true;
		const engine = node(() => !silent);
		const { provenBlocks } = over(engine);
		for (let minutes = 0; minutes < 60; minutes++) {
			await assert.rejects(provenBlocks!.ahead(far(300)), silence);
			later += MINUTE;
		}
		assert.equal(engine.calls.length, 60);
		silent = false;
		await provenBlocks!.ahead(far(300));
		assert.equal(rowsOf(store).length, 300);
	});

	it('no more headers go out than a server gives, and neighbours share theirs', async () => {
		const engine = node(() => true, 1_100_000);
		const { provenBlocks } = over(engine, undefined);
		// Nobody is asked for what is wrong in itself.
		const { proveBlocks } = engine;
		engine.proveBlocks = async (blocks): Promise<BlockAnswer[]> =>
			blocks.map(() => ({ status: 'wrong', reason: 'no work' }));
		await provenBlocks!.ahead(far(990, 5000));
		engine.proveBlocks = proveBlocks;
		// Two calls at once share theirs too.
		await Promise.all([990, 990].map((n) => provenBlocks!.ahead(far(n))));
		engine.calls.length = 0;
		// Ten more are left, of 145 headers each.
		await assert.rejects(
			provenBlocks!.ahead(far(20, 1000)),
			/too many blocks were asked for a while ago/
		);
		assert.deepEqual(engine.calls, []);
		// 36 of them share 565 headers and the other 9 take 241: 644 are left.
		const near = (count: number): asset.NamedBlock[] =>
			Array.from({ length: count }, (_, i) => ({
				header: headerOf(5000 + i),
				height: 1_050_000 + 12 * i
			}));
		await provenBlocks!.ahead(near(45));
		await assert.rejects(provenBlocks!.ahead(far(5, 1000)), silence);
		await provenBlocks!.ahead(far(4, 1000));
		// Those that the node proved before cost nothing.
		await provenBlocks!.ahead(far(990));
		await assert.rejects(provenBlocks!.ahead(far(20, 1000)), silence);
		// 16 blocks of 145 headers, less the 64 that are left, are given back
		// after 168 seconds at 145,000 in three hours.
		later += 110_000;
		await assert.rejects(provenBlocks!.ahead(far(20, 1000)), silence);
		later += 60_000;
		await provenBlocks!.ahead(far(20, 1000));
	});

	it('a block near the tip that the node proved before costs nothing, however often it is asked for', async () => {
		const { provenBlocks } = over(node(() => true));
		const block = { header: headerOf(1), height: 999_990 };
		for (let i = 0; i < 1200; i++) await provenBlocks!.ahead([block]);
		await provenBlocks!.ahead(far(1));
	});

	describe('a kept block that the server has elsewhere', () => {
		it('is found by the look at five rows with each new tip, in turn', async () => {
			const chain = over(new TestNode(server));
			for (let height = 1; height <= 12; height++)
				await standing(chain, height);
			const looks = async (): Promise<string[]> => {
				server.mine();
				server.asked.length = 0;
				await standing(chain, 1);
				await idle();
				return [...server.asked];
			};
			const reads = (...heights: number[]): string[] =>
				heights.map((height) => `getHeader ${height}`);
			assert.deepEqual(await looks(), reads(1, 2, 3, 4, 5));
			assert.deepEqual(await looks(), reads(6, 7, 8, 9, 10));
			assert.deepEqual(await looks(), reads(11, 12));
			assert.deepEqual(await looks(), reads(1, 2, 3, 4, 5));
			// One look for a tip.
			server.asked.length = 0;
			await standing(chain, 1);
			await idle();
			assert.deepEqual(server.asked, []);
			assert.equal(rowsOf(store).length, 12);
		});

		it('keeps its row while the server gives no answer about it', async () => {
			const chain = over(new TestNode(server));
			await standing(chain, 1);
			server.fails = { at: 1, how: 'whole', on: true };
			server.mine();
			assert.equal(await standing(chain, 1), 'there');
			await idle();
			assert.equal(rowsOf(store).length, 1);
			assert.equal(await standing(chain, 1), 'there');
		});

		it('gets no row from a call that was on its way while it was found there', async () => {
			let give: (yes: boolean) => void;
			const held = new Promise<boolean>((done) => (give = done));
			const engine = node((height) => (height === 21 ? held : true), 200);
			const chain = over(engine);
			server.off = 1;
			const older = chain.provenBlocks!.ahead(
				[10, 20].map((at) => ({ header: server.headers[at], height: at + 1 }))
			);
			await idle();
			assert.equal(await standing(chain, 10, 11), 'there');
			assert.equal(rowsOf(store).length, 1);
			server.off = 0;
			engine.tip++;
			await standing(chain, 10, 11);
			await idle();
			assert.equal(await standing(chain, 10, 11), 'moved');
			give!(true);
			await older;
			assert.equal(await standing(chain, 10, 11), 'moved');
			assert.deepEqual(rowsOf(store), [rowOf(server.headers[20], 21)]);
		});

		for (const [name, engine] of PROVERS)
			it(`has every height in a stored file with it, whether the server counts wrong or right again, by ${name}`, async function () {
				const prover = engine();
				if (!prover) return this.skip();
				const keys = new TestKeys();
				const config = {
					keyRing: keys,
					signer: keys,
					wallet: new Payer(server),
					chain: over(prover),
					stores: tapfreighter.memoryFreighterStores(),
					network: 'regtest' as const,
					courier: (): courier.MemoryCourier => new courier.MemoryCourier()
				};
				const minter = new tapgarden.Minter(config);
				const freighter = new tapfreighter.Freighter(config);
				await minter.queue({
					name: 'flow asset',
					type: asset.AssetType.Normal,
					amount: 1000n
				});
				const { batchId } = await minter.finalize({ feeRate: 1 });
				server.mine(...server.mempool);
				await minter.waitForConfirmation(batchId);
				const own = async (): Promise<tapgarden.OwnedAssetRecord> =>
					(await freighter.listAssets()).find((a) => !a.spent && !a.watchOnly)!;
				/** By how many the height of each proof in its file is wrong. */
				const wrong = async (): Promise<number[]> => {
					const { assetId, scriptKey, anchorOutPoint } = await own();
					const { proofs } = config.stores;
					const file = proof.decodeFile(
						(await proofs.getProofFile(assetId, scriptKey, anchorOutPoint))!
					);
					return file.proofs.map((_, i) => {
						const { blockHeader, blockHeight } = proof.fileProofAt(file, i);
						const at = server.headers.findIndex(
							({ timestamp }) => timestamp === blockHeader.timestamp
						);
						return blockHeight - at;
					});
				};
				const spend = async (): Promise<void> => {
					const { id } = await freighter.burn({
						assetId: Buffer.from((await own()).assetId, 'hex'),
						amount: 1n,
						feeRate: 1
					});
					server.mine(...server.mempool);
					await freighter.waitForConfirmation(id);
				};
				while ((await wrong()).length < 8) await spend();
				const pass = async (): Promise<void> => {
					server.mine();
					await freighter.repairProofs();
					await idle();
				};
				for (let i = 0; i < 150; i++) server.mine();
				await pass();
				for (const off of [1, 0]) {
					server.off = off;
					// Five rows are read again in each, so some are found late.
					for (let i = 0; i < 12; i++) await pass();
					const all = await wrong();
					assert.deepEqual(all, Array(all.length).fill(off));
					await spend();
				}
			});

		for (const [name, engine] of PROVERS)
			it(`does not count however sure ${name} is, until the server has it there again`, async function () {
				// The server counts every height one too high, its tip too, and
				// is an honest one from then on, all in one run of the node.
				server.off = 1;
				const prover = engine();
				if (!prover) return this.skip();
				let chain = over(prover);
				const row = rowOf(server.headers[10], 11);
				assert.equal(await standing(chain, 10, 11), 'there');
				assert.deepEqual(rowsOf(store), [row]);
				server.off = 0;
				const [known] = await prover.proveBlocks([
					{ header: proof.encodeBlockHeader(server.headers[10]), height: 11 }
				]);
				assert.equal(known.status, 'proved');
				// The first look after another tip finds it.
				await standing(chain, 10, 11);
				await idle();
				assert.deepEqual(rowsOf(store), []);
				for (let i = 0; i < 3; i++) {
					assert.equal(await standing(chain, 10, 11), 'moved');
					later += MINUTE;
					// The host starts again over the node that still runs.
					chain = over(prover);
				}
				assert.equal(await standing(chain, 10), 'there');
				// A server that gives no answer now says nothing of it.
				server.fails = { at: 1, how: 'whole', on: true };
				later += MINUTE;
				await assert.rejects(standing(chain, 10, 11), silence);
				server.fails = undefined;

				server.off = 1;
				later += MINUTE;
				assert.equal(await standing(chain, 10, 11), 'there');
				assert(rowsOf(store).includes(row));
			});
	});

	for (const [name, engine] of PROVERS)
		it(`a block is not taken at a height next to its own, near the tip or deep below it, by ${name}`, async function () {
			const prover = engine();
			if (!prover) return this.skip();
			const chain = over(prover);
			for (const [height, at] of [
				[200, 199],
				[199, 200],
				[10, 9],
				[10, 11]
			])
				assert.equal(await standing(chain, height, at), 'moved');
			await assert.rejects(standing(chain, 200, 201), silence);
			assert.deepEqual(rowsOf(store), []);
			for (const height of [10, 199, 200])
				assert.equal(await standing(chain, height), 'there');
		});

	describe('for a file of 300 transfers, no two of them in one list of headers', () => {
		const APART = 433;
		let headers: Buffer[];
		let blocks: asset.NamedBlock[];
		before(function () {
			if (!engineOver({ tip: 0, header: () => undefined })) return this.skip();
			headers = headerChain(300 * APART + 400);
			blocks = Array.from({ length: 300 }, (_, i) => {
				const height = (i + 1) * APART;
				return { header: proof.decodeBlockHeader(headers[height]), height };
			});
		});
		beforeEach(() => {
			Date.now = now;
			mock.timers.enable({ apis: ['setTimeout', 'Date'], now: now() });
		});
		afterEach(() => mock.timers.reset());

		type Serve = NonNullable<Parameters<typeof engineOver>[1]>;
		const slow: Serve = (list) =>
			new Promise((done) => setTimeout(() => done(list), 1500));
		/** The next start over the store. The one before it writes nothing from then on. */
		let run = 0;
		const started = (
			serve: Serve
		): { engine: TestEngine; check: () => Promise<void> } => {
			const own = ++run;
			const engine = engineOver(
				{ tip: headers.length - 1, header: (height) => headers[height] },
				serve
			)!;
			const { provenBlocks } = over(engine, {
				transaction: (work) => {
					if (own !== run) throw Error('that start has ended');
					return store.transaction(work);
				}
			});
			return { engine, check: () => provenBlocks!.ahead(blocks) };
		};
		/** Runs a check for so many seconds at most, and says how many it took and what it refused with. */
		const timed = async (
			check: () => Promise<void>,
			most = 600
		): Promise<{ seconds: number; ended: boolean; error?: unknown }> => {
			const from = Date.now();
			const seconds = (): number => (Date.now() - from) / 1000;
			let ended = false;
			let error: unknown;
			void check()
				.catch((e: unknown) => (error = e))
				.finally(() => (ended = true));
			for (;;) {
				await new Promise((next) => setImmediate(next));
				if (ended || seconds() >= most)
					return { seconds: seconds(), ended, error };
				mock.timers.tick(100);
			}
		};
		const minute = (): Promise<unknown> =>
			timed(() => new Promise(() => undefined), 60);

		it('asks a server that takes 1.5 seconds an answer once for each, and by the next start for the rest alone', async () => {
			const first = started(slow);
			const cut = await timed(first.check, 40);
			assert.equal(cut.ended, false);
			// 50 blocks take seven answers one after the other, eight at once.
			assert.equal(rowsOf(store).length, 150);
			const second = started(slow);
			const whole = await timed(second.check);
			assert.equal(whole.error, undefined);
			assert(whole.seconds < 35, String(whole.seconds));
			assert.deepEqual(
				second.engine.lists,
				blocks.slice(150).map(({ height }) => [height, 145])
			);
			assert.equal(rowsOf(store).length, 300);
			for (const { check, engine } of [second, started(slow)]) {
				engine.lists.length = 0;
				const again = await timed(check);
				assert.deepEqual([again.seconds, again.error], [0, undefined]);
				assert.deepEqual(engine.lists, []);
			}
		});

		it('gives up on a silent server after eight lists and half a minute, and asks for no more within the next', async () => {
			let dead = true;
			const { engine, check } = started((list) =>
				dead ? new Promise(() => undefined) : list
			);
			const none = await timed(check);
			assert(tapgarden.isNoAnswer(none.error));
			assert(none.seconds >= 30 && none.seconds < 31, String(none.seconds));
			assert.equal(engine.lists.length, 8);
			for (let i = 0; i < 3; i++) {
				const again = await timed(check);
				assert(tapgarden.isNoAnswer(again.error));
				assert.equal(again.seconds, 0);
			}
			assert.equal(engine.lists.length, 8);
			dead = false;
			await minute();
			assert.equal((await timed(check)).error, undefined);
			assert.equal(engine.lists.length, 308);
		});

		it('keeps nothing of answers that end halfway, and what one server proved when another takes its place', async () => {
			const halves = started((list, first) =>
				first % APART ? [] : list.slice(0, 72)
			);
			const { error } = await timed(halves.check);
			assert(tapgarden.isNoAnswer(error));
			assert.deepEqual(rowsOf(store), []);
			assert.equal(halves.engine.lists.length, 100);

			const { engine, check } = started(slow);
			assert.equal((await timed(check, 5)).ended, false);
			engine.electrum.connectedServer = 'two';
			await minute();
			const changed = await timed(check);
			assert(tapgarden.isNoAnswer(changed.error));
			await minute();
			assert.equal((await timed(check)).error, undefined);
			assert.equal(rowsOf(store).length, 300);
			// Those on their way at the change were asked for twice.
			assert(engine.lists.length <= 316, String(engine.lists.length));
		});
	});

	it('the depth of a transaction is counted by its proof, and no longer by the tip', async () => {
		const tx = payTo(
			{ index: 1 },
			Buffer.concat([Buffer.from([0x51, 0x20]), Buffer.alloc(32, 1)])
		);
		server.mine(tx);
		while (server.tip < 203) server.mine();
		const engine = new TestNode(server);
		const chain = over(engine);
		assert.equal((await chain.confirmed(tx, 3))?.height, 201);
		assert.equal(await chain.confirmed(tx, 4), undefined);
		// The server says that its tip is higher, and the node knows better.
		const { electrum } = (
			chain as unknown as { wallet: ReturnType<TestServer['wallet']> }
		).wallet;
		const real = electrum.subscribeToHeader;
		electrum.subscribeToHeader = async (): ReturnType<typeof real> => {
			const tip = await real();
			if (tip.isOk()) tip.value.height += 100;
			return tip;
		};
		assert.equal(await chain.confirmed(tx, 4), undefined);
		await assert.rejects(chain.waitForConfirmation(tx, 4), /timed out/);
		assert.equal((await chain.confirmed(tx, 3))?.height, 201);
	});

	it('the time at a height is of blocks that are proved, one by the other', async () => {
		const engine = new TestNode(server);
		const chain = over(engine);
		const honest = await chain.meanBlockTimestamp(150);
		assert.equal(honest, server.headers[145].timestamp);
		assert.deepEqual(engine.calls, [[150]]);
		// One below the newest that does not link to it.
		server.headers[143] = { ...server.headers[143], timestamp: 1 };
		await assert.rejects(
			over(engine).meanBlockTimestamp(150),
			tapgarden.isNoAnswer
		);
		server.headers[150] = { ...server.headers[150], timestamp: 1 };
		engine.silent = true;
		await assert.rejects(
			over(engine).meanBlockTimestamp(150),
			tapgarden.isNoAnswer
		);
	});
});
