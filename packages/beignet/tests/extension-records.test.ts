import { expect } from 'chai';
import { lightning, rfq, store, TapError, tapgarden } from 'doberge';
import { BeignetErrorCode } from '../src';
import { ASSET_EXTENSION_CODES } from '../src/extension';
import {
	AssetRefusal,
	closeCodeFor,
	codeFor,
	isFenced,
	isNotYet,
	loggable,
	SWITCH_CODES,
	switchCodeFor,
	type AssetExtensionCode
} from '../src/extension-codes';
import { checkOptions } from '../src/extension-options';
import { assetBackend, refuseOlderRows } from '../src/extension-rows';
import {
	ASSET_CONVERSION_REASONS,
	ASSET_PAYMENT_REFUSALS,
	BeignetLightningErrorCode
} from '../src/lightning';
import {
	allRows,
	extensionRefusal,
	newRows,
	newSqliteRows,
	viewOf,
	type Rows
} from './extension-harness';

describe('the codes of @doberge/beignet/extension', () => {
	const codes = Object.entries(ASSET_EXTENSION_CODES);

	it('are refusals the engine reads, each with a status and one plain sentence', () => {
		for (const [code, { status, message }] of codes) {
			const refusal = new AssetRefusal(code as AssetExtensionCode);
			expect(extensionRefusal(refusal), code).to.include({
				code,
				// The engine answers another status than it knows as 400.
				status,
				message
			});
			expect(message, code).to.match(/^[A-Z][^.]*\.$/);
			expect([...message].every((c) => c >= ' ' && c <= '~')).to.equal(true);
			expect(message.length, code).to.be.lessThan(120);
		}
		expect(new Set(codes.map(([, { message }]) => message)).size).to.equal(
			codes.length
		);
	});

	it('say more where a refusal has more to say', () => {
		const refusal = new AssetRefusal('NETWORK_UNSUPPORTED', 'testnet', {
			network: 'testnet'
		});
		expect(refusal.message).to.equal(
			'The assets do not run on this network: testnet.'
		);
		expect(refusal.details).to.deep.equal({ network: 'testnet' });
	});

	const E = BeignetLightningErrorCode;
	/** What a receive and a send can be refused with, in the words of the module. */
	const PAYING = [
		[E.Unsupported, 'ENGINE_UNSUPPORTED'],
		[E.NotReady, 'ASSETS_STARTING'],
		[E.PeerOffline, 'PEER_UNREACHABLE'],
		[E.Timeout, 'PEER_UNREACHABLE'],
		[E.ChannelSettling, 'CHANNEL_SETTLING'],
		[E.UnknownChannel, 'NO_CHANNEL'],
		[E.OldChannel, 'NO_CHANNEL'],
		[E.NoQuote, 'PEER_GAVE_NO_PRICE'],
		[E.QuoteExpired, 'QUOTE_EXPIRED'],
		[E.PriceBound, 'QUOTE_CHANGED'],
		[E.RateTooCoarse, 'RATE_TOO_COARSE'],
		[E.PaymentUnsupported, 'PAYMENT_NOT_SENT'],
		[E.HtlcNotAdmitted, 'PAYMENT_NOT_ADMITTED'],
		[E.OutcomesUndelivered, 'OUTCOMES_UNDELIVERED'],
		[E.HtlcLimit, 'CHANNEL_PAYMENTS_FULL'],
		[E.SpendingLimit, 'SPENDING_LIMIT'],
		[E.ServiceDraining, 'SERVICE_DRAINING'],
		[E.InsufficientOutbound, 'INSUFFICIENT_OUTBOUND'],
		[E.InsufficientInbound, 'INSUFFICIENT_INBOUND'],
		[E.CarrierUnfunded, 'CHANNEL_BITCOIN_SHORT'],
		[E.PeerCarrierUnfunded, 'PEER_CHANNEL_BITCOIN_SHORT'],
		[E.BadInvoice, 'BAD_INVOICE'],
		[E.InvoiceExpired, 'INVOICE_EXPIRED'],
		[E.AmountRequired, 'AMOUNT_REQUIRED'],
		[E.AlreadyPaid, 'ALREADY_PAID'],
		[E.Payment, 'PAYMENT_NOT_SENT']
	] as const;
	/** What neither a receive nor a send is refused with. */
	const ELSEWHERE: readonly BeignetLightningErrorCode[] = [
		// The module's own mistake, or a page of the primary's that does not
		// read. What a caller got wrong is INVALID_PARAMS before the host is
		// asked.
		E.Invalid,
		// The payment is on record: its row is answered, and nothing refused.
		E.RecordsUnconfirmed,
		// Of opening a channel, closing one, switching one, bringing units
		// home, and an import of another wallet's.
		E.SpliceParentObservation,
		E.PeerUnsupported,
		E.FundingRejected,
		E.Cancelled,
		E.FeeBound,
		E.ConversionRefused,
		E.FeePolicyRefused,
		E.ModeUnavailable,
		E.FundingInputs,
		E.ChannelAssets,
		E.GroupProof,
		E.UpstreamImportState,
		E.UpstreamImportHistory,
		E.UpstreamImportCommitment,
		E.Channel,
		E.Funding,
		E.Recovery,
		E.Close,
		E.CloseUnknown
	];

	it('stand for what the host refuses with, and one for all the rest', () => {
		for (const [code, expected] of [
			...PAYING,
			// Eight asks of the peer wait for its answer already.
			[lightning.LightningErrorCode.TooManyRequests, 'PEER_UNREACHABLE']
		] as const)
			expect(codeFor(new TapError(code, 'x')), code).to.equal(expected);
		for (const code of ELSEWHERE)
			expect(codeFor(new TapError(code, 'x')), code).to.equal('WALLET_ERROR');
		expect(codeFor(new AssetRefusal('NO_PRIMARY'))).to.equal('NO_PRIMARY');
		for (const error of [new Error('NO_PRIMARY'), 'NO_PRIMARY', undefined])
			expect(codeFor(error)).to.equal('WALLET_ERROR');
		// A daemon that restores its database is back in a moment.
		expect(
			codeFor(
				new Error('x', { cause: new Error('database is being replaced') })
			)
		).to.equal('ASSETS_STARTING');
	});

	it('stand for every reason the host gives for a switch, also for one that is new', () => {
		// A reason that is missing here needs a code of the module.
		expect(Object.keys(SWITCH_CODES).sort()).to.deep.equal(
			[...ASSET_CONVERSION_REASONS].sort()
		);
		const refused = (
			code: BeignetLightningErrorCode,
			reason?: string
		): string =>
			switchCodeFor(
				new TapError(code, 'x', reason ? { details: { reason } } : {})
			);
		const { ConversionRefused, NotReady, Timeout } = BeignetLightningErrorCode;
		for (const reason of ASSET_CONVERSION_REASONS) {
			expect(ASSET_EXTENSION_CODES).to.have.property(SWITCH_CODES[reason]);
			expect(refused(ConversionRefused, reason)).to.equal(SWITCH_CODES[reason]);
		}
		// What an app goes by.
		expect(SWITCH_CODES).to.include({
			nothing: 'SWITCH_NOTHING',
			'fee-short': 'SWITCH_FEE_SHORT',
			busy: 'SWITCH_BUSY',
			changed: 'SWITCH_CHANGED',
			'peer-outdated': 'PRIMARY_OUTDATED',
			outdated: 'WALLET_OUTDATED'
		});
		// That it failed says less than most codes of the host do.
		expect(refused(Timeout, 'failed')).to.equal('PEER_UNREACHABLE');
		expect(refused(Timeout, 'busy')).to.equal('SWITCH_BUSY');
		expect(refused(NotReady)).to.equal('ASSETS_STARTING');
		for (const reason of ['a later one', undefined])
			expect(refused(ConversionRefused, reason)).to.equal('WALLET_ERROR');
	});
	it('stand for what the host and the engine say of a close of both sides', () => {
		const { Channel, Close, NotReady, PeerOffline, Recovery, Unsupported } =
			BeignetLightningErrorCode;
		for (const [code, reason, expected] of [
			// This side does not do it, or came from a backup.
			[Unsupported, undefined, 'CLOSE_NOT_OFFERED'],
			[Recovery, undefined, 'CLOSE_NOT_OFFERED'],
			[Close, 'peer-outdated', 'CLOSE_NOT_OFFERED'],
			[Close, 'anchor-unfunded', 'CLOSE_FEE_SHORT'],
			[Close, 'state', 'RECORDS_UNREADABLE'],
			// No address of its own to be paid at.
			[Close, 'own-shutdown', 'WALLET_ERROR'],
			[Close, 'a later one', 'WALLET_ERROR'],
			// The engine is at something else.
			[Channel, undefined, 'CHANNEL_SETTLING'],
			[PeerOffline, undefined, 'PEER_UNREACHABLE'],
			[NotReady, undefined, 'ASSETS_STARTING']
		] as const)
			expect(
				closeCodeFor(
					new TapError(code, 'x', reason ? { details: { reason } } : {})
				),
				`${code} ${reason}`
			).to.equal(expected);
		expect(closeCodeFor(undefined)).to.equal('WALLET_ERROR');
	});

	it('go by the details where one code of the host says several things', () => {
		const noQuote = (details?: Record<string, unknown>): TapError =>
			new TapError(E.NoQuote, 'x', {
				cause: new TapError(rfq.RfqErrorCode.Constraint, 'x', { details })
			});
		for (const [error, code] of [
			[
				new TapError(E.Payment, 'x', { details: { noRoute: true } }),
				'NO_ROUTE'
			],
			[
				new TapError(E.Payment, 'x', { details: { partsNeeded: 9 } }),
				'PAYMENT_NOT_SENT'
			],
			[noQuote({ tooSmall: true }), 'RATE_TOO_COARSE'],
			// The peer's answer breaks another rule, or is a refusal of its own.
			[noQuote(), 'PEER_GAVE_NO_PRICE'],
			[
				new TapError(E.NoQuote, 'x', { details: { peerCode: 2 } }),
				'PEER_GAVE_NO_PRICE'
			],
			[
				new TapError(lightning.LightningErrorCode.InvalidAmount, 'x', {
					details: { tooSmall: true }
				}),
				'RATE_TOO_COARSE'
			]
		] as const)
			expect(codeFor(error)).to.equal(code);
	});

	it('have a place for every refusal of the host, also for one that is new', () => {
		// One that fails here needs a code of the module, or a reason why no
		// receive and no send can be refused with it.
		expect(
			[...PAYING.map(([code]) => code), ...ELSEWHERE].sort()
		).to.deep.equal(Object.values(E).sort());
		// What the host says a payment is refused with is all in the first.
		expect(
			ASSET_PAYMENT_REFUSALS.filter(
				(code) => code !== E.Invalid && !PAYING.some(([each]) => each === code)
			)
		).to.deep.equal([]);
	});
});

