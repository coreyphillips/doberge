import type { Wallet } from 'beignet';
import { expect } from 'chai';
import { address, mssmt, proof, type TapError } from 'doberge';
import { createRequire } from 'module';
import { askedHeight, inSetting } from '../../../tests/unit/joint_network';
import * as root from '../src';
import * as extension from '../src/extension';
import * as entry from '../src/lightning';
import * as network from '../src/network';
import {
	closePolicy,
	MAINNET_SURFACES,
	statesClose,
	statesMainnet
} from './lightning-close-service-fixture';
import {
	fakeBackend,
	fakeNode,
	fakeWallet,
	nodeOn,
	tick
} from './lightning-fakes';
import { openingFixture } from './lightning-dual-splice-fixture';
import { dualConversionHost } from './lightning-joint-hosts';

/*
 * The network of an asset Lightning host: what it refuses where it is made
 * and where it starts, that it looks its network up once, and what its
 * passes say for a wallet of another one.
 */
const { V0, V1 } = mssmt.BranchVersion;
const E = entry.BeignetLightningErrorCode;
type Options = Partial<entry.AssetLightningHostOptions>;
type MadeHost = ReturnType<typeof entry.createAssetLightningHost>;

const JOINT = `${E.Unsupported}: Dual funding requires the dualFunding:v1 engine surface, and a network on which such channels run`;
const PROOF = `${E.Unsupported}: Dual funding on this network requires the proveBlocks:v1 engine surface, and a chain that takes its answers`;
const GATE = `${E.Unsupported}: Dual funding on this network requires an engine whose own gate for it is open, which it says by the mainnetFinalWallets:v1 surface`;
/** Every opt-in of jointly funded channels. */
const dualFunding = closePolicy({
	assetSplicePayments: true,
	assetConversion: {},
	assetClose: true
});
/** The library's networks, and the names that Beignet's wallet has for its own. */
const NAMES = [...Object.keys(address.TapHrp), 'bitcoin', 'testnet', ''];
const PREFIXES = [
	...Object.values(address.TapHrp),
	'',
	'TAPRT',
	'tapbc ',
	'toString',
	undefined
] as string[];
/** The networks of each prefix, whichever kind of channel they run. */
const OF: Record<string, string[]> = {
	tapbc: ['mainnet'],
	taptb: ['testnet3', 'testnet4', 'signet'],
	taprt: ['regtest']
};

/** What the engine calls the networks of each prefix. */
const NODES: Record<string, string[]> = {
	tapbc: ['mainnet'],
	taptb: ['testnet', 'signet'],
	taprt: ['regtest']
};

/** The prefix to give for the network `name`, where the refusal knows it. */
const own = (name: string): string => {
	const hrp = Object.keys(OF).find((p) => OF[p].includes(name));
	return hrp ? `: give ${hrp}` : '';
};

/** What `run` refuses with, its code first, or undefined where it does not. */
const refusal = (run: () => unknown): string | undefined => {
	try {
		run();
	} catch (error) {
		return (error as TapError).message;
	}
	return undefined;
};

