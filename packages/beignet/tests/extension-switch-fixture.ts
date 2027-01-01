import { TapError } from 'doberge';
import type {
	AssetExtensionOptions,
	AssetExtensionSwitch,
	AssetExtensionSwitchQuote
} from '../src/extension';
import { OVER } from '../src/extension-standing';
import {
	BeignetLightningErrorCode,
	type AssetConversionCheck,
	type AssetConversionNeeds,
	type AssetConversionQuoteView,
	type AssetConversionReason,
	type AssetConversionStart,
	type AssetConversionStatusView,
	type AssetConversionTrade
} from '../src/lightning';
import {
	conversionAttemptKey,
	conversionDigestKey,
	type ConversionAttemptRecord
} from '../src/lightning-dual-conversion-store';
import type { IConversionStatus } from '../src/lightning-engine';
import {
	AssetLightningService,
	type AssetLightningEvent
} from '../src/lightning-service';
import {
	asset,
	boot,
	type Booted,
	type ChannelRow,
	newRows,
	plain,
	PRIMARY,
	type Rows,
	SOME_TXID,
	viewOf,
	wayTo
} from './extension-harness';
import { FUNDED_ASSET } from './lightning-fakes';

/** The asset the wallet switches to, or holds. */
export const ASSET = FUNDED_ASSET.toString('hex');
/** Another one. */
export const OTHER = 'c3'.repeat(32);
/** The transaction of every switch here. */
export const TXID = SOME_TXID;
/** What a peer wrote. No app is ever told it. */
export const PEER_TEXT = 'what the peer wrote';
/** The clock of every wallet here, in milliseconds. */
export const START = 1_800_000_000_000;
export const DAY = 86_400_000;

const hex = (bytes: Buffer): string => bytes.toString('hex');
const bytes = (id: string): Buffer => Buffer.from(id, 'hex');

/**
 * What a switch trades: by the quote, and in the end. What the wallet gives is
 * the same in both. The bitcoin is no whole number of sats.
 */
export const TRADES = {
	asset: {
		about: { units: 5_890_000n, bitcoinMsat: 589_500_900n },
		exact: { units: 5_889_992n, bitcoinMsat: 589_500_123n },
		receiveUnits: 2_000_000n
	},
	bitcoin: {
		about: { units: 5_000_000n, bitcoinMsat: 495_500_999n },
		exact: { units: 5_000_000n, bitcoinMsat: 495_400_700n },
		receiveUnits: 0n
	}
} as const;
type Trade = Pick<AssetConversionTrade, 'units' | 'bitcoinMsat'>;
interface Trades {
	about: Trade;
	exact: Trade;
	receiveUnits: bigint;
}
/** The channel of each wallet here, as the engine lists it: 600,000 sats of the wallet's. */
export const LISTED = {
	isOpener: true,
	fundingSatoshis: 1_000_000n,
	localBalanceMsat: 600_000_000n,
	remoteBalanceMsat: 400_000_000n,
	feeratePerKw: 253
};
/** The flat fee at six sats a vbyte, one and a half times the fast estimate here. */
export const FEE_SATS = 4_500;

/** A daemon's life over its database, which a test can end between two commits. */
export interface Life {
	rows: Rows;
	commits: number;
	/** It ends as soon as this many are done. */
	endsAfter?: number;
	over: boolean;
	/** The disk takes nothing more, and the daemon goes on. */
	full?: boolean;
}
export const lifeOf = (inner: Rows): Life => {
	const life: Life = { rows: inner, commits: 0, over: false };
	let inTransaction = false;
	let wrote = false;
	const commit = (): void => {
		life.commits++;
		if (life.commits === life.endsAfter) life.over = true;
	};
	const calls: Record<string, (run: () => unknown) => unknown> = {
		// One that only read is no commit.
		transaction: (run) => {
			inTransaction = true;
			wrote = false;
			try {
				const answer = run();
				if (wrote) commit();
				return answer;
			} finally {
				inTransaction = false;
			}
		}
	};
	calls.saveMetadata = calls.deleteMetadata = (run): unknown => {
		if (life.full) throw new Error('the disk is full');
		const answer = run();
		wrote = true;
		if (!inTransaction) commit();
		return answer;
	};
	life.rows = new Proxy(inner, {
		get(target, name): unknown {
			const value: unknown = Reflect.get(target, name);
			if (typeof value !== 'function') return value;
			const call = calls[String(name)];
			return call
				? (...args: unknown[]): unknown => call(() => value.apply(target, args))
				: value.bind(target);
		}
	});
	return life;
};

