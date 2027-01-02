import { createHash, randomBytes } from 'crypto';
import * as native from 'beignet/lightning';
import { encoding } from 'doberge';
import type {
	AssetExtensionHold,
	AssetExtensionHoldQuote,
	AssetExtensionOffer,
	AssetExtensionRow,
	AssetExtensionState
} from '../src/extension';
import {
	asset,
	boot,
	type Booted,
	type ChannelRow,
	type FakeChain,
	knownTx,
	newRows,
	ordinary,
	plain,
	PRIMARY,
	until
} from './extension-harness';
import {
	ASSET,
	coinOf,
	coins,
	NOON,
	offerOf,
	type Primary,
	primaryUp,
	put,
	RATE
} from './extension-primary-fixture';
import {
	type Life,
	lifeOf,
	says,
	standInFor,
	type StandIn
} from './extension-switch-fixture';
import { type FakeNode, FUNDED, nodeOn } from './lightning-fakes';

/*
 * A wallet of the module and its primary, each over a node of its own. What one
 * module says the other hears, and a fake engine between them opens channels,
 * moves the sats of a payment and adopts a switch, when a test lets it.
 */

/** The node ID of the wallet. That of the primary is `PRIMARY`. */
export const WALLET =
	'02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5';
export const A = ASSET;
export const B = 'c3'.repeat(32);
/** The wallet's bitcoin in its ordinary channel. */
export const ORDINARY = 200_000;
/** What the primary's free coins are, in sats. */
export const COINS = [2_000_000, 2_000_000, 900_000];

/** What the ID of a channel begins with that the primary's engine has no real one of yet. */
const TALKS = 0xee;
const { INCOMING, OUTGOING } = native.node.PaymentDirection;
const { COMPLETED, FAILED, PENDING } = native.node.PaymentStatus;

/** What the two engines know of a channel that the primary opened. */
export interface Opened {
	id: string;
	seed: number;
	sats: number;
	txid: string;
	/** By the block that it is in, once there is one. */
	height?: number;
	at: 'talked' | 'half' | 'signed' | 'open' | 'switched' | 'gone';
}
/** What becomes of a payment that the wallet makes to itself. `full` is its disk, and `dies` its process, before anything is sent. */
export type Ending =
	| 'paid'
	| 'fails'
	| 'hangs'
	| 'gives-up'
	| 'no-route'
	| 'unsent'
	| 'paid-unsaid'
	| 'dies'
	| 'full';
/** What the primary's module answers, as `World.ask` reads it. */
export interface Answered {
	refusal?: string;
	sats?: number;
	channelId?: string;
}
type Engine = FakeNode & Record<string, unknown>;
type Side = Booted & { life: Life };
/** The payment to itself, as a wallet's module asks for it. */
export interface Asked {
	fromChannelId: Buffer;
	toChannelId: Buffer;
	amountSats: bigint;
	maxFeeSats: bigint;
	onPaymentHash?: (hash: Buffer) => void;
}

const offered = (assetId: string): AssetExtensionOffer =>
	offerOf({
		assetId,
		room: { sharePpm: 500_000, maxUnits: '5000000' }
	});

