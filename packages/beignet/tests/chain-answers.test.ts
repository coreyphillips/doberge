import { strict as assert } from 'node:assert';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { proof, TapError, tapgarden } from 'doberge';
import { BeignetChain, type BlockAnswer, type BlockProver } from '../src/chain';
import { BeignetErrorCode } from '../src/keys';
import { display, payTo, scriptHash, TestServer } from './chain-server';

/*
 * What the adapter's chain asks of the server and of the engine, and what it
 * makes of the answers: a block is real, it is not, or nobody can tell.
 * CHAIN_FIXTURES=write makes the fixture anew: it holds the requests of the
 * code from before a block was the engine's to prove.
 */
const REQUESTS = join(__dirname, 'fixtures/chain-requests.json');
const { ChainNoAnswer } = tapgarden.TapgardenErrorCode;

const script = (n: number): Buffer =>
	Buffer.concat([Buffer.from([0x51, 0x20]), Buffer.alloc(32, n)]);

/** A chain of 31 blocks: `paid` in block 10, spent by `spend` in block 20, and `waiting` in no block. */
const chainOf = (): {
	server: TestServer;
	paid: proof.MsgTx;
	spend: proof.MsgTx;
	waiting: proof.MsgTx;
} => {
	const server = new TestServer();
	const paid = payTo({ index: 1 }, script(1), script(2));
	const spend = payTo({ tx: paid, index: 0 }, script(3));
	const waiting = payTo({ tx: spend, index: 0 }, script(4));
	while (server.headers.length < 10) server.mine();
	server.mine(payTo({ index: 2 }, script(8)), paid);
	while (server.headers.length < 20) server.mine();
	server.mine(spend);
	while (server.headers.length < 31) server.mine();
	server.mempool.push(waiting);
	for (const [name, tx] of Object.entries({ paid, spend, waiting })) {
		server.names.set(display(proof.txid(tx)), name);
		tx.txOut.forEach(({ pkScript }, n) =>
			server.names.set(scriptHash(pkScript), `${name}:${n}`)
		);
	}
	return { server, paid, spend, waiting };
};
type World = ReturnType<typeof chainOf>;

/** Every read that a wallet decides something by, with a yes and a no of each. */
const readsOf = ({
	server,
	paid,
	spend,
	waiting
}: World): Record<string, (chain: BeignetChain) => Promise<unknown>> => {
	const out = (
		tx: proof.MsgTx,
		index = 0
	): { hash: Buffer; index: number } => ({ hash: proof.txid(tx), index });
	const at = (tx: proof.MsgTx, index = 0): Buffer => tx.txOut[index].pkScript;
	return {
		'the tip': (chain) => chain.currentHeight(),
		'a block at its height': (chain) =>
			chain.verifyHeader(server.headers[10], 10),
		'the time at a height': (chain) => chain.meanBlockTimestamp(25),
		'the height of a transaction': (chain) =>
			chain.txBlockHeight(proof.txid(paid)),
		'a transaction in a block': (chain) =>
			chain.transactionStatus(proof.txid(paid), at(paid)),
		'a transaction in no block': (chain) =>
			chain.transactionStatus(proof.txid(waiting), at(waiting)),
		'a transaction that is not there': (chain) =>
			chain.transactionStatus(Buffer.alloc(32, 9), at(waiting)),
		'a script that nothing paid': (chain) =>
			chain.transactionStatus(Buffer.alloc(32, 9), script(7)),
		'what spent an output': (chain) => chain.spender(out(paid)),
		'an output that nothing spent': (chain) => chain.spender(out(paid, 1)),
		'a spent output': (chain) => chain.isAnchorUnspent(out(paid), at(paid)),
		'an unspent output': (chain) =>
			chain.isAnchorUnspent(out(paid, 1), at(paid, 1)),
		'the bytes of a transaction': (chain) =>
			chain.getTransaction(display(proof.txid(paid))),
		'a confirmation': (chain) => chain.waitForConfirmation(paid),
		'a payment to a script': (chain) => chain.waitForOutput(at(spend))
	};
};

const FAILURES = ['whole', 'entry', 'odd', 'half', 'path', 'height'] as const;

/** What `run` rejects with. */
const rejection = async (run: () => Promise<unknown>): Promise<TapError> => {
	let value: unknown;
	try {
		value = await run();
	} catch (error) {
		assert(error instanceof TapError, String(error));
		return error;
	}
	throw Error(`answered ${JSON.stringify(value) ?? 'nothing'}`);
};