/** A switch of the channel as the host and the engine have it. */
export interface Attempt {
	attempt: string;
	quoteId: string;
	to: string;
	state: IConversionStatus['state'];
	/** This side agreed to its terms. The host has no record of one that it refused itself. */
	agreed: boolean;
	txid?: string;
	held?: true;
	traded?: 'nothing' | 'everything';
	close?: 'open' | 'asset' | 'bitcoin';
	reasonCode?: AssetConversionReason;
	/** The engine has adopted it, and the host has still to take it over. */
	behind?: true;
}
const RUNNING: readonly string[] = ['pending', 'released', 'funded'];
/** What the real host keeps of an attempt that this side agreed to. */
const recordOf = (
	{ attempt, quoteId, to, state }: Attempt,
	channelId: Buffer
): ConversionAttemptRecord => ({
	version: 1,
	attempt,
	channelId: hex(channelId),
	peer: PRIMARY,
	isInitiator: true,
	isOpener: true,
	direction: to === 'bitcoin' ? 'to-bitcoin' : 'to-asset',
	parent: {} as ConversionAttemptRecord['parent'],
	state:
		state === 'pending'
			? 'verified'
			: state === 'withdrawn'
				? 'abandoned'
				: 'signed',
	reference: quoteId,
	role: 'taker',
	...(state !== 'pending' && state !== 'withdrawn'
		? { finalDigest: digestOf(attempt) }
		: {})
});
/** The digest of the transaction that both sides have signed. */
const digestOf = (attempt: string): string =>
	attempt.slice(0, 32) + 'fd'.repeat(16);
/** What the host writes once it has taken over what the engine has adopted. */
export const takenOver = (status = 'confirmed'): string =>
	JSON.stringify({
		version: 1,
		status,
		blockHash: '00'.repeat(32),
		blockHeight: 121,
		imports: [],
		spends: []
	});

const refusal = (
	code: BeignetLightningErrorCode,
	{
		reason,
		needs,
		wait
	}: NonNullable<StandIn['no']> & Pick<NonNullable<StandIn['declines']>, 'wait'>
): TapError =>
	new TapError(code, PEER_TEXT, {
		details: { reason, ...(needs && { needs }), ...(wait && { wait }) }
	});

/**
 * The host of a switch in the place of the real one, for one channel. Its
 * record is in the wallet's database, as the real one's is; what the engine and
 * the primary know outlives the daemon.
 */
export class StandIn {
	/** The targets it was asked about, without the primary. */
	readonly checks: string[] = [];
	/** The quotes the primary was asked for. */
	readonly asks: { to: string; feeRate: number }[] = [];
	/** The quotes it was called to start. */
	readonly starts: string[] = [];
	/** What the wallet was to give, for each of them. */
	readonly amounts: (bigint | undefined)[] = [];
	/** What a start gives by now, where the channel is not as it was at the quote. */
	gives?: bigint;
	/** The trade of each switch, where it is not one of `TRADES`. */
	trade?: Trades;
	/** On the way back to bitcoin, what of its fee the wallet's bitcoin can pay. */
	spareSats?: bigint;
	/** What it sees in the way of a switch, besides one that runs. */
	no?: { reason: AssetConversionReason; needs?: AssetConversionNeeds };
	/** Why there is no quote, by the code of the host's error where that matters. */
	declines?: {
		reason: AssetConversionReason;
		code?: BeignetLightningErrorCode;
		/** The channel had its quotes for the day. */
		wait?: 'day';
	};
	/**
	 * What becomes of a start with nothing in its way. `agreed`: it is on
	 * record and answered. `refused`: the engine takes none. `reserved`: this
	 * side refuses it after the engine has given it an attempt. `ended`: it is
	 * on record, and over before the answer. `unsaid`: it goes on, and the
	 * answer is an error all the same.
	 */
	goes: 'agreed' | 'refused' | 'reserved' | 'ended' | 'unsaid' = 'agreed';
	/** What a call waits for first. */
	waits: Partial<Record<'check' | 'quote' | 'start', Promise<unknown>>> = {};
	/** Nobody can read what it has on record: the call throws, or says so. */
	unread?: 'throws' | 'says';
	private service?: { emit(event: AssetLightningEvent): void };
	/** The primary's last quote. */
	private given?: {
		id: string;
		channelId: Buffer;
		to: string;
		ends: number;
		used: boolean;
	};
	private made = 0;
	private readonly channelId: Buffer;
	private readonly record: string;

