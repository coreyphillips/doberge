import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { isTapError, lightning } from '../../src';
import * as tap from '../../src';
import { TapHrp } from '../../src/address/params';
import * as hashes from '../../src/encoding/hash';
import * as network from '../../src/lightning/dual-funding-network';
import { close, runClose, swappedSpliceParent } from './dual_close_fixture';
import {
	convert,
	signAll,
	toAsset,
	toBitcoin
} from './dual_conversion_fixture';
import { fixture } from './dual_funding_fixtures';
import { inFormat } from './joint_format';
import { inSetting, type JointNetworkName } from './joint_network';

/*
 * The network of a jointly funded channel: which networks run one, what the
 * three requests refuse, and the tags whose digests both peers sign or keep.
 */
const hex = (b: Buffer): string => b.toString('hex');

/** `module[name]` replaced by `by`, for as long as `run` runs. */
const replaced = async <M extends object, K extends keyof M, T>(
	module: M,
	name: K,
	by: (was: M[K]) => M[K],
	run: () => Promise<T>
): Promise<T> => {
	const was = module[name];
	module[name] = by(was);
	try {
		return await run();
	} finally {
		module[name] = was;
	}
};
/** `run` with the gate as `enabled` says. */
const switched = async <T>(
	enabled: boolean,
	run: () => T | Promise<T>
): Promise<T> => {
	const was = network.mainnetDualFunding.enabled;
	network.mainnetDualFunding.enabled = enabled;
	try {
		return await run();
	} finally {
		network.mainnetDualFunding.enabled = was;
	}
};
/** Every digest made under a tag of this library while `run` runs, by its tag. */
const tagged = async (
	run: () => Promise<unknown>
): Promise<Record<string, string[]>> => {
	const made: Record<string, string[]> = {};
	await replaced(
		hashes as { taggedHash: typeof hashes.taggedHash },
		'taggedHash',
		(was) =>
			(tag, ...parts): Buffer => {
				const digest = was(tag, ...parts);
				if (tag.startsWith('TaprootAssets/')) {
					const seen = (made[tag] ??= []);
					if (!seen.includes(hex(digest))) seen.push(hex(digest));
				}
				return digest;
			},
		run
	);
	return made;
};
/** An opening, its splice and the close of that, then a switch each way. */
const everyKind = async (): Promise<void> => {
	await runClose(await close({ parent: await swappedSpliceParent() }));
	await convert(await toAsset({ seller: 'initiator', units: [[100n, 400n]] }));
	await convert(await toBitcoin({ buyer: 'acceptor' }));
};

/**
 * What `everyKind` makes under each tag, the network's word left open:
 * regtest's as they were before the word came from a record. The first
 * channel on a network fixes its digests for good.
 */
