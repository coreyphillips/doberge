import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { createRequire } from 'module';
import path from 'path';
import { lightning, mssmt } from 'doberge';
import { formatHeight } from '../../../tests/unit/joint_format';
import { createAssetLightningHost, lightningStore } from '../src/lightning';
import { DualCloseHost } from '../src/lightning-dual-close';
import type { PeerTree } from '../src/lightning-dual-format';
import { engineApi } from '../src/lightning-engine';
import {
	fakeBackend,
	fakeNode,
	fakeWallet,
	KEY,
	tick,
	type FakePeer
} from './lightning-fakes';
import {
	CLOSE,
	closePolicy,
	PROFILE_SURFACES,
	statesApi,
	statesClose
} from './lightning-close-service-fixture';

/*
 * The option `dualFunding.assetClose` (#202 TC3): what turns the
 * cooperative close on, what refuses it, and what the engine is handed.
 */

const { V0, V1 } = mssmt.BranchVersion;
const PEER = KEY.toString('hex');
const MEMBERS = [
	'proposeClose',
	'describeClose',
	'prepareClose',
	'retainClose',
	'confirmClose',
	'abandonClose'
] as const;
const CLOSE_KEYS = ['assetCloseVersion', 'checkClose', ...MEMBERS].sort();
const NOT_BOOLEAN =
	'ERR_BEIGNET_LN_INVALID ERR_BEIGNET_LN_INVALID: dualFunding.assetClose must be a boolean';
const UNSUPPORTED =
	'ERR_BEIGNET_LN_UNSUPPORTED ERR_BEIGNET_LN_UNSUPPORTED: The cooperative close of an asset channel requires assetSpliceRecovery and an engine that names assetClose:v1';

type Hook = Record<string, unknown>;
const hostWith = (
	more: Record<string, unknown>,
	backend = fakeBackend()
): ReturnType<typeof createAssetLightningHost> =>
	createAssetLightningHost({
		store: lightningStore(backend, 'tap/ln/'),
		hrp: 'taprt',
		...formatHeight(),
		dualFunding: closePolicy({ assetSplicePayments: undefined, ...more })
	});
const hookOf = (more: Record<string, unknown>): Hook =>
	hostWith(more).attachment.auxiliaryChannels.dualFunding as unknown as Hook;
const refusal = (more: Record<string, unknown>): string | undefined => {
	try {
		hostWith(more);
	} catch (error) {
		return `${(error as { code?: string }).code} ${(error as Error).message}`;
	}
	return undefined;
};