	constructor(
		private readonly life: Pick<Life, 'rows' | 'over'>,
		private readonly clock: { ms: number },
		public channel: ChannelRow,
		/** Its place among those of one wallet: no two have an ID in common. */
		private readonly place = 0,
		/** The asset that its channel holds, for a way back. */
		public holds: Buffer = FUNDED_ASSET
	) {
		this.channelId = channel.channelId;
		this.record = `stand-in${place || ''}`;
	}

	isFor(channelId: Buffer): boolean {
		return channelId.equals(this.channelId);
	}
	/** The asset that a switch to `to` trades. */
	private assetOf(to: string): Buffer {
		return to === 'bitcoin' ? this.holds : bytes(to);
	}

	runs(service: unknown): this {
		this.service = service as StandIn['service'];
		return this;
	}

	/** The oldest first. */
	private get all(): Attempt[] {
		return JSON.parse(
			viewOf(this.life.rows).get(this.record) ?? '[]'
		) as Attempt[];
	}
	get newest(): Attempt | undefined {
		return this.all.at(-1);
	}
	/** Writes down one that begins, or how the one of that ID stands now. */
	private write(attempt: Attempt): void {
		this.alive();
		const rows = viewOf(this.life.rows);
		const others = this.all.filter((each) => each.attempt !== attempt.attempt);
		rows.transaction(() => {
			rows.set(this.record, JSON.stringify([...others, attempt]));
			if (attempt.agreed)
				rows.set(
					`ln/${conversionAttemptKey(attempt.attempt)}`,
					JSON.stringify(recordOf(attempt, this.channelId))
				);
			if (attempt.agreed && attempt.state === 'adopted' && !attempt.behind)
				rows.set(this.digestKey(attempt.attempt), takenOver());
		});
	}
	/** Where the host's word on the transaction of a switch is. */
	digestKey(attempt = this.newest!.attempt): string {
		return `ln/${conversionDigestKey(digestOf(attempt))}`;
	}
	private alive(): void {
		if (this.life.over)
			throw new TypeError('The database connection is not open');
	}

	private tradeOf(to: string): Trades {
		return this.trade ?? TRADES[to === 'bitcoin' ? to : 'asset'];
	}

	private inTheWay(channelId: Buffer): StandIn['no'] {
		const { newest } = this;
		if (!channelId.equals(this.channelId)) return this.no;
		if (newest?.held) return { reason: 'held' };
		return newest && RUNNING.includes(newest.state)
			? { reason: 'in-progress' }
			: this.no;
	}

	async canConvert(
		channelId: Buffer,
		target: string | Buffer
	): Promise<AssetConversionCheck> {
		this.checks.push(Buffer.isBuffer(target) ? hex(target) : target);
		await this.waits.check;
		const no = this.inTheWay(channelId);
		const { spareSats } = this;
		return no
			? { ok: false, ...no }
			: {
					ok: true,
					...(target === 'to-bitcoin' &&
						spareSats !== undefined && { spareSats })
				};
	}

	async quoteConversion({
		channelId,
		asset: asked,
		feeRate
	}: {
		channelId: Buffer;
		asset?: Buffer;
		feeRate: number;
	}): Promise<AssetConversionQuoteView> {
		const to = asked ? hex(asked) : 'bitcoin';
		this.asks.push({ to, feeRate });
		const no = this.inTheWay(channelId);
		if (no) throw refusal(BeignetLightningErrorCode.ConversionRefused, no);
		await this.waits.quote;
		const { given, clock } = this;
		// One live quote a channel, as the primary has it.
		const busy =
			given?.channelId.equals(channelId) &&
			!given.used &&
			given.ends > clock.ms;
		const { declines = busy ? { reason: 'busy' as const } : undefined } = this;
		if (declines)
			throw refusal(
				declines.code ?? BeignetLightningErrorCode.ConversionRefused,
				declines
			);
		const id = String(++this.made).padStart(64, 'edcb'[this.place]);
		const seconds = Math.floor(clock.ms / 1000) + 120;
		this.given = { id, channelId, to, ends: seconds * 1000, used: false };
		const feeratePerKw = Math.ceil(250 * feeRate);
		return {
			quoteId: bytes(id),
			peer: bytes(PRIMARY),
			channelId,
			direction: asked ? 'to-asset' : 'to-bitcoin',
			assetId: this.assetOf(to),
			rate: { coefficient: 1_000_000_000n, scale: 0 },
			feeratePerKw,
			feeSats: BigInt(feeratePerKw * 3),
			expiresAt: BigInt(seconds),
			estimate: { ...this.tradeOf(to).about },
			receiveUnits: this.tradeOf(to).receiveUnits
		};
	}