const PINS: Record<string, Record<JointNetworkName, string[]>> = {
	'TaprootAssets/DualFunding/<word>/Layout/v1': {
		regtest: [
			'2a2bf665c365f32b0655c3896c40771ad718e8a968b69fc7ec7f3d0195c5a925',
			'9b3e4ed72a253edf19c831da70c623a182e2c2fc1c2a072122ad3e6e7704f01a'
		],
		mainnet: [
			'905e1e16796048197fa4fe54f59f666c6c1903a51cce0f74ec961ee55ae724c8',
			'ca7cda86187bad0bb12e366e54e28aa57849e9d1cc3e7c9fdf5695d61fd3565f'
		]
	},
	'TaprootAssets/DualFunding/<word>/Final/v1': {
		regtest: [
			'191564b42b0f08e554a4671d731ac25e02f898b54f81a7643e8beb82920933d8',
			'd858f9f13a79107c28af807fc2940d434d8e70e1595d032eef181dc0b2d3d06d'
		],
		mainnet: [
			'a5d0ba5c28bc4f1796d90a79300da0a36e8812a97685611dde4071a1b4fddc58',
			'a818733cf4ebb8cca7558ccb011fd0753a04190a41eede0456bee837957987c6'
		]
	},
	'TaprootAssets/Splice/<word>/Layout/v1': {
		regtest: [
			'337baf526244701fcce4dd54e8c0415d10692334b5181a910ef28f56df7986bb'
		],
		mainnet: [
			'db8b987e9852ec8527f595f1ca59e302a200982c3c79759fad85e53c4940c7f1'
		]
	},
	'TaprootAssets/Splice/<word>/Final/v1': {
		regtest: [
			'2788c132a3218b58b36118cf841a909580b7df6a8ca917f6e85599d88c150264'
		],
		mainnet: [
			'07fdd16c0741eb064dec3c9bca64b09eb30fc93ad36e3cf880ddc69e42c54453'
		]
	},
	'TaprootAssets/ChannelClose/<word>/Layout/v1': {
		regtest: [
			'0b30b77b31ed28231b8f4e20cffb5cd012dd81bcf74497d8d7d5b5cb420dcd7a'
		],
		mainnet: [
			'956d6393d43e8e64706b4d57cb31718875e9d39aaa94acbf172172eec2a71663'
		]
	},
	'TaprootAssets/ChannelClose/<word>/Proofs/v1': {
		regtest: [
			'2856fa6860dfe35cb540f0af3764bd60142e636f02fec3318e8a8a37bb303829'
		],
		mainnet: [
			'57a729dc33d81935dc6dff136dd74980ed29da5e5ad9b8a879c15defc6433471'
		]
	},
	'TaprootAssets/Conversion/<word>/Layout/v1': {
		regtest: [
			'4b951ec7a3c807de45995031e6eec3eccfc68cd3a0612ebc3d797dff30bb44fd',
			'819e8e0264333bb02eb38c0a4f1962d6270457fbf84bda22700f1cf5ed09992c'
		],
		mainnet: [
			'35fe4383659c61fecf1613835e452e9ad6acfe50658c209111932b9be1cb020d',
			'd2a5ba6507c3d8b2f2fb1685b03569027f5c14c15c7217966f0f978d7ff7724b'
		]
	}
};
const WORD = { regtest: 'Regtest', mainnet: 'Mainnet' };
const UNKNOWN = [undefined, '', 'TAPRT', 'TAPBC', 'taprt ', 'toString'];

/** Asks each of the three requests for a plan on the network of `chainParamsHrp`. */
const asked = async (
	verification?: lightning.DualFundingVerification
): Promise<[string, (chainParamsHrp: string) => Promise<unknown>][]> => {
	const [opening, there, back, closing] = [
		await fixture(),
		await toAsset({ seller: 'initiator', units: [[100n, 400n]] }),
		await toBitcoin({ buyer: 'acceptor' }),
		await close()
	];
	const on =
		<R extends object>(
			prepare: (
				request: R,
				verification: lightning.DualFundingVerification
			) => Promise<unknown>,
			fx: { request: R; verification: lightning.DualFundingVerification }
		) =>
		(chainParamsHrp: string): Promise<unknown> =>
			prepare(
				{ ...fx.request, chainParamsHrp },
				verification ?? fx.verification
			);
	return [
		[
			'unsupported dual funding terms',
			on(lightning.prepareDualFunding, opening)
		],
		[
			'unsupported conversion terms',
			on(lightning.prepareConversionFunding, there)
		],
		[
			'unsupported conversion terms',
			on(lightning.prepareConversionFunding, back)
		],
		['unsupported close terms', on(lightning.prepareChannelClose, closing)]
	];
};

