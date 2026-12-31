import type { rfq } from 'doberge';
import { AssetRefusal, codeFor, isOpenQuestion } from './extension-codes';
import { within } from './extension-pass';
import { ROWS } from './extension-rows';
import type { ExtensionCore, ExtensionPart } from './extension-types';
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

/** What the wallet's primary offers. The list and its prices end with the module. */
class Offers {
	private last?: Offered;
	private round?: Promise<void>;
	private naming = false;
	/** When a peer last answered a pass about an asset, by the two. */
	private readonly answered = new Map<string, number>();

	constructor(private readonly core: ExtensionCore) {}

	/** What it offers now, or as it said last while it does not answer. */
	async list(): Promise<AssetExtensionAssets> {
		this.round ??= this.ask().finally(() => {
			this.round = undefined;
		});
		try {
			if ((await within(this.round, LIST_MS, 'late')) === 'late')
				throw new AssetRefusal('PEER_UNREACHABLE');
		} catch (error) {
			if (!this.last) throw error;
			this.log(error);
		}
		const now = this.core.settings.now();
		return [...this.last!.assets.values()].map(({ unit, price }) => ({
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

	/** One round: the list, then what each asset is called and trades at. */
	private async ask(): Promise<void> {
		const { core } = this;
		const service = core.service();
		if (!service) throw new AssetRefusal('ASSETS_STARTING');
		const name = await core.primaryPeer();
		if (!name) throw new AssetRefusal('NO_PRIMARY');
		if (this.last?.peer !== name) this.last = undefined;
		const peer = Buffer.from(name, 'hex');
		const ids = (await service.listPeerAssetIds(peer)).slice(0, MOST);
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
		const offers = new Offers(core);
		return {
			handlers: {
				'GET /assets': () => (core.policy ? ownOffers(core) : offers.list())
			},
			steps: core.policy
				? []
				: [{ name: 'names', run: () => offers.nameHeld() }]
		};
	}
};
