import { expect } from 'chai';

import { inFormat } from '../../../tests/unit/joint_format';
import { networkOf } from '../src/extension-networks';
import {
	allRows,
	asset,
	boot,
	engineFits,
	newRows,
	PRIMARY,
	type Booted,
	type ChannelRow
} from './extension-harness';
import {
	goesOn,
	LISTED,
	phases,
	WHOLE,
	world,
	type World
} from './extension-world-fixture';
import { ASSET, ASSET_HEX } from './lightning-conversion-fixture';

/*
 * A regtest wallet whose daemon was started with `mainnetRulesOnRegtest`: what
 * is another number on mainnet is so here too.
 */
describe("a regtest wallet with mainnet's rules, by @doberge/beignet/extension", function () {
	this.timeout(60000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	const running: Booted[] = [];
	afterEach(async () => {
		for (const booted of running.splice(0)) await booted.stop();
	});
	const up = async (...given: Parameters<typeof world>): Promise<World> => {
		const made = await world(...given);
		running.push(made.booted);
		return made;
	};

	it('has the numbers of mainnet, but that its proof rules begin with its first block', () => {
		const mainnet = networkOf({ network: 'mainnet', mainnetRules: true });
		const regtest = networkOf({ network: 'regtest', mainnetRules: true });
		expect(regtest).to.deep.include({
			tap: 'regtest',
			activationHeight: 1,
			splitTreeActivationHeight: 1,
			minConfirmations: 6
		});
		for (const name of ['provesBlocks', 'leastClaimRate', 'silentMs'] as const)
			expect(regtest[name], name).to.equal(mainnet[name]);
		for (const mainnetRules of [false, undefined]) {
			const own = networkOf({ network: 'regtest', mainnetRules });
			expect(own).to.include({
				activationHeight: 1,
				provesBlocks: false,
				leastClaimRate: 10
			});
			expect(own).to.not.have.any.keys(
				'splitTreeActivationHeight',
				'minConfirmations',
				'silentMs'
			);
		}
		// Mainnet goes by them whatever the engine says.
		expect(networkOf({ network: 'mainnet' })).to.deep.equal(mainnet);
	});

	it('needs an engine that proves blocks, and a node that does', async () => {
		for (const mainnetRules of [true, false]) {
			const rows = newRows();
			const booted = await boot(
				{ role: 'wallet', primaryPeer: () => PRIMARY },
				{ rows, mainnetRules, names: [] }
			);
			running.push(booted);
			const [{ state, error }] = booted.host.describe();
			expect(state).to.equal(mainnetRules ? 'failed' : 'ready');
			if (!mainnetRules) continue;
			expect(error).to.match(/Beignet \d+\.\d+\.\d+ lacks proveBlocks:v1/);
			expect(allRows(rows)).to.deep.equal({});
		}
		const booted = await boot(
			{ role: 'wallet', primaryPeer: () => PRIMARY },
			{ mainnetRules: true, attachOnly: true }
		);
		running.push(booted);
		Object.assign(booted.node, { canProveBlocks: () => false });
		expect(() => booted.host.bindNode(booted.node, 'assets'))
			.to.throw()
			.with.property('code', 'ASSET_PROVIDER_FAILED');
	});

	it('makes the format that mainnet makes, in a switch each way', async () => {
		await inFormat('newer', async () => {
			for (const holds of ['bitcoin', 'asset'] as const) {
				const old = await up(holds);
				const to = holds === 'asset' ? 'bitcoin' : ASSET_HEX;
				expect(await old.booted.get(`/switch?to=${to}`)).to.include({
					can: false,
					reason: 'WALLET_OUTDATED'
				});
				// As much of the wallet's as the limits let it switch to an asset.
				const wallet = await up(holds, {
					msat: [170_000_000n, 830_000_000n],
					given: { mainnetRules: true }
				});
				const { booted } = wallet;
				const { quoteId } = await wallet.quote(to);
				expect(await wallet.start(quoteId)).to.include({ phase: 'agreeing' });
				await goesOn(wallet, quoteId, () => {
					if (holds === 'asset') {
						delete booted.channels[0].auxiliary;
						return;
					}
					const [{ conversion }] = booted.channels.splice(0);
					asset(booted, 2, {
						assetId: ASSET,
						units: [146_502n, 300_000n],
						row: { ...LISTED, conversion } as Partial<ChannelRow>
					});
				});
				expect(phases(wallet)).to.deep.equal(WHOLE);
			}
		});
	});
});