describe('the network of a jointly funded channel', function () {
	this.timeout(60000);

	it('is regtest or mainnet, and mainnet only while its gate is open', async () => {
		const names = Object.values(TapHrp);
		const given = (): string[] =>
			[...names, ...UNKNOWN].filter(
				(hrp) => lightning.dualFundingNetwork(hrp!) !== undefined
			) as string[];
		assert.deepEqual(given(), ['tapbc', 'taprt']);
		assert.deepEqual(await switched(false, given), ['taprt']);
		assert.deepEqual(await switched(true, given), ['tapbc', 'taprt']);
		assert.deepEqual(
			await switched(true, () =>
				['taprt', 'tapbc'].map((hrp) => {
					const record = lightning.dualFundingNetwork(hrp)!;
					assert(Object.isFrozen(record));
					assert.equal(record, lightning.dualFundingNetwork(hrp));
					return record;
				})
			),
			[
				{ hrp: 'taprt', tag: 'Regtest' },
				{ hrp: 'tapbc', tag: 'Mainnet' }
			]
		);
	});

	it('refuses each request on another network before it asks anything', async () => {
		const untouched = new Proxy({} as lightning.DualFundingVerification, {
			get: (_, name): never => {
				throw Error(`asked for ${String(name)}`);
			}
		});
		for (const name of ['regtest', 'mainnet'] as const)
			for (const [text, prepare] of await inSetting({ network: name }, () =>
				asked(untouched)
			)) {
				const refused = (hrp: string | undefined): Promise<void> =>
					assert.rejects(
						prepare(hrp!),
						(error) =>
							isTapError(error, lightning.FundingErrorCode.InvalidProof) &&
							error.message.includes(text),
						`${text}: ${hrp}`
					);
				const begun = (hrp: string): Promise<void> =>
					assert.rejects(prepare(hrp), /^Error: asked for /);
				for (const enabled of [false, true])
					await switched(enabled, async () => {
						for (const hrp of ['taptb', 'tapsb', ...UNKNOWN])
							await refused(hrp);
						await begun('taprt');
						await (enabled ? begun : refused)('tapbc');
					});
			}
	});

	for (const name of ['regtest', 'mainnet'] as const)
		it(`${name}: seven tags with its word, and what they make`, async () => {
			const made = await inSetting({ network: name }, () =>
				inFormat('newer', () => tagged(everyKind))
			);
			assert.deepEqual(
				made,
				Object.fromEntries(
					Object.entries(PINS).map(([tag, pins]) => [
						tag.replace('<word>', WORD[name]),
						pins[name]
					])
				)
			);
		});

	it('is asked for once in a request, and a plan keeps to it', async () => {
		const counted: string[] = [];
		await switched(true, () =>
			replaced(
				network as { dualFundingNetwork: typeof network.dualFundingNetwork },
				'dualFundingNetwork',
				(was) =>
					(hrp): ReturnType<typeof was> => {
						counted.push(hrp);
						return was(hrp);
					},
				() =>
					inSetting({ network: 'mainnet' }, async () => {
						const fx = await close();
						counted.length = 0;
						const plan = await lightning.prepareChannelClose(
							fx.request,
							fx.verification
						);
						assert.deepEqual(counted, ['tapbc']);
						for (const [, prepare] of await asked()) {
							counted.length = 0;
							await prepare('tapbc');
							assert.deepEqual(counted, ['tapbc']);
						}
						// Completed after the gate is shut, and as it began.
						network.mainnetDualFunding.enabled = false;
						counted.length = 0;
						const consent = fx.consent(plan.layoutDigest);
						const made = await tagged(async () =>
							lightning.completeChannelClose(
								plan,
								consent,
								await signAll(
									fx,
									lightning.authorizeDualFunding(plan, consent)
								),
								fx.plainKeys
							)
						);
						assert.deepEqual(Object.keys(made), [
							'TaprootAssets/ChannelClose/Mainnet/Proofs/v1'
						]);
						assert.deepEqual(counted, []);
					})
			)
		);
	});

	it('has a gate that nobody outside the package reaches', () => {
		const load = createRequire(__filename);
		for (const at of [
			'doberge/dist/lightning/dual-funding-network.js',
			'doberge/dist/lightning/dual-funding-network',
			'doberge/lightning/dual-funding-network'
		])
			assert.throws(() => load(at), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
		// Every object that the entry point gives, and every name in it.
		const seen = new Set<unknown>();
		const names = new Set<string>();
		const walk = (value: unknown): void => {
			if (!value || typeof value !== 'object' || seen.has(value)) return;
			seen.add(value);
			for (const [name, inner] of Object.entries(value)) {
				names.add(name);
				walk(inner);
			}
		};
		walk(tap);
		assert(names.has('dualFundingNetwork'));
		assert(!names.has('mainnetDualFunding'));
		assert(!seen.has(network.mainnetDualFunding));
	});
});
