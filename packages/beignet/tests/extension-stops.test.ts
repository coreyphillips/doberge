import { expect } from 'chai';
import type {
	AssetExtensionHistory,
	AssetExtensionSend,
	AssetExtensionSendQuote
} from '../src/extension';
import { SENT_PREFIX } from '../src/lightning-sent';
import { engineFits, hostStore } from './extension-harness';
import {
	again,
	cutShort,
	DAY,
	end,
	HELD,
	invoiceFor,
	openWallet,
	out,
	standIns,
	START,
	told,
	WAITS,
	type Wallet
} from './extension-payments-fixture';

type Invoice = ReturnType<typeof invoiceFor>;
type Quote = AssetExtensionSendQuote;

describe('a payment in units that is cut off, in @doberge/beignet/extension', function () {
	this.timeout(120000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	const calls = standIns();
	let running: Wallet[] = [];
	let slow: () => void;
	/** With an app in the same process that reads again in the moment it is told of a payment. */
	const read = (wallet: Wallet): Wallet => {
		running.push(wallet);
		wallet.host.onEvent((name) => {
			if (name === 'assets:payment')
				wallet.get(`/history?unit=${HELD}`).catch(() => undefined);
		});
		return wallet;
	};
	const up = async (): Promise<Wallet> => read(await openWallet());
	const restarted = async (wallet: Wallet): Promise<Wallet> =>
		read(await again(wallet));
	beforeEach(() => {
		slow = cutShort(WAITS.end);
	});
	afterEach(async () => {
		slow();
		calls.undo();
		for (const wallet of running) await wallet.stop();
		running = [];
	});
	const quote = (wallet: Wallet, { bolt11 }: Invoice): Promise<Quote> =>
		wallet.post('/send/quote', { assetId: HELD, request: bolt11 });
	const send = (
		wallet: Wallet,
		{ quoteId, totalUnits }: Quote
	): Promise<AssetExtensionSend> =>
		wallet.post('/send', { quoteId, maxUnits: totalUnits });
	const path = ({ paymentHash }: { paymentHash: string }): string =>
		`/send?paymentHash=${paymentHash}`;
	const found = (
		wallet: Wallet,
		of: { paymentHash: string }
	): Promise<AssetExtensionSend> => wallet.get(path(of));
	/** The quotes under which an HTLC went out. */
	const sent = ({ life }: Wallet): string[] =>
		life.sent.map(({ quoteId }) => quoteId);
	const stillOut = (wallet: Wallet): Wallet['life']['sent'] => {
		const ids = out(wallet);
		return wallet.life.sent.filter(({ htlcId }) => ids.includes(htlcId));
	};
	/** Whether the host has written that it hands this try of an invoice to the engine. */
	const handedOver = (
		{ rows }: Wallet,
		{ paymentHash }: { paymentHash: string },
		attempt: number
	): boolean => {
		const row = hostStore(rows).transaction((tx) =>
			tx.get(SENT_PREFIX + paymentHash)
		);
		return row !== undefined && JSON.parse(row).attempt === attempt;
	};
	/** The module is stopped, and nothing it was doing is done. */
	const stopIn = async (wallet: Wallet, days = 0): Promise<Wallet> => {
		wallet.life.over = true;
		wallet.clock.ms += days * DAY;
		return restarted(wallet);
	};
	/** The end of what is out reaches the engine, whoever still listens. */
	const ends = (wallet: Wallet, preimage?: Buffer, id?: bigint): void => {
		try {
			end(wallet, preimage, id === undefined ? undefined : [id]);
		} catch (error) {
			if (!wallet.life.over) throw error;
		}
	};

	for (const [name, pays, attempt] of [
		['is paid', true, 1],
		['fails', false, 1],
		['is paid after a try that failed', true, 2]
	] as const)
		it(`is never made twice, nor called failed when it left, at any write of one that ${name}`, async () => {
			const clock = { ms: START };
			const invoice = invoiceFor({ clock }, 1_499_900n, 0x41);
			/** A wallet whose earlier tries of the invoice have failed. */
			const ready = async (): Promise<Wallet> => {
				const wallet = await up();
				for (let n = 1; n < attempt; n++) {
					await send(wallet, await quote(wallet, invoice));
					ends(wallet);
				}
				return wallet;
			};
			const first = await ready();
			const preimage = pays ? invoice.preimage : undefined;
			const quoted = await quote(first, invoice);
			const at = first.life.commits;
			await send(first, quoted);
			ends(first, preimage);
			const phase = pays ? 'paid' : 'failed';
			await first.until(
				async () => (await found(first, quoted)).phase === phase
			);
			const writes = first.life.commits - at;
			// The row, the host's three, that it was seen, and the end.
			expect(writes).to.be.greaterThan(5);
			const phases: string[] = [];
			for (let n = 1; n <= writes; n++) {
				const wallet = await ready();
				const given = await quote(wallet, invoice);
				wallet.life.endsAfter = wallet.life.commits + n;
				const answer = await send(wallet, given).catch((error: Error) => error);
				// A stop that has not come yet comes while the payment ends.
				if (!wallet.life.over) ends(wallet, preimage);
				await wallet.until(() => wallet.life.over, `write ${n} of ${writes}`);
				const left = out(wallet).length > 0;
				const ended = !left && sent(wallet).length === attempt;
				if (answer instanceof Error)
					expect(left || ended, `refused at ${n}`).to.equal(false);

				const next = await restarted(wallet);
				const row = await found(next, given);
				expect(row.quoteId).to.equal(given.quoteId);
				expect(row.phase, `at ${n}`).to.equal(
					left
						? 'sending'
						: ended
							? phase
							: handedOver(next, given, attempt)
								? 'uncertain'
								: 'failed'
				);
				phases.push(row.phase);
				// Asked again it pays nothing.
				expect((await send(next, given)).phase).to.equal(row.phase);
				expect(sent(next)).to.have.length(
					left || ended ? attempt : attempt - 1
				);
				if (row.phase !== 'failed')
					expect(
						await next.refused('/send/quote', {
							assetId: HELD,
							request: invoice.bolt11
						})
					).to.deep.include({
						code: 'ALREADY_PAID',
						details: { phase: row.phase }
					});
				if (left) {
					ends(next, preimage);
					expect(await found(next, given)).to.include({ phase });
				}
				if ((await found(next, given)).phase !== 'failed') continue;
				// Nothing is in the way of another try.
				await send(next, await quote(next, invoice));
				ends(next, invoice.preimage);
				expect(await found(next, given)).to.include({ phase: 'paid' });
				expect(out(next)).to.deep.equal([]);
			}
			// Nobody can tell only where the host had said it hands it over and
			// the engine had not taken it: one write of them all.
			expect(phases.filter((each) => each === 'uncertain')).to.have.length(1);
		});

	describe('and looked at again much later', () => {
		it('is paid when it was out for eight days and then ended, at whichever write the daemon stopped again', async () => {
			for (let n = 0; n < 4; n++) {
				const wallet = await up();
				const invoice = invoiceFor(wallet, 1_499_900n, 0x41);
				const quoted = await quote(wallet, invoice);
				await send(wallet, quoted);
				// The week the host keeps a payment counts from its end, not from
				// its start: a payment is seen to end, however long it was out.
				const back = await stopIn(wallet, 8);
				expect(await found(back, quoted)).to.include({ phase: 'sending' });
				if (n) back.life.endsAfter = back.life.commits + n;
				ends(back, invoice.preimage);
				if (n < 3) back.life.over = true;
				const next = await restarted(back);
				expect(await found(next, quoted), `at ${n}`).to.include({
					phase: 'paid',
					preimage: invoice.preimage.toString('hex')
				});
			}
		});

		it('is paid where it ended without the daemon, which then stopped before the module had looked, and was off for eight days', async () => {
			const wallet = await up();
			const invoice = invoiceFor(wallet, 1_499_900n, 0x41);
			const quoted = await quote(wallet, invoice);
			await send(wallet, quoted);
			wallet.life.over = true;
			ends(wallet, invoice.preimage);
			// The host writes the end down at the start, and the daemon stops before
			// the module gets to read it.
			calls.put('payment', (real, hash) => {
				real(hash);
				throw new Error('the daemon stops');
			});
			const cut = await restarted(wallet);
			await cut.until(
				() =>
					hostStore(cut.rows)
						.transaction((tx) => tx.get(SENT_PREFIX + invoice.paymentHash))!
						.includes('endedAt'),
				'the end on record'
			);
			cut.life.over = true;
			calls.undo();
			// Asked once the first look is over, which must not drop what ended a week ago.
			let looked = false;
			calls.put('resume', async (real) => {
				const said = await real();
				looked = true;
				return said;
			});
			const next = await stopIn(cut, 8);
			await next.until(() => looked, 'the first look');
			expect(await found(next, quoted)).to.include({
				phase: 'paid',
				preimage: invoice.preimage.toString('hex')
			});
		});

		it('is failed when it never left, however long the daemon was off', async () => {
			const wallet = await up();
			const invoice = invoiceFor(wallet, 1_499_900n, 0x41);
			const quoted = await quote(wallet, invoice);
			// The row was written, and the host was not called.
			wallet.life.endsAfter = wallet.life.commits + 1;
			await send(wallet, quoted);
			const next = await stopIn(wallet, 8);
			expect(await found(next, quoted)).to.include({ phase: 'failed' });
			expect(sent(next)).to.deep.equal([]);
		});

		it('is failed when only an earlier try of the invoice is on record', async () => {
			const wallet = await up();
			const invoice = invoiceFor(wallet, 1_499_900n, 0x41);
			const first = await quote(wallet, invoice);
			const second = await quote(wallet, invoice);
			await send(wallet, first);
			ends(wallet);
			await wallet.until(
				async () => (await found(wallet, first)).phase === 'failed'
			);
			wallet.life.endsAfter = wallet.life.commits + 1;
			await send(wallet, second);
			const next = await restarted(wallet);
			expect(await found(next, invoice)).to.include({
				quoteId: second.quoteId,
				phase: 'failed'
			});
			expect(sent(next)).to.deep.equal([first.quoteId]);
		});
	});

	describe('whose end nobody can tell', () => {
		it('is uncertain for as long as nobody can, and is not paid again', async () => {
			const wallet = await up();
			const invoice = invoiceFor(wallet, 1_499_900n, 0x41);
			const quoted = await quote(wallet, invoice);
			await send(wallet, quoted);
			// The engine has lost its record, and the channel holds nothing.
			const { payments } = wallet.node;
			const record = payments.get(invoice.paymentHash);
			payments.delete(invoice.paymentHash);
			(wallet.channel.state.htlcs as Map<string, unknown>).clear();
			expect(await found(wallet, quoted)).to.include({
				phase: 'uncertain',
				preimage: null
			});
			const next = await stopIn(wallet, 8);
			expect(await send(next, quoted)).to.include({ phase: 'uncertain' });
			expect(
				await next.refused('/send/quote', {
					assetId: HELD,
					request: invoice.bolt11
				})
			).to.deep.include({
				code: 'ALREADY_PAID',
				details: { phase: 'uncertain' }
			});
			expect(sent(next)).to.have.length(1);
			expect(
				told(wallet, 'payment').map((data) => (data as { phase: string }).phase)
			).to.deep.equal(['sending', 'uncertain']);
			// The host's own word ends it all the same.
			payments.set(invoice.paymentHash, {
				...(record as object),
				status: 'COMPLETED',
				preimage: invoice.preimage
			});
			expect(await found(next, quoted)).to.include({ phase: 'paid' });
		});

		it('is uncertain, not failed, once the host had a record of it and has none', async () => {
			const wallet = await up();
			const quoted = await quote(wallet, invoiceFor(wallet, 1_499_900n, 0x41));
			await send(wallet, quoted);
			calls.put('payment', () => undefined);
			expect(await found(wallet, quoted)).to.include({ phase: 'uncertain' });
			const next = await restarted(wallet);
			expect(await found(next, quoted)).to.include({ phase: 'uncertain' });
		});
	});

	it('is not made by a node that was built again meanwhile', async () => {
		const wallet = await up();
		const quoted = await quote(wallet, invoiceFor(wallet, 1_499_900n, 0x41));
		// The host is still waiting for something when the node goes away.
		let goOn!: () => void;
		const waits = new Promise<void>((resolve) => {
			goOn = resolve;
		});
		calls.put('payInvoice', async (real, params) => {
			await waits;
			return real(params);
		});
		const waiting = send(wallet, quoted).catch((error: Error) => error);
		await wallet.rebuild();
		goOn();
		// Whoever waited is not told that nothing left: nobody knew it there.
		expect(await waiting).to.include({ phase: 'sending' });
		expect(await found(wallet, quoted)).to.include({ phase: 'failed' });
		expect(sent(wallet)).to.deep.equal([]);
	});

	it('holds all of this in any order of stops, repeats, lost replies and ends', async () => {
		for (let seed = 1; seed <= 12; seed++) {
			let state = seed * 0x9e3779b1;
			/** A whole number below `limit`, the same ones for a seed each time. */
			const pick = (limit: number): number => {
				state =
					(Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x1b873593) | 0;
				return ((state ^ (state >>> 13)) >>> 0) % limit;
			};
			let wallet = await up();
			const invoices = [0x41, 0x42].map((n) =>
				invoiceFor(wallet, 1_499_900n, n, { expiry: 30 * 86_400 })
			);
			const quotes: (Quote & { of: Invoice })[] = [];
			/** The quotes whose units are gone for good, or came back. */
			const paid: string[] = [];
			const steps: string[] = [];
			const note = (step: string): void => {
				steps.push(step);
			};
			const check = async (): Promise<void> => {
				const said = `seed ${seed}: ${steps.join(', ')}`;
				const { rows } = await wallet.get<AssetExtensionHistory>(
					`/history?unit=${HELD}`
				);
				const under = sent(wallet);
				expect(new Set(under).size, said).to.equal(under.length);
				const still = stillOut(wallet).map(({ quoteId }) => quoteId);
				for (const { of, quoteId } of quotes) {
					const row = rows.find(({ id }) => id === quoteId);
					if (row && row.kind !== 'send')
						expect.fail('Unexpected payment kind');
					if (paid.includes(quoteId)) expect(row?.phase, said).to.equal('paid');
					else if (row?.phase === 'paid')
						expect.fail(`${quoteId} is paid by nothing: ${said}`);
					// On its way only while it is: nothing else ends that.
					if (still.includes(quoteId))
						expect(row?.phase, said).to.equal('sending');
					else expect(row?.phase, said).to.not.equal('sending');
					if (!row) expect(under, said).to.not.include(quoteId);
					const same = quotes
						.filter((each) => each.of === of)
						.filter((each) => paid.includes(each.quoteId));
					expect(same.length, said).to.be.at.most(1);
				}
			};
			for (let i = 0; i < 14; i++) {
				const { node, life } = wallet;
				switch (pick(7)) {
					case 0:
					case 1: {
						const of = invoices[pick(2)];
						note(`quote ${of.paymentHash.slice(0, 4)}`);
						const answer = await wallet
							.post<Quote>('/send/quote', { assetId: HELD, request: of.bolt11 })
							.catch((error: Error) => error);
						if (!(answer instanceof Error)) quotes.push({ ...answer, of });
						break;
					}
					case 2:
					case 3: {
						if (!quotes.length) break;
						const at = quotes[pick(quotes.length)];
						node.answer = (['take', 'take', 'refuse', 'lose', 'fail'] as const)[
							pick(5)
						];
						if (pick(2)) life.endsAfter = life.commits + 1 + pick(6);
						note(`send ${at.quoteId.slice(0, 4)} ${node.answer}`);
						const before = sent(wallet).length;
						const answer = await send(wallet, at).catch(
							(error: Error) => error
						);
						if (answer instanceof Error)
							expect(sent(wallet), steps.join(', ')).to.have.length(before);
						if (life.over) note('stopped in it');
						break;
					}
					case 4: {
						const pays = pick(2) === 1;
						const [one] = stillOut(wallet);
						if (!one) break;
						note(`${one.quoteId.slice(0, 4)} ${pays ? 'is paid' : 'fails'}`);
						if (pays) paid.push(one.quoteId);
						const { of } = quotes.find(
							({ quoteId }) => quoteId === one.quoteId
						)!;
						ends(wallet, pays ? of.preimage : undefined, one.htlcId);
						break;
					}
					case 5:
						note('a restart');
						life.over = true;
						break;
					default:
						note('a day');
						wallet.clock.ms += DAY;
				}
				if (life.over) wallet = await restarted(wallet);
				await check().catch(async (error: unknown) => {
					// The stop came while it looked.
					if (!wallet.life.over) throw error;
					wallet = await restarted(wallet);
					await check();
				});
			}
		}
	});
});
