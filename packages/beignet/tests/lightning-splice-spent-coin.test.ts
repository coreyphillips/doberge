import { channel } from 'beignet/lightning';
import type { Transaction } from 'bitcoinjs-lib';
import { expect } from 'chai';
import { proof } from 'doberge';
import { BeignetLightningErrorCode } from '../src/lightning-errors';
import {
	NodePair,
	scriptOf,
	spendOf,
	UNITS,
	type WholeNode
} from './whole-nodes';

/**
 * Lists the channel to the host as open while the engine takes payments over
 * it. The engine lists it as SPLICING for as long as a splice of it waits, and
 * the service pays and is paid over an open channel alone.
 */
const listAsOpen = ({ node: { lightningNode } }: WholeNode): void => {
	const read = lightningNode.getAuxiliaryChannelInfo.bind(lightningNode);
	lightningNode.getAuxiliaryChannelInfo = (id): ReturnType<typeof read> => {
		const info = read(id);
		return info &&
			lightningNode.getChannelManager().assetPaymentsReceiving(id)?.now
			? { ...info, state: channel.ChannelState.NORMAL }
			: info;
	};
};

/*
 * The other tests of a splice call the host's members themselves, or run on a
 * stand-in for the engine. Here the engine asks.
 */
describe('a splice between two whole nodes, one of whose coins is spent elsewhere', function () {
	this.timeout(120_000);
	let pair: NodePair;
	let coin: Buffer;
	let gone: boolean;
	/** Another transaction spends the coin that the splice brings in, in a block. */
	const spendCoin = (): void => {
		if (gone) return;
		gone = true;
		const pkScript = Buffer.from([0x51]);
		pair.chain.mine(1, spendOf(coin, 0, { value: 490_000n, pkScript }));
	};
	const startSplice = (): Promise<void> =>
		pair.nodes[0].node.lightningNode.startAssetSplice(pair.channelId, {
			fundingFeeratePerkw: 1000,
			minimumDepth: 3
		});
	/** Hands a payment of that many units to the payer's node, and gives its hash. */
	const pay = async (
		payer: WholeNode,
		payee: WholeNode,
		amount: bigint
	): Promise<Buffer> => {
		const units = { assetId: pair.assetId };
		const asked = await payee.service.quoteInvoice({ asset: units, amount });
		const invoice = await payee.service.createInvoice(asked);
		const { quoteId } = await payer.service.quotePayment({
			invoice: invoice.bolt11,
			asset: units
		});
		await payer.service.payInvoice({ quoteId, maxAssetAmount: amount });
		return invoice.paymentHash;
	};

	beforeEach(async () => {
		pair = new NodePair();
		await pair.open();
		const [{ node }] = pair.nodes;
		const paid = pair.chain.pay(500_000, await node.getNewAddress());
		await pair.refresh();
		coin = proof.txid(paid);
		gone = false;
		const change = scriptOf(await node.getNewAddress());
		pair.splice = [
			{
				assets: [],
				relativeSatoshis: 100_000n,
				maximumFeeSats: 5000n,
				bitcoinInputs: [{ prevTx: paid, outputIndex: 0 }],
				bitcoinOutputs: [{ script: change, value: 397_000n }]
			},
			{ assets: [], relativeSatoshis: 0n, maximumFeeSats: 5000n }
		];
	});
	afterEach(() => pair.close());

	it('is signed to the end once both sides have signed the units, and the hosts sign payments after it', async () => {
		const { chain, nodes } = pair;
		const [alice, bob] = nodes;
		const { fundingTxid, fundingOutputIndex } = alice.node.listChannels()[0];
		// `finalize` is the first call that gets what both sides signed.
		for (const { before } of nodes) before.set('finalize', spendCoin);
		await startSplice();
		await pair.until('the splice', () => chain.refused.length > 1);
		for (const one of nodes) {
			const [{ args, result }, ...more] = one.called('signSpliceFunding');
			const tx = args[2] as Transaction;
			expect(more).to.have.length(0);
			expect(
				(args[5] as number[]).map((n) => tx.ins[n].hash.toString('hex')),
				`the inputs that the engine names to ${one.name}`
			).to.deep.equal([coin.toString('hex')]);
			expect(await (result as Promise<Buffer[][]>)).to.be.an('array');
			expect(new Set(chain.refused)).to.deep.equal(new Set([tx.getId()]));
		}
		expect(chain.unspent(fundingTxid!, fundingOutputIndex!)).to.equal(true);

		expect(pair.states('SPLICING')).to.equal(true);
		const refusal = await pay(alice, bob, 30n).catch((error: unknown) => error);
		expect(refusal)
			.to.have.property('code')
			.that.equals(BeignetLightningErrorCode.InsufficientInbound);
		// Only the engine's word for the channel is in the way.
		nodes.forEach(listAsOpen);
		for (const [payer, payee, amount] of [
			[alice, bob, 30n],
			[bob, alice, 20n]
		] as const) {
			const hash = await pay(payer, payee, amount);
			await pair.until(
				`the payment of ${payer.name}`,
				() => payer.service.payment(hash)?.status === 'complete'
			);
		}
		for (const [side, { service }] of nodes.entries()) {
			const [{ localAssetBalance, remoteAssetBalance }] = service.channels();
			expect([localAssetBalance, remoteAssetBalance]).to.deep.equal(
				side ? [310n, 590n] : [590n, 310n]
			);
		}
	});

	it('ends in a force close where the owner of the coin had not signed the units', async () => {
		const { chain, nodes, channelId } = pair;
		const [alice, bob] = nodes;
		alice.before.set('authorize', async () => {
			await pair.until(
				'the units signed by bob',
				() => bob.called('authorize').length > 0
			);
			await bob.called('authorize')[0].result;
			spendCoin();
		});
		await startSplice();
		await pair.until('the refusal of alice', () =>
			alice.errors.includes('Approved splice funding input was spent')
		);

		// The nodes list the channel as before. A payment is taken, and waits.
		expect(pair.states('CHANNEL_READY')).to.equal(true);
		const hash = await pay(bob, alice, 20n);
		const waiting = (): number | undefined =>
			bob.node.lightningNode.getAuxiliaryChannelInfo(channelId)?.outbox;
		expect(waiting()).to.equal(1);
		chain.mine();
		await new Promise((resolve) => setTimeout(resolve, 1000));
		expect(waiting()).to.equal(1);
		expect(bob.service.payment(hash)?.status).to.equal('pending');
		for (const one of nodes) expect(one.called('finalize')).to.have.length(0);
		expect(bob.node.listChannels()[0].spliceWait).to.equal(undefined);

		expect(bob.node.forceCloseChannel(channelId.toString('hex')).ok).to.equal(
			true
		);
		await pair.until('the close', () => pair.states('FORCE_CLOSED'));
		// Each side gets its units back on chain, the closer after its delay.
		for (const [side, blocks] of [1, 144].entries()) {
			const { name, adapter } = nodes[side];
			chain.mine(blocks);
			await pair.until(
				`the claim of ${name}`,
				() => chain.chain.mempool.length > 0
			);
			chain.mine(6);
			await pair.until(`the units of ${name}`, async () =>
				(await adapter.stores.assets.listAssets()).some(
					({ spent, watchOnly, amount }) =>
						!spent && !watchOnly && BigInt(amount) === UNITS[side]
				)
			);
		}
		expect(bob.service.payment(hash)?.status).to.equal('failed');
	});
});
