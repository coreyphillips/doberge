import { EAddressType, toBitcoinJsNetwork } from 'beignet';
import { address, Psbt } from 'bitcoinjs-lib';
import { proof, type asset } from 'doberge';
import { AssetRefusal, type AssetExtensionCode } from './extension-codes';
import {
	isWhole,
	MOST_PERCENT,
	tableOf,
	totalOf,
	WISHES,
	type Coin,
	type CoinsTable,
	type CoinsWish,
	type Holding,
	type Split
} from './extension-coins-table';
import { channelsOf, type Channel } from './extension-reads';
import { ROWS } from './extension-rows';
import type { SwitchPhase } from './extension-standing';
import type { Trades } from './extension-trades';
import type { ExtensionCore } from './extension-types';
import { unwrap } from './keys';
import type { SponsorStatus } from './lightning-engine';

/** `coins.keep` of `GET /primary`: what is wanted, what is there of it, and what is done about the rest. */
export interface AssetExtensionKeep extends CoinsWish {
	/** The rate that the engine pays for claims now. The sizes of the coins go by it. */
	satPerVbyte: number | null;
	/** What all of the coins take. */
	needsSats: number | null;
	/**
	 * What one more payment has to bring for that, 0 where nothing is missing.
	 * It counts what has no block yet. Null while a channel is being switched
	 * too, since change of that comes back.
	 */
	missingSats: number | null;
	/** For how many of the channels there is enough. */
	enoughFor: number | null;
	/** The split that is under way. It is over with `needed` blocks. */
	split: {
		txid: string;
		feeSats: number;
		at: number;
		confirmations: number;
		needed: number;
	} | null;
	/** Why nothing is split though something is missing. */
	reason: AssetExtensionCode | null;
	/** What was split in the last 24 hours. */
	lastDay: { splits: number; feeSats: number } | null;
}

/** A coin of the wallet's that carries no units. */
export interface BitcoinCoin extends Coin {
	/** In display order. */
	txid: string;
	vout: number;
	script: Buffer;
	/** Of its block, 0 while it has none. */
	height: number;
}
export type BitcoinCoins = Record<
	'free' | 'kept' | 'unconfirmed',
	BitcoinCoin[]
>;

const isP2wpkh = (script: Buffer): boolean =>
	script.length === 22 && script[0] === 0;
/** P2WPKH or P2TR, which are all that a switch takes. */
const isNative = (script: Buffer): boolean =>
	isP2wpkh(script) || (script.length === 34 && script[0] === 0x51);

/** The coins that carry no units, by what can be done with them, the largest first. */
export const readCoins = async (
	{ adapter }: ExtensionCore,
	withUnits: ReadonlySet<string>
): Promise<BitcoinCoins> => {
	const coins: BitcoinCoins = { free: [], kept: [], unconfirmed: [] };
	for (const coin of await adapter.anchor.walletCoins()) {
		const { txid, vout, script, value, height } = coin;
		if (withUnits.has(`${txid}:${vout}`)) continue;
		const kept = coin.frozen !== undefined || !isNative(script);
		coins[kept ? 'kept' : height > 0 ? 'free' : 'unconfirmed'].push({
			txid,
			vout,
			script,
			height,
			sats: Number(value),
			claims: isP2wpkh(script)
		});
	}
	for (const each of Object.values(coins)) each.sort((a, b) => b.sats - a.sats);
	return coins;
};

/** Phases that end by themselves. Of the others nobody can say when. */
const ENDING: readonly SwitchPhase[] = ['agreeing', 'confirming', 'cancelling'];
/** Whether a channel is being switched, whose change comes back. */
export const isSwitching = ({ row, conversion }: Channel): boolean =>
	!!conversion &&
	ENDING.includes(conversion.phase) &&
	// The engine has it on record alone.
	!row.conversion?.orphan;

/** Whether a wallet may start a switch now. */
export const isQuoting = (quotes: ReturnType<Trades['quoted']>): boolean =>
	quotes.some(({ forSwitch, units }) => forSwitch && units > 0n);

/** What a look found. Left out is what did not read, or is not there yet. */
export interface CoinsFound {
	/** Whether the host runs. */
	started: boolean;
	coins?: BitcoinCoins;
	sponsor?: SponsorStatus;
	/** Whether a channel is being switched. */
	switching?: boolean;
	/** Whether a wallet has a quote that it may start a switch by. */
	quoting?: boolean;
	records?: CoinRecords;
}
/** What the module keeps of its splits. */
export interface CoinRecords {
	/** The one that is under way. */
	split?: SplitRow;
	/** Those of the last 24 hours. */
	day: Line[];
}

