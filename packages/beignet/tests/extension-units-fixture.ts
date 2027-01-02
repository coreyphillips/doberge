import { expect } from 'chai';
import type {
	AssetExtensionHistory,
	AssetExtensionReceive,
	AssetExtensionReceiveQuote,
	AssetExtensionRow,
	AssetExtensionSend,
	AssetExtensionSendQuote,
	AssetExtensionState
} from '../src/extension';
import type { StoredHtlc } from '../src/lightning-dual-update-state';
import { hostStore, type Booted } from './extension-harness';
import {
	HELD,
	invoiceFor,
	openWallet,
	type Asked,
	type Wallet
} from './extension-payments-fixture';
import { claim, put, type Coin } from './extension-primary-fixture';
import { FUNDED_ASSET } from './lightning-fakes';
import { profileStore } from './lightning-profile-fixture';

/** The tip when a test begins. */
export const TIP = 500;
/** When a payment runs out. */
export const EXPIRY = 600;

/** Where the units are, as an app adds them up: by one answer of `/state`. */
export interface Places {
	/** In a channel that still pays. */
	channel: number;
	sending: number;
	arriving: number;
	onChain: number;
}
export const placesOf = async (wallet: Booted): Promise<Places> => {
	const { assets } = await wallet.get<AssetExtensionState>('/state');
	const sum = (of: (row: AssetExtensionRow['balance']) => unknown): number =>
		assets.reduce((all, { balance }) => all + Number(of(balance)), 0);
	const places = {
		channel: sum(({ inChannels }) => inChannels),
		sending: sum(({ sending }) => sending),
		arriving: sum(({ arriving }) => arriving),
		onChain: sum(({ onChain }) => onChain)
	};
	// What payments carry is beside the balance, and the rest is all of it.
	expect(sum(({ units }) => units)).to.equal(
		places.channel + places.arriving + places.onChain
	);
	return places;
};

/** A wallet with units in its channel, and what the chain and the engine say of it. */
export interface Case {
	wallet: Wallet;
	channelId: string;
	tip: number;
	/** What the engine says of the end of a payment out, by its number in the channel. */
	ends: Record<string, string>;
	/** The units in the channel, of both sides. */
	total: bigint;
	/** The number of its last round. */
	round: bigint;
	/** The number of each side's next payment, as the last round has it. */
	next: Record<'local' | 'peer', number>;
}
/** The other side has 400 units beside them. */
export const openCase = async (units: bigint): Promise<Case> => {
	const wallet = await openWallet({ channel: { units: [units, 400n] } });
	const c: Case = {
		wallet,
		channelId: wallet.channel.info.channelId.toString('hex'),
		tip: TIP,
		ends: {},
		total: units + 400n,
		round: 1n,
		next: { local: 0, peer: 0 }
	};
	Object.assign(wallet.node, {
		getCurrentBlockHeight: () => c.tip,
		getChannelManager: () => ({
			assetPaymentsOfferedEnd: (_: Buffer, id: bigint) => ({
				end: c.ends[String(id)] ?? 'offered'
			})
		})
	});
	return c;
};
export const says = ({ wallet }: Case, state: string): void => {
	Object.assign(wallet.channel.info, { state });
	Object.assign(wallet.channels[0], { state });
};
/** The engine has found all that the close can give, 6 blocks deep. */
export const over = ({ wallet }: Case): void => {
	Object.assign(wallet.channel.info, { closeRecovered: true });
};

export const stored = (
	offeredBy: 'local' | 'peer',
	id: number,
	paymentHash: string,
	units: bigint
): StoredHtlc => ({
	id: String(id),
	offeredBy,
	amountMsat: '355000',
	paymentHash,
	cltvExpiry: EXPIRY,
	allocations: [{ assetId: HELD, units: String(units) }]
});
/** The host has written down a round that leaves this side `local` units, beside these payments. */
export const round = (c: Case, local: bigint, ...htlcs: StoredHtlc[]): void => {
	const { info } = c.wallet.channel;
	for (const { id, offeredBy } of htlcs)
		c.next[offeredBy] = Math.max(c.next[offeredBy], Number(id) + 1);
	const inside = htlcs.reduce(
		(all, { allocations }) => all + BigInt(allocations![0].units),
		0n
	);
	c.round += 1n;
	profileStore(hostStore(c.wallet.rows), {
		channelId: info.channelId,
		initiator: true,
		fundingSatoshis: Number(
			(info.localBalanceMsat + info.remoteBalanceMsat) / 1000n
		),
		assets: [{ assetId: FUNDED_ASSET, local: 1n, peer: c.total - 1n }],
		head: {
			stateNumber: c.round,
			balances: [
				{ assetId: FUNDED_ASSET, local, peer: c.total - local - inside }
			],
			htlcs,
			next: { local: BigInt(c.next.local), peer: BigInt(c.next.peer) }
		}
	});
};

