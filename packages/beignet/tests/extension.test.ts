import { expect } from 'chai';
import type { IBeignetExtension } from 'beignet/node';
import { Transaction } from 'bitcoinjs-lib';
import fs from 'fs';
import { createRequire } from 'module';
import net from 'net';
import os from 'os';
import path from 'path';
import { proof, rfq, store } from 'doberge';
import * as entry from '../src/extension';
import type {
	AssetExtensionInfo,
	AssetExtensionOptions
} from '../src/extension';
import { assetBackend } from '../src/extension-rows';
import { DualConversionHost } from '../src/lightning-dual-conversion';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import { assetLightningSupport } from '../src/lightning-engine';
import { AssetLightningService } from '../src/lightning-service';
import {
	allRows,
	boot,
	engineFits,
	loadExtensions,
	newRows,
	PRIMARY,
	until,
	viewOf,
	watchFlows,
	type Booted,
	type Refusal
} from './extension-harness';
import { MAINNET_SURFACES, statesApi } from './lightning-close-service-fixture';
import { FUNDED, FUNDED_ASSET } from './lightning-fakes';

const PACKAGE = path.join(__dirname, '..');
const load = createRequire(__filename);
interface Info {
	role: string;
	ready: boolean;
	reason: string | null;
	network: string;
	converts: boolean | null;
	primary: unknown;
	backup: unknown;
	failing: { step: string; code: string; since: number }[];
}
/** What a test uses of the engine's `BeignetNode`. */
interface WholeNode {
	extensionHost: Booted['host'];
	getInfo(): { nodeId: string; listening?: boolean };
	connectPeer(peer: string, host: string, port: number): Promise<unknown>;
	destroy(): Promise<void>;
}
/** A port nothing listens on, below those a system hands to its own connections. */
const freePort = async (): Promise<number> => {
	for (;;) {
		const port = 20_000 + Math.floor(Math.random() * 10_000);
		const free = await new Promise<boolean>((resolve) => {
			const probe = net.createServer();
			probe.once('error', () => resolve(false));
			probe.listen(port, () => probe.close(() => resolve(true)));
		});
		if (free) return port;
	}
};
const wallet = (more: object = {}): AssetExtensionOptions =>
	({ role: 'wallet', ...more }) as AssetExtensionOptions;
const primary = (more: object = {}): AssetExtensionOptions =>
	({ role: 'primary', ...more }) as AssetExtensionOptions;