export class World {
	readonly clock = {
		ms: NOON,
		get now(): number {
			return this.ms;
		},
		set now(ms: number) {
			this.ms = ms;
		}
	};
	readonly chain: FakeChain = { height: 120, down: false, blocks: {} };
	wallet!: Side;
	primary!: Primary & { life: Life };
	readonly opened: Opened[] = [];
	/** Each opening that the primary's module asked its engine for. */
	readonly opens: {
		peer: string;
		fundingSatoshis: bigint;
		announce?: boolean;
	}[] = [];
	/** Each payment that the wallet's module asked its engine for. */
	readonly pays: Asked[] = [];
	/** The channels that a side asked its engine to close. */
	readonly closes: string[] = [];
	/** Those that it closed by itself. */
	readonly forced: string[] = [];
	/** How the next payments end. Without one they are paid. */
	endings: Ending[] = [];
	/** The channel that the wallet hears of in the place of the one that the primary names. */
	hears?: Buffer;
	/** What the primary's module is asked that a test wants dropped, by its page kind. */
	deaf: number[] = [];
	/** The pages that the wallet asked for. */
	readonly pages: number[] = [];
	/** What the primary's engine refuses an opening with. */
	refusesOpening?: Error;
	/** The primary ends once its engine has the next opening for good, before its module has heard which channel it is. */
	diesOnceOpened = false;
	readonly standIns = new Map<string, StandIn>();
	private connected = true;
	private free: number[] = [];
	private named = 0;
	private made = 0;
	private readonly lives = {
		wallet: lifeOf(newRows()),
		primary: lifeOf(newRows())
	};
	private nodes!: { wallet: Engine; primary: Engine };
	private readonly rows = {
		wallet: [] as ChannelRow[],
		primary: [] as ChannelRow[]
	};
	/** Told of what switches a channel, as soon as that is open. */
	readies?: (standIn: StandIn) => void;
	/** Who waits for an answer of the primary's, by the token of the ask. */
	private readonly asked = new Map<string, (records: Buffer) => void>();
	/** Settles the payment that hangs. */
	settle?: (paid: boolean) => void;

	async open(
		given: {
			ordinary?: number | null;
			coins?: number[];
			offers?: AssetExtensionOffer[];
		} = {}
	): Promise<this> {
		const seconds = (): bigint => BigInt(Math.floor(this.clock.ms / 1000));
		this.nodes = {
			wallet: nodeOn(
				'regtest',
				[{ pubkey: PRIMARY, remoteInit: {} }],
				seconds
			) as Engine,
			primary: nodeOn(
				'regtest',
				[{ pubkey: WALLET, remoteInit: {} }],
				seconds
			) as Engine
		};
		this.link();
		this.free = given.coins ?? COINS;
		await this.startPrimary();
		const stock = await Promise.all(
			[1, 2, 3, 4].map((n) => coinOf(n, 9_000_000n))
		);
		for (const [n, coin] of stock.entries())
			await put(this.primary, coin, n < 2 ? {} : { assetId: B });
		await coins(this.primary, this.free);
		await this.primary.offer(...(given.offers ?? [offered(A), offered(B)]));
		const sats = given.ordinary === undefined ? ORDINARY : given.ordinary;
		if (sats !== null) this.addOrdinary(sats);
		await this.startWallet();
		return this;
	}

	private link(): void {
		const say =
			(to: 'wallet' | 'primary', from: string) =>
			(_peer: string, type: number, payload: Buffer): void => {
				if (to === 'primary') this.pages.push(payload[0]);
				if (to === 'primary' && this.deaf.includes(payload[0])) return;
				const token = payload.subarray(1, 17).toString('hex');
				if (to === 'wallet' && this.asked.has(token))
					return this.asked.get(token)!(payload.subarray(17));
				if (to === 'wallet' && payload[0] === 4 && this.hears) {
					const records = encoding.decodeTlvStream(payload.subarray(17));
					for (const each of records)
						if (each.type === 7n) each.value = this.hears;
					payload = Buffer.concat([
						payload.subarray(0, 17),
						encoding.encodeTlvStreamSorted(records)
					]);
				}
				setImmediate(() => {
					if (this.connected)
						this.nodes[to].emit('raw-custom-message', {
							peerPubkey: from,
							type,
							payload
						});
				});
			};
		const { wallet, primary } = this.nodes;
		wallet.sendRawCustomMessage = say('primary', WALLET);
		primary.sendRawCustomMessage = say('wallet', PRIMARY);
		primary.openChannelV2 = this.openChannelV2;
		primary.getChannelPolicy = (): object => ({
			feeBaseMsat: 1_000,
			feeProportionalMillionths: 1,
			cltvExpiryDelta: 40,
			source: 'default'
		});
		for (const node of [wallet, primary]) {
			const raw = node.getRawChannel as (id: Buffer) => unknown;
			// Until both have signed it the engine has it among the ordinary ones.
			node.getRawChannel = (id: Buffer): unknown =>
				this.opened.some(
					(each) => each.at === 'talked' && each.id === id.toString('hex')
				)
					? {}
					: raw(id);
			node.closeChannel = (id: Buffer): { ok: boolean } => {
				this.closes.push(id.toString('hex'));
				this.changes(this.find(id.toString('hex')), 'SHUTTING_DOWN');
				return { ok: true };
			};
			// One that the wallet has not signed is forgotten, and its coins are free.
			node.forceCloseChannel = (...[id]: unknown[]): { ok: boolean } => {
				const opened = this.find((id as Buffer).toString('hex'));
				this.forced.push(opened.id);
				this.changes(opened, opened.at === 'half' ? null : 'FORCE_CLOSED');
				return { ok: true };
			};
		}
		wallet.rebalanceChannel = this.rebalanceChannel;
	}