const KEEP = `${ROWS.app}coins/keep`;
const SPLIT = `${ROWS.app}coins/split`;
const DAY = `${ROWS.app}coins/day`;
/** Keep the size that the split actually made even if the sponsor rate changes. */
const CLAIM_COINS_CAP = `${ROWS.app}claim-coins`;
type CoinStorage = Pick<ExtensionCore['storage'], 'get'>;
const readRecord = <T>(
	storage: CoinStorage,
	key: string
): (T & { version: 1 }) | undefined => {
	const raw = storage.get(key);
	if (raw === null) return undefined;
	let row: (T & { version: 1 }) | undefined;
	try {
		row = JSON.parse(raw) as T & { version: 1 };
	} catch {
		// The text of the error would quote it in the log.
	}
	if (row?.version !== 1) throw new AssetRefusal('RECORDS_UNREADABLE');
	return row;
};
export const readClaimCoinsCap = (storage: CoinStorage): bigint => {
	const row = readRecord<{ smallSats: number }>(storage, CLAIM_COINS_CAP);
	if (!row) return 0n;
	if (!Number.isSafeInteger(row.smallSats) || row.smallSats <= 0)
		throw new AssetRefusal('RECORDS_UNREADABLE');
	return BigInt(row.smallSats);
};
export const readKeepWish = (storage: CoinStorage): CoinsWish | undefined => {
	const row = readRecord<CoinsWish & { wallets?: number }>(storage, KEEP);
	if (!row) return undefined;
	// The release before counted wallets, which had one channel each.
	const { wallets, channels = wallets, sats } = row;
	// With other numbers the search for what is missing would have no end.
	if (!isWhole(channels, WISHES.channels) || !isWhole(sats, WISHES.sats))
		throw new AssetRefusal('RECORDS_UNREADABLE');
	return { channels, sats };
};
const DAY_MS = 86_400_000;
/** The most splits in that time. */
const MOST_A_DAY = 3;
/** How long a split waits for wallets that may start a switch, one after the other. */
const QUOTES_MS = 3_600_000;
/** Reasons whose end no look at a block is sure to see, so the module looks again a minute later. */
const SOON: readonly (AssetExtensionCode | null)[] = [
	'SPLIT_AFTER_SWITCH',
	'SPLIT_AFTER_PAYMENT',
	'COINS_UNCONFIRMED'
];
/** From then on no block is expected to be replaced. */
const DEEP = 6;