	async startConversion({
		channelId,
		quoteId,
		gives
	}: {
		channelId: Buffer;
		quoteId: Buffer;
		gives?: bigint;
	}): Promise<AssetConversionStart> {
		const id = hex(quoteId);
		this.starts.push(id);
		this.amounts.push(gives);
		await this.waits.start;
		this.alive();
		const no = this.inTheWay(channelId);
		if (no) throw refusal(BeignetLightningErrorCode.ConversionRefused, no);
		const { given, goes } = this;
		if (given?.id !== id || given.used || given.ends <= this.clock.ms)
			throw refusal(BeignetLightningErrorCode.QuoteExpired, {
				reason: 'expired'
			});
		const { units, bitcoinMsat } = this.tradeOf(given.to).exact;
		const now =
			this.gives ??
			(given.to === 'bitcoin' ? units : (bitcoinMsat + 999n) / 1000n);
		if (gives !== undefined && gives !== now)
			throw refusal(BeignetLightningErrorCode.ConversionRefused, {
				reason: 'changed'
			});
		const failed = refusal(BeignetLightningErrorCode.ConversionRefused, {
			reason: goes === 'ended' ? 'offline' : 'failed'
		});
		if (goes === 'refused') throw failed;
		const agreed = goes !== 'reserved';
		const attempt = hex(
			Buffer.alloc(32, 0xa0 + 0x10 * this.place + this.starts.length)
		);
		this.write({
			attempt,
			quoteId: id,
			to: given.to,
			agreed,
			...(agreed && goes !== 'ended'
				? { state: 'pending' as const }
				: { state: 'withdrawn' as const, traded: 'nothing' as const }),
			...(goes === 'ended' && { reasonCode: 'offline' as const })
		});
		// The terms go out after the record is written.
		this.alive();
		given.used = agreed;
		if (goes !== 'agreed') throw failed;
		return {
			attempt: bytes(attempt),
			termsDigest: Buffer.alloc(32, 0xd1),
			direction: given.to === 'bitcoin' ? 'to-bitcoin' : 'to-asset',
			quoteId
		};
	}

	/** The engine's word on it, in the listing of the channel. */
	listed(): IConversionStatus | undefined {
		const { newest } = this;
		if (!newest) return undefined;
		const { state, attempt, to, txid, held } = newest;
		return {
			state,
			attempt,
			direction: to === 'bitcoin' ? 'to-plain' : 'to-asset',
			reason: PEER_TEXT,
			...(txid && { candidateTxid: txid }),
			...(held && { held })
		};
	}

	conversionStatus(asked: Buffer): AssetConversionStatusView | undefined {
		const { newest, channelId } = this;
		if (!asked.equals(channelId)) return undefined;
		if (this.unread === 'throws') throw new Error('disk');
		const engine = this.listed();
		if (this.unread)
			return {
				channelId,
				state: 'unreadable',
				engine: { state: 'unreadable' }
			};
		if (!newest || !engine) return undefined;
		const { state, to, txid, traded, close, reasonCode } = newest;
		// The engine holds a channel for good, the host until it is closed.
		const held = OVER.includes(this.channel.state) ? undefined : newest.held;
		return {
			channelId,
			state,
			attempt: bytes(newest.attempt),
			direction: to === 'bitcoin' ? 'to-bitcoin' : 'to-asset',
			reason: PEER_TEXT,
			...(reasonCode && { reasonCode }),
			...(traded && { traded }),
			...(close && { close }),
			...(held && { held, hold: 'refused' as const }),
			...(txid && { candidateTxid: txid }),
			engine,
			...(newest.agreed && {
				host: {
					state: 'signed' as const,
					role: 'taker' as const,
					quoteId: bytes(newest.quoteId),
					reason: PEER_TEXT,
					trade: {
						assetId: this.assetOf(to),
						...this.tradeOf(to).exact,
						feeSats: BigInt(FEE_SATS),
						rate: { coefficient: 1_000_000_000n, scale: 0 },
						receiveUnits: this.tradeOf(to).receiveUnits
					}
				}
			})
		};
	}

