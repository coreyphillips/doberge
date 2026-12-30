import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import * as native from 'beignet/lightning';
import * as ecc from '@bitcoinerlab/secp256k1';
import { lightning, type tapgarden } from 'doberge';
import { TestKeys } from '../../../tests/unit/tapgarden_fixtures';
import type { IAssetOpenContext } from '../src/lightning-engine';
import {
	checkedPair,
	payoutValue,
	pack,
	type LocalPlan,
	type Proposal
} from '../src/lightning-dual-funding-data';
import { createProposal, selectAssets } from '../src/lightning-dual-proposal';
import type { AssetLightningWallet } from '../src/lightning-service';
import { jointRecord } from './lightning-joint-hosts';

const xonly = (index: number): string =>
	Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, index), true)!)
		.subarray(1)
		.toString('hex');
const opening = {
	attempt: Buffer.alloc(32, 12),
	channelId: Buffer.alloc(32, 11),
	peer: 'peer',
	isInitiator: true
} as IAssetOpenContext;
const make = (i: number): Proposal => ({
	version: 1,
	attempt: opening.attempt.toString('hex'),
	owner: i === 0 ? 'initiator' : 'acceptor',
	jointKey: xonly(1 + i),
	payoutKey: '02' + xonly(3 + i),
	assets: [{ id: 'ab'.repeat(32), units: '410' }],
	inputs: [],
	outputs: []
});
const first = make(0),
	second = make(1);
const local = {
	proposal: first,
	owner: 'initiator',
	peer: 'peer',
	channelId: opening.channelId.toString('hex')
} as LocalPlan;
describe('private asset opening proposals', () => {
	it('loads actual payout and anchor builders through the public SDK for a dual-capable engine', function () {
		const contract = (
			native.channel as {
				AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
			}
		).AUXILIARY_CHANNELS_API;
		if (!contract?.surfaces.includes('dualFunding:v1')) return this.skip();
		const port = native.script as unknown as Record<string, unknown>;
		for (const method of [
			'buildTaprootToLocalOutput',
			'buildTaprootToRemoteOutput',
			'buildTaprootAnchorOutput'
		])
			expect(port[method], method).to.be.a('function');
	});
	it('requires enough carrier satoshis for a full authenticated spend plus a spendable wallet output', () => {
		const tx = new Transaction();
		tx.version = 2;
		tx.addInput(Buffer.alloc(32), 0, 144);
		tx.addOutput(Buffer.alloc(34), 330);
		tx.setWitness(0, [Buffer.alloc(64), Buffer.alloc(42), Buffer.alloc(97)]);
		const fee = tx.virtualSize() * 4;
		expect(payoutValue(330 + fee, 4)).equal(330);
		expect(payoutValue(329 + fee, 4)).equal(null);
		expect(payoutValue(329, 1)).equal(null);
	});
	it('requires a distinct canonical payout key and positive asset contribution from each wallet', () => {
		expect(
			checkedPair(opening, [pack(first), pack(second)], local)[1]
		).to.deep.equal(second);
		for (const alternate of [
			{ ...second, payoutKey: first.payoutKey },
			{ ...second, payoutKey: '03' + second.payoutKey.slice(2) },
			{ ...second, payoutKey: '02' + 'ff'.repeat(32) },
			{ ...second, assets: [] }
		]) {
			expect(() =>
				checkedPair(opening, [pack(first), pack(alternate)], local)
			).to.throw();
		}
	});
});

describe('the coins an opening, a splice or a conversion takes its units from', () => {
	const key = { family: 212, index: 0, pubKey: '02' + xonly(5) };
	const wanted = 'bb'.repeat(32);
	const units = (
		coin: number,
		assetId: string,
		amount: string,
		over: Partial<tapgarden.OwnedAssetRecord> = {}
	): tapgarden.OwnedAssetRecord => ({
		assetId,
		scriptKey: '02' + String(coin).repeat(64),
		name: 'units',
		type: 0,
		amount,
		asset: '',
		anchorOutPoint: String(coin).repeat(64) + ':0',
		scriptKeyDescriptor: key,
		anchorKeyDescriptor: key,
		watchOnly: false,
		...over
	});
	const select = (
		...records: tapgarden.OwnedAssetRecord[]
	): tapgarden.OwnedAssetRecord[] =>
		selectAssets(
			records,
			[{ assetId: Buffer.from(wanted, 'hex'), amount: 500n }],
			undefined,
			'opening'
		);
	const shown = units(1, wanted, '600');
	const other = units(2, wanted, '700');

	for (const [name, hidden] of [
		['marked as spent outside the wallet', { spentExternally: true }],
		['stored as spent', { spent: true }],
		['whose proof the network takes no more', { refused: 'old-format' }]
	] as const)
		for (const [which, assetId] of [
			['another asset', 'aa'.repeat(32)],
			['the asset itself', wanted]
		])
			it(`are none that also hold units of ${which} ${name}`, () => {
				const beside = units(1, assetId, '123', {
					scriptKey: '03' + '1'.repeat(64),
					...hidden
				});
				expect(select(beside, shown, other)).to.deep.equal([other]);
				expect(() => select(beside, shown)).to.throw(
					'Insufficient available assets for opening'
				);
				// Without them this coin is taken: it is the smaller of the two.
				expect(select(shown, other)).to.deep.equal([shown]);
			});

	it('are chosen by the length of their history, which an opening reads once', async () => {
		const read: string[] = [];
		const { anchorOutPoint: long } = shown;
		const { anchorOutPoint: short } = other;
		const wallet = {
			lock: <T>(_name: string, run: () => Promise<T>) => run(),
			keys: new TestKeys(Buffer.alloc(32, 5)),
			chain: { getTransaction: (): void => undefined },
			anchor: { signTransferInputs: (): void => undefined },
			freighter: { verifierContext: () => ({}) },
			stores: {
				commitAssetTransition: (): void => undefined,
				assets: {
					listAssets: async () => [shown, other],
					reserveAssets: (): void => undefined
				},
				proofs: {
					getProofFile: async (_id: string, _key: string, at: string) => {
						read.push(at);
						return Buffer.alloc(at === long ? 2_000 : 1_000);
					}
				}
			}
		} as unknown as AssetLightningWallet;
		const propose = (): Promise<unknown> =>
			createProposal(
				wallet,
				new lightning.MemoryLightningStore(),
				jointRecord(),
				{
					contribution: () => undefined,
					selectContribution: async () => ({
						assets: [{ assetId: Buffer.from(wanted, 'hex'), amount: 500n }],
						maximumFeeSats: 1_000n
					})
				},
				{ ...opening, open: { fundingSatoshis: 1_000n } } as IAssetOpenContext
			).catch(() => undefined);
		// Those are no proofs, so it ends with the one that it took.
		await propose();
		expect(read).to.deep.equal([long, short, short]);
		await propose();
		expect(read.slice(3)).to.deep.equal([short]);
	});
});
