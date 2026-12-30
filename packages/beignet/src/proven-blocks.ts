import {
	proof,
	TapError,
	tapgarden,
	type asset,
	type lightning
} from 'doberge';
import type { BlockAnswer, BlockProver } from './block-prover';
import { BeignetErrorCode } from './keys';

/**
 * Blocks that a node proved with 144 more on them, by height and hash. A row
 * says that the block is real, and not that it is still at that height.
 * `assetLightningBackup` leaves them out.
 */
export const PROVEN_BLOCKS = 'tap/blocks/v1/';

/** How many confirmations such a block has at least. The engine reads as many headers to prove one. */
const DEEP = 145;
const MOST_ROWS = 10_000;
/** How many blocks go out together. What they proved is kept before the next go out. */
const PIECE = 50;
/** The engine reads blocks close to each other by one list of up to this many headers. */
const HEADERS_IN_A_LIST = 576;
/** It gives up on a server after so many lists that came back with nothing. */
const LISTS_TO_A_SILENT_SERVER = 8;
/**
 * How many headers go out at once at most, those of 1,000 blocks far apart, and
 * how long it takes until as many may again: a server closes the connection of
 * whoever asks for more.
 */
const MOST_HEADERS = 1000 * DEEP;
const MINUTE = 60_000;
const FORGOTTEN = 180 * MINUTE;
/** How many rows are read again at each new tip. */
const REREAD = 5;
/** How often blocks go out again at once, when another tip came before the answer. */
const AGAIN = 3;

interface Asked {
	header: Buffer;
	height: number;
	key: string;
}
type Unproved = Exclude<BlockAnswer, { status: 'proved' }> & {
	cause?: unknown;
};

const unavailable = (
	reason: string,
	cause?: unknown
): Extract<Unproved, { status: 'unavailable' }> => ({
	status: 'unavailable',
	reason,
	cause
});
const OTHER_BLOCK: Unproved = {
	...unavailable('the chain server has another block at this height'),
	otherBlock: true
};
/** Nobody answered, where the server has not even another block there. */
const isSilence = (
	answer: BlockAnswer
): answer is Extract<Unproved, { status: 'unavailable' }> =>
	answer.status === 'unavailable' && !answer.otherBlock;
const TOO_MANY = unavailable('too many blocks were asked for a while ago');
const ENDED = unavailable('the chain server answered for none of those before');

const keyOf = (height: number, header: Buffer): string =>
	`${height}/${Buffer.from(proof.blockHash(proof.decodeBlockHeader(header)))
		.reverse()
		.toString('hex')}`;
/** How many headers the engine reads for blocks at these heights, which go up. */
const headersFor = (blocks: readonly { height: number }[]): number => {
	let headers = 0;
	let end = 0;
	blocks.forEach(({ height }, i) => {
		if (height + DEEP <= end) headers += height - blocks[i - 1].height;
		else {
			headers += DEEP;
			end = height + HEADERS_IN_A_LIST;
		}
	});
	return headers;
};
const refusal = (answer: Unproved, height: number): TapError =>
	answer.status === 'wrong'
		? new TapError(
				BeignetErrorCode.Chain,
				`header is of no block at height ${height}: ${answer.reason}`
			)
		: new TapError(
				tapgarden.TapgardenErrorCode.ChainNoAnswer,
				`nobody can tell whether the block at height ${height} is real: ${answer.reason}`,
				{
					cause: answer.cause,
					details: { height, otherBlock: answer.otherBlock === true }
				}
			);

/**
 * Blocks that the server had elsewhere when their row was read again. A node
 * still remembers them as proved, at a height that is not theirs, for as long as
 * it runs, so they do not count until the server has them there again.
 */
const elsewhereOf = new WeakMap<BlockProver, Set<string>>();

/**
 * The blocks that a wallet's proofs name, as its own node proves them. What
 * was proved stays proved, over a restart too once it is deep, and nobody is
 * asked for the same block all the time while there is no answer.
 */
export class NodeProvenBlocks implements asset.ProvenBlocks {
	/** The rows, the oldest first. */
	private readonly rows: Set<string>;
	/**
	 * Other blocks that the node proved in this run, each with the turn of its
	 * last proof. It asks nobody for them again.
	 */
	private readonly shown = new Map<string, number>();
	private turn = 0;
	private readonly elsewhere: Set<string>;
	/** What got no answer is asked for again after the next block or a minute. */
	private readonly waiting = new Map<
		string,
		{ answer: Unproved; until: number }
	>();
	/** The wallet's tip when each block went out that is on its way. */
	private readonly asking = new Map<string, string | undefined>();
	private tip?: number;
	private next = 0;
	private headers = 0;
	private counted = Date.now();

