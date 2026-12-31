import {
	closeNow,
	closeOf,
	closesOf,
	estimateOf,
	hinderedBy,
	isSettled,
	paymentsIn,
	signedCloses,
	type AssetExtensionClose,
	type Close,
	type CloseOwn
} from './extension-closing';
import {
	AssetRefusal,
	closeCodeFor,
	isOpenQuestion,
	type AssetExtensionCode
} from './extension-codes';
import type { CloseAct } from './extension-history';
import { idOf } from './extension-params';
import { everyChannel, stoppedBy, type Channel } from './extension-reads';
import type {
	ExtensionCore,
	ExtensionHandler,
	ExtensionPart,
	ExtensionRequest
} from './extension-types';
import { Again, blocksOf, connection } from './extension-wait';
import type { IAssetNode } from './lightning-engine';
import type { AssetLightningService } from './lightning-service';

/*
 * Closing a channel that holds an asset together with the other side: the
 * routes, and what a pass does for each close until all of it is home. The
 * module never closes a channel by force.
 */

/** `GET /close`: whether the two sides can close the channel together, and what the wallet gets then. */
export interface AssetExtensionCloseCheck {
	can: boolean;
	/** Why not. */
	reason: AssetExtensionCode | null;
	/** What would come back on chain, as the channel stands now. Null where that is not known, and once the two have signed. */
	gets: {
		/** This side's bitcoin that comes back without units. */
		sats: number;
		assetId: string;
		units: string;
		/** The bitcoin that lies with the units. It is not in `sats`. */
		withUnitsSats: number;
	} | null;
	/** What this side would pay of the fee: about, since the two agree on it at the close. */
	feeSats: number | null;
	/** What else a close does. None of it is in its way. */
	warnings: Warning[];
	/** The close of a channel that closes, and how it stands. */
	close: AssetExtensionClose | null;
	/** The wallet's own time when it answered: the clock of an app may be off. */
	now: number;
}
interface Warning {
	code: AssetExtensionCode;
	/** Of how many. */
	count?: number;
}

const hex = (bytes: Buffer): string => bytes.toString('hex');

/** The node and its host at one moment. */
interface Live {
	node: IAssetNode;
	service: AssetLightningService;
}

class Closes {
	/** The starts that run, by their channel. */
	private readonly starts = new Map<string, Promise<AssetExtensionClose>>();
	private readonly again: Again;

	constructor(private readonly core: ExtensionCore) {
		this.again = new Again(core);
	}

	/** `GET /close?channelId=` */
	check({ query }: ExtensionRequest): AssetExtensionCloseCheck {
		return this.asked(idOf('channelId', query.get('channelId')));
	}

	/** `POST /close`. A channel closes once, however often it is asked for. */
	async start({ body }: ExtensionRequest): Promise<AssetExtensionClose> {
		const id = idOf('channelId', body.channelId);
		let start = this.starts.get(id);
		if (!start) {
			start = this.begin(id).finally(() => this.starts.delete(id));
			this.starts.set(id, start);
		}
		return start;
	}

	/**
	 * Writes down how each close stands: the engine's own record says which
	 * channels close, whoever asked for it. True where any of it is new.
	 */
	look(): boolean {
		const live = this.live();
		if (!live) return false;
		const { core } = this;
		let news = false;
		const acts = new Map(closesOf(core).map((act) => [act.row.id, act]));
		for (const channel of everyChannel(core, live.node, live.service)) {
			const id = hex(channel.row.channelId);
			const act = acts.get(id);
			if (act?.open === false) continue;
			const row = closeNow(core, live.node, live.service, channel, act?.row);
			if (!row) continue;
			// What stays there is over at once, and is looked at for a while
			// still: the chain can take another close, or none.
			const open =
				row.phase !== 'done' || (channel.left && !isSettled(core, act));
			if (act) {
				if (core.history.change(act, { row, open })) news = true;
				continue;
			}
			core.history.add<CloseAct, CloseOwn>(
				{ kind: 'close', id, ...row },
				{ peer: channel.row.peerPubkey },
				open
			);
			news = true;
		}
		return news;
	}

	/** What a pass does for them. True while one waits for the other side or for its blocks. */
	async pass(): Promise<boolean> {
		this.look();
		const acts = closesOf(this.core).filter(({ open }) => open);
		const waiting = acts.filter(({ row }) => row.phase === 'waiting');
		for (const { own } of waiting) this.core.dial(own.peer);
		const confirming = acts.filter(({ row }) => row.phase === 'confirming');
		for (const act of confirming) await this.count(act);
		// Nothing says when the two have signed, nor when the host has taken over
		// one that has all its blocks.
		const soon =
			waiting.find(({ own }) => connection(this.core, own.peer)) ??
			confirming.find(({ row }) => row.confirmations === row.needed);
		this.again.after(soon?.row.updatedAt);
		return waiting.length + confirming.length > 0;
	}

	private live(): Live | undefined {
		const node = this.core.node();
		const service = this.core.service();
		return node && service && { node, service };
	}

	/** The same for a route, which answers nothing without it. */
	private running(): Live {
		const live = this.live();
		if (!live) throw new AssetRefusal('ASSETS_STARTING');
		return live;
	}

