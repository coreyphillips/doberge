import { expect } from 'chai';
import { mock } from 'node:test';
import { encoding } from 'doberge';
import {
	createAssetLightningHost,
	lightningStore,
	type PrimaryPricePolicy
} from '../src/lightning';
import type { AssetHoldAnswer, AssetHoldAsk } from '../src/lightning-discovery';
import type { IAuxiliaryChannelConfig } from '../src/lightning-engine';
import {
	ENGINE_API,
	fakeBackend,
	type FakeNode,
	fakeNode,
	fakeWallet,
	KEY,
	rejection,
	type Started,
	startedService,
	tick,
	withAssetEngine
} from './lightning-fakes';
import { OTHER, relayDiscovery } from './lightning-profile-fixture';

const REQUEST = 54991;
const RESPONSE = 54993;
const W = KEY.toString('hex');
const P = OTHER.toString('hex');
const INVALID = 'ERR_BEIGNET_LN_INVALID';
const ASSET = Buffer.alloc(32, 0xa1);
const ACT = Buffer.alloc(32, 0xb2);
const CHANNEL = Buffer.alloc(32, 0xc3);
const WHOLE: AssetHoldAsk = {
	assetId: ASSET,
	id: ACT,
	units: 1_000n,
	channelId: CHANNEL
};
const ANSWER: AssetHoldAnswer = {
	refusal: undefined,
	capacitySats: 300_000n,
	units: 2_000_000n,
	channelId: CHANNEL,
	unitMsat: 101n,
	feeBaseMsat: 1_000n,
	feePpm: 1n
};
const NOTHING: AssetHoldAnswer = {
	refusal: undefined,
	capacitySats: undefined,
	units: undefined,
	channelId: undefined,
	unitMsat: undefined,
	feeBaseMsat: undefined,
	feePpm: undefined
};

const stream = (records: readonly (readonly [number, Buffer])[]): Buffer =>
	encoding.encodeTlvStreamSorted(
		records.map(([type, value]) => ({ type: BigInt(type), value }))
	);
const header = Buffer.concat([Buffer.of(4), Buffer.alloc(16, 0x0d)]);