	async startPrimary(): Promise<void> {
		const life = this.lives.primary;
		const primary = await primaryUp({
			clock: this.clock,
			prices: new Map(
				[A, B].map((id) => [id, { rate: RATE, time: this.clock.ms }])
			),
			rows: life.rows,
			closed: () => life.over,
			node: this.nodes.primary,
			channels: this.rows.primary,
			chain: this.chain
		});
		this.primary = Object.assign(primary, { life });
		this.estimates(primary);
		// The fake wallet keeps them in memory.
		await coins(this.primary, this.free);
	}
	async startWallet(): Promise<void> {
		const life = this.lives.wallet;
		const wallet = await boot(
			{
				role: 'wallet',
				primaryPeer: (): string => {
					this.named++;
					return PRIMARY;
				},
				now: () => this.clock.ms
			},
			{
				rows: life.rows,
				closed: () => life.over,
				node: this.nodes.wallet,
				channels: this.rows.wallet,
				chain: this.chain
			}
		);
		this.wallet = Object.assign(wallet, { life });
		this.estimates(wallet);
		await wallet.until(
			async () => (await wallet.get<{ ready: boolean }>('/info')).ready,
			'the start of the wallet'
		);
		await wallet.until(
			async () => typeof (await this.state()).offers?.at === 'number',
			'the list of the primary'
		);
	}
	/** The fast estimate in sat/vB. A switch pays one and a half times as much. */
	private estimates(
		{ wallet }: Pick<Booted, 'wallet'>,
		fast = this.fast
	): void {
		wallet.feeEstimates = {
			...wallet.feeEstimates,
			fast,
			normal: Math.min(fast, 3),
			timestamp: Date.now()
		};
	}
	private fast = 4;
	fees(fast: number): void {
		this.fast = fast;
		for (const side of [this.wallet, this.primary]) this.estimates(side);
	}

	/** A daemon stops, as a process that ends does, and starts again. An opening that is only talked of is forgotten. */
	async restart(side: 'wallet' | 'primary'): Promise<void> {
		const here = this[side];
		await here.stop().catch((error: unknown) => {
			if (!here.life.over) throw error;
		});
		this.forget();
		here.life.over = false;
		delete here.life.endsAfter;
		if (side === 'wallet') {
			for (const standIn of this.standIns.values()) standIn.restarts();
			await this.startWallet();
		} else await this.startPrimary();
	}
	/** What is only talked of, both engines forget with the connection. */
	private forget(): void {
		for (const each of this.opened)
			if (each.at === 'talked') this.changes(each, null);
		for (const [at, { channelId }] of [
			...this.rows.primary.entries()
		].reverse())
			if (channelId[0] === TALKS) this.rows.primary.splice(at, 1);
	}
	connect(up: boolean): void {
		this.connected = up;
		if (!up) this.forget();
		for (const [side, peer] of [
			['wallet', PRIMARY],
			['primary', WALLET]
		] as const) {
			const node = this.nodes[side];
			node.peers.splice(0);
			if (up) node.peers.push({ pubkey: peer, remoteInit: {} });
			node.emit(up ? 'peer:connect' : 'peer:disconnect', peer);
		}
	}

