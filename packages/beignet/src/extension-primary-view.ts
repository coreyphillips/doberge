import { address, tapfreighter, type rfq } from 'doberge';
import type { AssetExtensionCode } from './extension-codes';
import {
	isQuoting,
	isSwitching,
	readCoins,
	type BitcoinCoins,
	type AssetExtensionKeep,
	type CoinKeeper
} from './extension-coins';
import { BESIDE_FEE } from './extension-coins-table';
import type { AssetExtensionUnit } from './extension-names';
import type { AssetExtensionOffer } from './extension-primary';
import type { Prices } from './extension-price';
import { everyChannel, type Channel } from './extension-reads';
import { heldMsat } from './extension-sold';
import type { Direction, Trades } from './extension-trades';
import type { ExtensionCore } from './extension-types';
import { arrivingOf, owedOf, type Owed } from './extension-units';
import { takesAsset } from './lightning-conversion-limits';
import {
	CONVERSION_HISTORY_CUT,
	conversionHistoryPercent,
	mostInOneConversion
} from './lightning-conversion-propose';
import { listingFacts } from './lightning-conversion-start';
import {
	conversionFeeSats,
	conversionKeepMsat,
	mostUnitsWithin,
	unitsWorthMsat
} from './lightning-conversion-terms';
import type {
	ConversionChannelInfo,
	IAssetNode,
	SponsorStatus
} from './lightning-engine';
import {
	chargedForwardingTerms,
	forwardingTermsBelow,
	primaryRates,
	type AssetForwardingTerms,
	type PrimaryAssetPrice
} from './lightning-payments';
import type { AssetLightningService } from './lightning-service';
import {
	historyLengths,
	unitCoins,
	unitsOn,
	type UnitCoin
} from './lightning-unit-coins';

/*
 * What `GET /primary` answers, by the rules of the reads: a value that is not
 * known is null, never 0, and the `reason` beside it says why.
 */

type Reason = AssetExtensionCode | null;
/** `out`: what the primary sells. `in`: what it buys, which is a wallet's way back to bitcoin. */
type Both<T> = Record<Direction, T>;
interface Coins {
	count: number;
	sats: number;
}

/** The most units of a trade. Null where that is not known. */
interface Able {
	units: string | null;
	reason: Reason;
}

/** Something the operator has to look after. */
export interface AssetExtensionWarning {
	code: AssetExtensionCode;
	/** Null where it is about the primary as a whole. */
	assetId: string | null;
	direction: Direction | null;
	/** Of a price: since when. */
	since: number | null;
	/** What there is and what it takes: units as strings, sats and coins as numbers. */
	has: string | number | null;
	needs: string | number | null;
}