describe('What the chain server is asked, and what no answer means', () => {
	let world: World;
	let requests: Record<string, string[]>;
	/** Looks once at whatever it waits for. */
	const chain = (): BeignetChain =>
		new BeignetChain(world.server.wallet(), {
			timeoutMs: 0,
			pollIntervalMs: 1
		});
	before(() => {
		requests = JSON.parse(readFileSync(REQUESTS, 'utf8')) as typeof requests;
	});
	beforeEach(() => {
		world = chainOf();
	});
	afterEach(() => world.server.stop());

	it('asks the server for the same as before, read by read', async () => {
		const asked: typeof requests = {};
		for (const [name, read] of Object.entries(readsOf(world))) {
			world.server.asked.length = 0;
			await read(chain());
			asked[name] = [...world.server.asked];
		}
		if (process.env.CHAIN_FIXTURES === 'write')
			writeFileSync(REQUESTS, JSON.stringify(asked, null, '\t') + '\n');
		assert.deepEqual(asked, requests);
	});

	it('answers each read from what the server has', async () => {
		const { server, paid, spend } = world;
		const answers: Record<string, unknown> = {};
		for (const [name, read] of Object.entries(readsOf(world)))
			answers[name] = await read(chain());
		assert.deepEqual(answers, {
			'the tip': 30,
			'a block at its height': undefined,
			'the time at a height': server.headers[20].timestamp,
			'the height of a transaction': 10,
			'a transaction in a block': 'confirmed',
			'a transaction in no block': 'unconfirmed',
			'a transaction that is not there': 'absent',
			'a script that nothing paid': 'absent',
			'what spent an output': { transaction: spend, height: 20 },
			'an output that nothing spent': undefined,
			'a spent output': false,
			'an unspent output': true,
			'the bytes of a transaction': paid,
			'a confirmation': {
				header: server.headers[10],
				height: 10,
				txMerkleProof: proof.newTxMerkleProof(server.block(10), 2)
			},
			'a payment to a script': {
				tx: spend,
				outputIndex: 0,
				block: {
					header: server.headers[20],
					height: 20,
					txMerkleProof: proof.newTxMerkleProof(server.block(20), 1)
				}
			}
		});
	});

	it('never takes a request that failed for an answer, whichever it was and however it failed', async () => {
		const { server } = world;
		let failed = 0;
		for (const [name, read] of Object.entries(readsOf(world)))
			for (const how of FAILURES)
				for (let at = 1; at <= requests[name].length; at++) {
					const request = requests[name][at - 1];
					// Nothing tells a list that comes back short, and the engine reads the tip.
					if (how === 'half' && /^(getHistory|listUn|sub)/.test(request))
						continue;
					if ((how === 'path' || how === 'height') && !/^getM/.test(request))
						continue;
					server.asked.length = 0;
					server.fails = { at, how };
					const what = `${name}, ${request}, ${how}`;
					const error = await rejection(() => read(chain())).catch((e: Error) =>
						assert.fail(`${what}: ${e.message}`)
					);
					// The engine reads this one of its wallet's errors by its cause.
					const missing =
						(error.cause as { code?: unknown } | undefined)?.code ===
						'ELECTRUM_TRANSACTION_RESPONSE_MISSING';
					assert(missing || tapgarden.isNoAnswer(error), what);
					failed++;
				}
		assert(failed > 3 * Object.values(requests).flat().length);
	});

	it('forgets a failure once the server answered that there is nothing yet', async () => {
		const { server, waiting } = world;
		const waited = (fails: TestServer['fails']): Promise<TapError> => {
			server.asked.length = 0;
			server.fails = fails;
			const patient = new BeignetChain(server.wallet(), {
				timeoutMs: 40,
				pollIntervalMs: 1
			});
			return rejection(() => patient.waitForConfirmation(waiting));
		};
		const once = await waited({ at: 1, how: 'whole' });
		assert.equal(once.code, BeignetErrorCode.Timeout);
		assert.equal(once.cause, undefined);
		assert.equal(tapgarden.isNoAnswer(once), false);
		const since = await waited({ at: 2, how: 'whole', on: true });
		assert.equal(since.code, BeignetErrorCode.Timeout);
		assert(tapgarden.isNoAnswer(since) && server.asked.length > 2);
	});
});

