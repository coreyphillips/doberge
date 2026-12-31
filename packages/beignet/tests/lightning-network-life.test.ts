import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { mssmt } from 'doberge';
import { readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { inFormat } from '../../../tests/unit/joint_format';
import {
	inSetting,
	type JointNetworkName
} from '../../../tests/unit/joint_network';
import {
	createAssetLightningHost,
	lightningStore,
	type AssetConversionLimits
} from '../src/lightning';
import { CONVERSION_LIMIT_TEXTS } from '../src/lightning-conversion-limits';
import { allRows } from './lightning-close-world';
import { NOW } from './lightning-conversion-fixture';
import { spoken } from './lightning-conversion-era-world';
import {
	fakeBackend,
	fakeNode,
	fakeProfileChannel,
	fakeWallet,
	KEY,
	tick,
	withAssetEngine
} from './lightning-fakes';
import {
	formOf,
	limitedSwitch,
	networkLife,
	type NetworkLife,
	type Refused,
	type Told
} from './lightning-network-life';

/*
 * The whole life of wallets with jointly funded channels, its bytes as they
 * were when each fixture was made: a digest, a message, a stored row, an
 * address or a key that moves is a channel that two versions no longer
 * agree on. Regtest's was made before the network came from a record, and
 * mainnet's life is held against it but for its bytes. What the hosts ask of
 * their chain is held too, against the requests of the code from before a
 * block was the engine's to prove: what is no longer asked is named in the
 * test. LIFE_FIXTURES=write makes the fixtures anew, and LIFE_CLEAR names a
 * folder for what the digests stand for.
 */
const SURFACES = [
	'dualFunding:v1',
	'assetSplice:v1',
	'assetSpliceRecovery:v1',
	'assetSplicePayments:v1',
	'assetConversion:v1',
	'assetClose:v1'
];
const PREFIX = { regtest: 'taprt', mainnet: 'tapbc' } satisfies Record<
	JointNetworkName,
	string
>;

describe('the whole life of jointly funded channels', function () {
	this.timeout(600000);
	let undo = (): void => undefined;
	before(function () {
		const { AUXILIARY_CHANNELS_API: api } = native.channel as unknown as {
			AUXILIARY_CHANNELS_API?: {
				surfaces: readonly string[];
				declared?: readonly string[];
			};
		};
		const named = [...(api?.surfaces ?? []), ...(api?.declared ?? [])];
		if (SURFACES.some((name) => !named.includes(name))) this.skip();
		undo = withAssetEngine();
	});
	after(() => undo());

	const lives = new Map<JointNetworkName, Promise<NetworkLife>>();
	const lifeOn = (
		network: JointNetworkName,
		test: Mocha.Context
	): Promise<NetworkLife> => {
		const life =
			lives.get(network) ?? inFormat('newer', () => networkLife(network, test));
		lives.set(network, life);
		return life;
	};

	for (const network of ['regtest', 'mainnet'] as const)
		it(`${network}: every answer, row, address and key as it was`, async function () {
			const { told, clear, asked, prefixes } = await lifeOn(network, this);
			if (process.env.LIFE_CLEAR)
				writeFileSync(
					path.join(process.env.LIFE_CLEAR, `${network}.json`),
					JSON.stringify({ told, clear, asked, prefixes }, null, '\t')
				);
			const at = path.join(__dirname, `fixtures/network-life-${network}.json`);
			if (process.env.LIFE_FIXTURES === 'write')
				writeFileSync(at, JSON.stringify(told, null, '\t') + '\n');
			expect(told).to.deep.equal(JSON.parse(readFileSync(at, 'utf8')) as Told);
			expect(Object.keys(prefixes)).to.deep.equal([PREFIX[network]]);
		});

	it('asks the chain for the same as before, but for finished payouts at a height where they were looked at, and for a coin of a splice whose units its side has signed', async function () {
		const { asked } = await lifeOn('regtest', this);
		const at = path.join(__dirname, 'fixtures/network-life-asked.json');
		if (process.env.LIFE_FIXTURES === 'write')
			writeFileSync(at, JSON.stringify(asked, null, '\t') + '\n');
		const before = JSON.parse(readFileSync(at, 'utf8')) as typeof asked;
		expect(before['look again']).to.have.length(2);
		// Host 6 prepares the splice once more after it signed its units, and
		// asks about the channel's own funding alone.
		const [coin] = before['splice units out and in'].splice(56, 1);
		expect(coin).to.match(/^host 6 isAnchorUnspent output \w+:1 /);
		expect(asked).to.deep.equal({ ...before, 'look again': [] });
		// On mainnet the same, of other transactions at other heights, but for
		// the looks at blocks, which are proved there: a file's go together, and
		// a spend that ends a switch is looked up.
		const looks = / (currentHeight|verifyHeader|spender|confirmed)\b/;
		const kinds = (all: typeof asked): string[] =>
			Object.entries(all).flatMap(([act, lines]) =>
				lines
					.filter((line) => !looks.test(line))
					.map((line) => `${act}: ${line.replace(/[0-9a-f]{16}|\d+/g, '_')}`)
			);
		expect(kinds((await lifeOn('mainnet', this)).asked)).to.deep.equal(
			kinds(asked)
		);
	});

	it('is the same on mainnet as on regtest but for its bytes', async function () {
		const [regtest, mainnet] = [
			await lifeOn('regtest', this),
			await lifeOn('mainnet', this)
		];
		expect(mainnet.told.said).to.deep.equal(regtest.told.said);
		expect(Object.values(mainnet.prefixes)).to.deep.equal(
			Object.values(regtest.prefixes)
		);
		// Both sides are asked at once: which answers first varies.
		expect(Object.keys(mainnet.clear)).to.have.members(
			Object.keys(regtest.clear)
		);
		for (const [name, value] of Object.entries(regtest.clear))
			expect(formOf(mainnet.clear[name]), name).to.deep.equal(formOf(value));
		// What both sides sign under a tag of the network is another's on each.
		const tags = Object.values(regtest.told.tags);
		expect(Object.keys(mainnet.told.tags)).to.deep.equal(
			Object.keys(regtest.told.tags)
		);
		for (const tag of Object.values(mainnet.told.tags))
			expect(tags).not.to.include(tag);
	});

	const { below, above, asset } = CONVERSION_LIMIT_TEXTS;
	/** What a host's limits become, and what it says then of a switch at their edges, with how far that is on its record. */
	const PAST: [
		change: (limits: AssetConversionLimits) => Partial<AssetConversionLimits>,
		refused?: Refused
	][] = [
		[(): object => ({})],
		[
			(): object => ({ leastSats: 582_001, mostSats: 582_001 }),
			{ text: below }
		],
		[(): object => ({ mostSats: 581_999 }), { text: above }],
		[
			({ issuedFrom: { height, time } }): object => ({
				issuedFrom: { height: height + 1, time }
			}),
			{ text: asset, state: 'proposed' }
		],
		[
			({ issuedFrom: { height, time } }): object => ({
				issuedFrom: { height, time: time + 1 }
			}),
			{ text: asset, state: 'proposed' }
		]
	];
	for (const side of ['taker', 'giver'] as const)
		it(`goes to no asset past a limit that its ${side}'s host alone has, by one sat, one block or one second`, async () => {
			for (const [n, [change, refused]] of PAST.entries())
				expect(
					await limitedSwitch(side, change, 0xd0 + n),
					String(n)
				).to.deep.equal(refused);
		});

	it('is left alone by a host without the option, which starts and says nothing', async function () {
		const { clear } = await lifeOn('regtest', this);
		const channels = new Set<string>();
		// Host and wallet make the older format, whatever the suite runs in.
		await inSetting({ network: 'regtest' }, async () => {
			for (const [name, value] of Object.entries(clear)) {
				if (!name.endsWith(' store')) continue;
				const rows = Object.entries(value as Record<string, string>);
				const store = lightningStore(fakeBackend());
				store.transaction((tx) =>
					rows.forEach(([key, row]) => tx.put(key, row))
				);
				const said: string[] = [];
				const host = createAssetLightningHost({
					store,
					hrp: 'taprt',
					now: () => NOW,
					onError: (error) => said.push(spoken(error))
				});
				// The engine lists the channels of its own store all the same.
				const node = fakeNode([], () => NOW);
				const listed = rows.flatMap(
					([key]) => /\/(?:channel|era)\/([0-9a-f]{64})$/.exec(key)?.[1] ?? []
				);
				for (const id of new Set(listed)) {
					const channel = fakeProfileChannel(1, KEY.toString('hex'));
					channel.info.channelId = Buffer.from(id, 'hex');
					node.channels.push(channel);
					channels.add(id);
				}
				host.attachment.bind(node);
				const service = host.start(fakeWallet(mssmt.BranchVersion.V0), {
					fetchProvenance: async (): Promise<never> => {
						throw Error('not reached in this test');
					}
				});
				for (let block = 0; block < 2; block++) await service.resume();
				await tick();
				host.close();
				expect(said, name).to.deep.equal([]);
				expect(allRows(store), name).to.deep.equal(Object.fromEntries(rows));
			}
		});
		expect(channels.size).to.be.above(1);
	});
});
