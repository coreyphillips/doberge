import { expect } from 'chai';
import { rfq } from 'doberge';
import type {
	AssetExtensionOptions,
	AssetExtensionState,
	AssetExtensionSwitch,
	AssetExtensionSwitchQuote
} from '../src/extension';
import { conversionTermsDigest } from '../src/lightning-conversion-terms';
import type { DualConversionHost } from '../src/lightning-dual-conversion';
import {
	conversionAttemptKey,
	conversionDigestKey
} from '../src/lightning-dual-conversion-store';
import type {
	IAssetConversionContext,
	IAssetConversionParentFacts,
	IConversionStartResult,
	IConversionStatus
} from '../src/lightning-engine';
import {
	asset,
	boot,
	engineFits,
	hostStore,
	plain,
	PRIMARY,
	SOME_TXID,
	unnamed,
	type Booted,
	type ChannelRow
} from './extension-harness';
import { DAY } from './extension-switch-fixture';
import {
	ASSET,
	ASSET_HEX,
	facts,
	NOMINAL,
	OTHER_ASSET,
	roomRecord,
	termsContext,
	TXID
} from './lightning-conversion-fixture';
import { quotingPeer, type Started } from './lightning-fakes';

/*
 * One whole switch each way over the real host. The peer answers its quote
 * requests at one unit for a sat, and the engine's part is a listing and what
 * its start asks the host.
 */

const ATTEMPT = 'a1'.repeat(32);
/** The transaction of the switch, as it is shown. */
const NEXT = SOME_TXID;
/** The fee at 6 sats a vbyte, one and a half times the fast estimate. */
const FEE = 4_500;
/** The channel: 600,000 sats of the wallet's, 400,000 of its primary's. */
const LISTED = {
	fundingSatoshis: 1_000_000n,
	localBalanceMsat: 600_000_000n,
	remoteBalanceMsat: 400_000_000n,
	isOpener: true,
	feeratePerKw: 253,
	htlcCount: 0,
	fundingTxid: TXID,
	fundingOutputIndex: 1
};

interface World {
	booted: Booted;
	clock: { ms: number };
	/** The quote requests the peer was sent. */
	asked: rfq.QuoteRequest[];
	/** The quotes the engine was asked to start. */
	starts: string[];
	engine: {
		/** Why it starts nothing. */
		refuses?: Error;
		/** What it reads of the channel at a start, where that has changed since the quote. */
		reads?: Partial<IAssetConversionParentFacts>;
		/** Tells the host that the one it started is over. */
		ends?(): Promise<void>;
	};
	quote(to: string): Promise<AssetExtensionSwitchQuote>;
	start(quoteId: string): Promise<AssetExtensionSwitch>;
	status(quoteId: string): Promise<AssetExtensionSwitch>;
	state(): Promise<AssetExtensionState>;
	/** Puts the engine's word on the switch in the listing, as a block does. */
	block(height: number, conversion?: Partial<IConversionStatus>): Promise<void>;
}

