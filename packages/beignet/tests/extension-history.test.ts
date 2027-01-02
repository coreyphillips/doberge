import { expect } from 'chai';
import type {
	AssetExtensionHistory,
	AssetExtensionReceive,
	AssetExtensionSend,
	AssetExtensionSendQuote
} from '../src/extension';
import {
	allRows,
	boot,
	engineFits,
	newRows,
	PRIMARY,
	unnamed,
	viewOf,
	type Booted,
	type Rows
} from './extension-harness';
import {
	again,
	cutShort,
	DAY,
	end,
	HELD,
	invoiceFor,
	openWallet,
	payIn,
	START,
	WAITS,
	type Wallet
} from './extension-payments-fixture';

type Row = AssetExtensionHistory['rows'][number];

/** Where the module keeps the row of the act of this number. */
const KEY = 'app/1/history/';
const keyOf = (number: number): string =>
	KEY + String(number).padStart(16, '0');
const kept = (rows: Rows): number[] =>
	Object.keys(allRows(rows))
		.filter((key) => key.startsWith(KEY))
		.map((key) => Number(key.slice(KEY.length)));
const id = (number: number): string =>
	number.toString(16).padStart(8, '0').repeat(8);

/** A switch as the part that makes one writes its row. */
const switched = (number: number, more: object = {}): object => ({
	id: id(number),
	kind: 'switch',
	phase: 'done',
	at: START - 1_000,
	updatedAt: START - 500,
	assetId: HELD,
	units: '600',
	sats: 6_000,
	txid: '7a'.repeat(32),
	gives: { sats: 6_000 },
	gets: { assetId: HELD, units: '600' },
	feeSats: 300,
	to: HELD,
	...more
});
/** The close of a channel, long over. */
const closeActOf = (number: number): object => ({
	id: id(number),
	kind: 'close',
	phase: 'done',
	at: START - 1_000,
	updatedAt: START - 500,
	assetId: HELD,
	units: '600',
	sats: 9_670,
	feeSats: 0,
	txid: '7a'.repeat(32),
	confirmations: 7,
	needed: 7,
	reason: null
});
/** A send of units that lay on chain, long over. */
const chainSent = (number: number): object => ({
	id: id(number),
	kind: 'onchain',
	quoteId: id(number),
	phase: 'done',
	phaseAt: START - 500,
	at: START - 1_000,
	updatedAt: START - 500,
	address: 'taprt1',
	assetId: HELD,
	units: '600',
	feeSats: 185,
	alongSats: 1_000,
	totalSats: 1_185,
	satsPerVbyte: 1,
	txid: '7a'.repeat(32),
	confirmations: 1,
	needed: 1,
	courier: 'u:1',
	reason: null,
	since: null
});
/** An invoice of long ago that nobody paid. */
const invoiced = (number: number, phase = 'expired'): object => ({
	id: id(number),
	kind: 'receive',
	phase,
	at: START - 1_000,
	updatedAt: START - 500,
	assetId: HELD,
	units: '25',
	sats: 250,
	txid: null,
	paymentHash: id(number),
	feeUnits: '0',
	description: null
});
/** What the parts keep beside their rows, of a channel and an invoice the host has no more. */
const OWN = { channelId: 'c4'.repeat(32), peer: PRIMARY, over: true };
const write = (
	rows: Rows,
	number: number,
	row: object = invoiced(number),
	open = false
): void =>
	viewOf(rows).set(keyOf(number), JSON.stringify({ row, own: OWN, open }));