/** `GET /primary`: what the primary offers and has, and what its operator has to look after. */
export interface AssetExtensionPrimary {
	/** The node's own time when it answered: the clock of an app may be off. */
	now: number;
	/** Since when the operator has stopped it. Null while it runs. */
	stopped: number | null;
	/** The UTC day that `today` counts. */
	day: string;
	held: {
		/**
		 * What the wallets hold in all asset channels together, at the last prices:
		 * their units there, and what the quotes and switches that are out may
		 * still sell them. Without a price for its asset a channel counts whole. One
		 * that closes counts until this side has back what is its own there.
		 */
		sats: number | null;
		/** The most that this may be on this network: a switch to an asset that would pass it is refused. Null where nothing limits it. */
		mostSats: number | null;
	};
	/** The node IDs of the wallets that units are sold to. Null without a list: then to every wallet, or to none on a network with limits. */
	named: string[] | null;
	/** Each asset that is offered or held, or was traded today. */
	assets: {
		assetId: string;
		unit: AssetExtensionUnit;
		offer: AssetExtensionOffer | null;
		/** Null for an asset that is not offered. */
		price: {
			/** The last one the app gave, also once it is too old. */
			rate: number | null;
			time: number | null;
			/** Why no quote is given by it, and since when. */
			reason: Reason;
			since: number | null;
		} | null;
		/** Each unit is in one of `inChannels`, `coming` and `onChain`. */
		units: {
			/** This side's in channels that do not close, without those that payments carry. */
			inChannels: string | null;
			/** Sent here or back from a channel that closes, and not in a block yet. */
			coming: string | null;
			onChain: string | null;
			/** These three together: all that this node has of it. */
			total: string | null;
			/** What the wallets hold of it in those channels, with what payments carry. */
			inUse: string | null;
			/** Of those on chain, what a switch can take now. */
			free: string | null;
			/** The free units by coin, the largest first. */
			pieces: string[] | null;
			/**
			 * Of each of them, how much of what a switch can carry its history takes,
			 * in percent. From 50 on it goes only whole, at 100 not at all.
			 */
			histories: number[] | null;
			/** How many of them live quotes count on: no other quote does. */
			quotedPieces: number | null;
			/** What one switch can take of them. */
			switchable: string | null;
			reason: Reason;
		};
		/** The channels that hold it and do not close, one that switches back among them. */
		channels:
			| {
					channelId: string;
					/** The wallet's node ID. */
					peer: string;
					/** All that are in the channel, which is what a way back counts. */
					units: string;
					/** This side's, without those that payments carry. They add up to `inChannels`. */
					own: string;
			  }[]
			| null;
		today: Both<{ used: string | null; left: string | null }> & {
			reason: Reason;
		};
		/** What the quotes that are out hold of the limits, those of `underWay` among them. */
		quoted: Both<string> | null;
		/** The most that payments and switches under way still move. No stop ends them. */
		underWay: Both<{ units: string; sats: number }> | null;
		/**
		 * The most that it trades in one go now: within the limits of the offer
		 * and of the day, less what live quotes hold, and out of the free units.
		 * With a 0, why it trades nothing that way.
		 */
		can: Both<Able>;
	}[];
	coins: {
		/** What a switch or a claim can take now. */
		free: Coins | null;
		/** Held by a payment, a claim or a switch, or of a kind that these do not take. */
		kept: Coins | null;
		unconfirmed: Coins | null;
		/** The bitcoin on the coins that carry units. No balance of the wallet's counts it. */
		withUnits: Coins | null;
		/** The free ones that pay for a switch alone, and what that takes. */
		forSwitch: { count: number | null; leastSats: number };
		/** What the claims of payments may take, and what is there for them. */
		spare: { ready: number; needed: number; coinSats: number } | null;
		/** Null while the operator has not asked the module to keep coins of the right size. */
		keep: AssetExtensionKeep | null;
		reason: Reason;
	};
	/** What the wallets are told that a payment through this node costs, and what the node charges. */
	terms: {
		stated: AssetForwardingTerms;
		charged: AssetForwardingTerms | null;
		reason: Reason;
	};
	warnings: AssetExtensionWarning[];
}

/** What the primary goes by. */
export interface Offered {
	offers: readonly AssetExtensionOffer[];
	/** The assets whose stored offers do not read. */
	unread: readonly string[];
	trades: Trades;
	prices: Prices;
	keeper: CoinKeeper;
}

/** The fewest spare coins beyond those that claims need: what one more payment may take. */
const SPARE_COINS = 4;
/** In sat/vB, while the engine names no rate. */
const FEE_RATE = 10;
/** The most coins that the flat fee pays for in a switch to bitcoin. The host takes the largest first. */
const COINS_AT_ONCE = 8;
const SIDES = ['out', 'in'] as const;
const MOST_UNITS = 2n ** 64n - 1n;
const NOTHING: Both<bigint> = { out: 0n, in: 0n };

/** Something that bounds a trade, and the most units that it leaves: undefined where that is not known. */
type Bound = [AssetExtensionCode, bigint | undefined];
/** The bound that something is, which is so or not. */
const when = (is: boolean | undefined): bigint | undefined =>
	is === undefined ? undefined : is ? MOST_UNITS : 0n;