describe('@doberge/beignet/extension', function () {
	this.timeout(60000);
	let running: Booted[] = [];
	const up = async (
		...given: Parameters<typeof boot>
	): ReturnType<typeof boot> => {
		const booted = await boot(...given);
		running.push(booted);
		return booted;
	};
	afterEach(async () => {
		for (const booted of running) await booted.stop();
		running = [];
	});
	const needsEngine = function (this: Mocha.Context): void {
		if (!engineFits()) this.skip();
	};

	describe('the entry', () => {
		it('exports the factory, the list of codes and the store of the units, and nothing else', () => {
			expect(Object.keys(entry).sort()).to.deep.equal([
				'ASSET_EXTENSION_CODES',
				'assetRows',
				'createAssetExtension'
			]);
		});

		it('is in the package, with its version', () => {
			const manifest = JSON.parse(
				fs.readFileSync(path.join(PACKAGE, 'package.json'), 'utf8')
			);
			expect(manifest.exports['./extension']).to.deep.equal({
				types: './dist/extension.d.ts',
				default: './dist/extension.js'
			});
			expect(entry.createAssetExtension(wallet()).version).to.equal(
				manifest.version
			);
		});

		it('returns what the engine loads: who may call each route, and the cues', () => {
			// Held to the engine's own type by the type check of the tests.
			const extension: IBeignetExtension = entry.createAssetExtension(wallet());
			expect(extension.id).to.equal('assets');
			expect(extension.api).to.equal(1);
			const shown = ({ routes }: IBeignetExtension): unknown[] =>
				(routes ?? []).map((route) => [
					route.method,
					route.path,
					...(route.scopes ?? ['admin alone']),
					...(route.idempotent ? ['once'] : [])
				]);
			const either = [
				['GET', '/info', 'readonly'],
				['GET', '/state', 'readonly'],
				['GET', '/assets', 'readonly'],
				['GET', '/close', 'readonly'],
				['POST', '/close', 'admin alone', 'once'],
				['POST', '/onchain/send/quote', 'admin alone'],
				['POST', '/onchain/send', 'admin alone', 'once'],
				['GET', '/onchain/send', 'readonly'],
				['GET', '/onchain/send/proof', 'admin alone']
			];
			expect(shown(extension)).to.have.deep.members([
				...either,
				['POST', '/receive/quote', 'invoice'],
				['POST', '/receive', 'invoice', 'once'],
				['GET', '/receive', 'readonly', 'invoice'],
				['POST', '/send/quote', 'admin alone'],
				['POST', '/send', 'admin alone', 'once'],
				['GET', '/send', 'readonly'],
				['GET', '/history', 'readonly'],
				['POST', '/swap/quote', 'admin alone'],
				['POST', '/swap', 'admin alone', 'once'],
				['GET', '/swap', 'readonly'],
				['POST', '/hold/quote', 'admin alone'],
				['POST', '/hold', 'admin alone', 'once'],
				['POST', '/hold/cancel', 'admin alone', 'once'],
				['GET', '/switch', 'readonly'],
				['POST', '/switch/quote', 'admin alone'],
				['POST', '/switch/start', 'admin alone', 'once'],
				['GET', '/switch/status', 'readonly']
			]);
			expect(extension.events).to.have.members([
				'status',
				'error',
				'state',
				'receive',
				'payment',
				'swap',
				'hold',
				'switch',
				'onchain'
			]);
			const other: IBeignetExtension = entry.createAssetExtension(primary());
			expect(shown(other)).to.have.deep.members([
				...either,
				['POST', '/receive/quote', 'invoice'],
				['POST', '/receive', 'invoice', 'once'],
				['GET', '/receive', 'readonly', 'invoice'],
				['POST', '/send/quote', 'admin alone'],
				['POST', '/send', 'admin alone', 'once'],
				['GET', '/send', 'readonly'],
				['GET', '/history', 'readonly'],
				['GET', '/primary', 'readonly'],
				['POST', '/primary/offers', 'admin alone'],
				['POST', '/primary/wallets', 'admin alone'],
				['POST', '/primary/stop', 'admin alone'],
				['POST', '/primary/resume', 'admin alone'],
				['POST', '/primary/address', 'admin alone'],
				['POST', '/primary/coins', 'admin alone']
			]);
			expect(other.events).to.have.members([
				'status',
				'error',
				'primary',
				'receive',
				'payment',
				'onchain',
				'state'
			]);
		});
	});

	describe('a mistake in the options', () => {
		const at = { address: 'universerpc://u:1', endpoint: 'https://u' };
		const WRONG: [string, unknown, RegExp][] = [
			['no options', undefined, /options must be an object/],
			['no role', {}, /role must be/],
			['a role there is not', { role: 'bank' }, /role must be/],
			[
				'a name that is no option',
				wallet({ primary: PRIMARY }),
				/there is no option "primary"/
			],
			[
				"a primary's option of a wallet",
				wallet({ forwardingTerms: {} }),
				/"forwardingTerms" is an option of a primary/
			],
			[
				'a price given to a wallet',
				wallet({ price: () => null }),
				/"price" is an option of a primary/
			],
			['a price that is no function', primary({ price: 5 }), /price must be/],
			[
				"a wallet's option of a primary",
				primary({ primaryPeer: () => PRIMARY }),
				/"primaryPeer" is an option of a wallet/
			],
			[
				'a peer that is no function',
				wallet({ primaryPeer: PRIMARY }),
				/primaryPeer must be a function/
			],
			[
				'a way to its peer that is no function',
				wallet({ reconnect: PRIMARY }),
				/reconnect must be a function/
			],
			[
				"a wallet's way to its peer of a primary",
				primary({ reconnect: () => undefined }),
				/"reconnect" is an option of a wallet/
			],
			['a lock that is no function', wallet({ lock: {} }), /lock must be/],
			['a fetch that is no function', wallet({ fetch: 'tor' }), /fetch must/],
			['a clock that is no function', wallet({ now: 5 }), /now must be/],
			[
				'a clock that tells no time',
				wallet({ now: () => 'noon' }),
				/now must be a function that answers milliseconds/
			],
			[
				'a clock that throws',
				wallet({
					now: (): never => {
						throw new Error('stopped');
					}
				}),
				/now must be a function that answers milliseconds/
			],
			['a backup of another kind', wallet({ backup: true }), /backup must be/],
			[
				'a courier without its endpoint',
				wallet({ courier: { address: at.address } }),
				/courier must name/
			],
			[
				'a courier with a name it has not',
				wallet({ courier: { ...at, port: 1 } }),
				/there is no option "courier.port"/
			],
			[
				'a courier address that does not read',
				wallet({ courier: { ...at, address: 'u:1' } }),
				/courier/
			],
			[
				'a courier endpoint that is no address',
				wallet({ courier: { ...at, endpoint: 'u:1' } }),
				/courier/
			],
			...(
				[
					['couriers that are no list', at, /couriers must be a list/],
					['no courier in the list', [at, 5], /couriers\[1\] must be/],
					[
						'a listed courier without its endpoint',
						[{ address: at.address }],
						/couriers\[0\] must name/
					],
					[
						'a listed courier with a name it has not',
						[{ ...at, port: 1 }],
						/there is no option "couriers\[0\].port"/
					],
					[
						'a listed courier whose address does not read',
						[at, { ...at, address: 'u:1' }],
						/couriers\[1\] does not read/
					],
					[
						'one server in the list with two endpoints',
						[at, { ...at, endpoint: 'https://v' }],
						/couriers\[1\] names u:1, which has another endpoint already/
					]
				] as [string, unknown, RegExp][]
			).map(([name, couriers, text]): [string, unknown, RegExp] => [
				name,
				primary({ couriers }),
				text
			]),
			[
				'the courier in the list too, by another scheme, with another endpoint',
				wallet({
					courier: at,
					couriers: [
						{ address: 'authmailbox+universerpc://U:1', endpoint: 'https://v' }
					]
				}),
				/couriers\[0\] names u:1, which has another endpoint already/
			],
			...[-1, 1.5, '5', NaN, 2 ** 32].map(
				(value): [string, unknown, RegExp] => [
					`terms with a fee of ${JSON.stringify(value)}`,
					primary({
						forwardingTerms: {
							feeBaseMsat: value,
							feeProportionalMillionths: 1,
							cltvExpiryDelta: 40
						}
					}),
					/forwardingTerms.feeBaseMsat must be/
				]
			),
			[
				'terms with a missing fee',
				primary({ forwardingTerms: { feeBaseMsat: 1, cltvExpiryDelta: 40 } }),
				/forwardingTerms.feeProportionalMillionths must be/
			],
			[
				'terms without a delay',
				primary({
					forwardingTerms: {
						feeBaseMsat: 0,
						feeProportionalMillionths: 0,
						cltvExpiryDelta: 0
					}
				}),
				/forwardingTerms.cltvExpiryDelta must be/
			]
		];
		for (const [name, options, text] of WRONG)
			it(`is refused when made: ${name}`, () => {
				expect(() =>
					entry.createAssetExtension(options as AssetExtensionOptions)
				)
					.to.throw(text)
					.with.property('message')
					.that.matches(/^createAssetExtension: /);
			});

		it('is not made by an option that is undefined, which is one left out', () => {
			for (const options of [
				wallet({ courier: undefined, backup: undefined, misspelt: undefined }),
				primary({ forwardingTerms: undefined, primaryPeer: undefined })
			])
				entry.createAssetExtension(options);
		});

		it('takes every option there is', () => {
			const every = {
				now: (): number => 5,
				lock: <T>(_scope: string, run: () => Promise<T>): Promise<T> => run(),
				courier: at,
				couriers: [
					at,
					{ address: 'authmailbox+universerpc://v:2', endpoint: 'https://v' }
				],
				fetch: async (): Promise<never> => {
					throw new Error('not reached');
				},
				backup: 'app'
			};
			entry.createAssetExtension(
				wallet({
					...every,
					primaryPeer: () => PRIMARY,
					reconnect: () => undefined
				})
			);
			entry.createAssetExtension(
				primary({
					...every,
					price: () => null,
					forwardingTerms: {
						feeBaseMsat: 0,
						feeProportionalMillionths: 0,
						cltvExpiryDelta: 1
					}
				})
			);
		});

		it('refuses the start of the daemon with the same text', async () => {
			const file = loaderFile("createAssetExtension({ role: 'bank' })");
			let refusal: Refusal | undefined;
			try {
				await loadExtensions([file], { network: 'regtest', env: {} });
			} catch (error) {
				refusal = error as Refusal;
			}
			expect(refusal?.code).to.equal('INVALID_PARAMS');
			expect(refusal?.message).to.match(
				/createAssetExtension: role must be 'wallet' or 'primary'/
			);
		});
	});

	const folders: string[] = [];
	after(() => {
		for (const dir of folders) fs.rmSync(dir, { recursive: true });
	});
	const folder = (): string => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doberge-extension-'));
		folders.push(dir);
		return dir;
	};
	/** Writes a loader as an app has it, in a folder of its own. */
	const loaderFile = (code: string): string => {
		const file = path.join(folder(), 'assets.cjs');
		const text = code.includes('require(')
			? code
			: `const { createAssetExtension } = require('@doberge/beignet/extension');\nexports.beignetExtension = ${code};\n`;
		fs.writeFileSync(
			file,
			text.replace(
				"'@doberge/beignet/extension'",
				JSON.stringify(path.join(PACKAGE, 'src', 'extension.ts'))
			),
			{ mode: 0o600 }
		);
		return file;
	};

	describe('the smallest loader of the docs', () => {
		const docs = fs.readFileSync(
			path.join(PACKAGE, '..', '..', 'docs', 'beignet.md'),
			'utf8'
		);
		const loaders = [...docs.matchAll(/```js\n([\s\S]*?)```/g)]
			.map((block) => block[1])
			.filter((code) => code.includes('createAssetExtension('));

		it('is there for each role', () => {
			expect(
				loaders.map((code) => /role: '(\w+)'/.exec(code)?.[1])
			).to.deep.equal(['wallet', 'primary']);
		});

		const nodes: WholeNode[] = [];
		afterEach(async () => {
			for (const node of nodes.splice(0)) await node.destroy();
		});
		/** A whole node with no chain server. */
		const made = async (options: object): Promise<WholeNode> => {
			const { BeignetNode } = load('beignet/node') as {
				BeignetNode: { create(options: object): Promise<WholeNode> };
			};
			const node = await BeignetNode.create({
				network: 'regtest',
				logLevel: 'silent',
				rapidGossipSync: false,
				autoGossipSync: false,
				electrumHost: '127.0.0.1',
				electrumPort: 65529,
				electrumTls: false,
				...options
			});
			nodes.push(node);
			return node;
		};
		/** The docs' loader of a role in such a node. */
		const run = async (role: string, options: object): Promise<WholeNode> => {
			const code = loaders.find((text) => text.includes(`role: '${role}'`));
			const extensions = await loadExtensions([loaderFile(code ?? '')], {
				network: 'regtest',
				env: {}
			});
			const node = await made({ extensions, ...options });
			await node.extensionHost.started;
			expect(node.extensionHost.describe()[0]).to.include({
				id: 'assets',
				state: 'ready'
			});
			return node;
		};
		const get = async <T>(node: WholeNode, route: string): Promise<T> =>
			(await node.extensionHost.handler(
				'assets',
				`GET ${route}`
			)({ body: {}, query: new URLSearchParams() })) as T;

		for (const role of ['wallet', 'primary'])
			it(`leaves an ordinary wallet of a ${role} to start with the module, with a broken one and without any`, async function () {
				if (!engineFits()) this.skip();
				const ordinary = {
					dataDir: folder(),
					mnemonic:
						'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
				};
				const stop = (): Promise<void> => nodes.pop()!.destroy();
				const node = await run(role, ordinary);
				const { nodeId } = node.getInfo();
				expect(await get<Info>(node, '/info')).to.include({
					role,
					ready: false,
					reason: 'WALLET_UNSUPPORTED',
					network: 'regtest',
					converts: false
				});
				// The engine has no provider of it that its channels would need.
				expect(node.extensionHost.auxiliarySupply()).to.equal(undefined);
				await stop();

				const broken = await made({
					...ordinary,
					extensions: [
						{
							...entry.createAssetExtension({ role } as AssetExtensionOptions),
							attach: (): never => {
								throw new Error('it is broken');
							}
						}
					]
				});
				await broken.extensionHost.started;
				expect(broken.extensionHost.describe()[0].state).to.equal('failed');
				expect(broken.getInfo().nodeId).to.equal(nodeId);
				await stop();

				expect((await made(ordinary)).getInfo().nodeId).to.equal(nodeId);
				await stop();
				// And it goes on with the module after that.
				expect((await run(role, ordinary)).getInfo().nodeId).to.equal(nodeId);
			});

		it('serves a wallet and its primary, two nodes with a wallet that converts', async function () {
			if (!engineFits()) this.skip();
			const converting = (): object => ({
				dataDir: folder(),
				finalTaprootWallet: true,
				assetConversion: true
			});
			const listenPort = await freePort();
			const bank = await run('primary', { ...converting(), listenPort });
			const { nodeId, listening } = bank.getInfo();
			expect(listening).to.equal(true);
			const before = process.env.ASSET_PRIMARY;
			process.env.ASSET_PRIMARY = nodeId;
			try {
				const device = await run('wallet', converting());
				const primaryOf = async (): Promise<unknown> =>
					(await get<Info>(device, '/info')).primary;
				expect(await primaryOf()).to.deep.equal({
					peer: nodeId,
					connected: false,
					converts: null,
					reason: 'PEER_UNREACHABLE'
				});
				await device.connectPeer(nodeId, '127.0.0.1', listenPort);
				await until(
					async () => ((await primaryOf()) as { connected: boolean }).connected
				);
				expect(await primaryOf()).to.deep.equal({
					peer: nodeId,
					connected: true,
					converts: true,
					reason: null
				});
				for (const node of [bank, device])
					expect(await get(node, '/info')).to.deep.include({
						ready: true,
						converts: true
					});
				// Asked over the wire, of a primary that offers none yet.
				expect(await get(device, '/assets')).to.deep.equal([]);
			} finally {
				if (before === undefined) delete process.env.ASSET_PRIMARY;
				else process.env.ASSET_PRIMARY = before;
			}
		});
	});

	describe('what is refused when it attaches', () => {
		before(needsEngine);
		const refusal = async (
			...given: Parameters<typeof boot>
		): Promise<string> => {
			const booted = await up(...given);
			const [slot] = booted.host.describe();
			expect(slot.state).to.equal('failed');
			// The routes are there and say why.
			let said: Refusal | undefined;
			try {
				await booted.get('/info');
			} catch (error) {
				said = error as Refusal;
			}
			expect(said?.code).to.equal('EXTENSION_UNAVAILABLE');
			expect(said?.message).to.include(slot.error);
			return slot.error ?? '';
		};

		for (const network of ['testnet', 'signet', 'constructor'])
			it(`a network it has no numbers for: ${network}`, async () => {
				expect(await refusal(wallet(), { network })).to.match(
					new RegExp(`do not run on this network.*${network}`)
				);
			});

		it('mainnet, by an engine that does not name both of its surfaces', async () => {
			const network = 'mainnet';
			const [PROVES, OPEN] = MAINNET_SURFACES;
			for (const options of [wallet(), primary()])
				for (const mainnetRules of [true, false, undefined]) {
					const refused = async (names: readonly string[]): Promise<string> => {
						const rows = newRows();
						const why = await refusal(options, {
							network,
							rows,
							mainnetRules,
							names
						});
						// No key was made, and nothing was written down.
						expect(allRows(rows)).to.deep.equal({});
						return why;
					};
					for (const [names, lacks] of [
						[[], `${PROVES}, ${OPEN}`],
						[[OPEN], PROVES],
						// An engine whose own gate is shut.
						[[PROVES], OPEN]
					] as const)
						expect(await refused(names)).to.match(
							new RegExp(`Beignet \\d+\\.\\d+\\.\\d+ lacks ${lacks}\\.$`)
						);
				}
		});

		it('nothing on mainnet in a wallet that was made for assets, over an engine whose own gate is open', async () => {
			for (const options of [wallet(), primary()]) {
				const booted = await up(options, {
					network: 'mainnet',
					mainnetRules: true
				});
				expect(booted.host.describe()[0].state).to.equal('ready');
				expect(await booted.get('/info')).to.include({
					ready: true,
					network: 'mainnet',
					open: true,
					provesBlocks: true
				});
			}
		});

		it('a daemon that runs another Beignet than the one beside the module', async () => {
			const { engineVersion: beside } = assetLightningSupport();
			for (const options of [wallet(), primary()]) {
				const rows = newRows();
				expect(
					await refusal(options, { rows, engineVersion: '1.2.3' })
				).to.include(
					`the daemon runs Beignet 1.2.3, and this module has ${beside} beside it`
				);
				expect(allRows(rows)).to.deep.equal({});
			}
		});

		it('the asset channels of an app\u{2019}s own page, whose rows stay as they are', async () => {
			const rows = newRows();
			for (const key of ['h/chain', 'l/quote/1', 'T/asset/1', 't/batch/1'])
				viewOf(rows).set(key, 'kept');
			const before = allRows(rows);
			expect(await refusal(wallet(), { rows })).to.match(
				/asset channels of an older kind.*under l\//
			);
			expect(allRows(rows)).to.deep.equal(before);
		});

		it('nothing when it finds rows of its own', async () => {
			const rows = newRows();
			viewOf(rows).set('app/1/backup', '{}');
			viewOf(rows).set('t/keyindex/1', '7');
			const booted = await up(wallet(), { rows });
			expect(booted.host.describe()[0].state).to.equal('ready');
			expect(allRows(rows)).to.include({ 't/keyindex/1': '7' });
		});
	});

	it('an engine without the surfaces is refused by what it lacks, and the daemon runs', async function () {
		const undo = statesApi(({ version, surfaces }) => ({
			version,
			surfaces: surfaces.filter(
				(name) => !/^(dualFunding|asset\w+):v1$/.test(name)
			)
		}));
		try {
			for (const options of [wallet(), primary()]) {
				const booted = await up(options);
				const [slot] = booted.host.describe();
				expect(slot.state).to.equal('failed');
				expect(slot.error).to.match(
					/Beignet \d+\.\d+\.\d+ lacks .*dualFunding:v1/
				);
				expect(slot.error).to.include('assetConversion:v1');
				expect(allRows(booted.rows)).to.deep.equal({});
			}
		} finally {
			undo();
		}
	});

	it('an engine that would start a wallet with units in its channel without this module is refused too', async function () {
		const NEEDED = 'finalProviderRequired:v1';
		const undo = statesApi((own) => ({
			...own,
			surfaces: own.surfaces.filter((name) => name !== NEEDED)
		}));
		try {
			for (const options of [wallet(), primary()]) {
				const booted = await up(options);
				const [slot] = booted.host.describe();
				expect(slot.state).to.equal('failed');
				expect(slot.error).to.match(
					new RegExp(`Beignet \\d+\\.\\d+\\.\\d+ lacks ${NEEDED}\\.$`)
				);
			}
		} finally {
			undo();
		}
	});

	it('a node it cannot work with ends the start of the daemon, as nobody would look after its channels', async function () {
		if (!engineFits()) this.skip();
		const booted = await up(wallet(), { attachOnly: true });
		expect(() => booted.host.bindNode({}, 'assets'))
			.to.throw(/The node was not started/)
			.with.property('code', 'ASSET_PROVIDER_FAILED');
	});

	describe('what the engine is given', () => {
		before(needsEngine);

		/** The module and the service of its host, which nothing hands out: a pass gives it away. */
		const withService = async (
			options: AssetExtensionOptions
		): Promise<{ booted: Booted; service: unknown }> => {
			const services: unknown[] = [];
			const { resume } = AssetLightningService.prototype;
			AssetLightningService.prototype.resume = function (): Promise<void> {
				services.push(this);
				return resume.call(this);
			};
			try {
				const booted = await up(options);
				await until(() => services.length > 0);
				return { booted, service: services[0] };
			} finally {
				AssetLightningService.prototype.resume = resume;
			}
		};

		it('one asset channel provider, with the same pool of fee coins for either role', async () => {
			for (const options of [wallet(), primary()]) {
				const booted = await up(options, { attachOnly: true });
				expect(booted.supply()?.fixedOutputFees).to.deep.equal({
					maxFeeSatoshis: 10_000n,
					maxPreparationFeeSatoshis: 10_000n,
					maxTotalFeeSatoshis: 100_000_000n,
					feeCoinCount: 4,
					preparationFeeRatePerVbyte: 1
				});
			}
		});

		it('a channel provider that switches, and forwards for a primary alone', async () => {
			for (const [options, forwards] of [
				[wallet(), false],
				[primary(), true]
			] as const) {
				const booted = await up(options, { attachOnly: true });
				const hooks = booted.supply()?.auxiliaryChannels;
				expect(typeof hooks?.prepareForward === 'function').to.equal(forwards);
				expect(hooks?.requireFeeCoinsToSettle === true).to.equal(forwards);
				const dual = hooks?.dualFunding;
				expect(dual).to.include({
					assetSpliceRecoveryVersion: 1,
					assetSplicePaymentsVersion: 1,
					assetConversionVersion: 1,
					conversionFeerateMarginPerKw: 250,
					assetCloseVersion: 1
				});
			}
		});

		it('no close of both sides by an engine that does not name it, and all the rest', async () => {
			const undo = statesApi(({ version, surfaces }) => ({
				version,
				surfaces: surfaces.filter((name) => name !== 'assetClose:v1')
			}));
			try {
				const booted = await up(wallet(), { attachOnly: true });
				const dual = booted.supply()?.auxiliaryChannels.dualFunding;
				expect(dual).to.include({ assetConversionVersion: 1 });
				expect(dual).to.not.have.property('assetCloseVersion');
			} finally {
				undo();
			}
		});

		it('no opening and no splice with units, whoever asks for one', async () => {
			const { proposeSplice } = DualFundingWallet.prototype;
			// The real one first reads the channel's proofs, which this test has none of.
			DualFundingWallet.prototype.proposeSplice = function (): Promise<never> {
				const { policy } = this as unknown as {
					policy: { selectSplice(ctx: object): Promise<never> };
				};
				return policy.selectSplice({});
			};
			try {
				for (const options of [wallet(), primary()]) {
					const { booted, service } = await withService(options);
					const dual = booted.supply()!.auxiliaryChannels.dualFunding;
					for (const initiator of [true, false])
						expect(dual.contribution(PRIMARY, initiator, 50_000n)).to.equal(
							undefined
						);
					const asked = {
						attempt: Buffer.alloc(32, 1),
						channelId: Buffer.alloc(32, 2),
						peer: PRIMARY,
						isInitiator: false,
						walletGeneration: 6,
						open: { fundingSatoshis: 50_000n },
						accept: { fundingSatoshis: 0n }
					};
					for (const hook of ['propose', 'proposeSplice'])
						expect(
							await (dual[hook](asked) as Promise<unknown>).catch(String)
						).to.include('takes no asset opening and no asset splice');
					const { funding } = service as {
						funding: {
							options: { acceptIncoming(offered: object): Promise<unknown> };
						};
					};
					expect(
						await funding.options.acceptIncoming({
							peer: Buffer.from(PRIMARY, 'hex'),
							pendingChannelId: Buffer.alloc(32, 3),
							expiresAt: BigInt(Math.floor(Date.now() / 1000) + 600),
							assets: [{ assetId: FUNDED_ASSET, amount: 5n }],
							inputProofs: [],
							outputs: []
						})
					).to.equal(false);
				}
			} finally {
				DualFundingWallet.prototype.proposeSplice = proposeSplice;
			}
		});

		it('the whole history of units, from the proofs the wallet keeps', async () => {
			const { booted, service } = await withService(wallet());
			const { fetchProvenance } = (
				service as {
					options: {
						fetchProvenance(input: proof.Proof): Promise<proof.File>;
					};
				}
			).options;
			expect(await fetchProvenance(FUNDED).catch(String)).to.include(
				'The wallet has no history of these units'
			);
			const { stores } = store.keyValueStores(
				assetBackend(viewOf(booted.rows))
			);
			const file = proof.encodeFile(proof.newFile(0, [FUNDED]));
			const anchor = Transaction.fromBuffer(proof.encodeTx(FUNDED.anchorTx));
			// Units of one asset and one key can lie at several outputs.
			for (const [bytes, txid] of [
				[file, anchor.getId()],
				[Buffer.from('another history'), '2b'.repeat(32)]
			] as const)
				await stores.proofs.putProofFile(
					FUNDED_ASSET.toString('hex'),
					FUNDED.asset.scriptKey.toString('hex'),
					bytes,
					`${txid}:${FUNDED.inclusionProof.outputIndex}`
				);
			expect(
				proof.encodeFile(await fetchProvenance(FUNDED)).equals(file)
			).to.equal(true);
		});

		it("the host's events, as a cue to read the state again", async () => {
			const { booted, service } = await withService(wallet());
			const cues = (): unknown[] =>
				booted.events
					.filter(({ name }) => name === 'assets:state')
					.map(({ data }) => data);
			// Of the first pass, whose state is new.
			await until(() => cues().length > 0);
			const { onEvent } = (
				service as { options: { onEvent(event: object): void } }
			).options;
			onEvent({
				type: 'invoice',
				paymentHash: Buffer.alloc(32, 5),
				status: 'paid',
				assetAmount: 5n,
				receivedAssetAmount: 5n,
				channelId: Buffer.alloc(32, 6)
			});
			expect(cues()).to.deep.equal([{}, {}]);
		});

		it("the host's faults to the log, but for a confirmation that is not there yet", async () => {
			const { booted, service } = await withService(wallet());
			const { options, recoveryService } = service as {
				options: { onError(error: unknown): void };
				recoveryService: {
					options: {
						chain: { waitForConfirmation(tx: proof.MsgTx): Promise<unknown> };
					};
				};
			};
			const { chain } = recoveryService.options;
			const said = async (): Promise<string[]> => {
				await chain
					.waitForConfirmation(FUNDED.anchorTx)
					.then(() => expect.fail('it is there'), options.onError);
				return booted.log
					.filter(({ level }) => level === 'warn')
					.map(({ message }) => message);
			};
			// The server has not seen the transaction.
			expect(await said()).to.deep.equal([]);
			booted.chain.down = true;
			const [line, ...more] = await said();
			expect(line).to.include('confirmation wait timed out, last error');
			expect(more).to.deep.equal([]);
		});

		it('a wallet that gives nobody a price, which is no fault', async () => {
			const booted = await up(wallet());
			await until(async () => (await booted.get<Info>('/info')).ready);
			const answers: { type: number; payload: Buffer }[] = [];
			booted.node.sendRawCustomMessage = (
				_peer: string,
				type: number,
				payload: Buffer
			): void => {
				answers.push({ type, payload });
			};
			booted.node.emit('raw-custom-message', {
				peerPubkey: PRIMARY,
				type: rfq.RFQ_REQUEST_TYPE,
				payload: rfq.encodeRequest({
					version: 1,
					id: Buffer.alloc(32, 7),
					transferType: rfq.TransferType.ReceivePayment,
					expiry: BigInt(Math.floor(Date.now() / 1000) + 600),
					inAsset: { assetId: FUNDED_ASSET },
					outAsset: { assetId: Buffer.alloc(32) },
					maxInAsset: 10n
				})
			});
			await until(() => answers.length > 0);
			expect(answers.map(({ type }) => type)).to.deep.equal([
				rfq.RFQ_REJECT_TYPE
			]);
			expect(booted.log.filter(({ level }) => level !== 'info')).to.deep.equal(
				[]
			);
		});
	});

	describe('a start with something down', () => {
		before(needsEngine);
		let flows: ReturnType<typeof watchFlows>;
		beforeEach(() => {
			flows = watchFlows();
		});
		afterEach(() => flows.undo());
		const broken = async (): Promise<never> => {
			throw new Error('down for this test');
		};
		const failing = async (booted: Booted): Promise<string[]> =>
			(await booted.get<Info>('/info')).failing.map(({ step }) => step);

		for (const step of ['freighter', 'receives', 'reconcile'])
			it(`runs without its ${step}, says so and tries again`, async () => {
				flows.instead.set(step, broken);
				const booted = await up(wallet());
				await until(() => flows.calls.includes('proofs'));
				await until(async () => (await failing(booted)).length > 0);
				expect(booted.host.describe()[0].state).to.equal('ready');
				expect(await failing(booted)).to.deep.equal([step]);
				expect(await booted.get<Info>('/info')).to.include({ ready: true });
				await until(() => flows.calls.length === 6);
				expect(flows.calls).to.deep.equal([
					'freighter',
					'receives',
					'lightning',
					'recovery',
					'proofs',
					'reconcile'
				]);
				flows.instead.clear();
				booted.node.emit('block:processed', 121);
				await until(async () => !(await failing(booted)).length);
				await until(() => flows.calls.at(-1) === 'reconcile');
				expect(flows.calls.slice(6)).to.deep.equal([
					// The sends and the units on chain are looked at in every pass.
					'freighter',
					...(step === 'receives' ? [step] : []),
					'lightning',
					'recovery',
					'proofs',
					'reconcile'
				]);
			});

		it('answers its routes while the host itself does not start, and starts it later', async () => {
			const real = DualConversionHost.prototype.attach;
			// Thrown past the point where the host has made its service.
			DualConversionHost.prototype.attach = (): never => {
				throw new Error('down for this test');
			};
			let booted: Booted;
			try {
				booted = await up(wallet());
				await until(async () => (await failing(booted)).length > 0);
			} finally {
				DualConversionHost.prototype.attach = real;
			}
			expect(booted.host.describe()[0].state).to.equal('ready');
			const info = await booted.get<Info>('/info');
			expect(info).to.include({ ready: false, reason: 'ASSETS_STARTING' });
			expect(info.failing[0]).to.include({
				step: 'start',
				code: 'WALLET_ERROR'
			});
			for (const route of ['/state', '/assets'])
				expect(await booted.refused(route)).to.include({
					code: 'ASSETS_STARTING',
					status: 503
				});
			await until(() => flows.calls.includes('proofs'));
			expect(flows.calls).to.not.include('lightning');
			booted.node.emit('block:processed', 121);
			await until(async () => (await booted.get<Info>('/info')).ready);
			expect((await booted.get<Info>('/info')).reason).to.equal(null);
			expect(booted.events.map(({ name }) => name)).to.include('assets:status');
		});

		it('runs while the chain server is down, and mends once it answers', async () => {
			const chain = { height: 120, down: true };
			const booted = await up(wallet(), { chain });
			// The cue comes last in a pass, so every step had its turn.
			await until(() =>
				booted.events.some(({ name }) => name === 'assets:state')
			);
			expect(await failing(booted)).to.deep.equal(['proofs']);
			expect(await booted.get('/state')).to.deep.include({ assets: [] });
			chain.down = false;
			booted.node.emit('block:processed', 121);
			await until(async () => !(await failing(booted)).length);
		});

		it('takes a primary that does not answer, or names no node, as none, and says it once', async () => {
			for (const primaryPeer of [
				(): never => {
					throw new Error('no settings yet');
				},
				async (): Promise<string> => 'my primary'
			]) {
				const booted = await up(wallet({ primaryPeer }));
				await until(() => flows.calls.includes('proofs'));
				for (let i = 0; i < 3; i++)
					expect((await booted.get<Info>('/info')).primary).to.deep.equal({
						peer: null,
						connected: false,
						converts: null,
						reason: 'NO_PRIMARY'
					});
				expect(
					booted.log.filter(({ message }) =>
						/no settings yet|did not answer a node ID/.test(message)
					)
				).to.have.length(1);
				flows.calls.length = 0;
			}
		});

		it('waits a second and a half for a primary that the app never names, and no longer', async () => {
			const real = globalThis.setTimeout;
			let waits = 0;
			globalThis.setTimeout = ((run: () => void, ms?: number) => {
				if (ms !== 1_500) return real(run, ms);
				waits++;
				return real(run, 5);
			}) as typeof setTimeout;
			try {
				const booted = await up(
					wallet({ primaryPeer: () => new Promise(() => undefined) })
				);
				// The pass gets to its last step all the same.
				await until(() =>
					booted.events.some(({ name }) => name === 'assets:state')
				);
				expect((await booted.get<Info>('/info')).primary).to.include({
					peer: null,
					reason: 'NO_PRIMARY'
				});
				expect(waits).to.be.greaterThan(1);
				expect(
					booted.log.filter(({ level }) => level === 'warn')
				).to.have.length(1);
			} finally {
				globalThis.setTimeout = real;
			}
		});

		it('goes by the primary that was named last while the app is slow, or fails, to name it', async () => {
			let answer = (): unknown => PRIMARY;
			const booted = await up(wallet({ primaryPeer: () => answer() }));
			const peer = async (): Promise<unknown> =>
				(await booted.get<AssetExtensionInfo>('/info')).primary?.peer;
			await until(async () => (await peer()) === PRIMARY);
			answer = (): Promise<never> => new Promise(() => undefined);
			for (const read of [peer, (): Promise<unknown> => booted.get('/state')]) {
				const asked = Date.now();
				expect(await read()).to.not.equal(null);
				expect(Date.now() - asked).to.be.within(1_400, 2_000);
			}
			expect(await peer()).to.equal(PRIMARY);
			answer = (): never => {
				throw new Error('no settings now');
			};
			expect(await peer()).to.equal(PRIMARY);
			// That there is none any more is an answer as well.
			answer = (): undefined => undefined;
			expect(await peer()).to.equal(null);
			answer = (): never => {
				throw new Error('no settings now');
			};
			expect(await peer()).to.equal(null);
		});
	});

	describe('the pass', () => {
		before(needsEngine);
		let flows: ReturnType<typeof watchFlows>;
		beforeEach(() => {
			flows = watchFlows();
		});
		afterEach(() => flows.undo());
		const EVERY = ['freighter', 'lightning', 'recovery', 'proofs', 'reconcile'];
		const started = async (): Promise<Booted> => {
			const booted = await up(wallet({ primaryPeer: () => PRIMARY }));
			await until(() => flows.calls.includes('reconcile'));
			await new Promise((resolve) => setTimeout(resolve, 20));
			flows.calls.length = 0;
			return booted;
		};
		const quiet = (): Promise<void> =>
			new Promise((resolve) => setTimeout(resolve, 50));

		it('runs at each processed block, and when the primary connects but no other peer', async () => {
			const booted = await started();
			booted.node.emit('block:processed', 121);
			await until(() => flows.calls.length === EVERY.length);
			booted.node.emit('peer:connect', '03' + PRIMARY.slice(2));
			await quiet();
			expect(flows.calls).to.deep.equal(EVERY);
			booted.node.emit('peer:connect', PRIMARY);
			await until(() => flows.calls.length === 2 * EVERY.length);
			expect(flows.calls).to.deep.equal([...EVERY, ...EVERY]);
		});

		it('runs one at a time: blocks during a pass are one more after it', async () => {
			const booted = await started();
			let open = (): void => undefined;
			flows.instead.set(
				'recovery',
				() =>
					new Promise((resolve) => {
						open = (): void => resolve([]);
					})
			);
			booted.node.emit('block:processed', 121);
			await until(() => flows.calls.includes('recovery'));
			for (const height of [122, 123, 124])
				booted.node.emit('block:processed', height);
			await quiet();
			expect(flows.calls).to.deep.equal(['freighter', 'lightning', 'recovery']);
			flows.instead.clear();
			open();
			await until(() => flows.calls.length >= 2 * EVERY.length);
			await quiet();
			expect(flows.calls).to.deep.equal([...EVERY, ...EVERY]);
		});

		it('answers its routes while a step does not end, though no later step runs and /info does not say so', async () => {
			const booted = await started();
			let open = (): void => undefined;
			flows.instead.set(
				'recovery',
				() =>
					new Promise((resolve) => {
						open = (): void => resolve([]);
					})
			);
			booted.node.emit('block:processed', 121);
			await until(() => flows.calls.includes('recovery'));
			for (const height of [122, 123])
				booted.node.emit('block:processed', height);
			await quiet();
			expect(flows.calls).to.deep.equal(['freighter', 'lightning', 'recovery']);
			expect(await booted.get<Info>('/info')).to.deep.include({
				ready: true,
				reason: null,
				failing: []
			});
			expect(await booted.get('/state')).to.deep.include({ assets: [] });
			flows.instead.clear();
			open();
		});

		it('is waited for by the stop, which leaves no listener behind', async () => {
			const booted = await started();
			let open = (): void => undefined;
			flows.instead.set(
				'lightning',
				() =>
					new Promise((resolve) => {
						open = (): void => resolve(undefined);
					})
			);
			booted.node.emit('block:processed', 121);
			await until(() => flows.calls.includes('lightning'));
			let over = false;
			const stopping = booted.host.shutdown().then(() => {
				over = true;
			});
			await quiet();
			expect(over).to.equal(false);
			open();
			await stopping;
			// The step that ran is the last one, and nothing is said of the end.
			expect(flows.calls).to.deep.equal(['freighter', 'lightning']);
			booted.node.emit('block:processed', 122);
			booted.node.emit('peer:connect', PRIMARY);
			await quiet();
			expect(flows.calls).to.deep.equal(['freighter', 'lightning']);
			expect(booted.log.filter(({ level }) => level !== 'info')).to.deep.equal(
				[]
			);
		});

		it('looks again in a minute only while something is open or failing', async () => {
			const real = {
				set: globalThis.setTimeout,
				clear: globalThis.clearTimeout
			};
			const minutes = new Set<unknown>();
			globalThis.setTimeout = ((run: () => void, ms?: number) => {
				const timer = real.set(run, ms);
				if (ms === 60_000) minutes.add(timer);
				return timer;
			}) as typeof setTimeout;
			globalThis.clearTimeout = ((timer: NodeJS.Timeout) => {
				minutes.delete(timer);
				real.clear(timer);
			}) as typeof clearTimeout;
			try {
				const booted = await started();
				expect(minutes.size).to.equal(0);
				booted.chain.down = true;
				booted.node.emit('block:processed', 121);
				await until(() => minutes.size === 1);
				booted.chain.down = false;
				booted.node.emit('block:processed', 122);
				await until(() => minutes.size === 0);
				await until(() => flows.calls.length === 2 * EVERY.length);
				// A wait for a confirmation is open, and no fault.
				flows.instead.set('recovery', async () => [
					{ channelId: '', pending: ['tx'], errors: [] }
				]);
				booted.node.emit('block:processed', 123);
				await until(() => minutes.size === 1);
				expect((await booted.get<Info>('/info')).failing).to.deep.equal([]);
				await booted.host.shutdown();
				expect(minutes.size).to.equal(0);
			} finally {
				globalThis.setTimeout = real.set;
				globalThis.clearTimeout = real.clear;
			}
		});

		it('takes a confirmation that is not there yet as open, not as a fault', async () => {
			const notYet = Object.assign(new Error('not yet'), {
				code: 'ERR_BEIGNET_TIMEOUT'
			});
			flows.instead.set('freighter', async () => [{ id: 'p', error: notYet }]);
			flows.instead.set('recovery', async () => [
				{
					channelId: '',
					pending: ['tx'],
					errors: [{ code: notYet.code, message: notYet.message }]
				}
			]);
			const booted = await started();
			expect((await booted.get<Info>('/info')).failing).to.deep.equal([]);
			// Not done yet: the next pass takes it up again.
			flows.instead.clear();
			booted.node.emit('block:processed', 121);
			await until(() => flows.calls.length === EVERY.length);
			expect(flows.calls).to.deep.equal(EVERY);
		});

		it('says a failure once, with a code, until it works again', async () => {
			const booted = await started();
			flows.instead.set('recovery', async () => [
				{ channelId: '', pending: [], errors: [{ message: 'no such block' }] }
			]);
			const said = (): unknown[] =>
				booted.events
					.filter(({ name }) => name === 'assets:error')
					.map(({ data }) => data);
			for (const height of [121, 122, 123]) {
				const before = flows.calls.length;
				booted.node.emit('block:processed', height);
				await until(() => flows.calls.length === before + EVERY.length);
			}
			await quiet();
			expect(said()).to.deep.equal([
				{ step: 'recovery', code: 'WALLET_ERROR' }
			]);
			expect(
				booted.log.filter(({ message }) => message.includes('no such block'))
			).to.have.length(1);
			flows.instead.clear();
			booted.node.emit('block:processed', 124);
			await until(
				async () => !(await booted.get<Info>('/info')).failing.length
			);
			flows.instead.set('recovery', async () => {
				throw new Error('no such block');
			});
			booted.node.emit('block:processed', 125);
			await until(() => said().length === 2);
		});
	});

	describe('a node built again over the same rows', () => {
		before(needsEngine);
		it('starts over, and says nothing of the database that was taken away', async () => {
			const booted = await up(wallet({ primaryPeer: () => PRIMARY }));
			await until(async () => (await booted.get<Info>('/info')).ready);
			await booted.rebuild();
			expect(booted.host.describe()[0]).to.include({
				state: 'ready',
				generation: 2
			});
			await until(async () => (await booted.get<Info>('/info')).ready);
			expect(booted.log.filter(({ level }) => level !== 'info')).to.deep.equal(
				[]
			);
		});
	});

	describe('private data', () => {
		before(needsEngine);
		it('leaves in no log line, event or answer', async () => {
			const secrets = [
				'5e'.repeat(32),
				'tprv8ZgxMBicQKsPd7Uf69XL1XwhmjHopUGep8GuEiJDZmbQz6o58LninorQAfcKZWARbtRtfnLcJ5MQ2AtHcQJCCRUcMRvmDUjyEmNUWwx8UbK',
				Buffer.alloc(60, 0x9d).toString('base64')
			];
			const flows = watchFlows();
			let booted: Booted | undefined;
			try {
				flows.instead.set('freighter', async () => {
					throw new Error(`cannot read ${secrets.join(' or ')}\u{7}\u{a}end`);
				});
				booted = await up(wallet());
				const at = booted;
				await until(
					async () => (await at.get<Info>('/info')).failing.length > 0
				);
				const all = JSON.stringify([
					booted.log,
					booted.events,
					await booted.get('/info'),
					booted.host.describe()
				]);
				for (const secret of secrets) expect(all).to.not.include(secret);
				const [line] = booted.log.filter(({ level }) => level === 'warn');
				expect(line.message).to.match(/cannot read .* or .* or .*end/);
				expect([...line.message].every((c) => c >= ' ')).to.equal(true);
			} finally {
				flows.undo();
			}
		});
	});
});
