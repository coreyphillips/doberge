import { courier, encoding, type tapgarden } from 'doberge';
import type { AssetExtensionRole } from './extension-networks';
import { within } from './extension-pass';
import type { AssetPriceSource } from './extension-price';
import type { AssetForwardingTerms } from './lightning-payments';

interface SharedOptions {
	/** Milliseconds since the Unix epoch. The system clock when left out. */
	now?: () => number;
	/**
	 * Keeps apart whatever works on the wallet's assets. Left out, a lock of
	 * this process, which is enough while one program has the database open.
	 */
	lock?: tapgarden.FlowLock;
	/**
	 * The proof courier the wallet's addresses name, and the http or https
	 * address its REST interface answers at. Left out, no unit can be sent
	 * to or from an address; channels need none.
	 */
	courier?: { address: string; endpoint: string };
	/**
	 * More proof couriers that the app knows, each like `courier`. Units go
	 * only to an address that names one of them all, told by host and port.
	 */
	couriers?: readonly { address: string; endpoint: string }[];
	/**
	 * Reaches the couriers, for an app that goes through a proxy. It must
	 * follow no redirect. The global `fetch` when left out.
	 */
	fetch?: courier.CourierFetch;
	/**
	 * `'app'` when the app copies the wallet's database. Left out, `/info`
	 * says that a backup is missing.
	 */
	backup?: 'app';
}

/** The options of an app's wallet, which holds each of its assets in a channel of its own with its primary. */
export interface AssetWalletOptions extends SharedOptions {
	role: 'wallet';
	/**
	 * The node ID of the wallet's primary, asked for each time it is needed.
	 * Left out, or while it answers none, `/assets` refuses with
	 * `NO_PRIMARY`; a channel that is there runs all the same.
	 */
	primaryPeer?: () => string | undefined | Promise<string | undefined>;
	/**
	 * Connects the node to `peer`, for an app whose node does not dial its
	 * peers again by itself. Asked while a switch needs the connection, and
	 * for ten minutes after its end: each side ends the connection as it
	 * takes the switch over.
	 */
	reconnect?: (peer: string) => unknown;
}

/** The options of a primary, the node that converts for the wallets behind it. */
export interface AssetPrimaryOptions extends SharedOptions {
	role: 'primary';
	/**
	 * What an asset trades at, asked for every 30 seconds. Left out, or while
	 * it answers none, the primary quotes nothing.
	 */
	price?: AssetPriceSource;
	/**
	 * The daemon's own routing options, which an extension is not told:
	 * wallets name them in the invoices they make. Left out, the engine's
	 * defaults, 1,000 msat, 1 millionth and 40 blocks.
	 */
	forwardingTerms?: AssetForwardingTerms;
}

export type AssetExtensionOptions = AssetWalletOptions | AssetPrimaryOptions;

/** A proof courier that the app knows. */
export interface KnownCourier {
	/** Its host and port, as the app names them. */
	host: string;
	endpoint: string;
}

/** The options once checked, with what was left out filled in where one value fits all. */
export interface ExtensionSettings {
	role: AssetExtensionRole;
	now: () => number;
	lock?: tapgarden.FlowLock;
	/** Those that the app knows, by host and port in small letters. */
	couriers: ReadonlyMap<string, KnownCourier>;
	/** Refuses every courier but those. What it asks goes by way of `through`. */
	courier?: (
		address: string,
		through?: (ask: courier.CourierFetch) => courier.CourierFetch
	) => courier.UniverseRpcCourier;
	/** The app's own courier, as the wallet's addresses name it. */
	courierAddress?: string;
	backup: 'app' | undefined;
	primaryPeer?: AssetWalletOptions['primaryPeer'];
	reconnect?: AssetWalletOptions['reconnect'];
	price?: AssetPriceSource;
	forwardingTerms: AssetForwardingTerms;
}

/** Whose option each one is. */
const OPTIONS = new Map<string, AssetExtensionRole | 'both'>([
	['role', 'both'],
	['now', 'both'],
	['lock', 'both'],
	['courier', 'both'],
	['couriers', 'both'],
	['fetch', 'both'],
	['backup', 'both'],
	['primaryPeer', 'wallet'],
	['reconnect', 'wallet'],
	['price', 'primary'],
	['forwardingTerms', 'primary']
]);
/** The bounds BOLT 7 gives a node's forwarding terms. */
const TERMS: { [name in keyof AssetForwardingTerms]: [number, number] } = {
	feeBaseMsat: [0, 0xffff_ffff],
	feeProportionalMillionths: [0, 0xffff_ffff],
	cltvExpiryDelta: [1, 0xffff]
};
const DEFAULT_TERMS: AssetForwardingTerms = {
	feeBaseMsat: 1000,
	feeProportionalMillionths: 1,
	cltvExpiryDelta: 40
};

const fail = (text: string): never => {
	throw new Error(`createAssetExtension: ${text}`);
};
const record = (name: string, value: unknown): Record<string, unknown> =>
	value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: fail(`${name} must be an object`);
const callable = <T>(name: string, value: T): T =>
	value === undefined || typeof value === 'function'
		? value
		: fail(`${name} must be a function`);
