import type {
	AssetExtensionChannel,
	AssetExtensionRow,
	AssetExtensionState,
	AssetExtensionSwitch,
	AssetExtensionSwitchQuote
} from '../src/extension';
import {
	asset,
	ordinary,
	plain,
	PRIMARY,
	until,
	type ChannelRow
} from './extension-harness';
import {
	again as paysAgain,
	HELD,
	openWallet,
	type Asked,
	type Wallet
} from './extension-payments-fixture';
import { says, standInFor, type StandIn } from './extension-switch-fixture';
import { TEN_SAT } from './lightning-profile-fixture';

/*
 * A wallet of the module with several channels with one primary: an ordinary
 * one, one that can switch and holds bitcoin, and one for each of two assets.
 * Payments go over the real host, and each channel has a stand-in for what
 * switches it.
 */

/** The two assets that the wallet holds, and one more that its primary offers. */
export const A = HELD;
export const B = 'c3'.repeat(32);
export const C = 'd4'.repeat(32);
/** An asset that nobody here has heard of. */
export const NOBODYS = 'e5'.repeat(32);

/** What the listing says of a channel of 300,000 sats, whose primary opened it. */
const listed = (sats: bigint): Partial<ChannelRow> => ({
	isOpener: false,
	fundingSatoshis: 300_000n,
	localBalanceMsat: 1000n * sats,
	remoteBalanceMsat: 300_000_000n - 1000n * sats,
	feeratePerKw: 253
});
/** The wallet's bitcoin in each of its channels. */
export const SATS = { a: 6_550, b: 7_000, free: 20_000, ordinary: 200_000 };
/** This side's units of each asset, and the primary's. */
export const UNITS = {
	a: [5_000_000n, 1_000_000n] as [bigint, bigint],
	b: [300_000n, 200_000n] as [bigint, bigint]
};
const SEEDS = { a: 2, b: 3, free: 4, ordinary: 9 } as const;
type Place = keyof typeof SEEDS;

export interface Several extends Wallet {
	/** The ID of each channel. */
	ids: Record<Place, string>;
	/** The options that the module was given. */
	given: object;
	/** What switches each of them. */
	switching: Record<Exclude<Place, 'ordinary'>, StandIn>;
	/** The channel of an asset, for the units of a test that come over it. */
	over(assetId: string): NonNullable<Asked['over']>;
	/** How often the module has asked the app for its primary: once in a pass, in its last step. */
	named(): number;
}

export const offerOf = (assetId: string): Several['primary']['offers'][0] => ({
	assetId: Buffer.from(assetId, 'hex'),
	bid: TEN_SAT,
	ask: TEN_SAT
});
const idOf = (place: Place): string =>
	Buffer.alloc(32, SEEDS[place]).toString('hex');
const ready = (several: Several): Several => {
	const { wallet } = several;
	wallet.feeEstimates = { ...wallet.feeEstimates, timestamp: Date.now() };
	return several;
};

export const openSeveral = async (
	options: object = {},
	/** The primary, before anybody has asked it anything. */
	{
		offers = [A, B, C],
		silent = false
	}: { offers?: readonly string[]; silent?: boolean } = {}
): Promise<Several> => {
	let names = 0;
	const { primaryPeer = (): string => PRIMARY, ...others } = options as {
		primaryPeer?: () => string | undefined;
	};
	const given = {
		...others,
		primaryPeer: (): string | undefined => {
			names++;
			return primaryPeer();
		}
	};
	const wallet = await openWallet({
		options: given,
		online: false,
		channel: { units: UNITS.a, row: listed(BigInt(SATS.a)), theirs: true }
	});
	asset(wallet, SEEDS.b, {
		assetId: Buffer.from(B, 'hex'),
		units: UNITS.b,
		row: listed(BigInt(SATS.b)),
		theirs: true
	});
	plain(wallet, SEEDS.free, listed(BigInt(SATS.free)));
	ordinary(wallet, SEEDS.ordinary, listed(BigInt(SATS.ordinary)));
	Object.assign(wallet.primary, { offers: offers.map(offerOf), silent });
	wallet.node.peers.push({ pubkey: PRIMARY, remoteInit: {} });
	wallet.node.emit('peer:connect', PRIMARY);
	const [a, b, free] = wallet.channels;
	return ready(
		Object.assign(wallet, {
			ids: {
				a: idOf('a'),
				b: idOf('b'),
				free: idOf('free'),
				ordinary: idOf('ordinary')
			},
			switching: {
				a: standInFor(wallet, a),
				b: standInFor(wallet, b, Buffer.from(B, 'hex')),
				free: standInFor(wallet, free)
			},
			given,
			named: () => names,
			over: (assetId: string): NonNullable<Asked['over']> => {
				const place = holders.get(wallet.node)?.get(assetId);
				const seed = place ?? (assetId === A ? SEEDS.a : SEEDS.b);
				return {
					assetId,
					channel: wallet.node.channels.find(({ info }) =>
						info.channelId.equals(Buffer.alloc(32, seed))
					)!
				};
			}
		})
	);
};
/** The same wallet after the daemon was stopped, if it still ran, and started. */
export const again = async (several: Several): Promise<Several> => {
	const { ids, switching, over, named, given } = several;
	for (const standIn of Object.values(switching)) standIn.restarts();
	const next = await paysAgain(several, given);
	return ready(Object.assign(next, { ids, switching, over, named, given }));
};
/** Runs a pass from its first step to its last. */
export const passOf = async (several: Several): Promise<void> => {
	// One may be under way: the second to end from here on began after this.
	for (let i = 0; i < 2; i++) {
		const before = several.named();
		several.node.emit('block:processed', several.chain.height);
		await several.until(() => several.named() > before, 'the last step');
	}
};

