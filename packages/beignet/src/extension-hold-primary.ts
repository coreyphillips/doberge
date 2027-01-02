import { EAddressType, toBitcoinJsNetwork } from 'beignet';
import { address } from 'bitcoinjs-lib';
import {
	AssetRefusal,
	codeFor,
	type AssetExtensionCode
} from './extension-codes';
import { canOpen, isSwitching, type CoinKeeper } from './extension-coins';
import { within } from './extension-pass';
import { limitsOf, type PrimaryLook } from './extension-primary-view';
import { everyChannel, type Channel } from './extension-reads';
import { ROWS } from './extension-rows';
import type { ExtensionCore } from './extension-types';
import { connection, switchRate } from './extension-wait';
import { unwrap } from './keys';
import { conversionAmount } from './lightning-conversion-propose';
import { CONVERSION_ROOM_MOST } from './lightning-conversion-quote';
import { mostUnitsWithin, unitsWorthMsat } from './lightning-conversion-terms';
import type { AssetHoldAnswer, AssetHoldAsk } from './lightning-discovery';
import type { IAssetNode } from './lightning-engine';
import {
	ASSET_HINT_DEFAULT_TERMS,
	chargedForwardingTerms,
	conversionRange,
	primaryRates,
	type PrimaryAssetPrice
} from './lightning-payments';

/*
 * The primary's side of holding an asset. A wallet that has no channel for it
 * asks for one, and the primary opens it with its own coins: a bitcoin channel
 * that can switch, in which the wallet has nothing yet. Nobody has to be there.
 */

/** What is kept of an act of a wallet's, until its channel holds the asset or is gone. */
interface Row {
	wallet: string;
	assetId: string;
	sats: number;
	/** Null before the channel has an ID. */
	channelId: string | null;
	/** Whether this node opened the channel for an act. One that the operator opened is never closed here. */
	made: boolean;
	/** When the wallet asked last, in milliseconds. */
	askedAt: number;
	/** How many openings were begun for it. */
	opens: number;
}
interface Kept extends Row {
	key: string;
}
type Talk = ReturnType<NonNullable<IAssetNode['openChannelV2']>>;

const HOLDS = `${ROWS.app}hold/`;
/** The channel of a wallet that names no number of units. */
const USUAL_SATS = 300_000;
/** The engine opens none above it by mainnet's rules. */
const MOST_SATS = 5_000_000;
const STEP_SATS = 10_000;
/** How many channels may wait for one wallet and asset. */
const MOST_WAITING = 2;
/** How many openings of one act may come to nothing: a stop of either side ends one, and costs nobody anything. */
const MOST_OPENS = 10;
/** The wallet gives up after five seconds, and takes silence for an older primary. */
const ANSWER_MS = 3_500;
/** How long the ID of a new channel is waited for: three seconds. */
const TALK_LOOKS = 120;
const TALK_EVERY_MS = 25;
/** How long a channel stays open that nobody fills. */
const UNUSED_MS = 86_400_000;
/** And how long the wallet could have filled it then, in this run: an act that goes on asks within a minute. */
const HEARD_MS = 300_000;

/** What the wallet is told for a reason that speaks to the operator. */
const SAID = new Map<AssetExtensionCode, AssetExtensionCode>([
	['UNITS_SHORT', 'PRIMARY_SHORT'],
	['COINS_SHORT', 'PRIMARY_SHORT'],
	['PRICE_MISSING', 'PEER_GAVE_NO_PRICE'],
	['PRICE_STALE', 'PEER_GAVE_NO_PRICE'],
	['OFFER_MISSING', 'PRIMARY_DECLINED'],
	['ROUTING_TERMS_LOW', 'PRIMARY_DECLINED']
]);
/** What it is told as it is. Anything else may pass, and it asks again. */
const SAME: readonly AssetExtensionCode[] = [
	'WALLET_NOT_NAMED',
	'ASSET_UNKNOWN',
	'PRIMARY_STOPPED',
	'PRIMARY_LIMIT',
	'PRIMARY_DAILY_LIMIT',
	'PRIMARY_FULL',
	'QUOTES_OUT',
	'ASSET_NOT_TAKEN',
	'SWITCH_ABOVE_LIMIT',
	'SWITCH_IN_PROGRESS',
	'CHANNEL_CLOSING',
	'HOLD_FAILED'
];
const LATE: AssetHoldAnswer = { refusal: 'PEER_UNREACHABLE' };