	addOrdinary(sats: number, seed = 9): void {
		ordinary({ channels: this.rows.wallet, node: this.nodes.wallet }, seed, {
			isOpener: true,
			fundingSatoshis: 300_000n,
			localBalanceMsat: 1000n * BigInt(sats),
			remoteBalanceMsat: 1000n * BigInt(300_000 - sats),
			spendableOutboundMsat: 1000n * BigInt(sats)
		} as Partial<ChannelRow>);
		ordinary({ channels: this.rows.primary, node: this.nodes.primary }, seed, {
			peerPubkey: WALLET,
			isOpener: false,
			fundingSatoshis: 300_000n,
			localBalanceMsat: 1000n * BigInt(300_000 - sats),
			remoteBalanceMsat: 1000n * BigInt(sats)
		});
	}
	get ordinary(): ChannelRow & { spendableOutboundMsat?: bigint } {
		return this.rows.wallet.find(
			({ channelId }) => channelId[0] === 9 && channelId[31] === 9
		)!;
	}
	/** The wallet is one of a backup from before the channel: its engine does not have it. */
	loses({ id }: Opened): void {
		const rows = this.rows.wallet;
		rows.splice(
			rows.findIndex(({ channelId }) => channelId.toString('hex') === id),
			1
		);
	}
	/** A plain channel of the kind that can switch, with so many sats of the wallet's. */
	addPlain(sats: number, size = 300_000): Opened {
		const opened = this.add(size);
		this.changes(opened, 'NORMAL', BigInt(sats));
		opened.at = 'open';
		opened.height = this.chain.height - 5;
		this.chain.blocks![opened.txid] = opened.height;
		this.standIn(opened);
		return opened;
	}

	private add(sats: number): Opened {
		const seed = 0x20 + this.opened.length;
		const txid = knownTx({ ...FUNDED.anchorTx, lockTime: seed });
		const opened: Opened = {
			id: Buffer.alloc(32, seed).toString('hex'),
			seed,
			sats,
			txid,
			at: 'talked'
		};
		this.opened.push(opened);
		const row = {
			state: 'DUAL_FUNDING_V2' as const,
			fundingSatoshis: BigInt(sats),
			feeratePerKw: 253
		};
		const all = 1000n * BigInt(sats);
		plain({ channels: this.rows.wallet }, seed, {
			...row,
			isOpener: false,
			localBalanceMsat: 0n,
			remoteBalanceMsat: all
		});
		plain({ channels: this.rows.primary }, seed, {
			...row,
			peerPubkey: WALLET,
			isOpener: true,
			localBalanceMsat: all,
			remoteBalanceMsat: 0n
		});
		return opened;
	}
	rowsOf({ id }: Pick<Opened, 'id'>): ChannelRow[] {
		return (['wallet', 'primary'] as const).flatMap(
			(side) =>
				this.rows[side].find(
					({ channelId }) => channelId.toString('hex') === id
				) ?? []
		);
	}
	find(id: string): Opened {
		return this.opened.find((each) => each.id === id)!;
	}
	/** What both engines say of a channel now. Null where neither has it any more. */
	changes(
		opened: Opened,
		state: ChannelRow['state'] | null,
		/** The wallet's sats in it. */
		sats?: bigint
	): void {
		if (state === null) {
			opened.at = 'gone';
			for (const side of ['wallet', 'primary'] as const) {
				const rows = this.rows[side];
				const at = rows.findIndex(
					({ channelId }) => channelId.toString('hex') === opened.id
				);
				if (at >= 0) rows.splice(at, 1);
			}
			return;
		}
		for (const row of this.rowsOf(opened)) {
			row.state = state;
			if (sats === undefined) continue;
			const wallets = 1000n * sats;
			const others = 1000n * BigInt(opened.sats) - wallets;
			const isWallets = row.peerPubkey === PRIMARY;
			row.localBalanceMsat = isWallets ? wallets : others;
			row.remoteBalanceMsat = isWallets ? others : wallets;
		}
	}

