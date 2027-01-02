import { expect } from 'chai';
import { rfq } from 'doberge';
import type {
	AssetExtensionOptions,
	AssetExtensionSwitch,
	AssetExtensionSwitchQuote
} from '../src/extension';
import { conversionTermsDigest } from '../src/lightning-conversion-terms';
import type { DualConversionHost } from '../src/lightning-dual-conversion';
import type {
	IAssetConversionContext,
	IAssetConversionParentFacts,
	IConversionStartResult,
	IConversionStatus
} from '../src/lightning-engine';
import {
	asset,
	boot,
	type Booted,
	plain,
	PRIMARY,
	SOME_TXID,
	wayTo
} from './extension-harness';
import {
	ASSET,
	ASSET_HEX,
	facts,
	NOMINAL,
	roomRecord,
	termsContext,
	TXID
} from './lightning-conversion-fixture';
import { quotingPeer, type Started } from './lightning-fakes';
import { single, type Single } from './extension-single';

/*
 * A wallet of the module over the real host. Its peer answers the quote
 * requests at one unit for a sat, and the engine's part is a listing and what
 * its start asks the host.
 */

export const ATTEMPT = 'a1'.repeat(32);
/** The transaction of the switch, as it is shown. */
export const NEXT = SOME_TXID;
/** The fee at 6 sats a vbyte, one and a half times the fast estimate. */
export const FEE = 4_500;
/** The channel: 600,000 sats of the wallet's, 400,000 of its primary's. */
export const LISTED = {
	fundingSatoshis: 1_000_000n,
	localBalanceMsat: 600_000_000n,
	remoteBalanceMsat: 400_000_000n,
	isOpener: true,
	feeratePerKw: 253,
	htlcCount: 0,
	fundingTxid: TXID,
	fundingOutputIndex: 1
};

export interface World {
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
	state(): Promise<Single>;
	/** Puts the engine's word on the switch in the listing, as a block does. */
	block(height: number, conversion?: Partial<IConversionStatus>): Promise<void>;
}

export const world = async (
	holds: 'bitcoin' | 'asset',
	{
		peer = (request) => ({
			rate: NOMINAL,
			fill:
				request.transferType === rfq.TransferType.ReceivePayment
					? 2_000_000n
					: 2_000_000_000n,
			...(holds === 'bitcoin' && { odd: [roomRecord(300_000n)] })
		}),
		msat,
		size = LISTED.fundingSatoshis,
		units = [500_000n, 100_000n],
		given
	}: {
		peer?: Parameters<typeof quotingPeer>[3];
		/** The bitcoin of each side. */
		msat?: [bigint, bigint];
		/** What the channel holds in sats. Another one is for a quote alone. */
		size?: bigint;
		/** The units of each side, where the channel holds the asset. */
		units?: [bigint, bigint];
		/** What the wallet's daemon is. */
		given?: Parameters<typeof boot>[1];
	} = {}
): Promise<World> => {
	const clock = { ms: Date.now() };
	const booted = await boot(
		{
			role: 'wallet',
			primaryPeer: () => PRIMARY,
			now: () => clock.ms
		} as AssetExtensionOptions,
		given
	);
	const { wallet, channels, chain, node } = booted;
	const listed = {
		...LISTED,
		fundingSatoshis: size,
		...(msat && { localBalanceMsat: msat[0], remoteBalanceMsat: msat[1] })
	};
	wallet.feeEstimates = { ...wallet.feeEstimates, timestamp: Date.now() };
	if (holds === 'bitcoin') plain(booted, 2, listed);
	else
		asset(booted, 2, {
			assetId: ASSET,
			units,
			msat,
			row: listed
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
				facts: facts({
					balanceMsat: {
						opener: String(listed.localBalanceMsat),
						acceptor: String(listed.remoteBalanceMsat)
					},
					...engine.reads
				})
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
		quote: (to) => booted.post('/switch/quote', wayTo(to, ASSET_HEX)),
		start: (quoteId) => booted.post('/switch/start', { quoteId }),
		status: (quoteId) => booted.get(`/switch/status?id=${quoteId}`),
		state: () => single(booted),
		block: async (height, conversion): Promise<void> => {
			const row = channels[0];
			row.conversion = { ...row.conversion!, ...conversion };
			chain.height = height;
			node.emit('block:processed', height);
		}
	};
};

/** The rest of a switch that both sides have agreed to, to its last block. */
export const goesOn = async (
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
export const phases = ({ booted }: World): unknown[] =>
	booted.events
		.filter(({ name }) => name === 'assets:switch')
		.map(({ data }) => {
			const { phase, confirmations } = data as AssetExtensionSwitch;
			return confirmations === null ? phase : [phase, confirmations];
		});
export const WHOLE = [
	'starting',
	'agreeing',
	'confirming',
	['confirming', 0],
	['confirming', 1],
	['confirming', 2],
	['done', 3]
];