interface SplitRow {
	version: 1;
	id: string;
	/** What it spends, with the height of its block. */
	coin: { txid: string; vout: number; script: string; height: number };
	feeSats: number;
	at: number;
	confirmations: number;
	/** The block since which its coin is on no chain. Left out while it is on one. */
	goneAt?: number;
	/** Once it is signed, all of it. Nothing else is ever sent. */
	signed?: { txid: string; tx: string };
	/** Nothing is left to do but to let its coin go. */
	ended?: true;
}
type SentRow = SplitRow & Required<Pick<SplitRow, 'signed'>>;
interface Line {
	txid: string;
	at: number;
	feeSats: number;
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
const idOf = (tx: proof.MsgTx): string =>
	Buffer.from(proof.txid(tx)).reverse().toString('hex');
const pointOf = ({
	txid,
	vout
}: Pick<BitcoinCoin, 'txid' | 'vout'>): asset.OutPoint => ({
	hash: Buffer.from(txid, 'hex').reverse(),
	index: vout
});
const txOf = ({ signed }: SentRow): proof.MsgTx =>
	proof.decodeTx(Buffer.from(signed.tx, 'hex'));
const isOut = (row: SplitRow | undefined): row is SentRow =>
	!!row?.signed && !row.ended;
const claimOf = ({ id }: SplitRow): string => `coins/${id}`;
const feesOf = (day: readonly Line[]): number =>
	day.reduce((sum, { feeSats }) => sum + feeSats, 0);

/** Whether a coin is one of those that the engine counts as ready for claims. */
const isReady = (
	{ claims, sats }: Coin,
	{ coinSatoshis }: SponsorStatus
): boolean => claims && sats >= coinSatoshis;
/** Whether the claims of payments would be short without a coin that is free now. An engine that takes no payments counts none as ready. */
const isNeeded = (coin: Coin, sponsor: SponsorStatus): boolean =>
	isReady(coin, sponsor) && Math.max(0, sponsor.ready - 1) < sponsor.needed;

/** Whether a coin is to be split, now or once fees are lower. */
const isDue = (table: CoinsTable, held: Holding): boolean =>
	!!(table.now(held) ?? table.later(held));

/** What is there now, and what there is once all that is on its way has a block. */
const holdingOf = (
	{ free, kept, unconfirmed }: BitcoinCoins,
	sponsor: SponsorStatus,
	split?: SplitRow
): Record<'held' | 'coming', Holding<BitcoinCoin>> => {
	const out = isOut(split) ? split : undefined;
	const isIts = ({ txid }: BitcoinCoin): boolean => txid === out?.signed.txid;
	// The wallet lists what a split made only at its next look at the chain.
	const isListed = [...free, ...kept, ...unconfirmed].some(isIts);
	const made =
		out && !isListed
			? txOf(out).txOut.map(({ value, pkScript }, vout) => ({
					txid: out.signed.txid,
					vout,
					script: pkScript,
					height: 0,
					sats: Number(value),
					claims: true
				}))
			: unconfirmed.filter(isIts);
	const ready = free.filter((coin) => isReady(coin, sponsor)).length;
	const more = Math.max(0, sponsor.ready - ready);
	const held = [...free, ...made];
	const others = unconfirmed.filter((coin) => !isIts(coin));
	return {
		held: { coins: held, kept: more },
		coming: { coins: [...held, ...others], kept: more }
	};
};

/** In vbytes, what an opening takes beside its coins, its change among it, and for each coin. */
const OPENING = 85;
const OPENING_COIN = 68;
/**
 * Whether openings of so many sats each, one after the other, leave the coins
 * as good as they are: the claims of payments have as many of the coins that
 * they need now, and there is enough for as many channels of the operator's
 * wish once the change is back. The engine takes the largest free coins first.
 */
export const canOpen = (
	{ free, kept, unconfirmed }: BitcoinCoins,
	openings: readonly number[],
	satPerVbyte: number,
	sponsor?: SponsorStatus,
	wish?: CoinsWish
): boolean => {
	const left = [...free];
	const change: BitcoinCoin[] = [];
	for (const sats of openings) {
		let over = -sats - OPENING * satPerVbyte;
		let last: BitcoinCoin | undefined;
		while (over < 0) {
			last = left.shift();
			if (!last) return false;
			over += last.sats - OPENING_COIN * satPerVbyte;
		}
		change.push({ ...last!, sats: Math.floor(over), claims: true });
	}
	if (!sponsor) return true;
	const taken = free
		.slice(0, free.length - left.length)
		.filter((coin) => isReady(coin, sponsor)).length;
	const { ready, needed } = sponsor;
	if (ready - taken < Math.min(ready, needed)) return false;
	if (!wish) return true;
	// The sponsor counts the wallet before the opening. Work out how many
	// ready coins it already keeps once. Counting the change instead of the
	// input here would appear to free or bind an unrelated claim coin.
	const before = holdingOf({ free, kept, unconfirmed }, sponsor).held;
	const table = tableOf(wish, sponsor);
	return (
		table.enoughFor({ coins: [...left, ...change], kept: before.kept }) >=
		table.enoughFor(before)
	);
};

/**
 * Splits what the wallet has into the coins that the operator wants, one coin
 * at a time and in one transaction. That is signed once, kept before it is
 * sent, and never replaced.
 */
export class CoinKeeper {
	/** Since when a split that is due waits for wallets with a quote. */
	private quotedSince?: number;

	constructor(
		private readonly core: ExtensionCore,
		private readonly trades: Trades,
		/** A split began, or is over. */
		private readonly changed: () => void
	) {}

	/** Undefined while the operator wants none. */
	wish(): CoinsWish | undefined {
		return readKeepWish(this.core.storage);
	}
	set(wish: CoinsWish | null): void {
		const { storage } = this.core;
		if (wish) storage.set(KEEP, JSON.stringify({ version: 1, ...wish }));
		else storage.delete(KEEP);
		this.core.ask();
	}
	records(): CoinRecords {
		const now = this.core.settings.now();
		const { splits = [] } = this.read<{ splits: Line[] }>(DAY) ?? {};
		return {
			split: this.read<SplitRow>(SPLIT),
			// By a clock that was ahead for a while one is of the future.
			day: splits.filter(({ at }) => Math.abs(now - at) < DAY_MS)
		};
	}

