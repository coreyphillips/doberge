import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { readFileSync } from 'fs';
import { mock } from 'node:test';
import { join } from 'path';
import {
	asset as taproot,
	encoding,
	proof,
	rfq,
	TapError,
	tapfreighter
} from 'doberge';
import {
	createAssetLightningHost,
	lightningStore,
	type AssetDescription,
	type AssetLightningHost,
	type AssetLightningStartOptions,
	type PeerAssetOffer,
	type PeerAssetOfferOptions
} from '../src/lightning';
import { carrierMsat } from '../src/lightning-carrier';
import type { IAuxiliaryChannelConfig } from '../src/lightning-engine';
import {
	primaryNodePrice,
	type PrimaryAssetPrice,
	type PrimaryPricePolicy
} from '../src/lightning-payments';
import {
	ASSET,
	CHANNEL,
	conversionRequest,
	conversionSide,
	TAKER,
	TAKER_HEX
} from './lightning-conversion-fixture';
import {
	codeOf,
	ENGINE_API,
	fakeBackend,
	fakeNode,
	fakeWallet,
	FUNDED_ASSET,
	GROUP,
	KEY,
	rejection,
	startedService,
	tick,
	withAssetEngine,
	type FakeNode,
	type Started
} from './lightning-fakes';
import { OTHER, relayDiscovery } from './lightning-profile-fixture';

const REQUEST = 54991;
const RESPONSE = 54993;
const W = KEY.toString('hex');
const P = OTHER.toString('hex');
const INVALID = 'ERR_BEIGNET_LN_INVALID';
const NOW = 1_000n;

const hex = (bytes: Buffer): string => bytes.toString('hex');
const unhex = (text: string): Buffer => Buffer.from(text, 'hex');

/** An asset written out byte by byte, as the wire and its ID have it. */
const META_BYTES = unhex(
	'000101' + // JSON
		'0211' +
		hex(Buffer.from('{"ticker":"TUSD"}')) +
		'050400000002' // two decimals
);
const GENESIS_BYTES = unhex(
	'0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20' +
		'00000007' +
		'0b' +
		hex(Buffer.from('Test dollar')) +
		'58e22d8c0294d32d61afc6d757b9c6f47e09f54f1ecf7f4ffe35317dc382f49e' +
		'00000003' +
		'00'
);
const ID = unhex(
	'50f694ed915892f99c7b6c1514ca7873bcbfc776698755846127df85fe3701d1'
);
const DOLLAR: AssetDescription = {
	genesis: taproot.decodeGenesis(GENESIS_BYTES),
	meta: proof.decodeMetaReveal(META_BYTES)
};
const DESCRIBED = { name: 'Test dollar', ticker: 'TUSD', decimalDisplay: 2 };

/** One unit for one satoshi, and the two rates one percent off it. */
const MID: rfq.FixedPoint = { coefficient: 100_000_000n, scale: 0 };
const BID: rfq.FixedPoint = { coefficient: 99_000_000n, scale: 0 };
const ASK: rfq.FixedPoint = { coefficient: 101_000_000n, scale: 0 };
const PRICE = { bid: BID, ask: ASK };
const BID_RECORD: [number, Buffer] = [5, unhex('0005e69ec0')];
const ASK_RECORD: [number, Buffer] = [7, unhex('0006052340')];

const priced = (
	assetId: Buffer,
	over: Partial<PrimaryAssetPrice> = {}
): PrimaryAssetPrice => ({
	asset: { assetId },
	rate: (): rfq.FixedPoint => MID,
	spreadPpm: 10_000,
	maxUnitsOut: 1_000n,
	maxUnitsIn: 1_000n,
	...over
});
const reveal = (
	data: unknown,
	over: Partial<proof.MetaReveal> = {}
): proof.MetaReveal => ({
	type: proof.MetaType.Json,
	data: Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data)),
	universeCommitments: false,
	unknownOddTypes: [],
	...over
});
/** An asset of that name and metadata, and the ID that commits to both. */
const issued = (
	tag: string,
	meta?: proof.MetaReveal
): AssetDescription & { assetId: Buffer } => {
	const genesis: taproot.Genesis = {
		firstPrevOut: { hash: Buffer.alloc(32, 0x11), index: 0 },
		tag,
		metaHash: meta ? proof.metaHash(meta) : Buffer.alloc(32),
		outputIndex: 0,
		type: taproot.AssetType.Normal
	};
	return {
		assetId: taproot.genesisId(genesis),
		genesis,
		...(meta ? { meta } : {})
	};
};
const stream = (records: readonly (readonly [number, Buffer])[]): Buffer =>
	encoding.encodeTlvStreamSorted(
		records.map(([type, value]) => ({ type: BigInt(type), value }))
	);
const recordsOf = (reply: Buffer): Map<bigint, Buffer> =>
	new Map(
		encoding
			.decodeTlvStream(reply.subarray(17))
			.map(({ type, value }) => [type, value])
	);

