import { courier, type tapgarden } from 'ts-tap';
import type {
	AssetExtensionLimits,
	AssetExtensionRole
} from './extension-networks';
import { within } from './extension-pass';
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
	/** Reaches the courier, for an app that goes through a proxy. The global `fetch` when left out. */
	fetch?: courier.CourierFetch;
	/**
	 * Who keeps a copy of the wallet's records: `'app'` when the app copies
	 * the wallet's database, or a function that is given what to keep. Left
	 * out, `/info` says that a backup is missing. No part of this version
	 * calls the function.
	 */
	backup?: 'app' | ((bundle: unknown) => unknown);
	/** What the engine's pool of fee coins may spend, each in place of the network's own limit. */
	limits?: Partial<AssetExtensionLimits>;
}

/** The options of an app's wallet, which holds its units in one channel with its primary. */
export interface AssetWalletOptions extends SharedOptions {
	role: 'wallet';
	/**
	 * The node ID of the wallet's primary, asked for each time it is needed.
	 * Left out, or while it answers none, `/assets` refuses with
	 * `NO_PRIMARY`; a channel that is there runs all the same.
	 */
	primaryPeer?: () => string | undefined | Promise<string | undefined>;
	/**
	 * Connects to the primary again, for an app whose engine does not. No
	 * part of this version calls it.
	 */
	reconnect?: (peer: string) => unknown;
}

/** The options of a primary, the node that converts for the wallets behind it. */
export interface AssetPrimaryOptions extends SharedOptions {
	role: 'primary';
	/**
	 * What one asset costs now, by its ID. No part of this version calls
	 * it, and a primary offers no asset yet.
	 */
	price?: (assetId: string) => unknown;
	/**
	 * The daemon's own routing options, which an extension is not told:
	 * wallets name them in the invoices they make. Left out, the engine's
	 * defaults, 1,000 msat, 1 millionth and 40 blocks.
	 */
	forwardingTerms?: AssetForwardingTerms;
}

export type AssetExtensionOptions = AssetWalletOptions | AssetPrimaryOptions;

/** The options once checked, with what was left out filled in where one value fits all. */
export interface ExtensionSettings {
	role: AssetExtensionRole;
	now: () => number;
	lock?: tapgarden.FlowLock;
	/** Refuses every courier but the app's own. */
	courier?: (address: string) => courier.UniverseRpcCourier;
	backup: 'app' | ((bundle: unknown) => unknown) | undefined;
	limits: Partial<AssetExtensionLimits>;
	primaryPeer?: AssetWalletOptions['primaryPeer'];
	reconnect?: AssetWalletOptions['reconnect'];
	price?: AssetPrimaryOptions['price'];
	forwardingTerms: AssetForwardingTerms;
}

/** Whose option each one is. */
const OPTIONS = new Map<string, AssetExtensionRole | 'both'>([
	['role', 'both'],
	['now', 'both'],
	['lock', 'both'],
	['courier', 'both'],
	['fetch', 'both'],
	['backup', 'both'],
	['limits', 'both'],
	['primaryPeer', 'wallet'],
	['reconnect', 'wallet'],
	['price', 'primary'],
	['forwardingTerms', 'primary']
]);
/** The most each limit may be: what the engine takes for a rate, and all the bitcoin there is. */
const MOST: AssetExtensionLimits = {
	claimFeeSats: 21e14,
	splitFeeSats: 21e14,
	totalFeeSats: 21e14,
	splitFeeRate: 10_000
};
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

const checkedLimits = (value: unknown): Partial<AssetExtensionLimits> => {
	if (value === undefined) return {};
	const limits = record('limits', value);
	only('limits', limits, MOST);
	const given = Object.entries(limits).filter(([, each]) => each !== undefined);
	for (const [name, each] of given)
		whole(`limits.${name}`, each, [
			1,
			MOST[name as keyof AssetExtensionLimits]
		]);
	return Object.fromEntries(given);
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
const bounded =
	(ask: courier.CourierFetch): courier.CourierFetch =>
	async (url, init): Promise<courier.FetchResponse> => {
		const inTime = async <T>(work: Promise<T>): Promise<T> => {
			const answer = await within(work, COURIER_MS, undefined);
			if (answer === undefined) throw new Error('The courier does not answer');
			return answer;
		};
		const response = await inTime(ask(url, init));
		return {
			ok: response.ok,
			status: response.status,
			json: () => inTime(response.json())
		};
	};

const checkedCourier = (
	value: unknown,
	fetcher: courier.CourierFetch | undefined
): ExtensionSettings['courier'] => {
	if (value === undefined) return undefined;
	const given = record('courier', value);
	only('courier', given, { address: '', endpoint: '' });
	const { address, endpoint } = given;
	if (typeof address !== 'string' || typeof endpoint !== 'string')
		return fail(
			'courier must name its address and the endpoint of its REST interface'
		);
	const build = (asked: string): courier.UniverseRpcCourier =>
		new courier.UniverseRpcCourier(asked, {
			fetch: bounded(
				fetcher ??
					((url, init): Promise<courier.FetchResponse> => fetch(url, init))
			),
			resolveEndpoint: (uri) => (uri === address ? endpoint : undefined),
			// A pass asks again later: it does not wait on the courier.
			retry: { attempts: 1 }
		});
	try {
		build(address);
	} catch (error) {
		fail(`courier does not read: ${(error as Error).message}`);
	}
	return build;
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
	if (backup !== undefined && backup !== 'app' && typeof backup !== 'function')
		fail("backup must be 'app' or a function");
	return {
		role,
		now,
		lock: callable('lock', options.lock),
		courier: checkedCourier(options.courier, callable('fetch', options.fetch)),
		backup,
		limits: checkedLimits(options.limits),
		primaryPeer: callable('primaryPeer', options.primaryPeer),
		reconnect: callable('reconnect', options.reconnect),
		price: callable('price', options.price),
		forwardingTerms: checkedTerms(options.forwardingTerms)
	};
};
