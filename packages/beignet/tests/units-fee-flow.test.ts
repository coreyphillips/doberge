import { strict as assert } from 'node:assert';
import { err, type Wallet } from 'beignet';
import {
	asset,
	isTapError,
	proof,
	TapError,
	tapfreighter,
	WalletErrorCode,
	type address as tapAddress
} from 'doberge';
import { BeignetErrorCode, unwrap } from '../src';
import { display } from './chain-server';
import { World } from './units-world';

/*
 * Units that go out from a real wallet, by the real freighter over its stores
 * and a small chain: with nothing but the bitcoin that lies on them, over a
 * stop of the app, and past a server that refuses the fee.
 */
const { SendState } = tapfreighter;
const E = tapfreighter.TapfreighterErrorCode;

const refusedWith = async (
	run: Promise<unknown>,
	code: TapError['code']
): Promise<TapError> => {
	const error = await run.then(
		() => assert.fail('it went through'),
		(e: unknown) => e
	);
	assert(error instanceof TapError, String(error));
	assert.equal(error.code, code, error.message);
	return error;
};
/** The inputs of a transaction, and the sats of its outputs. */
const shape = (tx: proof.MsgTx): [string[], bigint[]] => [
	tx.txIn.map(({ prevOut }) => `${display(prevOut.hash)}:${prevOut.index}`),
	tx.txOut.map(({ value }) => value)
];

for (const [form, heights] of [
	['the older split tree', {}],
	[
		'the newer split tree',
		{ activationHeight: 1, splitTreeActivationHeight: 1 }
	]
] as const)
	describe(`Units on the chain pay for being sent, with ${form}`, function () {
		this.timeout(60_000);
		let world: World;
		beforeEach(async () => {
			world = new World(heights);
			await world.start();
		});
		afterEach(() => world.stop());

		it('go out from a wallet without a coin, and what is left over comes back as an ordinary one', async () => {
			await world.mint(100n, 5_550n);
			const to = await world.address(40n);
			const sent = await world.tap.freighter.send({
				addresses: [to],
				feeRate: 5,
				maxFee: 925n
			});
			const [tx] = world.server.mempool;
			const [inputs, values] = shape(tx);
			assert.equal(inputs.length, 1);
			assert.deepEqual(values, [1_000n, 1_000n, 2_625n]);
			assert.deepEqual(tapfreighter.parcelFee(sent), {
				fee: 925n,
				vsize: 185,
				signed: true
			});
			assert.equal(world.wallet.listFrozenUtxos().length, 0);
			await world.block();
			await world.tap.freighter.waitForConfirmation(sent.id);
			await world.receiver.receive(to);
			assert.deepEqual(await world.units(), [60n, 40n]);
			// The next one has 1,000 sats on its units, and takes that coin.
			const [back, ...none] = world.coins();
			assert.deepEqual([back.value, back.tag, none], [2_625, undefined, []]);
			const more = await world.address(10n);
			const next = await world.tap.freighter.send({
				addresses: [more],
				feeRate: 2
			});
			assert(
				shape(world.server.mempool[0])[0].includes(`${back.txid}:${back.vout}`)
			);
			await world.block();
			await world.tap.freighter.waitForConfirmation(next.id);
			await world.receiver.receive(more);
			assert.deepEqual(await world.units(), [50n, 50n]);
			assert.equal(world.reserved(), 0);
		});

		it('stay where they are when a coin is short, which the wallet is told, and leave nothing behind', async () => {
			await world.mint(100n, 1_000n);
			await world.coin(30_000);
			const [kept] = world.coins();
			unwrap(
				await world.wallet.freezeUtxoIfUnfrozen({ ...kept, tag: 'claims' })
			);
			const send = async (): Promise<tapfreighter.SendParcel> =>
				world.tap.freighter.send({
					addresses: [await world.address(40n)],
					feeRate: 10
				});
			const { details } = await refusedWith(send(), BeignetErrorCode.Funding);
			assert.deepEqual(details, {
				missingSatoshis: 3_230n,
				keptSatoshis: 30_000n
			});
			assert.deepEqual(await world.units(), [100n, 0n]);
			assert.equal(world.reserved(), 0);
			await world.coin(3_230);
			const { id } = await send();
			assert.equal(shape(world.server.mempool[0])[0].length, 2);
			await world.block();
			await world.tap.freighter.waitForConfirmation(id);
			assert.deepEqual(
				world.coins().map(({ value, tag }) => [value, tag]),
				[[30_000, 'claims']]
			);
			assert.equal(world.reserved(), 0);
		});
	});