/** By node, the seed of the channel that an asset was switched into. */
const holders = new WeakMap<object, Map<string, number>>();
let round = 10n;
/** What a switch makes of a channel, once the engine has adopted it. */
export const turned = (
	several: Several,
	place: Exclude<Place, 'ordinary'>,
	into: { assetId: string; units: [bigint, bigint]; sats: number } | number
): void => {
	const { channels, node, switching } = several;
	const at = channels.findIndex(
		({ channelId }) => channelId.toString('hex') === idOf(place)
	);
	const own = node.channels.findIndex(
		({ info }) => info.channelId.toString('hex') === idOf(place)
	);
	if (own >= 0) node.channels.splice(own, 1);
	if (typeof into === 'number')
		plain(several, SEEDS[place], listed(BigInt(into)));
	else {
		const { assetId, units, sats } = into;
		asset(several, SEEDS[place], {
			assetId: Buffer.from(assetId, 'hex'),
			units,
			row: listed(BigInt(sats)),
			theirs: true,
			round: ++round
		});
		holders.set(
			node,
			(holders.get(node) ?? new Map<string, number>()).set(
				assetId,
				SEEDS[place]
			)
		);
		switching[place].holds = Buffer.from(assetId, 'hex');
	}
	const row = channels.pop()!;
	channels.splice(at, 1, row);
	says(switching[place], row);
};

export const stateOf = (
	several: Pick<Several, 'get'>
): Promise<AssetExtensionState> => several.get('/state');
/** The row of one asset. */
export const rowOf = async (
	several: Pick<Several, 'get'>,
	assetId: string
): Promise<AssetExtensionRow> => {
	const row = (await stateOf(several)).assets.find(
		(each) => each.assetId === assetId
	);
	if (!row) throw new Error(`/state has no row for ${assetId}`);
	return row;
};
/** What a row says at a glance. */
export const brief = ({
	assetId,
	offered,
	stage,
	reason,
	balance
}: AssetExtensionRow): unknown[] => [
	assetId,
	offered,
	stage,
	reason,
	balance?.units
];
export const channelIds = (channels: AssetExtensionChannel[]): string[] =>
	channels.map(({ channelId }) => channelId);

/** Runs a pass, and waits for the wallet to have the primary's list. */
export const listedBy = async (several: Several): Promise<void> => {
	several.node.emit('block:processed', several.chain.height);
	await until(
		async () => typeof (await stateOf(several)).offers?.at === 'number',
		'the list of the primary'
	);
};

export const quoteOf = (
	several: Several,
	from: string,
	to: string,
	more: object = {}
): Promise<AssetExtensionSwitchQuote> =>
	several.post('/switch/quote', { from, to, ...more });
export const startOf = (
	several: Several,
	{ quoteId }: { quoteId: string }
): Promise<AssetExtensionSwitch> => several.post('/switch/start', { quoteId });
export const standing = (
	several: Several,
	{ quoteId }: { quoteId: string }
): Promise<AssetExtensionSwitch> => several.get(`/switch/status?id=${quoteId}`);