const larger = (a: bigint, b: bigint): bigint => (a > b ? a : b);
const smaller = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const total = (all: readonly bigint[]): bigint =>
	all.reduce((sum, each) => sum + each, 0n);
const satsOf = (coins: readonly { sats: number }[]): bigint[] =>
	coins.map(({ sats }) => BigInt(sats));

/** What an offer trades in one direction, once `used` units of its cap are. */
export const limitsOf = (
	offer: AssetExtensionOffer,
	direction: Direction,
	used = 0n
): {
	cap: bigint;
	/** The most at a time: none where the operator chose a zero. */
	most: bigint;
	/** What is left of the cap. */
	left: bigint;
} => {
	const cap = BigInt(offer.dailyUnits[direction]);
	const limit = BigInt(
		direction === 'out' ? offer.maxUnitsOut : offer.maxUnitsIn
	);
	return { cap, most: smaller(limit, cap), left: larger(cap - used, 0n) };
};

/** Whether an offer sells units at all. */
export const sells = (offer: AssetExtensionOffer): boolean =>
	limitsOf(offer, 'out').most > 0n;
/** Whether this network takes the asset of an offer, as far as the units tell that this wallet has of it. */
export const isTaken = async (
	{ network: { limits }, adapter: { stores } }: ExtensionCore,
	{ assetId }: AssetExtensionOffer
): Promise<boolean> =>
	takesAsset(limits, stores.proofs, await stores.assets.listAssets(), assetId);

/** What there is of one asset. */
class Held {
	inChannels = 0n;
	onChain = 0n;
	/** The free coins of units, the largest first. */
	pieces: UnitCoin[] = [];
	switchable = 0n;
	coming = 0n;
	/** Whether a channel that does not close holds it. */
	live = false;
	/** The most units that one channel holds, of both sides together. */
	fullest = 0n;
	/** The channels that can switch back, with the units of the wallet in each: maybe none. */
	backs: { row: ConversionChannelInfo; units: bigint }[] = [];
	/** Every channel that does not close. */
	channels: NonNullable<AssetExtensionPrimary['assets'][0]['channels']> = [];
	/** What the wallets hold in them. */
	inUse = 0n;
	underWay: Both<{ units: bigint; msat: bigint }> = {
		out: { units: 0n, msat: 0n },
		in: { units: 0n, msat: 0n }
	};
	quoted: Both<bigint> = { out: 0n, in: 0n };
}
type HeldOf = (assetId: string) => Held;

/** An output that carries units. */
interface Anchor {
	outPoint: string;
	/** Its bitcoin is the primary's now. */
	isHome: boolean;
	/** What is on it, where no record of the wallet's says so yet. */
	sats?: bigint;
}
/** Fills in the units on chain, and those that come from channels that close. Answers the coins that carry units. */
const readOnChain = async (
	core: ExtensionCore,
	owed: readonly Owed[],
	held: HeldOf
): Promise<Anchor[]> => {
	const { freighter, stores } = core.adapter;
	// Read before the coins: what comes in between is then found among them,
	// and what a send changes in between is counted as it was.
	const receives = await freighter.listReceives();
	const moving = await core.sends.moving();
	const listed = await freighter.listUtxos();
	const { arriving, coins } = await arrivingOf(core, owed, listed);
	for (const { assetId, units } of arriving)
		if (assetId !== null) held(assetId).coming += units;
	const left = coins.map((coin) => moving.left(coin));
	for (const assets of [...left, ...moving.made.map(({ coin }) => coin.assets)])
		for (const each of assets)
			if (!each.refused) held(each.assetId).onChain += each.amount;
	const outPoints = new Set(
		coins
			.map(({ outPoint }) => outPoint)
			.filter((outPoint) => !moving.isSpent(outPoint))
	);
	const records = await stores.assets.listAssets({ unspentOnly: true });
	const home = records.filter(
		({ anchorOutPoint }) =>
			outPoints.has(anchorOutPoint) && moving.isFree(anchorOutPoint)
	);
	for (const assetId of new Set(records.map((record) => record.assetId))) {
		const here = held(assetId);
		const history = await historyLengths(stores.proofs, records, [assetId]);
		here.pieces = unitCoins(home, assetId, '', { history }).sort((a, b) =>
			a.units < b.units ? 1 : a.units > b.units ? -1 : a.history - b.history
		);
		here.switchable = mostInOneConversion(here.pieces);
	}
	for (const { address: paid, state, outputs } of receives) {
		if (state === tapfreighter.ReceiveState.Complete) continue;
		if (
			coins.some(({ outPoint }) =>
				outputs.some(({ anchorOutPoint }) => anchorOutPoint === outPoint)
			)
		)
			continue;
		const { assetId, amount } = address.decodeAddress(paid);
		held(assetId.toString('hex')).coming += amount;
	}
	return [
		...listed.map(({ outPoint }) => ({
			outPoint,
			isHome: outPoints.has(outPoint)
		})),
		...moving.made.map(({ coin: { outPoint }, sats }) => ({
			outPoint,
			isHome: true,
			sats: sats ?? undefined
		}))
	];
};

