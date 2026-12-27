import { encoding, type store } from 'ts-tap';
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

/** The prefixes of the Umbrel app's older host: its own rows, its Lightning records, its long keys. */
const OLDER = ['h/', 'l/', 'T/'];

/** Refuses a database the older host has written to, before anything is written. */
export const refuseOlderRows = (rows: LightningStoreBackend): void => {
	const found = OLDER.filter((prefix) => rows.list(prefix).length);
	if (found.length)
		throw new AssetRefusal(
			'OLDER_RECORDS',
			`it has rows under ${found.join(' and ')}`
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