const hex = (bytes: Buffer): string => bytes.toString('hex');
/** Whether a channel holds bitcoin and can be switched, or will be able to. */
const isPlain = ({ row, word, over, held, conversion }: Channel): boolean =>
	!row.auxiliary &&
	!conversion &&
	!held &&
	!over &&
	(word === 'opening' || word === 'open' || word === 'waiting');
/** Whether the wallet has not signed the opening yet: until then this node has not either. */
const isUnsigned = ({ row }: Channel): boolean =>
	row.state === 'AWAITING_TX_SIGNATURES';
const sizeOf = ({ row }: Channel): number => Number(row.fundingSatoshis);
/** Whether the wallet has nothing in it. */
const isEmpty = ({ row }: Channel): boolean => !row.remoteBalanceMsat;

/** What the channels of one asset are like at today's price. */
interface Market {
	/** Throws why no channel of so many sats can be switched now. */
	requireRoom(sats: number): void;
	/** How many units a wallet could receive in one. */
	brings(sats: number): bigint;
	unitMsat: bigint;
}

/** Goes by what `GET /primary` says that one switch can sell now, and by what a quote of it goes by. */
const marketOf = (
	{ view, pieces }: PrimaryLook,
	entry: PrimaryAssetPrice,
	assetId: string
): Market => {
	const { can, offer, today, quoted } = view.assets.find(
		(each) => each.assetId === assetId
	)!;
	if (can.out.reason) throw new AssetRefusal(can.out.reason);
	const { most, left } = limitsOf(offer!, 'out', BigInt(today.out.used ?? 0));
	const { bid } = primaryRates(entry);
	const buys = (sats: number): bigint =>
		mostUnitsWithin(1000n * BigInt(sats), bid);
	const coins = pieces(assetId);
	const sale = 1n;
	return {
		requireRoom(sats): void {
			// A quote counts what the whole channel buys.
			const fill = buys(sats);
			if (fill > most) throw new AssetRefusal('PRIMARY_LIMIT');
			if (fill > left) throw new AssetRefusal('PRIMARY_DAILY_LIMIT');
			if (fill > most - BigInt(quoted?.out ?? 0))
				throw new AssetRefusal('QUOTES_OUT');
		},
		brings(sats): bigint {
			const range = conversionRange(
				entry,
				buys(sats),
				sale,
				CONVERSION_ROOM_MOST
			);
			return (conversionAmount(coins, range) ?? sale) - sale;
		},
		// It rounds down.
		unitMsat: unitsWorthMsat(1n, bid) + 1n
	};
};
/** The size of a new channel: the usual one, or the least that brings so many units. */
const sizeFor = ({ requireRoom, brings }: Market, wanted: bigint): number => {
	requireRoom(USUAL_SATS);
	for (let sats = USUAL_SATS; sats <= MOST_SATS; sats += STEP_SATS) {
		if (brings(sats) >= wanted) {
			requireRoom(sats);
			return sats;
		}
		// A larger one brings none either.
		if (wanted === 1n) break;
	}
	throw new AssetRefusal('UNITS_SHORT');
};

export class Openings {
	/** One ask after the other: each goes by the coins and channels that the one before left. */
	private line: Promise<unknown> = Promise.resolve();
	/** The openings of this run whose channel has no ID yet, by their row. */
	private readonly talks = new Map<string, Talk>();
	/** Since when the wallets of old rows could have filled their channels, by row. */
	private readonly ready = new Map<string, number>();

	constructor(
		private readonly core: ExtensionCore,
		private readonly look: () => Promise<PrimaryLook>,
		private readonly keeper: CoinKeeper
	) {}

	/** What the primary says to a wallet. A refusal is one of the module's codes. */
	answer(peer: Buffer, ask: AssetHoldAsk): Promise<AssetHoldAnswer> {
		const answer = this.line.then(async () => {
			try {
				return await this.answered(hex(peer), ask);
			} catch (error) {
				const code = codeFor(error);
				if (SAME.includes(code)) return { refusal: code };
				this.core.fault(error);
				return { refusal: SAID.get(code) ?? LATE.refusal };
			}
		});
		this.line = answer;
		// What takes longer goes on, and the next ask hears of it.
		return within(answer, ANSWER_MS, LATE);
	}