describe('a switch over the real host, in @doberge/beignet/extension', function () {
	this.timeout(60000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	const running: Booted[] = [];
	afterEach(async () => {
		for (const booted of running.splice(0)) await booted.stop();
	});

	const world = async (
		holds: 'bitcoin' | 'asset',
		peer: Parameters<typeof quotingPeer>[3] = (request) => ({
			rate: NOMINAL,
			fill:
				request.transferType === rfq.TransferType.ReceivePayment
					? 2_000_000n
					: 2_000_000_000n,
			...(holds === 'bitcoin' && { odd: [roomRecord(300_000n)] })
		}),
		/** The bitcoin of each side beside the units. */
		msat?: [bigint, bigint]
	): Promise<World> => {
		const clock = { ms: Date.now() };
		const booted = await boot({
			role: 'wallet',
			primaryPeer: () => PRIMARY,
			now: () => clock.ms
		} as AssetExtensionOptions);
		running.push(booted);
		const { wallet, channels, chain, node } = booted;
		wallet.feeEstimates = { ...wallet.feeEstimates, timestamp: Date.now() };
		if (holds === 'bitcoin') plain(booted, 2, LISTED);
		else
			asset(booted, 2, {
				assetId: ASSET,
				units: [500_000n, 100_000n],
				msat,
				row: {
					...LISTED,
					...(msat && {
						localBalanceMsat: msat[0],
						remoteBalanceMsat: msat[1]
					})
				}
			});
		const asked = quotingPeer(
			booted as unknown as Started,
			undefined,
			undefined,
			peer
		);
		const starts: string[] = [];
		const engine: World['engine'] = {};
		Object.assign(node, {
			startConversion: async (
				channelId: Buffer,
				{ reference }: { reference: Buffer }
			): Promise<IConversionStartResult> => {
				starts.push(reference.toString('hex'));
				if (engine.refuses) throw engine.refuses;
				const context = termsContext({
					channelId: channelId.toString('hex'),
					peer: PRIMARY,
					attempt: Buffer.from(ATTEMPT, 'hex'),
					direction: holds === 'bitcoin' ? 'to-asset' : 'to-plain',
					parent: {
						txid: TXID,
						outputIndex: 1,
						stateNumber: '1',
						type: holds === 'bitcoin' ? 'plain' : 'asset',
						channelType: '00'
					},
					facts: facts(engine.reads)
				});
				const { attempt, ...start } = context;
				const host = booted.supply()!.auxiliaryChannels
					.dualFunding as unknown as DualConversionHost;
				const terms = JSON.stringify(
					await host.conversionTerms(start, { reference })
				);
				const digest = conversionTermsDigest(terms);
				expect(
					await host.verifyConversionTerms(
						{ ...start, attempt },
						JSON.parse(terms),
						digest
					)
				).to.equal(true);
				engine.ends = (): Promise<void> =>
					host.abandonConversion(
						context as IAssetConversionContext,
						'what the peer wrote'
					);
				const { direction } = start;
				channels[0].conversion = {
					state: 'pending',
					attempt: ATTEMPT,
					direction,
					isInitiator: true
				};
				return {
					started: true,
					channelId: start.channelId,
					attempt: ATTEMPT,
					termsDigest: digest.toString('hex'),
					direction
				};
			}
		});
		await booted.until(
			async () => (await booted.get<{ ready: boolean }>('/info')).ready
		);
		return {
			booted,
			clock,
			asked,
			starts,
			engine,
			quote: (to) => booted.post('/switch/quote', { to }),
			start: (quoteId) => booted.post('/switch/start', { quoteId }),
			status: (quoteId) => booted.get(`/switch/status?id=${quoteId}`),
			state: () => booted.get('/state'),
			block: async (height, conversion): Promise<void> => {
				const row = channels[0];
				row.conversion = { ...row.conversion!, ...conversion };
				chain.height = height;
				node.emit('block:processed', height);
			}
		};
	};

	/** The rest of a switch that both sides have agreed to, to its last block. */
	const goesOn = async (
		{ booted, block, status, state }: World,
		quoteId: string,
		/** The channel as it is once the switch is done. */
		after: () => void
	): Promise<void> => {
		const until = (what: Partial<AssetExtensionSwitch>): Promise<void> =>
			booted.until(async () => {
				const row = await status(quoteId);
				return Object.entries(what).every(
					([name, value]) => row[name as keyof AssetExtensionSwitch] === value
				);
			}, JSON.stringify(what));
		booted.chain.blocks = { [NEXT]: 0 };
		await block(121, { state: 'released', candidateTxid: NEXT });
		await until({ phase: 'confirming', txid: NEXT, confirmations: 0 });
		booted.chain.blocks = { [NEXT]: 122 };
		await block(122, { state: 'funded' });
		await until({ phase: 'confirming', confirmations: 1 });
		await block(123);
		await until({ confirmations: 2 });
		expect((await state()).conversion).to.deep.equal(await status(quoteId));
		after();
		await block(124, { state: 'adopted' });
		await until({ phase: 'done', confirmations: 3 });
	};
	const phases = ({ booted }: World): unknown[] =>
		booted.events
			.filter(({ name }) => name === 'assets:switch')
			.map(({ data }) => {
				const { phase, confirmations } = data as AssetExtensionSwitch;
				return confirmations === null ? phase : [phase, confirmations];
			});
	const WHOLE = [
		'starting',
		'agreeing',
		'confirming',
		['confirming', 0],
		['confirming', 1],
		['confirming', 2],
		['done', 3]
	];

	it('runs from the quote to its last block, to an asset', async () => {
		const wallet = await world('bitcoin');
		const { booted, clock } = wallet;
		expect(await booted.get('/switch?to=bitcoin')).to.include({
			can: false,
			reason: 'SWITCH_NOTHING'
		});
		expect(await booted.get(`/switch?to=${ASSET_HEX}`)).to.include({
			can: true
		});
		const quote = await wallet.quote(ASSET_HEX);
		const { quoteId } = quote;
		expect(quote).to.deep.equal({
			quoteId,
			// All but what each side has to keep, with the fee in it.
			gives: { sats: 581_002 },
			getsAbout: { assetId: ASSET_HEX, units: '576502' },
			feeSats: FEE,
			feeFromBalanceSats: 0,
			keepsSats: 18_998,
			receiveUnits: '300000',
			expiresAt: (Math.floor(clock.ms / 1000) + 120) * 1000,
			now: clock.ms,
			warnings: []
		});
		expect(wallet.asked.map(({ id }) => id.toString('hex'))).to.deep.equal([
			quoteId
		]);
		const started = await wallet.start(quoteId);
		expect(started).to.deep.equal({
			id: quoteId,
			phase: 'agreeing',
			to: ASSET_HEX,
			gives: quote.gives,
			gets: quote.getsAbout,
			receiveUnits: '300000',
			feeSats: FEE,
			feeFromBalanceSats: 0,
			satPerVbyte: 6,
			txid: null,
			confirmations: null,
			needed: 3,
			held: false,
			reason: null,
			since: null,
			at: clock.ms,
			now: clock.ms
		});
		expect(await wallet.start(quoteId)).to.deep.equal(started);
		expect(await wallet.state()).to.deep.include({
			unit: 'bitcoin',
			conversion: started
		});
		await goesOn(wallet, quoteId, () => {
			const [{ conversion }] = booted.channels.splice(0);
			asset(booted, 2, {
				assetId: ASSET,
				units: [576_502n, 300_000n],
				row: { ...LISTED, conversion } as Partial<ChannelRow>
			});
		});
		expect(await wallet.status(quoteId)).to.deep.equal({
			...started,
			phase: 'done',
			txid: NEXT,
			confirmations: 3
		});
		const { unit, assetBalance, conversion } = await wallet.state();
		expect({ unit, conversion }).to.deep.equal({
			unit: unnamed(ASSET_HEX),
			conversion: null
		});
		expect(assetBalance).to.include({
			totalUnits: '576502',
			receivableUnits: '300000'
		});
		expect(phases(wallet)).to.deep.equal(WHOLE);
		expect(wallet.starts).to.deep.equal([quoteId]);
	});

	it('is done only once the host has taken over what the engine has', async () => {
		const wallet = await world('bitcoin');
		const { booted, block, status, state } = wallet;
		const { quoteId } = await wallet.quote(ASSET_HEX);
		await wallet.start(quoteId);
		const store = hostStore(booted.rows);
		const finalDigest = 'fd'.repeat(32);
		/** The host's word on the candidate: seen at its block, then taken over. */
		const digest = (word: 'staged' | 'confirmed'): void =>
			store.transaction((tx) =>
				tx.put(
					conversionDigestKey(finalDigest),
					JSON.stringify({
						version: 1,
						status: word,
						blockHash: '00'.repeat(32),
						blockHeight: 122,
						imports: [],
						spends: []
					})
				)
			);
		store.transaction((tx) => {
			const key = conversionAttemptKey(ATTEMPT);
			const record = JSON.parse(tx.get(key)!) as object;
			tx.put(key, JSON.stringify({ ...record, state: 'signed', finalDigest }));
		});
		/** The channel as the engine lists it from its adoption on. */
		const holds = (units: [bigint, bigint] | null): void => {
			const [{ conversion }] = booted.channels.splice(0);
			booted.node.channels.splice(0);
			asset(booted, 2, {
				assetId: ASSET,
				units,
				row: { ...LISTED, conversion } as Partial<ChannelRow>
			});
		};
		booted.chain.blocks = { [NEXT]: 122 };
		await block(122, { state: 'funded', candidateTxid: NEXT });
		holds(null);
		await block(124, { state: 'adopted' });
		const waits = { maxUnits: null, reason: 'SWITCH_IN_PROGRESS' };
		for (const word of [undefined, 'staged'] as const) {
			if (word) digest(word);
			await booted.until(
				async () => (await status(quoteId)).confirmations === 3
			);
			expect(await status(quoteId)).to.include({ phase: 'confirming' });
			const now = await state();
			expect(now).to.deep.include({ unit: null, send: waits, receive: waits });
			expect(now.conversion).to.include({ id: quoteId, phase: 'confirming' });
		}
		expect(phases(wallet)).to.not.deep.include(['done', 3]);
		digest('confirmed');
		holds([576_502n, 300_000n]);
		expect(await status(quoteId)).to.include({ phase: 'done' });
		const { unit, assetBalance, conversion } = await state();
		expect({ unit, conversion }).to.deep.equal({
			unit: unnamed(ASSET_HEX),
			conversion: null
		});
		expect(assetBalance).to.include({ totalUnits: '576502', reason: null });
	});

	it('runs from the quote to its last block, back to bitcoin', async () => {
		const wallet = await world('asset');
		const { booted, clock } = wallet;
		for (const [to, reason] of [
			[ASSET_HEX, 'SWITCH_NOTHING'],
			// It has to be a bitcoin channel first.
			[OTHER_ASSET.toString('hex'), 'SWITCH_UNFIT']
		])
			expect(await booted.get(`/switch?to=${to}`)).to.include({
				can: false,
				reason
			});
		const quote = await wallet.quote('bitcoin');
		const { quoteId } = quote;
		expect(quote).to.deep.include({
			gives: { assetId: ASSET_HEX, units: '500000' },
			getsAbout: { sats: 495_500 },
			feeSats: FEE,
			feeFromBalanceSats: 0,
			keepsSats: 600_000,
			receiveUnits: null
		});
		const started = await wallet.start(quoteId);
		expect(started).to.deep.include({
			id: quoteId,
			phase: 'agreeing',
			to: 'bitcoin',
			gives: quote.gives,
			gets: quote.getsAbout,
			receiveUnits: null,
			feeSats: FEE,
			feeFromBalanceSats: 0,
			at: clock.ms
		});
		const state = await wallet.state();
		expect(state).to.deep.include({
			unit: unnamed(ASSET_HEX),
			conversion: started
		});
		expect(state.assetBalance).to.include({
			totalUnits: '500000',
			availableUnits: '0'
		});
		await goesOn(wallet, quoteId, () => {
			delete booted.channels[0].auxiliary;
		});
		expect(await wallet.status(quoteId)).to.deep.equal({
			...started,
			phase: 'done',
			txid: NEXT,
			confirmations: 3
		});
		expect(await wallet.state()).to.deep.include({
			unit: 'bitcoin',
			assetBalance: null,
			conversion: null
		});
		expect(phases(wallet)).to.deep.equal(WHOLE);
		expect(wallet.starts).to.deep.equal([quoteId]);
	});

	it('is the way on for a wallet with units whose bitcoin carries no payment any more', async () => {
		// A hundredth of the channel, a commitment with one payment, and less
		// than what a payment carries.
		const [has, other] = [11_302_999n, 988_697_001n];
		const wallet = await world('asset', undefined, [has, other]);
		wallet.engine.reads = {
			balanceMsat: { opener: String(has), acceptor: String(other) }
		};
		const { send, assetBalance } = await wallet.state();
		expect(send).to.deep.equal({
			maxUnits: '0',
			reason: 'CHANNEL_BITCOIN_SHORT'
		});
		expect(assetBalance).to.include({
			availableUnits: '500000',
			sendablePayments: 0
		});
		const quote = await wallet.quote('bitcoin');
		expect(quote).to.deep.include({
			gives: { assetId: ASSET_HEX, units: '500000' },
			getsAbout: { sats: 495_500 },
			// Of the units, and not of the bitcoin.
			feeSats: FEE,
			feeFromBalanceSats: 0
		});
		expect(await wallet.start(quote.quoteId)).to.include({
			phase: 'agreeing',
			to: 'bitcoin'
		});
		expect(wallet.starts).to.deep.equal([quote.quoteId]);
	});

	it('did not begin when the engine reads another amount than the quote said, and begins with a quote for that one', async () => {
		const wallet = await world('bitcoin');
		const { booted, clock, engine } = wallet;
		const [channel] = booted.channels;
		const { quoteId, gives, expiresAt } = await wallet.quote(ASSET_HEX);
		expect(gives).to.deep.equal({ sats: 581_002 });
		// Its fee round came after the module had looked.
		engine.reads = { commitmentFeeratePerKw: 1_000 };
		expect(await booted.refused('/switch/start', { quoteId })).to.deep.include({
			code: 'SWITCH_CHANGED',
			details: { retryAt: expiresAt, now: clock.ms, started: false }
		});
		expect(await wallet.status(quoteId)).to.include({
			phase: 'returned',
			reason: 'SWITCH_CHANGED'
		});
		expect(channel.conversion).to.equal(undefined);
		clock.ms = expiresAt;
		Object.assign(channel, { feeratePerKw: 1_000 });
		const next = await wallet.quote(ASSET_HEX);
		expect(next.gives).to.deep.equal({ sats: 580_150 });
		expect(await wallet.start(next.quoteId)).to.deep.include({
			phase: 'agreeing',
			gives: next.gives
		});
	});

	it('did not begin when the engine takes no start, and begins with the next quote', async () => {
		const wallet = await world('bitcoin');
		const { booted, clock, engine } = wallet;
		engine.refuses = new Error('what the peer wrote');
		const { quoteId, expiresAt } = await wallet.quote(ASSET_HEX);
		const refused = await booted.refused('/switch/start', { quoteId });
		expect(refused).to.deep.include({
			code: 'SWITCH_FAILED',
			details: { retryAt: expiresAt, now: clock.ms, started: false }
		});
		expect(JSON.stringify(refused)).to.not.include('the peer wrote');
		expect(await wallet.status(quoteId)).to.include({
			phase: 'returned',
			reason: 'SWITCH_FAILED'
		});
		delete engine.refuses;
		expect(await wallet.start(quoteId)).to.include({ phase: 'returned' });
		clock.ms = expiresAt;
		const next = await wallet.quote(ASSET_HEX);
		expect(await wallet.start(next.quoteId)).to.include({ phase: 'agreeing' });
		expect(wallet.starts).to.deep.equal([quoteId, next.quoteId]);
	});

	it('stands as the record of the host has it where the engine names it no more', async () => {
		const wallet = await world('bitcoin');
		const { booted, engine } = wallet;
		const { quoteId } = await wallet.quote(ASSET_HEX);
		expect(await wallet.start(quoteId)).to.include({ phase: 'agreeing' });
		delete booted.channels[0].conversion;
		expect(await wallet.status(quoteId)).to.include({
			phase: 'uncertain',
			reason: null
		});
		await engine.ends!();
		const returned = { phase: 'returned', reason: 'PRIMARY_DECLINED' };
		expect(await wallet.status(quoteId)).to.include(returned);
		// An earlier one is in doubt, and holds the channel beside it.
		const ended = { state: 'withdrawn', attempt: ATTEMPT } as const;
		booted.channels[0].conversion = { ...ended, held: true };
		expect(await wallet.status(quoteId)).to.include({
			phase: 'uncertain',
			held: true,
			reason: null
		});
		expect(await booted.get(`/switch?to=${ASSET_HEX}`)).to.include({
			reason: 'CHANNEL_HELD'
		});
		booted.channels[0].conversion = ended;
		expect(await wallet.status(quoteId)).to.include({
			...returned,
			held: false
		});
	});

	it('is refused until the next midnight when its peer gave the channel the quotes of the day', async () => {
		const { booted, clock } = await world('bitcoin', () => ({
			reject: { code: 1, message: 'daily-limit' }
		}));
		const { code, details } = await booted.refused('/switch/quote', {
			to: ASSET_HEX
		});
		expect(code).to.equal('PRIMARY_DAILY_LIMIT');
		const { retryAt, now } = details as { retryAt: number; now: number };
		expect(retryAt % DAY).to.equal(0);
		expect(Math.abs(retryAt - now)).to.be.at.most(DAY);
		expect(now).to.equal(clock.ms);
	});

	it('is refused by a code when its peer gives no quote, and never in its words', async () => {
		const { booted } = await world('bitcoin', () => ({
			reject: { code: 0, message: 'what the peer wrote' }
		}));
		const refused = await booted.refused('/switch/quote', { to: ASSET_HEX });
		expect(refused.code).to.equal('PRIMARY_DECLINED');
		expect(JSON.stringify([refused, booted.log])).to.not.include(
			'the peer wrote'
		);
	});
});