describe('what a primary says of one asset it offers', () => {
	let undo: () => void;
	const closing: (() => void)[] = [];
	before(() => {
		undo = withAssetEngine();
		ENGINE_API.surfaces.push('prepareForward');
	});
	after(() => {
		ENGINE_API.surfaces.splice(
			ENGINE_API.surfaces.indexOf('prepareForward'),
			1
		);
		undo();
	});
	afterEach(() => {
		for (const close of closing.splice(0)) close();
	});

	type Lookup = (
		request: tapfreighter.AssetLookupRequest
	) => Promise<AssetDescription>;
	interface Joined {
		wallet: Started;
		/** The primary's side. */
		host: AssetLightningHost<unknown>;
		node: FakeNode;
		errors: unknown[];
		/** Each lookup the primary made in its own wallet, as it asked. */
		lookups: tapfreighter.AssetLookupRequest[];
		requests: Buffer[];
		replies: Buffer[];
		offer: (
			assetId: Buffer,
			options?: PeerAssetOfferOptions
		) => Promise<PeerAssetOffer>;
		/** Hands the primary a request the wallet's peer never makes. */
		ask: (payload: Buffer) => void;
	}
	const holdsNothing: Lookup = async () => {
		throw new TapError(
			tapfreighter.TapfreighterErrorCode.ProofNotFound,
			'the wallet holds no proof of the asset'
		);
	};
	const holding =
		(...held: (AssetDescription & { assetId: Buffer })[]): Lookup =>
		async (request) =>
			held.find(({ assetId }) => request.assetId?.equals(assetId)) ??
			holdsNothing(request);

	/** A wallet and the primary it is connected to; an ordinary wallet for no `primary`. */
	const joined = (
		primary?: PrimaryPricePolicy,
		lookup: Lookup = holdsNothing
	): Joined => {
		const wallet = startedService([{ pubkey: P, remoteInit: {} }]);
		const host = createAssetLightningHost<unknown>({
			store: lightningStore(fakeBackend(), 'tap/ln/'),
			hrp: 'taprt',
			fixedOutputFees: { budgetSatoshis: 10_000n },
			forwards: true,
			now: (): bigint => 500n
		});
		const node = fakeNode([{ pubkey: W, remoteInit: {} }], () => 500n);
		node.hooks = host.attachment.auxiliaryChannels as IAuxiliaryChannelConfig;
		host.attachment.bind(node);
		const lookups: tapfreighter.AssetLookupRequest[] = [];
		const own = fakeWallet();
		(own.freighter as unknown as { lookupAsset: Lookup }).lookupAsset = (
			request
		): Promise<AssetDescription> => {
			lookups.push(request);
			return lookup(request);
		};
		const errors: unknown[] = [];
		host.start(own, {
			fetchProvenance: async (): Promise<never> => {
				throw new Error('not reached in this test');
			},
			onError: (error): number => errors.push(error),
			...(primary ? { forwarding: true, primary } : {})
		});
		const sent = relayDiscovery(
			{ node: wallet.node, key: W },
			{ node, key: P }
		);
		closing.push(() => {
			wallet.host.close();
			host.close();
		});
		return {
			wallet,
			host,
			node,
			errors,
			lookups,
			get requests(): Buffer[] {
				return sent.ab.map(({ payload }) => payload);
			},
			get replies(): Buffer[] {
				return sent.ba.map(({ payload }) => payload);
			},
			offer: (assetId, options): Promise<PeerAssetOffer> =>
				wallet.service.peerAssetOffer(OTHER, assetId, options),
			ask: (payload): void =>
				node.emit('raw-custom-message', {
					peerPubkey: W,
					type: REQUEST,
					payload
				})
		};
	};

	interface Scripted {
		wallet: Started;
		asked: Buffer[];
		respond: (payload: Buffer, from?: string) => void;
		/** What the wallet makes of `records` as the reply to one read. */
		read: (
			assetId: Buffer,
			...records: (readonly [number, Buffer])[]
		) => Promise<PeerAssetOffer>;
	}
	/** A wallet whose peer answers only as the test says. */
	const scripted = (
		options: Partial<AssetLightningStartOptions> = {}
	): Scripted => {
		const wallet = startedService([{ pubkey: P, remoteInit: {} }], options);
		closing.push(() => wallet.host.close());
		const asked: Buffer[] = [];
		wallet.node.sendRawCustomMessage = (
			_peer: string,
			_type: number,
			payload: Buffer
		): void => {
			asked.push(payload);
		};
		const respond = (payload: Buffer, from = P): void =>
			wallet.node.emit('raw-custom-message', {
				peerPubkey: from,
				type: RESPONSE,
				payload
			});
		return {
			wallet,
			asked,
			respond,
			read: (assetId, ...records): Promise<PeerAssetOffer> => {
				const reading = wallet.service.peerAssetOffer(OTHER, assetId);
				respond(
					Buffer.concat([
						asked[asked.length - 1].subarray(0, 17),
						stream(records)
					])
				);
				return reading;
			}
		};
	};
	const codes = (errors: unknown[]): (string | undefined)[] =>
		errors.map((error) => (error as { code?: string }).code);

	describe('the two messages', () => {
		it('asks in 50 bytes and is answered the genesis, the metadata, the bid and the ask as records', async () => {
			const made = joined({
				assets: [
					priced(ID, {
						description: DOLLAR,
						rate: () => ({ coefficient: 10_000_000_000n, scale: 2 })
					})
				]
			});
			made.wallet.clock.now = 1_234n;
			expect(await made.offer(ID)).to.deep.equal({
				assetId: ID,
				...DESCRIBED,
				bid: { coefficient: 9_900_000_000n, scale: 2 },
				ask: { coefficient: 10_100_000_000n, scale: 2 },
				receivedAt: 1_234n
			});
			expect(made.requests).to.have.length(1);
			const [request] = made.requests;
			expect(hex(request)).to.match(new RegExp(`^03[0-9a-f]{32}${hex(ID)}00$`));
			expect(made.replies.map(hex)).to.deep.equal([
				hex(request.subarray(0, 17)) +
					'0155' +
					hex(GENESIS_BYTES) +
					'031c' +
					hex(META_BYTES) +
					'0506' +
					'02024e160300' +
					'0706' +
					'02025a01c500'
			]);
			await made.offer(ID);
			expect(made.requests[1].subarray(0, 17)).not.to.deep.equal(
				request.subarray(0, 17)
			);
			expect(made.errors).to.be.empty;
			expect(made.wallet.errors).to.be.empty;
		});

		it('leaves the description out for a wallet that has it, and reads nothing for it', async () => {
			const made = joined({
				assets: [priced(ID, { description: DOLLAR }), priced(FUNDED_ASSET)]
			});
			for (const assetId of [ID, FUNDED_ASSET])
				expect(
					await made.offer(assetId, { skipDescription: true })
				).to.deep.equal({ assetId, ...PRICE, receivedAt: NOW });
			expect(made.requests.map((request) => request[49])).to.deep.equal([1, 1]);
			for (const reply of made.replies)
				expect([...recordsOf(reply).keys()]).to.deep.equal([5n, 7n]);
			expect(made.lookups).to.be.empty;
		});

		it('ignores an unknown odd record and refuses the reply for an unknown even one', async () => {
			const made = scripted();
			const known = [
				[1, GENESIS_BYTES],
				[3, META_BYTES],
				BID_RECORD,
				ASK_RECORD
			] as const;
			const whole = { assetId: ID, ...DESCRIBED, ...PRICE, receivedAt: NOW };
			for (const odd of [9, 251, 70_001])
				expect(
					await made.read(ID, ...known, [odd, Buffer.from('later')]),
					String(odd)
				).to.deep.equal(whole);
			for (const even of [0, 2, 10, 70_000])
				expect(
					await rejection(made.read(ID, ...known, [even, Buffer.alloc(0)])),
					String(even)
				).to.equal(INVALID);
			expect(made.wallet.errors).to.be.empty;
		});

		it('refuses a reply of another kind, a broken stream and a rate that is not positive', async () => {
			const made = scripted();
			const read = (change: (header: Buffer) => Buffer): Promise<unknown> => {
				const reading = made.wallet.service.peerAssetOffer(OTHER, ID);
				made.respond(
					change(Buffer.from(made.asked[made.asked.length - 1].subarray(0, 17)))
				);
				return reading;
			};
			for (const [name, change] of [
				[
					'the list page',
					(header): Buffer => Buffer.concat([Buffer.of(1), header.subarray(1)])
				],
				[
					'a record cut short',
					(header): Buffer => Buffer.concat([header, unhex('0506000005')])
				],
				[
					'records out of order',
					(header): Buffer =>
						Buffer.concat([header, stream([ASK_RECORD]), stream([BID_RECORD])])
				],
				[
					'a bid of nothing',
					(header): Buffer =>
						Buffer.concat([header, stream([[5, unhex('00')], ASK_RECORD])])
				],
				[
					'an ask without a scale',
					(header): Buffer =>
						Buffer.concat([header, stream([BID_RECORD, [7, unhex('')]])])
				],
				[
					'a scale past 18',
					(header): Buffer =>
						Buffer.concat([header, stream([[5, unhex('1301')]])])
				]
			] as [string, (header: Buffer) => Buffer][])
				expect(await rejection(read(change)), name).to.equal(INVALID);
		});
	});

	describe('the description', () => {
		it('is dropped when its genesis is not what the ID commits to, said once, and the price stays', async () => {
			const made = scripted();
			const renamed = taproot.encodeGenesis({
				...DOLLAR.genesis,
				tag: 'Test dollar '
			});
			for (const [name, ...records] of [
				[
					'the genesis of another asset',
					[1, taproot.encodeGenesis(issued('Test dollar').genesis)],
					[3, META_BYTES]
				],
				['another name', [1, renamed], [3, META_BYTES]],
				['no genesis at all', [1, unhex('00')], [3, META_BYTES]],
				['metadata alone', [3, META_BYTES]]
			] as [string, ...(readonly [number, Buffer])[]][]) {
				made.wallet.errors.length = 0;
				expect(
					await made.read(ID, ...records, BID_RECORD, ASK_RECORD),
					name
				).to.deep.equal({ assetId: ID, ...PRICE, receivedAt: NOW });
				expect(codes(made.wallet.errors), name).to.deep.equal([INVALID]);
			}
		});

		it('keeps the name when only its metadata is false, without a ticker or decimals', async () => {
			const made = scripted();
			for (const [name, metadata] of [
				[
					'another ticker',
					proof.encodeMetaReveal({
						...DOLLAR.meta!,
						data: Buffer.from('{"ticker":"USDT"}')
					})
				],
				[
					'other decimals',
					proof.encodeMetaReveal({ ...DOLLAR.meta!, decimalDisplay: 8 })
				],
				['no metadata at all', unhex('02ff')]
			] as const) {
				made.wallet.errors.length = 0;
				expect(
					await made.read(
						ID,
						[1, GENESIS_BYTES],
						[3, metadata],
						BID_RECORD,
						ASK_RECORD
					),
					name
				).to.deep.equal({
					assetId: ID,
					name: 'Test dollar',
					...PRICE,
					receivedAt: NOW
				});
				expect(codes(made.wallet.errors), name).to.deep.equal([INVALID]);
			}
			// The ID itself says that this one has no metadata.
			made.wallet.errors.length = 0;
			const bare = issued('Bare');
			expect(
				await made.read(
					bare.assetId,
					[1, taproot.encodeGenesis(bare.genesis)],
					[3, META_BYTES]
				)
			).to.deep.equal({
				assetId: bare.assetId,
				name: 'Bare',
				decimalDisplay: 0,
				receivedAt: NOW
			});
			expect(codes(made.wallet.errors)).to.deep.equal([INVALID]);
		});

		it('is answered the same when the reporter throws', async () => {
			const made = scripted({
				onError: () => {
					throw new Error('the reporter failed');
				}
			});
			expect(await made.read(ID, [3, META_BYTES], BID_RECORD)).to.deep.equal({
				assetId: ID,
				bid: BID,
				receivedAt: NOW
			});
		});

		it('comes back as the issuer wrote it', async () => {
			const made = scripted();
			const name = ' <b>Real  Bitcoin</b> ';
			const ticker = ' \u{200b}BTC\t';
			const meta = reveal({ ticker });
			const { assetId, genesis } = issued(name, meta);
			expect(
				await made.read(
					assetId,
					[1, taproot.encodeGenesis(genesis)],
					[3, proof.encodeMetaReveal(meta)]
				)
			).to.deep.equal({
				assetId,
				name,
				ticker,
				decimalDisplay: 0,
				receivedAt: NOW
			});
		});

		it('is dropped when no proof of the asset could verify with it, though the ID commits to it', async () => {
			const made = scripted();
			for (const name of [
				'\u{202e}TDSU',
				'Tether\nUSD',
				'US\u{200b}DT',
				'USDT\u{0}',
				'  ',
				''
			]) {
				const { assetId, genesis } = issued(name);
				expect(() => taproot.validateAssetName(name)).to.throw();
				made.wallet.errors.length = 0;
				expect(
					await made.read(
						assetId,
						[1, taproot.encodeGenesis(genesis)],
						ASK_RECORD
					),
					JSON.stringify(name)
				).to.deep.equal({ assetId, ask: ASK, receivedAt: NOW });
				expect(codes(made.wallet.errors)).to.deep.equal([INVALID]);
			}
			for (const over of [
				{ decimalDisplay: 13 },
				{ universeCommitments: true }
			]) {
				const meta = reveal({ ticker: 'A', decimal_display: 6 }, over);
				const { assetId, genesis } = issued('Named', meta);
				expect(() => proof.validateMetaReveal(meta)).to.throw();
				made.wallet.errors.length = 0;
				expect(
					await made.read(
						assetId,
						[1, taproot.encodeGenesis(genesis)],
						[3, proof.encodeMetaReveal(meta)]
					)
				).to.deep.equal({ assetId, name: 'Named', receivedAt: NOW });
				expect(codes(made.wallet.errors)).to.deep.equal([INVALID]);
			}
		});

		it("has a ticker only when the metadata's own is a string of 1 to 16 characters", async () => {
			const made = scripted();
			const shown = async (
				meta: proof.MetaReveal
			): Promise<string | undefined> => {
				const { assetId, genesis } = issued('Named', meta);
				const offer = await made.read(
					assetId,
					[1, taproot.encodeGenesis(genesis)],
					[3, proof.encodeMetaReveal(meta)]
				);
				expect(offer.name).to.equal('Named');
				expect('ticker' in offer).to.equal(offer.ticker !== undefined);
				return offer.ticker;
			};
			for (const ticker of ['A', 'X'.repeat(16)])
				expect(await shown(reveal({ ticker }))).to.equal(ticker);
			for (const data of [
				{ ticker: '' },
				{ ticker: 'X'.repeat(17) },
				{ ticker: 7 },
				{ ticker: null },
				{ ticker: ['A'] },
				{ Ticker: 'A' },
				{ name: { ticker: 'A' } },
				Buffer.from('{"__proto__":{"ticker":"A"}}'),
				['ticker'],
				Buffer.from('{"ticker":"A"')
			])
				expect(await shown(reveal(data)), JSON.stringify(data)).to.equal(
					undefined
				);
			expect(
				await shown(reveal({ ticker: 'A' }, { type: proof.MetaType.Opaque }))
			).to.equal(undefined);
			expect(made.wallet.errors).to.be.empty;
		});

		it('tells an asset without decimals from one whose decimals are not known', async () => {
			const none = issued('No metadata');
			const unset = issued('No decimals', reveal({ ticker: 'A' }));
			const json = issued('JSON', reveal({ decimal_display: 6 }));
			const record = issued('Record', reveal('', { decimalDisplay: 3 }));
			const withheld = issued('Withheld', reveal({ decimal_display: 6 }));
			const large = issued(
				'Large',
				reveal(Buffer.alloc(70_000, ' '), { decimalDisplay: 6 })
			);
			const made = joined({
				assets: [
					...[none, unset, json, record, large].map((of) =>
						priced(of.assetId, { description: of })
					),
					priced(withheld.assetId, {
						description: { genesis: withheld.genesis }
					})
				]
			});
			const decimals: Record<string, number | undefined> = {};
			for (const { assetId } of [none, unset, json, record, withheld, large]) {
				const offer = await made.offer(assetId);
				decimals[offer.name!] = offer.decimalDisplay;
				expect('decimalDisplay' in offer).to.equal(
					offer.decimalDisplay !== undefined
				);
			}
			expect(decimals).to.deep.equal({
				'No metadata': 0,
				'No decimals': 0,
				JSON: 6,
				Record: 3,
				Withheld: undefined,
				Large: undefined
			});
			// Too large is said; what the policy does not give is not.
			const said = made.replies.map((reply) => recordsOf(reply).get(3n));
			expect(said[4]).to.equal(undefined);
			expect(said[5]).to.deep.equal(Buffer.alloc(0));
			expect(made.wallet.errors).to.be.empty;
		});

		it('carries metadata of up to 65,000 bytes, and no reply passes a Lightning frame', async () => {
			// The records around the data take 3 + 1 + 3 bytes.
			for (const [data, whole] of [
				[65_000 - 7, true],
				[65_001 - 7, false]
			] as const) {
				const meta = reveal(Buffer.alloc(data, 'a'), {
					type: proof.MetaType.Opaque
				});
				const long = issued('n'.repeat(64), meta);
				const size = proof.encodeMetaReveal(meta).length;
				expect(size).to.equal(whole ? 65_000 : 65_001);
				const wide = { coefficient: 1n << 512n, scale: 18 };
				const made = joined({
					assets: [
						priced(long.assetId, { description: long, rate: () => wide })
					]
				});
				const offer = await made.offer(long.assetId);
				expect(offer.name).to.equal(long.genesis.tag);
				expect(offer.decimalDisplay).to.equal(whole ? 0 : undefined);
				expect(offer.ask!.coefficient > wide.coefficient).to.equal(true);
				const [reply] = made.replies;
				expect(recordsOf(reply).get(3n)).to.have.length(whole ? size : 0);
				expect(reply.length).to.be.at.most(65_533);
			}
		});
	});

	describe("where the primary's description comes from", () => {
		it("the policy's entry, without a read of its wallet", async () => {
			const made = joined(
				{ assets: [priced(ID, { description: DOLLAR })] },
				holding({ assetId: ID, ...DOLLAR })
			);
			expect(await made.offer(ID)).to.include(DESCRIBED);
			expect(made.lookups).to.be.empty;
		});

		it('its own proofs, asking no courier', async () => {
			const file = unhex(
				readFileSync(
					join(__dirname, '../../../tests/testdata/proof-file.hex'),
					'utf8'
				).trim()
			);
			const { asset } = proof.fileProofAt(proof.decodeFile(file), 2);
			const stores = tapfreighter.memoryFreighterStores();
			const at = 'ab'.repeat(32) + ':0';
			const scriptKey = hex(asset.scriptKey);
			await stores.assets.putAsset({
				assetId: hex(FUNDED_ASSET),
				scriptKey,
				name: 'not what its proof says',
				type: 0,
				amount: String(asset.amount),
				anchorOutPoint: at,
				asset: hex(taproot.encodeAsset(asset))
			});
			await stores.proofs.putProofFile(hex(FUNDED_ASSET), scriptKey, file, at);
			const own = fakeWallet();
			const freighter = new tapfreighter.Freighter({
				keyRing: own.keys,
				signer: own.keys,
				wallet: own.anchor,
				chain: own.chain,
				stores,
				network: 'regtest',
				courier: () => {
					throw new Error('a courier was asked');
				}
			} as unknown as tapfreighter.FreighterConfig);
			const made = joined({ assets: [priced(FUNDED_ASSET)] }, (request) =>
				freighter.lookupAsset(request)
			);
			expect(await made.offer(FUNDED_ASSET)).to.deep.equal({
				assetId: FUNDED_ASSET,
				name: 'first-itestbuxx',
				decimalDisplay: 0,
				...PRICE,
				receivedAt: NOW
			});
			expect(made.errors).to.be.empty;
			expect(made.wallet.errors).to.be.empty;
		});

		it('its wallet, read once for what it holds and at most once a minute for what it does not, however many ask', async () => {
			const held = issued('Held', reveal({ ticker: 'HELD' }));
			const missing = issued('Missing');
			const broken = issued('Broken');
			const owned = [held];
			const made = joined(
				{
					assets: [held, missing, broken].map(({ assetId }) => priced(assetId))
				},
				async (request) => {
					await tick();
					if (request.assetId!.equals(broken.assetId))
						throw new Error('the disk failed');
					return holding(...owned)(request);
				}
			);
			/** The names three asks at once are given, each with the price. */
			const names = async (): Promise<(string | undefined)[][]> => {
				const all: (string | undefined)[][] = [];
				for (const { assetId } of [held, missing, broken]) {
					const offers = await Promise.all(
						Array.from({ length: 3 }, () => made.offer(assetId))
					);
					for (const offer of offers) expect(offer).to.deep.include(PRICE);
					all.push(offers.map(({ name }) => name));
				}
				return all;
			};
			const thrice = <T>(value: T): T[] => [value, value, value];
			const none = [thrice('Held'), thrice(undefined), thrice(undefined)];
			let at = 5_000;
			const clock = mock.method(performance, 'now', () => at);
			try {
				for (const later of [0, 1_000, 58_999]) {
					at += later;
					expect(await names()).to.deep.equal(none);
				}
				expect(made.lookups).to.deep.equal([
					{ assetId: held.assetId },
					{ assetId: missing.assetId },
					{ assetId: broken.assetId }
				]);
				// Its first units came after the first ask.
				owned.push(missing);
				expect(await names()).to.deep.equal(none);
				at += 1;
				const found = [thrice('Held'), thrice('Missing'), thrice(undefined)];
				expect(await names()).to.deep.equal(found);
				at += 3_600_000;
				expect(await names()).to.deep.equal(found);
			} finally {
				clock.mock.restore();
			}
			expect(made.lookups.slice(3)).to.deep.equal([
				{ assetId: missing.assetId },
				{ assetId: broken.assetId },
				{ assetId: broken.assetId }
			]);
			// Holding none is no fault; each failed read is said.
			expect(made.errors.map(String)).to.deep.equal(
				thrice('Error: the disk failed')
			);
		});

		it('its wallet again once an asset was withdrawn and is offered again', async () => {
			const held = issued('Held', reveal({ ticker: 'HELD' }));
			const policy: PrimaryPricePolicy = { assets: [priced(held.assetId)] };
			const made = joined(policy, holding(held));
			expect((await made.offer(held.assetId)).ticker).to.equal('HELD');
			// Another list with the asset still on it is no reason to read.
			policy.assets = [priced(ID), priced(held.assetId)];
			await made.offer(held.assetId);
			expect(made.lookups).to.have.length(1);
			policy.assets = [];
			expect(await made.offer(held.assetId)).to.deep.equal({
				assetId: held.assetId,
				receivedAt: NOW
			});
			policy.assets = [priced(held.assetId)];
			expect((await made.offer(held.assetId)).name).to.equal('Held');
			expect(made.lookups).to.have.length(2);
			// What the policy gives goes before what was read.
			const { genesis } = held;
			policy.assets = [priced(held.assetId, { description: { genesis } })];
			const given = await made.offer(held.assetId);
			expect(given.name).to.equal('Held');
			expect(given.ticker).to.equal(undefined);
			expect(made.lookups).to.have.length(2);
		});
	});

	describe('the price', () => {
		const wide = { maxUnitsOut: 1n << 62n, maxUnitsIn: 1n << 62n };
		/** The rate `entry` gives `request`, as the rfq server would accept it at. */
		const quoted = async (
			entry: PrimaryAssetPrice,
			request: rfq.QuoteRequest
		): Promise<rfq.FixedPoint> => {
			const side = await conversionSide();
			const toAsset = request.transferType === rfq.TransferType.ReceivePayment;
			const { NORMAL } = native.channel.ChannelState;
			side.rows = [
				{
					channelId: unhex(CHANNEL),
					peerPubkey: TAKER_HEX,
					state: toAsset ? NORMAL : ('CHANNEL_READY' as never),
					fundingSatoshis: 1_000_000n,
					// At its reserve, the taker has nothing to trade yet: the rate
					// is asked for, and not whether the node could pay for it.
					localBalanceMsat: 989_000_000n,
					remoteBalanceMsat: 11_000_000n,
					...(toAsset ? {} : { auxiliary: true as const })
				}
			];
			if (!toAsset)
				side.ledger(false, [
					{ assetId: ASSET, local: 100_000n, peer: 500_000n }
				]);
			const price = primaryNodePrice(
				{
					quotes: side.book,
					listChannels: () => [],
					matches: () => true,
					paymentChannels: () =>
						[
							{
								peerPubkey: TAKER_HEX,
								state: NORMAL,
								localAssetBalance: 1n << 40n,
								remoteAssetBalance: 1n << 40n,
								dustLimitSatoshis: 354n
							}
						] as never
				},
				{ assets: [entry], now: () => side.clock.now },
				side.host
			);
			return (await price(TAKER, request)).assetRate;
		};
		const payment = (toAsset: boolean, amount: bigint): rfq.QuoteRequest => ({
			...conversionRequest({ toAsset, asset: { assetId: ASSET }, plain: true }),
			maxInAsset: amount
		});

		it('is the rates a quote asked at that moment starts from, to the asset and to bitcoin', async () => {
			for (const [coefficient, scale, spreadPpm] of [
				[100_000_000n, 0, 10_000],
				[100_000_001n, 0, 10_000],
				[123_456_789n, 3, 7_777],
				[99_999_999_999_999_999n, 9, 1],
				[100_000_000n, 0, 0],
				[1_000_000_000n, 0, 999_999]
			] as const) {
				const entry = priced(ASSET, {
					...wide,
					rate: () => ({ coefficient, scale }),
					spreadPpm
				});
				const made = joined({ assets: [entry] });
				const { bid, ask } = await made.offer(ASSET);
				const at = `${coefficient} at ${scale}, ${spreadPpm}`;
				// A conversion carries no payment: its quote is the rate itself.
				expect(await quoted(entry, conversionRequest()), at).to.deep.equal(bid);
				expect(
					await quoted(entry, conversionRequest({ toAsset: false })),
					at
				).to.deep.equal(ask);
				// A payment's is that rate, moved for what the payment carries.
				const btc = rfq.MILLI_SATOSHIS_PER_BTC * 10n ** BigInt(scale);
				const units = 5_000_000n;
				const worth = rfq.unitsToMilliSatoshi(
					{ coefficient: units, scale: 0 },
					bid!
				);
				expect(await quoted(entry, payment(true, units)), at).to.deep.equal({
					coefficient: (units * btc) / (worth + carrierMsat(354n)),
					scale
				});
				const msat = 1_234_567_890n;
				const need = (msat * ask!.coefficient + btc - 1n) / btc;
				expect(await quoted(entry, payment(false, msat)), at).to.deep.equal({
					coefficient: (need * btc + msat - 1n) / msat,
					scale
				});
			}
		});

		it('is read again at each ask, with the description or without', async () => {
			let coefficient = MID.coefficient;
			const made = joined({
				assets: [
					priced(ID, {
						description: DOLLAR,
						rate: () => ({ coefficient, scale: 0 })
					})
				]
			});
			expect(await made.offer(ID)).to.deep.include(PRICE);
			coefficient *= 2n;
			for (const skipDescription of [false, true])
				expect(await made.offer(ID, { skipDescription })).to.deep.include({
					bid: { coefficient: 2n * BID.coefficient, scale: 0 },
					ask: { coefficient: 2n * ASK.coefficient, scale: 0 }
				});
		});

		it('is read when the reply goes, after the description', async () => {
			let mid = MID;
			const made = joined(
				{ assets: [priced(ID, { rate: () => mid })] },
				async () => {
					mid = { coefficient: 200_000_000n, scale: 0 };
					return DOLLAR;
				}
			);
			expect(await made.offer(ID)).to.deep.equal({
				assetId: ID,
				...DESCRIBED,
				bid: { coefficient: 198_000_000n, scale: 0 },
				ask: { coefficient: 202_000_000n, scale: 0 },
				receivedAt: NOW
			});
		});

		it('is left out while the mid cannot be read, and the asset is still described', async () => {
			for (const rate of [
				(): never => {
					throw new Error('no feed');
				},
				(): rfq.FixedPoint => undefined as never,
				(): rfq.FixedPoint => ({ coefficient: 0n, scale: 0 }),
				(): rfq.FixedPoint => ({ coefficient: 1n, scale: 19 })
			]) {
				const made = joined({
					assets: [priced(ID, { description: DOLLAR, rate })]
				});
				expect(await made.offer(ID)).to.deep.equal({
					assetId: ID,
					...DESCRIBED,
					receivedAt: NOW
				});
				expect(made.errors).to.be.empty;
			}
			// A bid that comes to no rate is no bid.
			const coarse = joined({
				assets: [priced(ID, { rate: () => ({ coefficient: 1n, scale: 0 }) })]
			});
			expect(await coarse.offer(ID)).to.deep.equal({
				assetId: ID,
				ask: { coefficient: 2n, scale: 0 },
				receivedAt: NOW
			});
		});
	});

	describe('who is answered', () => {
		it('the header alone for an asset not offered by its ID, and by an ordinary wallet, with no wallet read', async () => {
			const zero = Buffer.alloc(32);
			const grouped = { asset: { groupKey: GROUP } };
			const primary = joined({
				assets: [priced(ID, grouped), priced(zero), priced(FUNDED_ASSET)]
			});
			const ordinary = joined();
			for (const [made, assetId] of [
				[primary, ID],
				[primary, zero],
				[ordinary, FUNDED_ASSET]
			] as const) {
				expect(await made.offer(assetId)).to.deep.equal({
					assetId,
					receivedAt: NOW
				});
				expect(made.replies[made.replies.length - 1]).to.deep.equal(
					made.requests[made.requests.length - 1].subarray(0, 17)
				);
				expect(made.lookups).to.be.empty;
			}
		});

		it('the header alone for an asset withdrawn while the primary read its wallet', async () => {
			const policy: PrimaryPricePolicy = { assets: [priced(ID)] };
			const made = joined(policy, async () => {
				policy.assets = [];
				return DOLLAR;
			});
			expect(await made.offer(ID)).to.deep.equal({
				assetId: ID,
				receivedAt: NOW
			});
		});

		it('nobody for a malformed request or from a peer that is not connected', async () => {
			const made = joined({ assets: [priced(ID, { description: DOLLAR })] });
			const token = Buffer.alloc(16, 7);
			const request = Buffer.concat([Buffer.of(3), token, ID, Buffer.of(0)]);
			const kind = (value: number): Buffer =>
				Buffer.concat([Buffer.of(value), request.subarray(1)]);
			for (const malformed of [
				request.subarray(0, 17),
				request.subarray(0, 49),
				Buffer.concat([request, Buffer.of(0)]),
				Buffer.concat([request.subarray(0, 49), Buffer.of(2)]),
				kind(0),
				kind(1),
				kind(2),
				kind(4)
			])
				made.ask(malformed);
			for (const peers of [[], [{ pubkey: W }]]) {
				made.node.peers = peers;
				made.ask(request);
			}
			await tick();
			expect(made.replies).to.be.empty;
			made.node.peers = [{ pubkey: W, remoteInit: {} }];
			made.ask(request);
			await tick();
			expect(made.replies).to.have.length(1);
			expect(made.lookups).to.be.empty;
		});

		it('nobody once the peer has gone or the primary has closed while its wallet was read', async () => {
			for (const [leave, said] of [
				[
					(made: Joined): void => {
						made.node.peers = [];
					},
					1
				],
				[(made: Joined): void => made.host.close(), 0]
			] as const) {
				let read: (error: Error) => void;
				const made = joined(
					{ assets: [priced(ID)] },
					() =>
						new Promise((_resolve, reject) => {
							read = reject;
						})
				);
				const reading = rejection(made.offer(ID));
				leave(made);
				read!(new Error('the store has closed'));
				await tick();
				expect(made.replies).to.be.empty;
				expect(made.errors).to.have.length(said);
				made.wallet.host.close();
				expect(await reading).to.equal('ERR_BEIGNET_LN_NOT_READY');
			}
		});
	});

	describe('the asks that wait for one read of the wallet', () => {
		it('are eight for each peer, and the peer is answered as before after it', async () => {
			let done!: () => void;
			const read = new Promise<void>((resolve) => (done = resolve));
			const held = issued('Held');
			const made = joined({ assets: [priced(held.assetId)] }, async () => {
				await read;
				return held;
			});
			const request = (n: number): Buffer =>
				Buffer.concat([
					Buffer.of(3),
					Buffer.alloc(16, n),
					held.assetId,
					Buffer.of(0)
				]);
			for (let n = 0; n < 1_000; n++) made.ask(request(n & 0xff));
			done();
			await tick();
			expect(made.replies).to.have.length(8);
			for (let n = 0; n < 20; n++) {
				made.ask(request(n));
				await tick();
			}
			expect(made.replies).to.have.length(28);
			expect(made.lookups).to.have.length(1);
		});
	});

	describe('the bounds of a read', () => {
		it('takes only the reply of the peer it asked, with the token of that read', async () => {
			const made = scripted();
			const reading = made.wallet.service.peerAssetOffer(OTHER, ID);
			const header = made.asked[0].subarray(0, 17);
			const other = Buffer.from(header);
			other[16] ^= 1;
			const reply = (of: Buffer, record: [number, Buffer]): Buffer =>
				Buffer.concat([of, stream([record])]);
			made.respond(reply(header, ASK_RECORD), W);
			made.respond(reply(other, ASK_RECORD));
			made.wallet.clock.now += 4n;
			made.respond(reply(header, BID_RECORD));
			made.respond(reply(header, ASK_RECORD));
			expect(await reading).to.deep.equal({
				assetId: ID,
				bid: BID,
				receivedAt: NOW + 4n
			});
		});

		it('allows eight at once and refuses the ninth, while the list is read as before', async () => {
			const made = scripted();
			const { service } = made.wallet;
			const reads = Array.from({ length: 8 }, () =>
				service.peerAssetOffer(OTHER, ID)
			);
			expect(await rejection(service.peerAssetOffer(OTHER, ID))).to.equal(
				'ERR_LIGHTNING_TOO_MANY_REQUESTS'
			);
			expect(made.asked).to.have.length(8);
			const listing = service.listPeerAssetIds(OTHER);
			made.respond(Buffer.concat([made.asked[8], ID]));
			expect(await listing).to.deep.equal([ID]);
			for (const request of made.asked.slice(0, 8))
				made.respond(request.subarray(0, 17));
			await Promise.all(reads);
			expect(await made.read(ID)).to.deep.equal({
				assetId: ID,
				receivedAt: NOW
			});
		});

		it('ends after five seconds with a primary that does not know the page', async () => {
			const made = scripted();
			mock.timers.enable({ apis: ['setTimeout'] });
			try {
				let ended: Error | undefined;
				const reading = made.wallet.service
					.peerAssetOffer(OTHER, ID)
					.catch((error: Error) => {
						ended = error;
					});
				mock.timers.tick(4_000);
				await tick();
				expect(ended).to.equal(undefined);
				mock.timers.tick(1_000);
				await reading;
				expect(ended!.message).to.equal(
					"ERR_BEIGNET_LN_TIMEOUT: the peer's asset offer page timed out"
				);
			} finally {
				mock.timers.reset();
			}
			// The late reply is nobody's, and the next read is its own.
			made.respond(made.asked[0].subarray(0, 17));
			expect(await made.read(ID, BID_RECORD)).to.deep.include({ bid: BID });
		});

		it('refuses a malformed peer or asset ID and a peer not connected before it sends, and ends when the service closes', async () => {
			const made = scripted();
			const { service } = made.wallet;
			for (const [peer, assetId] of [
				[P, ID],
				[OTHER.subarray(1), ID],
				[OTHER, hex(ID)],
				[OTHER, ID.subarray(1)],
				[OTHER, undefined]
			] as [Buffer, Buffer][])
				expect(await rejection(service.peerAssetOffer(peer, assetId))).to.be.a(
					'string'
				);
			made.wallet.node.peers = [];
			expect(await rejection(service.peerAssetOffer(OTHER, ID))).to.equal(
				'ERR_BEIGNET_LN_PEER_OFFLINE'
			);
			expect(made.asked).to.be.empty;
			made.wallet.node.peers = [{ pubkey: P, remoteInit: {} }];
			const waiting = rejection(service.peerAssetOffer(OTHER, ID));
			service.close();
			expect(await waiting).to.equal('ERR_BEIGNET_LN_NOT_READY');
			expect(await rejection(service.peerAssetOffer(OTHER, ID))).to.be.a(
				'string'
			);
			expect(made.asked).to.have.length(1);
		});
	});

	describe("the description in a policy's entry", () => {
		const refusal = (entry: PrimaryAssetPrice): string | undefined =>
			codeOf(() => primaryNodePrice({} as never, { assets: [entry] }));

		it('is refused when the asset ID does not commit to it', () => {
			const { genesis, meta } = DOLLAR;
			for (const [name, description] of [
				['another name', { genesis: { ...genesis, tag: 'USDT' }, meta }],
				['another metadata', { genesis, meta: reveal({ ticker: 'USDT' }) }],
				['no genesis', { meta }],
				['nothing', null],
				['no metadata of the kind', { genesis, meta: {} }]
			] as [string, AssetDescription][])
				expect(refusal(priced(ID, { description })), name).to.equal(INVALID);
			// A group key commits to no one genesis.
			expect(
				refusal(priced(ID, { asset: { groupKey: GROUP }, description: DOLLAR }))
			).to.equal(INVALID);
			// Its metadata may be left out, whether or not it has any.
			for (const description of [DOLLAR, { genesis }, undefined])
				expect(refusal(priced(ID, { description }))).to.equal(undefined);
		});

		it('withholds the offers of a replaced list until it is right', async () => {
			const policy: PrimaryPricePolicy = { assets: [priced(ID)] };
			const made = joined(policy);
			const other = issued('Other');
			policy.assets = [
				priced(other.assetId, { description: other }),
				priced(ID, { description: { genesis: other.genesis } })
			];
			// The asset beside the wrong one is withheld with it.
			for (const assetId of [ID, other.assetId])
				expect(await made.offer(assetId)).to.deep.equal({
					assetId,
					receivedAt: NOW
				});
			expect(await made.wallet.service.listPeerAssetIds(OTHER)).to.be.empty;
			expect(codes(made.errors)).to.deep.equal([INVALID]);
			policy.assets = [priced(ID, { description: DOLLAR })];
			expect(await made.offer(ID)).to.include(DESCRIBED);
		});
	});
});
