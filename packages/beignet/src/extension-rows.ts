import { encoding, type store } from 'doberge';
import { AssetRefusal } from './extension-codes';
import type { LightningStoreBackend } from './lightning-store';

/**
 * Where everything of the module's lies among the rows the engine gives its
 * extension: one copy of the wallet's database holds all of it.
 */
export const ROWS = {
	/** The Lightning host's records. */
	lightning: 'ln/',
	/** The assets, their proofs and the key counters. */
	assets: 't/',
	/** What the module keeps for itself. */
	app: 'app/1/'
} as const;

/*
 * An app's own page for assets, where it is an extension of the same name,
 * writes among the same rows: units under `ROWS.assets` by the same library,
 * what it keeps for itself under `h/`, which nobody else reads, and these two.
 */
/** The records of the asset channels of its own. */
const PAGE_LIGHTNING = 'l/';
/** Where it has put long keys. */
const PAGE_LONG = 'T/';

/**
 * Refuses a database with the page's own asset channels, before anything is
 * written: only the page can look after those. Once the module has records of
 * channels too it opens what it finds, since without it a daemon whose channel
 * holds an asset does not start.
 */
export const refuseOlderRows = (rows: LightningStoreBackend): void => {
	if (rows.list(PAGE_LIGHTNING).length && !rows.list(ROWS.lightning).length)
		throw new AssetRefusal(
			'OLDER_RECORDS',
			`it has rows under ${PAGE_LIGHTNING}`
		);
};

/*
 * The engine takes keys of at most 512 characters, and a receive is stored
 * under its whole address, which can be longer. A longer key goes under its
 * head and its hash, with the key itself before the value. No key of the
 * stores begins with a tilde (docs/stores.md), so the two never meet.
 */
const LONGEST = 300;
const HEAD = 160;
const LONG = '~/';
const rowKey = (key: string): string =>
	ROWS.assets +
	(key.length <= LONGEST
		? key
		: `${LONG}${key.slice(0, HEAD)}/${encoding
				.sha256(Buffer.from(key, 'utf8'))
				.toString('hex')}`);
const split = (value: string): [key: string, value: string] => {
	const end = value.indexOf('\n');
	return [value.slice(0, end), value.slice(end + 1)];
};

/** The extension's rows as the asset stores use them: a write of several is one transaction. */
export const assetBackend = (
	rows: LightningStoreBackend
): store.KeyValueBackend => ({
	async get(key): Promise<string | undefined> {
		const row = rows.get(rowKey(key));
		if (row === null) return undefined;
		if (key.length <= LONGEST) return row;
		const [name, value] = split(row);
		return name === key ? value : undefined;
	},
	async keys(prefix): Promise<string[]> {
		// No short key has a longer prefix, and the engine would refuse it.
		const short = (
			prefix.length <= LONGEST ? rows.list(ROWS.assets + prefix) : []
		)
			.map((row) => row.key.slice(ROWS.assets.length))
			.filter((key) => !key.startsWith(LONG));
		const long = rows
			.list(ROWS.assets + LONG + prefix.slice(0, HEAD))
			.map((row) => split(row.value)[0])
			.filter((key) => key.startsWith(prefix));
		return [...short, ...long];
	},
	async write(writes): Promise<void> {
		rows.transaction(() => {
			for (const { key, value } of writes)
				if (value === undefined) rows.delete(rowKey(key));
				else
					rows.set(
						rowKey(key),
						key.length <= LONGEST ? value : `${key}\n${value}`
					);
		});
	}
});

/** Puts the page's long keys where `assetBackend` looks for them: all of them, or none. */
const takeOver = (rows: LightningStoreBackend): void => {
	const found = rows.list(PAGE_LONG);
	if (!found.length) return;
	rows.transaction(() => {
		for (const { key, value } of found) {
			rows.set(ROWS.assets + LONG + key.slice(PAGE_LONG.length), value);
			rows.delete(key);
		}
	});
};

const shared = new WeakMap<object, store.KeyValueBackend>();
/**
 * The store of the units, for the module and an app's own page for assets
 * alike. It is one object for the same `storage`: the library takes turns by
 * it, and over two of them both could give out the same key, or take the same
 * coin. Each call looks for the page's long keys: a backup that a page restores
 * can bring some after the first.
 */
export const assetRows = (
	storage: LightningStoreBackend
): store.KeyValueBackend => {
	takeOver(storage);
	const made = shared.get(storage) ?? assetBackend(storage);
	shared.set(storage, made);
	return made;
};
