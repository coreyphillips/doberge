import { address, courier, tapfreighter, type rfq } from 'doberge';
import { AssetRefusal, isNotYet } from './extension-codes';
import { CoinKeeper } from './extension-coins';
import { isWhole, WISHES, type CoinsWish } from './extension-coins-table';
import { within } from './extension-pass';
import { Prices } from './extension-price';
import {
	isTaken,
	limitsOf,
	primaryView,
	sells,
	sellsSeveral,
	type AssetExtensionPrimary
} from './extension-primary-view';
import { ROWS } from './extension-rows';
import { walletsMsat, worthMsat } from './extension-sold';
import type { Direction } from './extension-trades';
import type {
	ExtensionCore,
	ExtensionPart,
	ExtensionRequest
} from './extension-types';
import { calledBy } from './lightning-discovery';
import {
	forwardingTermsBelow,
	type PrimaryAssetPrice
} from './lightning-payments';

/** What a primary offers of one asset, as its operator typed it. Units are decimal strings. */
export interface AssetExtensionOffer {
	assetId: string;
	/** What it buys and sells beside the price, in millionths. */
	spreadPpm: number;
	/** The most units that live quotes may have it sell, and buy. None with a 0. */
	maxUnitsOut: string;
	maxUnitsIn: string;
	/** The most units that it sells, and buys, on one UTC day. */
	dailyUnits: Record<Direction, string>;
	/**
	 * The units of its own that it brings to a wallet's switch beside those it
	 * sells, so that the wallet can be paid at once: for one channel at most a
	 * share, in millionths, of what the whole channel buys, and at most so many.
	 */
	room: { sharePpm: number; maxUnits: string };
}

const MOST_OFFERS = 20;
const MOST_WALLETS = 1_000;
const MOST_SPREAD_PPM = 500_000;
const MILLION = 1_000_000;
const MOST_UNITS = 0xffff_ffff_ffff_ffffn;
/** Of a switch, what the primary brings beside the units it sells where the offer names no room. */
const ROOM_PPM = 500_000;
/** How long a quote lives. A wallet's own request may ask for less. */
export const QUOTE_SECONDS = 600;
/** How often the module asks for the prices and looks at what the operator must know. */
const EVERY_MS = 30_000;
/** How many addresses that nobody has paid yet one pass asks the chain for. The next pass asks for others. */
const LOOKED_FOR = 20;
/** How long a cancel waits for the module's start. The engine waits 15 seconds. */
const CANCEL_WAITS_MS = 10_000;

const OFFERS = `${ROWS.app}offer/`;

/** What the operator typed is named by its field alone. */
const bad = (text: string): never => {
	throw new AssetRefusal('INVALID_PARAMS', text);
};
const fieldsOf = (
	name: string,
	value: unknown,
	known: readonly string[]
): Record<string, unknown> => {
	if (value === null || typeof value !== 'object' || Array.isArray(value))
		return bad(`${name} must be an object`);
	if (Object.keys(value).some((field) => !known.includes(field)))
		bad(`${name} has no fields but ${known.join(', ')}`);
	return value as Record<string, unknown>;
};
const unitsOf = (name: string, value: unknown, fewest = 0n): string =>
	typeof value === 'string' &&
	/^(0|[1-9]\d{0,19})$/.test(value) &&
	BigInt(value) >= fewest &&
	BigInt(value) <= MOST_UNITS
		? value
		: bad(`${name} must be whole units from ${fewest} to 2^64-1, as a string`);
const wholeOf = (
	name: string,
	value: unknown,
	limits: readonly [number, number]
): number =>
	isWhole(value, limits)
		? value
		: bad(`${name} must be a whole number from ${limits.join(' to ')}`);
const assetIdOf = (value: unknown): string =>
	typeof value === 'string' &&
	/^[0-9a-f]{64}$/i.test(value) &&
	!/^0+$/.test(value)
		? value.toLowerCase()
		: bad('assetId must be 64 hex characters, and not all zeros');

