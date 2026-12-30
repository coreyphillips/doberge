import { expect } from 'chai';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { initEccLib } from 'bitcoinjs-lib';
import { mssmt, proof, type lightning } from 'doberge';
import { inFormat } from '../../../tests/unit/joint_format';
import { fundingFiles } from '../src/lightning-dual-funding-data';
import { readProfileChannel } from '../src/lightning-profile-view';
import type { AssetLightningWallet } from '../src/lightning-service';
import {
	importParent,
	NO_HISTORY,
	openedParent,
	receiptOf,
	Session,
	wholeClose,
	type Parent
} from './lightning-close-world';
import { confirm, display, staged } from './lightning-conversion-staging';
import { adoptedSplice, openChannel } from './lightning-conversion-world';

// Run alone on an engine resolved outside the checkout, nothing else would
// give this bitcoinjs-lib its curve.
initEccLib(ecc);

/*
 * A jointly funded channel of the older transition proof format, once its two
 * wallets have been updated. Each transfer that they make of it from then on
 * is of the newer one, so that the network takes its proofs in every block.
 * With a splice or a conversion the channel is of the newer format too, and
 * carries payments again.
 */

const { V1 } = mssmt.BranchVersion;
const NEWER = 2;

/** `wallet` where the newer format is required from `height` on, with a bitcoin wallet of its own. */
const requiredFrom = (
	wallet: AssetLightningWallet,
	height: number
): AssetLightningWallet =>
	Object.assign(Object.create(wallet) as AssetLightningWallet, {
		anchor: { protectAnchor: async (): Promise<undefined> => undefined },
		freighter: {
			...wallet.freighter,
			verifierContext: () => ({
				...wallet.freighter.verifierContext(),
				splitTreeActivationHeight: height
			})
		}
	});
/** What `wallet` holds of `txid`, whose proofs the network takes though the newer format is required from `height` on. */
const taken = async (
	{ stores, freighter }: AssetLightningWallet,
	txid: string,
	height: number
): Promise<{ own: string[]; channel: string[] }> => {
	const found = (await stores.assets.listAssets()).filter((r) =>
		r.anchorOutPoint.startsWith(txid + ':')
	);
	for (const r of found) {
		const file = await stores.proofs.getProofFile(
			r.assetId,
			r.scriptKey,
			r.anchorOutPoint
		);
		await proof.verifyFile(proof.decodeFile(file!), {
			...freighter.verifierContext(),
			splitTreeActivationHeight: height
		});
	}
	const units = (joint: boolean): string[] =>
		found.filter((r) => r.watchOnly === joint).map((r) => r.amount);
	return { own: units(false), channel: units(true) };
};
/** Whether the channel as its store has it is of the older format. */
const older = (
	store: lightning.LightningStore,
	channelId: string
): boolean | undefined =>
	readProfileChannel(store, Buffer.from(channelId, 'hex'), [])?.older?.();
const versions = (raws: readonly Buffer[]): number[] =>
	raws.map(
		(raw) => (JSON.parse(raw.toString()) as { version: number }).version
	);