	private async answered(
		wallet: string,
		{ assetId, id, units: wanted = 1n, channelId }: AssetHoldAsk
	): Promise<AssetHoldAnswer> {
		const { trades, policy, settings, storage } = this.core;
		const node = this.core.node()!;
		// A list that does not read is a fault of the primary's, and no refusal.
		trades!.named();
		if (!trades!.sellsTo(wallet)) throw new AssetRefusal('WALLET_NOT_NAMED');
		const entry = policy!.assets.find(({ asset }) =>
			asset.assetId?.equals(assetId)
		);
		if (!entry) throw new AssetRefusal('ASSET_UNKNOWN');
		const key = id && `${HOLDS}${wallet}/${hex(id)}`;
		const named = channelId && hex(channelId);
		// A wallet that asks by the name of its act's channel does not have it. The
		// connection went in between, and nobody can sign that opening any more.
		const lost = this.channels().get(named ?? '');
		if (key && lost && isUnsigned(lost) && this.read(key)?.channelId === named)
			await this.close(named!);
		const found = await this.look();
		const market = marketOf(found, entry, hex(assetId));
		// From here on all is of one moment, up to the engine's call.
		const channels = this.channels();
		const rows = this.rows(channels);
		const own = rows.find((row) => row.key === key);
		let channel = channels.get(own?.channelId ?? '');
		// It has gone on, or is over: no second one is opened for the same act.
		if (channel && !isPlain(channel))
			throw new AssetRefusal(
				channel.row.auxiliary || channel.conversion
					? 'SWITCH_IN_PROGRESS'
					: 'CHANNEL_CLOSING'
			);
		const talked = !channel && !!own && this.talks.has(own.key);
		// The price moves between two asks.
		const isEnough = (sats: number): boolean =>
			10n * market.brings(sats) >= 9n * wanted;
		/** What waits for this wallet and asset by another act, which is over if this one asks. */
		const others = rows.filter((row) => {
			if (
				row.key === key ||
				row.wallet !== wallet ||
				row.assetId !== hex(assetId)
			)
				return false;
			if (this.talks.has(row.key)) return true;
			const live = channels.get(row.channelId ?? '');
			return !!live && live.row.state !== 'AWAITING_REESTABLISH';
		});
		if (!channel && !talked) {
			const there = channels.get(named ?? '');
			channel = [
				// An ordinary one can never switch.
				...(there && !node.getRawChannel(there.row.channelId) ? [there] : []),
				...others.flatMap((row) => channels.get(row.channelId ?? '') ?? [])
			].find(
				(each) =>
					isPlain(each) &&
					each.row.peerPubkey === wallet &&
					(each === there || isEmpty(each)) &&
					isEnough(sizeOf(each))
			);
		}
		let opened = channel ? hex(channel.row.channelId) : null;
		let sats = channel ? sizeOf(channel) : talked ? own.sats : 0;
		if (sats) {
			market.requireRoom(sats);
			if (!isEnough(sats)) throw new AssetRefusal('UNITS_SHORT');
		} else {
			if (others.length >= MOST_WAITING) throw new AssetRefusal('PRIMARY_FULL');
			sats = sizeFor(market, wanted);
			const rate = await switchRate(this.core);
			// An act waits for what is on its way, so that the quote of one may say yes.
			if (
				!this.hasCoins(found, rows, sats, rate) &&
				(key || !this.isComing(found, channels))
			)
				throw new AssetRefusal('COINS_SHORT');
			if (key) {
				const opens = (own?.opens ?? 0) + 1;
				if (opens > MOST_OPENS) throw new AssetRefusal('HOLD_FAILED');
				opened = await this.open(
					key,
					{ wallet, assetId: hex(assetId), sats, opens },
					rate
				);
			}
		}
		if (key)
			storage.transaction(() => {
				// A channel serves one act, the one that asked last.
				for (const row of rows)
					if (opened && row.channelId === opened && row.key !== key)
						storage.delete(row.key);
				this.write(key, {
					wallet,
					assetId: hex(assetId),
					sats,
					channelId: opened,
					made:
						!channel ||
						rows.some((row) => row.channelId === opened && row.made),
					askedAt: settings.now(),
					opens: this.read(key)?.opens ?? 0
				});
			});
		const { feeBaseMsat, feeProportionalMillionths } =
			chargedForwardingTerms(node) ??
			settings.forwardingTerms ??
			ASSET_HINT_DEFAULT_TERMS;
		return {
			capacitySats: BigInt(sats),
			units: market.brings(sats),
			channelId: opened ? Buffer.from(opened, 'hex') : undefined,
			unitMsat: market.unitMsat,
			feeBaseMsat: BigInt(feeBaseMsat),
			feePpm: BigInt(feeProportionalMillionths)
		};
	}