	view(
		wish: CoinsWish,
		{ started, coins, sponsor, switching, quoting, records }: CoinsFound
	): AssetExtensionKeep {
		const { split, day } = records ?? {};
		const table = sponsor && tableOf(wish, sponsor);
		const answer: AssetExtensionKeep = {
			...wish,
			satPerVbyte: sponsor?.ratePerVbyte ?? null,
			needsSats: table?.missing({ coins: [], kept: 0 }) ?? null,
			missingSats: null,
			enoughFor: null,
			split: isOut(split)
				? {
						txid: split.signed.txid,
						feeSats: split.feeSats,
						at: split.at,
						confirmations: split.confirmations,
						needed: DEEP
					}
				: null,
			reason: null,
			lastDay: day ? { splits: day.length, feeSats: feesOf(day) } : null
		};
		if (!started || !sponsor || !table)
			return { ...answer, reason: 'ASSETS_STARTING' };
		if (!coins || !day || switching === undefined || quoting === undefined)
			return { ...answer, reason: 'RECORDS_UNREADABLE' };
		const { held, coming } = holdingOf(coins, sponsor, split);
		return {
			...answer,
			missingSats: switching ? null : table.missing(coming),
			enoughFor: table.enoughFor(held),
			reason: split
				? null
				: this.next(wish, sponsor, table, {
						held,
						coming,
						switching,
						quoting,
						day
					}).reason
		};
	}

	/** Looks after the split that is under way, else makes the next. True while it has to look again soon. */
	async run(): Promise<boolean> {
		const { split: row, day } = this.records();
		if (row) {
			// The next one can be due as soon as this is over, and waits as long again.
			this.quotedSince = undefined;
			// One that is not out was left by a process that ended, and is let go.
			return isOut(row) ? this.follow(row) : this.letGo(row);
		}
		const wish = this.wish();
		if (!wish) return false;
		const { started, coins, sponsor, switching, quoting } = await this.find();
		if (!started || !sponsor) return true;
		const table = tableOf(wish, sponsor);
		const { held, coming } = holdingOf(coins, sponsor);
		// A gap between two quotes counts at this look alone, which then splits.
		this.quotedSince =
			quoting && isDue(table, held)
				? (this.quotedSince ?? this.core.settings.now())
				: undefined;
		const { split, reason } = this.next(wish, sponsor, table, {
			held,
			coming,
			switching,
			quoting,
			day
		});
		return split ? this.make(split, wish, sponsor) : SOON.includes(reason);
	}

	/** The split to make now, or why there is none although something is missing. */
	private next(
		{ channels }: CoinsWish,
		sponsor: SponsorStatus,
		table: CoinsTable,
		{
			held,
			coming,
			switching,
			quoting,
			day
		}: ReturnType<typeof holdingOf> &
			Required<Pick<CoinsFound, 'switching' | 'quoting'>> &
			Pick<CoinRecords, 'day'>
	): { split?: Split<BitcoinCoin>; reason: AssetExtensionCode | null } {
		const enough = table.enoughFor(held);
		if (enough === channels) return { reason: null };
		if (!isDue(table, held))
			return {
				reason: switching
					? 'SPLIT_AFTER_SWITCH'
					: table.enoughFor(coming) > enough || table.later(coming)
						? 'COINS_UNCONFIRMED'
						: 'COINS_SHORT'
			};
		if (this.trades.stoppedAt() !== null) return { reason: 'PRIMARY_STOPPED' };
		if (switching || this.waitsFor(quoting))
			return { reason: 'SPLIT_AFTER_SWITCH' };
		const split = table.now(held);
		if (!split) return { reason: 'SPLIT_FEES_HIGH' };
		if (
			day.length >= MOST_A_DAY ||
			100 * (feesOf(day) + split.feeSats) > MOST_PERCENT * totalOf(held.coins)
		)
			return { reason: 'SPLIT_DAY_LIMIT' };
		// No claim of a payment waits for a split: it is the split that waits.
		if (isNeeded(split.coin, sponsor)) return { reason: 'SPLIT_AFTER_PAYMENT' };
		return { split, reason: null };
	}
	/** Whether a split that is due waits for the quotes that wallets have, so long at the most. */
	private waitsFor(quoting: boolean): boolean {
		const now = this.core.settings.now();
		return quoting && Math.abs(now - (this.quotedSince ?? now)) < QUOTES_MS;
	}