describe('a wallet that asks its primary for a channel to hold an asset in', () => {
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

	interface Joined {
		wallet: Started;
		node: FakeNode;
		requests: Buffer[];
		replies: Buffer[];
		/** Hands the primary a request that no wallet of this library makes. */
		ask(records: Buffer, head?: Buffer): void;
	}
	/** A wallet and its primary, whose policy answers with `hold`. */
	const joined = (hold?: PrimaryPricePolicy['hold']): Joined => {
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
		host.start(fakeWallet(), {
			fetchProvenance: async (): Promise<never> => {
				throw new Error('not reached in this test');
			},
			forwarding: true,
			primary: { assets: [], ...(hold && { hold }) }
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
			node,
			get requests(): Buffer[] {
				return sent.ab.map(({ payload }) => payload);
			},
			get replies(): Buffer[] {
				return sent.ba.map(({ payload }) => payload);
			},
			ask: (records, head = header): void =>
				node.emit('raw-custom-message', {
					peerPubkey: W,
					type: REQUEST,
					payload: Buffer.concat([head, records])
				})
		};
	};
	/** What a wallet makes of these bytes as the reply to its ask. */
	const reading = async (reply: Buffer): Promise<AssetHoldAnswer> => {
		const wallet = startedService([{ pubkey: P, remoteInit: {} }]);
		closing.push(() => wallet.host.close());
		let asked: Buffer;
		wallet.node.sendRawCustomMessage = (
			_peer: string,
			_type: number,
			payload: Buffer
		): void => {
			asked = payload;
		};
		const answer = wallet.service.askToHold(OTHER, { assetId: ASSET });
		wallet.node.emit('raw-custom-message', {
			peerPubkey: P,
			type: RESPONSE,
			payload: Buffer.concat([asked!.subarray(0, 17), reply])
		});
		return answer;
	};

	it('says what it wants in records, and is answered in records', async () => {
		const asks: [Buffer, AssetHoldAsk][] = [];
		const made = joined((peer, ask) => {
			asks.push([peer, ask]);
			return asks.length === 1 ? ANSWER : { ...NOTHING, refusal: 'NOT_NOW' };
		});
		expect(await made.wallet.service.askToHold(OTHER, WHOLE)).to.deep.equal(
			ANSWER
		);
		const least = { assetId: ASSET };
		expect(await made.wallet.service.askToHold(OTHER, least)).to.deep.equal({
			...NOTHING,
			refusal: 'NOT_NOW'
		});
		expect(asks).to.deep.equal([
			[KEY, WHOLE],
			[
				KEY,
				{
					assetId: ASSET,
					id: undefined,
					units: undefined,
					channelId: undefined
				}
			]
		]);
		const [ids, act, channel] = [ASSET, ACT, CHANNEL].map((id) =>
			id.toString('hex')
		);
		const [asked, little] = made.requests.map((each) => each.toString('hex'));
		const [token] = [asked.slice(2, 34)];
		expect(asked).to.equal(
			`04${token}0120${ids}0320${act}050800000000000003e80720${channel}`
		);
		expect(little.slice(34)).to.equal(`0120${ids}`);
		const [whole, refused] = made.replies.map((each) => each.toString('hex'));
		expect(whole).to.equal(
			`04${token}030800000000000493e0050800000000001e84800720${channel}` +
				'09080000000000000065' +
				'0b0800000000000003e8' +
				'0d080000000000000001'
		);
		expect(refused.slice(34)).to.equal(
			'0107' + Buffer.from('NOT_NOW').toString('hex')
		);
	});

	it('is told nothing beside a refusal', async () => {
		const made = joined(() => ({ ...ANSWER, refusal: 'NOT_NOW' }));
		expect(await made.wallet.service.askToHold(OTHER, WHOLE)).to.deep.equal({
			...NOTHING,
			refusal: 'NOT_NOW'
		});
	});

	it('takes a later version\u{2019}s odd records, and refuses what does not read', async () => {
		const capacity = [3, Buffer.alloc(8, 1)] as const;
		const read = { ...NOTHING, capacitySats: 0x0101010101010101n };
		expect(await reading(stream([capacity]))).to.deep.equal(read);
		expect(
			await reading(stream([capacity, [99, Buffer.from('later')]]))
		).to.deep.equal(read);
		for (const [name, reply] of Object.entries({
			'an even one': stream([capacity, [98, Buffer.from('later')]]),
			'a number of seven bytes': stream([[3, Buffer.alloc(7)]]),
			'an ID of 31 bytes': stream([[7, Buffer.alloc(31)]]),
			'a refusal that is a sentence': stream([[1, Buffer.from('Not now.')]]),
			'a refusal of no letters': stream([[1, Buffer.alloc(0)]]),
			'a refusal of 65 letters': stream([[1, Buffer.alloc(65, 0x41)]]),
			'records out of order': Buffer.concat([
				stream([[5, Buffer.alloc(8)]]),
				stream([capacity])
			]),
			'a record cut short': stream([capacity]).subarray(0, 6)
		}))
			expect(await rejection(reading(reply)), name).to.equal(INVALID);
	});

	it('asks by IDs of 32 bytes, of a peer that is there', async () => {
		const made = joined(() => ANSWER);
		const { service, node } = made.wallet;
		for (const ask of [
			{ assetId: ASSET.subarray(1) },
			{ assetId: ASSET, id: Buffer.alloc(33) },
			{ assetId: ASSET, channelId: Buffer.alloc(0) }
		])
			expect(await rejection(service.askToHold(OTHER, ask))).to.equal(INVALID);
		node.peers.splice(0);
		expect(await rejection(service.askToHold(OTHER, WHOLE))).to.equal(
			'ERR_BEIGNET_LN_PEER_OFFLINE'
		);
		expect(made.requests).to.be.empty;
	});

	it('waits five seconds for a primary that does not know the question', async () => {
		const made = joined();
		mock.timers.enable({ apis: ['setTimeout'] });
		try {
			let ended: Error | undefined;
			const asking = made.wallet.service
				.askToHold(OTHER, WHOLE)
				.catch((error: Error) => {
					ended = error;
				});
			mock.timers.tick(4_000);
			await tick();
			expect(ended).to.equal(undefined);
			mock.timers.tick(1_000);
			await asking;
			expect(ended!.message).to.equal(
				"ERR_BEIGNET_LN_TIMEOUT: the peer's hold page timed out"
			);
		} finally {
			mock.timers.reset();
		}
		expect(made.replies).to.be.empty;
	});

	describe('is heard by the primary', () => {
		it('only as it has to be', async () => {
			let asks = 0;
			const made = joined(() => {
				asks++;
				return ANSWER;
			});
			const asset = [1, ASSET] as const;
			for (const [records, head] of [
				[stream([[3, ACT]])],
				[stream([[1, ASSET.subarray(1)]])],
				[stream([asset, [5, Buffer.alloc(4)]])],
				[stream([asset, [6, Buffer.alloc(4)]])],
				[stream([asset, [99, Buffer.alloc(1_000)]])],
				[Buffer.of(1)],
				[stream([asset]), header.subarray(0, 16)]
			] as [Buffer, Buffer?][])
				made.ask(records, head);
			made.node.peers.splice(0);
			made.ask(stream([asset]));
			await tick();
			expect(asks).to.equal(0);
			made.node.peers.push({ pubkey: W, remoteInit: {} } as never);
			made.ask(stream([asset, [99, Buffer.from('later')]]));
			await tick();
			expect(asks).to.equal(1);
			expect(made.replies).to.have.length(1);
		});

		it('eight at a time, and is answered nothing where that fails or the peer has gone', async () => {
			const waiting: ((answer: AssetHoldAnswer) => void)[] = [];
			const failing: (() => void)[] = [];
			const made = joined(
				() =>
					new Promise((resolve, reject) => {
						waiting.push(resolve);
						failing.push(() => reject(new Error('no')));
					})
			);
			const asset = stream([[1, ASSET]]);
			for (let n = 0; n < 9; n++) made.ask(asset);
			expect(waiting).to.have.length(8);
			failing[0]();
			await tick();
			expect(made.replies).to.be.empty;
			made.ask(asset);
			expect(waiting).to.have.length(9);
			waiting[1](ANSWER);
			await tick();
			expect(made.replies).to.have.length(1);
			made.node.peers.splice(0);
			waiting[2](ANSWER);
			await tick();
			expect(made.replies).to.have.length(1);
		});
	});
});