	constructor(
		private readonly node: BlockProver,
		/** The header that the chain server has at a height. */
		private readonly read: (height: number) => Promise<Buffer>,
		/** Names the block that is the wallet's tip now. */
		private readonly walletTip: () => string | undefined,
		private readonly store?: Pick<lightning.LightningStore, 'transaction'>
	) {
		const rows =
			store?.transaction((tx) =>
				tx.keys(PROVEN_BLOCKS).map((key) => ({
					key: key.slice(PROVEN_BLOCKS.length),
					at: Number(tx.get(key))
				}))
			) ?? [];
		this.rows = new Set(rows.sort((a, b) => a.at - b.at).map(({ key }) => key));
		this.elsewhere = elsewhereOf.get(node) ?? new Set();
		elsewhereOf.set(node, this.elsewhere);
	}

	/** Whether it asks this node, and keeps what that proves in this store. */
	isOver(node: object, store?: object): boolean {
		return this.node === node && this.store === store;
	}

	async confirmations(
		header: proof.BlockHeader,
		height: number
	): Promise<number> {
		const [answer] = await this.ask([{ header, height }]);
		if (answer.status !== 'proved') throw refusal(answer, height);
		// Without a link to the tip only the 144 blocks on it are shown.
		return answer.reachesTip
			? answer.confirmations
			: Math.max(answer.confirmations, DEEP);
	}

	async ahead(blocks: readonly asset.NamedBlock[]): Promise<void> {
		for (const [i, answer] of (await this.ask(blocks)).entries())
			if (isSilence(answer)) throw refusal(answer, blocks[i].height);
	}

	/**
	 * One answer for each block, in the order asked. Never rejects. Whoever asks
	 * for several needs them all, so none goes out while one of them waits.
	 */
	private async ask(
		blocks: readonly asset.NamedBlock[]
	): Promise<BlockAnswer[]> {
		this.newTip();
		const asked = blocks.map(({ header, height }): Asked => {
			const bytes = proof.encodeBlockHeader(header);
			return { header: bytes, height, key: keyOf(height, bytes) };
		});
		const answers = new Map<string, BlockAnswer>();
		const open = new Map<string, Asked>();
		for (const block of asked) {
			const known = this.known(block);
			if (known) answers.set(block.key, known);
			else open.set(block.key, block);
		}
		const all = [...answers.values()].some(isSilence)
			? []
			: [...open.values()].sort((a, b) => a.height - b.height);
		for (let i = 0; i < all.length; i += PIECE) {
			const piece = all.slice(i, i + PIECE);
			const fresh = new Set(
				piece.flatMap(({ key }) => (this.shown.has(key) ? [] : [key]))
			);
			let some = !fresh.size;
			for (const [key, answer] of await this.prove(piece, fresh)) {
				answers.set(key, answer);
				some ||= fresh.has(key) && !isSilence(answer);
			}
			// A server that answers for none of these is asked for no more.
			if (!some) break;
		}
		return asked.map(({ key }) => answers.get(key) ?? ENDED);
	}

	private known({ key, height }: Asked): BlockAnswer | undefined {
		// First, since an older call can still note its silence after the row.
		if (this.rows.has(key))
			return {
				status: 'proved',
				confirmations: (this.tip ?? 0) - height + 1,
				reachesTip: false
			};
		const waits = this.waiting.get(key);
		// One that goes out again meanwhile has its answer from there.
		return waits && Date.now() < waits.until && !this.asking.has(key)
			? waits.answer
			: undefined;
	}

	/**
	 * As `proveOnce`, but a tip that came before the answer is no reason to have
	 * none: the node drops what it was reading by the one before. A call for a
	 * block that is on its way gets the answer of the call before it, so it is
	 * the tip of that one that counts.
	 */
	private async prove(
		blocks: readonly Asked[],
		fresh: ReadonlySet<string>
	): Promise<ReadonlyMap<string, BlockAnswer>> {
		const answers = new Map<string, BlockAnswer>();
		for (let left = AGAIN; ; left--) {
			const first = blocks.filter(({ key }) => !this.asking.has(key));
			for (const { key } of first) this.asking.set(key, this.walletTip());
			const tips = new Set(blocks.map(({ key }) => this.asking.get(key)));
			const costs = new Set(
				first.map(({ key }) => key).filter((key) => fresh.has(key))
			);
			for (const [key, answer] of await this.proveOnce(blocks, costs))
				answers.set(key, answer);
			for (const { key } of first) this.asking.delete(key);
			blocks = blocks.filter(({ key }) => isSilence(answers.get(key)!));
			tips.delete(this.walletTip());
			if (!blocks.length || !left || !tips.size) return answers;
		}
	}

