import * as native from 'beignet/lightning';
import { rfq, type lightning } from 'doberge';
import { conversionTermsDigest } from '../src/lightning-conversion-terms';
import type { DualConversionHost } from '../src/lightning-dual-conversion';
import type {
	ConversionChannelInfo,
	IAssetConversionParentFacts,
	IAssetConversionTermsContext,
	IAssetNode,
	IConversionStartResult,
	IProfileChannelInfo
} from '../src/lightning-engine';
import type { AssetPayments } from '../src/lightning-payments';
import {
	ASSET,
	CHANNEL,
	conversionAccepted,
	facts,
	NOMINAL,
	roomRecord,
	termsContext,
	TXID
} from './lightning-conversion-fixture';
import {
	innards,
	KEY,
	quotingPeer,
	startedService,
	type Started
} from './lightning-fakes';
import { dualConversionHost } from './lightning-joint-hosts';
import { profileInfo, profileStore } from './lightning-profile-fixture';

/*
 * The taker's world of the conversion API: a service of this node over
 * fakes, the quote's taker, whose peer KEY is the giver.
 */

export const PEER_HEX = KEY.toString('hex');
export const CHANNEL_ID = Buffer.from(CHANNEL, 'hex');
export const ATTEMPT_HEX = 'a1'.repeat(32);
export const DECLINED = 'Asset conversion host declined the terms';
/** The flat fee at 4 sat/vB: 1,000 sat/kw over 3,000 weight units. */
export const FEE_SATS = 3_000n;

/** A service of this node over fakes, given a conversion host as the host's start gives one. */
export interface Converting {
	made: Started;
	host: DualConversionHost;
	payments: AssetPayments;
	/** The node's listing. */
	rows: Partial<ConversionChannelInfo>[];
	/** The info of each channel of the profile, by channel ID in hex. */
	infos: Map<string, IProfileChannelInfo>;
	/** The quote requests the peer was sent. */
	asked: rfq.QuoteRequest[];
	/** The node's `startConversion` calls. */
	starts: { channelId: Buffer; reference: Buffer }[];
	/** What the node's `startConversion` does once called. */
	engine?: (
		channelId: Buffer,
		request: { reference: Buffer }
	) => Promise<IConversionStartResult>;
	/** What the conversion host said to its onError. */
	said: unknown[];
}

/** The listing row of the channel: plain to an asset, the profile's to bitcoin. */
export const row = (toAsset: boolean): Partial<ConversionChannelInfo> => ({
	channelId: Buffer.from(CHANNEL_ID),
	peerPubkey: PEER_HEX,
	state: native.channel.ChannelState.NORMAL,
	fundingSatoshis: 1_000_000n,
	localBalanceMsat: 600_000_000n,
	remoteBalanceMsat: 400_000_000n,
	isOpener: true,
	feeratePerKw: 253,
	htlcCount: 0,
	fundingTxid: TXID,
	fundingOutputIndex: 1,
	...(toAsset ? {} : { auxiliary: true as const })
});

/** Writes this side's ledger of `channelId` at state 7: the opener's, holding `units`. */
export const ledger = (
	c: Converting,
	units: { assetId: Buffer; local: bigint; peer: bigint }[],
	channelId: Buffer = CHANNEL_ID
): void => {
	profileStore(c.made.store, {
		channelId,
		initiator: true,
		assets: units,
		head: { stateNumber: 7n, balances: units }
	});
};

export const converting = async (
	options: {
		toAsset?: boolean;
		ledger?: boolean;
		/** The units the peer's answers say it brings beside the sale, or the record's raw value. */
		room?: bigint | Buffer;
	} = {}
): Promise<Converting> => {
	const toAsset = options.toAsset ?? true;
	const made = startedService();
	const payments = innards(made.service).payments as unknown as AssetPayments;
	const said: unknown[] = [];
	const host = dualConversionHost(
		made.store,
		{ feerateMarginPerKw: 250 },
		(error) => said.push(error)
	);
	const node = made.node as unknown as IAssetNode;
	host.link({
		quotes: payments.quotes,
		node: () => node,
		now: () => made.clock.now
	});
	await host.attach(made.wallet);
	// The host's start gives a service its conversion host only with the
	// opt-in, over an engine that names the surface: here it is handed in
	// as that start hands it.
	Object.assign(
		(made.service as unknown as { options: Record<string, unknown> }).options,
		{ conversions: host }
	);
	const c: Converting = {
		made,
		host,
		payments,
		rows: [row(toAsset)],
		infos: new Map(),
		asked: [],
		starts: [],
		said
	};
	if (!toAsset) c.infos.set(CHANNEL, profileInfo(CHANNEL_ID, PEER_HEX));
	if (!toAsset && options.ledger !== false)
		ledger(c, [{ assetId: ASSET, local: 500_000n, peer: 100_000n }]);
	const fake = made.node as unknown as Record<string, unknown>;
	fake.listChannels = (): unknown[] => c.rows;
	fake.getAuxiliaryChannelInfo = (id: Buffer): unknown =>
		c.infos.get(id.toString('hex'));
	fake.startConversion = async (
		channelId: Buffer,
		request: { reference: Buffer }
	): Promise<IConversionStartResult> => {
		c.starts.push({ channelId, reference: request.reference });
		if (!c.engine) throw Error('not reached in this test');
		return c.engine(channelId, request);
	};
	c.asked = quotingPeer(made, undefined, undefined, (request) => ({
		rate: NOMINAL,
		fill:
			request.transferType === rfq.TransferType.ReceivePayment
				? 2_000_000n
				: 2_000_000_000n,
		...(options.room !== undefined && { odd: [roomRecord(options.room)] })
	}));
	return c;
};

