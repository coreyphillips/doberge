import { expect } from 'chai';
import { readdirSync, readFileSync } from 'fs';
import { createRequire } from 'module';
import path from 'path';
import { TapError, WalletErrorCode } from 'ts-tap';
import {
	ASSET_CONVERSION_REASONS,
	BeignetLightningErrorCode,
	type AssetConversionCheck,
	type AssetConversionNeeds,
	type AssetConversionReason,
	type AssetConversionStatusView
} from '../src/lightning';
import { HELD } from '../src/lightning-asset-era';
import { CONVERSION_PROPOSE_TEXTS } from '../src/lightning-conversion-propose';
import { CONVERSION_ROOM_TEXTS } from '../src/lightning-conversion-quote';
import {
	conversionReason,
	reasonOfText
} from '../src/lightning-conversion-reasons';
import {
	CONVERSION_ENGINE_TEXTS,
	CONVERSION_START_TEXTS
} from '../src/lightning-conversion-start';
import {
	CONVERSION_TERMS_TEXTS,
	conversionReserveMsat,
	conversionTermsDigest
} from '../src/lightning-conversion-terms';
import { CONVERSION_VERIFY_TEXTS } from '../src/lightning-dual-conversion';
import {
	conversionAttemptKey,
	conversionLastKey
} from '../src/lightning-dual-conversion-store';
import type {
	ConversionChannelInfo,
	IConversionStatus
} from '../src/lightning-engine';
import {
	ASSET,
	CHANNEL,
	facts,
	OTHER_ASSET,
	TXID
} from './lightning-conversion-fixture';
import {
	ATTEMPT_HEX,
	CHANNEL_ID,
	converting,
	engineContext,
	engineStarts,
	keptQuote,
	ledger,
	type Converting
} from './lightning-conversion-start-world';
import { internals } from './lightning-engine-internals';
import { quotingPeer, withAssetEngine, type Started } from './lightning-fakes';

/*
 * Why a conversion cannot start, and why one ended, over fakes on every
 * engine: this node is the quote's taker, its peer KEY the primary.
 */

/** What a call was refused with, or 'answered'. */
interface Refusal {
	code: string;
	text: string;
	reason?: unknown;
	needs?: unknown;
}
const refusal = async (
	call: () => Promise<unknown>
): Promise<Refusal | 'answered'> => {
	try {
		await call();
	} catch (error) {
		const { code, message, details } = error as TapError;
		return {
			code,
			text: message.replace(/^ERR_[A-Z_]+: /, ''),
			reason: details?.reason,
			...(details?.needs !== undefined && { needs: details.needs })
		};
	}
	return 'answered';
};

const Code = BeignetLightningErrorCode;
const R = Code.ConversionRefused;
/** `canConvert`'s refusal. */
const no = (
	reason: AssetConversionReason,
	needs?: AssetConversionNeeds
): AssetConversionCheck => ({ ok: false, reason, ...(needs && { needs }) });
/** What the fake peer answers a quote request with, in place of a price. */
const rejects = (c: Converting, message: string): void => {
	c.asked = quotingPeer(c.made, undefined, undefined, () => ({
		reject: { code: 1, message }
	}));
};
/** The node refuses each start with `text`. */
const engineRefuses = (c: Converting, text: string): void => {
	c.engine = async (): Promise<never> => {
		throw Error(text);
	};
};
/** A store's proof file of `bytes` for the units at the channel's funding. */
const historyOf = async (c: Converting, bytes: number): Promise<void> => {
	const at = TXID + ':1';
	const record = {
		assetId: ASSET.toString('hex'),
		scriptKey: '02' + '11'.repeat(32),
		name: 'channel',
		type: 0,
		amount: '600000',
		anchorOutPoint: at,
		asset: '',
		watchOnly: true
	};
	await c.made.wallet.stores.assets.putAsset(record);
	await c.made.wallet.stores.proofs.putProofFile(
		record.assetId,
		record.scriptKey,
		Buffer.alloc(bytes),
		at
	);
};
/** The same wallet's next process: a new node and service over what was stored. */
const restarted = async (c: Converting): Promise<Converting> => {
	const next = await converting({
		toAsset: !c.rows[0].auxiliary,
		ledger: false
	});
	for (const [key, value] of c.made.backend.rows)
		next.made.backend.rows.set(key, value);
	next.rows.splice(0, 1, ...c.rows);
	return next;
};
const statusOf = (c: Converting): AssetConversionStatusView | undefined =>
	c.made.service.conversionStatus(CHANNEL_ID);