describe('a jointly funded channel of the older transition proof format, once its wallets are updated', function () {
	this.timeout(120000);
	before(function () {
		// The engine that the package is pinned to has no such channels.
		if (!('assetPayoutRevocationKey' in native.channel)) this.skip();
	});

	it('is of the newer one with its next splice', () =>
		inFormat('updated', async () => {
			const channel = await openChannel();
			for (const i of [0, 1]) {
				const { store, query } = await channel.device(i, 5);
				expect(older(store, query.channelId)).to.equal(true);
			}
			const { devices, parent } = await adoptedSplice(channel);
			const { height } = await channel.env.chain.waitForConfirmation(parent.tx);
			const txid = display(proof.txid(parent.tx));
			for (const { store, query, wallet } of devices) {
				expect(older(store, query.channelId)).to.equal(false);
				expect(await taken(wallet, txid, height)).to.deep.equal({
					own: [],
					channel: ['660']
				});
			}
		}));

	it('gives its units back in the newer one when it is converted to bitcoin', () =>
		inFormat('updated', async () => {
			const x = await staged({
				toAsset: false,
				takerRole: 'opener',
				attempt: 0xd1
			});
			expect(versions(x.f.pair)).to.deep.equal([NEWER, NEWER]);
			const home: string[] = [];
			for (const p of [x.taker, x.giver]) {
				const { wallet, store, ctx } = p.s;
				expect(older(store, ctx.channelId)).to.equal(true);
				await confirm(x, p);
				const { own, channel } = await taken(wallet, x.txid, x.block.height);
				expect(channel).to.deep.equal([]);
				home.push(...own);
			}
			expect(home.reduce((n, units) => n + BigInt(units), 0n)).to.equal(660n);
		}));

	it('is of the newer one when it was converted from bitcoin', () =>
		inFormat('updated', async () => {
			const x = await staged({
				toAsset: true,
				takerRole: 'opener',
				room: 10n,
				attempt: 0xd2
			});
			expect(versions(x.f.pair)).to.deep.equal([NEWER, NEWER]);
			expect(fundingFiles(x.f.funding.fundingProofs!).splitTree).to.equal(V1);
			for (const p of [x.taker, x.giver]) {
				const { wallet, store, ctx } = p.s;
				await confirm(x, p);
				expect(older(store, ctx.channelId)).to.equal(false);
				const { channel } = await taken(wallet, x.txid, x.block.height);
				expect(channel).to.have.length(1);
			}
		}));

	it('is of the older one where it was converted from bitcoin before that', () =>
		inFormat('older', async () => {
			const x = await staged({
				toAsset: true,
				takerRole: 'opener',
				room: 10n,
				attempt: 0xd3
			});
			for (const p of [x.taker, x.giver]) {
				await confirm(x, p);
				expect(older(p.s.store, p.s.ctx.channelId)).to.equal(true);
			}
		}));

	it('is closed together in the newer one', () =>
		inFormat('updated', async () => {
			const { opening } = await openedParent();
			const s = await wholeClose(opening);
			expect(versions(s.raws)).to.deep.equal([NEWER, NEWER]);
			await imported(s, opening, (height) => height, undefined);
		}));

	it('is finished in the older one where both had signed its close before, and its units are marked where that is mined too late', async () => {
		const { opening } = await inFormat('older', openedParent);
		for (const [left, refused] of [
			[1, undefined],
			[0, 'old-format']
		] as const) {
			const s = await inFormat('older', () => wholeClose(opening));
			expect(versions(s.raws)).to.deep.equal([1, 1]);
			await imported(s, opening, (height) => height + left, refused);
		}
	});

	/**
	 * Both sides' import of the close `s`, as wallets whose network requires
	 * the newer format from the height that `required` gives for the close's
	 * own: all their units, marked with `refused`.
	 */
	const imported = async (
		s: Session,
		parent: Parent,
		required: (height: number) => number,
		refused: string | undefined
	): Promise<void> => {
		const { env, units } = parent;
		env.chain.mine(5);
		const height = await env.chain.txBlockHeight(
			Buffer.from(s.txid(), 'hex').reverse()
		);
		const own = await importParent(parent);
		for (const i of [0, 1] as const) {
			s.hosts[i].attach(
				requiredFrom(own.sides[i].wallet, required(height)),
				NO_HISTORY
			);
			await s.hosts[i].confirmClose(receiptOf(s, i));
			const home = (await own.imports[i].stores.assets.listAssets()).filter(
				(r) => r.anchorOutPoint.startsWith(s.txid())
			);
			expect(home.map((r) => [r.assetId, r.amount, r.refused])).to.deep.equal(
				Object.entries(units).map(([id, held]) => [
					id,
					String(held[i]),
					refused
				])
			);
		}
	};
});
