import type { rfq } from 'doberge';
import { AssetRefusal, codeFor, isOpenQuestion } from './extension-codes';
import { within } from './extension-pass';
import { ROWS } from './extension-rows';
import type {
	AskingCore,
	ExtensionCore,
	ExtensionPart
} from './extension-types';
import { connection, converts } from './extension-wait';
import type { PeerAssetOffer } from './lightning-discovery';
import type { LightningStoreBackend } from './lightning-store';

/** An asset as an app shows it. What nobody has said of it is null. */
export interface AssetExtensionUnit {
	assetId: string;
	/** Its first 6 characters and its last 6, to tell assets apart by eye. */
	shortId: string;
	name: string | null;
	ticker: string | null;
	/** How many digits of a number of base units stand behind the point. */
	decimals: number | null;
	/** Who said it: `issuer` is the asset's own genesis, which the asset ID proves. */
	source: 'issuer' | null;
}

interface Price {
	/** The base units the primary gives for one bitcoin, as an exact decimal number. */
	bid: string | null;
	/** The base units it takes for one bitcoin. */
	ask: string | null;
	/** When the two came, in milliseconds. */
	priceAt: number | null;
}
/** `GET /assets`: what the wallet can switch to, or what a primary offers. */
export type AssetExtensionAssets = (AssetExtensionUnit &
	Price & {
		/** The wallet's own time when it answered: the clock of an app may be off. */
		now: number;
	})[];

/** How many assets are listed, and how many names are kept beside those of the wallet's own. */
const MOST = 100;
const PREFIX = `${ROWS.app}asset/`;

type Known = Pick<AssetExtensionUnit, 'name' | 'ticker' | 'decimals'>;
const UNKNOWN: Known = { name: null, ticker: null, decimals: null };

const shown = (assetId: string, known: Known): AssetExtensionUnit => ({
	assetId,
	shortId: `${assetId.slice(0, 6)}\u{2026}${assetId.slice(-6)}`,
	...known,
	source: known.name === null && known.decimals === null ? null : 'issuer'
});

/** A text of somebody else's without what is drawn as nothing, or turns the text around it. */
const clean = (text: string | undefined): string | null =>
	text?.replace(/[\p{C}\p{Zl}\p{Zp}\p{DI}\u{2800}\u{1d159}]/gu, '').trim() ||
	null;

/** What assets are called, as the wallet has learned it. */
export class AssetNames {
	private readonly read = new Map<string, Known>();

	constructor(private readonly storage: LightningStoreBackend) {}

	of(assetId: string): AssetExtensionUnit {
		return shown(assetId, this.known(assetId));
	}

	/** Whether nothing is left to learn of it. */
	complete(assetId: string): boolean {
		const { name, decimals } = this.known(assetId);
		return name !== null && decimals !== null;
	}

	/** Adds what the ID of an asset proves of it. What is known does not change. */
	learn(
		assetId: string,
		said: Pick<PeerAssetOffer, 'name' | 'ticker' | 'decimalDisplay'>,
		held = false
	): AssetExtensionUnit {
		const before = this.known(assetId);
		const known: Known = {
			name: before.name ?? clean(said.name),
			ticker: before.ticker ?? clean(said.ticker),
			decimals: before.decimals ?? said.decimalDisplay ?? null
		};
		const row = JSON.stringify(known);
		if (
			row !== JSON.stringify(before) &&
			(before !== UNKNOWN || held || this.storage.list(PREFIX).length < MOST)
		) {
			this.storage.set(PREFIX + assetId, row);
			this.read.set(assetId, known);
		}
		return shown(assetId, known);
	}

	private known(assetId: string): Known {
		const read = this.read.get(assetId);
		if (read) return read;
		const row = this.storage.get(PREFIX + assetId);
		if (row === null) return UNKNOWN;
		try {
			const known = { ...UNKNOWN, ...(JSON.parse(row) as Known) };
			this.read.set(assetId, known);
			return known;
		} catch {
			// A row that does not read is learned again.
			return UNKNOWN;
		}
	}
}

/** How long `/assets` waits for the primary. */
const LIST_MS = 4_000;
/** How many assets it is asked about at once. The host takes no more than 8 such asks. */
const AT_ONCE = 4;
const FRESH_MS = 120_000;
/** How long an answer that left something out stands before a pass asks that peer again. */
const ANEW_MS = 3_600_000;