/** What the payment of that number shows once it is taken. */
export const preimageOf = (id: number): Buffer => Buffer.alloc(32, 0x41 + id);
/** Sends units, the fee of 1 included: the payment of that number in the channel. */
export const pays = async (
	c: Case,
	id = 0,
	units = 150n
): Promise<StoredHtlc> => {
	const { bolt11, paymentHash } = invoiceFor(
		c.wallet,
		10_000n * units - 100n,
		preimageOf(id)[0]
	);
	const { quoteId, totalUnits } = await c.wallet.post<AssetExtensionSendQuote>(
		'/send/quote',
		{ assetId: HELD, request: bolt11 }
	);
	const { phase: said } = await c.wallet.post<AssetExtensionSend>('/send', {
		quoteId,
		maxUnits: totalUnits
	});
	expect([said, totalUnits]).to.deep.equal(['sending', String(units)]);
	return stored('local', id, paymentHash, units);
};
/** An invoice for units, which the primary can pay. */
export const asks = async (
	{ wallet }: Case,
	units: bigint
): Promise<Asked & { preimage: Buffer }> => {
	const { quoteId } = await wallet.post<AssetExtensionReceiveQuote>(
		'/receive/quote',
		{ assetId: HELD, amountUnits: String(units) }
	);
	const { paymentHash } = await wallet.post<AssetExtensionReceive>('/receive', {
		quoteId
	});
	const { preimage } = wallet.node.invoices.get(paymentHash) as {
		preimage: Buffer;
	};
	return { quoteId, paymentHash, preimage };
};
/** Waits until the row of a payment says so. */
export const phase = (
	{ wallet }: Case,
	hash: string,
	word: string
): Promise<void> =>
	wallet.until(async () => {
		const { rows } = await wallet.get<AssetExtensionHistory>(
			`/history?unit=${HELD}&limit=100`
		);
		return rows.some(
			(row) =>
				'paymentHash' in row &&
				row.kind !== 'swap' &&
				row.paymentHash === hash &&
				row.phase === word
		);
	}, `a payment that is ${word}`);

/** The first confirmation of a claim: the host makes the record of its output, and then writes down the block. */
export const home = async (
	c: Case,
	index: number,
	coin: Coin,
	/** The first of the two transactions that a payment takes from this wallet's own commitment. */
	parent?: string
): Promise<void> => {
	await put(c.wallet, coin, { spentExternally: false });
	claim(c.wallet, c.channelId, index, coin, c.tip, parent);
};
/** Another block is at its height, and nobody can tell more: where a node proves blocks the host leaves the record. */
export const moved = (
	c: Case,
	index: number,
	coin: Coin,
	parent?: string
): void => claim(c.wallet, c.channelId, index, coin, undefined, parent);
/** Its block goes: the host marks the record, and the claim is in none. */
export const gone = async (
	c: Case,
	index: number,
	coin: Coin,
	parent?: string
): Promise<void> => {
	moved(c, index, coin, parent);
	await put(c.wallet, coin, { spentExternally: true });
};

/** Numbers that look random, and are the same ones for each seed. */
export interface Random {
	below(most: number): number;
	/** Whether something comes that does so in this part of all cases. */
	chance(part: number): boolean;
	pick<T>(all: readonly T[]): T;
}
/** Mulberry32. */
export const randomOf = (seed: number): Random => {
	let state = seed;
	const next = (): number => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
	};
	const below = (most: number): number => Math.floor(next() * most);
	return {
		below,
		chance: (part) => next() < part,
		pick: (all) => all[below(all.length)]
	};
};