	private async find(): Promise<
		Required<Omit<CoinsFound, 'sponsor' | 'records'>> &
			Pick<CoinsFound, 'sponsor'> & { withUnits: Set<string> }
	> {
		const { core } = this;
		const anchors = await core.adapter.freighter.listUtxos();
		const withUnits = new Set(anchors.map(({ outPoint }) => outPoint));
		const coins = await readCoins(core, withUnits);
		const node = core.node();
		const service = core.service();
		return {
			started: !!service,
			withUnits,
			coins,
			sponsor: core.host.sponsorStatus(),
			switching:
				!!node &&
				!!service &&
				channelsOf(core, node, service).some(isSwitching),
			quoting: isQuoting(this.trades.quoted())
		};
	}

	private async make(
		{ coin, sats, feeSats }: Split<BitcoinCoin>,
		wish: CoinsWish,
		sponsor: SponsorStatus
	): Promise<boolean> {
		const { adapter, settings, wallet } = this.core;
		const { anchor, chain } = adapter;
		const { txid, vout, script, height } = coin;
		const to = address.toOutputScript(
			unwrap(await wallet.getChangeAddress(EAddressType.p2wpkh)).address,
			toBitcoinJsNetwork(wallet.network)
		);
		const row: SplitRow = {
			version: 1,
			id: globalThis.crypto.randomUUID(),
			coin: { txid, vout, script: hex(script), height },
			feeSats,
			at: settings.now(),
			confirmations: 0
		};
		// Of two processes one alone finds none.
		if (!this.swap(undefined, row)) return true;
		let sent: SentRow | undefined;
		try {
			const psbt = Psbt.fromBase64(await this.claim(row, coin));
			for (const value of sats) psbt.addOutput({ script: to, value });
			if (await chain.isAnchorUnspent(pointOf(coin), script)) {
				const tx = await anchor.signTransfer(psbt.toBase64());
				const smallSats = 3 * Number(sponsor.coinSatoshis);
				if (await this.isStillRight(coin, wish))
					sent = this.keep(
						row,
						tx,
						sats.includes(smallSats) ? smallSats : undefined
					);
			}
		} finally {
			if (!sent) {
				await this.letGo(row);
				// Another process may have ended it before the claim was there.
				await anchor.releaseFunding(claimOf(row));
			}
		}
		return sent ? this.send(sent) : true;
	}
	/** Claims the coin for a split. Answers a PSBT that has it as its input. */
	private claim(row: SplitRow, coin: BitcoinCoin): Promise<string> {
		const { script, sats } = coin;
		return this.core.adapter.anchor.reserveSpliceBitcoin(claimOf(row), [
			{ ...pointOf(coin), script, value: BigInt(sats) }
		]);
	}
	/** Looks once more, now that the coin is claimed and nobody else can take it. */
	private async isStillRight(
		coin: BitcoinCoin,
		wish: CoinsWish
	): Promise<boolean> {
		const found = await this.find();
		const { started, sponsor, switching, quoting, withUnits } = found;
		return (
			JSON.stringify(this.wish()) === JSON.stringify(wish) &&
			this.trades.stoppedAt() === null &&
			started &&
			!switching &&
			!this.waitsFor(quoting) &&
			!withUnits.has(`${coin.txid}:${coin.vout}`) &&
			!!sponsor &&
			(!isReady(coin, sponsor) || sponsor.ready >= sponsor.needed)
		);
	}
	/** Keeps the signed transaction where the row is still this one's own, and counts it. */
	private keep(
		row: SplitRow,
		tx: proof.MsgTx,
		smallSats?: number
	): SentRow | undefined {
		const { at, feeSats } = row;
		const txid = idOf(tx);
		const sent = { ...row, signed: { txid, tx: hex(proof.encodeTx(tx)) } };
		const isKept = this.swap(row, sent, () => {
			this.count([...this.records().day, { txid, at, feeSats }]);
			if (
				smallSats !== undefined &&
				BigInt(smallSats) > readClaimCoinsCap(this.core.storage)
			)
				this.core.storage.set(
					CLAIM_COINS_CAP,
					JSON.stringify({ version: 1, smallSats })
				);
		});
		if (!isKept) return undefined;
		this.changed();
		return sent;
	}
	/** True where the server did not take it, which it may do later: that is no fault of the module. */
	private async send(row: SentRow): Promise<boolean> {
		try {
			await this.core.adapter.anchor.broadcast(txOf(row));
			return false;
		} catch (error) {
			this.core.fault(error);
			return true;
		}
	}