describe('the option of the cooperative close (#202 TC3)', () => {
	let undo: (() => void) | undefined;
	/** One statement at a time, each made over the engine's own. */
	const states = (make: () => () => void): void => {
		undo?.();
		undo = undefined;
		undo = make();
	};
	afterEach(() => {
		undo?.();
		undo = undefined;
	});

	it('O1: absent, undefined or false, the engine is handed the members it is handed today', () => {
		states(() => statesClose());
		const today = Object.keys(hookOf({})).sort();
		expect(today).to.include('recoverHtlc');
		expect(today.filter((key) => /close/i.test(key))).to.deep.equal([]);
		for (const assetClose of [undefined, false]) {
			expect(Object.keys(hookOf({ assetClose })).sort()).to.deep.equal(today);
			// Off is off on an engine that names no close, and without recovery.
			states(() => statesClose('neither'));
			expect(refusal({ assetClose })).to.equal(undefined);
			expect(refusal({ assetClose, assetSpliceRecovery: false })).to.equal(
				undefined
			);
			states(() => statesClose());
		}
	});

	it('O1: on, with the close declared or among the surfaces: the version and all six members, beside the others', () => {
		for (const at of ['declared', 'surfaces'] as const) {
			states(() => statesClose(at));
			const today = Object.keys(hookOf({}));
			const hook = hookOf({ assetClose: true });
			expect(Object.keys(hook).sort(), at).to.deep.equal(
				[...today, ...CLOSE_KEYS].sort()
			);
			expect(hook.assetCloseVersion, at).to.equal(1);
			for (const name of ['checkClose', ...MEMBERS])
				expect(hook[name], name).to.be.a('function');
			// Beside the other opt-ins too.
			const both = Object.keys(hookOf({ assetSplicePayments: true }));
			expect(
				Object.keys(
					hookOf({ assetSplicePayments: true, assetClose: true })
				).sort(),
				at
			).to.deep.equal([...both, ...CLOSE_KEYS].sort());
		}
	});

	it('O1: refuses what is not a boolean, before anything the option needs', () => {
		states(() => statesClose('neither'));
		for (const assetClose of [null, 0, 1, 'yes', {}, []])
			for (const assetSpliceRecovery of [true, false])
				expect(
					refusal({ assetClose, assetSpliceRecovery }),
					String(assetClose)
				).to.equal(NOT_BOOLEAN);
	});

	it('O1: refuses it without splice recovery, and on an engine that names the close nowhere', () => {
		states(() => statesClose());
		expect(refusal({ assetClose: true })).to.equal(undefined);
		expect(refusal({ assetClose: true, assetSpliceRecovery: false })).to.equal(
			UNSUPPORTED
		);
		states(() => statesClose('neither'));
		expect(refusal({ assetClose: true })).to.equal(UNSUPPORTED);
		// A statement out of form names nothing.
		for (const declared of [undefined, null, CLOSE, { 0: CLOSE }, [[CLOSE]]]) {
			states(() =>
				statesApi((own) => ({
					version: own.version,
					surfaces: [...own.surfaces, ...PROFILE_SURFACES],
					declared
				}))
			);
			expect(engineApi()?.declared, JSON.stringify(declared)).to.deep.equal([]);
			expect(refusal({ assetClose: true })).to.equal(UNSUPPORTED);
		}
	});

	it('O1: is read once, when the host is made', () => {
		states(() => statesClose());
		const policy = closePolicy({ assetClose: true }) as unknown as Hook;
		const host = createAssetLightningHost({
			store: lightningStore(fakeBackend(), 'tap/ln/'),
			hrp: 'taprt',
			...formatHeight(),
			dualFunding: policy as never
		});
		policy.assetClose = false;
		expect(
			(host.attachment.auxiliaryChannels.dualFunding as unknown as Hook)
				.assetCloseVersion
		).to.equal(1);
	});

	it('O1: each member reaches the close host with what the engine gave, before a start too', async () => {
		states(() => statesClose());
		const hook = hookOf({ assetClose: true });
		const proto = DualCloseHost.prototype as unknown as Record<
			string,
			(...args: unknown[]) => unknown
		>;
		for (const name of MEMBERS) {
			const own = proto[name];
			const calls: unknown[][] = [];
			proto[name] = async function (...args): Promise<string> {
				expect(this).to.be.instanceOf(DualCloseHost);
				calls.push(args);
				return 'answer of ' + name;
			};
			try {
				const given = [{ name }, 'second', { third: true }, 'fourth'];
				expect(
					await (hook[name] as (...args: unknown[]) => unknown)(...given)
				).to.equal('answer of ' + name);
				expect(calls).to.deep.equal([given]);
			} finally {
				proto[name] = own;
			}
		}
	});

	it("O1: the engine's check is the close host's, and the service's too while that runs with payments", () => {
		states(() => statesClose());
		const channelId = 'c5'.repeat(32);
		const asked: unknown[][] = [];
		let refuser: string | undefined;
		const answer = (...call: unknown[]): void => {
			asked.push(call);
			if (call[0] === refuser) throw Error('refused by the ' + refuser);
		};
		const proto = DualCloseHost.prototype;
		const { checkClose: own } = proto;
		proto.checkClose = (...given): void => answer('host', ...given);
		const given = [
			{ channelId, peer: PEER, isInitiator: true, startedBy: 'peer' },
			{ balances: [1n, 2n], scripts: [Buffer.of(1), undefined] }
		];
		const host = ['host', ...given];
		try {
			for (const assetSplicePayments of [true, undefined]) {
				const made = hostWith({ assetClose: true, assetSplicePayments });
				const { checkClose } = made.attachment.auxiliaryChannels
					.dualFunding as unknown as {
					checkClose(...given: unknown[]): unknown;
				};
				/** The engine hears each refusal at once, as it takes no promise. */
				const asks = (calls: unknown[][]): void => {
					const ask = (): unknown => checkClose(...given);
					for (refuser of [undefined, ...calls.map(([who]) => String(who))]) {
						asked.length = 0;
						if (refuser) expect(ask).to.throw('refused by the ' + refuser);
						else expect(ask()).to.equal(undefined);
						const upTo = calls.findIndex(([who]) => who === refuser);
						expect(asked).to.deep.equal(
							refuser ? calls.slice(0, upTo + 1) : calls
						);
					}
				};
				asks([host]);
				made.attachment.bind(fakeNode([{ pubkey: PEER, remoteInit: {} }]));
				const service = made.start(fakeWallet(), {
					fetchProvenance: async () => {
						throw Error('not reached in this test');
					}
				});
				service.checkClose = (id): void => answer('service', id);
				asks(
					assetSplicePayments
						? [host, ['service', Buffer.from(channelId, 'hex')]]
						: [host]
				);
				service.close();
				asks([host]);
			}
		} finally {
			proto.checkClose = own;
		}
	});

	it('O1: is attached at the start with its wallet and detached at the stop, as often as the service starts', async () => {
		states(() => statesClose());
		const proto = DualCloseHost.prototype;
		const { attach, detach } = proto;
		const calls: unknown[][] = [];
		proto.attach = function (...args): void {
			calls.push(['attach', ...args]);
			attach.apply(this, args);
		};
		proto.detach = function (): void {
			calls.push(['detach']);
			detach.apply(this);
		};
		try {
			const host = hostWith({ assetClose: true });
			const peers: FakePeer[] = [{ pubkey: PEER, remoteInit: {} }];
			host.attachment.bind(fakeNode(peers));
			const fetchProvenance = async (): Promise<never> => {
				throw Error('not reached in this test');
			};
			const groupProofResolver = async (): Promise<Buffer> => Buffer.alloc(0);
			for (const more of [{}, { groupProofResolver }]) {
				calls.length = 0;
				const wallet = fakeWallet();
				const service = host.start(wallet, { fetchProvenance, ...more });
				await tick();
				const [attached] = calls;
				const says = attached.pop() as PeerTree;
				expect(calls).to.deep.equal([
					['attach', wallet, { fetchProvenance, ...more }]
				]);
				// What a peer says of the split trees it makes, from the node.
				peers[0].records = new Map();
				expect(says(PEER)).to.equal(V0);
				peers[0].records = lightning.nativeAssetFeatures(V1);
				expect(says(PEER)).to.equal(V1);
				service.close();
				expect(calls.slice(1)).to.deep.equal([['detach']]);
			}
		} finally {
			Object.assign(proto, { attach, detach });
		}
	});

	it('O2: no other opt-in reads what an engine only declares', () => {
		for (const [name, more] of [
			['dualFunding:v1', {}],
			['assetSplice:v1', {}],
			['assetSpliceRecovery:v1', {}],
			['assetSplicePayments:v1', { assetSplicePayments: true }],
			['assetConversion:v1', { assetConversion: {} }]
		] as const) {
			const all = [...PROFILE_SURFACES, 'assetConversion:v1'];
			const said = (where: 'declared' | 'surfaces'): void =>
				states(() =>
					statesApi((own) => ({
						version: own.version,
						surfaces: [
							...own.surfaces.filter((s) => !all.includes(s)),
							...all.filter((s) => s !== name || where === 'surfaces')
						],
						declared: where === 'declared' ? [name] : []
					}))
				);
			said('surfaces');
			expect(refusal(more), name).to.equal(undefined);
			said('declared');
			expect(refusal(more), name).to.match(/^ERR_BEIGNET_LN_UNSUPPORTED /);
		}
	});

	it("O2: the engine's own check takes the host with the option and none without; an engine that names no close refuses the option", function () {
		const own = (
			native.channel as unknown as {
				AUXILIARY_CHANNELS_API: { surfaces: string[]; declared?: string[] };
			}
		).AUXILIARY_CHANNELS_API;
		if (![...(own.declared ?? []), ...own.surfaces].includes(CLOSE)) {
			// An engine that names no dual funding either says that first.
			expect(refusal({ assetClose: true })).to.equal(
				own.surfaces.includes('dualFunding:v1')
					? UNSUPPORTED
					: 'ERR_BEIGNET_LN_UNSUPPORTED ERR_BEIGNET_LN_UNSUPPORTED: Dual funding requires the dualFunding:v1 engine surface on regtest'
			);
			return;
		}
		const load = createRequire(__filename);
		const { completeAssetCloseHost } = load(
			path.join(
				path.dirname(load.resolve('beignet/lightning')),
				'channel/asset-close-provider.js'
			)
		) as { completeAssetCloseHost(host: unknown): boolean };
		const hook = hookOf({ assetClose: true });
		expect(completeAssetCloseHost(hook)).to.equal(true);
		expect(completeAssetCloseHost(hookOf({}))).to.equal(false);
		for (const name of MEMBERS)
			expect(
				completeAssetCloseHost({ ...hook, [name]: undefined }),
				name
			).to.equal(false);
	});
});
