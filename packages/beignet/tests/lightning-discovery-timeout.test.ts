import { expect } from 'chai';
import { mock } from 'node:test';
import { PeerAssetDiscovery } from '../src/lightning-discovery';
import type { IAssetNode } from '../src/lightning-engine';
import { fakeNode, rejection, type FakeNode } from './lightning-fakes';
import { OTHER } from './lightning-profile-fixture';

const peerPubkey = OTHER.toString('hex');
const asset = Buffer.alloc(32, 7);

const setup = (): {
	node: FakeNode;
	requests: Buffer[];
	discovery: PeerAssetDiscovery;
	reply: (header: Buffer, content?: Buffer) => void;
} => {
	const node = fakeNode([{ pubkey: peerPubkey, remoteInit: {} }]);
	const requests: Buffer[] = [];
	node.sendRawCustomMessage = (
		_peer: string,
		_type: number,
		payload: Buffer
	): void => {
		requests.push(payload.subarray(0, 17));
	};
	const discovery = new PeerAssetDiscovery(
		node as unknown as IAssetNode,
		undefined,
		() => true,
		true
	);
	const reply = (header: Buffer, content: Buffer = Buffer.alloc(0)): void => {
		node.emit('raw-custom-message', {
			peerPubkey,
			type: 54993,
			payload: Buffer.concat([header, content])
		});
	};
	return { node, requests, discovery, reply };
};

describe('asset discovery when the event loop is busy', () => {
	beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
	afterEach(() => mock.timers.reset());

	it('delivers a queued list and terms reply when a busy turn crosses both deadlines', async () => {
		const { discovery, requests, reply } = setup();
		try {
			const ids = discovery.list(OTHER);
			const terms = discovery.terms(OTHER);
			// Model work on the JS thread. Both deadlines pass before the
			// transport gets another turn to deliver its queued replies.
			setImmediate(() => {
				reply(requests[0], asset);
				reply(requests[1]);
			});
			mock.timers.tick(5100);
			expect(await Promise.all([ids, terms])).to.deep.equal([
				[asset],
				undefined
			]);
		} finally {
			discovery.close();
		}
	});

	it('still times out a silent peer on each page and releases the terms read', async () => {
		const { discovery, requests } = setup();
		try {
			const reads = [
				discovery.list(OTHER),
				discovery.terms(OTHER),
				discovery.offer(OTHER, asset, { skipDescription: true }),
				discovery.hold(OTHER, { assetId: asset })
			].map(rejection);
			mock.timers.tick(5000);
			expect(await Promise.all(reads)).to.deep.equal(
				Array(4).fill('ERR_BEIGNET_LN_TIMEOUT')
			);
			const next = rejection(discovery.terms(OTHER));
			expect(requests.length).to.equal(5);
			mock.timers.tick(2000);
			expect(await next).to.equal('ERR_BEIGNET_LN_TIMEOUT');
		} finally {
			discovery.close();
		}
	});

	it('cancels the extra turn on a reply or shutdown and drops a failed send', async () => {
		const { discovery, node, requests, reply } = setup();
		const clear = mock.method(globalThis, 'clearImmediate');
		const timer = mock.method(globalThis, 'clearTimeout');
		try {
			const ids = discovery.list(OTHER);
			const terms = rejection(discovery.terms(OTHER));
			mock.timers.tick(5000);
			reply(requests[0], asset);
			expect(await ids).to.deep.equal([asset]);
			expect(clear.mock.callCount()).to.equal(1);
			const before = timer.mock.callCount();
			node.sendRawCustomMessage = (): never => {
				throw Error('disconnected');
			};
			expect(
				await discovery.list(OTHER).catch((e: Error) => e.message)
			).to.equal('disconnected');
			expect(timer.mock.callCount()).to.equal(before + 1);
			discovery.close();
			expect(await terms).to.equal('ERR_BEIGNET_LN_NOT_READY');
			expect(clear.mock.callCount()).to.equal(2);
		} finally {
			clear.mock.restore();
			timer.mock.restore();
			discovery.close();
		}
	});
});