	private readonly openChannelV2 = (
		peer: string,
		params: {
			fundingSatoshis: bigint;
			finalTaproot?: boolean;
			announce?: boolean;
		}
	): object => {
		if (params.finalTaproot !== true) throw new Error('no final channel');
		this.opens.push({
			peer,
			fundingSatoshis: params.fundingSatoshis,
			announce: params.announce
		});
		if (this.refusesOpening) throw this.refusesOpening;
		if (!this.connected) throw new Error('Not connected to peer');
		const state: { channelId: Buffer | null } = { channelId: null };
		const talked = Buffer.alloc(32, this.opens.length);
		talked[0] = TALKS;
		this.rows.primary.push({
			channelId: talked,
			peerPubkey: peer,
			state: 'DUAL_FUNDING_V2',
			fundingSatoshis: params.fundingSatoshis,
			isOpener: true,
			localBalanceMsat: 1000n * params.fundingSatoshis,
			remoteBalanceMsat: 0n
		});
		// The wallet's engine answers a moment later, and both know its ID then.
		setImmediate(() => {
			const at = this.rows.primary.findIndex(({ channelId }) =>
				channelId.equals(talked)
			);
			if (at < 0) return;
			this.rows.primary.splice(at, 1);
			state.channelId = Buffer.from(
				this.add(Number(params.fundingSatoshis)).id,
				'hex'
			);
			if (!this.diesOnceOpened) return;
			this.diesOnceOpened = false;
			this.lives.primary.over = true;
			this.sign();
		});
		return {
			getTemporaryChannelId: () => talked,
			getFullState: () => state
		};
	};
	/** The primary's engine has written down the openings that are talked of, and the connection goes before the wallet's has. */
	half(): void {
		for (const opened of this.opened) {
			if (opened.at !== 'talked') continue;
			opened.at = 'half';
			this.changes(opened, 'AWAITING_TX_SIGNATURES');
			const { wallet } = this.rows;
			wallet.splice(
				wallet.findIndex(({ channelId }) => channelId[0] === opened.seed),
				1
			);
		}
	}
	/** Both sides have signed the openings that are talked of. */
	sign(): void {
		for (const opened of this.opened) {
			if (opened.at !== 'talked') continue;
			opened.at = 'signed';
			this.chain.blocks![opened.txid] = 0;
			for (const row of this.rowsOf(opened))
				(row as { fundingTxid?: string }).fundingTxid = opened.txid;
			this.changes(opened, 'AWAITING_FUNDING_CONFIRMED');
		}
	}
	/** Blocks come. A channel is open with its third. */
	mine(blocks = 1): void {
		for (let n = 0; n < blocks; n++) {
			this.chain.height++;
			for (const opened of this.opened) {
				if (opened.at !== 'signed') continue;
				if (opened.height === undefined) {
					opened.height = this.chain.height;
					this.chain.blocks![opened.txid] = opened.height;
				}
				if (this.chain.height - opened.height + 1 < 3) continue;
				opened.at = 'open';
				this.changes(opened, 'NORMAL', 0n);
				this.standIn(opened);
			}
		}
		for (const node of Object.values(this.nodes))
			node.emit('block:processed', this.chain.height);
	}

	/** Asks the primary's module for a channel as any module of the wallet's could. An act is named by its number. */
	async ask(
		act?: number,
		given: { assetId?: string; units?: bigint; channelId?: string } = {}
	): Promise<Answered> {
		const { assetId = A, units, channelId } = given;
		const header = Buffer.concat([Buffer.of(4), randomBytes(16)]);
		const token = header.subarray(1).toString('hex');
		const number = Buffer.alloc(8);
		number.writeBigUInt64BE(units ?? 0n);
		const records: [bigint, Buffer | undefined][] = [
			[1n, Buffer.from(assetId, 'hex')],
			[3n, act === undefined ? undefined : Buffer.alloc(32, act)],
			[5n, units === undefined ? undefined : number],
			[7n, channelId === undefined ? undefined : Buffer.from(channelId, 'hex')]
		];
		const answer = new Promise<Buffer>((resolve) => {
			this.asked.set(token, resolve);
		});
		this.nodes.primary.emit('raw-custom-message', {
			peerPubkey: WALLET,
			type: 54991,
			payload: Buffer.concat([
				header,
				encoding.encodeTlvStreamSorted(
					records.flatMap(([type, value]) => (value ? [{ type, value }] : []))
				)
			])
		});
		const said = new Map(
			encoding
				.decodeTlvStream(await answer)
				.map(({ type, value }) => [Number(type), value])
		);
		this.asked.delete(token);
		const sats = said.get(3)?.readBigUInt64BE();
		return {
			...(said.has(1) && { refusal: said.get(1)!.toString() }),
			...(sats !== undefined && { sats: Number(sats) }),
			...(said.has(7) && { channelId: said.get(7)!.toString('hex') })
		};
	}

