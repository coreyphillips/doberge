import { AssetRefusal } from './extension-codes';
import { AssetNames, Offers } from './extension-names';
import type { ExtensionSettings } from './extension-options';
import { followed, Pass, type PassReport } from './extension-pass';
import {
	infoOf,
	offersOf,
	rowOf,
	stateStep,
	type AssetExtensionState
} from './extension-reads';
import type {
	AskingCore,
	ExtensionAttachment,
	ExtensionContext,
	ExtensionCore,
	ExtensionHandler,
	ExtensionRoute
} from './extension-types';
import { connection } from './extension-wait';
import { PeerAssetDiscovery } from './lightning-discovery';
import type { IAssetNode } from './lightning-engine';

/*
 * The module in an ordinary wallet, which can hold no asset. Its app makes it
 * one that can once a person chooses an asset, so this shows a wallet what its
 * primary offers, and says of everything else why it cannot be done yet. It
 * makes no key, and has no part in the node's channels: the engine starts such
 * a wallet with the module and without it.
 */

const WHY = 'WALLET_UNSUPPORTED';
const NOTHING = { sending: new Map(), arriving: new Map(), onChain: new Map() };

/** What the module has in every wallet. */
export interface AnyWallet {
	context: ExtensionContext;
	settings: ExtensionSettings;
	network: ExtensionCore['network'];
	primaryPeer: ExtensionCore['primaryPeer'];
	fault: ExtensionCore['fault'];
	report: PassReport;
	/** A handler whose errors its caller reads as codes. */
	answered(handler: ExtensionHandler): ExtensionHandler;
}

export const attachOrdinary = (
	{
		context,
		settings,
		network,
		primaryPeer,
		fault,
		report,
		answered
	}: AnyWallet,
	routes: readonly ExtensionRoute[]
): ExtensionAttachment => {
	const { storage } = context;
	let node: IAssetNode | undefined;
	let discovery: PeerAssetDiscovery | undefined;
	let unfollow: (() => void) | undefined;
	const core: AskingCore &
		Parameters<typeof infoOf>[0] &
		Pick<ExtensionCore, 'emit'> = {
		settings,
		network,
		storage,
		names: new AssetNames(storage),
		node: () => node,
		service: () =>
			discovery && {
				channels: () => [],
				listPeerAssetIds: (peer) => discovery!.list(peer),
				peerAssetOffer: (...asked) => discovery!.offer(...asked)
			},
		primaryPeer,
		failing: () => pass.failing(),
		ask: () => pass.ask(),
		emit: (event, data) => context.emit(event, data),
		fault
	};
	const offers = new Offers(core);
	const stateOf = (primary: string | undefined): AssetExtensionState => {
		const { ids, said } = offersOf(
			{ offers },
			primary,
			connection(core, primary)
		);
		return {
			assets: (ids ?? []).map((id) => rowOf(core, id, true, [], NOTHING, WHY)),
			bitcoinChannels: [],
			unknown: [],
			offers: said,
			now: settings.now()
		};
	};
	const isWallet = settings.role === 'wallet';
	const pass = new Pass(
		isWallet
			? [
					{
						name: 'start',
						once: true,
						run(): void {
							discovery = new PeerAssetDiscovery(
								node!,
								undefined,
								(peer) => !!connection(core, peer.toString('hex')),
								false,
								{
									now: () => BigInt(Math.floor(settings.now() / 1000)),
									onError: fault
								}
							);
						}
					},
					stateStep({ ...core, offers }, stateOf)
				]
			: [],
		report
	);
	const refused = (): never => {
		throw new AssetRefusal(WHY);
	};
	const handlers: Record<string, ExtensionHandler> = {
		...Object.fromEntries(
			routes.map(({ method, path }) => [`${method} ${path}`, refused])
		),
		'GET /info': () =>
			infoOf(core, { ready: false, reason: WHY, provesBlocks: null }),
		...(isWallet
			? {
					'GET /state': async () => stateOf(await primaryPeer()),
					'GET /assets': () => offers.list()
				}
			: {})
	};
	return {
		handlers: Object.fromEntries(
			Object.entries(handlers).map(([route, handler]) => [
				route,
				answered(handler)
			])
		),
		bind(bound): void {
			node = bound as IAssetNode;
		},
		start(): void {
			unfollow = node && followed(node, core);
			pass.ask();
		},
		async stop(): Promise<void> {
			unfollow?.();
			await pass.stop();
			discovery?.close();
		},
		status: () => ({
			role: settings.role,
			ready: false,
			failing: pass.failing().map(({ step }) => step)
		})
	};
};