	/** Whether the coins would still do after one more opening what they do now. */
	private hasCoins(
		{ coins, sponsor }: PrimaryLook,
		rows: readonly Kept[],
		sats: number,
		rate: number
	): boolean {
		const node = this.core.node()!;
		if (!coins) throw new AssetRefusal('RECORDS_UNREADABLE');
		// What these take is listed as free until both sides have signed.
		const talked = rows.filter(
			({ key, channelId }) =>
				this.talks.has(key) ||
				(channelId && node.getRawChannel(Buffer.from(channelId, 'hex')))
		);
		const all = [...talked.map((row) => row.sats), sats];
		return canOpen(coins, all, rate, sponsor, this.keeper.wish());
	}
	/** Whether a block brings coins back, also where the wallet does not list them yet. */
	private isComing(
		{ coins, view }: PrimaryLook,
		channels: ReadonlyMap<string, Channel>
	): boolean {
		return (
			this.talks.size > 0 ||
			!!coins?.unconfirmed.length ||
			!!view.coins.keep?.split ||
			[...channels.values()].some(
				(channel) =>
					isSwitching(channel) ||
					(channel.word === 'opening' && channel.row.isOpener === true)
			)
		);
	}

	/** Opens the channel of a row, and waits a moment for its ID. */
	private async open(
		key: string,
		row: Omit<Row, 'channelId' | 'made' | 'askedAt'>,
		satPerVbyte: number
	): Promise<string | null> {
		const { settings, storage, fault } = this.core;
		// Before the engine has it: after a stop the channel is found by what this
		// says, and none is opened beside it.
		this.write(key, {
			...row,
			channelId: null,
			made: true,
			askedAt: settings.now()
		});
		let talk: Talk;
		try {
			talk = this.core.node()!.openChannelV2!(row.wallet, {
				fundingSatoshis: BigInt(row.sats),
				finalTaproot: true,
				fundingFeeratePerkw: Math.ceil(250 * satPerVbyte),
				announce: false
			});
		} catch (error) {
			storage.delete(key);
			fault(error);
			throw new AssetRefusal(
				(error as Error).name === 'ChannelFundingUnavailableError'
					? 'COINS_SHORT'
					: 'HOLD_FAILED'
			);
		}
		this.talks.set(key, talk);
		for (let n = 0; n < TALK_LOOKS && !this.named(key); n++)
			await new Promise((resolve) => setTimeout(resolve, TALK_EVERY_MS));
		return this.read(key)?.channelId ?? null;
	}

	/** Takes in the ID of a channel whose opening this run began. */
	private named(key: string): boolean {
		const channelId = this.talks.get(key)?.getFullState().channelId;
		const row = this.read(key);
		if (!channelId || !row) return false;
		this.write(key, { ...row, channelId: hex(channelId) });
		this.talks.delete(key);
		return true;
	}

	private channels(): ReadonlyMap<string, Channel> {
		const node = this.core.node();
		const service = this.core.service();
		if (!node || !service) throw new AssetRefusal('ASSETS_STARTING');
		return new Map(
			everyChannel(this.core, node, service).map((channel) => [
				hex(channel.row.channelId),
				channel
			])
		);
	}

