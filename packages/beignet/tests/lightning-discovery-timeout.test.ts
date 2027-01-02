import { expect } from 'chai';
import { mock } from 'node:test';
import { PeerAssetDiscovery } from '../src/lightning-discovery';
import type { IAssetNode } from '../src/lightning-engine';
import { fakeNode, KEY, rejection, type FakeNode } from './lightning-fakes';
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

	for (const afterDeadline of [false, true]) {
		it(`retires only a disconnected peer's reads ${afterDeadline ? 'during the extra turn' : 'before expiry'}`, async () => {
			const { discovery, node, requests, reply } = setup();
			const stop = mock.method(
				globalThis,
				afterDeadline ? 'clearImmediate' : 'clearTimeout'
			);
			try {
				const old = discovery.terms(OTHER);
				const reads = [
					old,
					discovery.list(OTHER),
					discovery.hold(OTHER, { assetId: asset }),
					discovery.offer(OTHER, asset, { skipDescription: true })
				].map(rejection);
				const other = discovery.terms(KEY);
				if (afterDeadline) mock.timers.tick(5000);
				node.emit('peer:disconnect', peerPubkey);
				node.emit('peer:connect', peerPubkey);
				const fresh = discovery.terms(OTHER);
				void fresh.catch(() => undefined);
				void other.catch(() => undefined);
				expect(fresh).not.to.equal(old);
				expect(requests).to.have.length(6);
				expect(await Promise.all(reads)).to.deep.equal(
					Array(4).fill('ERR_BEIGNET_LN_PEER_OFFLINE')
				);
				expect(stop.mock.callCount()).to.equal(4);
				// An old token or finally must not complete or forget the new read.
				reply(requests[0], Buffer.of(1));
				expect(discovery.terms(OTHER)).to.equal(fresh);
				expect(discovery.terms(KEY)).to.equal(other);
				node.emit('raw-custom-message', {
					peerPubkey: KEY.toString('hex'),
					type: 54993,
					payload: requests[4]
				});
				reply(requests[5]);
				expect(await Promise.all([other, fresh])).to.deep.equal([
					undefined,
					undefined
				]);
			} finally {
				stop.mock.restore();
				discovery.close();
			}
			expect(node.listening('peer:disconnect')).to.equal(0);
		});
	}

	it('lets a new read start if the send itself disconnects the peer', async () => {
		const { discovery, node, requests, reply } = setup();
		try {
			const send = node.sendRawCustomMessage;
			node.sendRawCustomMessage = (): void => {
				node.emit('peer:disconnect', peerPubkey);
			};
			const first = rejection(discovery.terms(OTHER));
			node.sendRawCustomMessage = send;
			node.emit('peer:connect', peerPubkey);
			const next = discovery.terms(OTHER);
			expect(requests).to.have.length(1);
			reply(requests[0]);
			expect(await first).to.equal('ERR_BEIGNET_LN_PEER_OFFLINE');
			expect(await next).to.equal(undefined);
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