const offerOf = (value: unknown): AssetExtensionOffer => {
	const given = fieldsOf('an offer', value, [
		'assetId',
		'spreadPpm',
		'maxUnitsOut',
		'maxUnitsIn',
		'dailyUnits',
		'room'
	]);
	const { dailyUnits, room } = given;
	// One number is the cap of each direction by itself.
	const daily: Record<string, unknown> =
		typeof dailyUnits === 'object' && dailyUnits !== null
			? fieldsOf('dailyUnits', dailyUnits, ['out', 'in'])
			: { out: dailyUnits, in: dailyUnits };
	if ((daily.out ?? null) === null || (daily.in ?? null) === null)
		throw new AssetRefusal('CAP_MISSING');
	const maxUnitsOut = unitsOf('maxUnitsOut', given.maxUnitsOut);
	const { sharePpm, maxUnits } =
		room === undefined
			? { sharePpm: ROOM_PPM, maxUnits: maxUnitsOut }
			: fieldsOf('room', room, ['sharePpm', 'maxUnits']);
	return {
		assetId: assetIdOf(given.assetId),
		spreadPpm: wholeOf('spreadPpm', given.spreadPpm, [0, MOST_SPREAD_PPM]),
		maxUnitsOut,
		maxUnitsIn: unitsOf('maxUnitsIn', given.maxUnitsIn),
		dailyUnits: {
			out: unitsOf('dailyUnits.out', daily.out),
			in: unitsOf('dailyUnits.in', daily.in)
		},
		room: {
			sharePpm: wholeOf('room.sharePpm', sharePpm, [0, MILLION]),
			maxUnits: unitsOf('room.maxUnits', maxUnits)
		}
	};
};
const offersOf = ({ body }: ExtensionRequest): AssetExtensionOffer[] => {
	const { offers } = fieldsOf('the body', body, ['offers']);
	if (!Array.isArray(offers) || offers.length > MOST_OFFERS)
		return bad(`offers must be a list of at most ${MOST_OFFERS}`);
	const checked = offers.map(offerOf);
	if (new Set(checked.map(({ assetId }) => assetId)).size !== checked.length)
		bad('offers must name each asset once');
	return checked;
};

/** Null takes the list away. */
const walletsOf = ({ body }: ExtensionRequest): string[] | null => {
	const { wallets } = fieldsOf('the body', body, ['wallets']);
	if (wallets === null) return null;
	if (!Array.isArray(wallets) || wallets.length > MOST_WALLETS)
		return bad(`wallets must be null or a list of at most ${MOST_WALLETS}`);
	const ids = (wallets as unknown[]).map((wallet) =>
		typeof wallet === 'string' && /^0[23][0-9a-f]{64}$/i.test(wallet)
			? wallet.toLowerCase()
			: bad('wallets must be node IDs, each of 66 hex characters')
	);
	return [...new Set(ids)];
};

/** Null takes the wish back. */
const wishOf = ({ body }: ExtensionRequest): CoinsWish | null => {
	const { keep } = fieldsOf('the body', body, ['keep']);
	if (keep === null) return null;
	const { wallets, sats } = fieldsOf('keep', keep, ['wallets', 'sats']);
	return {
		wallets: wholeOf('keep.wallets', wallets, WISHES.wallets),
		sats: wholeOf('keep.sats', sats, WISHES.sats)
	};
};

/** What the courier says of an asset it does not know, and the wallet where it asks nobody. */
const NOT_KNOWN: unknown[] = [
	courier.CourierErrorCode.ProofNotFound,
	tapfreighter.TapfreighterErrorCode.ProofNotFound
];
const addressFor = async (
	{ adapter: { freighter }, names, settings, fault }: ExtensionCore,
	{ body }: ExtensionRequest
): Promise<{ address: string }> => {
	const given = fieldsOf('the body', body, ['assetId', 'units']);
	const assetId = Buffer.from(assetIdOf(given.assetId), 'hex');
	const amount = BigInt(unitsOf('units', given.units, 1n));
	const proofCourierAddr = settings.courierAddress;
	if (proofCourierAddr === undefined) throw new AssetRefusal('COURIER_MISSING');
	const asset = await freighter
		.lookupAsset({ assetId, proofCourierAddr })
		.catch((error: { code?: unknown }): never => {
			if (NOT_KNOWN.includes(error?.code)) throw new AssetRefusal('NOT_FOUND');
			fault(error);
			throw new AssetRefusal('COURIER_UNREACHABLE');
		});
	names.learn(assetId.toString('hex'), calledBy(asset));
	const made = await freighter.createAddress({
		genesis: asset.genesis,
		groupKey: asset.groupKey,
		amount,
		proofCourierAddr,
		version: address.AddressVersion.V1
	});
	return { address: address.encodeAddress(made) };
};

/** Learns what the assets are called that the primary holds, from its own proofs of them. */
const nameHeld = async ({
	adapter: { freighter, stores },
	names,
	ask
}: ExtensionCore): Promise<void> => {
	const held = await stores.assets.listAssets({ unspentOnly: true });
	const looks = await Promise.allSettled(
		[...new Set(held.map(({ assetId }) => assetId))]
			.filter((id) => !names.complete(id))
			.map(async (id) => {
				const asset = await freighter.lookupAsset({
					assetId: Buffer.from(id, 'hex')
				});
				names.learn(id, calledBy(asset), true);
				// `/state` says it from now on, which the next pass tells the app.
				if (names.complete(id)) ask();
			})
	);
	for (const each of looks) if (each.status === 'rejected') throw each.reason;
};