	private write(key: string, row: Row): void {
		const { wallet, assetId, sats, channelId, made, askedAt, opens } = row;
		this.core.storage.set(
			key,
			JSON.stringify({ wallet, assetId, sats, channelId, made, askedAt, opens })
		);
	}
	private all(): Kept[] {
		return this.core.storage.list(HOLDS).flatMap(({ key, value }) => {
			try {
				return { ...(JSON.parse(value) as Row), key };
			} catch {
				return [];
			}
		});
	}
	private read(key: string): Row | undefined {
		return this.all().find((row) => row.key === key);
	}
	/** Each row with the channel that has come of it by now. */
	private rows(channels: ReadonlyMap<string, Channel>): Kept[] {
		for (const [key, talk] of [...this.talks])
			// The engine forgets an opening whose peer goes away.
			if (!this.named(key) && !channels.has(hex(talk.getTemporaryChannelId())))
				this.talks.delete(key);
		const rows = this.all();
		const taken = new Set(rows.map(({ channelId }) => channelId));
		for (const row of rows) {
			if (row.channelId || this.talks.has(row.key)) continue;
			// The process ended before it knew the ID.
			const [id] =
				[...channels].find(
					([each, channel]) =>
						!taken.has(each) &&
						isPlain(channel) &&
						isEmpty(channel) &&
						channel.row.isOpener === true &&
						channel.row.peerPubkey === row.wallet &&
						sizeOf(channel) === row.sats &&
						!this.core.node()!.getRawChannel(channel.row.channelId)
				) ?? [];
			if (!id) continue;
			row.channelId = id;
			taken.add(id);
			this.write(row.key, row);
		}
		return rows;
	}

	/** Forgets what is over, and closes what nobody has filled for a day. True while one is about to close. */
	pass(): Promise<boolean> {
		// An ask that runs is about to write down what it found.
		const pass = this.line.then(() => this.sweep());
		this.line = pass.catch(() => undefined);
		return pass;
	}
	private async sweep(): Promise<boolean> {
		if (!this.core.service()) return false;
		const channels = this.channels();
		let closing = false;
		let fault: unknown;
		for (const row of this.rows(channels))
			try {
				if (await this.swept(row, channels.get(row.channelId ?? '')))
					closing = true;
			} catch (error) {
				// The others go on all the same.
				fault ??= error;
			}
		if (fault !== undefined) throw fault;
		return closing;
	}
	private async swept(
		{ key, channelId, wallet, made, askedAt }: Kept,
		channel: Channel | undefined
	): Promise<boolean> {
		const { core, ready } = this;
		const now = core.settings.now();
		const isOld = now - askedAt >= UNUSED_MS;
		if (!isOld) ready.delete(key);
		if (!channel || isPlain(channel) ? !isOld : channel.conversion)
			return false;
		if (channel && made && isPlain(channel) && isEmpty(channel)) {
			if (!isUnsigned(channel)) {
				if (channel.word !== 'open' || !connection(core, wallet)) {
					ready.delete(key);
					return false;
				}
				// Its blocks may have taken as long, or the wallet was away: it asks now if it goes on.
				const since = ready.get(key) ?? now;
				ready.set(key, since);
				if (now - since < HEARD_MS) return true;
			}
			await this.close(channelId!);
			// The row goes with the next pass: an ask that comes now hears that the channel closes.
			return true;
		}
		// It holds the asset or closes, or what is in it is another one's matter.
		this.talks.delete(key);
		ready.delete(key);
		core.storage.delete(key);
		return false;
	}

	/** Together with the wallet, which has nothing in it. An opening that it has not signed is given up. */
	private async close(id: string): Promise<void> {
		const { wallet } = this.core;
		const script = address.toOutputScript(
			unwrap(await wallet.getChangeAddress(EAddressType.p2wpkh)).address,
			toBitcoinJsNetwork(wallet.network)
		);
		const node = this.core.node()!;
		const channel = this.channels().get(id)!;
		const closed = (await (isUnsigned(channel)
			? node.forceCloseChannel(channel.row.channelId, script)
			: node.closeChannel(channel.row.channelId, script))) as
			{ ok?: boolean; error?: string } | undefined;
		if (closed?.ok === false)
			throw new Error(closed.error ?? 'the engine did not close the channel');
	}
}