const hex = (bytes: Buffer): string => bytes.toString('hex');

const decimalOf = ({ coefficient, scale }: rfq.FixedPoint): string => {
	const digits = String(coefficient).padStart(scale + 1, '0');
	const point = digits.length - scale;
	const rest = digits.slice(point).replace(/0+$/, '');
	return digits.slice(0, point) + (rest && `.${rest}`);
};
const NO_PRICE: Price = { bid: null, ask: null, priceAt: null };
const priceOf = ({ bid, ask, receivedAt }: PeerAssetOffer): Price =>
	bid || ask
		? {
				bid: bid ? decimalOf(bid) : null,
				ask: ask ? decimalOf(ask) : null,
				priceAt: Number(receivedAt) * 1000
			}
		: NO_PRICE;

interface Offered {
	/** The primary whose list it is. */
	peer: string;
	assets: Map<string, { unit: AssetExtensionUnit; price: Price }>;
}
/** The assets that a primary offers, as it said last. */
interface Listed {
	peer: string;
	/** When, in milliseconds. */
	at: number;
	ids: string[];
}
const LISTED = `${ROWS.app}offers`;

/** What the wallet's primary offers. The list is kept over a restart, and its prices end with the module. */
export class Offers {
	/** Whether the primary gave no answer when it was asked last. */
	isSilent = false;
	private last?: Offered;
	/** The ask that is under way, and whom it asks. */
	private round?: { peer: string; done: Promise<void> };
	private naming = false;
	/** When a peer last answered a pass about an asset, by the two. */
	private readonly answered = new Map<string, number>();

	constructor(private readonly core: AskingCore) {}

	/** What a primary said last. Undefined before it ever did. */
	of(peer: string): Listed | undefined {
		const kept = this.core.storage.get(LISTED);
		try {
			const listed = kept ? (JSON.parse(kept) as Listed) : undefined;
			return listed?.peer === peer ? listed : undefined;
		} catch {
			// It is asked again.
			return undefined;
		}
	}

	/**
	 * Has the primary asked again once its list is old, and forgets the list of
	 * one that has no assets. No pass waits for the answer, and one that changes
	 * something asks for a pass. True while the last ask had none.
	 */
	look(peer: string | undefined): boolean {
		const { core } = this;
		const init = connection(core, peer);
		// Its connect asks for a pass.
		if (!peer || !init) return false;
		if (converts(init.features) === false) {
			if (this.of(peer)) core.storage.delete(LISTED);
			return false;
		}
		const age = core.settings.now() - (this.of(peer)?.at ?? -Infinity);
		if (this.isSilent || Math.abs(age) >= FRESH_MS)
			this.refresh(peer).catch((error: unknown) => this.log(error));
		return this.isSilent;
	}

	/** What it offers now, or as it said last while it does not answer. */
	async list(): Promise<AssetExtensionAssets> {
		if (!this.core.service()) throw new AssetRefusal('ASSETS_STARTING');
		const peer = await this.core.primaryPeer();
		try {
			if (!peer) throw new AssetRefusal('NO_PRIMARY');
			if ((await within(this.refresh(peer), LIST_MS, 'late')) === 'late')
				throw new AssetRefusal('PEER_UNREACHABLE');
		} catch (error) {
			if (!peer || this.last?.peer !== peer) throw error;
			this.log(error);
		}
		const now = this.core.settings.now();
		return [...(this.last?.assets.values() ?? [])].map(({ unit, price }) => ({
			...unit,
			...((price.priceAt ?? 0) < now - FRESH_MS ? NO_PRICE : price),
			now
		}));
	}

	/**
	 * Asks what the assets in the wallet's channels are called, while that is
	 * not known: again at once where no answer came, and after an hour where
	 * it left something out, which an issuer may have done for good. Closed
	 * channels are listed too, and their peers may be gone.
	 * No pass waits for it: a primary that does not know the question leaves
	 * it open for five seconds.
	 */
	nameHeld(): void {
		const { core } = this;
		const service = core.service();
		if (!service || this.naming) return;
		const held = service
			.channels()
			.flatMap(({ peer, assets }) =>
				assets.map(({ assetId }) => ({ peer, assetId, id: hex(assetId) }))
			);
		const learn = async (): Promise<void> => {
			for (const { peer, assetId, id } of held)
				try {
					const about = hex(peer) + id;
					const since =
						core.settings.now() - (this.answered.get(about) ?? -Infinity);
					if (core.names.complete(id) || since < ANEW_MS) continue;
					const offer = await service.peerAssetOffer(peer, assetId);
					this.answered.set(about, core.settings.now());
					core.names.learn(id, offer, true);
					// `/state` says it from now on, which the next pass tells the app.
					if (core.names.complete(id)) core.ask();
				} catch (error) {
					this.log(error);
				}
			this.naming = false;
		};
		this.naming = true;
		void learn();
	}