describe("the wallet's history in units, in @doberge/beignet/extension", function () {
	this.timeout(60000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	let running: Booted[] = [];
	let slow: () => void;
	const up = async (rows?: Rows): Promise<Wallet> => {
		const wallet = await openWallet(rows ? { rows } : {});
		running.push(wallet);
		return wallet;
	};
	const restarted = async (wallet: Wallet): Promise<Wallet> => {
		const next = await again(wallet);
		running.push(next);
		return next;
	};
	/** The module over rows of an earlier life, with no host that has started. */
	const attached = async (
		rows: Rows,
		closed = (): boolean => false
	): Promise<Booted> => {
		const booted = await boot(
			{ role: 'wallet', primaryPeer: () => PRIMARY, now: () => START },
			{ rows, closed, attachOnly: true }
		);
		running.push(booted);
		return booted;
	};
	beforeEach(() => {
		slow = cutShort(WAITS.end);
	});
	afterEach(async () => {
		slow();
		for (const booted of running) await booted.stop();
		running = [];
	});
	const page = (
		booted: Pick<Booted, 'get'>,
		query = ''
	): Promise<AssetExtensionHistory> =>
		booted.get(`/history?unit=${HELD}${query}`);
	const receive = async (
		wallet: Wallet,
		description?: string
	): Promise<AssetExtensionReceive> => {
		const { quoteId } = await wallet.post<{ quoteId: string }>(
			'/receive/quote',
			{ assetId: HELD, amountUnits: '25' }
		);
		return wallet.post('/receive', {
			quoteId,
			...(description === undefined ? {} : { description })
		});
	};
	const send = async (
		wallet: Wallet,
		seed: number
	): Promise<AssetExtensionSend & { proof: Buffer }> => {
		const { bolt11, preimage } = invoiceFor(wallet, 1_499_900n, seed);
		const { quoteId, totalUnits } = await wallet.post<AssetExtensionSendQuote>(
			'/send/quote',
			{ assetId: HELD, request: bolt11 }
		);
		return {
			...(await wallet.post<AssetExtensionSend>('/send', {
				quoteId,
				maxUnits: totalUnits
			})),
			proof: preimage
		};
	};
	const ids = (rows: readonly Row[]): string[] => rows.map((row) => row.id);
	/** Every page after `first`, one row or more at a time. */
	const walk = async (
		booted: Pick<Booted, 'get'>,
		limit: number,
		between: () => Promise<unknown> = async () => undefined
	): Promise<string[]> => {
		const seen: string[] = [];
		let next: string | null = null;
		do {
			const { rows, next: then }: AssetExtensionHistory = await page(
				booted,
				`&limit=${limit}${next ? `&before=${next}` : ''}`
			);
			expect(rows.length).to.be.at.most(limit);
			seen.push(...ids(rows));
			next = then;
			await between();
		} while (next);
		return seen;
	};

	it('has every act from its start, the newest first, each in its own words', async () => {
		const wallet = await up();
		const asked = await receive(wallet, 'Rent');
		wallet.clock.ms += 5_000;
		const paid = await send(wallet, 0x41);
		const unit = unnamed(HELD);
		const receiving = {
			id: asked.quoteId,
			kind: 'receive',
			phase: 'waiting',
			at: START,
			updatedAt: START,
			assetId: HELD,
			unit,
			units: '25',
			// What comes in is rounded down, and what leaves up.
			sats: 250,
			txid: null,
			paymentHash: asked.paymentHash,
			feeUnits: '0',
			description: 'Rent'
		};
		const sending = {
			id: paid.quoteId,
			kind: 'send',
			phase: 'sending',
			at: START + 5_000,
			updatedAt: START + 5_000,
			assetId: HELD,
			unit,
			units: '149',
			sats: 1_500,
			txid: null,
			quoteId: paid.quoteId,
			paymentHash: paid.paymentHash,
			feeUnits: '1',
			description: 'Lunch'
		};
		expect(await page(wallet)).to.deep.equal({
			rows: [sending, receiving],
			next: null,
			now: START + 5_000
		});

		// Each is changed where it stands, whichever began later.
		wallet.clock.ms += 5_000;
		payIn(wallet, asked, 25n);
		const { rows, now } = await page(wallet);
		expect(now).to.equal(START + 10_000);
		expect(rows).to.deep.equal([
			sending,
			{ ...receiving, phase: 'paid', updatedAt: START + 10_000 }
		]);
		wallet.clock.ms += 5_000;
		end(wallet, paid.proof);
		const next = await restarted(wallet);
		const ended = [
			{ ...sending, phase: 'paid', updatedAt: START + 15_000 },
			rows[1]
		];
		expect((await page(next)).rows).to.deep.equal(ended);
		// What the module notes beside a row does not change it.
		next.clock.ms += 2 * DAY;
		const later = await restarted(next);
		await later.until(
			async () => allRows(later.rows)[keyOf(1)].includes('"over":true'),
			'the end of the invoice'
		);
		expect((await page(later)).rows).to.deep.equal(ended);
	});

	it('writes a row down only when it says something else', async () => {
		const wallet = await up();
		await receive(wallet);
		await send(wallet, 0x41);
		await page(wallet);
		const { commits } = wallet.life;
		wallet.clock.ms += 5_000;
		await page(wallet);
		await page(wallet);
		expect(wallet.life.commits).to.equal(commits);
	});

	it('says a change only once it is on disk, and tries again at the next look', async () => {
		const rows = newRows();
		const wallet = await up(rows);
		const { paymentHash, proof } = await send(wallet, 0x41);
		const now = (): Promise<AssetExtensionSend> =>
			wallet.get(`/send?paymentHash=${paymentHash}`);
		const { saveMetadata } = rows;
		rows.saveMetadata = (key, value): void => {
			if (key.includes(KEY)) throw new Error('the disk is full');
			saveMetadata.call(rows, key, value);
		};
		end(wallet, proof);
		expect(await now()).to.include({ phase: 'sending' });
		rows.saveMetadata = saveMetadata;
		expect(await now()).to.include({ phase: 'paid' });
	});

	it('has a switch as its writer left it, between the acts it began between', async () => {
		const rows = newRows();
		write(rows, 1, switched(1));
		write(
			rows,
			2,
			switched(2, {
				phase: 'returned',
				assetId: null,
				units: null,
				sats: null,
				txid: null,
				feeSats: null
			})
		);
		const wallet = await up(rows);
		const asked = await receive(wallet);
		const { rows: all } = await page(wallet);
		expect(ids(all)).to.deep.equal([asked.quoteId, id(2), id(1)]);
		// Rows of a version that wrote neither what the channel held before, nor
		// where the fee came from, nor its rate, nor how long a reason had stood.
		expect(all[2]).to.deep.equal({
			...switched(1),
			from: 'bitcoin',
			feeFromBalanceSats: null,
			satPerVbyte: null,
			since: null,
			unit: unnamed(HELD)
		});
		// Nor the asset of one that came to nothing.
		expect(all[1]).to.deep.include({
			phase: 'returned',
			assetId: HELD,
			unit: unnamed(HELD)
		});
	});

	it('gives as many rows as asked for, a hundred at most', async () => {
		const rows = newRows();
		for (let n = 1; n <= 101; n++) write(rows, n);
		const booted = await attached(rows);
		const first = await page(booted);
		expect(first.rows).to.have.length(100);
		expect(first.rows[0].id).to.equal(id(101));
		expect(first.next).to.be.a('string');
		const last = await page(booted, `&before=${first.next}`);
		expect(ids(last.rows)).to.deep.equal([id(1)]);
		expect(last.next).to.equal(null);
		// A page that ends with the last row says so.
		expect((await page(booted, '&limit=100&before=101')).next).to.equal(null);
		expect((await page(booted, '&limit=1')).rows).to.have.length(1);
		for (const query of [
			'limit=0',
			'limit=101',
			'limit=-1',
			'limit=1.5',
			'limit=x',
			'limit=',
			'before=',
			'before=0',
			'before=-1',
			'before=1.5',
			'before=x',
			`before=${'9'.repeat(40)}`
		]) {
			const refused = await booted.refused(`/history?unit=${HELD}&${query}`);
			expect(refused, query).to.include({
				code: 'INVALID_PARAMS',
				status: 400
			});
			expect(refused.message).to.include(query.split('=')[0]);
		}
	});

	it('is empty before the first act', async () => {
		expect(await page(await attached(newRows()))).to.deep.equal({
			rows: [],
			next: null,
			now: START
		});
	});

	describe('its pages', () => {
		it('have every row that began before them once, while others begin and change', async () => {
			const wallet = await up();
			const asked: AssetExtensionReceive[] = [];
			for (let i = 0; i < 5; i++) asked.push(await receive(wallet));
			const began = asked.map(({ quoteId }) => quoteId).reverse();
			const pays = [4, 1, 3, 0, 2];
			const seen = await walk(wallet, 2, async () => {
				wallet.clock.ms += 1_000;
				// One that was seen, one that was not yet, and a new one.
				for (const index of pays.splice(0, 2)) payIn(wallet, asked[index], 25n);
				await receive(wallet);
			});
			expect(seen).to.deep.equal(began);
		});

		it('keep the order of the starts for equal times, and for a clock that goes back', async () => {
			const wallet = await up();
			const began: string[] = [];
			for (const by of [0, 0, -3_600_000, 0, 1]) {
				wallet.clock.ms += by;
				began.unshift((await receive(wallet)).quoteId);
			}
			expect(await walk(wallet, 1)).to.deep.equal(began);
			const next = await restarted(wallet);
			expect(await walk(next, 2)).to.deep.equal(began);
		});

		it('go on from a row that was dropped meanwhile', async () => {
			const rows = newRows();
			write(rows, 1, invoiced(1, 'waiting'), true);
			for (let n = 2; n <= 2_000; n++) write(rows, n);
			const wallet = await up(rows);
			const { rows: some, next } = await page(wallet, '&limit=1&before=4');
			expect(ids(some)).to.deep.equal([id(3)]);
			for (let i = 0; i < 3; i++) await receive(wallet);
			expect(kept(rows)).to.not.include(3);
			const rest = await page(wallet, `&before=${next}`);
			expect(ids(rest.rows)).to.deep.equal([id(1)]);
			expect(rest.next).to.equal(null);
		});
	});

	describe('what is kept', () => {
		it('is the newest two thousand, every act that is still open, and every switch, close and send on chain', async () => {
			const rows = newRows();
			// Open for as long as its writer says so, however old.
			write(rows, 1, invoiced(1, 'waiting'), true);
			write(rows, 2, switched(2));
			write(rows, 3, closeActOf(3));
			write(rows, 4, chainSent(4));
			for (let n = 5; n <= 2_000; n++) write(rows, n);
			const wallet = await up(rows);
			// Nothing is dropped before there are more.
			expect(kept(rows)).to.have.length(2_000);
			for (const length of [2_001, 2_002, 2_003, 2_004, 2_004]) {
				await receive(wallet);
				expect(kept(rows)).to.have.length(length);
			}
			expect(kept(rows).slice(0, 5)).to.deep.equal([1, 2, 3, 4, 6]);
			const seen = await walk(wallet, 100);
			expect(seen).to.have.length(2_004);
			expect(new Set(seen).size).to.equal(2_004);
			expect(seen.slice(-5)).to.deep.equal([id(6), id(4), id(3), id(2), id(1)]);
		});

		it('has a receive that is waiting and a payment that is out, however old', async () => {
			const wallet = await up();
			const asked = await receive(wallet);
			const paid = await send(wallet, 0x41);
			const view = viewOf(wallet.rows);
			await wallet.stop();
			for (let n = 3; n <= 2_100; n++) write(wallet.rows, n);
			const next = await restarted(wallet);
			await receive(next);
			expect(kept(wallet.rows)).to.have.length(2_002);
			expect(view.get(keyOf(3))).to.equal(null);
			for (const { paymentHash, path } of [
				{ ...asked, path: '/receive' },
				{ ...paid, path: '/send' }
			])
				expect(await next.get(`${path}?paymentHash=${paymentHash}`)).to.include(
					{ paymentHash }
				);
			// Once it has ended it is as old as it is.
			end(next, paid.proof);
			expect(
				await next.get(`/send?paymentHash=${paid.paymentHash}`)
			).to.include({ phase: 'paid' });
			await receive(next);
			expect(kept(wallet.rows)).to.not.include(2);
		});

		it('is never counted again under a number that was used', async () => {
			const wallet = await up();
			for (let i = 0; i < 3; i++) await receive(wallet);
			expect(kept(wallet.rows)).to.deep.equal([1, 2, 3]);
			await receive(await restarted(wallet));
			expect(kept(wallet.rows)).to.deep.equal([1, 2, 3, 4]);
		});
	});

	describe('rows that cannot be read', () => {
		it('stop no other act, and are never taken for none: what is not found may be one of them', async () => {
			for (const text of ['not json', '{}', '[]', 'null', '{"row":{"id":5}}']) {
				const wallet = await up();
				const asked = await receive(wallet);
				viewOf(wallet.rows).set(keyOf(2), text);
				const { bolt11, paymentHash } = invoiceFor(wallet, 1_499_900n, 0x41);
				const next = await restarted(wallet);
				for (const [route, body] of [
					[`/send?paymentHash=${paymentHash}`],
					[`/receive?paymentHash=${paymentHash}`],
					['/send', { quoteId: 'ab'.repeat(32), maxUnits: '1' }],
					['/receive', { quoteId: 'ab'.repeat(32) }]
				] as [string, object?][])
					expect(await next.refused(route, body), route).to.include({
						code: 'RECORDS_UNREADABLE',
						status: 500
					});
				// What was asked for before it is found as ever.
				expect(
					await next.get(`/receive?paymentHash=${asked.paymentHash}`)
				).to.deep.equal(asked);
				expect(
					await next.post('/receive', { quoteId: asked.quoteId })
				).to.deep.equal(asked);
				// A new payment goes out, under a number that none has had.
				const quote = await next.post<{ quoteId: string; totalUnits: string }>(
					'/send/quote',
					{ assetId: HELD, request: bolt11 }
				);
				expect(
					await next.post('/send', {
						quoteId: quote.quoteId,
						maxUnits: quote.totalUnits
					})
				).to.include({ paymentHash, phase: 'sending' });
				expect((await page(next)).rows.map(({ kind }) => kind)).to.deep.equal([
					'send',
					'receive'
				]);
				expect(kept(next.rows)).to.deep.equal([1, 2, 3]);
				expect(allRows(next.rows)[keyOf(2)]).to.equal(text);
				// /info says that there is one.
				const { failing } = await next.get<{
					failing: { step: string; code: string }[];
				}>('/info');
				expect(
					failing.map(({ step, code }) => `${step} ${code}`)
				).to.include.members(['records RECORDS_UNREADABLE']);
			}
		});

		it('for a database that is away are asked for again', async () => {
			const wallet = await up();
			const asked = await receive(wallet);
			await wallet.stop();
			let away = false;
			const booted = await attached(wallet.rows, () => away);
			away = true;
			const lookup = `/receive?paymentHash=${asked.paymentHash}`;
			for (const route of [
				`/history?unit=${HELD}`,
				lookup,
				`/send?paymentHash=${asked.paymentHash}`
			])
				expect(await booted.refused(route), route).to.include({
					code: 'ASSETS_STARTING',
					status: 503
				});
			away = false;
			// Before the host has started they are answered as they were left.
			expect(await booted.get(lookup)).to.deep.equal(asked);
			expect((await page(booted)).rows).to.have.length(1);
		});
	});
});
