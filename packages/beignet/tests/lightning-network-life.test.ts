import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { inFormat } from '../../../tests/unit/joint_format';
import { withAssetEngine } from './lightning-fakes';
import { networkLife, type Told } from './lightning-network-life';

/*
 * The whole life of wallets with jointly funded channels, its bytes as they
 * were when each fixture was made: a digest, a message, a stored row, an
 * address or a key that moves is a channel that two versions no longer
 * agree on. LIFE_FIXTURES=write makes the fixtures anew, and LIFE_CLEAR
 * names a folder for what the digests stand for.
 */
const SURFACES = [
	'dualFunding:v1',
	'assetSplice:v1',
	'assetSpliceRecovery:v1',
	'assetSplicePayments:v1',
	'assetConversion:v1',
	'assetClose:v1'
];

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

	for (const network of ['regtest'] as const)
		it(`${network}: every answer, row, address and key as it was`, async function () {
			const { told, clear } = await inFormat('newer', () =>
				networkLife(network, this)
			);
			if (process.env.LIFE_CLEAR)
				writeFileSync(
					path.join(process.env.LIFE_CLEAR, `${network}.json`),
					JSON.stringify({ told, clear }, null, '\t')
				);
			const at = path.join(__dirname, `fixtures/network-life-${network}.json`);
			if (process.env.LIFE_FIXTURES === 'write')
				writeFileSync(at, JSON.stringify(told, null, '\t') + '\n');
			expect(told).to.deep.equal(JSON.parse(readFileSync(at, 'utf8')) as Told);
		});
});
