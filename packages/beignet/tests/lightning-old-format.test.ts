import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { createHash } from 'crypto';
import {
	encoding,
	keys,
	lightning,
	mssmt,
	proof,
	tapchannelmsg,
	tapfreighter,
	vm,
	type tapgarden,
	type TapError
} from 'doberge';
import {
	now,
	pid,
	publishFunding,
	setup
} from '../../../tests/unit/funding_wallet_fixture';
import * as entry from '../src/lightning';
import {
	decodeAssetFunding,
	encodeAssetFunding,
	p2trKey
} from '../src/lightning-channel';
import { confirmAssetFunding } from '../src/lightning-funding-proof';
import { AssetRecoveryService } from '../src/lightning-recovery-service';
import {
	fakeBackend,
	fakeChannel,
	fakeNode,
	fakeWallet,
	FUNDED,
	FUNDED_AMOUNT,
	FUNDED_ASSET,
	innards,
	KEY,
	nodeOn,
	payable,
	quotingPeer,
	routesThrough,
	startedService,
	withAssetEngine,
	type FakeChannel,
	type FakePeer,
	type Started
} from './lightning-fakes';
import { profileChannelWith } from './lightning-profile-fixture';
import { statesClose } from './lightning-close-service-fixture';

const { V0, V1 } = mssmt.BranchVersion;
const E = entry.BeignetLightningErrorCode;
const PEER = KEY.toString('hex');
const ASSET = { assetId: FUNDED_ASSET };
const ID = Buffer.alloc(32, 0x43);
/** What the wallet and its host are made with on regtest for the newer format. */
const NEWER: Parameters<typeof startedService>[2] = {
	splitTreeActivationHeight: 1
};
const pub = (n: number): Buffer =>
	Buffer.from(keys.ecc.pointFromScalar(Buffer.alloc(32, n), true)!);
const features = (...bytes: number[]): Map<bigint, Buffer> =>
	new Map([[lightning.AUXILIARY_FEATURES_RECORD, Buffer.from(bytes)]]);
/** What Taproot Assets nodes signal: bits 1, 2, 4 and 11, and 1, 2, 4, 7, 9 and 10. */
const TAPD_089 = features(0, 2, 0x08, 0x16);
const TAPD_092 = features(0, 2, 0x06, 0x96);

/**
 * A wallet that makes the newer transition proof format, and the channels
 * it opened before it did: what it opens, what it tells a peer, and what is
 * left of a channel of the older format.
 */
