import { expect } from 'chai';
import {
	createAssetExtension,
	type AssetExtensionInfo,
	type AssetExtensionState
} from '../src/extension';
import { isOrdinaryStorage } from '../src/lightning-engine';
import {
	allRows,
	boot,
	engineFits,
	features,
	newRows,
	plain,
	PRIMARY,
	unnamed,
	viewOf,
	type Booted
} from './extension-harness';
import {
	HELD,
	issued,
	primaryOf,
	standIns,
	START,
	type FakePrimary
} from './extension-payments-fixture';
import { MAINNET_SURFACES } from './lightning-close-service-fixture';
import { FUNDED_ASSET } from './lightning-fakes';
import { TEN_SAT } from './lightning-profile-fixture';

const DOLLAR = issued('Test dollar', { ticker: 'TUSD' }, 2);
const ID = DOLLAR.assetId.toString('hex');
const NAMED = {
	assetId: ID,
	shortId: `${ID.slice(0, 6)}\u{2026}${ID.slice(-6)}`,
	name: 'Test dollar',
	ticker: 'TUSD',
	decimals: 2,
	source: 'issuer'
};
const WHY = 'WALLET_UNSUPPORTED';
/** A row of an asset that the primary offers, in a wallet that can hold none. */
const row = (unit: object, assetId: string): object => ({
	assetId,
	unit,
	offered: true,
	stage: 'none',
	reason: null,
	progress: null,
	balance: {
		units: '0',
		inChannels: '0',
		arriving: '0',
		onChain: '0',
		sending: '0',
		reason: null
	},
	send: { maxUnits: '0', reason: WHY },
	receive: { maxUnits: '0', reason: WHY },
	onChain: null,
	channels: []
});
const ROWS = [row(NAMED, ID), row(unnamed(HELD), HELD)];