	/** One ask of a primary at a time, whoever wants it. */
	private refresh(peer: string): Promise<void> {
		if (this.round?.peer === peer) return this.round.done;
		const said = (): string =>
			JSON.stringify([
				this.isSilent,
				this.of(peer)?.ids.map((id) => this.core.names.of(id))
			]);
		const before = said();
		const done = this.ask(peer).finally(() => {
			if (this.round?.done === done) this.round = undefined;
			// `/state` says it from now on, which the next pass tells the app.
			if (said() !== before) this.core.ask();
		});
		this.round = { peer, done };
		return done;
	}

	/** The list, then what each asset is called and trades at. */
	private async ask(name: string): Promise<void> {
		const { core } = this;
		const service = core.service();
		if (!service) throw new AssetRefusal('ASSETS_STARTING');
		const isAble = converts(connection(core, name)?.features) !== false;
		if (this.last?.peer !== name || !isAble) this.last = undefined;
		if (!isAble) throw new AssetRefusal('PRIMARY_UNSUPPORTED');
		const peer = Buffer.from(name, 'hex');
		let ids: Buffer[];
		try {
			ids = (await service.listPeerAssetIds(peer)).slice(0, MOST);
			this.isSilent = false;
		} catch (error) {
			this.isSilent = true;
			throw error;
		}
		// The app has named another primary since.
		if (this.round?.peer !== name) return;
		const listed: Listed = {
			peer: name,
			at: core.settings.now(),
			ids: ids.map(hex)
		};
		core.storage.set(LISTED, JSON.stringify(listed));
		const before = this.last?.assets;
		const assets: Offered['assets'] = new Map(
			ids.map(hex).map((id) => [
				id,
				{
					unit: core.names.of(id),
					price: before?.get(id)?.price ?? NO_PRICE
				}
			])
		);
		this.last = { peer: name, assets };
		const next = async (): Promise<void> => {
			for (let id = ids.shift(); id; id = ids.shift())
				try {
					const offer = await service.peerAssetOffer(peer, id, {
						skipDescription: core.names.complete(hex(id))
					});
					assets.set(hex(id), {
						unit: core.names.learn(hex(id), offer),
						price: priceOf(offer)
					});
				} catch (error) {
					// One that has gone answers none of the others either.
					if (codeFor(error) === 'PEER_UNREACHABLE') ids.length = 0;
					this.log(error);
				}
		};
		await Promise.all(Array.from({ length: AT_ONCE }, next));
	}

	/** Not that the primary does not answer: that is no fault of the wallet's. */
	private log(error: unknown): void {
		if (isOpenQuestion(codeFor(error))) this.core.fault(error);
	}
}

/** What a primary itself offers, by its price policy. */
const ownOffers = ({
	names,
	policy,
	service,
	settings
}: ExtensionCore): AssetExtensionAssets => {
	if (!service()) throw new AssetRefusal('ASSETS_STARTING');
	return policy!.assets
		.flatMap(({ asset }) => asset.assetId ?? [])
		.map((id) => ({
			...names.of(hex(id)),
			...NO_PRICE,
			now: settings.now()
		}));
};

/** What assets are called, and what of them is on offer. */
export const names: ExtensionPart = {
	routes: [
		{
			method: 'GET',
			path: '/assets',
			scopes: ['readonly'],
			summary: 'The assets the wallet can switch to, or that a primary offers'
		}
	],
	events: [],
	attach(core) {
		const { offers } = core;
		return {
			handlers: {
				'GET /assets': () => (offers ? offers.list() : ownOffers(core))
			},
			steps: offers ? [{ name: 'names', run: () => offers.nameHeld() }] : []
		};
	}
};