describe('the reasons of a conversion', () => {
	let undo: () => void;
	const services: Started[] = [];
	beforeEach(() => {
		undo = withAssetEngine();
	});
	afterEach(() => {
		for (const made of services.splice(0)) made.service.close();
		undo();
	});
	const track = <T extends { made: Started }>(c: T): T => {
		services.push(c.made);
		return c;
	};

	it('are one fixed list', () => {
		expect(ASSET_CONVERSION_REASONS).to.deep.equal([
			'below-reserve',
			'nothing',
			'busy',
			'in-progress',
			'offline',
			'expired',
			'no-price',
			'feerate',
			'failed',
			'declined',
			'unfit',
			'not-offered',
			'proofs-too-big',
			'primary-short',
			'held',
			'records'
		]);
		expect(Object.isFrozen(ASSET_CONVERSION_REASONS)).to.equal(true);
	});

	describe('each, as a wallet meets it', () => {
		/** One way a wallet meets a reason: what `canConvert`, a quote and a start each say. */
		interface Met {
			toAsset?: false;
			ledger?: false;
			when(c: Converting): unknown;
			check: AssetConversionCheck;
			quote: Refusal | 'answered';
			/** Of a quote this wallet took before. */
			start: Refusal | 'answered';
		}
		const refused = (
			reason: AssetConversionReason,
			text: string,
			code: string = R
		): Refusal => ({ code, text, reason });
		const same = (
			reason: AssetConversionReason,
			text: string,
			code?: string
		): Pick<Met, 'check' | 'quote' | 'start'> => ({
			check: no(reason),
			quote: refused(reason, text, code),
			start: refused(reason, text, code)
		});
		const NOT_PRICED = 'the peer refused to price the asset';
		const MET: Record<AssetConversionReason, Met> = {
			// A channel this wallet opened, and has not paid over yet.
			'below-reserve': {
				when: (c) =>
					Object.assign(c.rows[0], {
						localBalanceMsat: 1_000_000_000n,
						remoteBalanceMsat: 0n
					}),
				check: no('below-reserve', { side: 'peer', satoshis: 10_000n }),
				quote: {
					...refused(
						'below-reserve',
						'Asset conversion requires both sides at their channel reserve'
					),
					needs: { side: 'peer', satoshis: 10_000n }
				},
				start: {
					...refused(
						'below-reserve',
						'Asset conversion requires both sides at their channel reserve'
					),
					needs: { side: 'peer', satoshis: 10_000n }
				}
			},
			// It keeps 14,498 sats and pays a fee: 759 at the least feerate, 3,000
			// at the one asked for.
			nothing: {
				when: (c) =>
					Object.assign(c.rows[0], {
						localBalanceMsat: 12_000_000n,
						remoteBalanceMsat: 988_000_000n
					}),
				check: no('nothing', { side: 'local', satoshis: 3_257n }),
				quote: {
					...refused('nothing', 'Asset conversion has nothing to trade'),
					needs: { side: 'local', satoshis: 5_498n }
				},
				start: {
					...refused('nothing', 'Asset conversion has nothing to trade'),
					needs: { side: 'local', satoshis: 3_257n }
				}
			},
			busy: {
				when: (c) => (c.rows[0].htlcCount = 1),
				...same('busy', 'Asset conversion requires a channel with no HTLC')
			},
			'in-progress': {
				when: (c) => (c.rows[0].conversion = { state: 'released' }),
				...same('in-progress', 'A conversion of this channel is in progress')
			},
			offline: {
				when: (c) => c.made.node.peers.splice(0),
				...same(
					'offline',
					'Asset conversion requires a connected peer',
					Code.PeerOffline
				)
			},
			expired: {
				when: (c) => (c.made.clock.now += 120n),
				check: { ok: true },
				quote: 'answered',
				start: refused(
					'expired',
					'the conversion quote is used or expired: ask for a new one',
					Code.QuoteExpired
				)
			},
			'no-price': {
				when: (c) => rejects(c, 'no-price'),
				check: { ok: true },
				quote: refused('no-price', NOT_PRICED, Code.NoQuote),
				start: 'answered'
			},
			feerate: {
				when: (c) =>
					engineRefuses(c, 'Asset conversion requires a feerate estimate'),
				check: { ok: true },
				quote: 'answered',
				start: refused(
					'feerate',
					'Asset conversion requires a feerate estimate'
				)
			},
			failed: {
				when: (c) => engineRefuses(c, 'database is locked'),
				check: { ok: true },
				quote: 'answered',
				start: refused('failed', 'database is locked')
			},
			declined: {
				when: (c) => rejects(c, 'Quote is unavailable'),
				check: { ok: true },
				quote: refused('declined', NOT_PRICED, Code.NoQuote),
				start: 'answered'
			},
			// A close has begun. The primary refuses it with no word.
			unfit: {
				when: (c) => {
					c.rows[0].state = 'SHUTTING_DOWN' as never;
					rejects(c, 'Quote is unavailable');
					engineRefuses(c, 'Asset conversion requires an open channel');
				},
				check: no('unfit'),
				quote: refused('unfit', NOT_PRICED, Code.NoQuote),
				start: refused('unfit', 'Asset conversion requires an open channel')
			},
			// A wallet made without the conversion.
			'not-offered': {
				when: (c) => {
					delete (
						c.made.service as unknown as { options: Record<string, unknown> }
					).options.conversions;
				},
				...same(
					'not-offered',
					'Asset conversion requires dualFunding.assetConversion',
					Code.Unsupported
				)
			},
			'proofs-too-big': {
				toAsset: false,
				when: (c) => historyOf(c, 4 * 1024 * 1024),
				...same(
					'proofs-too-big',
					'Asset conversion proofs would exceed the 4 MiB limit'
				)
			},
			'primary-short': {
				when: (c) => rejects(c, 'primary-short'),
				check: { ok: true },
				quote: refused('primary-short', NOT_PRICED, Code.NoQuote),
				start: 'answered'
			},
			// The block of its finished conversion left the chain.
			held: {
				toAsset: false,
				when: (c) =>
					Object.assign(c.rows[0], {
						state: 'ERRORED',
						conversion: {
							state: 'adopted',
							attempt: ATTEMPT_HEX,
							direction: 'to-asset',
							held: true
						}
					}),
				...same('held', 'A conversion of this channel is in progress')
			},
			records: {
				toAsset: false,
				ledger: false,
				when: () => undefined,
				...same(
					'records',
					"Asset conversion host ledger is not at the parent's state"
				)
			}
		};
		for (const reason of ASSET_CONVERSION_REASONS)
			it(reason, async () => {
				const met = MET[reason];
				const toAsset = met.toAsset ?? true;
				const c = track(await converting({ toAsset, ledger: met.ledger }));
				c.engine = engineStarts(c, toAsset);
				const quoteId = keptQuote(c);
				await met.when(c);
				expect(
					await c.made.service.canConvert(
						CHANNEL_ID,
						toAsset ? 'to-asset' : 'to-bitcoin'
					)
				).to.deep.equal(met.check);
				expect(
					await refusal(() =>
						c.made.service.quoteConversion({
							channelId: CHANNEL_ID,
							feeRate: 4,
							...(toAsset && { asset: ASSET })
						})
					)
				).to.deep.equal(met.quote);
				expect(
					await refusal(() =>
						c.made.service.startConversion({ channelId: CHANNEL_ID, quoteId })
					)
				).to.deep.equal(met.start);
			});
	});

	describe('of a sentence', () => {
		it('every refusal the installed engine can give a start is in the table', function () {
			const starts = internals()?.startTexts;
			if (!starts) return this.skip();
			// Its own list, and every text that begins so, which it says are its
			// refusals: read from the code it runs.
			const begins = 'Asset conversion requires ';
			const literal = new RegExp(`(['"\`])(${begins}(?:(?!\\1).)+)\\1`, 'g');
			const texts = new Set(Object.values(starts));
			let files = 0;
			const read = (directory: string): void => {
				for (const item of readdirSync(directory, { withFileTypes: true })) {
					const at = path.join(directory, item.name);
					if (item.isDirectory()) read(at);
					else if (item.name.endsWith('.js')) {
						files++;
						for (const line of readFileSync(at, 'utf8').split('\n')) {
							if (!line.includes(begins) || /^\s*(\*|\/[/*])/.test(line))
								continue;
							const found = [...line.matchAll(literal)].map((m) => m[2]);
							// One put together from parts shows as its line.
							for (const text of found.length ? found : [line.trim()])
								texts.add(text);
						}
					}
				}
			};
			read(
				path.dirname(createRequire(__filename).resolve('beignet/lightning'))
			);
			expect(files).to.be.greaterThan(50);
			expect(texts.size).to.be.greaterThan(35);
			expect(
				[...texts].filter((text) => reasonOfText(text) === undefined)
			).to.deep.equal([]);
		});

		it("every refusal of this library's own checks is in the table", () => {
			const texts = [
				CONVERSION_ENGINE_TEXTS,
				CONVERSION_TERMS_TEXTS,
				CONVERSION_VERIFY_TEXTS,
				CONVERSION_PROPOSE_TEXTS,
				CONVERSION_ROOM_TEXTS
			].flatMap((some) => Object.values<string>(some));
			expect(texts.length).to.be.greaterThan(40);
			expect(
				[...texts, HELD].filter((text) => reasonOfText(text) === undefined)
			).to.deep.equal([]);
			// Those of the call's own arguments are the app's to get right.
			const own = CONVERSION_START_TEXTS;
			for (const [code, text, reason] of [
				[Code.Unsupported, own.unsupported, 'not-offered'],
				[Code.Unsupported, own.engine, 'not-offered'],
				[Code.UnknownChannel, own.unknownChannel, 'unfit'],
				[Code.QuoteExpired, own.quote, 'expired'],
				[Code.Invalid, own.feeRate, 'feerate'],
				[Code.Invalid, own.channelId, 'failed'],
				[Code.Invalid, own.quoteId, 'failed'],
				[Code.Invalid, own.assetId, 'failed'],
				[Code.Invalid, own.asset, 'failed'],
				[Code.Invalid, own.lifetime, 'failed'],
				[Code.Invalid, own.target, 'failed'],
				// The wallet's own, at a primary that cannot pay.
				[Code.FundingInputs, 'no usable coins', 'primary-short'],
				[WalletErrorCode.FeeAboveLimit, 'the fee', 'primary-short']
			] as const)
				expect(conversionReason(new TapError(code, text)), text).to.equal(
					reason
				);
		});

		it('one that no table holds is failed, with its text as it was', async () => {
			for (const fault of [
				Error('A refusal a later engine adds'),
				'a string',
				undefined,
				new TapError(R, 'constructor')
			])
				expect(conversionReason(fault)).to.equal('failed');
			const c = track(await converting());
			engineRefuses(c, 'A refusal a later engine adds');
			expect(
				await refusal(() =>
					c.made.service.startConversion({
						channelId: CHANNEL_ID,
						quoteId: keptQuote(c)
					})
				)
			).to.deep.equal({
				code: R,
				text: 'A refusal a later engine adds',
				reason: 'failed'
			});
		});
	});

	describe("from a primary's reject", () => {
		const quote = async (c: Converting): Promise<TapError> =>
			c.made.service
				.quoteConversion({ channelId: CHANNEL_ID, asset: ASSET, feeRate: 4 })
				.then(
					() => {
						throw Error('answered');
					},
					(error: TapError) => error
				);

		it('each word of its short list is read, and any other text is data', async () => {
			for (const [message, reason] of [
				['primary-short', 'primary-short'],
				['no-price', 'no-price'],
				['live-quote', 'busy'],
				['daily-limit', 'busy'],
				['below-reserve', 'below-reserve'],
				// An earlier version's, a later version's, and what is no word.
				['Quote is unavailable', 'declined'],
				['no-units', 'declined'],
				['', 'declined'],
				['constructor', 'declined'],
				['Primary-short', 'declined'],
				['held', 'declined'],
				// One of this side's own sentences.
				['Asset conversion requires a channel with no HTLC', 'declined']
			]) {
				const c = track(await converting());
				rejects(c, message);
				const error = await quote(c);
				expect(error.code, message).to.equal(Code.NoQuote);
				expect(error.details, message).to.deep.equal({
					peerCode: 1,
					peerMessage: message,
					reason
				});
			}
		});

		it('no answer, and one that names no price, is no-price', async () => {
			const silent = track(await converting());
			silent.made.node.sendRawCustomMessage = (): void => {
				throw Error('socket lost');
			};
			expect((await quote(silent)).details).to.deep.equal({
				reason: 'no-price'
			});
			const unfilled = track(await converting());
			quotingPeer(unfilled.made);
			const error = await quote(unfilled);
			expect(error.message).to.include('the peer gave no conversion fill');
			expect(error.details).to.deep.equal({ reason: 'no-price' });
		});
	});

	describe('canConvert', () => {
		/**
		 * One state of a channel, with the refusal the node gives a start in it
		 * where this side leaves that to the node.
		 */
		interface State {
			name: string;
			toAsset?: false;
			/** `change` writes this side's ledger itself. */
			ledger?: false;
			change(c: Converting): unknown;
			node?: string;
		}
		const conversion =
			(status: IConversionStatus) =>
			(c: Converting): unknown =>
				(c.rows[0].conversion = status);
		const listed = (state: string, node: string): State[] => [
			{ name: state, change: (c) => (c.rows[0].state = state as never), node },
			{
				name: state + ' to bitcoin',
				toAsset: false,
				change: (c) => (c.rows[0].state = state as never),
				node
			}
		];
		const balances =
			(local: bigint, remote: bigint, more = {}) =>
			(c: Converting): unknown =>
				Object.assign(c.rows[0], {
					fundingSatoshis: (local + remote) / 1000n,
					localBalanceMsat: local,
					remoteBalanceMsat: remote,
					...more
				});
		const info =
			(change: Record<string, unknown>) =>
			(c: Converting): unknown =>
				Object.assign(c.infos.get(CHANNEL)!, change);
		const OPEN = 'Asset conversion requires an open channel';
		const READY = 'Asset conversion requires a funded ready channel';
		const PEER = 'Asset conversion requires a connected peer';
		const SPLICE = 'Asset conversion requires no pending splice';
		const STATES: State[] = [
			{ name: 'open', change: () => undefined },
			{ name: 'an asset channel', toAsset: false, change: () => undefined },
			{ name: 'no peer', change: (c) => c.made.node.peers.splice(0) },
			...listed('SHUTTING_DOWN', OPEN),
			...listed('NEGOTIATING_CLOSING', OPEN),
			...listed('CLOSED', OPEN),
			...listed('FORCE_CLOSED', OPEN),
			...listed('ERRORED', OPEN),
			...listed('AWAITING_TX_SIGNATURES', READY),
			...listed('AWAITING_FUNDING_CONFIRMED', READY),
			...listed('AWAITING_CHANNEL_READY', READY),
			...listed('SPLICING', SPLICE),
			...listed('AWAITING_REESTABLISH', PEER),
			...(
				[
					{ state: 'pending' },
					{ state: 'released' },
					{ state: 'funded' },
					{ state: 'stuck', held: true },
					{ state: 'adopted', held: true }
				] as IConversionStatus[]
			).map((status) => ({
				name: `conversion ${JSON.stringify(status)}`,
				change: conversion(status)
			})),
			{
				name: 'a closed channel whose conversion is still listed',
				change: (c): void => {
					conversion({ state: 'released' })(c);
					c.rows[0].state = 'FORCE_CLOSED' as never;
				}
			},
			{
				name: 'a cancelled conversion',
				change: conversion({ state: 'cancelled' }),
				node: 'Another conversion of this channel is pending'
			},
			{
				name: 'a withdrawn conversion',
				change: conversion({ state: 'withdrawn' })
			},
			{
				name: 'an HTLC',
				change: (c) => (c.rows[0].htlcCount = 1)
			},
			...(
				[{ outbox: 1 }, { undelivered: 1 }, { roundInProgress: true }] as const
			).map((change) => ({
				name: JSON.stringify(change),
				toAsset: false as const,
				change: info(change)
			})),
			{
				name: 'no units on this side',
				toAsset: false,
				ledger: false,
				change: (c) =>
					ledger(c, [{ assetId: ASSET, local: 0n, peer: 600_000n }])
			},
			{
				name: 'several issuances',
				toAsset: false,
				ledger: false,
				change: (c) =>
					ledger(c, [
						{ assetId: ASSET, local: 5n, peer: 0n },
						{ assetId: OTHER_ASSET, local: 5n, peer: 0n }
					])
			},
			{
				name: 'an asset channel of the other kind',
				toAsset: false,
				change: (c): void => {
					Object.assign(c.infos.get(CHANNEL)!, { kind: 'overlay' });
					c.host.conversionLedger = (): never => ({ seed: 0n }) as never;
				}
			},
			{
				name: 'proofs that are too big',
				toAsset: false,
				change: (c) => historyOf(c, 4 * 1024 * 1024)
			},
			// The opener's reserve at 1,000,000 sats: 10,000, and 904 for the
			// commitment at 253 sat/kw and its anchors.
			{
				name: 'this side 1 msat below its reserve',
				toAsset: false,
				change: balances(10_903_999n, 989_096_001n)
			},
			{
				name: 'this side at its reserve',
				toAsset: false,
				change: balances(10_904_000n, 989_096_000n)
			},
			{
				name: 'the peer 1 msat below its reserve',
				change: balances(990_000_001n, 9_999_999n)
			},
			{
				name: 'the peer at its reserve',
				change: balances(990_000_000n, 10_000_000n)
			},
			{
				name: 'the peer as the opener below its reserve',
				change: balances(989_500_000n, 10_500_000n, { isOpener: false })
			},
			{
				name: 'both sides short',
				change: balances(1_000_000n, 500_000n)
			},
			{
				name: 'more missing than the other side can spare',
				toAsset: false,
				change: balances(1_300_000n, 600_000n)
			},
			{
				name: 'this side 1 msat short of what it must keep and pay',
				change: balances(15_256_999n, 984_743_001n)
			},
			// At the least feerate, and with a satoshi to convert.
			{
				name: 'this side with a unit more than it must keep and pay',
				change: balances(15_258_000n, 984_742_000n)
			}
		];
		/** What the states above that are refused say, by name. */
		const SAID: Record<string, Partial<Refusal>> = {
			'no peer': { reason: 'offline' },
			SHUTTING_DOWN: { reason: 'unfit' },
			NEGOTIATING_CLOSING: { reason: 'unfit' },
			CLOSED: { reason: 'unfit' },
			FORCE_CLOSED: { reason: 'unfit' },
			ERRORED: { reason: 'unfit' },
			AWAITING_TX_SIGNATURES: { reason: 'busy' },
			AWAITING_FUNDING_CONFIRMED: { reason: 'busy' },
			AWAITING_CHANNEL_READY: { reason: 'busy' },
			SPLICING: { reason: 'busy' },
			AWAITING_REESTABLISH: { reason: 'offline' },
			'conversion {"state":"pending"}': { reason: 'in-progress' },
			'conversion {"state":"released"}': { reason: 'in-progress' },
			'conversion {"state":"funded"}': { reason: 'in-progress' },
			'conversion {"state":"stuck","held":true}': { reason: 'held' },
			'conversion {"state":"adopted","held":true}': { reason: 'held' },
			'a closed channel whose conversion is still listed': { reason: 'unfit' },
			'a cancelled conversion': { reason: 'in-progress' },
			'an HTLC': { reason: 'busy' },
			'{"outbox":1}': { reason: 'busy' },
			'{"undelivered":1}': { reason: 'busy' },
			'{"roundInProgress":true}': { reason: 'busy' },
			'no units on this side': { reason: 'nothing' },
			'several issuances': { reason: 'unfit' },
			'an asset channel of the other kind': { reason: 'unfit' },
			'proofs that are too big': { reason: 'proofs-too-big' },
			'this side 1 msat below its reserve': {
				reason: 'below-reserve',
				needs: { side: 'local', satoshis: 1n }
			},
			'the peer 1 msat below its reserve': {
				reason: 'below-reserve',
				needs: { side: 'peer', satoshis: 1n }
			},
			'the peer as the opener below its reserve': {
				reason: 'below-reserve',
				needs: { side: 'peer', satoshis: 404n }
			},
			'both sides short': { reason: 'unfit' },
			'more missing than the other side can spare': { reason: 'unfit' },
			'this side 1 msat short of what it must keep and pay': {
				reason: 'nothing',
				needs: { side: 'local', satoshis: 1n }
			}
		};
		for (const state of STATES)
			it(`says what a start is told: ${state.name}`, async () => {
				const toAsset = state.toAsset ?? true;
				const c = track(await converting({ toAsset, ledger: state.ledger }));
				const quoteId = keptQuote(c, { feeratePerKw: 253 });
				await state.change(c);
				const before = new Map(c.made.backend.rows);
				const reserved = c.made.wallet.stores.assets.reserveAssets;
				c.made.wallet.stores.assets.reserveAssets =
					async (): Promise<never> => {
						throw Error('reserved');
					};
				const said = SAID[state.name.replace(/ to bitcoin$/, '')];
				const checks = [
					await c.made.service.canConvert(
						CHANNEL_ID,
						toAsset ? 'to-asset' : 'to-bitcoin'
					),
					...(toAsset
						? [await c.made.service.canConvert(CHANNEL_ID, ASSET)]
						: [])
				];
				for (const check of checks)
					expect(check).to.deep.equal(
						said ? { ok: false, ...said } : { ok: true }
					);
				// It asked nobody and left no trace.
				c.made.wallet.stores.assets.reserveAssets = reserved;
				expect(c.made.backend.rows).to.deep.equal(before);
				expect(c.asked).to.deep.equal([]);
				expect(c.starts).to.deep.equal([]);
				// The start itself, over a node that refuses as the engine does.
				if (state.node) engineRefuses(c, state.node);
				else c.engine = engineStarts(c, toAsset, { facts: parentOf(c) });
				const told = await refusal(() =>
					c.made.service.startConversion({ channelId: CHANNEL_ID, quoteId })
				);
				expect(c.starts, 'reached the node').to.have.length(
					said && !state.node ? 0 : 1
				);
				if (!said) return expect(told).to.equal('answered');
				const { reason, needs } = told as Refusal;
				expect({ reason, ...(needs !== undefined && { needs }) }).to.deep.equal(
					said
				);
				return undefined;
			});

		it('of the asset the channel holds says there is nothing to convert, and of another that this channel does not fit', async () => {
			const asset = track(await converting({ toAsset: false }));
			const can = (
				c: Converting,
				target: Parameters<Started['service']['canConvert']>[1]
			): Promise<AssetConversionCheck> =>
				c.made.service.canConvert(CHANNEL_ID, target);
			expect(await can(asset, ASSET)).to.deep.equal(no('nothing'));
			expect(await can(asset, 'to-asset')).to.deep.equal(no('nothing'));
			expect(await can(asset, OTHER_ASSET)).to.deep.equal(no('unfit'));
			const plain = track(await converting());
			expect(await can(plain, 'to-bitcoin')).to.deep.equal(no('nothing'));
			const unread = track(await converting({ toAsset: false, ledger: false }));
			expect(await can(unread, OTHER_ASSET)).to.deep.equal(no('records'));
		});

		it('of a channel the node does not list, and of an ordinary one, says unfit, and refuses bad arguments', async () => {
			const c = track(await converting());
			const service = c.made.service;
			expect(
				await service.canConvert(Buffer.alloc(32, 9), ASSET)
			).to.deep.equal(no('unfit'));
			(c.made.node as unknown as Record<string, unknown>).getRawChannel =
				(): unknown => ({});
			expect(await service.canConvert(CHANNEL_ID, ASSET)).to.deep.equal(
				no('unfit')
			);
			for (const [id, target, text] of [
				[
					Buffer.alloc(31),
					ASSET,
					'a conversion names its channel by a 32-byte ID'
				],
				[
					CHANNEL_ID,
					Buffer.alloc(31),
					'a conversion goes to-asset, to-bitcoin, or to an asset ID of 32 bytes'
				],
				[
					CHANNEL_ID,
					'to-plain',
					'a conversion goes to-asset, to-bitcoin, or to an asset ID of 32 bytes'
				]
			] as const)
				expect(
					await refusal(() => service.canConvert(id, target as never))
				).to.deep.include({ code: Code.Invalid, text });
			service.close();
			expect(
				await refusal(() => service.canConvert(CHANNEL_ID, ASSET))
			).to.deep.include({ code: Code.NotReady });
		});

		it('passes on a fault that is no refusal', async () => {
			const c = track(await converting({ toAsset: false }));
			c.host.conversionLedger = (): never => {
				throw Error('disk');
			};
			let fault: unknown;
			try {
				await c.made.service.canConvert(CHANNEL_ID, 'to-bitcoin');
			} catch (error) {
				fault = error;
			}
			expect((fault as Error)?.message).to.equal('disk');
		});

		it("counts each side's reserve as the engine does, at either end of the channel", function () {
			const check = internals()?.reserves?.validateFinalSpliceReserves;
			if (!check) return this.skip();
			for (const capacity of [
				3_000n,
				54_599n,
				54_600n,
				54_700n,
				1_000_000n,
				16_777_215n
			])
				for (const feeratePerKw of [253, 1_000, 5_001])
					for (const [openerDust, acceptorDust] of [
						[354, 354],
						[354, 700],
						[700, 354]
					]) {
						const at = `${capacity} ${feeratePerKw} ${openerDust} ${acceptorDust}`;
						const parent = {
							dustLimitSats: {
								opener: String(openerDust),
								acceptor: String(acceptorDust)
							},
							commitmentFeeratePerKw: feeratePerKw
						};
						/** Whether both engines take the balances. */
						const passes = (opener: bigint, acceptor: bigint): boolean =>
							[true, false].every((localIsOpener) => {
								try {
									check(
										capacity,
										{
											localDustLimitSatoshis: localIsOpener
												? openerDust
												: acceptorDust,
											remoteDustLimitSatoshis: localIsOpener
												? acceptorDust
												: openerDust,
											commitmentFeeratePerKw: feeratePerKw
										},
										{
											localBalanceMsat: localIsOpener ? opener : acceptor,
											remoteBalanceMsat: localIsOpener ? acceptor : opener
										},
										[],
										localIsOpener,
										[true, true]
									);
									return true;
								} catch {
									return false;
								}
							});
						const opener = conversionReserveMsat(true, capacity, facts(parent));
						const acceptor = conversionReserveMsat(
							false,
							capacity,
							facts(parent)
						);
						expect(passes(opener, acceptor), at).to.equal(true);
						expect(passes(opener - 1n, acceptor), at).to.equal(false);
						expect(passes(opener, acceptor - 1n), at).to.equal(false);
					}
			return undefined;
		});
	});

	describe('of an attempt that ended', () => {
		/** A start this side agreed to, which the node then ends with `text`. */
		const ended = async (
			c: Converting,
			text: string,
			before?: (c: Converting) => unknown
		): Promise<void> => {
			c.engine = engineStarts(c, true);
			await c.made.service.startConversion({
				channelId: CHANNEL_ID,
				quoteId: keptQuote(c)
			});
			await before?.(c);
			await c.host.abandonConversion(engineContext(true), text);
		};
		const lastRow = (c: Converting): string | undefined =>
			c.made.store.transaction((tx) => tx.get(conversionLastKey(CHANNEL)));

		it('is what this side knows of it, never what the text says', async () => {
			// A sentence of this side's own, from the peer.
			const text = 'Asset conversion requires a channel with no HTLC';
			for (const [reason, before] of [
				['declined', undefined],
				['offline', (c: Converting): unknown => c.made.node.peers.splice(0)],
				[
					'unfit',
					(c: Converting): unknown =>
						(c.rows[0].state = 'SHUTTING_DOWN' as never)
				],
				// This side's own member refused a step of it.
				[
					'failed',
					(c: Converting): unknown =>
						c.host
							.proposeConversion(engineContext(true), {} as never)
							.catch(() => undefined)
				],
				// It refused a step of another attempt, whose end never came.
				[
					'declined',
					(c: Converting): unknown =>
						c.host
							.proposeConversion(
								{ ...engineContext(true), attempt: Buffer.alloc(32, 0xb2) },
								{} as never
							)
							.catch(() => undefined)
				]
			] as const) {
				const c = track(await converting());
				await ended(c, text, before);
				const status = statusOf(c);
				expect(status?.reasonCode, reason).to.equal(reason);
				expect(status?.reason).to.equal(text);
			}
		});

		it('is kept, and says the same after a restart, until the next one is agreed', async () => {
			const first = track(await converting());
			await ended(first, "the peer's own words");
			const view = statusOf(first)!;
			// The engine names an attempt that ended early no more.
			expect(first.rows[0].conversion).to.equal(undefined);
			expect(view).to.deep.equal({
				channelId: CHANNEL_ID,
				state: 'withdrawn',
				attempt: Buffer.from(ATTEMPT_HEX, 'hex'),
				direction: 'to-asset',
				reason: "the peer's own words",
				reasonCode: 'declined',
				traded: 'nothing',
				engine: {
					state: 'withdrawn',
					attempt: ATTEMPT_HEX,
					direction: 'to-asset',
					giver: 'acceptor',
					isInitiator: true,
					reason: "the peer's own words"
				},
				host: {
					state: 'abandoned',
					role: 'taker',
					quoteId: view.host!.quoteId,
					reason: "the peer's own words"
				}
			});
			const next = track(await restarted(first));
			expect(statusOf(next)).to.deep.equal(view);
			// Its attempt record is pruned in time; the last one stays.
			next.made.store.transaction((tx) =>
				tx.remove(conversionAttemptKey(ATTEMPT_HEX))
			);
			expect(statusOf(next)).to.deep.equal(view);
			// A start this side refuses itself says so to its caller. The engine
			// remembers one it withdrew, and shows it until it forgets.
			next.rows[0].conversion = {
				state: 'withdrawn',
				attempt: 'b2'.repeat(32),
				direction: 'to-asset'
			};
			expect(statusOf(next)?.attempt).to.deep.equal(Buffer.alloc(32, 0xb2));
			delete next.rows[0].conversion;
			expect(statusOf(next)).to.deep.equal(view);
			// The next one this side agrees to takes its place.
			const again = 'c3'.repeat(32);
			const ctx = {
				...engineContext(true),
				attempt: Buffer.from(again, 'hex')
			};
			const { attempt: _attempt, ...start } = ctx;
			const terms = await next.host.conversionTerms(start, {
				reference: keptQuote(next, { seed: 0x52 })
			});
			expect(
				await next.host.verifyConversionTerms(
					ctx,
					terms,
					conversionTermsDigest(JSON.stringify(terms))
				)
			).to.equal(true);
			expect(lastRow(next)).to.equal(undefined);
			next.rows[0].conversion = {
				state: 'pending',
				attempt: again,
				direction: 'to-asset'
			};
			const running = statusOf(next)!;
			expect(running.state).to.equal('pending');
			expect(running).to.not.have.any.keys('reasonCode', 'traded', 'reason');
		});

		it('is failed for one a restart ended', async () => {
			const c = track(await converting());
			c.engine = engineStarts(c, true);
			await c.made.service.startConversion({
				channelId: CHANNEL_ID,
				quoteId: keptQuote(c)
			});
			const next = track(await restarted(c));
			next.host.bound();
			await next.host.attach(next.made.wallet);
			expect(statusOf(next)).to.deep.include({
				state: 'withdrawn',
				reasonCode: 'failed',
				traded: 'nothing'
			});
			// Told by the engine before it bound a node: a restart's too.
			const early = track(await restarted(c));
			early.host.link({
				quotes: early.payments.quotes,
				node: () => undefined
			});
			await early.host.abandonConversion(engineContext(true), 'aborted');
			expect(statusOf(early)?.reasonCode).to.equal('failed');
		});

		it('is absent for one an earlier version ended, which reads as before', async () => {
			const c = track(await converting());
			await ended(c, 'aborted');
			const { reasonCode, ...earlier } = JSON.parse(lastRow(c)!);
			expect(reasonCode).to.equal('declined');
			c.made.store.transaction((tx) => {
				tx.remove(conversionLastKey(CHANNEL));
				tx.put(conversionAttemptKey(ATTEMPT_HEX), JSON.stringify(earlier));
			});
			// Once the engine has forgotten it there is none, as before.
			expect(statusOf(c)).to.equal(undefined);
			c.rows[0].conversion = {
				state: 'withdrawn',
				attempt: ATTEMPT_HEX,
				direction: 'to-asset',
				reason: 'aborted'
			};
			const view = statusOf(c)!;
			expect(view).to.not.have.property('reasonCode');
			expect(view.host).to.deep.equal({
				state: 'abandoned',
				role: 'taker',
				quoteId: view.host!.quoteId,
				reason: 'aborted'
			});
			// A word a later version wrote is not passed on.
			c.made.store.transaction((tx) =>
				tx.put(
					conversionAttemptKey(ATTEMPT_HEX),
					JSON.stringify({ ...earlier, reasonCode: 'a-later-word' })
				)
			);
			expect(statusOf(c)).to.deep.equal(view);
		});

		it('is not told of an attempt while a newer one runs, and a row that does not read is said and left out', async () => {
			const c = track(await converting());
			await ended(c, 'aborted');
			for (const status of [
				{ state: 'pending', attempt: 'd4'.repeat(32) },
				{ state: 'cancelled', attempt: 'd4'.repeat(32) },
				{ state: 'unreadable' }
			] as IConversionStatus[]) {
				c.rows[0].conversion = status;
				expect(statusOf(c)?.state).to.equal(status.state);
			}
			expect(c.made.errors).to.deep.equal([]);
			// One the engine still names that is older, and over.
			c.rows[0].conversion = {
				state: 'adopted',
				attempt: 'd4'.repeat(32),
				direction: 'to-plain'
			};
			expect(statusOf(c)?.attempt?.toString('hex')).to.equal(ATTEMPT_HEX);
			c.made.store.transaction((tx) =>
				tx.put(conversionLastKey(CHANNEL), '{"version":1}')
			);
			expect(statusOf(c)?.state).to.equal('adopted');
			expect(c.made.errors.map((e) => (e as Error).message)).to.deep.equal([
				'Unreadable asset conversion record'
			]);
		});
	});

	describe('what became of a conversion, in every state', () => {
		it('says nothing or everything where that is known, and else nothing at all', async () => {
			const c = track(await converting());
			const status = (
				conversion: IConversionStatus,
				state = 'NORMAL'
			): Partial<AssetConversionStatusView> => {
				c.rows[0].conversion = {
					attempt: ATTEMPT_HEX,
					direction: 'to-asset',
					...conversion
				};
				c.rows[0].state = state as never;
				const { traded, close, hold, reasonCode } = statusOf(c)!;
				return JSON.parse(
					JSON.stringify({ traded, close, hold, reasonCode })
				) as Partial<AssetConversionStatusView>;
			};
			for (const [conversion, state, said] of [
				[{ state: 'pending' }, 'NORMAL', {}],
				[{ state: 'released' }, 'NORMAL', {}],
				[{ state: 'funded' }, 'NORMAL', {}],
				[{ state: 'cancelled' }, 'NORMAL', {}],
				[{ state: 'adopted' }, 'NORMAL', { traded: 'everything' }],
				[{ state: 'adopted' }, 'CLOSED', { traded: 'everything' }],
				[{ state: 'withdrawn' }, 'NORMAL', { traded: 'nothing' }],
				[
					{ state: 'reverted' },
					'NORMAL',
					{ traded: 'nothing', reasonCode: 'failed' }
				],
				// It confirmed after all: which side stands is not known yet.
				[
					{ state: 'reverted', revertedConfirmed: true, held: true },
					'ERRORED',
					{ hold: 'late', reasonCode: 'failed' }
				],
				[
					{ state: 'stuck', held: true },
					'ERRORED',
					{ traded: 'nothing', hold: 'stuck', reasonCode: 'held' }
				],
				[
					{ state: 'adopted', held: true },
					'ERRORED',
					{ hold: 'reorganization' }
				],
				[{ state: 'funded', held: true }, 'ERRORED', { hold: 'refused' }],
				[{ state: 'released', held: true }, 'ERRORED', { hold: 'refused' }],
				[
					{ state: 'withdrawn', held: true },
					'ERRORED',
					{ traded: 'nothing', hold: 'late' }
				],
				// The channel closed as it was before.
				[
					{ state: 'parent-closed' },
					'CLOSED',
					{ traded: 'nothing', close: 'bitcoin', reasonCode: 'unfit' }
				],
				// It closed, and which side the chain took is not deep yet.
				[{ state: 'released' }, 'FORCE_CLOSED', { close: 'open' }],
				[{ state: 'funded' }, 'CLOSED', { close: 'open' }],
				[{ state: 'cancelled' }, 'FORCE_CLOSED', { close: 'open' }],
				[{ state: 'unreadable' }, 'NORMAL', {}]
			] as [IConversionStatus, string, object][])
				expect(
					status(conversion, state),
					`${JSON.stringify(conversion)} ${state}`
				).to.deep.equal(said);
		});

		it('to bitcoin, says a close is over once the units are back', async () => {
			const c = track(await converting({ toAsset: false }));
			c.rows[0].state = 'FORCE_CLOSED' as never;
			c.rows[0].conversion = {
				state: 'parent-closed',
				attempt: ATTEMPT_HEX,
				direction: 'to-plain'
			};
			expect(statusOf(c)).to.deep.include({ traded: 'nothing', close: 'open' });
			c.infos.get(CHANNEL)!.closeRecovered = true;
			expect(statusOf(c)).to.deep.include({
				traded: 'nothing',
				close: 'asset'
			});
		});
	});
});

/** The parent's facts as the engine reads them from the channel the listing shows. */
const parentOf = (
	c: Converting
): NonNullable<Parameters<typeof engineStarts>[2]>['facts'] => {
	const row = c.rows[0] as ConversionChannelInfo;
	const local = String(row.localBalanceMsat);
	const remote = String(row.remoteBalanceMsat);
	return {
		parentValueSats: String(row.fundingSatoshis),
		balanceMsat: { opener: local, acceptor: remote }
	};
};