	/** A channel that holds an asset, or that a switch holds up, and its close. */
	private find(
		{ node, service }: Live,
		id: string
	): { channel?: Channel; close: AssetExtensionClose | null } {
		const channel = everyChannel(this.core, node, service).find(
			({ row, conversion, held }) =>
				(row.auxiliary || conversion || held) && hex(row.channelId) === id
		);
		const close = channel ? closeOf(this.core, node, service, channel) : null;
		// Of one that was over before anybody looked nothing is left to say.
		return channel?.over && !close ? { close } : { channel, close };
	}

	private asked(id: string): AssetExtensionCloseCheck {
		const { core } = this;
		const live = this.running();
		const { channel, close } = this.find(live, id);
		const none: AssetExtensionCloseCheck = {
			can: false,
			reason: 'NO_CHANNEL',
			gets: null,
			feeSats: null,
			warnings: [],
			close,
			now: core.settings.now()
		};
		if (!channel) return none;
		const { row, view } = channel;
		const { count, moving } = paymentsIn(live.node, row.channelId);
		// Once both have signed, the close itself says what comes back.
		const figures =
			!close || close.phase === 'waiting'
				? estimateOf(live.node, channel)
				: undefined;
		const reason =
			stoppedBy(channel, !!connection(core, row.peerPubkey)) ??
			hinderedBy(core, live.node, live.service, channel) ??
			// Payments under way can still give the opener what it lacks.
			(figures || moving ? null : 'CLOSE_FEE_SHORT');
		const [units] = view?.assets ?? [];
		const local = units?.local ?? 0n;
		return {
			...none,
			can: !reason,
			reason,
			gets:
				figures && units
					? {
							sats: figures.sats,
							assetId: hex(units.assetId),
							units: String(local),
							withUnitsSats: figures.withUnitsSats
						}
					: null,
			feeSats: figures?.feeSats ?? null,
			warnings: reason
				? []
				: this.warnings(live, local, figures?.short !== false, count)
		};
	}

	private warnings(
		{ service }: Live,
		local: bigint,
		short: boolean,
		payments: number
	): Warning[] {
		// A wallet has no other channel for its units and its invoices.
		const wallet = this.core.settings.role === 'wallet';
		const unpaid = !wallet
			? 0
			: service.invoices().filter(({ status }) => status === 'open').length;
		const all: (Warning | false)[] = [
			wallet && local > 0n && { code: 'UNITS_ON_CHAIN' },
			short && { code: 'CLOSE_FEE_SHORT' },
			unpaid > 0 && { code: 'UNPAID_INVOICES', count: unpaid },
			payments > 0 && { code: 'PAYMENTS_UNDER_WAY', count: payments }
		];
		return all.filter((each): each is Warning => each !== false);
	}

	/** Asks the host once for the close of a channel that does not close yet. */
	private async begin(id: string): Promise<AssetExtensionClose> {
		const { core } = this;
		const live = this.running();
		const { reason, close } = this.asked(id);
		if (close) return close;
		if (reason) throw new AssetRefusal(reason, undefined, { started: false });
		let refused: unknown;
		try {
			await live.service.closeChannel({ channelId: Buffer.from(id, 'hex') });
		} catch (error) {
			refused = error;
		}
		// Whatever it answered, the engine's record says whether it has begun.
		this.noted();
		const begun = this.find(this.running(), id).close;
		if (begun) return begun;
		const code = closeCodeFor(refused);
		if (isOpenQuestion(code)) core.fault(refused);
		throw new AssetRefusal(code, undefined, { started: false });
	}

	/**
	 * `look()` for a route, which answers by the engine's record where no row
	 * can be written. Of what the route saw first, a pass does the rest.
	 */
	noted(): void {
		try {
			if (this.look()) this.core.ask();
		} catch (error) {
			this.core.fault(error);
		}
	}

	/** Counts the blocks of a close that both have signed. Of several, the one that is in a block counts. */
	private async count(act: Close): Promise<void> {
		const { id, txid, confirmations, needed } = act.row;
		const known = !!confirmations;
		const txids = known
			? [txid!]
			: signedCloses(this.core, id).map((close) => close.txid);
		let mined = txid;
		let blocks = 0;
		for (const each of txids) {
			blocks = await blocksOf(this.core, each, needed, known);
			if (!blocks) continue;
			mined = each;
			break;
		}
		// The host may have moved it on meanwhile.
		if (act.row.phase !== 'confirming' || act.row.txid !== txid || !mined)
			return;
		const other = mined !== txid;
		this.core.history.change(act, {
			row: {
				confirmations: blocks,
				...(other && { txid: mined, sats: null, feeSats: null })
			}
		});
		// What it gives goes by which one it is.
		if (other) this.look();
	}
}

export const closes: ExtensionPart = {
	routes: [
		{
			method: 'GET',
			path: '/close',
			scopes: ['readonly'],
			summary:
				'Whether the two sides can close the channel together, and what comes back'
		},
		{
			method: 'POST',
			path: '/close',
			idempotent: true,
			summary: 'Closes the channel together with the other side'
		}
	],
	events: [],
	attach(core) {
		const all = new Closes(core);
		/** What a route answers is as the host has it now. */
		const looked =
			(handler: ExtensionHandler): ExtensionHandler =>
			(request) => {
				all.noted();
				return handler(request);
			};
		return {
			handlers: {
				'GET /close': looked((request) => all.check(request)),
				'POST /close': looked((request) => all.start(request))
			},
			steps: [{ name: 'close', run: () => all.pass() }],
			onEvent({ type }): void {
				if (type === 'channel' || type === 'recovery') core.ask();
			}
		};
	}
};