describe('the Lightning entry where the wallet makes the newer proof format', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	const peer = (records?: Map<bigint, Buffer>): FakePeer => ({
		pubkey: PEER,
		remoteInit: {},
		...(records ? { records } : {})
	});
	const started = (
		records: Map<bigint, Buffer> = lightning.nativeAssetFeatures(V1),
		made = NEWER
	): Started => startedService([peer(records)], {}, made);
	/** A refusal as a host reads it: its code, its reason and its text. */
	const refused = async (
		run: () => unknown
	): Promise<{ code: string; reason: unknown; text: string } | undefined> => {
		try {
			await run();
		} catch (error) {
			const { code, details, message } = error as TapError;
			return { code, reason: details?.reason, text: message };
		}
		return undefined;
	};
	const coded = async (run: () => unknown): Promise<string | undefined> =>
		(await refused(run))?.code;

	const open = (made: Started): Promise<unknown> =>
		made.service.openChannel({
			pendingChannelId: ID,
			peer: KEY,
			assets: [{ assetId: FUNDED_ASSET, amount: 10n }],
			fundingSatoshis: 100_000n,
			feeRate: 2
		});
	/** The service's answer to an open the peer begins. */
	const incoming = (made: Started): Promise<Record<string, unknown>> => {
		const service = made.service as unknown as {
			prepareDestination: () => Promise<void>;
			options: { acceptIncoming?: () => boolean };
		};
		// What the funding needs of the wallet is not this test's.
		service.prepareDestination = async (): Promise<void> => undefined;
		service.options.acceptIncoming = (): boolean => true;
		return (
			innards(made.service).funding as {
				options: {
					acceptIncoming(proposal: unknown): Promise<Record<string, unknown>>;
				};
			}
		).options.acceptIncoming({
			peer: KEY,
			pendingChannelId: ID,
			expiresAt: 5_000n,
			assets: [{ assetId: FUNDED_ASSET, amount: 5n }],
			inputProofs: [],
			outputs: []
		});
	};

	it('says so to every peer, and opens a channel in it with one that makes it too', async () => {
		const made = started();
		expect(
			made.host.attachment.auxiliaryChannels.initCustomRecords
		).to.deep.equal(lightning.nativeAssetFeatures(V1));
		expect(made.service.peerSupports(KEY)).to.equal(true);
		expect(await incoming(made)).to.include({ splitTree: V1 });
		// The terms this side proposes.
		let terms: { splitTree?: unknown } | undefined;
		innards(made.service).fundingWallet.prepare = async (request: {
			terms: typeof terms;
		}): Promise<never> => {
			terms = request.terms;
			throw new Error('far enough');
		};
		expect((await refused(() => open(made)))?.text).to.contain('far enough');
		expect(terms?.splitTree).to.equal(V1);
		// Without the option a regtest wallet does what it did.
		const before = started(lightning.nativeAssetFeatures(V0), {});
		expect(
			before.host.attachment.auxiliaryChannels.initCustomRecords
		).to.deep.equal(features(0, 1, 0x68));
		expect(before.service.peerSupports(KEY)).to.equal(true);
		expect(await incoming(before)).to.include({ splitTree: V0 });
	});

	it('refuses an open of either side, before any money moves, with a peer that does not make it, with one that requires what is not supported yet, and by a wallet that does not make it itself', async () => {
		for (const [records, made, code, says, word] of [
			[
				lightning.nativeAssetFeatures(V0),
				NEWER,
				E.PeerUnsupported,
				'update the other side',
				'peer-outdated'
			],
			[
				TAPD_089,
				{ ...NEWER, assumeNegotiatedChannelConfig: (): boolean => true },
				E.PeerUnsupported,
				'0.8.9',
				'peer-requires-proofs'
			],
			[TAPD_092, NEWER, E.PeerUnsupported, '0.8.9', 'peer-requires-proofs'],
			[
				lightning.nativeAssetFeatures(V1),
				{},
				E.ModeUnavailable,
				'splitTreeActivationHeight',
				undefined
			]
		] as const) {
			const offered = started(records, made);
			const refusal = offered.service.peerRefusal(KEY);
			expect(refusal?.code).to.equal(code);
			expect(refusal?.reason).to.contain(says);
			expect(refusal?.reasonCode).to.equal(word);
			expect(offered.service.peerSupports(KEY)).to.equal(false);
			const rows = new Map(offered.backend.rows);
			expect(await coded(() => open(offered))).to.equal(code);
			// The peer is told no, so that it ends its open, and the host why.
			const told = offered.errors.length;
			expect((await incoming(offered)).refused).to.contain(says);
			const [error, ...more] = offered.errors.slice(told) as TapError[];
			expect(more).to.deep.equal([]);
			expect(error.code).to.equal(code);
			expect(error.details?.reasonCode).to.equal(word);
			expect(offered.service.channels()).to.deep.equal([]);
			expect(offered.backend.rows).to.deep.equal(rows);
		}
		// On regtest without the option a peer that requires the proofs is
		// taken as it was: it is the newer format this side does not make.
		expect(
			started(features(0, 1, 0x56), {}).service.peerSupports(KEY)
		).to.equal(true);
	});

	const host = (
		more: Partial<entry.AssetLightningHostOptions> = {}
	): entry.AssetLightningHost =>
		entry.createAssetLightningHost({
			store: entry.lightningStore(fakeBackend(), 'tap/ln/'),
			hrp: 'taprt',
			allowLegacyHtlcSignatures: (): boolean => true,
			...more
		});
	const start = (
		made: entry.AssetLightningHost,
		splitTree: mssmt.BranchVersion,
		network = fakeWallet().network
	): entry.AssetLightningService =>
		made.start(
			{ ...fakeWallet(splitTree), network },
			{
				fetchProvenance: async (): Promise<never> => {
					throw new Error('not reached in this test');
				}
			}
		);
	const dualFunding = {
		contribution: (): bigint => 50_000n,
		selectContribution: async (): Promise<never> => {
			throw new Error('not reached in this test');
		}
	} as never;

	it('is made with the activation height of its wallet, which a network of its own gives, jointly funded channels included', async () => {
		const same = 'must be made with the same splitTreeActivationHeight';
		for (const [made, tree, network] of [
			[host(), V0, 'regtest'],
			[host(NEWER), V1, 'regtest'],
			[host({ hrp: 'tapbc' }), V1, 'mainnet'],
			[host({ hrp: 'taptb' }), V1, 'signet']
		] as const) {
			made.attachment.bind(nodeOn(network, [peer()]));
			const other = await refused(() =>
				start(made, tree === V1 ? V0 : V1, network)
			);
			expect(other?.code).to.equal(E.Invalid);
			expect(other?.text).to.contain(same);
			expect(made.service()).to.equal(undefined);
			start(made, tree, network).close();
		}
		// The engine that the package is pinned to has no such channels.
		const undo = statesClose();
		try {
			const joint = host({ ...NEWER, dualFunding });
			joint.attachment.bind(fakeNode([peer()]));
			expect(await coded(() => start(joint, V0))).to.equal(E.Invalid);
			start(joint, V1).close();
		} finally {
			undo();
		}
	});

	it('starts with jointly funded channels on a regtest wallet only, whatever its host was made for', async () => {
		const undo = statesClose();
		try {
			const joint = host({ ...NEWER, dualFunding });
			joint.attachment.bind(fakeNode([peer()]));
			for (const network of ['mainnet', 'testnet3', 'signet'] as const) {
				expect(await refused(() => start(joint, V1, network))).to.deep.equal({
					code: E.Unsupported,
					reason: undefined,
					text: `${E.Unsupported}: Dual funding requires the dualFunding:v1 engine surface, and a network on which such channels run`
				});
				expect(joint.service()).to.equal(undefined);
			}
			start(joint, V1).close();
		} finally {
			undo();
		}
	});

	it('ends an open that was accepted before this wallet made it, on either side, and says that it can be opened again', async () => {
		for (const [tree, ends, initiator] of [
			[V0, true, true],
			[V0, true, false],
			[V1, false, true],
			[V1, false, false]
		] as const) {
			const made = started();
			const failed: string[] = [];
			const negotiated: unknown[] = [];
			const { funding } = innards(made.service);
			const root = Buffer.alloc(32, 5);
			const flow = {
				terms: { peer: KEY, pendingChannelId: ID, splitTree: tree, assets: [] },
				initiator,
				phase: 'accepted',
				fundingRoot: root
			};
			funding.get = (): unknown => flow;
			funding.failNegotiation = async (
				_id: Buffer,
				reason: string
			): Promise<void> => {
				failed.push(reason);
			};
			funding.markNegotiated = async (
				_id: Buffer,
				data: unknown
			): Promise<number> => negotiated.push(data);
			const channel = fakeChannel(1, PEER, 'SENT_OPEN');
			const outcome = await refused(() =>
				made.host.attachment.auxiliaryChannels.beforeAccept!(
					{
						getFullState: () => ({
							...channel.state,
							temporaryChannelId: ID
						}),
						getFundingPubkeys: () => ({ local: KEY, remote: KEY })
					} as never,
					PEER
				)
			);
			expect(outcome?.code).to.equal(ends ? E.Funding : undefined);
			expect(failed).to.have.length(ends ? 1 : 0);
			expect(negotiated).to.have.length(ends ? 0 : 1);
			expect(
				[...made.backend.rows].filter(([key]) => key.includes('/because/'))
			).to.deep.equal(
				ends
					? [
							[
								`tap/ln/tap/channel/v1/because/${ID.toString('hex')}`,
								JSON.stringify('FUNDING_FAILED')
							]
						]
					: []
			);
			if (ends) expect(outcome?.text).to.contain('open the channel again');
		}
	});

	it('stores what a channel was opened with under a version of its own, which an older library does not read, and an older channel as it was', () => {
		const stored = (splitTree?: mssmt.BranchVersion): Buffer =>
			fakeChannel(1, PEER, 'NORMAL', 5n, { splitTree }).info.channelData;
		const read = (bytes: Buffer): Record<string, unknown> =>
			JSON.parse(bytes.toString('utf8'));
		const { version, ...rest } = read(stored(V1));
		expect(version).to.equal(2);
		// Nothing else tells the two apart.
		expect(read(stored(V0))).to.deep.equal({ version: 1, ...rest });
		expect(decodeAssetFunding(stored(V1)).splitTree).to.equal(V1);
		expect(decodeAssetFunding(stored(V0)).splitTree).to.equal(V0);
		for (const other of [0, 3, '1', undefined])
			expect(() =>
				decodeAssetFunding(
					Buffer.from(JSON.stringify({ ...rest, version: other }))
				)
			).to.throw('Invalid asset funding data');
	});

	it('quotes no funding from units that no upgraded peer takes, nor from what shares an output with them', async () => {
		const made = started();
		const OTHER = Buffer.alloc(32, 9);
		const put = (
			amount: string,
			output: string,
			more: Partial<tapgarden.OwnedAssetRecord> = {}
		): Promise<void> =>
			made.wallet.stores.assets.putAsset({
				assetId: FUNDED_ASSET.toString('hex'),
				scriptKey: `02${amount.padStart(64, '0')}`,
				anchorOutPoint: `${output.repeat(32)}:0`,
				amount,
				type: FUNDED.asset.genesis.type,
				spent: false,
				watchOnly: false,
				...more
			} as tapgarden.OwnedAssetRecord);
		await put('50', '01');
		await put('70', '02', { refused: 'old-format' });
		await put('30', '03', { refused: 'old-format' });
		await put('20', '03', { assetId: OTHER.toString('hex') });
		const quote = (
			amount: bigint,
			assetId = FUNDED_ASSET
		): Promise<string | undefined> =>
			coded(() =>
				made.service.quoteFunding({
					assets: [{ assetId, amount }],
					fundingSatoshis: 100_000n,
					feeRate: 2
				})
			);
		expect(await quote(50n)).to.equal(undefined);
		expect(await quote(51n)).to.equal('ERR_BEIGNET_FUNDING');
		expect(await quote(1n, OTHER)).to.equal('ERR_BEIGNET_FUNDING');
	});

	describe('with a channel of the older one', () => {
		const older = (units = 50n, seed = 1, state = 'NORMAL'): FakeChannel =>
			fakeChannel(seed, PEER, state, units);
		const newer = (units = 50n, seed = 2): FakeChannel =>
			fakeChannel(seed, PEER, 'NORMAL', units, { splitTree: V1 });

		it('lists it as such, and counts its units in no limit', () => {
			const made = started();
			made.node.channels.push(older());
			expect(made.service.channels()[0]).to.include({
				oldFormat: true,
				state: 'NORMAL',
				localAssetBalance: 50n,
				remoteAssetBalance: FUNDED_AMOUNT - 50n
			});
			expect(made.service.paymentLimits()).to.deep.equal([]);
			made.node.channels.push(newer(7n));
			expect(made.service.channels()[1]).to.not.have.property('oldFormat');
			const [limit, ...rest] = made.service.paymentLimits();
			expect(rest).to.deep.equal([]);
			expect(limit).to.include({
				maxSend: 7n,
				maxReceive: FUNDED_AMOUNT - 7n,
				pendingSend: 0n,
				pendingReceive: 0n
			});
			// The same channel, for a wallet that makes the older format.
			const before = started(undefined, {});
			before.node.channels.push(older());
			expect(before.service.channels()[0]).to.not.have.property('oldFormat');
			expect(before.service.paymentLimits()[0].maxSend).to.equal(50n);
		});

		it('says when its funding is refused itself, so that no close gives its units back', () => {
			const HEIGHT = 1_000;
			const root = Buffer.alloc(32, 6);
			for (const [phase, blockHeight, split, word] of [
				['active', HEIGHT, true, 'old-format'],
				['active', HEIGHT - 1, true, undefined],
				// All of an issuance in the channel: nothing was split for it.
				['active', HEIGHT, false, undefined],
				// A proof with no block yet says nothing of where it will be.
				['broadcast', 0, true, undefined]
			] as const)
				for (const tree of [V0, V1]) {
					const made = started();
					const channel = tree === V0 ? older() : newer();
					made.node.channels.push(channel);
					made.wallet.freighter.verifierContext = (): never =>
						({ splitTreeActivationHeight: HEIGHT }) as never;
					const asset = {
						...FUNDED.asset,
						prevWitnesses: [],
						splitCommitmentRoot: undefined
					};
					const flow = {
						terms: {
							peer: KEY,
							pendingChannelId: channel.info.temporaryChannelId,
							assets: []
						},
						initiator: true,
						phase,
						fundingOutputs: [
							{
								proof: {
									...FUNDED,
									blockHeight,
									asset: split
										? { ...asset, splitCommitmentRoot: { hash: root, sum: 1n } }
										: asset
								}
							}
						]
					};
					innards(made.service).funding.list = (): unknown[] => [flow];
					const [view] = made.service.channels();
					expect(view.oldFormat).to.equal(tree === V0 ? true : undefined);
					expect(view.refused).to.equal(tree === V0 ? word : undefined);
				}
		});

		it('sends and invoices nothing over it, says why, and uses a channel of the newer one beside it', async () => {
			const made = started();
			const asked = quotingPeer(made);
			const old = older();
			made.node.channels.push(old);
			const paying = payable(made);
			const { payments } = innards(made.service) as unknown as {
				payments: { matches(info: unknown, asset: unknown): boolean };
			};
			// What a price, a forward and a plan ask of a channel.
			expect(payments.matches(old.info, ASSET)).to.equal(false);
			const quoted = (channelId?: Buffer): Promise<unknown> =>
				made.service.quotePayment({
					invoice: paying.invoice,
					asset: ASSET,
					...(channelId ? { channelId } : {})
				});
			const invoiced = (): Promise<unknown> =>
				made.service.quoteInvoice({ asset: ASSET, amount: 10n });
			for (const run of [
				(): Promise<unknown> => quoted(),
				(): Promise<unknown> => quoted(old.info.channelId),
				// With a quote from before the update.
				(): Promise<unknown> => paying.pay(),
				invoiced
			]) {
				const refusal = await refused(run);
				expect(refusal?.code, run.toString()).to.equal(E.OldChannel);
				expect(refusal?.text).to.contain('close it together');
			}
			expect(asked).to.deep.equal([]);
			expect(made.node.sends).to.deep.equal([]);
			expect(made.service.channels()[0]).to.include({ reserved: 0n });
			expect(entry.ASSET_PAYMENT_REFUSALS).to.include(E.OldChannel);
			// An asset it does not hold is not refused for it.
			const other = { assetId: Buffer.alloc(32, 9) };
			expect(
				await coded(() =>
					made.service.quoteInvoice({ asset: other, amount: 10n })
				)
			).to.equal(E.InsufficientInbound);

			const fresh = newer();
			made.node.channels.push(fresh);
			expect(payments.matches(fresh.info, ASSET)).to.equal(true);
			expect(await coded(() => quoted(old.info.channelId))).to.equal(
				E.OldChannel
			);
			const quote = (await quoted()) as { quoteId: Buffer };
			await made.service.payInvoice({
				quoteId: quote.quoteId,
				maxAssetAmount: 25n
			});
			expect(made.node.sends).to.have.length(1);
			const { assetPayment } = made.node.sends[0][8] as {
				assetPayment: { channelId: Buffer };
			};
			expect(assetPayment.channelId.equals(fresh.info.channelId)).to.equal(
				true
			);
			await invoiced();
			expect(asked).to.have.length(2);
		});

		it('is the same for a jointly funded one: it is listed as such, and carries no payment', async () => {
			const jointly = (
				made: Started,
				splitTree: mssmt.BranchVersion,
				seed = 0x77
			): FakeChannel =>
				profileChannelWith(made, {
					seed,
					assets: [{ assetId: FUNDED_ASSET, local: 40n, peer: 60n }],
					splitTree
				});
			const made = started();
			const asked = quotingPeer(made);
			const old = jointly(made, V0);
			const paying = payable(made);
			expect(made.service.channels()).to.have.length(1);
			expect(made.service.channels()[0]).to.include({
				kind: 'profile',
				oldFormat: true,
				localAssetBalance: 40n,
				remoteAssetBalance: 60n
			});
			expect(made.service.paymentLimits()).to.deep.equal([]);
			const quoted = (channelId?: Buffer): Promise<unknown> =>
				made.service.quotePayment({
					invoice: paying.invoice,
					asset: ASSET,
					...(channelId ? { channelId } : {})
				});
			const invoiced = (): Promise<unknown> =>
				made.service.quoteInvoice({ asset: ASSET, amount: 10n });
			for (const run of [
				(): Promise<unknown> => quoted(),
				(): Promise<unknown> => quoted(old.info.channelId),
				invoiced
			])
				expect(await coded(run), run.toString()).to.equal(E.OldChannel);
			expect(asked).to.deep.equal([]);
			expect(made.node.sends).to.deep.equal([]);

			// One of the newer format beside it is used, and named by itself.
			const fresh = jointly(made, V1, 0x78);
			const [view] = made.service.channels();
			expect(view.channelId).to.deep.equal(fresh.info.channelId);
			expect(view).to.not.have.property('oldFormat');
			expect(made.service.paymentLimits()[0]).to.include({ maxSend: 40n });
			await quoted();
			await invoiced();
			expect(asked).to.have.length(2);
			expect(await coded(() => quoted(old.info.channelId))).to.equal(
				E.OldChannel
			);

			// The same channel, for a wallet that makes the older format.
			const before = started(undefined, {});
			jointly(before, V0);
			expect(before.service.channels()[0]).to.not.have.property('oldFormat');
			expect(before.service.paymentLimits()[0]).to.include({ maxSend: 40n });
		});

		it('sends no part of a payment that was quoted over it before', async () => {
			const made = started();
			quotingPeer(made);
			routesThrough(made);
			const channels = [newer(20n, 1), newer(20n, 2)];
			made.node.channels.push(...channels);
			const { Feature, FeatureFlags } = native.features;
			const featureBits = FeatureFlags.empty();
			featureBits.setCompulsory(Feature.TLV_ONION);
			featureBits.setCompulsory(Feature.PAYMENT_SECRET);
			featureBits.setOptional(Feature.BASIC_MPP);
			const invoice = native.invoice.encode({
				network: native.invoice.Network.REGTEST,
				amountMsat: 30_000n,
				timestamp: Number(made.clock.now),
				paymentHash: createHash('sha256').update('parts').digest(),
				paymentSecret: Buffer.alloc(32, 7),
				description: 'paid in parts',
				expiry: 3600,
				minFinalCltvExpiry: 18,
				featureBits,
				privateKey: Buffer.alloc(32, 2)
			});
			const quote = (await made.service.quotePayment({
				invoice,
				asset: ASSET
			})) as { quoteId: Buffer; assetAmount: bigint; channelIds?: Buffer[] };
			expect(quote.channelIds).to.have.length(2);
			channels[1].info.channelData = older().info.channelData;
			expect(
				await coded(() =>
					made.service.payInvoice({
						quoteId: quote.quoteId,
						maxAssetAmount: quote.assetAmount
					})
				)
			).to.equal(E.OldChannel);
			expect(made.node.sends).to.deep.equal([]);
		});

		it('is not named for a channel of it that closes: that one carries nothing anyway', async () => {
			const made = started();
			made.node.channels.push(older(50n, 1, 'SHUTTING_DOWN'));
			expect(
				await coded(() =>
					made.service.quoteInvoice({ asset: ASSET, amount: 10n })
				)
			).to.equal(E.InsufficientInbound);
		});

		it('asks the engine to close it together once the peer makes the newer one, and not before, and by force at any time', async () => {
			for (const [records, code, reason] of [
				[lightning.nativeAssetFeatures(V1), undefined, undefined],
				[lightning.nativeAssetFeatures(V0), E.Close, 'peer-outdated'],
				[new Map<bigint, Buffer>(), E.Close, 'peer-outdated']
			] as const) {
				const made = started(records);
				const channel = older();
				made.node.channels.push(channel);
				const { channelId } = channel.info;
				const outcome = await refused(() =>
					made.service.closeChannel({ channelId })
				);
				expect(outcome?.code).to.equal(code);
				expect(outcome?.reason).to.equal(reason);
				if (code) expect(outcome?.text).to.contain('update the other side');
				expect(made.node.closed.map(([how]) => how)).to.deep.equal(
					code ? [] : ['close']
				);
				await made.service.closeChannel({ channelId, force: true });
				const [how, , script] = made.node.closed.at(-1)! as [
					string,
					Buffer,
					Buffer
				];
				expect(how).to.equal('force');
				expect(
					script.equals(
						p2trKey(
							decodeAssetFunding(channel.info.channelData).destination
								.btcInternalKey
						)
					)
				).to.equal(true);
			}
			// Away, a peer says nothing of what it makes.
			const away = startedService([], {}, NEWER);
			const [old, whole, fresh] = [older(), older(FUNDED_AMOUNT, 3), newer()];
			away.node.channels.push(old, whole, fresh);
			expect(
				await coded(() =>
					away.service.closeChannel({ channelId: old.info.channelId })
				)
			).to.equal(E.PeerOffline);
			expect(away.node.closed).to.deep.equal([]);
			// Units on one side alone, and the newer format, need no word of it.
			await away.service.closeChannel({ channelId: whole.info.channelId });
			await away.service.closeChannel({ channelId: fresh.info.channelId });
			expect(away.node.closed).to.have.length(2);
		});

		it('takes no part in the close an outdated peer asks for, and tells the host why, once', async () => {
			const heard: unknown[] = [];
			const made = started(lightning.nativeAssetFeatures(V0), {
				...NEWER,
				onError: (error): number => heard.push(error)
			});
			const channel = older();
			made.node.channels.push(channel);
			const { provider } = made.host.attachment.auxiliaryChannels;
			const theirs = {
				scriptPubkey: p2trKey(pub(5)),
				customRecords: new Map(
					encoding
						.decodeTlvStream(
							tapchannelmsg.encodeAuxShutdownMsg({
								btcInternalKey: pub(5),
								assetInternalKey: pub(6),
								scriptKeys: new Map([[FUNDED_ASSET.toString('hex'), pub(7)]])
							})
						)
						.map(({ type, value }) => [type, value])
				)
			};
			// The engine asks for each connection the peer sends it on.
			for (let i = 0; i < 2; i++) {
				const refusal = await refused(() =>
					provider.verifyShutdown(channel.state as never, theirs)
				);
				expect(refusal?.code).to.equal(E.Close);
				expect(refusal?.reason).to.equal('peer-outdated');
			}
			expect(heard).to.have.length(1);
			expect((heard[0] as TapError).details).to.deep.equal({
				reason: 'peer-outdated',
				permanent: false,
				channelId: channel.info.channelId.toString('hex')
			});
			expect(made.service.channels()[0].state).to.equal('NORMAL');
		});
	});
});