	/** `costs`: those that nobody asks for yet, and that the node has not proved in this run. */
	private async proveOnce(
		blocks: readonly Asked[],
		costs: ReadonlySet<string>
	): Promise<[key: string, answer: BlockAnswer][]> {
		const began = ++this.turn;
		const moved = await Promise.all(blocks.map((b) => this.stillElsewhere(b)));
		const open = blocks.filter((_, i) => !moved[i]);
		const costly = open.filter(({ key }) => costs.has(key));
		const headers = headersFor(costly);
		let answers: readonly (BlockAnswer | undefined)[] = [];
		let silence = unavailable('the engine gave no answer');
		if (!this.affords(headers)) silence = TOO_MANY;
		else
			try {
				answers = await this.node.proveBlocks(
					open.map(({ header, height }) => ({ header, height }))
				);
			} catch (error) {
				silence = unavailable('the engine failed', error);
			}
		const said = new Map(
			open.map(({ key }, i) => [key, answers[i] ?? silence])
		);
		if (silence !== TOO_MANY) {
			// The engine asks nobody for a block that is wrong in itself.
			const asked = costly.filter(
				({ key }) => said.get(key)!.status !== 'wrong'
			);
			const silent = asked.filter(({ key }) => isSilence(said.get(key)!));
			const spent =
				headersFor(asked.filter((block) => !silent.includes(block))) +
				Math.min(headersFor(silent), LISTS_TO_A_SILENT_SERVER * DEEP);
			this.headers -= Math.max(0, headers - spent);
		}
		const deep: string[] = [];
		const until = Date.now() + MINUTE;
		const out = blocks.map(({ key }, i): [string, BlockAnswer] => {
			// Another call can have found it elsewhere while this one asked.
			const answer =
				moved[i] ?? (this.elsewhere.has(key) ? OTHER_BLOCK : said.get(key)!);
			if (answer.status === 'unavailable' && answer !== TOO_MANY) {
				// Not over a proof that came since this call began.
				if ((this.shown.get(key) ?? 0) <= began)
					this.waiting.set(key, { answer, until });
			} else if (answer.status === 'proved') {
				this.waiting.delete(key);
				if (answer.reachesTip && answer.confirmations < DEEP)
					this.shown.set(key, ++this.turn);
				else deep.push(key);
			}
			return [key, answer];
		});
		this.keep(deep);
		return out;
	}

	private affords(headers: number): boolean {
		const now = Date.now();
		const forgotten = ((now - this.counted) * MOST_HEADERS) / FORGOTTEN;
		this.headers = Math.max(0, this.headers - forgotten);
		this.counted = now;
		if (this.headers + headers > MOST_HEADERS) return false;
		this.headers += headers;
		return true;
	}

	private keep(keys: readonly string[]): void {
		if (!keys.length) return;
		for (const key of keys) {
			this.rows.add(key);
			this.shown.delete(key);
		}
		const old = [...this.rows].slice(0, -MOST_ROWS);
		for (const key of old) this.rows.delete(key);
		this.write((tx) => {
			for (const key of keys) tx.put(PROVEN_BLOCKS + key, String(Date.now()));
			for (const key of old) tx.remove(PROVEN_BLOCKS + key);
		});
	}

	private write(rows: (tx: lightning.LightningStoreTransaction) => void): void {
		try {
			this.store?.transaction(rows);
		} catch {
			// The block is as real without its row, and is asked for again
			// after a restart.
		}
	}

	/** Ends what waits for the next block, and has the next few rows read again. */
	private newTip(): void {
		const tip = this.node.getCurrentBlockHeight?.() ?? 0;
		if (tip === this.tip) return;
		this.tip = tip;
		this.waiting.clear();
		const rows = [...this.rows];
		const end = this.next + REREAD;
		for (const key of rows.slice(this.next, end)) void this.readAgain(key);
		this.next = end < rows.length ? end : 0;
	}

	/** Drops the row of a block that the server has elsewhere. */
	private async readAgain(key: string): Promise<void> {
		const height = Number(key.slice(0, key.indexOf('/')));
		try {
			if (keyOf(height, await this.read(height)) === key) return;
		} catch {
			return;
		}
		if (!this.rows.delete(key)) return;
		this.elsewhere.add(key);
		this.waiting.set(key, {
			answer: OTHER_BLOCK,
			until: Date.now() + MINUTE
		});
		this.write((tx) => tx.remove(PROVEN_BLOCKS + key));
	}

	/** Why a block that the server had elsewhere does not count yet. */
	private async stillElsewhere({
		header,
		height,
		key
	}: Asked): Promise<Unproved | undefined> {
		if (!this.elsewhere.has(key)) return undefined;
		try {
			if (!header.equals(await this.read(height))) return OTHER_BLOCK;
		} catch {
			return unavailable('the chain server gave no header at this height');
		}
		this.elsewhere.delete(key);
		return undefined;
	}
}