	private readonly rebalanceChannel = async (asked: Asked): Promise<object> => {
		const { toChannelId, amountSats, onPaymentHash } = asked;
		this.pays.push(asked);
		const ending = this.endings.shift() ?? 'paid';
		if (ending === 'no-route') throw new Error('No circular route');
		const paymentHash = createHash('sha256')
			.update(`rebalance ${++this.made}`)
			.digest();
		// As the engine has it: a request of this node's own, until it is sent.
		const record = {
			paymentHash,
			direction: INCOMING,
			status: PENDING as string,
			amountMsat: 1000n * amountSats
		};
		this.nodes.wallet.payments.set(paymentHash.toString('hex'), record);
		const life = this.lives.wallet;
		life.full = ending === 'full';
		// Its throw sends nothing.
		try {
			onPaymentHash?.(paymentHash);
		} finally {
			life.full = false;
		}
		if (ending === 'dies') {
			life.over = true;
			throw new Error('the process ended');
		}
		if (ending === 'unsent') throw new Error('The channel takes no payment');
		record.direction = OUTGOING;
		const end = (paid: boolean): void => {
			record.status = paid ? COMPLETED : FAILED;
			if (!paid) return;
			const opened = this.find(toChannelId.toString('hex'));
			const [row] = this.rowsOf(opened);
			this.changes(
				opened,
				row.state,
				row.localBalanceMsat! / 1000n + amountSats
			);
			const left = this.ordinary;
			left.localBalanceMsat! -= 1000n * amountSats + 1_000n;
			left.spendableOutboundMsat = left.localBalanceMsat;
		};
		// Its time was over, and the payment goes on.
		if (ending === 'gives-up') {
			this.settle = end;
			throw new Error('The payment has no end yet');
		}
		if (ending === 'hangs')
			return new Promise((resolve, reject) => {
				this.settle = (paid): void => {
					end(paid);
					if (paid) resolve({ paymentHash });
					else reject(new Error('failed'));
				};
			});
		await new Promise((resolve) => setImmediate(resolve));
		end(ending !== 'fails');
		if (ending !== 'paid')
			throw new Error('The payment failed, or nobody knows');
		return { paymentHash, amountMsat: 1000n * amountSats, feeMsat: 1_000n };
	};

	/** What switches a channel of the wallet's: made as soon as it is open. */
	standIn(opened: Opened): StandIn {
		const there = this.standIns.get(opened.id);
		if (there) return there;
		const [row] = this.rowsOf(opened);
		const standIn = standInFor(
			{
				node: this.nodes.wallet,
				life: this.lives.wallet,
				clock: this.clock
			},
			row
		);
		this.standIns.set(opened.id, standIn);
		this.readies?.(standIn);
		return standIn;
	}
	/** Both engines adopt the switch of a channel, which holds the asset then. */
	adopt(opened: Opened, round = 1n): void {
		const standIn = this.standIn(opened);
		const { to } = standIn.newest!;
		const [row] = this.rowsOf(opened);
		const sats = row.localBalanceMsat! / 1000n;
		for (const side of ['wallet', 'primary'] as const) {
			const rows = this.rows[side];
			const here = {
				channels: rows,
				node: this.nodes[side],
				rows: this.lives[side].rows
			};
			const at = rows.findIndex(
				({ channelId }) => channelId.toString('hex') === opened.id
			);
			const isWallets = side === 'wallet';
			const msat = (left: bigint): Partial<ChannelRow> => ({
				localBalanceMsat: 1000n * left,
				remoteBalanceMsat: 1000n * (BigInt(opened.sats) - left)
			});
			const kept = sats - 4_500n;
			asset(here, opened.seed, {
				assetId: Buffer.from(to, 'hex'),
				units: isWallets ? [1n, 262_499n] : [262_499n, 1n],
				...(isWallets ? { theirs: true } : {}),
				round,
				row: {
					peerPubkey: isWallets ? PRIMARY : WALLET,
					isOpener: !isWallets,
					fundingSatoshis: BigInt(opened.sats),
					feeratePerKw: 253,
					...msat(isWallets ? kept : BigInt(opened.sats) - kept)
				}
			});
			const made = rows.pop()!;
			rows.splice(at, 1, made);
			if (isWallets) says(standIn, made);
		}
		opened.at = 'switched';
		// The next block tells the module.
		standIn.moves({ state: 'adopted', traded: 'everything' }, false);
	}