interface Channels {
	/** The most sats in a channel that can switch to an asset. */
	widest: bigint;
	/** Whether a channel holds units that do not read. */
	unreadable: boolean;
	/** Whether a channel is being switched. */
	switching: boolean;
}
/** Fills in the units in the channels, and what is under way in them. */
const readChannels = (
	channels: readonly Channel[],
	node: IAssetNode,
	service: AssetLightningService,
	trades: Trades,
	held: HeldOf
): Channels => {
	const found: Channels = {
		widest: 0n,
		unreadable: false,
		switching: false
	};
	for (const channel of channels) {
		const { view, word, conversion, over } = channel;
		if (over) continue;
		found.switching ||= isSwitching(channel);
		const row = channel.row as unknown as ConversionChannelInfo;
		const { host } =
			(conversion && service.conversionStatus(row.channelId)) || {};
		if (host?.role === 'giver' && host.state === 'signed' && host.trade) {
			const { underWay } = held(host.trade.assetId.toString('hex'));
			const side = underWay[row.auxiliary ? 'in' : 'out'];
			side.units += host.trade.units;
			// Below 0 where the units do not pay the fee: nothing goes out for them.
			if (host.trade.bitcoinMsat > 0n) side.msat += host.trade.bitcoinMsat;
		}
		if (!row.auxiliary) {
			// The engine gives a raw channel for an ordinary one, which never switches.
			if (
				word !== 'closing' &&
				!conversion &&
				!node.getRawChannel(row.channelId)
			)
				found.widest = larger(found.widest, row.fundingSatoshis);
			continue;
		}
		const [units, ...more] = view?.assets ?? [];
		const { local, remote } = units ?? {};
		if (more.length || local === undefined || remote === undefined) {
			found.unreadable = true;
			continue;
		}
		const here = held(units.assetId.toString('hex'));
		if (word === 'closing') continue;
		here.live = true;
		here.inChannels += local;
		here.inUse += units.amount - local;
		here.channels.push({
			channelId: row.channelId.toString('hex'),
			peer: row.peerPubkey,
			units: String(units.amount),
			own: String(local)
		});
		if (conversion) continue;
		here.fullest = larger(here.fullest, local + remote);
		here.backs.push({ row, units: remote });
	}
	for (const { assetId, direction, units, msat } of trades.underWay()) {
		const side = held(assetId).underWay[direction];
		side.units += units;
		side.msat += msat;
	}
	return found;
};