	/** Sends it until it has a block, and ends it once nothing can change that any more. */
	private async follow(row: SentRow): Promise<boolean> {
		const { chain } = this.core.adapter;
		const tx = txOf(row);
		const txid = proof.txid(tx);
		const tip = await chain.currentHeight();
		const state = await chain.transactionStatus(txid, tx.txOut[0].pkScript);
		const lost = state === 'absent' ? await this.lost(row, tip) : undefined;
		if (lost && tip - lost.since + 1 >= DEEP) return this.letGo(row, true);
		const confirmations =
			state === 'confirmed'
				? Math.max(1, tip - (await chain.txBlockHeight(txid)) + 1)
				: 0;
		if (confirmations >= DEEP) return this.letGo(row);
		const goneAt = lost?.goneAt;
		if (confirmations !== row.confirmations || goneAt !== row.goneAt)
			this.swap(row, { ...row, confirmations, goneAt });
		if (confirmations) return false;
		return !!lost || !(await this.holds(row)) || this.send(row);
	}
	/**
	 * Since which block it cannot confirm: another transaction has its coin, or
	 * that is on no chain. A server that catches up lacks the coin as well, so
	 * that counts from the coin's own block at the earliest, and anew once it
	 * was there.
	 */
	private async lost(
		{ coin, signed, goneAt }: SentRow,
		tip: number
	): Promise<{ since: number; goneAt?: number } | undefined> {
		const { chain } = this.core.adapter;
		const point = pointOf(coin);
		const script = Buffer.from(coin.script, 'hex');
		if ((await chain.transactionStatus(point.hash, script)) === 'absent') {
			const since = goneAt ?? Math.max(tip, coin.height);
			return { since, goneAt: since };
		}
		const spend = await chain.spender(point);
		return spend && idOf(spend.transaction) !== signed.txid
			? { since: spend.height || Infinity }
			: undefined;
	}
	/**
	 * Whether its coin is claimed for it. One that was let go by hand is claimed
	 * again, unless somebody else has it or payments need it.
	 */
	private async holds(row: SentRow): Promise<boolean> {
		const { adapter, host } = this.core;
		const { txid, vout } = row.coin;
		const { free } = await readCoins(this.core, new Set());
		const coin = free.find((each) => each.txid === txid && each.vout === vout);
		const sponsor = host.sponsorStatus();
		if (coin && sponsor && !isNeeded(coin, sponsor))
			await this.claim(row, coin);
		return adapter.anchor.reserves(claimOf(row), row.coin);
	}
	/** Ends it. The row goes last: until then the next look finds what is left to let go. */
	private async letGo(row: SplitRow, isLost = false): Promise<true> {
		const ended: SplitRow = { ...row, ended: true };
		// A process that is still at it finds a row that is not its own any more.
		const isMine = this.swap(row, ended, () => {
			if (!isLost) return;
			const { day } = this.records();
			this.count(day.filter(({ txid }) => txid !== row.signed?.txid));
		});
		if (!isMine) return true;
		await this.core.adapter.anchor.releaseFunding(claimOf(row));
		this.swap(ended, undefined);
		if (row.signed) this.changed();
		return true;
	}

	/** Writes the row where it still is what this one read or wrote last, and with it what `also` does. */
	private swap(
		before: SplitRow | undefined,
		after: SplitRow | undefined,
		also?: () => void
	): boolean {
		const { storage } = this.core;
		return storage.transaction(() => {
			const now = storage.get(SPLIT);
			if (now !== (before ? JSON.stringify(before) : null)) return false;
			if (after) storage.set(SPLIT, JSON.stringify(after));
			else storage.delete(SPLIT);
			also?.();
			return true;
		});
	}
	private count(splits: Line[]): void {
		this.core.storage.set(DAY, JSON.stringify({ version: 1, splits }));
	}
	private read<T>(key: string): (T & { version: 1 }) | undefined {
		return readRecord<T>(this.core.storage, key);
	}
}