describe('the faults of @doberge/beignet/extension', () => {
	it('tell what is not there yet and what was taken away from what is wrong', () => {
		for (const code of [
			BeignetErrorCode.Timeout,
			tapgarden.TapgardenErrorCode.NotBuried
		]) {
			expect(isNotYet(new TapError(code, 'x'))).to.equal(true);
			// As a report of the host's carries it.
			expect(isNotYet({ code, message: 'x' })).to.equal(true);
		}
		// The chain server failed while it was waited for.
		expect(
			isNotYet(
				Object.assign(new TapError(BeignetErrorCode.Timeout, 'x'), {
					cause: new TapError(BeignetErrorCode.Chain, 'no server')
				})
			)
		).to.equal(false);
		for (const error of [new Error('x'), { message: 'x' }, undefined, null])
			expect(isNotYet(error)).to.equal(false);

		const gone = new Error('The database connection is not open');
		expect(isFenced(gone)).to.equal(true);
		expect(
			isFenced(new Error('a', { cause: new Error('b', { cause: gone }) }))
		).to.equal(true);
		expect(isFenced(new Error('the store failed'))).to.equal(false);
	});

	it('are logged without anything that looks like a secret', () => {
		const secret = '5e'.repeat(32);
		expect(loggable(new Error(`no proof ${secret} here`))).to.equal(
			'no proof ... here'
		);
		// The kinds of address with the fewest characters too.
		for (const address of [
			'1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa',
			'3P14159f73E4gFr7JterCCQh9QjiTjiZrG',
			'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'
		])
			expect(loggable(new Error(`not ${address}, no`))).to.equal('not ..., no');
		expect(loggable({ message: 'as a report' })).to.equal('as a report');
		expect(loggable('a text')).to.equal('a text');
		expect(loggable(undefined)).to.equal('undefined');
		// The codes of the library stay readable, whatever their length.
		const code = 'ERR_BEIGNET_LN_UPSTREAM_IMPORT_COMMITMENT_AND_MORE';
		expect(loggable(new Error(`${code}: no`))).to.equal(`${code}: no`);
		const odd = `a\u{0}b\u{1b}[2Jc\u{202e}d\u{2028}e\u{200b}f${' x'.repeat(400)}`;
		expect(loggable(new Error(odd))).to.match(/^a b \[2Jc d e f( x)+$/);
		expect(loggable(new Error(odd))).to.have.length(300);
	});
});

for (const [kind, open] of [
	['memory', newRows],
	['SQLite', newSqliteRows]
] as const)
	describe(`the rows of @doberge/beignet/extension, in ${kind}`, () => {
		const backends = (): {
			rows: Rows;
			backend: () => store.KeyValueBackend;
		} => {
			const rows = open();
			return { rows, backend: () => assetBackend(viewOf(rows)) };
		};

		it('hold the asset stores as the library asks of any store', async () => {
			const kept = new WeakMap<object, ReturnType<typeof backends>>();
			const results = await store.runStoreConformance({
				open: async () => {
					const made = backends();
					const set = store.keyValueStores(made.backend());
					kept.set(set, made);
					return set;
				},
				reopen: async (set) => {
					const made = kept.get(set)!;
					const again = store.keyValueStores(made.backend());
					kept.set(again, made);
					return again;
				}
			});
			expect(results).to.not.have.length(0);
		});

		it('take a key of any length, and give it back', async () => {
			const { rows, backend } = backends();
			const long = `receive/${'taprt1'.padEnd(700, 'q')}`;
			const other = `${long}2`;
			const kv = backend();
			await kv.write([
				{ key: long, value: 'line one\nline two' },
				{ key: other, value: '' },
				{ key: 'receive/short', value: 'x' }
			]);
			for (const key of Object.keys(allRows(rows)))
				expect(key.length).to.be.at.most(300);
			expect(await kv.get(long)).to.equal('line one\nline two');
			expect(await kv.get(other)).to.equal('');
			expect(await kv.get(`${long}3`)).to.equal(undefined);
			expect((await kv.keys('receive/')).sort()).to.deep.equal(
				[long, other, 'receive/short'].sort()
			);
			// Longer than the engine lists by, too.
			expect((await kv.keys(long)).sort()).to.deep.equal([long, other]);
			expect(await kv.keys('receive/taprt1x')).to.deep.equal([]);
			// The key a long one is stored under is no key of the stores'.
			expect((await kv.keys('')).sort()).to.deep.equal(
				[long, other, 'receive/short'].sort()
			);
			await kv.write([{ key: long, value: undefined }]);
			expect(await kv.get(long)).to.equal(undefined);
			expect(await kv.get(other)).to.equal('');
		});

		it('are written together or not at all', async () => {
			const { rows, backend } = backends();
			let failure: unknown;
			try {
				await backend().write([
					{ key: 'a', value: '1' },
					{ key: 'b', value: 5 as unknown as string }
				]);
			} catch (error) {
				failure = error;
			}
			expect(failure).to.be.instanceOf(Error);
			expect(allRows(rows)).to.deep.equal({});
		});

		it('are refused where the older host wrote any, all of its prefixes by name', () => {
			const rows = open();
			const view = viewOf(rows);
			for (const key of ['t/batch/1', 'ln/x', 'app/1/x', 'he', 'lx/1'])
				view.set(key, '');
			refuseOlderRows(view);
			view.set('h/chain', '');
			view.set('T/x', '');
			expect(() => refuseOlderRows(view)).to.throw(/under h\/ and T\/\.$/);
		});
	});

describe('the courier of @doberge/beignet/extension', () => {
	const address = 'universerpc://courier:10029';
	type Asked = { url: string; method: string };
	const settings = (
		fetch: (url: string, init: { method: string }) => Promise<unknown>
	): ReturnType<typeof checkOptions> =>
		checkOptions({
			role: 'wallet',
			courier: { address, endpoint: 'https://courier.test:8089' },
			fetch
		});
	const refused = async (work: () => unknown): Promise<string> => {
		try {
			await work();
		} catch (error) {
			return (error as Error).message;
		}
		return 'answered';
	};
	const locator = {
		assetId: '1a'.repeat(32),
		scriptKey:
			'02' + '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
		anchorOutPoint: `${'2b'.repeat(32)}:0`
	};
	type Courier = NonNullable<ReturnType<typeof checkOptions>['courier']>;
	const ask = (courier: ReturnType<Courier>): Promise<unknown> =>
		courier.receiveProof(locator);

	it("is the app's own, by the app's fetch, asked once", async () => {
		const asked: Asked[] = [];
		const { courier } = settings(async (url, { method }) => {
			asked.push({ url, method });
			return {
				ok: false,
				status: 503,
				json: async (): Promise<object> => ({})
			};
		});
		expect(await refused(() => ask(courier!(address)))).to.include('503');
		expect(asked).to.have.length(1);
		expect(asked[0].url).to.match(/^https:\/\/courier\.test:8089\//);
		expect(await refused(() => courier!('universerpc://other:1'))).to.include(
			'no REST endpoint configured'
		);
	});

	it('is not waited for without an end', async () => {
		const real = globalThis.setTimeout;
		globalThis.setTimeout = ((run: () => void, ms?: number) =>
			real(run, ms === 30_000 ? 5 : ms)) as typeof setTimeout;
		const silent = new Promise(() => undefined);
		try {
			for (const answer of [
				silent,
				Promise.resolve({ ok: true, status: 200, json: () => silent })
			])
				expect(
					await refused(() => ask(settings(() => answer).courier!(address)))
				).to.equal('The courier does not answer');
		} finally {
			globalThis.setTimeout = real;
		}
	});
});