/** More than there is. */
const NO_SUCH_SUM = 2n ** 64n;
/** What it takes in coins, in sats, to switch each of the channels back, which is the fee at least. */
const wayBackSats = (
	{ backs }: Held,
	ask: rfq.FixedPoint,
	feeratePerKw: number
): bigint[] =>
	backs.map(({ row, units }) => {
		let worth = NO_SUCH_SUM;
		try {
			worth = unitsWorthMsat(units, ask);
		} catch {
			// At such a price they are worth more than any amount.
		}
		const keep = conversionKeepMsat(
			row.isOpener === true,
			row.fundingSatoshis,
			listingFacts(row, feeratePerKw)
		);
		const owed = (worth + keep - row.localBalanceMsat) / 1000n;
		// The reserve is a hundredth of what the coin adds to the channel too.
		return (
			larger(conversionFeeSats(feeratePerKw), (owed * 100n) / 99n) + BESIDE_FEE
		);
	});

/** What a look at a primary finds: the answer of `GET /primary`, and what it was made from. */
export interface PrimaryLook {
	view: AssetExtensionPrimary;
	/** The coins that hold an asset's units, without those that live quotes count on. */
	pieces(assetId: string): readonly UnitCoin[];
	coins?: BitcoinCoins;
	sponsor?: SponsorStatus;
}
export const lookAtPrimary = async (
	core: ExtensionCore,
	{ offers, unread, trades, prices, keeper }: Offered
): Promise<PrimaryLook> => {
	const assets = new Map<string, Held>();
	const held: HeldOf = (assetId) => {
		const here = assets.get(assetId) ?? new Held();
		assets.set(assetId, here);
		return here;
	};
	for (const { assetId } of offers) held(assetId);
	const warnings: AssetExtensionWarning[] = [];
	const warn = (
		code: AssetExtensionCode,
		about: Partial<AssetExtensionWarning> = {}
	): void => {
		warnings.push({
			code,
			assetId: null,
			direction: null,
			since: null,
			has: null,
			needs: null,
			...about
		});
	};
	/** What does not read leaves the rest of the answer as it is, and is told. */
	let unreadable = false;
	const read = async <T>(
		work: () => T | Promise<T>
	): Promise<T | undefined> => {
		try {
			return await work();
		} catch (error) {
			core.fault(error);
			unreadable = true;
			return undefined;
		}
	};

	const node = core.node();
	const service = core.service();
	// Before the wallet's outputs, as for `/state`.
	const channels =
		node &&
		service &&
		(await read(() => {
			const all = everyChannel(core, node, service);
			return {
				...readChannels(all, node, service, trades, held),
				owed: owedOf(
					core,
					node,
					service,
					all.filter(({ word }) => word === 'closing')
				)
			};
		}));
	const anchors = await read(() =>
		readOnChain(core, channels?.owed ?? [], held)
	);
	const locked = await read(() => core.adapter.tapAnchorValues());
	// The bitcoin of a claim that is in no block comes back with its units, and
	// that of an output which a send has spent lies elsewhere by now.
	for (const { outPoint, isHome, sats } of anchors ?? [])
		if (!isHome) locked?.delete(outPoint);
		else if (sats !== undefined) locked?.set(outPoint, sats);
	const coins = await read(() =>
		readCoins(core, new Set(anchors?.map(({ outPoint }) => outPoint)))
	);
	const { limits } = core.network;
	const named = await read(() => trades.named());
	const mostHeld = limits?.heldSats ?? null;
	let heldSats: number | undefined;
	if (channels)
		try {
			heldSats = Number((heldMsat(core, trades, prices) + 999n) / 1000n);
		} catch (error) {
			core.fault(error);
			unreadable ||= !!limits;
		}
	const today = await read(() => trades.today());
	for (const assetId of today?.keys() ?? []) held(assetId);
	const quoted = await read(() => trades.quoted());
	const quotedCoins = await read(() => trades.quotedCoins());
	for (const { assetId, direction, units } of quoted ?? [])
		if (units) held(assetId).quoted[direction] += units;
	const sponsor = await read(() => core.host.sponsorStatus());
	const wish = await read(() => keeper.wish());
	const records = wish && (await read(() => keeper.records()));
	const keep =
		wish &&
		(await read(() =>
			keeper.view(wish, {
				started: !!service,
				coins: anchors && coins,
				sponsor,
				switching: channels?.switching,
				quoting: quoted && isQuoting(quoted),
				records
			})
		));
	const stated = core.settings.forwardingTerms;
	const terms =
		node &&
		(await read(() => ({
			charged: chargedForwardingTerms(node),
			low: forwardingTermsBelow(node, stated).length > 0
		})));

	const feeratePerKw = Math.ceil(250 * (sponsor?.ratePerVbyte ?? FEE_RATE));
	const wayBack: bigint[] = [];
	const able = new Map<string, Both<Able>>();
	/** What an asset trades in one go: the least of its bounds, and where that is nothing the first of them that leaves nothing. */
	const leastOf = (bounds: readonly Bound[]): Able => {
		const none = bounds.find(([, units]) => units !== undefined && units <= 0n);
		if (none) return { units: '0', reason: none[0] };
		const known = bounds.flatMap(([, units]) => units ?? []);
		return known.length === bounds.length
			? { units: String(known.reduce(smaller)), reason: null }
			: {
					units: null,
					reason: service ? 'RECORDS_UNREADABLE' : 'ASSETS_STARTING'
				};
	};
	for (const offer of offers) {
		const { assetId } = offer;
		const here = held(assetId);
		const gap = prices.gap(assetId);
		if (gap) warn(gap.reason, { assetId, since: gap.since });
		const used = today?.get(assetId) ?? NOTHING;
		// An old price still says what is needed. Without any nothing does.
		const point = prices.last(assetId)?.point;
		const rates =
			point &&
			primaryRates({
				rate: () => point,
				spreadPpm: offer.spreadPpm
			} as PrimaryAssetPrice);
		const buys = (sats: bigint): bigint =>
			channels && rates?.bid.coefficient && limitsOf(offer, 'out').most
				? mostUnitsWithin(1000n * sats, rates.bid)
				: 0n;
		/** What the largest channel buys: a quote counts all of its capacity. */
		const bought = buys(channels?.widest ?? 0n);
		/** What of that one switch can take. */
		const taken = limits
			? smaller(bought, buys(BigInt(limits.mostSats)))
			: bought;
		/** With the units of its own that it brings beside them. */
		const filled =
			taken +
			smaller(
				(bought * BigInt(offer.room.sharePpm)) / 1_000_000n,
				BigInt(offer.room.maxUnits)
			);
		if (anchors && here.switchable < filled)
			warn('UNITS_SHORT', {
				assetId,
				direction: 'out',
				has: String(here.switchable),
				needs: String(filled)
			});
		// What the largest channel buys comes from a coin that holds it, else from several.
		const large = here.pieces.filter(({ units }) => units >= taken);
		const [youngest] = (large.length ? large : here.pieces)
			.map(({ history }) => conversionHistoryPercent(history))
			.sort((a, b) => a - b);
		if (bought && youngest >= CONVERSION_HISTORY_CUT)
			warn('HISTORY_LONG', {
				assetId,
				direction: 'out',
				has: youngest,
				needs: CONVERSION_HISTORY_CUT
			});
		// The quote for a way back counts every unit in the channel.
		const needs = { out: bought, in: larger(here.fullest, filled) };
		for (const direction of SIDES) {
			const { cap, most, left } = limitsOf(offer, direction, used[direction]);
			const need = needs[direction];
			// A zero that the operator chose is no shortage.
			if (!most) continue;
			const about = { assetId, direction, needs: String(need) };
			if (most < need) warn('LIMIT_LOW', { ...about, has: String(most) });
			else if (today && (left < need || left * 5n <= cap))
				warn('CAP_NEAR', { ...about, has: String(left) });
		}
		const isFit =
			!limits || !sells(offer) || (await read(() => isTaken(core, offer)));
		if (isFit === false) warn('ASSET_NOT_TAKEN', { assetId, direction: 'out' });
		const canOf = (direction: Direction, more: Bound[] = []): Able => {
			const { most, left } = limitsOf(offer, direction, used[direction]);
			return leastOf([
				['OFFER_MISSING', most],
				['PRIMARY_STOPPED', when(trades.stoppedAt() === null)],
				[gap?.reason ?? 'PRICE_MISSING', when(!gap)],
				['ROUTING_TERMS_LOW', when(terms && !terms.low)],
				['PRIMARY_DAILY_LIMIT', today && left],
				[
					'QUOTES_OUT',
					today && quoted && smaller(most, left) - here.quoted[direction]
				],
				...more
			]);
		};
		const unquoted =
			quotedCoins &&
			here.pieces.filter(({ outpoint }) => !quotedCoins.has(outpoint));
		/** What so many sats buy at the price that the wallets' units are counted by. */
		const worth = (sats: number): bigint =>
			point && sats > 0 ? mostUnitsWithin(1000n * BigInt(sats), point) : 0n;
		const ofLimits: Bound[] = limits
			? [
					[
						'WALLET_NOT_NAMED',
						when(named === undefined ? undefined : !!named?.length)
					],
					['SWITCH_ABOVE_LIMIT', worth(limits.mostSats)],
					[
						'PRIMARY_FULL',
						heldSats === undefined
							? undefined
							: worth(limits.heldSats - heldSats)
					]
				]
			: [];
		able.set(assetId, {
			out: canOf('out', [
				['ASSET_NOT_TAKEN', when(isFit)],
				['UNITS_SHORT', anchors && unquoted && mostInOneConversion(unquoted)],
				...ofLimits
			]),
			in: canOf('in')
		});
		if (rates && limitsOf(offer, 'in').most)
			wayBack.push(
				...((await read(() => wayBackSats(here, rates.ask, feeratePerKw))) ??
					[])
			);
	}
	if (limits && named === null && offers.some(sells))
		warn('WALLET_NOT_NAMED', { direction: 'out' });
	if (
		mostHeld !== null &&
		heldSats !== undefined &&
		heldSats * 5 >= mostHeld * 4
	)
		warn('PRIMARY_FULL', { direction: 'out', has: heldSats, needs: mostHeld });
	const offerOf = (assetId: string): AssetExtensionOffer | null =>
		offers.find((offer) => offer.assetId === assetId) ?? null;
	for (const [assetId, { live }] of assets) {
		const offer = offerOf(assetId);
		if (live && !(offer && limitsOf(offer, 'in').most))
			warn('OFFER_MISSING', { assetId, direction: 'in' });
	}
	const leastCoin = conversionFeeSats(feeratePerKw) + BESIDE_FEE;
	const free = coins && satsOf(coins.free);
	if (free) {
		const [largest = 0n] = free;
		if (largest < leastCoin)
			warn('NO_FREE_COIN', { has: Number(largest), needs: Number(leastCoin) });
		// For all the channels together, else for the one that takes the most.
		const short = [
			[total(free), total(wayBack)],
			[total(free.slice(0, COINS_AT_ONCE)), wayBack.reduce(larger, 0n)]
		].find(([has, needs]) => has < needs);
		if (short)
			warn('BITCOIN_SHORT', {
				direction: 'in',
				has: Number(short[0]),
				needs: Number(short[1])
			});
	}
	const spare = sponsor && {
		ready: sponsor.ready,
		needed: sponsor.needed,
		coinSats: Number(sponsor.coinSatoshis)
	};
	if (spare && spare.ready - spare.needed < SPARE_COINS)
		warn('SPARE_COINS_LOW', {
			has: Math.max(spare.ready - spare.needed, 0),
			needs: SPARE_COINS
		});
	if (terms?.low) warn('ROUTING_TERMS_LOW');
	for (const assetId of unread) warn('RECORDS_UNREADABLE', { assetId });
	if (unreadable || channels?.unreadable) warn('RECORDS_UNREADABLE');

	const both = <T>(of: (direction: Direction) => T): Both<T> => ({
		out: of('out'),
		in: of('in')
	});
	const countOf = (values: readonly bigint[] | undefined): Coins | null =>
		values ? { count: values.length, sats: Number(total(values)) } : null;
	const view: AssetExtensionPrimary = {
		now: core.settings.now(),
		stopped: trades.stoppedAt(),
		day: trades.date(),
		held: { sats: heldSats ?? null, mostSats: mostHeld },
		named: named ?? null,
		assets: [...assets].map(([assetId, here]) => {
			const offer = offerOf(assetId);
			const gap = offer && prices.gap(assetId);
			const last = prices.last(assetId);
			const used = today?.get(assetId) ?? NOTHING;
			const onChain = (units: bigint): string | null =>
				anchors ? String(units) : null;
			return {
				assetId,
				unit: core.names.of(assetId),
				offer,
				price: offer && {
					rate: last?.rate ?? null,
					time: last?.time ?? null,
					reason: gap?.reason ?? null,
					since: gap?.since ?? null
				},
				units: {
					inChannels: channels ? String(here.inChannels) : null,
					coming: channels ? onChain(here.coming) : null,
					onChain: onChain(here.onChain),
					total: channels
						? onChain(here.inChannels + here.coming + here.onChain)
						: null,
					inUse: channels ? String(here.inUse) : null,
					free: onChain(unitsOn(here.pieces)),
					pieces: anchors
						? here.pieces.map(({ units }) => String(units))
						: null,
					histories: anchors
						? here.pieces.map(({ history }) =>
								conversionHistoryPercent(history)
							)
						: null,
					quotedPieces:
						anchors && quotedCoins
							? here.pieces.filter(({ outpoint }) => quotedCoins.has(outpoint))
									.length
							: null,
					switchable: onChain(here.switchable),
					reason: !service
						? 'ASSETS_STARTING'
						: channels && anchors
							? null
							: 'RECORDS_UNREADABLE'
				},
				channels: channels ? here.channels : null,
				today: {
					...both((direction) => ({
						used: today ? String(used[direction]) : null,
						left:
							today && offer
								? String(limitsOf(offer, direction, used[direction]).left)
								: null
					})),
					reason: today ? null : 'RECORDS_UNREADABLE'
				},
				quoted: quoted
					? both((direction) => String(here.quoted[direction]))
					: null,
				underWay: channels
					? both((direction) => ({
							units: String(here.underWay[direction].units),
							sats: Number((here.underWay[direction].msat + 999n) / 1000n)
						}))
					: null,
				can: able.get(assetId) ?? both(() => leastOf([['OFFER_MISSING', 0n]]))
			};
		}),
		coins: {
			free: countOf(free),
			kept: countOf(coins && satsOf(coins.kept)),
			unconfirmed: countOf(coins && satsOf(coins.unconfirmed)),
			withUnits: countOf(locked && [...locked.values()]),
			forSwitch: {
				count: free?.filter((value) => value >= leastCoin).length ?? null,
				leastSats: Number(leastCoin)
			},
			spare: spare ?? null,
			keep: keep ?? null,
			reason: coins && locked ? null : 'RECORDS_UNREADABLE'
		},
		terms: {
			stated,
			charged: terms?.charged ?? null,
			reason: terms?.low
				? 'ROUTING_TERMS_LOW'
				: terms?.charged
					? null
					: 'TERMS_UNCHECKED'
		},
		warnings
	};
	return {
		view,
		pieces: (assetId) =>
			held(assetId).pieces.filter(
				({ outpoint }) => !quotedCoins?.has(outpoint)
			),
		coins,
		sponsor
	};
};