describe('A send of units over a stop of the app', function () {
	this.timeout(60_000);
	let world: World;
	beforeEach(async () => {
		world = new World({});
		await world.start();
	});
	afterEach(() => world.stop());

	for (const sats of [5_550n, 1_000n])
		for (const [where, stop] of [
			[
				'between the choice of a coin and the stored transaction',
				async (id: string): Promise<void> => {
					world.diesAt(SendState.AnchorSign);
					await assert.rejects(
						world.tap.freighter.advance(id),
						/the app was killed/
					);
				}
			],
			[
				'between the stored transaction and its signature',
				async (id: string): Promise<void> => {
					await world.tap.freighter.advance(id, SendState.AnchorSign);
				}
			]
		] as const)
			for (const end of ['goes on', 'is cancelled'])
				it(`${where}, with ${sats} sats on them: it ${end}, and nothing stays reserved`, async () => {
					await world.mint(100n, sats);
					await world.coin(9_000);
					await world.coin(8_000);
					const to = await world.address(40n);
					const { freighter } = world.tap;
					const { id } = await freighter.queueSend({
						addresses: [to],
						feeRate: 5
					});
					await stop(id);
					const taken = sats === 1_000n ? 1 : 0;
					assert.equal(world.reserved(), taken);
					await world.start();
					assert.equal(world.reserved(), taken);
					if (end === 'is cancelled') {
						await world.tap.freighter.cancel(id);
						assert.equal(world.reserved(), 0);
						assert.deepEqual(await world.pass(), []);
						assert.equal(world.server.mempool.length, 0);
						assert.deepEqual(await world.units(), [100n, 0n]);
						return;
					}
					await world.pass();
					assert.equal((await world.parcel(id))!.state, SendState.WaitTxConf);
					assert.equal(world.server.mempool.length, 1);
					assert.equal(shape(world.server.mempool[0])[0].length, 1 + taken);
					assert.equal(world.reserved(), taken);
					await world.block();
					await world.pass();
					await world.receiver.receive(to);
					assert.deepEqual(await world.units(), [60n, 40n]);
					assert.equal(world.reserved(), 0);
				});
});