/** What a primary offers, at what price and up to what limit, and what its operator must know. */
export const primarySide: ExtensionPart = {
	role: 'primary',
	routes: [
		{
			method: 'GET',
			path: '/primary',
			scopes: ['readonly'],
			summary:
				'What this primary offers and has, and what its operator has to look after'
		},
		{
			method: 'POST',
			path: '/primary/offers',
			summary:
				'Sets what is offered: the whole list, each asset with its limits'
		},
		{
			method: 'POST',
			path: '/primary/wallets',
			summary:
				'Names the wallets that the asset is sold to: the whole list of their node IDs'
		},
		{
			method: 'POST',
			path: '/primary/stop',
			summary: 'Refuses every new trade at once, until it is resumed'
		},
		{
			method: 'POST',
			path: '/primary/resume',
			summary: 'Trades again, once the app has given its prices anew'
		},
		{
			method: 'POST',
			path: '/primary/address',
			summary: 'An address for units of an asset, to stock this primary'
		},
		{
			method: 'POST',
			path: '/primary/coins',
			summary:
				'Has the module keep the bitcoin in coins of the right size, or no longer'
		}
	],
	events: ['primary'],
	attach(core) {
		const { settings, storage, adapter, network } = core;
		const { now, forwardingTerms } = settings;
		const policy = core.policy!;
		const trades = core.trades!;
		let offers: AssetExtensionOffer[] = [];
		let unread: string[] = [];
		let over = false;
		let timer: ReturnType<typeof setInterval> | undefined;

		/** What the app was told of last. */
		let told = '';
		/** Answers `GET /primary`, and tells the app when it warns of something else now. */
		const look = async (): Promise<AssetExtensionPrimary> => {
			const view = await primaryView(core, {
				offers,
				unread,
				trades,
				prices,
				keeper
			});
			const { stopped, warnings, coins } = view;
			const news = [
				stopped !== null && 'stopped',
				...warnings.map(({ code, assetId, direction }) =>
					[code, assetId, direction].join()
				),
				coins.keep?.reason,
				coins.keep?.split?.txid
			]
				.filter(Boolean)
				.join(' ');
			if (news !== told && !over) core.emit('primary', {});
			told = news;
			return view;
		};
		const lookAgain = (): void => {
			if (!over) void look().catch(core.fault);
		};
		const prices = new Prices({
			source: settings.price,
			now,
			assets: (): string[] => offers.map(({ assetId }) => assetId),
			changed: lookAgain,
			fault: core.fault
		});
		const keeper = new CoinKeeper(core, trades, lookAgain);

		/** What a quote may still commit the primary to. None where the count does not read. */
		const limit = (
			offer: AssetExtensionOffer,
			direction: Direction
		): bigint => {
			try {
				const used = trades.today().get(offer.assetId)?.[direction];
				const { most, left } = limitsOf(offer, direction, used);
				return most < left ? most : left;
			} catch {
				return 0n;
			}
		};
		/** The host reads each of these again at every quote. With `buysOnly` it sells none of the asset. */
		const entryOf = (
			offer: AssetExtensionOffer,
			buysOnly: boolean
		): PrimaryAssetPrice => ({
			asset: { assetId: Buffer.from(offer.assetId, 'hex') },
			rate: (): rfq.FixedPoint => {
				// An asset without a price stays on the list: one that is gone from
				// it tells the wallets to switch back, when none of them can.
				if (trades.stoppedAt() !== null)
					throw new AssetRefusal('PRICE_MISSING');
				if (forwardingTermsBelow(core.node()!, forwardingTerms).length)
					throw new AssetRefusal('ROUTING_TERMS_LOW');
				return prices.rate(offer.assetId);
			},
			spreadPpm: offer.spreadPpm,
			get maxUnitsOut(): bigint {
				return buysOnly ? 0n : limit(offer, 'out');
			},
			get maxUnitsIn(): bigint {
				return limit(offer, 'in');
			},
			startOfDay: {
				out: buysOnly ? 0n : limitsOf(offer, 'out').most,
				in: limitsOf(offer, 'in').most
			},
			lifetimeSeconds: QUOTE_SECONDS,
			conversionRoom: {
				sharePpm: offer.room.sharePpm,
				maxUnits: BigInt(offer.room.maxUnits)
			}
		});
		const load = (): void => {
			offers = [];
			unread = [];
			for (const { key, value } of storage.list(OFFERS))
				try {
					offers.push(offerOf(JSON.parse(value)));
				} catch {
					unread.push(key.slice(OFFERS.length));
				}
			// Nobody can say which one of several is meant: none is sold.
			const several = sellsSeveral(core, offers);
			policy.assets = offers.map((offer) => entryOf(offer, several));
		};
		load();
		/** Refuses offers that this network has no room for. */
		const requireAllowed = async (
			given: readonly AssetExtensionOffer[]
		): Promise<void> => {
			if (sellsSeveral(core, given))
				throw new AssetRefusal(
					'ONE_ASSET_ONLY',
					'maxUnitsOut is above 0 in more than one offer'
				);
			for (const offer of given)
				if (sells(offer) && !(await isTaken(core, offer)))
					throw new AssetRefusal('ASSET_NOT_TAKEN');
		};
		policy.sellsTo = (peer) => trades.sellsTo(peer.toString('hex'));
		policy.sells = (sale, beside): boolean => {
			if (!network.limits) return true;
			const { channelId } = sale;
			const held = walletsMsat(core, trades, prices, beside, channelId);
			if (
				held + worthMsat(prices, sale) >
				1000n * BigInt(network.limits.walletsSats)
			)
				return false;
			trades.sell(sale);
			return true;
		};

		const askAndLook = (): void => void prices.ask().then(lookAgain);
		void core.started.then(() => {
			if (over) return;
			timer = setInterval(askAndLook, EVERY_MS);
			// A process that has nothing else to do may end.
			(timer as { unref?: () => void }).unref?.();
			askAndLook();
		});

		// The engine asks for the cancel of a switch that does not confirm once,
		// soon after the daemon's start, and the host refuses until its own.
		const dual = core.host.attachment.auxiliaryChannels.dualFunding!;
		const cancel = dual.signConversionCancel!;
		dual.signConversionCancel = async (...args): ReturnType<typeof cancel> => {
			await within(core.started, CANCEL_WAITS_MS, undefined);
			return cancel(...args);
		};

		let turn = 0;
		return {
			handlers: {
				'GET /primary': look,
				'POST /primary/offers': async (
					request
				): Promise<AssetExtensionPrimary> => {
					const given = offersOf(request);
					if (network.limits) await requireAllowed(given);
					storage.transaction(() => {
						for (const { key } of storage.list(OFFERS)) storage.delete(key);
						for (const offer of given)
							storage.set(OFFERS + offer.assetId, JSON.stringify(offer));
					});
					prices.forget(offers.map(({ assetId }) => assetId));
					load();
					void prices.ask();
					return look();
				},
				'POST /primary/wallets': (request): Promise<AssetExtensionPrimary> => {
					trades.name(walletsOf(request));
					return look();
				},
				'POST /primary/stop': (): Promise<AssetExtensionPrimary> => {
					trades.stop();
					return look();
				},
				'POST /primary/resume': async (): Promise<AssetExtensionPrimary> => {
					// The stop may have been for a price that was wrong.
					prices.forget();
					trades.resume();
					await prices.ask();
					return look();
				},
				'POST /primary/address': (request) => addressFor(core, request),
				'POST /primary/coins': (request): Promise<AssetExtensionPrimary> => {
					keeper.set(wishOf(request));
					return look();
				}
			},
			steps: [
				// The freighter leaves alone an address that nobody has paid yet.
				{
					name: 'stock',
					async run(): Promise<boolean> {
						const { Registered, Complete } = tapfreighter.ReceiveState;
						const open = (await adapter.freighter.listAddresses()).filter(
							({ state }) => state !== Complete
						);
						const sent = open.filter(({ state }) => state !== Registered);
						const unpaid = open.filter(({ state }) => state === Registered);
						if (turn >= unpaid.length) turn = 0;
						const looks = await Promise.allSettled(
							[...sent, ...unpaid.slice(turn, turn + LOOKED_FOR)].map((each) =>
								adapter.freighter.receive(address.decodeAddress(each.address))
							)
						);
						turn += LOOKED_FOR;
						for (const each of looks)
							if (each.status === 'rejected' && !isNotYet(each.reason))
								throw each.reason;
						return sent.length > 0;
					}
				},
				{ name: 'names', run: () => nameHeld(core) },
				{ name: 'coins', run: () => keeper.run() }
			],
			stop(): void {
				over = true;
				clearInterval(timer);
				prices.stop();
			}
		};
	}
};