	/** A message or a block moves it on. The host says so, unless the event is lost. */
	moves(change: Partial<Attempt>, says = true): void {
		const next = { ...this.newest!, ...change };
		this.write(next);
		if (!says) return;
		const { attempt, to, state, held, close } = next;
		this.service!.emit({
			type: 'conversion',
			channelId: this.channelId,
			attempt: bytes(attempt),
			direction: to === 'bitcoin' ? 'to-bitcoin' : 'to-asset',
			state,
			...(held && { held }),
			...(close && { close })
		});
	}

	/** Neither the engine nor the host has a switch on record any more. */
	forgets(): void {
		const rows = viewOf(this.life.rows);
		for (const { key } of rows.list(`ln/${conversionAttemptKey('')}`))
			rows.delete(key);
		rows.delete(this.record);
	}

	/** What the engine and the host make at their start of what they find. */
	restarts(): void {
		// The engine names one that ended early only while it runs, and after that
		// the one before it.
		viewOf(this.life.rows).set(
			this.record,
			JSON.stringify(this.all.filter(({ agreed }) => agreed))
		);
		const { newest } = this;
		if (newest?.state === 'pending')
			this.write({
				...newest,
				state: 'withdrawn',
				traded: 'nothing',
				reasonCode: 'failed'
			});
	}
}

const STAND_INS = new WeakMap<object, StandIn[]>();
/** Has a stand-in switch one more channel of a wallet, whose listing has its word from then on. */
export const standInFor = (
	{
		node,
		life,
		clock
	}: Pick<Booted, 'node'> & {
		life: Pick<Life, 'rows' | 'over'>;
		clock: { ms: number };
	},
	channel: ChannelRow,
	holds?: Buffer
): StandIn => {
	const all = STAND_INS.get(node) ?? [];
	const standIn = new StandIn(life, clock, channel, all.length, holds);
	STAND_INS.set(node, [...all, standIn]);
	says(standIn, channel);
	return standIn;
};
/** Puts the word of a stand-in in the listing of its channel. */
export const says = (standIn: StandIn, channel: ChannelRow): void => {
	standIn.channel = channel;
	Object.defineProperty(channel, 'conversion', {
		configurable: true,
		get: () => standIn.listed()
	});
};
const CALLS = [
	'canConvert',
	'quoteConversion',
	'startConversion',
	'conversionStatus'
] as const;
/** Puts the stand-in of each wallet in the place of its host, until the answer is called. */
export const standInHosts = (): (() => void) => {
	const host = AssetLightningService.prototype as unknown as Record<
		string,
		unknown
	>;
	const real = CALLS.map((name) => host[name]);
	CALLS.forEach((name, index) => {
		host[name] = function (this: { node: object }, ...args: never[]): unknown {
			const all = STAND_INS.get(this.node);
			if (!all)
				return (real[index] as (...given: never[]) => unknown).apply(
					this,
					args
				);
			const [asked] = args as unknown as [Buffer | { channelId: Buffer }];
			const id = Buffer.isBuffer(asked) ? asked : asked.channelId;
			const standIn = (all.find((each) => each.isFor(id)) ?? all[0]).runs(this);
			return (standIn[name] as (...given: never[]) => unknown)(...args);
		};
	});
	return () =>
		CALLS.forEach((name, index) => {
			host[name] = real[index];
		});
};

