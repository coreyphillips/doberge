import { expect } from 'chai';
import { err } from 'beignet';
import { address, proof, type tapfreighter } from 'doberge';
import { allRows, engineFits, until } from './extension-harness';
import {
	idOf,
	quiet,
	Sender,
	SendState,
	spent
} from './extension-onchain-fixture';

/*
 * A send of units that stops somewhere: the daemon ends, the network refuses
 * it, the wallet is put back to an older copy. Whatever happens, an address is
 * paid once at most, and each unit is counted in one place.
 */
describe('A send of units on chain that stops', function () {
	this.timeout(60_000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	let sender: Sender;
	const open = async (
		given: Parameters<(typeof Sender)['with']>[0] = {}
	): Promise<Sender> => (sender = await Sender.with(given));
	afterEach(() => sender.stop());

	/** No unit has left, and nothing is held for a send. */
	const isWhole = async (units = 100): Promise<void> => {
		expect(await sender.held()).to.include({
			sending: 0,
			onChain: units,
			sendable: units
		});
		expect(sender.reserved()).to.equal(0);
		expect(sender.server.mempool).to.deep.equal([]);
	};
	/** The address is paid once, and the rest is where it was. */
	const isPaid = async (
		to: string,
		quoteId: string,
		units = 40
	): Promise<void> => {
		await sender.finish(quoteId);
		expect(await sender.receives(to)).to.equal(BigInt(units));
		expect(await sender.held()).to.include({
			sending: 0,
			onChain: 100 - units
		});
		expect(sender.reserved()).to.equal(0);
		const paid = sender.parcels().filter(({ state }) => state === 10);
		expect(paid).to.have.length(1);
	};

	/** Of two outputs the smaller one is not free while `work` sends 20 units to an address. Answers that, and where the larger lies. */
	const withTheLarger = async (
		work: (to: string) => Promise<unknown>
	): Promise<{ to: string; larger: string }> => {
		await open({
			coins: [20_000, 20_000],
			first: (world) => world.split(30n)
		});
		const { id } = await sender.tap.freighter.queueSend({
			addresses: [await sender.address(10n)],
			feeRate: 3
		});
		await sender.tap.freighter.advance(id, SendState.AnchorSign);
		const to = await sender.to(20n);
		await work(to);
		await sender.tap.freighter.cancel(id);
		const larger = (await sender.tap.freighter.listUtxos()).find(({ assets }) =>
			assets.some(({ amount }) => amount === 70n)
		)!;
		return { to, larger: larger.outPoint };
	};
	/** The next send to the address spends the larger output. */
	const takes = async ({
		to,
		larger
	}: {
		to: string;
		larger: string;
	}): Promise<void> => {
		const { quoteId } = await sender.sends(to, { satsPerVbyte: 5 });
		const [tx, ...more] = sender.server.mempool;
		expect(more).to.deep.equal([]);
		expect(spent(tx)[0]).to.equal(larger);
		await sender.finish(quoteId);
		expect(await sender.receives(to)).to.equal(20n);
		expect(await sender.held()).to.include({ sending: 0, onChain: 80 });
	};

	describe('with the daemon', () => {
		it('before anything is written: there is no such send, and its quote is over', async () => {
			await open();
			const to = await sender.to(40n);
			const quote = await sender.quote(to);
			const rows = allRows(sender.rows);
			await sender.killedWhen(
				() => false,
				async () => {
					sender.proofs.before = (): void => void (sender.gone = true);
					await sender.begin(quote);
				}
			);
			sender.proofs.before = undefined;
			expect(
				await sender.app.refused(`/onchain/send?quoteId=${quote.quoteId}`)
			).to.include({ code: 'NOT_FOUND' });
			expect(
				await sender.app.refused('/onchain/send', {
					quoteId: quote.quoteId,
					maxFeeSats: quote.feeSats
				})
			).to.include({ code: 'QUOTE_EXPIRED' });
			expect(
				Object.keys(allRows(sender.rows)).filter((key) => !(key in rows))
			).to.deep.equal([]);
			await isWhole();
		});

		/** Ends the daemon once that is so, starts it again, and answers what it finds. */
		const ended = async (
			is: () => boolean,
			coins = [20_000]
		): Promise<[to: string, quoteId: string]> => {
			await open({ sats: 1_000n, coins });
			const to = await sender.to(40n);
			const quote = await sender.quote(to, { satsPerVbyte: 5 });
			await sender.killedWhen(is, () => sender.begin(quote));
			return [to, quote.quoteId];
		};
		const hasRow = (): boolean =>
			sender.app.events.some(({ name }) => name === 'assets:onchain');
		const SHORT: [string, () => boolean][] = [
			['once its row is written', hasRow],
			[
				'once the library has it, and the row does not name it yet',
				(): boolean => sender.parcels().length === 1
			],
			...(
				[
					['with its outputs chosen', SendState.VirtualSign],
					['with its units held and its fee paid for', SendState.AnchorSign],
					['with its signature', SendState.VerifyPreBroadcast],
					['after the last check', SendState.StorePreBroadcast]
				] as const
			).map(([name, state]): [string, () => boolean] => [
				name,
				(): boolean => sender.stands(state)()
			])
		];
		for (const [name, is] of SHORT)
			it(`${name}: it is taken back, says so, and can be made again`, async () => {
				const [to, quoteId] = await ended(is);
				expect(await sender.row(quoteId)).to.include({
					phase: 'failed',
					reason: 'SEND_STOPPED',
					txid: null,
					confirmations: null
				});
				expect(sender.told()).to.deep.equal(['failed']);
				await isWhole();
				expect(
					sender.parcels().filter(({ state }) => state !== SendState.Cancelled)
				).to.deep.equal([]);
				// The same request again answers the same row, and sends nothing.
				expect(
					(await sender.begin({ quoteId, feeSats: 9_999 })).phase
				).to.equal('failed');
				expect(sender.server.mempool).to.deep.equal([]);
				const again = await sender.sends(to);
				expect(again).to.include({ phase: 'confirming', id: again.quoteId });
				await isPaid(to, again.quoteId);
				expect((await sender.rowsOf()).map(({ phase }) => phase)).to.deep.equal(
					['done', 'failed']
				);
			});

		it('short of the network: the next one to the address takes the same outputs, also where others fit better by then', async () => {
			await takes(
				await withTheLarger(async (to) => {
					const quote = await sender.quote(to, { satsPerVbyte: 2 });
					await sender.killedWhen(
						() =>
							sender
								.parcels()
								.some(
									({ state, feeRate }) =>
										feeRate === 2 && state === SendState.AnchorSign
								),
						() => sender.begin(quote)
					);
					expect(await sender.row(quote.quoteId)).to.include({
						phase: 'failed'
					});
				})
			);
		});

		it('short of the network: the next one to the address takes others only once something else has spent its outputs for good', async () => {
			await open({
				byRules: false,
				coins: [20_000, 20_000],
				first: (world) => world.split(30n)
			});
			const to = await sender.to(20n);
			const quote = await sender.quote(to);
			await sender.killedWhen(sender.stands(SendState.AnchorSign), () =>
				sender.begin(quote)
			);
			expect((await sender.row(quote.quoteId)).phase).to.equal('failed');
			const { freighter } = sender.tap;
			const { id } = await freighter.queueSend({
				addresses: [await sender.address(25n)],
				feeRate: 3
			});
			const waits = async (): Promise<void> => {
				expect(await sender.noQuote(to)).to.deep.include({
					code: 'ONCHAIN_UNITS_SHORT',
					details: { sendableUnits: '0' }
				});
				// Another address does not wait for them.
				const { units } = await sender.quote(await sender.to(20n));
				expect(units).to.equal('20');
			};
			await freighter.advance(id, SendState.AnchorSign);
			await waits();
			await freighter.advance(id, SendState.WaitTxConf);
			await sender.blocks(5);
			await waits();
			await sender.block();
			const { quoteId } = await sender.sends(to);
			await sender.finish(quoteId);
			expect(sender.paying(to)).to.have.length(1);
			expect(await sender.receives(to)).to.equal(20n);
			expect(await sender.held()).to.include({ sending: 0, onChain: 55 });
		});

		it('once it is stored to be sent: the same transaction goes out', async () => {
			const [to, quoteId] = await ended(() =>
				sender.stands(SendState.Broadcast)()
			);
			const [{ signedTx }] = sender.parcels();
			await sender.comes(quoteId, 'confirming');
			expect(
				sender.server.mempool.map((tx) => proof.encodeTx(tx).toString('hex'))
			).to.deep.equal([signedTx]);
			expect(await sender.held()).to.include({ sending: 40, onChain: 60 });
			await isPaid(to, quoteId);
			expect(sender.parcels()).to.have.length(1);
		});

		it('once it is out, before that is written: it is the one that goes on', async () => {
			await open({ sats: 1_000n, coins: [20_000] });
			const to = await sender.to(40n);
			const quote = await sender.quote(to);
			await sender.killedWhen(
				() => false,
				async () => {
					sender.taken = (): void => void (sender.gone = true);
					await sender.begin(quote);
				}
			);
			sender.taken = undefined;
			const [{ state }] = sender.parcels();
			expect(state).to.equal(SendState.WaitTxConf);
			const [tx, ...more] = sender.server.mempool;
			expect(more).to.deep.equal([]);
			expect(await sender.row(quote.quoteId)).to.include({
				phase: 'confirming',
				txid: idOf(tx)
			});
			// The answer was lost: asked again, it answers the one there is.
			expect((await sender.begin(quote)).txid).to.equal(idOf(tx));
			expect(await sender.held()).to.include({ sending: 40, onChain: 60 });
			await isPaid(to, quote.quoteId);
			expect(sender.parcels()).to.have.length(1);
		});

		for (const [name, state, blocks] of [
			['while it waits for its blocks', SendState.WaitTxConf, 2],
			['with its blocks', SendState.StorePostAnchorTxConf, 6],
			['with the proof made', SendState.TransferProofs, 6],
			['with the proof delivered', SendState.Complete, 6]
		] as const)
			it(`${name}: it goes on`, async () => {
				await open();
				const to = await sender.to(40n);
				const { quoteId, txid } = await sender.sends(to);
				if (state === SendState.WaitTxConf) {
					await sender.blocks(blocks);
					sender.gone = true;
					await sender.up();
				} else
					await sender.killedWhen(sender.stands(state), async () => {
						await sender.blocks(blocks);
						await until(() => sender.gone);
					});
				expect((await sender.row(quoteId)).txid).to.equal(txid);
				expect((await sender.held()).onChain).to.equal(60);
				await isPaid(to, quoteId);
				expect(sender.parcels()).to.have.length(1);
			});

		it('at any row that it reads or writes on its way', async function () {
			this.timeout(240_000);
			await open({ sats: 1_000n, coins: [20_000] });
			const before = sender.copy();
			let stops = 0;
			for (let at = 1, over = false; !over; at += at < 40 ? 3 : 11) {
				let asked = 0;
				const quote = await sender.quote(await sender.to(40n));
				sender.endsWhen = (): boolean => ++asked >= at;
				const sent = await sender.begin(quote).catch(() => undefined);
				over = !sender.gone && sent?.phase === 'confirming';
				sender.endsWhen = undefined;
				if (!over) {
					stops++;
					sender.gone = true;
					await sender.up();
					await sender.goes();
				}
				const out = sender.server.mempool.length;
				expect(out, `stopped at ${at}`).to.be.at.most(1);
				const rows = await sender.rowsOf();
				expect(rows.length).to.be.at.most(1);
				// What is out is told, and what is told as failed is not out.
				const phase = rows[0]?.phase ?? 'none';
				expect(phase === 'confirming', `${phase} at ${at}`).to.equal(out === 1);
				expect(await sender.held(), `stopped at ${at}`).to.include(
					out ? { sending: 40, onChain: 60 } : { sending: 0, onChain: 100 }
				);
				sender.server.mempool.length = 0;
				await sender.restore(before);
			}
			expect(stops).to.be.above(15);
		});
	});

	describe('with the network', () => {
		/** A send that the network refuses for its fee. */
		const refused = async (
			given: Parameters<(typeof Sender)['with']>[0] = {},
			satsPerVbyte = 2
		): Promise<[to: string, first: string]> => {
			await open({ coins: [20_000], ...given });
			sender.minimum = 3;
			const to = await sender.to(40n);
			const row = await sender.sends(to, { satsPerVbyte });
			expect(row).to.include({ phase: 'confirming', reason: 'SEND_FEE_LOW' });
			expect(row.txid).to.equal(idOf(sender.refused[0]));
			expect(sender.server.mempool).to.deep.equal([]);
			await quiet();
			return [to, row.quoteId];
		};

		/** Whether the second try, at 5 sat/vB, has its units and its coin. */
		const secondStands = (): boolean =>
			sender
				.parcels()
				.some(
					({ state, feeRate }) =>
						feeRate === 5 && state === SendState.AnchorSign
				);

		it('which refuses its fee: it says so, is sent again in every pass, and goes on when it is taken', async () => {
			const [to, quoteId] = await refused();
			const asked = sender.refused.length;
			await sender.goes();
			await sender.goes();
			expect(sender.refused.length).to.equal(asked + 2);
			expect(
				new Set(sender.refused.map((tx) => proof.encodeTx(tx).toString('hex')))
			).to.have.property('size', 1);
			const row = await sender.row(quoteId);
			expect(row).to.include({ phase: 'confirming', reason: 'SEND_FEE_LOW' });
			expect(row.since).to.be.a('number');
			// None of it is out, so all of it lies where it was.
			expect(await sender.held()).to.deep.equal({
				sending: 40,
				onChain: 60,
				sats: 5_550,
				confirmations: null,
				sendable: 0
			});
			expect(
				(await sender.app.get<{ failing: unknown[] }>('/info')).failing
			).to.deep.equal([]);
			sender.minimum = 1;
			await sender.goes();
			expect(await sender.row(quoteId)).to.include({
				phase: 'confirming',
				reason: null,
				since: null
			});
			expect(await sender.held()).to.deep.equal({
				sending: 40,
				onChain: 60,
				sats: 1_000,
				confirmations: 0,
				sendable: 0
			});
			await isPaid(to, quoteId);
		});

		it('which refuses its fee: the same address is sent to again at a higher rate, over the same outputs', async () => {
			const [to, first] = await refused();
			const [units] = spent(sender.refused[0]);
			const before = allRows(sender.rows);
			const quote = await sender.quote(to, { satsPerVbyte: 5 });
			expect(quote).to.include({ replaces: first, units: '40' });
			// Nothing is made or held for it before it is begun.
			expect(allRows(sender.rows)).to.deep.equal(before);
			const row = await sender.begin(quote);
			expect(row).to.include({
				id: first,
				quoteId: quote.quoteId,
				phase: 'confirming',
				reason: null,
				feeSats: quote.feeSats,
				totalSats: quote.totalSats,
				satsPerVbyte: 5
			});
			const [tx, ...more] = sender.server.mempool;
			expect(more).to.deep.equal([]);
			expect(spent(tx)[0]).to.equal(units);
			expect(row.txid).to.equal(idOf(tx));
			expect(await sender.row(first)).to.include({
				id: first,
				quoteId: quote.quoteId
			});
			expect(await sender.rowsOf()).to.have.length(1);
			await isPaid(to, quote.quoteId);
			await sender.blocks(7);
			expect(sender.parcels().map(({ state }) => state)).to.deep.equal([
				SendState.Cancelled,
				SendState.Complete
			]);
			expect(await sender.row(first)).to.include({
				phase: 'done',
				quoteId: quote.quoteId
			});
		});

		it('which refuses its fee: a second try takes the same outputs, also where others fit better by then', async () => {
			await takes(
				await withTheLarger(async (to) => {
					sender.minimum = 3;
					const row = await sender.sends(to, { satsPerVbyte: 2 });
					expect(row).to.include({ reason: 'SEND_FEE_LOW' });
				})
			);
		});

		it('which refuses its fee: what the chain says late about the first try is not said of the second', async () => {
			const [to] = await refused();
			const quote = await sender.quote(to, { satsPerVbyte: 5 });
			const { wallet } = sender;
			const { electrum, getChangeAddress } = wallet;
			const { getAddressHistory } = electrum;
			const before = sender.refused.length;
			let fails: (() => void) | undefined;
			electrum.getAddressHistory = async (
				...given
			): ReturnType<typeof getAddressHistory> => {
				// The network refuses the first one again before that.
				if (sender.refused.length === before)
					return getAddressHistory(...given);
				await new Promise<void>((resolve) => (fails = resolve));
				return err('the chain server does not answer');
			};
			sender.app.node.emit('block:processed', sender.server.tip);
			await until(() => !!fails, 'the question about the first');
			electrum.getAddressHistory = getAddressHistory;
			let goesOn = (): void => undefined;
			wallet.getChangeAddress = async (
				...given
			): ReturnType<typeof getChangeAddress> => {
				await new Promise<void>((resolve) => (goesOn = resolve));
				return getChangeAddress.apply(wallet, given);
			};
			const begun = sender.begin(quote);
			await until(() => sender.parcels().length === 2, 'the second try');
			const { rows } = sender;
			const write = rows.saveMetadata;
			const written: string[] = [];
			rows.saveMetadata = (key, value): void => {
				write.call(rows, key, value);
				if (key.includes('history/')) written.push(value);
			};
			fails!();
			await quiet();
			rows.saveMetadata = write;
			expect(written).to.deep.equal([]);
			expect(await sender.row(quote.quoteId)).to.include({
				phase: 'sending',
				reason: null
			});
			wallet.getChangeAddress = getChangeAddress;
			goesOn();
			expect(await begun).to.include({ phase: 'confirming', reason: null });
			await isPaid(to, quote.quoteId);
		});

		it('which refuses its fee: a second try may spend the coin of the first', async () => {
			const [to, first] = await refused({ sats: 1_000n, coins: [5_000] });
			expect(sender.reserved()).to.equal(1);
			const quote = await sender.quote(to, { satsPerVbyte: 5 });
			expect(quote).to.include({
				replaces: first,
				fromBalanceSats: quote.feeSats + 1_000
			});
			await sender.begin(quote);
			expect(spent(sender.server.mempool[0])).to.deep.equal(
				spent(sender.refused[0])
			);
			await isPaid(to, quote.quoteId);
		});

		it('which refuses its fee: nothing goes to another address until it is settled', async () => {
			const [to, first] = await refused();
			const other = await sender.to(30n);
			expect(await sender.noQuote(other)).to.deep.include({
				code: 'SEND_BUSY',
				details: {
					quoteId: first,
					phase: 'confirming',
					reason: 'SEND_FEE_LOW'
				}
			});
			const quote = await sender.quote(to, { satsPerVbyte: 5 });
			await sender.begin(quote);
			expect(await sender.noQuote(other)).to.deep.include({
				code: 'SEND_BUSY',
				details: {
					quoteId: quote.quoteId,
					phase: 'confirming',
					reason: null
				}
			});
			expect(await sender.noQuote(to)).to.deep.include({
				code: 'ALREADY_SENT',
				status: 409,
				details: { phase: 'confirming' }
			});
			await isPaid(to, quote.quoteId);
			expect((await sender.quote(other)).replaces).to.equal(null);
		});

		it('which takes the first one after all, before the second: that one ends, and the first goes on', async () => {
			const [to, first] = await refused();
			const quote = await sender.quote(to, { satsPerVbyte: 5 });
			// Somebody else has handed it on, and the server has it by now.
			sender.server.mempool.push(sender.refused[0]);
			const { electrum } = sender.wallet;
			const reads = electrum.listUnspentAddressScriptHashes;
			let goesOn = (): void => undefined;
			const held = new Promise<void>((resolve) => (goesOn = resolve));
			electrum.listUnspentAddressScriptHashes = async (
				...of
			): ReturnType<typeof reads> => {
				await held;
				return reads(...of);
			};
			const asked = sender.app.refused('/onchain/send', {
				quoteId: quote.quoteId,
				maxFeeSats: quote.feeSats
			});
			await until(
				async () => (await sender.row(first)).phase === 'sending',
				'the second try'
			);
			// Who repeats the first request meanwhile is told how the send stands.
			const again = sender.begin({ quoteId: first, feeSats: quote.feeSats });
			electrum.listUnspentAddressScriptHashes = reads;
			goesOn();
			expect(await asked).to.deep.include({
				code: 'ALREADY_SENT',
				details: { phase: 'confirming' }
			});
			expect(await again).to.include({ id: first, phase: 'confirming' });
			expect(sender.server.mempool).to.have.length(1);
			await sender.comes(first, 'confirming');
			for (const quoteId of [first, quote.quoteId])
				expect(await sender.row(quoteId)).to.include({
					id: first,
					quoteId: first,
					phase: 'confirming',
					reason: null,
					txid: idOf(sender.refused[0]),
					satsPerVbyte: 2
				});
			await isPaid(to, first);
			expect(
				sender.parcels().filter(({ state }) => state !== SendState.Cancelled)
			).to.have.length(1);
		});

		for (const winner of ['first', 'second'])
			it(`and a second one beside it: the ${winner} of them gets the block, and the row follows it`, async () => {
				const [to, first] = await refused({
					sats: 1_000n,
					coins: [20_000, 20_000]
				});
				const quote = await sender.quote(to, { satsPerVbyte: 5 });
				await sender.begin(quote);
				// So that the block has one pass, and not the end of another before it.
				await quiet();
				const [second] = sender.server.mempool;
				const [won, by] =
					winner === 'first'
						? [sender.refused[0], first]
						: [second, quote.quoteId];
				await sender.block(won);
				// The history looks at nothing itself: that pass has to have written it.
				const [row] = await sender.rowsOf();
				expect(row).to.include({
					id: first,
					quoteId: by,
					txid: idOf(won),
					phase: 'confirming',
					reason: null
				});
				await sender.goes();
				expect(await sender.row(first)).to.include({
					id: first,
					quoteId: by,
					txid: idOf(won),
					confirmations: 1,
					phase: 'confirming',
					reason: null,
					satsPerVbyte: winner === 'first' ? 2 : 5
				});
				expect(await sender.held()).to.include({
					sending: 40,
					onChain: 60,
					sats: 1_000,
					confirmations: 1
				});
				await isPaid(to, first);
				expect(await sender.row(quote.quoteId)).to.include({
					quoteId: by,
					phase: 'done',
					txid: idOf(won)
				});
				await sender.blocks(3);
				expect(
					sender.parcels().filter(({ state }) => state < SendState.Complete)
				).to.deep.equal([]);
			});

		it('and a second one whose block is replaced by one with the first: the row goes by that, with its proof', async () => {
			const [to, first] = await refused({
				byRules: false,
				sats: 1_000n,
				coins: [20_000, 20_000]
			});
			const { quoteId } = await sender.sends(to, { satsPerVbyte: 5 });
			await sender.block();
			expect(await sender.comes(first, 'done')).to.include({ quoteId });
			sender.server.unmine(1);
			const [tx] = sender.refused;
			await sender.block(tx);
			for (let pass = 0; pass < 2; pass++) await sender.goes();
			expect(await sender.comes(quoteId, 'done')).to.include({
				id: first,
				quoteId: first,
				txid: idOf(tx),
				satsPerVbyte: 2
			});
			expect((await sender.proofOf(first)).outPoint).to.include(idOf(tx));
			expect(await sender.receives(to)).to.equal(40n);
			expect(await sender.held()).to.include({ sending: 0, onChain: 60 });
		});

		it('and a second one that comes to nothing: the first may still be out, and a third can take its place', async () => {
			const [to, first] = await refused({ sats: 1_000n, coins: [20_000] });
			const quote = await sender.quote(to, { satsPerVbyte: 5 });
			const { server } = sender;
			await sender.killedWhen(secondStands, () => sender.begin(quote));
			expect(server.mempool).to.deep.equal([]);
			expect(await sender.row(first)).to.include({
				id: first,
				quoteId: first,
				phase: 'confirming',
				reason: 'SEND_FEE_LOW'
			});
			// It is counted as under way: it can still come out.
			expect(await sender.held()).to.include({ sending: 40, onChain: 60 });
			expect(await sender.noQuote(await sender.to(30n))).to.deep.include({
				code: 'SEND_BUSY',
				details: {
					quoteId: first,
					phase: 'confirming',
					reason: 'SEND_FEE_LOW'
				}
			});
			const third = await sender.quote(to, { satsPerVbyte: 6 });
			expect(third.replaces).to.equal(first);
			const row = await sender.begin(third);
			expect(row).to.include({
				id: first,
				quoteId: third.quoteId,
				reason: null
			});
			expect(server.mempool).to.have.length(1);
			expect(spent(server.mempool[0])[0]).to.equal(spent(sender.refused[0])[0]);
			await isPaid(to, third.quoteId);
		});

		it('and a second one that comes to nothing, while the first gets the block: it goes on', async () => {
			const [to, first] = await refused({ sats: 1_000n, coins: [20_000] });
			const quote = await sender.quote(to, { satsPerVbyte: 5 });
			await sender.killedWhen(secondStands, () => sender.begin(quote));
			await sender.block(sender.refused[0]);
			await sender.goes();
			expect(await sender.row(quote.quoteId)).to.include({
				id: first,
				quoteId: first,
				phase: 'confirming',
				confirmations: 1,
				reason: null
			});
			await isPaid(to, first);
		});

		it('which does not answer at a second try: that one is taken back once it does', async () => {
			const [to, first] = await refused();
			const quote = await sender.quote(to, { satsPerVbyte: 5 });
			sender.endsWhen = (): boolean => {
				if (sender.stands(SendState.VirtualSign)()) sender.down = true;
				return false;
			};
			expect(await sender.begin(quote)).to.include({
				id: first,
				quoteId: quote.quoteId,
				phase: 'sending',
				reason: 'CHAIN_NO_ANSWER'
			});
			expect(await sender.held()).to.include({ sending: 40, onChain: 60 });
			sender.endsWhen = undefined;
			sender.down = false;
			await sender.goes();
			expect(await sender.row(quote.quoteId)).to.include({
				id: first,
				quoteId: first,
				phase: 'confirming',
				reason: 'SEND_FEE_LOW'
			});
			const third = await sender.quote(to, { satsPerVbyte: 5 });
			expect(third.replaces).to.equal(first);
			await sender.begin(third);
			await isPaid(to, third.quoteId);
		});

		it('which has lost a coin that pays for it: it says so, and the same address is sent to again', async () => {
			await open({ sats: 1_000n, coins: [20_000] });
			const to = await sender.to(40n);
			const { server } = sender;
			const { wallet } = sender;
			// The server does not say what became of the send.
			const send = wallet.broadcastTransaction;
			wallet.broadcastTransaction = async (): ReturnType<typeof send> =>
				err('connection dropped');
			const row = await sender.sends(to);
			expect(row.phase).to.equal('confirming');
			expect(row.reason).to.equal('CHAIN_NO_ANSWER');
			wallet.broadcastTransaction = send;
			await sender.spendCoins();
			await sender.goes();
			const { quoteId } = row;
			expect(await sender.row(quoteId)).to.include({
				phase: 'confirming',
				reason: 'SEND_INPUT_GONE'
			});
			expect(server.mempool).to.deep.equal([]);
			await sender.coin(20_000);
			const second = await sender.quote(to);
			expect(second.replaces).to.equal(quoteId);
			expect(await sender.begin(second)).to.include({
				id: quoteId,
				quoteId: second.quoteId,
				reason: null
			});
			await isPaid(to, second.quoteId);
		});

		it('which has lost a coin that pays for it: the same address is sent to again though its proof server is away', async () => {
			const [to, first] = await refused({ sats: 1_000n });
			const { proofs } = sender;
			await sender.spendCoins();
			await sender.coin(20_000);
			expect(await sender.row(first)).to.include({
				phase: 'confirming',
				reason: 'SEND_INPUT_GONE'
			});
			proofs.away = true;
			const { length } = proofs.asked;
			expect(await sender.sends(to, { satsPerVbyte: 5 })).to.include({
				id: first,
				phase: 'confirming',
				reason: null
			});
			// The first may be out already, whatever its server does.
			expect(proofs.asked).to.have.length(length);
			await sender.blocks(6);
			await sender.comes(first, 'delivering', 'COURIER_UNREACHABLE');
			// It is in nobody's way any more.
			expect(await sender.noQuote(await sender.to(10n))).to.include({
				code: 'COURIER_UNREACHABLE'
			});
			proofs.away = false;
			await isPaid(to, first);
		});

		it('which does not answer: it is sent again as it is, and nothing else goes out meanwhile', async () => {
			await open();
			const to = await sender.to(40n);
			const quote = await sender.quote(to);
			const { wallet } = sender;
			const send = wallet.broadcastTransaction;
			wallet.broadcastTransaction = async (
				...given
			): ReturnType<typeof send> => {
				await send.apply(wallet, given);
				sender.down = true;
				return err('connection dropped');
			};
			const row = await sender.begin(quote);
			expect(row).to.include({
				phase: 'confirming',
				reason: 'CHAIN_NO_ANSWER'
			});
			expect(await sender.noQuote(to)).to.include({ code: 'ALREADY_SENT' });
			expect(await sender.noQuote(await sender.to(10n))).to.deep.include({
				code: 'SEND_BUSY',
				details: {
					quoteId: row.quoteId,
					phase: 'confirming',
					reason: 'CHAIN_NO_ANSWER'
				}
			});
			wallet.broadcastTransaction = send;
			sender.down = false;
			await sender.goes();
			expect(await sender.row(row.quoteId)).to.include({ reason: null });
			expect(sender.server.mempool).to.have.length(1);
			await isPaid(to, row.quoteId);
		});

		it('which takes it and does not say so: it is found there, and waits for its blocks', async () => {
			await open();
			const to = await sender.to(40n);
			const quote = await sender.quote(to);
			const { wallet } = sender;
			const send = wallet.broadcastTransaction;
			wallet.broadcastTransaction = async (
				...given
			): ReturnType<typeof send> => {
				await send.apply(wallet, given);
				return err('connection dropped');
			};
			expect(await sender.begin(quote)).to.include({
				phase: 'confirming',
				reason: null
			});
			wallet.broadcastTransaction = send;
			expect(sender.server.mempool).to.have.length(1);
			await isPaid(to, quote.quoteId);
		});

		it('whose blocks are replaced by others: it is counted in one place all the time', async () => {
			await open();
			const to = await sender.to(40n);
			const { quoteId } = await sender.sends(to);
			const [tx] = sender.server.mempool;
			await sender.blocks(3);
			expect(await sender.row(quoteId)).to.include({ confirmations: 3 });
			sender.server.unmine(3);
			sender.server.mempool.push(tx);
			await sender.goes();
			expect(await sender.row(quoteId)).to.include({
				phase: 'confirming',
				confirmations: 0
			});
			expect(await sender.held()).to.include({
				sending: 40,
				onChain: 60,
				confirmations: 0
			});
			await sender.blocks(2);
			expect(await sender.row(quoteId)).to.include({ confirmations: 2 });
			await isPaid(to, quoteId);
		});
	});

	describe('and the chain is asked before it is taken back', () => {
		it('without an answer it stays as it is, and its units are held', async () => {
			await open({ sats: 1_000n, coins: [20_000] });
			const to = await sender.to(40n);
			const quote = await sender.quote(to);
			sender.endsWhen = sender.stands(SendState.VerifyPreBroadcast);
			await sender.begin(quote).catch(() => undefined);
			await until(() => sender.gone);
			sender.endsWhen = undefined;
			sender.down = true;
			await sender.up();
			expect(await sender.row(quote.quoteId)).to.include({
				phase: 'sending',
				reason: 'CHAIN_NO_ANSWER'
			});
			expect(await sender.held()).to.include({ sending: 40, onChain: 60 });
			expect(sender.reserved()).to.equal(1);
			expect(await sender.noQuote(to)).to.deep.include({
				code: 'ALREADY_SENT',
				details: { phase: 'sending' }
			});
			expect(await sender.noQuote(await sender.to(10n))).to.deep.include({
				code: 'SEND_BUSY',
				details: {
					quoteId: quote.quoteId,
					phase: 'sending',
					reason: 'CHAIN_NO_ANSWER'
				}
			});
			await sender.goes();
			expect((await sender.row(quote.quoteId)).phase).to.equal('sending');
			sender.down = false;
			await sender.goes();
			expect(await sender.row(quote.quoteId)).to.include({
				phase: 'failed',
				reason: 'SEND_STOPPED'
			});
			await isWhole();
		});
	});

	describe('in a wallet that is put back to an older copy', () => {
		/** A copy of the wallet from the moment that is so, while the send goes on. */
		const copiedWhen = async (
			is: () => boolean,
			work: () => Promise<unknown>
		): Promise<ReturnType<Sender['copy']>> => {
			let copy: ReturnType<Sender['copy']> | undefined;
			sender.endsWhen = (): boolean => {
				if (!copy && is()) copy = sender.copy();
				return false;
			};
			await work();
			await quiet();
			sender.endsWhen = undefined;
			return copy!;
		};

		it('from before its signature: the payment is found, and its proof once the server has it', async () => {
			await open();
			const to = await sender.to(40n);
			const quote = await sender.quote(to);
			const copy = await copiedWhen(sender.stands(SendState.AnchorSign), () =>
				sender.begin(quote)
			);
			const [tx] = sender.server.mempool;
			const newer = sender.copy();
			await sender.restore(copy);
			const { quoteId } = quote;
			expect(await sender.row(quoteId)).to.include({
				phase: 'confirming',
				txid: idOf(tx),
				confirmations: 0,
				reason: null
			});
			expect((await sender.held()).sending).to.equal(40);
			expect(await sender.noQuote(to)).to.include({ code: 'ALREADY_SENT' });
			await sender.blocks(3);
			expect(await sender.row(quoteId)).to.include({
				phase: 'confirming',
				confirmations: 3
			});
			await sender.blocks(3);
			expect(
				await sender.comes(quoteId, 'delivering', 'PROOF_MISSING')
			).to.include({ confirmations: 6, txid: idOf(tx) });
			expect(
				await sender.app.refused(`/onchain/send/proof?quoteId=${quoteId}`)
			).to.include({ code: 'PROOF_MISSING' });
			expect(sender.server.mempool).to.deep.equal([]);
			expect((await sender.held()).sending).to.equal(0);
			expect(sender.parcels().map(({ state }) => state)).to.deep.equal([
				SendState.Cancelled
			]);
			expect(sender.reserved()).to.equal(0);
			// The newer copy hands the proof to the server.
			const older = sender.copy();
			await sender.restore(newer);
			await sender.comes(quoteId, 'done');
			await sender.restore(older);
			await sender.comes(quoteId, 'done');
			expect(await sender.receives(to)).to.equal(40n);
		});

		it('from before its signature, beside a chain server that does not know the units yet: nothing is decided before it does', async () => {
			await open();
			const to = await sender.to(40n);
			const quote = await sender.quote(to);
			const copy = await copiedWhen(sender.stands(SendState.AnchorSign), () =>
				sender.begin(quote)
			);
			const [tx] = sender.server.mempool.splice(0);
			sender.unread.add(spent(tx)[0].slice(0, 64));
			await sender.restore(copy);
			await sender.goes();
			expect(await sender.row(quote.quoteId)).to.include({
				phase: 'sending',
				reason: 'CHAIN_NO_ANSWER',
				txid: null
			});
			expect(await sender.held()).to.include({ sending: 40, onChain: 60 });
			sender.unread.clear();
			sender.server.mempool.push(tx);
			await sender.goes();
			expect(await sender.row(quote.quoteId)).to.include({
				phase: 'confirming',
				reason: null,
				txid: idOf(tx)
			});
			expect(await sender.held()).to.include({ sending: 40 });
		});

		/** The wallet after each row that a send wrote, from the one that says that it began. */
		const copiesOf = async (
			quote: Parameters<Sender['begin']>[0]
		): Promise<ReturnType<Sender['copy']>[]> => {
			const copies: ReturnType<Sender['copy']>[] = [];
			let last = '';
			sender.endsWhen = (): boolean => {
				const copy = sender.copy();
				const now = JSON.stringify([copy.rows, ...copy.values]);
				if (now !== last && now.includes(quote.quoteId)) copies.push(copy);
				last = now;
				return false;
			};
			await sender.begin(quote);
			await quiet();
			sender.endsWhen = undefined;
			return copies;
		};
		/** 20 units are sent, from an output that has just its six blocks. The wallet has 20 more like it, and 60 that are deeper. */
		const sendsTheYoungest = async (): Promise<{
			to: string;
			quoteId: string;
			tx: proof.MsgTx;
			copies: ReturnType<Sender['copy']>[];
		}> => {
			await open({
				coins: [20_000],
				first: async (world) => {
					await world.split(40n);
					await world.coin(4_000);
					await world.split(20n);
				}
			});
			const to = await sender.to(20n);
			const quote = await sender.quote(to, { satsPerVbyte: 2 });
			const copies = await copiesOf(quote);
			expect(copies.length).to.be.above(10);
			const [tx] = sender.server.mempool;
			return { to, quoteId: quote.quoteId, tx, copies };
		};
		/** The server has a payment that others had first. */
		const arrives = (tx: proof.MsgTx): void => {
			const its = spent(tx);
			const { mempool } = sender.server;
			const others = mempool.filter(
				(one) => !spent(one).some((each) => its.includes(each))
			);
			mempool.splice(0, mempool.length, tx, ...others);
		};
		/** The address is sent to again, at a rate that takes another coin. */
		const again = (to: string): Promise<string> =>
			sender.sends(to, { satsPerVbyte: 20 }).then(
				({ phase }) => phase,
				({ extensionCode }) => extensionCode
			);

		for (const [name, blocks, isEarly] of [
			['has the payment before the address is sent to again', 0, false],
			['has the payment only after the address is sent to again', 0, true],
			['lacks its last two blocks as well until then', 2, true]
		] as const)
			it(`from any moment of it, beside a chain server that ${name}: the address is paid once`, async () => {
				const { to, tx, copies } = await sendsTheYoungest();
				const { server } = sender;
				for (const copy of copies) {
					server.mempool.length = 0;
					// What it sends from is not deep enough for that server.
					if (blocks) server.unmine(blocks);
					await sender.restore(copy);
					if (isEarly) await again(to);
					for (let n = 0; n < blocks; n++) server.mine();
					arrives(tx);
					await sender.goes();
					expect(await again(to)).to.equal('ALREADY_SENT');
					expect(sender.paying(to)).to.deep.equal([idOf(tx)]);
					const rows = await sender.rowsOf();
					const [row, ...more] = rows.filter(({ phase }) => phase !== 'failed');
					expect(row).to.include({ phase: 'confirming', txid: idOf(tx) });
					expect(more).to.deep.equal([]);
					expect(await sender.held()).to.include({ sending: 20, onChain: 80 });
				}
			});

		it('from before its signature, beside a chain server that has the payment once it is deep: the next send to the address finds it', async () => {
			const { to, quoteId, tx, copies } = await sendsTheYoungest();
			sender.server.mempool.length = 0;
			await sender.restore(copies[0]);
			expect(await sender.row(quoteId)).to.include({
				phase: 'failed',
				reason: 'SEND_STOPPED'
			});
			arrives(tx);
			await sender.blocks(7);
			sender.down = true;
			expect(await sender.noQuote(to)).to.include({ code: 'CHAIN_NO_ANSWER' });
			sender.down = false;
			expect(await sender.noQuote(to)).to.deep.include({
				code: 'ALREADY_SENT',
				details: { phase: 'confirming' }
			});
			expect(
				await sender.comes(quoteId, 'delivering', 'PROOF_MISSING')
			).to.include({ txid: idOf(tx), confirmations: 6 });
			expect(await sender.noQuote(to)).to.deep.include({
				code: 'ALREADY_SENT',
				details: { phase: 'delivering' }
			});
			expect(sender.paying(to)).to.deep.equal([idOf(tx)]);
			expect(await sender.held()).to.include({ sending: 0, onChain: 80 });
		});

		it('from after its signature: it is that very transaction, and goes on as its own', async () => {
			await open();
			const to = await sender.to(40n);
			const quote = await sender.quote(to);
			const copy = await copiedWhen(
				sender.stands(SendState.StorePreBroadcast),
				() => sender.begin(quote)
			);
			await sender.restore(copy);
			expect(await sender.comes(quote.quoteId, 'confirming')).to.include({
				txid: idOf(sender.server.mempool[0])
			});
			expect(await sender.held()).to.include({ sending: 40, onChain: 60 });
			await isPaid(to, quote.quoteId);
		});

		it('with the first try, while the second is out: the address counts as paid', async () => {
			await open();
			sender.minimum = 3;
			const to = await sender.to(40n);
			const first = await sender.sends(to, { satsPerVbyte: 2 });
			const copy = sender.copy();
			await sender.sends(to, { satsPerVbyte: 5 });
			const [tx] = sender.server.mempool;
			await sender.restore(copy);
			expect(await sender.row(first.quoteId)).to.include({
				phase: 'confirming',
				txid: idOf(tx),
				reason: null
			});
			expect(await sender.noQuote(to, { satsPerVbyte: 9 })).to.deep.include({
				code: 'ALREADY_SENT',
				details: { phase: 'confirming' }
			});
			await sender.blocks(6);
			expect(sender.server.mempool).to.deep.equal([]);
			expect((await sender.row(first.quoteId)).phase).to.equal('delivering');
			expect((await sender.held()).sending).to.equal(0);
			// The first can never go out any more, and nobody tries it.
			const { handed } = sender;
			await sender.blocks(2);
			expect(sender.handed).to.equal(handed);
			expect((await sender.held()).sending).to.equal(0);
		});

		it('with a second try that was not out yet, and a server that is behind: it is found once the server has it', async () => {
			await open();
			sender.minimum = 3;
			const to = await sender.to(40n);
			const first = await sender.sends(to, { satsPerVbyte: 2 });
			const quote = await sender.quote(to, { satsPerVbyte: 5 });
			const copy = await copiedWhen(
				sender.stands(SendState.StorePreBroadcast),
				() => sender.begin(quote)
			);
			const [tx] = sender.server.mempool.splice(0);
			await sender.restore(copy);
			expect(await sender.row(first.quoteId)).to.include({
				quoteId: first.quoteId,
				phase: 'confirming',
				reason: 'SEND_FEE_LOW'
			});
			sender.server.mempool.push(tx);
			await sender.goes();
			expect(await sender.row(first.quoteId)).to.include({
				phase: 'confirming',
				txid: idOf(tx),
				reason: null
			});
			expect(await sender.noQuote(to, { satsPerVbyte: 9 })).to.deep.include({
				code: 'ALREADY_SENT',
				details: { phase: 'confirming' }
			});
			await sender.blocks(6);
			expect(await sender.row(first.quoteId)).to.include({
				phase: 'delivering',
				reason: 'PROOF_MISSING'
			});
			expect(await sender.held()).to.include({ sending: 0, onChain: 0 });
		});

		it('after another send took the outputs: it is not known what became of it, until that is deep', async () => {
			await open();
			const to = await sender.to(40n);
			const quote = await sender.quote(to);
			let copy: ReturnType<Sender['copy']> | undefined;
			await sender.killedWhen(
				() => {
					if (!sender.stands(SendState.AnchorSign)()) return false;
					copy ??= sender.copy();
					return true;
				},
				() => sender.begin(quote)
			);
			expect((await sender.row(quote.quoteId)).phase).to.equal('failed');
			const other = await sender.to(30n);
			await sender.sends(other);
			const [tx] = sender.server.mempool;
			await sender.restore(copy!);
			expect(await sender.row(quote.quoteId)).to.include({
				phase: 'uncertain',
				reason: 'SEND_UNKNOWN',
				txid: null
			});
			expect(await sender.noQuote(to)).to.deep.include({
				code: 'ALREADY_SENT',
				details: { phase: 'uncertain' }
			});
			expect(await sender.noQuote(await sender.to(5n))).to.deep.include({
				code: 'SEND_BUSY',
				details: {
					quoteId: quote.quoteId,
					phase: 'uncertain',
					reason: 'SEND_UNKNOWN'
				}
			});
			await sender.blocks(5);
			expect((await sender.row(quote.quoteId)).phase).to.equal('uncertain');
			await sender.block();
			expect(await sender.row(quote.quoteId)).to.include({
				phase: 'failed',
				reason: 'SEND_UNKNOWN'
			});
			expect(await sender.held()).to.deep.equal({ sending: 0, onChain: 0 });
			expect(sender.server.mempool).to.deep.equal([]);
			expect(sender.server.block(sender.server.tip - 5)).to.include(tx);
		});
	});

	describe('beside sends that the app makes with the library itself', () => {
		const own = async (
			to: string,
			state: tapfreighter.SendState,
			feeRate = 5
		): Promise<string> => {
			const { freighter } = sender.tap;
			const { id } = await freighter.queueSend({
				addresses: [address.decodeAddress(to)],
				feeRate
			});
			await freighter.advance(id, state);
			return id;
		};
		const stateOf = (id: string): number =>
			sender.parcels().find((p) => p.id === id)!.state;

		it('one that is not stored to be sent is left alone, and counts as under way to its address', async () => {
			await open({ coins: [20_000], first: (world) => world.split(50n) });
			const to = await sender.to(20n);
			const id = await own(to, SendState.AnchorSign);
			for (const at of ['as it is', 'after a new start']) {
				if (at === 'after a new start') await sender.up();
				await sender.goes();
				expect(stateOf(id), at).to.equal(SendState.AnchorSign);
				expect(await sender.noQuote(to)).to.deep.include({
					code: 'ALREADY_SENT',
					details: { phase: 'sending' }
				});
			}
			// It is in no row, and in the way of no other.
			expect(await sender.rowsOf()).to.deep.equal([]);
			const row = await sender.sends(await sender.to(40n));
			await sender.goes();
			expect(stateOf(id)).to.equal(SendState.AnchorSign);
			await sender.finish(row.quoteId);
			expect(stateOf(id)).to.equal(SendState.AnchorSign);
			await sender.tap.freighter.cancel(id);
		});

		it('one that is out is carried on, and the next waits for it', async () => {
			await open({ coins: [20_000] });
			const to = await sender.to(40n);
			const id = await own(to, SendState.WaitTxConf);
			expect(await sender.noQuote(to)).to.deep.include({
				code: 'ALREADY_SENT',
				details: { phase: 'confirming' }
			});
			expect(await sender.noQuote(await sender.to(10n))).to.deep.include({
				code: 'SEND_BUSY',
				details: { quoteId: null, phase: 'confirming', reason: null }
			});
			await sender.bury();
			await until(() => stateOf(id) === SendState.Complete);
			await quiet();
			expect(await sender.noQuote(to)).to.deep.include({
				code: 'ALREADY_SENT',
				details: { phase: 'done' }
			});
			expect(await sender.receives(to)).to.equal(40n);
			expect((await sender.quote(await sender.to(10n))).units).to.equal('10');
			expect(sender.told()).to.deep.equal([]);
		});

		it('one that fails is a failing step, as what the module sends is none', async () => {
			await open({ coins: [20_000] });
			sender.minimum = 9;
			const id = await own(await sender.to(40n), SendState.Broadcast);
			await sender.goes();
			const failing = async (): Promise<string[]> =>
				(
					await sender.app.get<{ failing: { step: string }[] }>('/info')
				).failing.map(({ step }) => step);
			expect(await failing()).to.deep.equal(['freighter']);
			expect(await sender.noQuote(await sender.to(10n))).to.deep.include({
				code: 'SEND_BUSY',
				details: { quoteId: null, phase: 'confirming', reason: null }
			});
			await sender.tap.freighter.cancel(id);
			await sender.goes();
			expect(await failing()).to.deep.equal([]);
			// It may still come out, and only the app can say what it wants of it.
			expect(await sender.noQuote(await sender.to(10n))).to.deep.include({
				code: 'SEND_BUSY',
				details: { quoteId: null, phase: 'confirming', reason: null }
			});
		});
	});
});