describe('a wallet that can hold no asset yet, in @doberge/beignet/extension', function () {
	this.timeout(60000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	const calls = standIns();
	let running: Booted[] = [];
	afterEach(async () => {
		calls.undo();
		for (const booted of running) await booted.stop();
		running = [];
	});
	const KINDS = {
		'an ordinary wallet on mainnet': {
			network: 'mainnet',
			mainnetRules: false,
			names: MAINNET_SURFACES,
			ordinary: true
		},
		'an ordinary wallet on regtest': { ordinary: true }
	} as const;
	type Kind = keyof typeof KINDS;
	interface Ordinary extends Booted {
		primary: FakePrimary;
		clock: { ms: number };
		connect(): void;
	}
	const up = async (
		kind: Kind = 'an ordinary wallet on regtest',
		{
			options = {},
			...given
		}: { options?: object } & NonNullable<Parameters<typeof boot>[1]> = {}
	): Promise<Ordinary> => {
		const clock = { ms: START };
		const booted = await boot(
			{
				role: 'wallet',
				primaryPeer: () => PRIMARY,
				now: () => clock.ms,
				...options
			} as Parameters<typeof boot>[0],
			{ online: false, ...KINDS[kind], ...given }
		);
		const primary = primaryOf(booted.node);
		primary.offers = [
			{ assetId: DOLLAR.assetId, says: DOLLAR, bid: TEN_SAT, ask: TEN_SAT },
			{ assetId: FUNDED_ASSET }
		];
		const wallet = Object.assign(booted, {
			clock,
			primary,
			connect(): void {
				booted.node.peers.push({ pubkey: PRIMARY, remoteInit: {} } as never);
				booted.node.emit('peer:connect', PRIMARY);
			}
		});
		running.push(wallet);
		return wallet;
	};
	const state = (booted: Booted): Promise<AssetExtensionState> =>
		booted.get<AssetExtensionState>('/state');
	const info = (booted: Booted): Promise<AssetExtensionInfo> =>
		booted.get<AssetExtensionInfo>('/info');
	/** The primary has said what it offers, and what the one that it describes is called. */
	const listed = (booted: Booted): Promise<void> =>
		booted.until(
			async () =>
				(await state(booted)).assets.some(({ unit }) => unit.name !== null),
			'the list'
		);
	const told = ({ events }: Booted, name: string): number =>
		events.filter((each) => each.name === `assets:${name}`).length;

	for (const kind of Object.keys(KINDS) as Kind[])
		describe(kind, () => {
			it('says so in one place, and shows what its primary offers', async () => {
				const wallet = await up(kind);
				const isMainnet = 'network' in KINDS[kind];
				const before = await info(wallet);
				expect(before).to.deep.include({
					role: 'wallet',
					ready: false,
					reason: WHY,
					network: isMainnet ? 'mainnet' : 'regtest',
					open: true,
					provesBlocks: null,
					primary: {
						peer: PRIMARY,
						connected: false,
						converts: null,
						reason: 'PEER_UNREACHABLE'
					},
					failing: []
				});
				expect(before.limits?.switchSats).to.equal(
					isMainnet ? 1_000_000 : undefined
				);
				expect(await state(wallet)).to.deep.equal({
					assets: [],
					bitcoinChannels: [],
					unknown: [],
					offers: { at: null, reason: 'PEER_UNREACHABLE' },
					now: wallet.clock.ms
				});

				wallet.connect();
				await listed(wallet);
				expect(await state(wallet)).to.deep.equal({
					assets: [...ROWS].sort((a, b) =>
						String(Reflect.get(a, 'assetId')).localeCompare(
							String(Reflect.get(b, 'assetId'))
						)
					),
					bitcoinChannels: [],
					unknown: [],
					offers: { at: wallet.clock.ms, reason: null },
					now: wallet.clock.ms
				});
				expect(await info(wallet)).to.deep.include({
					ready: false,
					reason: WHY,
					failing: []
				});
				const assets = await wallet.get<{ assetId: string }[]>('/assets');
				expect(assets).to.have.length(2);
				expect(assets.find(({ assetId }) => assetId === ID)).to.deep.equal({
					...NAMED,
					bid: '10000000',
					ask: '10000000',
					priceAt: wallet.clock.ms,
					now: wallet.clock.ms
				});
				expect(
					wallet.log.filter(({ level }) => level !== 'info')
				).to.deep.equal([]);
			});

			it('gives the engine no provider, makes no key and has nothing to do with its channels', async () => {
				const rows = newRows();
				const wallet = await up(kind, { rows });
				expect(wallet.host.describe()[0].state).to.equal('ready');
				expect(wallet.supply()).to.equal(undefined);
				expect(allRows(rows)).to.deep.equal({});
				plain(wallet, 2);
				wallet.connect();
				await listed(wallet);
				expect(await state(wallet)).to.deep.include({
					bitcoinChannels: [],
					unknown: []
				});
				// What it has learned of the primary, and nothing else.
				expect(
					Object.keys(allRows(rows)).filter(
						(key) => key !== 'app/1/offers' && !key.startsWith('app/1/asset/')
					)
				).to.deep.equal([]);
			});

			for (const role of ['wallet', 'primary'])
				it(`refuses whatever else a ${role} is asked, with the one code`, async () => {
					const wallet = await up(kind, {
						options: role === 'wallet' ? {} : { role, primaryPeer: undefined }
					});
					wallet.connect();
					const reads = [
						'/info',
						...(role === 'wallet' ? ['/state', '/assets'] : [])
					];
					const { routes } = createAssetExtension({ role } as never);
					expect(routes.length).to.be.greaterThan(10);
					for (const { method, path } of routes)
						if (!reads.includes(path))
							expect(
								await wallet.refused(path, method === 'POST' ? {} : undefined),
								`${method} ${path}`
							).to.deep.include({
								code: WHY,
								status: 503,
								message: 'This wallet is not set up for assets yet.'
							});
					expect(await info(wallet)).to.deep.include({
						role,
						ready: false,
						reason: WHY
					});
				});
		});

	it('of a primary says so too, and looks for no primary of its own', async () => {
		const wallet = await up('an ordinary wallet on mainnet', {
			options: { role: 'primary', primaryPeer: undefined }
		});
		wallet.connect();
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(await info(wallet)).to.deep.include({
			role: 'primary',
			ready: false,
			reason: WHY,
			primary: null,
			failing: []
		});
		expect(wallet.supply()).to.equal(undefined);
		expect(wallet.primary.asked).to.deep.equal([]);
		// An app's own page may sell there, and answers for itself.
		expect(wallet.node.listening('raw-custom-message')).to.equal(0);
	});

	it('has nothing left at its node once it has stopped, and says nothing of what was open', async () => {
		const wallet = await up();
		wallet.primary.silent = true;
		wallet.connect();
		await wallet.until(() => wallet.primary.asked.length > 0, 'the ask');
		const left = (): number[] =>
			[
				'block:processed',
				'peer:connect',
				'peer:disconnect',
				'raw-custom-message'
			].map((name) => wallet.node.listening(name));
		// The extension follows changes and discovery retires outstanding reads.
		expect(left()).to.deep.equal([1, 1, 2, 1]);
		await wallet.stop();
		running.pop();
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(left()).to.deep.equal([0, 0, 0, 0]);
		expect(wallet.log.filter(({ level }) => level !== 'info')).to.deep.equal(
			[]
		);
	});

	it('leaves the asset channels of an app\u{2019}s own page to that page', async () => {
		const rows = newRows();
		viewOf(rows).set('l/quote/1', 'kept');
		const wallet = await up(undefined, { rows });
		expect(wallet.host.describe()[0].state).to.equal('ready');
		expect((await info(wallet)).reason).to.equal(WHY);
		expect(allRows(rows)).to.deep.equal({ 'l/quote/1': 'kept' });
	});

	it('hears of it when the primary offers something else, goes, or has no assets', async () => {
		const wallet = await up();
		wallet.connect();
		await listed(wallet);
		const before = told(wallet, 'state');
		expect(before).to.be.greaterThan(0);
		// Its list is asked again once it is old.
		wallet.primary.offers.pop();
		wallet.clock.ms += 120_000;
		wallet.node.emit('block:processed', 121);
		await wallet.until(
			async () => (await state(wallet)).assets.length === 1,
			'the shorter list'
		);
		await wallet.until(() => told(wallet, 'state') > before, 'the event');

		const [peer] = wallet.node.peers.splice(0);
		const gone = told(wallet, 'state');
		wallet.node.emit('peer:disconnect', PRIMARY);
		await wallet.until(() => told(wallet, 'state') > gone, 'its going');
		expect(await state(wallet)).to.deep.include({
			assets: [row(NAMED, ID)],
			offers: { at: wallet.clock.ms, reason: 'PEER_UNREACHABLE' }
		});

		wallet.node.peers.push({
			...peer,
			remoteInit: { features: features() }
		} as never);
		wallet.node.emit('peer:connect', PRIMARY);
		await wallet.until(
			async () => (await state(wallet)).assets.length === 0,
			'the end of the list'
		);
		expect((await state(wallet)).offers).to.deep.equal({
			at: null,
			reason: 'PRIMARY_UNSUPPORTED'
		});
		expect(await wallet.refused('/assets')).to.include({
			code: 'PRIMARY_UNSUPPORTED'
		});
	});

	it('knows the list after a restart, with its primary away', async () => {
		const rows = newRows();
		const first = await up(undefined, { rows });
		first.connect();
		await listed(first);
		await first.stop();
		running = [];
		const next = await up(undefined, { rows });
		const { assets, offers } = await state(next);
		expect(assets).to.have.length(2);
		expect(offers).to.deep.equal({ at: START, reason: 'PEER_UNREACHABLE' });
	});

	it('without a primary says that it has none', async () => {
		const wallet = await up(undefined, {
			options: { primaryPeer: () => undefined }
		});
		expect((await state(wallet)).offers).to.deep.equal({
			at: null,
			reason: 'NO_PRIMARY'
		});
		expect(await wallet.refused('/assets')).to.include({ code: 'NO_PRIMARY' });
	});

	it('says what fails, and its bitcoin goes on', async () => {
		const wallet = await up(undefined, {
			options: {
				primaryPeer: () => {
					throw new Error('the app has no word for it');
				}
			}
		});
		expect((await info(wallet)).primary).to.deep.include({
			reason: 'NO_PRIMARY'
		});
		expect(
			wallet.log.filter(({ message }) => message.includes('no word for it'))
		).to.have.length(1);
		// A node that cannot be asked what the primary offers.
		const other = await up();
		await other.stop();
		running.pop();
		const broken = Object.assign(other.node, {
			registerRawCustomMessageTypes: (): never => {
				throw new Error('no such messages');
			}
		});
		const again = await up(undefined, { node: broken });
		await again.until(
			async () => (await info(again)).failing.length > 0,
			'the fault'
		);
		const { failing, reason } = await info(again);
		expect(reason).to.equal(WHY);
		expect(failing.map(({ step }) => step)).to.deep.equal(['start']);
		expect(again.host.describe()[0].state).to.equal('ready');
		expect((await state(again)).assets).to.deep.equal([]);
		expect(await again.refused('/assets')).to.include({
			code: 'ASSETS_STARTING'
		});
	});

	describe('is told from one that can', () => {
		it('by the engine, which knows a storage without a mark for an ordinary one', () => {
			expect(isOrdinaryStorage({})).to.equal(true);
		});

		it('and never where another copy of the engine has marked it', () => {
			expect(
				isOrdinaryStorage({ [Symbol('final-wallet-network')]: {} })
			).to.equal(false);
		});

		it('so a wallet that was made for assets has the whole module', async () => {
			for (const given of [
				{ ordinary: false },
				{
					ordinary: false,
					network: 'mainnet',
					mainnetRules: true,
					names: undefined
				}
			]) {
				const wallet = await up(undefined, given);
				await wallet.until(async () => (await info(wallet)).ready, 'the start');
				expect((await info(wallet)).reason).to.equal(null);
				expect(wallet.supply()?.auxiliaryChannels).to.not.equal(undefined);
			}
		});
	});
});
