import { expect } from 'chai';
import * as native from 'beignet/lightning';
import { mssmt, proof, tapchannelmsg, tapgarden } from 'doberge';
import { inFormat } from '../../../tests/unit/joint_format';
import { FORMAT_CHANGED, versionOfTree } from '../src/lightning-dual-format';
import { fundingFiles, unhex } from '../src/lightning-dual-funding-data';
import type { AssetLightningWallet } from '../src/lightning-service';
import {
	DEPTH,
	DIGEST,
	finished,
	openers,
	proposalOf,
	signed,
	UNITS,
	type Two
} from './lightning-opening-world';

/*
 * A channel that two hosts fund together, through every member the engine
 * calls, in each transition proof format. An opening keeps the one that it
 * was begun in: its wallets finish it once they have signed, and start anew
 * where they had not.
 */

const { V0, V1 } = mssmt.BranchVersion;

const outcome = (run: Promise<unknown>): Promise<string> =>
	run.then(
		() => 'done',
		(error: Error) => error.message
	);

describe('a channel that two hosts fund together', function () {
	this.timeout(60000);
	before(function () {
		// The engine that the package is pinned to has no such channels.
		if (!('assetPayoutRevocationKey' in native.channel)) this.skip();
	});

	// What the wallets bring is of the older format in both: the second has
	// been updated since.
	for (const format of ['older', 'updated'] as const) {
		const tree = format === 'older' ? V0 : V1;

		it(`${format}: is of the format that its wallets make, from its proposals to its first commitments and the units that come back`, () =>
			inFormat(format, async () => {
				const o = await openers();
				const hosts = o.hosts();
				const raws = await o.propose(hosts);
				expect(raws.map((raw) => proposalOf(raw).version)).to.deep.equal(
					[tree, tree].map(versionOfTree)
				);
				const { funding, candidate, commitments, height } = await finished(
					o,
					hosts,
					raws,
					await signed(o, hosts, raws)
				);
				const bundle = fundingFiles(funding.fundingProofs);
				expect(bundle.splitTree).to.equal(tree);
				for (const side of commitments)
					for (const { proofs } of [side.local, side.remote])
						expect(
							tapchannelmsg.decodeCommitment(unhex(proofs)).splitTreeV1
						).to.equal(tree === V1 ? true : undefined);
				// The units each side brought too many of are its own again.
				await o.both((i) =>
					hosts[i].confirmFunding(candidate(i), funding.fundingProofs)
				);
				for (const [i, { stores }] of o.sides.entries()) {
					const home = (await stores.assets.listAssets()).filter(
						(r) => !r.watchOnly && !r.spent
					);
					expect(home.map((r) => r.amount)).to.deep.equal([
						String([600n, 400n][i] - UNITS[i])
					]);
				}
				// From the funding's own block on, the newer alone is taken.
				await tapgarden.refreshChainInclusion(o.env.chain, bundle, DEPTH);
				for (const file of bundle.files) {
					await proof.verifyFile(file, o.context);
					expect(
						await proof
							.verifyFile(file, {
								...o.context,
								splitTreeActivationHeight: height
							})
							.then(() => 'taken', proof.proofRefusal)
					).to.equal(tree === V1 ? 'taken' : 'old-format');
				}
			}));

		it(`${format}: begins anew where its wallets make another format before they have signed`, () =>
			inFormat(format, async () => {
				const o = await openers();
				const raws = await o.propose(o.hosts());
				expect(await o.propose(o.hosts())).to.deep.equal(raws);
				// Up to the consent, nothing of it can be on the chain.
				const plans = await o.both((i) =>
					o.hosts()[i].prepare(o.ctx(i), raws, DIGEST)
				);
				await o.both((i) => plans[i].consent());
				const changed = o.updated();
				await o.both(async (i) => {
					for (const run of [
						(): Promise<unknown> => changed[i].propose(o.ctx(i)),
						(): Promise<unknown> => changed[i].describe(o.ctx(i), raws),
						(): Promise<unknown> => changed[i].prepare(o.ctx(i), raws, DIGEST)
					])
						expect(await outcome(run())).to.equal(FORMAT_CHANGED);
				});
				expect(await o.reserved()).to.deep.equal([
					[1, 1],
					[1, 1]
				]);
				await o.both((i) => changed[i].abandon(o.ctx(i)));
				expect(await o.reserved()).to.deep.equal([
					[0, 0],
					[0, 0]
				]);
				o.again();
				const next = await o.propose(changed);
				expect(next.map((raw) => proposalOf(raw).version)).to.deep.equal(
					[tree, tree].map((made) => versionOfTree(made === V1 ? V0 : V1))
				);
				await signed(o, changed, next);
			}));

		it(`${format}: is finished in its own format where its wallets make another after they have signed`, () =>
			inFormat(format, async () => {
				const o = await openers();
				const raws = await o.propose(o.hosts());
				const signatures = await signed(o, o.hosts(), raws);
				const changed = o.updated();
				expect(await o.propose(changed)).to.deep.equal(raws);
				expect(await signed(o, changed, raws)).to.deep.equal(signatures);
				const { funding, commitments, candidate, height } = await finished(
					o,
					changed,
					raws,
					signatures
				);
				expect(fundingFiles(funding.fundingProofs).splitTree).to.equal(tree);
				for (const side of commitments)
					expect(
						tapchannelmsg.decodeCommitment(unhex(side.local.proofs)).splitTreeV1
					).to.equal(tree === V1 ? true : undefined);
				if (tree === V1) return;
				// Past the height such a funding opens nothing, and no unit of it is
				// written down as the wallet's.
				const late = o.sides.map(({ wallet }) => ({
					...wallet,
					freighter: {
						verifierContext: () => ({
							...o.context,
							splitTreeActivationHeight: height
						})
					}
				})) as unknown as AssetLightningWallet[];
				await o.both(async (i) => {
					const before = await o.sides[i].stores.assets.listAssets();
					expect(
						await o
							.hosts(late)
							[i].confirmFunding(candidate(i), funding.fundingProofs)
							.then(() => 'opened', proof.proofRefusal)
					).to.equal('old-format');
					expect(await o.sides[i].stores.assets.listAssets()).to.deep.equal(
						before
					);
				});
			}));
	}

	it('refuses what a peer of the other format proposes, and signs nothing', () =>
		inFormat('older', async () => {
			const o = await openers();
			const older = await o.propose(o.hosts());
			const p = await openers();
			const newer = await p.propose(p.updated());
			for (const [at, hosts, own, other] of [
				[o, o.hosts(), older, newer],
				[p, p.updated(), newer, older]
			] as const)
				await at.both(async (i) => {
					const raws: Two<Buffer> = i ? [other[0], own[1]] : [own[0], other[1]];
					expect(
						await outcome(hosts[i].prepare(at.ctx(i), raws, DIGEST))
					).to.equal('Unexpected peer opening proposal');
				});
		}));
});