const whole = (name: string, value: unknown, [least, most]: number[]): void => {
	if (
		!Number.isSafeInteger(value) ||
		(value as number) < least ||
		(value as number) > most
	)
		fail(`${name} must be a whole number from ${least} to ${most}`);
};
/** Refuses a name `known` does not have, as the misspelt option it is. */
const only = (name: string, value: object, known: object): void => {
	for (const key of Object.keys(value))
		if (!Object.keys(known).includes(key))
			fail(`there is no option "${name}.${key}"`);
};

const checkedTerms = (value: unknown): AssetForwardingTerms => {
	if (value === undefined) return DEFAULT_TERMS;
	const terms = record('forwardingTerms', value);
	only('forwardingTerms', terms, TERMS);
	for (const [name, bounds] of Object.entries(TERMS))
		whole(`forwardingTerms.${name}`, terms[name], bounds);
	return { ...(terms as unknown as AssetForwardingTerms) };
};

/** How long a courier may take to answer. Whatever a pass asks it for holds up the rest of the pass. */
const COURIER_MS = 30_000;
/** A longer proof has more time: the signs of it that a slow line carries in a millisecond. */
const SIGNS_PER_MS = 5;
/** Asks the one that was named and nobody else, and waits no longer than that may take. */
const bounded =
	(ask: courier.CourierFetch): courier.CourierFetch =>
	async (url, init): Promise<courier.FetchResponse> => {
		const limit = COURIER_MS + (init.body?.length ?? 0) / SIGNS_PER_MS;
		const inTime = async <T>(work: Promise<T>): Promise<T> => {
			const answer = await within(work, limit, undefined);
			if (answer === undefined) throw new Error('The courier does not answer');
			return answer;
		};
		const response = await inTime(ask(url, { ...init, redirect: 'error' }));
		// An app's own fetch may have followed one all the same.
		if ((response as { redirected?: unknown }).redirected)
			throw new Error('The courier sends the wallet to another address');
		return {
			ok: response.ok,
			status: response.status,
			json: () => inTime(response.json())
		};
	};

const checkedCourier = (
	name: string,
	value: unknown,
	ask: courier.CourierFetch
): KnownCourier => {
	const given = record(name, value);
	only(name, given, { address: '', endpoint: '' });
	const { address, endpoint } = given;
	if (typeof address !== 'string' || typeof endpoint !== 'string')
		return fail(
			`${name} must name its address and the endpoint of its REST interface`
		);
	try {
		const { http } = new courier.UniverseRpcCourier(address, {
			fetch: ask,
			endpoint
		});
		const { host } = encoding.parseRequestUri(address)!;
		return { host, endpoint: http.endpoint };
	} catch (error) {
		return fail(`${name} does not read: ${(error as Error).message}`);
	}
};

const checkedCouriers = (
	{ courier: own, couriers: others = [] }: Partial<SharedOptions>,
	fetcher: courier.CourierFetch | undefined
): Pick<ExtensionSettings, 'courier' | 'couriers'> => {
	if (!Array.isArray(others)) return fail('couriers must be a list');
	const ask = bounded(
		fetcher ?? ((url, init): Promise<courier.FetchResponse> => fetch(url, init))
	);
	const couriers = new Map<string, KnownCourier>();
	for (const [name, value] of [
		...(own === undefined ? [] : [['courier', own] as const]),
		...others.map((each, n) => [`couriers[${n}]`, each] as const)
	]) {
		const given = checkedCourier(name, value, ask);
		const host = given.host.toLowerCase();
		const known = couriers.get(host);
		if (known && known.endpoint !== given.endpoint)
			fail(`${name} names ${host}, which has another endpoint already`);
		if (!known) couriers.set(host, given);
	}
	if (!couriers.size) return { couriers };
	return {
		couriers,
		courier: (address, through = (asks): courier.CourierFetch => asks) =>
			new courier.UniverseRpcCourier(address, {
				fetch: through(ask),
				resolveEndpoint: (_, host) =>
					couriers.get(host.toLowerCase())?.endpoint,
				// A pass asks again later: it does not wait on the courier.
				retry: { attempts: 1 }
			})
	};
};

/** The options as the module uses them. A mistake throws a text that names the option. */
export const checkOptions = (given: unknown): ExtensionSettings => {
	const options = record('options', given) as Partial<
		Omit<AssetWalletOptions, 'role'> & Omit<AssetPrimaryOptions, 'role'>
	> & { role?: unknown };
	const { role, now = Date.now, backup } = options;
	if (role !== 'wallet' && role !== 'primary')
		return fail("role must be 'wallet' or 'primary'");
	for (const [name, value] of Object.entries(options)) {
		if (value === undefined) continue;
		const owner = OPTIONS.get(name);
		if (!owner) fail(`there is no option "${name}"`);
		if (owner !== 'both' && owner !== role)
			fail(`"${name}" is an option of a ${owner}, and this is a ${role}`);
	}
	callable('now', now);
	let time: unknown;
	try {
		time = now();
	} catch {
		// A clock that throws tells no time either.
	}
	if (!Number.isFinite(time))
		fail('now must be a function that answers milliseconds');
	if (backup !== undefined && backup !== 'app') fail("backup must be 'app'");
	return {
		role,
		now,
		lock: callable('lock', options.lock),
		...checkedCouriers(options, callable('fetch', options.fetch)),
		courierAddress: options.courier?.address,
		backup,
		primaryPeer: callable('primaryPeer', options.primaryPeer),
		reconnect: callable('reconnect', options.reconnect),
		price: callable('price', options.price),
		forwardingTerms: checkedTerms(options.forwardingTerms)
	};
};