describe('the network of an asset Lightning host', () => {
	let undo = (): void => undefined;
	beforeEach(() => {
		undo = statesClose();
	});
	afterEach(() => undo());

	/** Runs `run` over an engine that names, of what mainnet needs beside the rest, `named` alone. */
	const naming = <T>(named: readonly string[], run: () => T): T => {
		const back = statesMainnet(named);
		try {
			return run();
		} finally {
			back();
		}
	};
	/** A store, and what a host did with it. */
	const watchedStore = (): {
		store: Options['store'];
		rows: Map<string, string>;
		used: () => number;
	} => {
		const { rows, ...backend } = fakeBackend();
		let used = 0;
		const store = entry.lightningStore({
			...backend,
			transaction: (run) => {
				used++;
				return backend.transaction(run);
			}
		});
		return { store, rows, used: () => used };
	};
	/** A wallet of `name`, and what a host read of it beside its network and format. */
	const watchedWallet = (
		name: string,
		tree: mssmt.BranchVersion
	): { wallet: entry.AssetLightningWallet; reads: string[] } => {
		const reads: string[] = [];
		const wallet = new Proxy(
			{ ...fakeWallet(tree), network: name as address.TapNetwork },
			{
				get: (w, key): unknown => {
					if (key !== 'network' && key !== 'freighter') reads.push(String(key));
					return Reflect.get(w, key);
				}
			}
		);
		return { wallet, reads };
	};
	const start = {
		fetchProvenance: async (): Promise<never> => {
			throw Error('not reached in this test');
		}
	};

	it('has one frozen record of each network, and no single one for a prefix of three', async () => {
		const rows = Object.keys(OF).flatMap((hrp) => network.networksWith(hrp));
		expect(
			rows.map((n) => [n.name, n.engine, n.wallet, n.hrp, n.coinType])
		).to.deep.equal([
			['mainnet', 'mainnet', 'bitcoin', 'tapbc', 0],
			['testnet3', 'testnet', 'testnet', 'taptb', 1],
			['testnet4', 'testnet', 'testnet', 'taptb', 1],
			['signet', 'signet', 'signet', 'taptb', 1],
			['regtest', 'regtest', 'regtest', 'taprt', 1]
		]);
		for (const n of rows) {
			expect(n.hrp).to.equal(address.TapHrp[n.name]);
			expect(n.heights).to.deep.equal(proof.networkActivationHeights(n.name));
			expect(Object.isFrozen(n) && Object.isFrozen(n.heights)).to.equal(true);
			expect(network.surfacesOn(n)).to.deep.equal(
				n.name === 'mainnet' ? MAINNET_SURFACES : []
			);
		}
		await inSetting({ network: 'mainnet' }, async () => {
			const joint = PREFIXES.map((hrp) => network.jointNetwork(hrp));
			expect(joint.filter(Boolean)).to.deep.equal([
				{ ...rows[0], tag: 'Mainnet' },
				{ ...rows[4], tag: 'Regtest' }
			]);
			for (const n of joint) expect(Object.isFrozen(n)).to.equal(true);
		});
	});

	it('refuses jointly funded channels where it is made, before it touches its store: on mainnet over any engine that does not name both of its surfaces, and on every network but these two', async () => {
		const [PROVES, OPEN] = MAINNET_SURFACES;
		for (const [named, onMainnet, onRegtest, byItsRules] of [
			[[], PROOF, undefined, PROOF],
			[[OPEN], PROOF, undefined, PROOF],
			// An engine whose own gate is shut.
			[[PROVES], GATE, undefined, undefined],
			[[PROVES, OPEN], undefined, undefined, undefined]
		] as const)
			for (const hrp of PREFIXES)
				for (const requireProvenBlocks of [undefined, true]) {
					const { store, rows, used } = watchedStore();
					const made = (more: Options): string | undefined =>
						naming(named, () =>
							refusal(() =>
								entry.createAssetLightningHost({ store: store!, hrp, ...more })
							)
						);
					const wanted =
						hrp === 'tapbc'
							? onMainnet
							: hrp !== 'taprt'
								? JOINT
								: requireProvenBlocks
									? byItsRules
									: onRegtest;
					expect(
						made({ dualFunding, requireProvenBlocks }),
						`${named.join()}: ${hrp}`
					).to.equal(wanted);
					if (wanted) expect(used()).to.equal(0);
					expect(rows.size).to.equal(0);
					// A host without the option runs no such channel.
					if (Object.keys(OF).includes(hrp))
						expect(made({ requireProvenBlocks }), hrp).to.equal(undefined);
				}
	});

	it('needs a node and a chain that prove blocks on mainnet alone, and has its node tell its chain what is real at every start', async () => {
		for (const [name, needed] of [
			['mainnet', PROOF],
			['regtest', undefined]
		] as const)
			await inSetting({ network: name }, async () => {
				const host = (more: Options = { dualFunding }): MadeHost =>
					entry.createAssetLightningHost({
						store: watchedStore().store!,
						hrp: address.TapHrp[name],
						...askedHeight(),
						...more
					});
				const wallet = fakeWallet();
				for (const canProveBlocks of [undefined, (): boolean => false]) {
					const made = host();
					const node = Object.assign(fakeNode(), { canProveBlocks });
					expect(
						refusal(() => made.attachment.bind(node)),
						name
					).to.equal(needed);
					if (needed) continue;
					made.start(wallet, start).close();
				}
				const over = host();
				over.attachment.bind(fakeNode());
				expect(
					refusal(() => over.start({ ...wallet, chain: {} as never }, start)),
					name
				).to.equal(needed);
				over.close();
				const store = watchedStore().store!;
				const made = host({ dualFunding, store });
				const given: unknown[][] = [];
				const chain = {
					proveBlocksWith: (...of: unknown[]): void => {
						expect(made.service(), 'before anything runs').to.equal(undefined);
						given.push(of);
					}
				} as unknown as entry.AssetLightningWallet['chain'];
				const splitTree = wallet.freighter.splitTree === V1 ? V0 : V1;
				const nodes = [fakeNode(), fakeNode()];
				for (const node of nodes) {
					made.attachment.bind(node);
					// A start that is refused for another reason leaves the wallet
					// to its own sends and receives.
					const other = { ...wallet, chain, freighter: { splitTree } as never };
					expect(refusal(() => made.start(other, start))).to.contain(
						'splitTreeActivationHeight'
					);
					made.start({ ...wallet, chain }, start);
					await tick();
					made.close();
				}
				expect(
					given.map(([node, kept], i) => [
						node === nodes[Math.floor(i / 2)],
						kept === store
					])
				).to.deep.equal(Array(4).fill([true, true]));
			});
	});

	it('does not start over a chain that proves blocks and cannot say by them what is over', async () => {
		await inSetting({ network: 'regtest' }, async () => {
			const made = entry.createAssetLightningHost({
				store: watchedStore().store!,
				hrp: 'taprt',
				...askedHeight()
			});
			const read = async (): Promise<undefined> => undefined;
			const reads = { confirmed: read, spender: read };
			for (const [without, missing] of [
				[['confirmed', 'spender'], 'confirmed and spender'],
				[['confirmed'], 'confirmed'],
				[['spender'], 'spender'],
				[[], undefined]
			] as const)
				for (const has of [
					{ provenBlocks: {} },
					// It proves them from the start on.
					{
						proveBlocksWith(this: { provenBlocks?: object }): void {
							this.provenBlocks = {};
						}
					}
				]) {
					const chain: Record<string, unknown> = { ...has, ...reads };
					for (const one of without) delete chain[one];
					const wallet = { ...fakeWallet(), chain: chain as never };
					made.attachment.bind(fakeNode());
					expect(refusal(() => made.start(wallet, start))).to.equal(
						missing &&
							`${E.Unsupported}: A wallet's chain with provenBlocks needs ${missing} as well, or its host would end nothing for good`
					);
					expect(!!made.service()).to.equal(!missing);
					await tick();
					made.close();
				}
		});
	});

	it('is not made for a prefix that no network has', () => {
		for (const hrp of PREFIXES.filter((p) => !OF[p])) {
			const { store, rows } = watchedStore();
			expect(
				refusal(() => entry.createAssetLightningHost({ store: store!, hrp })),
				hrp
			).to.equal(`${E.Channel}: Unsupported asset channel network`);
			expect(rows.size).to.equal(0);
		}
	});

	it('takes a node of its own network alone, with or without jointly funded channels, and keeps no other', async () => {
		const names = [...Object.values(NODES).flat(), 'simnet'];
		// On mainnet's setting such channels run on two networks.
		await inSetting({ network: 'mainnet' }, async () => {
			for (const hrp of Object.keys(OF))
				for (const more of hrp === 'taptb' ? [{}] : [{}, { dualFunding }]) {
					const { store, rows, used } = watchedStore();
					const made = entry.createAssetLightningHost({
						store: store!,
						hrp,
						...more
					});
					const its = NODES[hrp];
					const before = used();
					for (const name of names.filter((each) => !its.includes(each))) {
						const asked: string[] = [];
						const node = new Proxy(nodeOn(name), {
							get: (n, key): unknown => {
								const value: unknown = Reflect.get(n, key);
								if (typeof value !== 'function') return value;
								return (...args: unknown[]): unknown => {
									asked.push(String(key));
									return (value as (...of: unknown[]) => unknown)(...args);
								};
							}
						});
						expect(
							refusal(() => made.attachment.bind(node)),
							`${hrp}: ${name}`
						).to.equal(
							`${E.Invalid}: hrp ${hrp} is for ${its.join(' and ')}, and the node is on ${name}`
						);
						expect(asked).to.deep.equal(['getNodeInfo']);
						expect(refusal(() => made.start(fakeWallet(), start))).to.equal(
							`${E.NotReady}: the engine has not bound its node yet`
						);
					}
					expect([used(), rows.size]).to.deep.equal([before, 0]);
					for (const name of its)
						expect(
							refusal(() =>
								entry
									.createAssetLightningHost({ store: store!, hrp, ...more })
									.attachment.bind(nodeOn(name))
							),
							`${hrp}: ${name}`
						).to.equal(undefined);
				}
		});
	});

	it('starts for a wallet of its own network alone, and touches nothing of another', async () => {
		const started = async (
			hrp: string,
			more: Options,
			tree: mssmt.BranchVersion,
			text: (name: string) => string
		): Promise<void> => {
			const { store, rows, used } = watchedStore();
			const made = entry.createAssetLightningHost({
				store: store!,
				hrp,
				...more
			});
			made.attachment.bind(nodeOn(NODES[hrp][0]));
			const before = used();
			for (const name of NAMES) {
				if (OF[hrp].includes(name)) continue;
				const { wallet, reads } = watchedWallet(name, tree);
				expect(
					refusal(() => made.start(wallet, start)),
					`${hrp}: ${name}`
				).to.equal(text(name));
				expect(made.service()).to.equal(undefined);
				expect(reads).to.deep.equal([]);
				expect(used()).to.equal(before);
				expect(rows.size).to.equal(0);
			}
			for (const name of OF[hrp]) {
				const { wallet, reads } = watchedWallet(name, tree);
				const service = made.start(wallet, start);
				expect(reads, `${hrp}: ${name}`).not.to.deep.equal([]);
				await tick();
				service.close();
			}
		};
		const differs =
			(hrp: string) =>
			(name: string): string =>
				`${E.Invalid}: hrp ${hrp} is not the address prefix of the wallet's network, ${name}${own(name)}`;
		// Without the option, on every network: a prefix is not looked at more.
		await started('tapbc', {}, V1, differs('tapbc'));
		await started('taptb', {}, V1, differs('taptb'));
		await started('taprt', {}, V0, differs('taprt'));
		await started('taprt', { dualFunding }, V0, () => JOINT);
		await inSetting({ network: 'mainnet' }, async () => {
			const more = { ...askedHeight(), dualFunding };
			await started('tapbc', more, V1, () => JOINT);
			await started('taprt', { dualFunding }, V0, () => JOINT);
		});
	});

	it("keeps a store to its channels' network, whose name it writes everywhere but on regtest", async () => {
		const NAME = 'tap/network/v1';
		const starts = async (
			name: 'mainnet' | 'regtest',
			store: Options['store'],
			more: Options = { dualFunding }
		): Promise<string | undefined> =>
			inSetting({ network: name }, async () => {
				const back = statesMainnet(MAINNET_SURFACES);
				const made = entry.createAssetLightningHost({
					store: store!,
					hrp: address.TapHrp[name],
					...askedHeight(),
					...more
				});
				made.attachment.bind(
					Object.assign(fakeNode(), { canProveBlocks: () => true })
				);
				const refused = refusal(() => made.start(fakeWallet(), start));
				expect(!!made.service(), refused).to.equal(!refused);
				await tick();
				made.close();
				back();
				return refused;
			});
		const main = watchedStore();
		for (let i = 0; i < 2; i++) {
			expect(await starts('mainnet', main.store)).to.equal(undefined);
			expect(
				[...main.rows].filter(([key]) => key.includes('network'))
			).to.deep.equal([[`ln/${NAME}`, 'mainnet']]);
		}
		expect(entry.assetLightningBackup(main.store!)).to.deep.equal({
			version: 1,
			network: 'mainnet',
			rows: []
		});
		const held = [...main.rows];
		expect(await starts('regtest', main.store)).to.equal(
			`${E.Invalid}: the store holds channels on mainnet, and this host is on regtest`
		);
		expect([...main.rows]).to.deep.equal(held);
		// Regtest writes none, as before, also where its blocks have to be proved,
		// and without such channels nobody does.
		const others = [watchedStore(), watchedStore(), watchedStore()];
		expect(await starts('regtest', others[0].store)).to.equal(undefined);
		expect(await starts('mainnet', others[1].store, {})).to.equal(undefined);
		expect(
			await starts('regtest', others[2].store, {
				dualFunding,
				requireProvenBlocks: true
			})
		).to.equal(undefined);
		for (const { rows, store } of others) {
			expect([...rows.keys()].filter((key) => key.includes(NAME))).to.be.empty;
			expect(entry.assetLightningBackup(store!)).to.deep.equal({
				version: 1,
				rows: []
			});
			// It has no such channel yet, so it is mainnet's from now on.
			expect(await starts('mainnet', store)).to.equal(undefined);
			expect(rows.get(`ln/${NAME}`)).to.equal('mainnet');
		}
		// One that has such a channel and no name is regtest's.
		const opened = await (await openingFixture()).device(0, 4);
		const channels = entry.assetLightningBackup(opened.store).rows;
		expect(channels).to.have.length(1);
		const { store, rows } = watchedStore();
		for (const { key, value } of channels) rows.set(`ln/${key}`, value);
		const before = [...rows];
		expect(await starts('mainnet', store)).to.equal(
			`${E.Invalid}: the store holds channels and names no network, so they are not on mainnet`
		);
		expect([...rows]).to.deep.equal(before);
		expect(await starts('regtest', store)).to.equal(undefined);
		expect(entry.assetLightningBackup(store!)).to.deep.equal({
			version: 1,
			rows: channels
		});
	});

	it('looks its network up once, where it is made', async () => {
		const seen: string[] = [];
		const module = network as { jointNetwork: typeof network.jointNetwork };
		const was = module.jointNetwork;
		module.jointNetwork = (hrp): ReturnType<typeof was> => {
			seen.push(hrp);
			return was(hrp);
		};
		try {
			await inSetting({ network: 'regtest' }, async () => {
				const { store } = watchedStore();
				const plain = entry.createAssetLightningHost({
					store: store!,
					hrp: 'taprt'
				});
				expect(plain.service()).to.equal(undefined);
				expect(seen).to.deep.equal([]);
				const made = entry.createAssetLightningHost({
					store: store!,
					hrp: 'taprt',
					dualFunding
				});
				for (let i = 0; i < 2; i++) {
					made.attachment.bind(fakeNode());
					const service = made.start(fakeWallet(V0), start);
					await service.resume();
					await tick();
					made.close();
				}
				expect(seen).to.deep.equal(['taprt']);
			});
		} finally {
			module.jointNetwork = was;
		}
	});

	it('says once what each of its passes did not do for a wallet of another network', async () => {
		const { store } = watchedStore();
		const did = (what: string): string =>
			`${E.ConversionRefused}: The ${what} did nothing: the wallet is on signet, and this host's channels are on regtest`;
		await inSetting({ network: 'regtest' }, async () => {
			// The next process's host says it again, once.
			for (let process = 0; process < 2; process++) {
				const errors: unknown[] = [];
				const made = dualConversionHost(
					store!,
					{ feerateMarginPerKw: 250 },
					(error) => errors.push(error)
				);
				await made.attach(watchedWallet('signet', V0).wallet);
				for (let block = 0; block < 3; block++) {
					await made.importPass();
					await made.reanchorPass();
					await made.closedPass(['aa'.repeat(32)]);
				}
				expect(errors.map((e) => (e as Error).message)).to.deep.equal([
					did('restored import of conversion outputs'),
					did('re-anchor of retracted conversions'),
					did('settle of closed conversions')
				]);
			}
		});
	});

	it("gives a wallet's keys the coin type of its network, and none to a name that it does not know", () => {
		const keysOf = (name: string): root.BeignetKeys =>
			new root.BeignetKeys(
				{ network: name } as Wallet,
				new root.MemoryKeyIndexStore()
			);
		for (const [name, coinType] of [
			['bitcoin', 0],
			['testnet', 1],
			['signet', 1],
			['regtest', 1]
		] as const)
			expect(keysOf(name).coinType, name).to.equal(coinType);
		for (const name of ['mainnet', 'testnet3', 'testnet4', '', 'toString'])
			expect(refusal(() => keysOf(name))).to.equal(
				`${root.BeignetErrorCode.Network}: no asset keys for Beignet network "${name}"`
			);
	});

	it('keeps its records inside the package', () => {
		const load = createRequire(__filename);
		for (const at of [
			'@doberge/beignet/dist/network.js',
			'@doberge/beignet/dist/lightning-host.js',
			'@doberge/beignet/network',
			'doberge/dist/lightning/dual-funding-network.js'
		])
			expect(() => load(at), at).to.throw(Error, 'is not defined by "exports"');
		const kept = new Set<unknown>(Object.values(network));
		for (const surface of [root, entry, extension]) {
			expect(surface).not.to.have.property('mainnetDualFunding');
			for (const [name, value] of Object.entries(surface))
				expect(kept.has(value), name).to.equal(false);
		}
	});
});
