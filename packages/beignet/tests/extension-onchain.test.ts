import { expect } from 'chai';
import { err, ok } from 'beignet';
import { address, asset, proof } from 'doberge';
import { unwrap } from '../src';
import type { AssetExtensionHistory } from '../src/extension';
import {
	allRows,
	asset as channelOf,
	boot,
	engineFits,
	newSqliteRows,
	until,
	viewOf
} from './extension-harness';
import {
	answers,
	assetIdOf,
	ENDPOINT,
	type Held,
	idOf,
	redirected,
	Sender,
	SendState,
	SERVER,
	spent
} from './extension-onchain-fixture';

/*
 * Units that lie on the chain are sent to an address: what it costs, the one
 * start, what the row says from then on, and where the units are meanwhile. The
 * module runs as an app loads it, over a wallet of Beignet's and a small chain.
 */
const HOUR = 3_600_000;

describe('Units on chain are sent to an address', function () {
	this.timeout(60_000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	let sender: Sender;
	const open = async (
		given: Parameters<(typeof Sender)['with']>[0] = {}
	): Promise<Sender> => (sender = await Sender.with(given));
	/** Another wallet in the place of the one that is open. */
	const another = async (
		given: Parameters<(typeof Sender)['with']>[0] = {}
	): Promise<Sender> => {
		await sender.stop();
		return open(given);
	};
	afterEach(() => sender.stop());

	describe('a quote', () => {
		it('says what the send costs, asks the server, and writes and holds nothing', async () => {
			await open({ coins: [20_000] });
			const to = await sender.to(40n);
			const rows = allRows(sender.rows);
			sender.proofs.asked.length = 0;
			const quote = await sender.quote(to, { satsPerVbyte: 5 });
			const { quoteId, now, expiresAt, unit } = quote;
			expect(quoteId).to.match(/^[0-9a-f]{64}$/);
			expect(expiresAt - now).to.be.within(119_000, 120_000);
			expect(unit.assetId).to.equal(assetIdOf(sender.genesis));
			expect(quote).to.deep.equal({
				quoteId,
				assetId: assetIdOf(sender.genesis),
				unit,
				units: '40',
				feeSats: 925,
				alongSats: 1_000,
				totalSats: 1_925,
				freedSats: 2_625,
				fromBalanceSats: 0,
				satsPerVbyte: 5,
				courier: 'localhost:10029',
				replaces: null,
				expiresAt,
				now
			});
			expect(sender.proofs.asked).to.deep.equal([
				{
					method: 'GET',
					url: `${ENDPOINT}/v1/taproot-assets/universe/info`,
					redirect: 'error',
					proof: undefined
				}
			]);
			expect(allRows(sender.rows)).to.deep.equal(rows);
			expect(sender.wallet.listFrozenUtxos()).to.deep.equal([]);
			expect(await sender.held()).to.include({ sending: 0, onChain: 100 });
		});

		it('counts 1,000 sats more where no unit stays, and what a coin has to pay', async () => {
			await open();
			const all = await sender.quote(await sender.to(100n), {
				satsPerVbyte: 5
			});
			expect(all).to.include({
				feeSats: 925,
				alongSats: 2_000,
				totalSats: 2_925,
				freedSats: 2_625,
				fromBalanceSats: 0
			});
			await another({ sats: 1_000n, coins: [20_000] });
			const some = await sender.quote(await sender.to(40n), {
				satsPerVbyte: 5
			});
			expect(some).to.include({ alongSats: 1_000, freedSats: 0 });
			// The outputs hold 2,000 sats and the units brought 1,000.
			expect(some.fromBalanceSats).to.equal(some.feeSats + 1_000);
			expect(some.totalSats).to.equal(some.feeSats + 1_000);
			const row = await sender.begin(some);
			expect(row).to.include({
				feeSats: some.feeSats,
				alongSats: 1_000,
				totalSats: some.totalSats
			});
			const [tx] = sender.server.mempool;
			const change = Number(tx.txOut[2].value);
			expect(20_000 - change).to.equal(some.fromBalanceSats);
		});

		it('takes the rate of the engine for a usual one, where the caller names none', async () => {
			await open();
			const { normal } = sender.wallet.feeEstimates;
			const quote = await sender.quote(await sender.to(40n));
			expect(quote.satsPerVbyte).to.equal(normal);
			// Whatever the engine says while it starts is no estimate.
			sender.wallet.updateFeeEstimates = async (): Promise<never> =>
				err('no answer') as never;
			sender.wallet.feeEstimates = {
				...sender.wallet.feeEstimates,
				timestamp: Date.now() - HOUR / 2 - 1_000
			};
			const to = await sender.to(40n);
			expect(await sender.noQuote(to)).to.include({
				code: 'SEND_FEERATE',
				status: 409
			});
			// The caller's own word is enough then.
			expect(
				(await sender.quote(to, { satsPerVbyte: 1.5 })).satsPerVbyte
			).to.equal(1.5);
		});

		it('takes no rate that the network would not take, and none that is no rate', async () => {
			await open({ coins: [90_000] });
			const to = await sender.to(40n);
			for (const satsPerVbyte of [0, -1, 0.99, 250.5, '5', null, NaN])
				expect(
					await sender.noQuote(to, { satsPerVbyte }),
					String(satsPerVbyte)
				).to.include({ code: 'INVALID_PARAMS', status: 400 });
			sender.wallet.updateFeeEstimates = async (): Promise<never> =>
				ok(true) as never;
			sender.wallet.feeEstimates = {
				fast: 20,
				normal: 12,
				slow: 9,
				minimum: 7,
				timestamp: Date.now()
			};
			expect(await sender.noQuote(to, { satsPerVbyte: 6.9 })).to.deep.include({
				code: 'SEND_FEERATE',
				details: { leastSatsPerVbyte: 7 }
			});
			expect((await sender.quote(to, { satsPerVbyte: 7 })).feeSats).to.equal(
				7 * 185
			);
			expect((await sender.quote(to)).satsPerVbyte).to.equal(12);
			expect(
				(await sender.quote(to, { satsPerVbyte: 250 })).feeSats
			).to.be.above(46_000);
		});

		it('finds the server of an address by its host and port, and says the name that the app gave it', async () => {
			await open();
			for (const proofCourierAddr of [
				SERVER,
				'universerpc://LocalHost:10029',
				'authmailbox+universerpc://localhost:10029'
			])
				for (const version of [0, 1])
					expect(
						await sender.quote(
							await sender.to(40n, { version, proofCourierAddr })
						)
					).to.include({ courier: 'localhost:10029', units: '40' });
		});

		describe('is refused', () => {
			it('for a text that is no address', async () => {
				await open();
				const to = await sender.to(40n);
				for (const value of [undefined, 5, null, {}, [to]])
					expect(await sender.noQuote(value)).to.include({
						code: 'INVALID_PARAMS',
						status: 400
					});
				for (const value of [
					'x',
					'taprt1',
					'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk',
					to.slice(0, -1),
					`${to.slice(0, -1)}${to.endsWith('q') ? 'p' : 'q'}`,
					`${to.slice(0, 40)}B${to.slice(41)}`,
					// It reads, but a longer one than any that is made.
					await sender.to(40n, {
						unknownOddTypes: [{ type: 1_001n, value: Buffer.alloc(900, 7) }]
					})
				]) {
					const refusal = await sender.noQuote(value);
					expect(refusal, value.slice(0, 60)).to.include({
						code: 'BAD_ADDRESS',
						status: 400,
						message:
							'That is not an address for units that this wallet can read.'
					});
					expect(JSON.stringify(refusal)).to.not.include(value.slice(-12));
				}
				// Around it there may be what was copied with it.
				expect((await sender.quote(`  ${to}\n`)).units).to.equal('40');
			});

			it('for another network, and for a kind that this wallet cannot pay', async () => {
				await open();
				for (const hrp of ['tapbc', 'taptb', 'tapsb'])
					expect(
						await sender.noQuote(await sender.to(40n, { hrp }))
					).to.include({ code: 'ADDRESS_NETWORK', status: 400 });
				const mailbox = 'authmailbox+universerpc://localhost:10029';
				for (const more of [
					{ version: 2, proofCourierAddr: mailbox },
					{ version: 3 },
					{ version: 77, proofCourierAddr: 'later://localhost:10029' },
					{ amount: 0n },
					{ assetId: Buffer.alloc(32) },
					{ proofCourierAddr: 'hashmail://localhost:10029' }
				])
					expect(
						await sender.noQuote(await sender.to(40n, more)),
						JSON.stringify(Object.keys(more))
					).to.include({ code: 'ADDRESS_UNSUPPORTED', status: 409 });
				// Of a later version the network is the first thing to say.
				expect(
					await sender.noQuote(
						await sender.to(40n, { version: 3, hrp: 'tapbc' })
					)
				).to.include({ code: 'ADDRESS_NETWORK' });
			});

			it('for a server that the app does not know, which is not asked', async () => {
				await open();
				sender.proofs.asked.length = 0;
				const host = 'x'.repeat(100);
				for (const [proofCourierAddr, told] of [
					['universerpc://other:10029', 'other:10029'],
					['universerpc://localhost:10030', 'localhost:10030'],
					['universerpc://localhost.test:10029', 'localhost.test:10029'],
					['universerpc://[::1]:10029', '[::1]:10029'],
					['universerpc://a_b~c:1', 'a?b?c:1'],
					[`universerpc://${host}:1`, host.slice(0, 80)]
				])
					expect(
						await sender.noQuote(await sender.to(40n, { proofCourierAddr }))
					).to.deep.include({
						code: 'COURIER_UNKNOWN',
						status: 409,
						details: { host: told }
					});
				expect(sender.proofs.asked).to.deep.equal([]);
			});

			it('for an asset that the wallet has none of', async () => {
				await open();
				const other = { ...sender.genesis, tag: 'others' };
				expect(
					await sender.noQuote(
						await sender.to(40n, { assetId: asset.genesisId(other) })
					)
				).to.include({ code: 'ADDRESS_ASSET', status: 409 });
				// The units are of no group, so such an address asks for others.
				const { internalKey } = await sender.address(40n);
				expect(
					await sender.noQuote(await sender.to(40n, { groupKey: internalKey }))
				).to.include({ code: 'ADDRESS_ASSET' });
			});

			it('for another asset of the wallet than the one that is named', async () => {
				await open();
				const other = 'c3'.repeat(32);
				channelOf(sender.app, 2, { assetId: Buffer.from(other, 'hex') });
				expect(
					await sender.noQuote(await sender.to(40n), { assetId: other })
				).to.include({ code: 'ADDRESS_ASSET', status: 409 });
			});

			it('for more units than can be sent now', async () => {
				await open();
				expect(await sender.noQuote(await sender.to(101n))).to.deep.include({
					code: 'ONCHAIN_UNITS_SHORT',
					status: 409,
					details: { sendableUnits: '100' }
				});
				// What a send leaves waits for its own confirmations.
				const row = await sender.sends(await sender.to(40n));
				await sender.block();
				await sender.blocks(4);
				expect(await sender.noQuote(await sender.to(10n))).to.deep.include({
					code: 'SEND_BUSY',
					details: {
						quoteId: row.quoteId,
						phase: 'confirming',
						reason: null
					}
				});
				await sender.block();
				await sender.comes(row.quoteId, 'done');
				expect((await sender.quote(await sender.to(60n))).units).to.equal('60');
				expect(await sender.noQuote(await sender.to(61n))).to.deep.include({
					code: 'ONCHAIN_UNITS_SHORT',
					details: { sendableUnits: '60' }
				});
			});

			it('where a coin is short, with how much, and with what the wallet keeps back', async () => {
				await open({ sats: 1_000n });
				const to = await sender.to(40n);
				const short = await sender.noQuote(to, { satsPerVbyte: 10 });
				expect(short).to.deep.include({
					code: 'COINS_SHORT',
					status: 409,
					details: { missingSats: 3_230, keptSats: 0 }
				});
				await sender.coin(30_000);
				const [kept] = sender.coins();
				unwrap(
					await sender.wallet.freezeUtxoIfUnfrozen({ ...kept, tag: 'claims' })
				);
				expect(await sender.noQuote(to, { satsPerVbyte: 10 })).to.deep.include({
					details: { missingSats: 3_230, keptSats: 30_000 }
				});
			});

			it('where the server does not answer in five seconds, or not as one', async () => {
				await open();
				const to = await sender.to(40n);
				const { proofs } = sender;
				proofs.away = true;
				expect(await sender.noQuote(to)).to.include({
					code: 'COURIER_UNREACHABLE',
					status: 502
				});
				proofs.away = false;
				for (const other of [
					answers(503, {}),
					answers(302, {}),
					redirected({ runtime_id: '7' })
				]) {
					proofs.before = () => other;
					expect(await sender.noQuote(to)).to.include({
						code: 'COURIER_UNREACHABLE'
					});
				}
				const real = globalThis.setTimeout;
				globalThis.setTimeout = ((run: () => void, ms?: number) =>
					real(run, ms === 5_000 ? 5 : ms)) as typeof setTimeout;
				try {
					proofs.before = () => new Promise(() => undefined);
					expect(await sender.noQuote(to)).to.include({
						code: 'COURIER_UNREACHABLE'
					});
				} finally {
					globalThis.setTimeout = real;
				}
				proofs.before = undefined;
				expect((await sender.quote(to)).units).to.equal('40');
			});

			it('while the module starts, and while its records do not read', async () => {
				await open();
				const to = await sender.to(40n);
				const rows = viewOf(sender.rows);
				const starting = await boot(
					{ role: 'wallet' },
					{ attachOnly: true, mainnetRules: true }
				);
				try {
					expect(
						await starting.refused('/onchain/send/quote', {
							assetId: sender.assetId,
							address: to
						})
					).to.include({ code: 'ASSETS_STARTING' });
				} finally {
					await starting.stop();
				}
				const row = await sender.sends(to);
				const [{ key, value }] = rows
					.list('app/1/')
					.filter((one) => one.value.includes(row.quoteId));
				rows.set(key, 'x');
				await sender.up();
				for (const refusal of [
					await sender.noQuote(await sender.to(40n)),
					await sender.app.refused(`/onchain/send?quoteId=${row.quoteId}`),
					await sender.app.refused('/onchain/send', {
						quoteId: row.quoteId,
						maxFeeSats: 5_000
					})
				])
					expect(refusal).to.include({ code: 'RECORDS_UNREADABLE' });
				rows.set(key, value);
				await sender.up();
				expect((await sender.row(row.quoteId)).phase).to.equal('confirming');
			});

			it('by the first reason of them all, in the order that the docs have them', async () => {
				await open({ sats: 1_000n });
				const paid = await sender.to(1n);
				const wrong = {
					hrp: 'tapbc',
					version: 2,
					proofCourierAddr: 'universerpc://other:1',
					assetId: Buffer.alloc(32, 9),
					amount: 900n
				};
				const more = { satsPerVbyte: 900 };
				const said: string[] = [];
				const says = async (
					one: Partial<typeof wrong>,
					rate: object = more
				): Promise<void> => {
					const to = await sender.to(1n, one);
					said.push((await sender.noQuote(to, rate)).code);
				};
				await says(wrong);
				await says({ ...wrong, hrp: 'taprt' });
				await says({ ...wrong, hrp: 'taprt', version: 1 });
				const known = { proofCourierAddr: SERVER, version: 1, hrp: 'taprt' };
				await says({ ...wrong, ...known });
				await sender.coin(20_000);
				await sender.begin(await sender.quote(paid));
				said.push((await sender.noQuote(paid, more)).code);
				await says({ amount: 900n });
				await sender.bury();
				await until(() => sender.told().includes('done'), 'the first send');
				await says({ amount: 900n });
				await sender.spendCoins();
				await says({ amount: 900n }, {});
				sender.proofs.away = true;
				await says({ amount: 9n }, {});
				await sender.coin(20_000);
				await says({ amount: 9n }, {});
				expect(said).to.deep.equal([
					'ADDRESS_NETWORK',
					'ADDRESS_UNSUPPORTED',
					'COURIER_UNKNOWN',
					'ADDRESS_ASSET',
					'ALREADY_SENT',
					'SEND_BUSY',
					'INVALID_PARAMS',
					'ONCHAIN_UNITS_SHORT',
					'COINS_SHORT',
					'COURIER_UNREACHABLE'
				]);
			});
		});
	});

	describe('a send', () => {
		for (const byRules of [true, false])
			it(`goes out once, waits for ${byRules ? 'six confirmations' : 'one'}, and hands the proof to the server`, async () => {
				await open({ coins: [20_000], byRules, rows: newSqliteRows() });
				const needed = byRules ? 6 : 1;
				const to = await sender.to(40n);
				const quote = await sender.quote(to, { satsPerVbyte: 5 });
				const row = await sender.begin(quote);
				const { quoteId, phaseAt, at, updatedAt } = row;
				const { now } = row as unknown as { now: number };
				const [tx] = sender.server.mempool;
				expect(sender.server.mempool).to.have.length(1);
				expect(row).to.deep.equal({
					id: quoteId,
					quoteId,
					phase: 'confirming',
					phaseAt,
					address: to,
					assetId: assetIdOf(sender.genesis),
					units: '40',
					feeSats: 925,
					alongSats: 1_000,
					totalSats: 1_925,
					satsPerVbyte: 5,
					txid: idOf(tx),
					confirmations: 0,
					needed,
					courier: 'localhost:10029',
					reason: null,
					since: null,
					at,
					updatedAt,
					now
				});
				expect(quoteId).to.equal(quote.quoteId);
				expect(tx.txOut.map(({ value }) => value)).to.deep.equal([
					1_000n,
					1_000n,
					2_625n
				]);
				expect(await sender.held()).to.deep.equal({
					sending: 40,
					onChain: 60,
					sats: 1_000,
					confirmations: 0,
					sendable: 0
				});
				expect(
					await sender.app.refused(`/onchain/send/proof?quoteId=${quoteId}`)
				).to.include({ code: 'PROOF_MISSING', status: 409 });
				for (let depth = 1; depth < needed; depth++) {
					await sender.block();
					expect(await sender.row(quoteId)).to.include({
						phase: 'confirming',
						confirmations: depth,
						reason: null
					});
					expect(await sender.held()).to.deep.equal({
						sending: 40,
						onChain: 60,
						sats: 1_000,
						confirmations: depth,
						sendable: 0
					});
				}
				await sender.block();
				const done = await sender.comes(quoteId, 'done');
				expect(done).to.include({
					confirmations: needed,
					since: null,
					txid: idOf(tx),
					feeSats: 925
				});
				expect(await sender.held()).to.deep.equal({
					sending: 0,
					onChain: 60,
					sats: 1_000,
					confirmations: null,
					sendable: 60
				});
				expect(await sender.receives(to)).to.equal(40n);
				expect(sender.told()).to.deep.equal([
					'sending',
					'confirming',
					'delivering',
					'done'
				]);
				expect(
					sender.app.events
						.filter(({ name }) => name === 'assets:onchain')
						.map(({ data }) => data)[0]
				).to.deep.equal({
					id: quoteId,
					quoteId,
					phase: 'sending',
					assetId: sender.assetId
				});
				expect(
					sender.app.log.filter(({ level }) => level !== 'info')
				).to.deep.equal([]);
				// What is on the chain is the one transaction, whatever comes after it.
				await sender.blocks(2);
				expect(sender.parcels()).to.have.length(1);
				expect(sender.server.mempool).to.deep.equal([]);
			});

		it('of units of a group goes by an address that names the group, and by no other', async () => {
			await open({ grouped: true });
			const to = await sender.to(40n);
			expect(address.decodeAddress(to).groupKey).to.have.length(33);
			expect(
				await sender.noQuote(await sender.to(40n, { groupKey: undefined }))
			).to.include({ code: 'ADDRESS_ASSET' });
			const { quoteId } = await sender.sends(to);
			await sender.finish(quoteId);
			expect(await sender.receives(to)).to.equal(40n);
			expect(await sender.held()).to.include({ sending: 0, onChain: 60 });
		});

		it('of all units leaves none, and the sats beside them come back', async () => {
			await open();
			const to = await sender.to(100n);
			const row = await sender.sends(to, { satsPerVbyte: 5 });
			expect(row).to.include({ alongSats: 2_000, totalSats: 2_925 });
			expect(await sender.held()).to.deep.equal({ sending: 100, onChain: 0 });
			await sender.block();
			expect(await sender.held()).to.deep.equal({ sending: 100, onChain: 0 });
			await sender.finish(row.quoteId);
			expect(await sender.held()).to.deep.equal({ sending: 0, onChain: 0 });
			expect(await sender.receives(to)).to.equal(100n);
			expect(sender.coins().map(({ value }) => value)).to.deep.equal([2_625]);
			// The address is known as paid, though no unit is left to compare it with.
			expect(await sender.noQuote(to)).to.deep.include({
				code: 'ALREADY_SENT',
				details: { phase: 'done' }
			});
		});

		it('gives the file that proves it from its confirmations on, for whoever has no server', async () => {
			await open();
			const to = await sender.to(40n);
			sender.proofs.before = ({ method }): void => {
				if (method === 'POST') throw new Error('the line is cut');
			};
			const { quoteId, txid } = await sender.sends(to);
			await sender.bury();
			await sender.comes(quoteId, 'delivering', 'COURIER_UNREACHABLE');
			const given = await sender.proofOf(quoteId);
			const file = proof.decodeFile(Buffer.from(given.file, 'hex'));
			const last = proof.fileLastProof(file);
			expect(asset.formatOutPoint(proof.proofOutPoint(last))).to.equal(
				given.outPoint
			);
			expect(given).to.deep.equal({
				quoteId,
				assetId: assetIdOf(sender.genesis),
				scriptKey: last.asset.scriptKey.toString('hex'),
				outPoint: `${txid}:1`,
				file: given.file
			});
			expect(last.asset.amount).to.equal(40n);
			sender.proofs.before = undefined;
			await sender.goes();
			await sender.comes(quoteId, 'done');
			expect((await sender.proofOf(quoteId)).file).to.equal(given.file);
		});

		it('begins by a quote that holds, at the fee that was agreed to', async () => {
			await open();
			const to = await sender.to(40n);
			const quote = await sender.quote(to, { satsPerVbyte: 5 });
			const { quoteId } = quote;
			for (const maxFeeSats of [undefined, 0, -1, 1.5, '925', NaN])
				expect(
					await sender.app.refused('/onchain/send', { quoteId, maxFeeSats })
				).to.include({ code: 'INVALID_PARAMS', status: 400 });
			expect(
				await sender.app.refused('/onchain/send', { quoteId, maxFeeSats: 924 })
			).to.include({ code: 'QUOTE_CHANGED' });
			for (const other of ['7'.repeat(64), quoteId.slice(1)])
				expect(
					(
						await sender.app.refused('/onchain/send', {
							quoteId: other,
							maxFeeSats: 925
						})
					).code
				).to.equal(other.length === 64 ? 'QUOTE_EXPIRED' : 'INVALID_PARAMS');
			expect(
				await sender.app.refused(`/onchain/send?quoteId=${quoteId}`)
			).to.include({ code: 'NOT_FOUND', status: 404 });
			sender.ahead += 121_000;
			expect(
				await sender.app.refused('/onchain/send', { quoteId, maxFeeSats: 925 })
			).to.include({ code: 'QUOTE_EXPIRED' });
			// Nor by one whose time ends while the server is asked.
			const late = await sender.quote(to);
			sender.proofs.before = (): void => void (sender.ahead += 121_000);
			expect(
				await sender.app.refused('/onchain/send', {
					quoteId: late.quoteId,
					maxFeeSats: late.feeSats
				})
			).to.include({ code: 'QUOTE_EXPIRED' });
			expect(sender.parcels()).to.deep.equal([]);
			expect(await sender.rowsOf()).to.deep.equal([]);
			expect(await sender.held()).to.include({ sending: 0, onChain: 100 });
		});

		it('begins once, however often it is asked for, and under whatever key', async () => {
			await open({ coins: [20_000] });
			const to = await sender.to(40n);
			const quote = await sender.quote(to);
			const rows = await Promise.all([
				sender.begin(quote, 'one'),
				sender.begin(quote, 'one'),
				sender.begin(quote),
				sender.begin(quote, 'another')
			]);
			for (const row of rows) expect(row.txid).to.equal(rows[0].txid);
			const again = await sender.begin(quote);
			expect(again).to.include({ id: quote.quoteId, txid: rows[0].txid });
			// The key of a request says that it is the same one, whatever it names.
			const other = { quoteId: '7'.repeat(64), feeSats: 9_999 };
			expect((await sender.begin(other, 'one')).id).to.equal(quote.quoteId);
			sender.ahead += 121_000;
			expect((await sender.begin(quote)).txid).to.equal(rows[0].txid);
			expect(sender.parcels()).to.have.length(1);
			expect(sender.server.mempool).to.have.length(1);
			await sender.finish(quote.quoteId);
			expect((await sender.begin(quote)).phase).to.equal('done');
			expect(sender.parcels()).to.have.length(1);
			expect(await sender.receives(to)).to.equal(40n);
		});

		it('is one at a time, also of two that are begun at once', async () => {
			await open({
				coins: [20_000, 20_000],
				first: (world) => world.split(50n)
			});
			const [a, b] = [await sender.to(40n), await sender.to(30n)];
			const quotes = [
				await sender.quote(a),
				await sender.quote(b),
				await sender.quote(a)
			];
			const said = await Promise.all(
				quotes.map(({ quoteId, feeSats }) =>
					sender.app
						.post('/onchain/send', { quoteId, maxFeeSats: feeSats })
						.then(
							() => 'sent',
							(error: { extensionCode?: string }) => error.extensionCode
						)
				)
			);
			expect(said).to.deep.equal(['sent', 'SEND_BUSY', 'ALREADY_SENT']);
			expect(sender.server.mempool).to.have.length(1);
			expect(await sender.rowsOf()).to.have.length(1);
			for (const { quoteId } of quotes.slice(1))
				expect(
					await sender.app.refused(`/onchain/send?quoteId=${quoteId}`)
				).to.include({ code: 'NOT_FOUND' });
		});

		it('takes the outputs and asks the server again at the press', async () => {
			await open({ coins: [20_000] });
			const to = await sender.to(40n);
			const quote = await sender.quote(to);
			const ask = { quoteId: quote.quoteId, maxFeeSats: quote.feeSats };
			sender.proofs.away = true;
			expect(await sender.app.refused('/onchain/send', ask)).to.include({
				code: 'COURIER_UNREACHABLE'
			});
			sender.proofs.away = false;
			expect(await sender.rowsOf()).to.deep.equal([]);
			// Something else of the app's takes the units meanwhile.
			const own = await sender.tap.freighter.queueSend({
				addresses: [await sender.address(10n)],
				feeRate: 3
			});
			await sender.tap.freighter.advance(own.id, SendState.AnchorSign);
			expect(await sender.app.refused('/onchain/send', ask)).to.include({
				code: 'QUOTE_EXPIRED'
			});
			expect(await sender.rowsOf()).to.deep.equal([]);
			await sender.tap.freighter.cancel(own.id);
			expect((await sender.begin(quote)).phase).to.equal('confirming');
		});

		it('that cannot be paid any more ends at once, says why, and holds nothing', async () => {
			await open({ sats: 1_000n, coins: [20_000] });
			const to = await sender.to(40n);
			const quote = await sender.quote(to, { satsPerVbyte: 10 });
			const ask = { quoteId: quote.quoteId, maxFeeSats: quote.feeSats };
			await sender.spendCoins();
			const refusal = await sender.app.refused('/onchain/send', ask);
			expect(refusal.code).to.equal('COINS_SHORT');
			expect(refusal.details).to.deep.equal({
				missingSats: 3_230,
				keptSats: 0
			});
			expect(await sender.row(quote.quoteId)).to.include({
				phase: 'failed',
				reason: 'COINS_SHORT',
				txid: null
			});
			expect(sender.parcels().map(({ state }) => state)).to.deep.equal([
				SendState.Cancelled
			]);
			expect(await sender.held()).to.include({ sending: 0, onChain: 100 });
			expect(sender.reserved()).to.equal(0);
			// Another choice of coins that costs more than what was agreed to.
			for (const value of [1_500, 1_600, 1_700, 1_800])
				await sender.coin(value);
			await sender.coin(20_000);
			const second = await sender.quote(to, { satsPerVbyte: 10 });
			expect(second.replaces).to.equal(null);
			const big = sender.coins().find(({ value }) => value === 20_000)!;
			unwrap(await sender.wallet.freezeUtxoIfUnfrozen({ ...big, tag: 'app' }));
			expect(
				await sender.app.refused('/onchain/send', {
					quoteId: second.quoteId,
					maxFeeSats: second.feeSats
				})
			).to.include({ code: 'QUOTE_CHANGED' });
			expect(await sender.row(second.quoteId)).to.include({
				phase: 'failed',
				reason: 'QUOTE_CHANGED'
			});
			expect(sender.reserved()).to.equal(0);
			expect(sender.server.mempool).to.deep.equal([]);
			unwrap(await sender.wallet.unfreezeUtxo(big));
			const third = await sender.sends(to, { satsPerVbyte: 10 });
			expect(third.phase).to.equal('confirming');
			expect((await sender.rowsOf()).map(({ phase }) => phase)).to.deep.equal([
				'confirming',
				'failed',
				'failed'
			]);
		});

		it('is answered in eight seconds, wherever it hangs', async () => {
			await open();
			const to = await sender.to(40n);
			const real = globalThis.setTimeout;
			globalThis.setTimeout = ((run: () => void, ms?: number) =>
				real(
					run,
					ms !== undefined && ms > 6_000 && ms <= 8_000 ? 300 : ms
				)) as typeof setTimeout;
			/** Holds up what the wallet is asked, until it is told to go on. */
			const hold = (
				name: 'getChangeAddress' | 'broadcastTransaction'
			): (() => void) => {
				const wallet = sender.wallet as unknown as Record<
					string,
					(...given: unknown[]) => Promise<unknown>
				>;
				const ask = wallet[name];
				let go = (): void => undefined;
				const held = new Promise<void>((resolve) => (go = resolve));
				wallet[name] = async (...given): Promise<unknown> => {
					await held;
					return ask.apply(wallet, given);
				};
				return () => {
					wallet[name] = ask;
					go();
				};
			};
			const quote = await sender.quote(to);
			const pays = hold('getChangeAddress');
			const sends = hold('broadcastTransaction');
			try {
				expect(await sender.begin(quote)).to.include({
					phase: 'sending',
					txid: null
				});
				expect((await sender.begin(quote)).phase).to.equal('sending');
				expect(await sender.held()).to.include({ sending: 40, onChain: 60 });
				// A pass leaves it to its start.
				await sender.goes();
				expect((await sender.row(quote.quoteId)).phase).to.equal('sending');
				pays();
				await until(sender.stands(SendState.Broadcast), 'the signature');
				// From here on it may be out.
				const row = await sender.row(quote.quoteId);
				expect(row).to.include({ phase: 'confirming', reason: null });
				expect(row.txid).to.be.a('string');
				expect(sender.server.mempool).to.deep.equal([]);
				await sender.goes();
				expect(await sender.held()).to.include({ sending: 40, onChain: 60 });
			} finally {
				globalThis.setTimeout = real;
				pays();
				sends();
			}
			await until(() => sender.server.mempool.length === 1, 'the send');
			await sender.comes(quote.quoteId, 'confirming');
			expect(sender.parcels()).to.have.length(1);
			await sender.finish(quote.quoteId);
			expect(await sender.receives(to)).to.equal(40n);
		});

		it('takes other outputs along only as far as it needs them', async () => {
			await open({
				coins: [20_000],
				first: async (world) => {
					await world.split(30n);
					await world.coin(20_000);
				}
			});
			expect(await sender.held()).to.include({ onChain: 100, sats: 2_000 });
			const few = await sender.sends(await sender.to(20n));
			expect(spent(sender.server.mempool[0])).to.have.length(2);
			// The other output is where it was.
			expect(await sender.held()).to.include({
				sending: 20,
				onChain: 80,
				sats: 2_000
			});
			await sender.finish(few.quoteId);
			const row = await sender.sends(await sender.to(75n));
			expect(await sender.held()).to.include({
				sending: 75,
				onChain: 5,
				sats: 1_000
			});
			await sender.finish(row.quoteId);
			expect(await sender.held()).to.include({ sending: 0, onChain: 5 });
		});
	});

	describe('its row', () => {
		it('stands in the history for good, by the quote that it began under', async () => {
			await open();
			const to = await sender.to(40n);
			const { quoteId } = await sender.sends(to);
			await sender.finish(quoteId);
			const { rows } = await sender.app.get<AssetExtensionHistory>(
				`/history?unit=${sender.assetId}`
			);
			const [row] = rows as unknown as Record<string, unknown>[];
			expect(row).to.include({
				kind: 'onchain',
				id: quoteId,
				quoteId,
				phase: 'done',
				units: '40',
				address: to
			});
			expect(row.unit).to.deep.include({ assetId: assetIdOf(sender.genesis) });
			expect(row).to.not.have.any.keys('pays', 'outputs', 'tries', 'stays');
		});

		it('says since when the server fails, and goes back to none', async () => {
			await open();
			const { quoteId } = await sender.sends(await sender.to(40n));
			sender.proofs.away = true;
			await sender.bury();
			const first = await sender.comes(
				quoteId,
				'delivering',
				'COURIER_UNREACHABLE'
			);
			expect(first.since).to.be.a('number');
			// They are the receiver's by then, and the rest can go again.
			expect(await sender.held()).to.deep.equal({
				sending: 0,
				onChain: 60,
				sats: 1_000,
				confirmations: null,
				sendable: 60
			});
			sender.ahead += HOUR;
			await sender.goes();
			await sender.block();
			const later = await sender.comes(
				quoteId,
				'delivering',
				'COURIER_UNREACHABLE'
			);
			expect(later).to.include({ since: first.since, phaseAt: first.phaseAt });
			// Its step is open and no failing one, and the line is said once.
			expect(
				(await sender.app.get<{ failing: unknown[] }>('/info')).failing
			).to.deep.equal([]);
			expect(
				sender.app.log.filter(({ level }) => level !== 'info')
			).to.have.length(1);
			// A new start knows it from the row.
			await sender.up();
			expect(await sender.row(quoteId)).to.include({ since: first.since });
			sender.proofs.away = false;
			await sender.goes();
			const done = await sender.comes(quoteId, 'done');
			expect(done.since).to.equal(null);
			expect(done.phaseAt).to.be.above(first.phaseAt);
		});

		it('follows a proof that is made again after another block took the place of its own', async () => {
			await open({ byRules: false });
			const to = await sender.to(40n);
			const { quoteId } = await sender.sends(to);
			const [tx] = sender.server.mempool;
			await sender.finish(quoteId);
			const before = (await sender.proofOf(quoteId)).file;
			sender.proofs.away = true;
			sender.server.unmine(1);
			sender.server.mine();
			await sender.block(tx);
			await sender.comes(quoteId, 'delivering', 'COURIER_UNREACHABLE');
			expect(await sender.held()).to.include({ sending: 0, onChain: 60 });
			sender.proofs.away = false;
			await sender.goes();
			await sender.comes(quoteId, 'done');
			expect((await sender.proofOf(quoteId)).file).to.not.equal(before);
			expect(await sender.receives(to)).to.equal(40n);
		});
	});

	describe('a primary', () => {
		it('sends in the same way, and its totals count each unit once', async () => {
			await open({ role: 'primary', coins: [20_000] });
			expect((await sender.held()).onChain).to.equal(100);
			const to = await sender.to(40n);
			const { quoteId } = await sender.sends(to);
			expect((await sender.held()).onChain).to.equal(60);
			await sender.block();
			expect((await sender.held()).onChain).to.equal(60);
			await sender.finish(quoteId);
			expect((await sender.held()).onChain).to.equal(60);
			expect(await sender.receives(to)).to.equal(40n);
			const all = await sender.sends(await sender.to(60n));
			expect((await sender.held()).onChain).to.equal(0);
			await sender.finish(all.quoteId);
			expect((await sender.held()).onChain).to.equal(0);
		});
	});

	for (const [role, places] of [
		['wallet', ['40 sent, 60 here', '0 sent, 60 here']],
		['primary', ['60 here']]
	] as const)
		it(`are in one place at whatever moment a ${role} is asked`, async () => {
			await open({ role, coins: [20_000] });
			const to = await sender.to(40n);
			const quote = await sender.quote(to);
			/** What each answer says that is asked for right after a row was written. */
			const said: Promise<string>[] = [];
			const { rows } = sender;
			const write = rows.saveMetadata;
			rows.saveMetadata = (...row): void => {
				write.apply(rows, row);
				said.push(
					Promise.resolve().then(async () => {
						const { sending, onChain } = await sender.held();
						const sent = role === 'wallet' ? `${sending} sent, ` : '';
						return `${sent}${onChain} here`;
					})
				);
			};
			const { quoteId } = await sender.begin(quote);
			await sender.finish(quoteId);
			rows.saveMetadata = write;
			expect([...new Set(await Promise.all(said))]).to.deep.equal(places);
		});

	for (const role of ['wallet', 'primary'] as const)
		for (const when of ['before', 'after'] as const)
			it(`count once for a ${role} where a send ends right ${when} it is read`, async () => {
				await open({ role, coins: [20_000] });
				const { quoteId } = await sender.sends(await sender.to(40n));
				await sender.blocks(5);
				const { OnChainSends } = await import('../src/extension-onchain');
				const { moving } = OnChainSends.prototype;
				let ends = true;
				OnChainSends.prototype.moving = async function (): ReturnType<
					typeof moving
				> {
					const isFirst = ends;
					ends = false;
					if (isFirst && when === 'before') await sender.block();
					const read = await moving.call(this);
					if (isFirst && when === 'after') await sender.block();
					return read;
				};
				let held: Held;
				try {
					held = await sender.held();
				} finally {
					OnChainSends.prototype.moving = moving;
				}
				expect(await sender.row(quoteId)).to.include({ phase: 'done' });
				expect(held.onChain).to.equal(60);
				if (role === 'wallet')
					expect(held.sending).to.equal(when === 'before' ? 0 : 40);
			});

	it('takes only outputs that are deep enough', async () => {
		await open();
		// The output had seven confirmations.
		sender.server.unmine(3);
		await sender.goes();
		const to = await sender.to(40n);
		expect(await sender.noQuote(to)).to.deep.include({
			code: 'ONCHAIN_UNITS_SHORT',
			details: { sendableUnits: '0' }
		});
		await sender.block();
		expect(await sender.noQuote(to)).to.include({
			code: 'ONCHAIN_UNITS_SHORT'
		});
		await sender.block();
		expect((await sender.quote(to)).units).to.equal('40');
	});
});