describe('A send of units that the network refuses for its fee', function () {
	this.timeout(60_000);
	let world: World;
	const begin = async (
		options: ConstructorParameters<typeof World>[0] = {},
		sats = 5_550n
	): Promise<void> => {
		await world?.stop();
		world = new World(options);
		await world.start();
		await world.mint(100n, sats);
		world.minimum = 3;
	};
	beforeEach(() => begin());
	afterEach(() => world.stop());

	const send = (
		to: tapAddress.TapAddress,
		feeRate: number
	): Promise<tapfreighter.SendParcel> =>
		world.tap.freighter.send({ addresses: [to], feeRate });
	/** The one that was refused first. */
	const first = (): Promise<tapfreighter.SendParcel> =>
		world.sendOf(world.refused[0]);

	for (const refusal of [
		'min relay fee not met',
		'mempool min fee not met',
		'mempool full'
	])
		it(`is taken back, and goes out at a higher rate (${refusal})`, async () => {
			world.refusal = refusal;
			const to = await world.address(40n);
			const error = await refusedWith(send(to, 1), WalletErrorCode.FeeTooLow);
			// None of the server's text, which can hold the whole transaction.
			assert(!error.message.includes(refusal) && error.message.length < 200);
			const { cause } = error.cause as TapError;
			assert.match(String(cause), new RegExp(refusal));
			const refused = await first();
			assert.deepEqual(error.details, { id: refused.id });
			assert.equal(refused.state, SendState.Cancelled);
			assert.equal(refused.error, error.message);
			assert.deepEqual(await world.units(), [100n, 0n]);
			assert.equal(world.reserved(), 0);
			assert.deepEqual(await world.pass(), []);

			const second = await send(to, 4);
			const [[units]] = shape(world.server.mempool[0]);
			assert.equal(shape(world.refused[0])[0][0], units);
			await world.block();
			await world.tap.freighter.waitForConfirmation(second.id);
			await world.receiver.receive(to);
			assert.deepEqual(await world.units(), [60n, 40n]);
			// No reorganisation is expected to go six blocks back, so then it can
			// never come out, and nobody asks for it any more.
			for (let depth = 1; depth < 6; depth++) {
				await world.pass();
				assert.equal((await first()).mayBeOut, true);
				await world.block();
			}
			await world.pass();
			assert.equal((await first()).mayBeOut, undefined);
			const { asked } = world.server;
			asked.length = 0;
			await world.tap.freighter.reconcile();
			const outputs = asked.filter((one) => one.startsWith('listUnspent'));
			assert.equal(outputs.length, 1, outputs.join());
		});

	it('and gets the block all the same: it is finished as any other, and the second one ends', async () => {
		await world.coin(20_000);
		const [to, other] = [await world.address(40n), await world.address(30n)];
		const refused = await refusedWith(send(to, 1), WalletErrorCode.FeeTooLow);
		const second = await send(other, 100);
		assert.equal(world.reserved(), 1);
		assert.equal(world.server.mempool.length, 1);

		// The server kept the first one, and a miner has it from there.
		await world.block(world.refused[0]);
		const done = await world.pass();
		// An app that looks here before it pays again sees that it is paid.
		const { id } = refused.details as { id: string };
		const { state } = await world.tap.freighter.getParcel(id);
		assert.equal(state, SendState.Complete);
		await world.receiver.receive(to);
		assert.deepEqual(await world.units(), [60n, 40n]);
		// The second one never can: it says so, and gives back what it held.
		const { details } = await refusedWith(
			world.tap.freighter.advance(second.id),
			E.ParcelOvertaken
		);
		assert.deepEqual(details, { by: done[0].id });
		await world.tap.freighter.cancel(second.id);
		assert.equal(world.reserved(), 0);
		await world.pass();
		assert.deepEqual(await world.units(), [60n, 40n]);
		const file = await world.receiver.exportProof(
			asset.genesisId(world.genesis),
			Buffer.from((await world.receiver.listAssets())[0].scriptKey, 'hex')
		);
		assert(file.length > 0);
		// What came back with it pays for the next.
		const last = await send(other, 4);
		await world.block();
		await world.tap.freighter.waitForConfirmation(last.id);
		await world.receiver.receive(other);
		assert.deepEqual(await world.units(), [30n, 70n]);
	});

	it('and gets the block while the second one is shown to its user: that one ends as well', async () => {
		await begin({}, 1_000n);
		await world.coin(20_000);
		await world.coin(20_000);
		const to = await world.address(40n);
		await refusedWith(send(to, 1), WalletErrorCode.FeeTooLow);
		const { freighter } = world.tap;
		const { id } = await freighter.queueSend({ addresses: [to], feeRate: 4 });
		await freighter.advance(id, SendState.AnchorSign);
		assert.equal(world.reserved(), 1);
		await world.block(world.refused[0]);
		await freighter.reconcile();
		const { id: by } = await first();
		await freighter.waitForConfirmation(by);
		const { details } = await refusedWith(
			freighter.advance(id),
			E.ParcelOvertaken
		);
		assert.deepEqual(details, { by });
		await freighter.cancel(id);
		assert.equal(world.reserved(), 0);
		assert.deepEqual(await world.units(), [60n, 0n]);
	});

	it('and is out before the next one: that is refused, and the first goes on', async () => {
		const to = await world.address(40n);
		await refusedWith(send(to, 1), WalletErrorCode.FeeTooLow);
		await world.block(world.refused[0]);
		const { details } = await refusedWith(send(to, 4), E.ReservationConflict);
		assert.deepEqual(details, { by: (await first()).id });
		assert.equal(world.server.mempool.length, 0);
		await world.pass();
		await world.receiver.receive(to);
		assert.deepEqual(await world.units(), [60n, 40n]);
		assert.equal((await first()).error, undefined);
	});

	for (const minConfirmations of [1, 3])
		it(`and replaces the second one in a reorganisation of ${minConfirmations}: its units are there`, async () => {
			await begin({ minConfirmations });
			const to = await world.address(40n);
			await refusedWith(send(to, 1), WalletErrorCode.FeeTooLow);
			const second = await send(to, 4);
			await world.bury();
			await world.tap.freighter.waitForConfirmation(second.id);
			await world.pass();
			assert.deepEqual(await world.units(), [60n, 0n]);

			world.server.unmine(minConfirmations);
			await world.bury(world.refused[0]);
			await world.block();
			const { freighter } = world.tap;
			for (let i = 0; i < 2; i++) {
				// What the second one left is on no chain now, which ends a pass.
				await freighter.reconcile().catch(() => undefined);
				await freighter.resume();
			}
			assert.equal((await first()).state, SendState.Complete);
			await world.receiver.receive(to);
			assert.deepEqual(await world.units(), [60n, 40n]);
		});

	/** Two outputs of units: 55 and 45. */
	const split = async (): Promise<void> => {
		world.minimum = 0;
		const own = await world.address(45n, world.tap.freighter);
		const { id } = await send(own, 1);
		await world.block();
		await world.tap.freighter.waitForConfirmation(id);
		await world.tap.freighter.receive(own);
		assert.deepEqual(await world.units(), [100n, 0n]);
		world.minimum = 3;
	};
	it('the next one spends its units first, whatever else would do', async () => {
		await split();
		await world.coin(20_000);
		await world.coin(20_000);
		// 55 units are the smallest output that is enough for 50, and 45 for 10.
		await refusedWith(
			send(await world.address(50n), 1),
			WalletErrorCode.FeeTooLow
		);
		const [[units]] = shape(world.refused[0]);
		await send(await world.address(10n), 4);
		assert.equal(shape(world.server.mempool[0])[0][0], units);
	});

	it('is let go of once the app has shown a second try to its user: that one is made again', async () => {
		await split();
		await world.coin(20_000);
		await world.coin(20_000);
		const { freighter } = world.tap;
		const to = await world.address(40n);
		const shown = async (feeRate: number): Promise<string> => {
			const { id } = await freighter.queueSend({ addresses: [to], feeRate });
			await freighter.advance(id, SendState.StorePreBroadcast);
			return id;
		};
		const id = await shown(1);
		await refusedWith(freighter.advance(id), WalletErrorCode.FeeTooLow);
		const second = await shown(20);
		assert.equal(world.reserved(), 2);
		await freighter.cancel(id);
		const { details } = await refusedWith(
			freighter.advance(second),
			E.ReservationConflict
		);
		assert.deepEqual(details, { cancelled: id });
		assert.equal((await world.parcel(second))!.state, SendState.Cancelled);
		assert.equal(world.server.mempool.length, 0);
		assert.equal(world.reserved(), 0);

		const again = await shown(20);
		await freighter.advance(again, SendState.WaitTxConf);
		const [[units]] = shape(world.refused[0]);
		assert.equal(shape(world.server.mempool[0])[0][0], units);
		await world.block();
		await freighter.waitForConfirmation(again);
		await world.receiver.receive(to);
		assert.deepEqual(await world.units(), [60n, 40n]);
		assert.equal(world.reserved(), 0);
	});

	it('stays when the app queued it itself, is sent again, and can be taken back', async () => {
		const { freighter } = world.tap;
		const { id } = await freighter.queueSend({
			addresses: [await world.address(40n)],
			feeRate: 1
		});
		await refusedWith(freighter.advance(id), WalletErrorCode.FeeTooLow);
		assert.equal((await world.parcel(id))!.state, SendState.Broadcast);
		await refusedWith(send(await world.address(40n), 4), E.ReservationConflict);
		await freighter.cancel(id);
		assert.deepEqual(await world.units(), [100n, 0n]);

		const { id: again } = await freighter.queueSend({
			addresses: [await world.address(40n)],
			feeRate: 1
		});
		await refusedWith(freighter.advance(again), WalletErrorCode.FeeTooLow);
		world.minimum = 1;
		await assert.rejects(freighter.advance(again));
		assert.equal((await world.parcel(again))!.state, SendState.WaitTxConf);
		await refusedWith(freighter.cancel(again), E.NotCancellable);
	});

	/** An open send whose coin is gone, and what the host does about it. */
	const letsGoOf = async (id: string): Promise<void> => {
		for (let i = 0; i < 6; i++) await world.block();
		const { error, state } = (await world.pass()).find((x) => x.id === id)!;
		await world.tap.freighter.cancel(id);
		assert.equal(state, SendState.WaitTxConf);
		assert(isTapError(error, WalletErrorCode.InputGone));
		assert.deepEqual(error.details, { id });
		assert.equal(world.reserved(), 0);
		assert.equal((await world.parcel(id))!.mayBeOut, true);
		const all = await world.tap.freighter.listAssets();
		assert(all.every(({ reservedBy }) => reservedBy === undefined));
	};
	it('can be let go of when an ordinary send has taken its coin meanwhile', async () => {
		await begin({}, 1_000n);
		await world.coin(20_000);
		const to = await world.address(40n);
		await refusedWith(send(to, 1), WalletErrorCode.FeeTooLow);
		// The server hands it on after all, and drops it again.
		const { mempool } = world.server;
		mempool.push(world.refused[0]);
		await world.pass();
		const { id, state } = await first();
		assert.equal(state, SendState.WaitTxConf);
		mempool.length = 0;
		await world.block();
		await world.spendCoins();
		await letsGoOf(id);
		await world.coin(20_000);
		const next = await send(to, 4);
		await world.block();
		await world.tap.freighter.waitForConfirmation(next.id);
		await world.receiver.receive(to);
		assert.deepEqual(await world.units(), [60n, 40n]);
	});

	it('can be let go of when its coin was the change of one that never confirms', async () => {
		await begin({}, 1_000n);
		await world.coin(60_000);
		await split();
		const to = await world.address(50n);
		await refusedWith(send(to, 1), WalletErrorCode.FeeTooLow);
		const second = await send(to, 4);
		await world.scan();
		const third = await send(await world.address(20n), 4);
		const [mine, its] = [third, second].map((p) =>
			proof.decodeTx(Buffer.from(p.signedTx!, 'hex'))
		);
		assert(
			mine.txIn.some(({ prevOut }) => prevOut.hash.equals(proof.txid(its)))
		);
		// The first gets the block, and the other two are gone with that.
		await world.block(world.refused[0]);
		await world.pass();
		await world.tap.freighter.cancel(second.id);
		await letsGoOf(third.id);
		assert.deepEqual(await world.units(), [50n, 0n]);
	});

	it('can be let go of when its units came from one whose place another has taken', async () => {
		await world.coin(20_000);
		await refusedWith(
			send(await world.address(40n), 1),
			WalletErrorCode.FeeTooLow
		);
		const second = await send(await world.address(10n), 4);
		await world.block();
		await world.tap.freighter.waitForConfirmation(second.id);
		const third = await send(await world.address(20n), 20);
		assert.equal(world.reserved(), 1);
		world.server.unmine(1);
		await world.block(world.refused[0]);
		// What the second one left is on no chain now, which ends a pass.
		await world.tap.freighter.reconcile().catch(() => undefined);
		await world.tap.freighter.resume();
		await letsGoOf(third.id);
		assert.deepEqual(await world.units(), [60n, 0n]);
		assert(world.coins().some(({ value }) => value === 20_000));
	});

	for (const reason of [
		'insufficient fee, rejecting replacement 11, less fees than conflicting txs; 0.00000100 < 0.00000200',
		'connection dropped'
	])
		it(`stays for any other reason, since it may be out (${reason.split(',')[0]})`, async () => {
			const handed: string[] = [];
			world.wallet.broadcastTransaction = async (
				hex
			): ReturnType<Wallet['broadcastTransaction']> => {
				handed.push(hex);
				return err(reason);
			};
			const to = await world.address(40n);
			await refusedWith(send(to, 4), BeignetErrorCode.Wallet);
			const { id, state } = await world.sendOf(
				proof.decodeTx(Buffer.from(handed[0], 'hex'))
			);
			assert.equal(state, SendState.Broadcast);
			await refusedWith(world.tap.freighter.cancel(id), E.NotCancellable);
			assert.deepEqual(await world.pass().then((all) => all.length), 1);
		});
});