describe('Whether a block is real, where the engine proves blocks', () => {
	/** An engine's node that answers as told, and what it was asked. */
	const engine = (
		answer: (at: number) => unknown,
		can = true
	): BlockProver & { asked: { header: Buffer; height: number }[] } => {
		const asked: { header: Buffer; height: number }[] = [];
		return {
			asked,
			canProveBlocks: () => can,
			proveBlocks: async (blocks) => {
				asked.push(...blocks);
				return blocks.map(({ height }) => answer(height) as BlockAnswer);
			}
		};
	};
	const PROVED = { status: 'proved', confirmations: 9, reachesTip: true };
	const NONE = { status: 'unavailable', reason: 'The server gave no headers' };
	const WRONG = { status: 'wrong', reason: 'The header has no work' };

	let world: World;
	const chain = (...nodes: Partial<BlockProver>[]): BeignetChain => {
		const made = new BeignetChain(world.server.wallet(), {
			timeoutMs: 0,
			pollIntervalMs: 1
		});
		for (const node of nodes) made.proveBlocksWith(node);
		return made;
	};
	beforeEach(() => {
		world = chainOf();
	});
	afterEach(() => world.server.stop());
	const standing = (
		over: BeignetChain,
		height = 10
	): Promise<tapgarden.BlockStanding> =>
		tapgarden.blockStanding(over, world.server.headers[10], height);

	it('takes the word of the engine, and asks the server for no block', async () => {
		const { server } = world;
		const node = engine(() => PROVED);
		await chain(node).verifyHeader(server.headers[10], 12);
		assert.deepEqual(node.asked, [
			{ header: proof.encodeBlockHeader(server.headers[10]), height: 12 }
		]);
		assert.deepEqual(server.asked, []);
	});

	it('tells a block that is not real from one that nobody can tell of', async () => {
		const { server } = world;
		const wrong = chain(engine(() => WRONG));
		const refused = await rejection(() =>
			wrong.verifyHeader(server.headers[10], 10)
		);
		assert.equal(refused.code, BeignetErrorCode.Chain);
		assert.match(refused.message, /The header has no work/);
		assert.equal(await standing(wrong), 'gone');

		const silent = chain(engine(() => NONE));
		const unknown = await rejection(() =>
			silent.verifyHeader(server.headers[10], 10)
		);
		assert.equal(unknown.code, ChainNoAnswer);
		assert.match(unknown.message, /The server gave no headers/);
		await assert.rejects(standing(silent), unknown);

		const other = chain(engine(() => ({ ...NONE, otherBlock: true })));
		assert.equal(await standing(other), 'moved');
		assert.equal(await standing(chain(engine(() => PROVED))), 'there');
		assert.deepEqual(server.asked, []);
	});

	it('has no answer from an engine that fails, or that leaves one out', async () => {
		const broken = Error('the node has stopped');
		const failing = {
			canProveBlocks: () => true,
			proveBlocks: () => Promise.reject(broken)
		};
		const error = await rejection(() =>
			chain(failing).verifyHeader(world.server.headers[10], 10)
		);
		assert(error.code === ChainNoAnswer && error.cause === broken);
		for (const odd of [undefined, {}, { status: 'later' }])
			await assert.rejects(standing(chain(engine(() => odd))), {
				code: ChainNoAnswer
			});
		assert.deepEqual(world.server.asked, []);
	});

	it('proves the block of whatever it waits for', async () => {
		const { server, paid, spend } = world;
		const pays = spend.txOut[0].pkScript;
		const node = engine(() => PROVED);
		const proven = chain(node);
		assert.equal((await proven.waitForConfirmation(paid)).height, 10);
		assert.equal((await proven.waitForOutput(pays)).block.height, 20);
		assert.deepEqual(
			node.asked.map(({ height }) => height),
			[10, 20]
		);
		for (const [answer, silent] of [
			[NONE, true],
			[WRONG, false]
		] as const)
			for (const wait of ['waitForConfirmation', 'waitForOutput'] as const) {
				const over = chain(engine(() => answer));
				const error = await rejection(() =>
					wait === 'waitForOutput'
						? over.waitForOutput(pays)
						: over.waitForConfirmation(paid)
				);
				assert.equal(error.code, BeignetErrorCode.Timeout);
				assert.equal(tapgarden.isNoAnswer(error), silent);
			}
		// Beside the engine's word the server's does not count.
		const made = { ...server.headers[10], nonce: 7 };
		server.headers[10] = made;
		await chain().verifyHeader(made, 10);
		assert.equal((await chain().waitForConfirmation(paid)).height, 10);
		await rejection(() => chain(engine(() => WRONG)).waitForConfirmation(paid));
	});

	it('reads the server where its node proves no blocks, as with an engine from before', async () => {
		const { server } = world;
		const cannot = engine(() => PROVED, false);
		for (const node of [{}, cannot, { canProveBlocks: () => true }]) {
			server.asked.length = 0;
			const plain = chain(node);
			assert.equal(await standing(plain), 'there');
			assert.equal(await standing(plain, 11), 'gone');
			assert.deepEqual(server.asked, ['getHeader 10', 'getHeader 11']);
		}
		assert.deepEqual(cannot.asked, []);
	});

	it("never goes back to the server's word: a node that has stopped gives no answer", async () => {
		const stopped = engine(() => NONE);
		const next = engine(() => PROVED);
		const over = chain(
			stopped,
			engine(() => PROVED, false),
			{}
		);
		await assert.rejects(standing(over), { code: ChainNoAnswer });
		over.proveBlocksWith(next);
		assert.equal(await standing(over), 'there');
		assert.deepEqual(
			[stopped.asked.length, next.asked.length, world.server.asked.length],
			[1, 1, 0]
		);
	});
});