	/** Time passes, and the primary has a price of then. */
	async later(ms: number): Promise<void> {
		this.clock.ms += ms;
		for (const price of this.primary.prices.values())
			if (price) price.time = this.clock.ms;
		await this.primary.look();
	}
	/** Everything that waits for the engines or the chain goes one step on. */
	step(): void {
		this.sign();
		this.mine();
		const life = this.lives.wallet;
		// A process that has ended adopts nothing.
		if (life.over) return;
		// What the engine writes is no write of the module's.
		const { commits, endsAfter } = life;
		delete life.endsAfter;
		for (const opened of this.opened) {
			if (opened.at !== 'open') continue;
			const standIn = this.standIns.get(opened.id);
			const state = standIn?.newest?.state;
			if (state === 'pending')
				standIn!.moves({ state: 'released', txid: opened.txid }, false);
			else if (state === 'released') this.adopt(opened);
		}
		Object.assign(life, { commits, endsAfter });
	}
	/** Runs a pass of the wallet's from its first step to its last. */
	async pass(): Promise<void> {
		for (let n = 0; n < 2; n++) {
			const before = this.named;
			this.nodes.wallet.emit('block:processed', this.chain.height);
			await this.wallet.until(
				() => this.named > before || this.lives.wallet.over,
				'the last step'
			);
		}
	}

	state(): Promise<AssetExtensionState> {
		return this.wallet.get('/state');
	}
	async row(assetId = A): Promise<AssetExtensionRow> {
		return (await this.state()).assets.find(
			(each) => each.assetId === assetId
		)!;
	}
	quote(assetId = A, more: object = {}): Promise<AssetExtensionHoldQuote> {
		return this.wallet.post('/hold/quote', { assetId, ...more });
	}
	hold({ quoteId }: { quoteId: string }): Promise<AssetExtensionHold> {
		return this.wallet.post('/hold', { quoteId });
	}
	cancel(body: { id?: string; assetId?: string }): Promise<AssetExtensionHold> {
		return this.wallet.post('/hold/cancel', body);
	}
	async begin(assetId = A, more: object = {}): Promise<AssetExtensionHold> {
		return this.hold(await this.quote(assetId, more));
	}
	/** Waits until the act is in one of these phases, and lets the world go on meanwhile unless `still`. */
	async reaches(
		id: string,
		phases: readonly string[],
		still = false
	): Promise<AssetExtensionHold> {
		let act = await this.hold({ quoteId: id });
		for (let n = 0; n < 60 && !phases.includes(act.phase); n++) {
			if (!still) this.step();
			await this.pass();
			await new Promise((resolve) => setTimeout(resolve, 5));
			act = await this.hold({ quoteId: id });
		}
		if (!phases.includes(act.phase))
			throw new Error(
				`the act is ${act.phase} (${act.reason}), not ${phases.join()}`
			);
		return act;
	}
	/** The wallet's sats in all of its channels. */
	sats(): number {
		return Number(
			this.rows.wallet.reduce(
				(sum, { localBalanceMsat = 0n }) => sum + localBalanceMsat,
				0n
			) / 1000n
		);
	}
	holdEvents(): { id: string; phase: string; confirmations: number | null }[] {
		return this.wallet.events
			.filter(({ name }) => name === 'assets:hold')
			.map(({ data }) => data as never);
	}
	async stop(): Promise<void> {
		for (const side of [this.wallet, this.primary])
			await side?.stop().catch((error: unknown) => {
				if (!side.life.over) throw error;
			});
	}
}
export { until };
