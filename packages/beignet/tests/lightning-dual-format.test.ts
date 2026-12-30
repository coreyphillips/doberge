import { expect } from 'chai';
import { lightning, mssmt, type TapError } from 'doberge';
import { BeignetLightningErrorCode as E } from '../src/lightning';
import {
	FORMAT_TEXTS,
	treeOfVersion,
	versionOfTree,
	type FormatVersion
} from '../src/lightning-dual-format';
import type {
	IAssetCloseContext,
	IAuxiliaryDualFunding
} from '../src/lightning-engine';
import type { WalletSpliceContext } from '../src/lightning-dual-splice';
import {
	closeService,
	statesClose,
	type CloseService
} from './lightning-close-service-fixture';
import { fakeProfileChannel, KEY, withAssetEngine } from './lightning-fakes';
import { profileStore } from './lightning-profile-fixture';

/*
 * The transition proof format of a jointly funded channel, over a host as an
 * app makes one: the two sides agree on it before anything is chosen,
 * reserved or signed, and the one that has to be updated is named.
 */

const { V0, V1 } = mssmt.BranchVersion;
const PEER = KEY.toString('hex');
const CHANNEL = Buffer.alloc(32, 0x77);
const ASSET = Buffer.alloc(32, 0xa5);

/** What each way to differ is refused with, by what this side and its peer make. */
const DIFFERENT = [
	{
		name: 'a peer that has to be updated',
		formats: [V1, V0],
		code: E.PeerUnsupported,
		details: { reason: FORMAT_TEXTS.peer, reasonCode: 'peer-outdated' },
		closes: 'peer-outdated'
	},
	{
		name: 'a peer that makes the newer one, which this wallet was not made to',
		formats: [V0, V1],
		code: E.ModeUnavailable,
		details: { reason: FORMAT_TEXTS.own },
		closes: 'state'
	}
] as const;

/** A refusal as an app reads it, or undefined. */
const refusal = async (
	run: () => unknown
): Promise<{ code: string; text: string; details: unknown } | undefined> => {
	try {
		await run();
	} catch (error) {
		const { code, message, details } = error as TapError;
		return { code, text: message.replace(/^ERR_[A-Z_]+: /, ''), details };
	}
	return undefined;
};