/** The parent's facts as the engine reads them from the channel the listing shows. */
export const parentOf = (
	c: Converting
): Pick<IAssetConversionParentFacts, 'parentValueSats' | 'balanceMsat'> => {
	const listed = c.rows[0] as ConversionChannelInfo;
	const local = String(listed.localBalanceMsat);
	const remote = String(listed.remoteBalanceMsat);
	return {
		parentValueSats: String(listed.fundingSatoshis),
		balanceMsat: listed.isOpener
			? { opener: local, acceptor: remote }
			: { opener: remote, acceptor: local }
	};
};

/** The terms context the fake engine gives this side, the initiator and, unless `opener` says otherwise, the opener. */
export const engineContext = (
	toAsset: boolean,
	over: Partial<IAssetConversionParentFacts> = {},
	opener = true
): IAssetConversionTermsContext =>
	termsContext({
		channelId: CHANNEL,
		peer: PEER_HEX,
		attempt: Buffer.from(ATTEMPT_HEX, 'hex'),
		isOpener: opener,
		isInitiator: true,
		direction: toAsset ? 'to-asset' : 'to-plain',
		parent: {
			txid: TXID,
			outputIndex: 1,
			stateNumber: '7',
			type: toAsset ? 'plain' : 'asset',
			channelType: '00'
		},
		facts: facts(over)
	});

/**
 * The engine's start as the fake gives it: the initiator's terms, then
 * its verify, each declining the start with the engine's text, and, with
 * `abandon`, the attempt's end told before the start resolves. `between`
 * the two something settles, and gives the facts the verify then has.
 */
export const engineStarts =
	(
		c: Converting,
		toAsset: boolean,
		options: {
			facts?: Partial<IAssetConversionParentFacts>;
			abandon?: string;
			opener?: boolean;
			between?: () => Partial<IAssetConversionParentFacts>;
		} = {}
	) =>
	async (
		_channelId: Buffer,
		request: { reference: Buffer }
	): Promise<IConversionStartResult> => {
		const ctx = engineContext(toAsset, options.facts, options.opener);
		const { attempt: _attempt, ...start } = ctx;
		let bytes: string;
		try {
			bytes = JSON.stringify(
				await c.host.conversionTerms(start, {
					reference: Buffer.from(request.reference)
				})
			);
		} catch {
			throw Error(DECLINED);
		}
		const digest = conversionTermsDigest(bytes);
		const read = options.between
			? engineContext(toAsset, options.between(), options.opener)
			: ctx;
		if (!(await c.host.verifyConversionTerms(read, JSON.parse(bytes), digest)))
			throw Error(DECLINED);
		if (options.abandon) await c.host.abandonConversion(ctx, options.abandon);
		return {
			started: true,
			channelId: CHANNEL,
			attempt: ATTEMPT_HEX,
			termsDigest: digest.toString('hex'),
			direction: ctx.direction
		};
	};

/** A conversion quote of the peer in this node's book, as its ask keeps one. */
export const keptQuote = (
	c: Converting,
	options: Parameters<typeof conversionAccepted>[1] & {
		origin?: lightning.QuoteOrigin;
	} = {}
): Buffer => {
	const stored = c.payments.quotes.put(
		conversionAccepted(KEY, {
			toAsset: !c.rows[0].auxiliary,
			expiry: c.made.clock.now + 120n,
			...options
		}),
		options.origin ?? 'peer'
	);
	return Buffer.from(stored.id, 'hex');
};