/**
 * An open of an earlier version of this wallet, with its real funding wallet
 * and controller, under a service that makes the newer format: the peer has
 * committed to it, and its funding transaction is signed.
 */
describe('a signed funding of an earlier version', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	const COIN = { hash: Buffer.alloc(32, 0x77), index: 3 };
	const spends = (at: typeof COIN): proof.MsgTx['txIn'][number] => ({
		prevOut: at,
		signatureScript: Buffer.alloc(0),
		witness: [],
		sequence: 0xfffffffd
	});
	/** `out` is where the transaction is, `below` how far the height is off. */
	const stored = async (
		out: 'mempool' | 'never' | 'left',
		below = 0
	): Promise<{
		made: Started;
		sent: proof.MsgTx[];
		/** What holds the wallet's units, each once. */
		holders(): Promise<(string | undefined)[]>;
		mine(tx: proof.MsgTx): Promise<void>;
	}> => {
		const env = await setup();
		const { wallet, controller } = env;
		// The Bitcoin wallet adds a coin of its own, which can be taken back.
		const fund = wallet.fundTransfer.bind(wallet);
		wallet.fundTransfer = async (
			template,
			...rest
		): ReturnType<typeof fund> => {
			template.tx.txIn.push(spends(COIN));
			return fund(template, ...rest);
		};
		const { broadcast } = wallet;
		if (out === 'never')
			wallet.broadcast = async (): Promise<void> => {
				throw new Error('the server is away');
			};
		const funding = new lightning.FundingWallet(env.cfg as never);
		await publishFunding(env).catch((error: Error) =>
			expect(error.message).to.equal('the server is away')
		);
		wallet.broadcast = broadcast;
		if (out === 'left') wallet.broadcasts.pop();
		expect(controller.get(pid).phase).to.equal(
			out === 'never' ? 'broadcasting' : 'broadcast'
		);
		const signed = funding.get(pid).signedAnchor!;

		const made = startedService(
			[{ pubkey: PEER, remoteInit: {} }],
			{ confirmationDepth: 2 },
			NEWER
		);
		const { chain, stores } = env.cfg;
		const splitTreeActivationHeight = (await chain.currentHeight()) + 1 + below;
		const sent: proof.MsgTx[] = [];
		Object.assign(made.wallet, { stores, lock: env.cfg.lock });
		Object.assign(made.wallet.freighter, {
			verifierContext: () => ({ splitTreeActivationHeight }),
			reconcile: async (): Promise<unknown[]> => []
		});
		Object.assign(made.wallet.anchor, {
			broadcast: async (tx: proof.MsgTx): Promise<void> => {
				sent.push(tx);
				await wallet.broadcast(tx);
			},
			reclaimFunding: async (): Promise<unknown> => ({
				transaction: {
					version: 2,
					txIn: [spends(COIN)],
					txOut: [{ value: 9_000n, pkScript: p2trKey(pub(6)) }],
					lockTime: 0
				},
				fee: 200n
			})
		});
		Object.assign(made.wallet.chain, {
			currentHeight: () => chain.currentHeight(),
			isAnchorUnspent: chain.isAnchorUnspent.bind(chain),
			spender: async (at: typeof COIN): Promise<unknown> => {
				const transaction = wallet.broadcasts.find((tx) =>
					tx.txIn.some(
						({ prevOut }) =>
							prevOut.index === at.index && prevOut.hash.equals(at.hash)
					)
				);
				return (
					transaction && {
						transaction,
						height: await chain
							.txBlockHeight(proof.txid(transaction))
							.catch(() => 0)
					}
				);
			}
		});
		Object.assign(made.service, {
			funding: controller,
			fundingWallet: funding,
			// The wait for its block is not this test's.
			confirmChannel: async (): Promise<void> => undefined
		});
		const channel = fakeChannel(1, PEER, 'AWAITING_FUNDING_CONFIRMED');
		Object.assign(channel.state, {
			temporaryChannelId: pid,
			fundingTxid: proof.txid(signed),
			remoteCommitmentSignature: Buffer.alloc(64, 1)
		});
		channel.info.temporaryChannelId = pid;
		made.node.channels.push(channel);
		return {
			made,
			sent,
			holders: async () => [
				...new Set(
					(await stores.assets.listAssets())
						.filter((a) => !a.spent && !a.watchOnly)
						.map((a) => a.reservedBy)
				)
			],
			mine: async (tx): Promise<void> => {
				await chain.waitForConfirmation(tx, 2);
			}
		};
	};
	const outcome = async (run: Promise<unknown>): Promise<string> =>
		run.then(
			() => 'published',
			(error: TapError) => error.code ?? error.message
		);

	for (const out of ['never', 'left'] as const)
		it(`is not published where it is not out (${out}), and its units are free once its inputs are taken back`, async () => {
			const { made, sent, holders, mine } = await stored(out);
			const { service, errors } = made;
			for (let i = 0; i < 2; i++) {
				await service.resume();
				expect(await outcome(service.rebroadcastFunding(pid))).to.equal(
					vm.VmErrorCode.SplitTreeV1Required
				);
			}
			await made.node.hooks!.onFundingSigned!({
				channelId: made.node.channels[0].info.channelId
			} as never);
			expect(sent).to.have.length(0);
			// Said once, with what to do.
			expect(
				errors.filter((error) => /take its inputs back/.test(String(error)))
			).to.have.length(1);
			expect(service.channels()[0]).to.deep.include({
				oldFormat: true,
				signed: true
			});

			const { transaction } = await service.reclaimFundingInputs({
				pendingChannelId: pid,
				feeRate: 9
			});
			expect(sent.map(proof.txid)).to.deep.equal([proof.txid(transaction)]);
			const [held] = await holders();
			expect(held).to.equal('funding:' + pid.toString('hex'));
			await mine(transaction);
			await service.resume();
			expect(await holders()).to.deep.equal([undefined]);
			expect(service.channels()[0].phase).to.equal('failed');
		});

	it('is published again below the height, as before', async () => {
		const { made, sent } = await stored('left', 1);
		expect(await outcome(made.service.rebroadcastFunding(pid))).to.equal(
			'published'
		);
		expect(sent).to.have.length(1);
	});

	it('is followed where it is out, and not published again', async () => {
		const { made, sent } = await stored('mempool');
		expect(await outcome(made.service.rebroadcastFunding(pid))).to.equal(
			'published'
		);
		await made.service.resume();
		expect(sent).to.have.length(0);
		expect(made.errors).to.deep.equal([]);
	});

	it('is left as it is while the server does not answer', async () => {
		const { made, sent } = await stored('left');
		made.wallet.chain.isAnchorUnspent = async (): Promise<boolean> => {
			throw new Error('the server is gone');
		};
		expect(await outcome(made.service.rebroadcastFunding(pid))).to.equal(
			'the server is gone'
		);
		expect(sent).to.have.length(0);
	});
});