describe('the transition proof format that both sides of a jointly funded channel make', () => {
	let undo: (() => void)[];
	const running: CloseService[] = [];
	beforeEach(() => {
		undo = [withAssetEngine(), statesClose()];
	});
	afterEach(() => {
		for (const made of running.splice(0)) made.service.close();
		for (const step of undo.reverse()) step();
	});
	const start = (o: Parameters<typeof closeService>[0]): CloseService => {
		const made = closeService(o);
		running.push(made);
		return made;
	};
	const hook = (made: CloseService): IAuxiliaryDualFunding =>
		made.host.attachment.auxiliaryChannels.dualFunding!;

	it('is said in the init of a host with dualFunding, by its option', () => {
		for (const tree of [V0, V1])
			expect(
				start({ formats: [tree, tree] }).host.attachment.auxiliaryChannels
					.initCustomRecords
			).to.deep.equal(lightning.nativeAssetFeatures(tree));
	});

	it('is told by the version of a proposal, and any version but the two is refused', () => {
		for (const [version, tree] of [
			[1, V0],
			[2, V1]
		] as const) {
			expect(treeOfVersion(version)).to.equal(tree);
			expect(versionOfTree(tree)).to.equal(version);
		}
		for (const unknown of [0, 3, '2', undefined])
			expect(() => treeOfVersion(unknown as FormatVersion)).to.throw(
				'Unknown version of a channel proposal'
			);
	});

	it('is asked before an opening is offered or answered, and not for a channel without units', async () => {
		for (const { name, formats, code, details } of DIFFERENT)
			for (const initiator of [true, false]) {
				const made = start({ formats });
				const rows = new Map(made.backend.rows);
				expect(
					await refusal(() =>
						hook(made).contribution(PEER, initiator, 100_000n)
					),
					name
				).to.deep.equal({
					code,
					text: `no asset channel opens with the peer: ${details.reason}`,
					details
				});
				expect(new Map(made.backend.rows), name).to.deep.equal(rows);
				const plain = start({
					formats,
					policy: { contribution: (): undefined => undefined }
				});
				expect(
					hook(plain).contribution(PEER, initiator, 100_000n),
					name
				).to.equal(undefined);
			}
		for (const tree of [V0, V1])
			expect(
				hook(start({ formats: [tree, tree] })).contribution(PEER, true, 1n)
			).to.equal(50_000n);
	});

	/** A channel of the profile in `made`'s store, opened with `splitTree`, and what the engine asks of it. */
	const channelOf = (
		made: CloseService,
		splitTree: mssmt.BranchVersion,
		initiator = true
	): { splice: WalletSpliceContext; close: IAssetCloseContext } => {
		made.node.channels.push(
			fakeProfileChannel(CHANNEL[0], PEER, 50_000_000n, 50_000_000n)
		);
		const outpoint = profileStore(made.store, {
			channelId: CHANNEL,
			initiator,
			assets: [{ assetId: ASSET, local: 40n, peer: 60n }],
			splitTree
		});
		// Generation 5, the only one that closes.
		made.store.transaction((tx) => {
			for (const key of tx.keys('dual-opening/v1/local/'))
				tx.put(
					key,
					JSON.stringify({ ...JSON.parse(tx.get(key)!), walletGeneration: 5 })
				);
		});
		const [txid, index] = outpoint.split(':');
		const at = {
			oldOutpoint: {
				hash: Buffer.from(txid, 'hex').reverse(),
				index: Number(index)
			},
			stateNumber: 0n,
			walletGeneration: 5 as const
		};
		const ctx = {
			...at,
			channelId: CHANNEL.toString('hex'),
			peer: PEER,
			attempt: Buffer.alloc(32, 0x21),
			isInitiator: initiator,
			currentParent: (): typeof at => at
		};
		return { splice: ctx, close: ctx };
	};

	it('is asked before a splice, at either side, whichever the channel has: no coin is chosen and nothing is kept', async () => {
		for (const { name, formats, code, details } of DIFFERENT)
			for (const isInitiator of [true, false])
				for (const opened of [V0, V1]) {
					const asked: unknown[] = [];
					const selectSplice = async (at: unknown): Promise<never> => {
						asked.push(at);
						throw Error('no units to move in this test');
					};
					const made = start({ formats, policy: { selectSplice } });
					const { splice } = channelOf(made, opened);
					const rows = new Map(made.backend.rows);
					const at = `${name} ${isInitiator} ${opened}`;
					expect(
						await refusal(() =>
							hook(made).proposeSplice!({ ...splice, isInitiator })
						),
						at
					).to.deep.equal({
						code,
						text: `no splice with the peer: ${details.reason}`,
						details
					});
					expect(asked, at).to.deep.equal([]);
					expect(new Map(made.backend.rows), at).to.deep.equal(rows);
				}
	});

	it('is asked before a close together, by the side that asks for it and by the other one, and by nothing of a force close', async () => {
		for (const { name, formats, details, closes } of DIFFERENT)
			for (const opened of [V0, V1]) {
				const made = start({ formats });
				const { close } = channelOf(made, opened);
				const rows = new Map(made.backend.rows);
				const at = `${name} ${opened}`;
				const refused = {
					code: E.Close,
					text: details.reason,
					details: {
						reason: closes,
						permanent: false,
						channelId: CHANNEL.toString('hex')
					}
				};
				expect(
					await refusal(() =>
						made.service.closeChannel({ channelId: CHANNEL })
					),
					at
				).to.deep.equal(refused);
				expect(made.node.closed, at).to.deep.equal([]);
				expect(
					await refusal(() => hook(made).proposeClose!(close)),
					at
				).to.deep.equal(refused);
				expect(new Map(made.backend.rows), at).to.deep.equal(rows);
				await made.service.closeChannel({ channelId: CHANNEL, force: true });
				expect(
					made.node.closed.map(([how]) => how),
					at
				).to.deep.equal(['force']);
			}
		// The two make the same one: it closes, whichever the channel has.
		for (const tree of [V0, V1])
			for (const opened of [V0, V1]) {
				const made = start({ formats: [tree, tree] });
				const { close } = channelOf(made, opened);
				const at = `${tree} ${opened}`;
				await made.service.closeChannel({ channelId: CHANNEL });
				expect(
					made.node.closed.map(([how]) => how),
					at
				).to.deep.equal(['close']);
				const raw = await hook(made).proposeClose!(close);
				expect(JSON.parse(raw.toString()).version, at).to.equal(
					tree === V1 ? 2 : 1
				);
			}
	});

	it('is not asked of a peer that is not here, whose close the engine refuses in its own words', async () => {
		const made = start({ formats: [V1, V1] });
		channelOf(made, V1);
		made.node.peers.splice(0);
		await made.service.closeChannel({ channelId: CHANNEL });
		expect(made.node.closed.map(([how]) => how)).to.deep.equal(['close']);
	});
});