/** The module over a wallet with one channel, and a stand-in for the host of its switches. */
export interface Wallet extends Booted {
	clock: { ms: number };
	life: Life;
	standIn: StandIn;
	channel: ChannelRow;
	/** How often the module has asked the app for its primary. */
	named(): number;
}
export const openWallet = async (
	given: {
		/** What its channel holds before the switch. */
		holds?: 'bitcoin' | 'asset';
		options?: object;
		/** The wallet that ran before over the same database and node. */
		after?: Wallet;
		/** False for one whose host does not start. */
		ready?: boolean;
		/** The chain server, and whether mainnet's rules hold. */
		on?: Pick<
			NonNullable<Parameters<typeof boot>[1]>,
			'chain' | 'mainnetRules'
		>;
	} = {}
): Promise<Wallet> => {
	const { after, ready = true } = given;
	const clock = after?.clock ?? { ms: START };
	const life = after?.life ?? lifeOf(newRows());
	after?.standIn.restarts();
	let names = 0;
	const booted = await boot(
		{
			role: 'wallet',
			primaryPeer: (): string => {
				names++;
				return PRIMARY;
			},
			now: () => clock.ms,
			...given.options
		} as AssetExtensionOptions,
		{
			rows: life.rows,
			closed: () => life.over,
			...given.on,
			...(after
				? { node: after.node, channels: after.channels, chain: after.chain }
				: {})
		}
	);
	if (!after) {
		if (given.holds === 'asset')
			asset(booted, 2, { units: [5_000_000n, 1_000_000n], row: LISTED });
		else plain(booted, 2, LISTED);
	}
	const channel = booted.channels[0];
	const standIn =
		after?.standIn ?? standInFor({ node: booted.node, life, clock }, channel);
	booted.wallet.feeEstimates = {
		...booted.wallet.feeEstimates,
		timestamp: Date.now()
	};
	await booted.until(
		async () => (await booted.get<{ ready: boolean }>('/info')).ready === ready,
		'the start'
	);
	return Object.assign(booted, {
		clock,
		life,
		standIn,
		channel,
		named: () => names
	});
};
/** The same wallet after the daemon was stopped, if it still ran, and started. */
export const again = async (
	wallet: Wallet,
	given: { options?: object; ready?: boolean } = {}
): Promise<Wallet> => {
	await wallet.stop();
	wallet.life.over = false;
	delete wallet.life.endsAfter;
	return openWallet({ after: wallet, ...given });
};

export const quote = (
	wallet: Wallet,
	to: string,
	more: object = {}
): Promise<AssetExtensionSwitchQuote> =>
	wallet.post('/switch/quote', { ...wayTo(to), ...more });
export const start = (
	wallet: Wallet,
	{ quoteId }: { quoteId: string }
): Promise<AssetExtensionSwitch> => wallet.post('/switch/start', { quoteId });
export const pathOf = ({ quoteId }: { quoteId: string }): string =>
	`/switch/status?id=${quoteId}`;
export const status = (
	wallet: Wallet,
	of: { quoteId: string }
): Promise<AssetExtensionSwitch> => wallet.get(pathOf(of));
let round = 1n;
/** A payment moves what the wallet has in the channel: msat, or units where it holds an asset. */
export const holdsNow = (wallet: Wallet, amount: bigint): void => {
	const { channel, channels, node } = wallet;
	if (!channel.auxiliary) channel.localBalanceMsat = amount;
	else {
		node.channels.pop();
		asset(wallet, 2, {
			units: [amount, 6_000_000n - amount],
			round: ++round
		});
		// The row is the same one, with the word of the stand-in on it.
		channels.pop();
	}
};

/** Runs a pass from its first step to its last. */
export const pass = async (wallet: Wallet): Promise<void> => {
	// One may be under way: the second to end from here on began after this.
	for (let i = 0; i < 2; i++) {
		const before = wallet.named();
		wallet.node.emit('block:processed', wallet.chain.height);
		await wallet.until(() => wallet.named() > before, 'the last step');
	}
};

/** What the events of a switch said, in order. */
export const told = ({ events }: Pick<Booted, 'events'>): object[] =>
	events
		.filter(({ name }) => name === 'assets:switch')
		.map(({ data }) => data as object);

/** The module's own waits, in milliseconds. */
export const WAITS = {
	/** For the host's check of what is in the way. */
	check: 3_000,
	/** For the host to take over a switch that has all its blocks, at first. */
	soon: 1_000,
	/** For the wallet's estimates. */
	fees: 5_000,
	/** For the host's answer to a start. */
	start: 6_000,
	/** For a quote. */
	quote: 20_000,
	/** For the app to connect a peer. */
	dial: 30_000
};
/**
 * Ends each wait of exactly this length at once, until the answer is called.
 * A module that waits for another length than that fails there.
 */
export const cutShort = (wait: number): (() => void) => {
	const real = globalThis.setTimeout;
	let waited = false;
	globalThis.setTimeout = ((run: () => void, ms?: number) => {
		if (ms !== wait) return real(run, ms);
		waited = true;
		return real(run, 20);
	}) as typeof setTimeout;
	return () => {
		globalThis.setTimeout = real;
		if (!waited) throw new Error(`nothing waited for ${wait} ms`);
	};
};
/** Something that a call can wait for until the test lets it go on. */
export const gate = (): { waits: Promise<void>; open: () => void } => {
	let open!: () => void;
	const waits = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { waits, open };
};