describe('a funding published in the older proof format, which confirms once a network requires the newer one', () => {
	for (const initiator of [true, false])
		for (const [name, below, refused] of [
			['at the height', 0, 'old-format'],
			['one block below it', 1, undefined]
		] as const)
			it(`makes the channel of the side that ${initiator ? 'funded' : 'accepted'} it ${name}, with its units ${refused ? 'marked' : 'as ever'}`, async () => {
				const env = await setup();
				await publishFunding(env);
				const splitTreeActivationHeight =
					(await env.cfg.chain.currentHeight()) + 1 + below;
				const freighter = new tapfreighter.Freighter({
					...env.cfg,
					stores: tapfreighter.memoryFreighterStores(),
					activationHeight: 1,
					splitTreeActivationHeight
				} as unknown as tapfreighter.FreighterConfig);
				const verification = {
					...env.receiverVerification,
					context: freighter.verifierContext()
				} as unknown as lightning.FundingVerification;
				Object.assign(env.receiverVerification, verification);
				env.restartReceiver();
				const controller = initiator
					? new lightning.FundingController({
							store: env.cfg.stateStore,
							now: (): bigint => now,
							verification,
							transport: {
								subscribe: (): (() => void) => (): void => undefined,
								send: async (): Promise<void> => undefined
							}
						})
					: (env.receiver as unknown as lightning.FundingController);
				// The engine's channel, funded with what the two agreed on.
				const { state } = fakeChannel(1, PEER, 'NORMAL');
				const auxiliary = state.auxiliaryState as { channelData: Buffer };
				const data = decodeAssetFunding(auxiliary.channelData);
				data.channel.fundedAssets = controller.get(pid).fundingOutputs;
				auxiliary.channelData = encodeAssetFunding(data);
				const recovery = new AssetRecoveryService({
					node: {
						getRawChannel: () => ({ getFullState: () => state }),
						getChannelMonitorState: (): undefined => undefined,
						listChannels: (): [] => []
					} as never,
					chain: env.cfg.chain as unknown as tapfreighter.TransferChain,
					freighter,
					stores: env.cfg.stores as never,
					store: new lightning.MemoryLightningStore(),
					verifier: freighter.verifierContext(),
					resolveOwnership: async (): Promise<undefined> => undefined
				});
				await confirmAssetFunding({
					chain: env.cfg.chain as unknown as tapfreighter.TransferChain,
					verification,
					controller,
					pendingChannelId: pid,
					channelId: ID,
					freighter,
					recovery
				});
				expect(controller.get(pid).phase).to.equal('active');
				expect(recovery.fundingHistories(ID)).to.have.length(1);
				const [record, ...rest] = await freighter.listAssets();
				expect(rest).to.deep.equal([]);
				expect(record).to.include({ amount: '750', watchOnly: true });
				expect(record.refused).to.equal(refused);
			});
});
