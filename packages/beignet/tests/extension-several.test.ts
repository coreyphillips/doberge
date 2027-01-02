import { expect } from 'chai';
import type {
	AssetExtensionCloseCheck,
	AssetExtensionHistory,
	AssetExtensionReceive,
	AssetExtensionRow,
	AssetExtensionSend,
	AssetExtensionSwitchCheck
} from '../src/extension';
import { native } from '../src/lightning-engine';
import {
	allRows,
	asset,
	boot,
	engineFits,
	features,
	ordinary,
	plain,
	PRIMARY,
	unnamed,
	until,
	viewOf,
	type ChannelRow
} from './extension-harness';
import {
	end,
	invoiceFor,
	out,
	payIn,
	START,
	type Asked
} from './extension-payments-fixture';
import {
	A,
	again,
	B,
	brief,
	C,
	channelIds,
	listedBy,
	NOBODYS,
	offerOf,
	openSeveral,
	passOf,
	quoteOf,
	rowOf,
	SATS,
	standing,
	startOf,
	stateOf,
	turned,
	type Several
} from './extension-several-fixture';
import { FEE_SATS, standInHosts, TXID } from './extension-switch-fixture';

/** The primary lists what it offers by the ID. */
const LISTED = [A, B, C].sort();
const STRANGER = '02' + 'ab'.repeat(32);
const NOT_KNOWN = { code: 'ASSET_UNKNOWN', status: 400 };
/** The features of a primary that can do this, and of one that cannot. */
const ABLE = features(462);
const UNABLE = features(35);

const none = (reason: string): object => ({ maxUnits: '0', reason });
/** What a row with nothing in it says. */
const empty = (assetId: string): Record<string, unknown> => ({
	assetId,
	unit: unnamed(assetId),
	offered: true,
	stage: 'none',
	reason: null,
	progress: null,
	balance: {
		units: '0',
		inChannels: '0',
		arriving: '0',
		onChain: '0',
		sending: '0',
		reason: null
	},
	send: none('NO_CHANNEL'),
	receive: none('NO_CHANNEL'),
	onChain: null,
	channels: []
});

describe('several assets in one wallet, in @doberge/beignet/extension', function () {
	this.timeout(60000);
	let undo = (): void => undefined;
	before(function () {
		if (!engineFits()) this.skip();
		undo = standInHosts();
	});
	after(() => undo());
	let running: { stop(): Promise<void> }[] = [];
	const up = async (
		...given: Parameters<typeof openSeveral>
	): Promise<Several> => {
		const several = await openSeveral(...given);
		running.push(several);
		return several;
	};
	const restarted = async (several: Several): Promise<Several> => {
		const next = await again(several);
		running = running.filter((each) => each !== several).concat(next);
		return next;
	};
	afterEach(async () => {
		for (const each of running) await each.stop();
		running = [];
	});
	const history = async (several: Several, unit: string): Promise<string[]> =>
		(
			await several.get<AssetExtensionHistory>(`/history?unit=${unit}`)
		).rows.map((row) =>
			row.kind === 'switch'
				? `switch to ${row.to === 'bitcoin' ? row.to : 'an asset'} ${row.phase}`
				: `${row.kind} ${row.kind === 'swap' ? row.status : row.phase}`
		);
	/** The wallet is paid so many units of an asset. */
	const paidIn = async (
		several: Several,
		assetId: string,
		units: string
	): Promise<AssetExtensionReceive> => {
		const quote = await several.post<{ quoteId: string }>('/receive/quote', {
			assetId,
			amountUnits: units
		});
		const asked = await several.post<AssetExtensionReceive>('/receive', {
			quoteId: quote.quoteId
		});
		const over: Asked = { ...asked, over: several.over(assetId) };
		payIn(several, over, BigInt(units));
		await until(
			async () =>
				(
					await several.get<AssetExtensionReceive>(
						`/receive?paymentHash=${asked.paymentHash}`
					)
				).phase === 'paid',
			'the units for the invoice'
		);
		return asked;
	};
	let seed = 0x50;
	/** The wallet pays an invoice of 1,000 sats in an asset. */
	const pays = async (
		several: Several,
		assetId: string
	): Promise<AssetExtensionSend> => {
		const { bolt11, preimage } = invoiceFor(several, 1_000_000n, ++seed);
		const quote = await several.post<{ quoteId: string; totalUnits: string }>(
			'/send/quote',
			{ assetId, request: bolt11 }
		);
		const sent = several.post<AssetExtensionSend>('/send', {
			quoteId: quote.quoteId,
			maxUnits: quote.totalUnits
		});
		const channel = several.over(assetId).channel;
		await until(() => out({ ...several, channel }).length > 0, 'the payment');
		end({ ...several, channel }, preimage);
		return sent;
	};
	/** Each block of the switch that is under way in a channel, to its last. */
	const confirms = async (
		several: Several,
		place: 'a' | 'b' | 'free',
		quote: { quoteId: string },
		into: Parameters<typeof turned>[2]
	): Promise<void> => {
		const standIn = several.switching[place];
		standIn.moves({ state: 'funded', txid: TXID });
		expect((await standing(several, quote)).phase).to.equal('confirming');
		turned(several, place, into);
		standIn.moves({ state: 'adopted', traded: 'everything' });
		expect((await standing(several, quote)).phase).to.equal('done');
	};

	describe('GET /state', () => {
		it('has one row for each asset that the primary offers or the wallet holds, and none for the ordinary channel', async () => {
			const several = await up();
			await listedBy(several);
			const state = await stateOf(several);
			expect(state.assets.map(brief)).to.have.deep.members([
				[A, true, 'ready', null, '5000000'],
				[B, true, 'ready', null, '300000'],
				[C, true, 'none', null, '0']
			]);
			expect(state.assets.map(({ assetId }) => assetId)).to.deep.equal(LISTED);
			expect(await rowOf(several, C)).to.deep.equal(empty(C));
			expect(state.offers).to.deep.equal({ at: START, reason: null });
			expect(state.unknown).to.deep.equal([]);
			expect(JSON.stringify(state)).to.not.contain(several.ids.ordinary);
		});

		it('says of each asset what there is of it and what a payment carries now, with its channel', async () => {
			const several = await up();
			await listedBy(several);
			const { channels, ...row } = await rowOf(several, B);
			const { channels: _none, ...rest } = empty(B);
			expect(row).to.deep.equal({
				...rest,
				stage: 'ready',
				balance: {
					units: '300000',
					inChannels: '300000',
					arriving: '0',
					onChain: '0',
					sending: '0',
					reason: null
				},
				send: { maxUnits: '300000', reason: null },
				receive: { maxUnits: '200000', reason: null }
			});
			expect(channels).to.have.length(1);
			const { sendablePayments, ...channel } = channels[0];
			expect(sendablePayments).to.be.greaterThan(0);
			expect(channel).to.deep.equal({
				channelId: several.ids.b,
				peer: PRIMARY,
				state: 'open',
				held: false,
				closing: false,
				sats: SATS.b,
				units: '300000',
				receivableUnits: '200000',
				arriving: null,
				switch: null,
				close: null
			});
		});

		it('has the bitcoin that can be switched apart, and never the ordinary channel, whoever has the most in it', async () => {
			const several = await up();
			const { bitcoinChannels } = await stateOf(several);
			expect(bitcoinChannels).to.deep.equal([
				{
					channelId: several.ids.free,
					peer: PRIMARY,
					state: 'open',
					held: false,
					closing: false,
					sats: SATS.free,
					units: null,
					receivableUnits: null,
					sendablePayments: null,
					arriving: null,
					switch: null,
					close: null
				}
			]);
		});

		it('knows no sum where the engine lists none, which is not 0', async () => {
			const several = await up();
			const row = several.channels.find(
				({ channelId }) => channelId.toString('hex') === several.ids.b
			)!;
			Object.assign(row, { localBalanceMsat: 0n, remoteBalanceMsat: 0n });
			expect((await rowOf(several, B)).channels[0].sats).to.equal(null);
			row.remoteBalanceMsat = 300_000_000n;
			expect((await rowOf(several, B)).channels[0].sats).to.equal(0);
		});

		it('adds up the channels of one asset, and says what the best of them carries', async () => {
			const several = await up();
			const second = asset(several, 6, {
				assetId: Buffer.from(B, 'hex'),
				units: [40_000n, 900_000n],
				theirs: true
			});
			const row = await rowOf(several, B);
			expect(channelIds(row.channels)).to.have.members([several.ids.b, second]);
			expect(row).to.deep.include({
				stage: 'ready',
				send: { maxUnits: '340000', reason: null },
				receive: { maxUnits: '900000', reason: null }
			});
			expect(row.balance).to.include({ units: '340000', inChannels: '340000' });
		});

		it('goes by the channel that works, where another one of the asset does not', async () => {
			const several = await up();
			const held = asset(several, 6, {
				assetId: Buffer.from(B, 'hex'),
				units: [40_000n, 0n],
				row: { conversion: { state: 'adopted', held: true } as never }
			});
			several.channels.reverse();
			const row = await rowOf(several, B);
			expect(channelIds(row.channels)).to.deep.equal([several.ids.b, held]);
			expect(row).to.deep.include({ stage: 'ready', reason: null });
			expect(row.send.reason).to.equal(null);
			expect(row.balance.inChannels).to.equal('340000');
		});

		describe('the stage of an asset', () => {
			/** The row of B once its channel is as given, and whether A is as it was. */
			const changed = async (
				change: (several: Several, row: ChannelRow) => void
			): Promise<AssetExtensionRow> => {
				const several = await up();
				await listedBy(several);
				change(
					several,
					several.channels.find(
						({ channelId }) => channelId.toString('hex') === several.ids.b
					)!
				);
				const other = await rowOf(several, A);
				expect(brief(other)).to.deep.equal([A, true, 'ready', null, '5000000']);
				expect(other.send.reason).to.equal(null);
				return rowOf(several, B);
			};

			it('is `closing` while its channel closes, whichever way, and says how far that is', async () => {
				const row = await changed((several, channel) => {
					several.over(B).channel.info.state = 'FORCE_CLOSED';
					channel.state = 'FORCE_CLOSED';
				});
				expect(row).to.deep.include({
					stage: 'closing',
					reason: null,
					send: none('CHANNEL_CLOSING'),
					receive: none('CHANNEL_CLOSING')
				});
				expect(row.progress).to.include({ step: 'closing' });
				expect(row.balance).to.deep.include({
					inChannels: '0',
					arriving: '300000',
					units: '300000'
				});
				expect(row.channels[0]).to.deep.include({
					closing: true,
					units: '300000',
					arriving: { units: '300000', since: START, reason: null }
				});
				expect(row.channels[0].close).to.include({ phase: 'forced' });
			});

			it('is `wrong` where a person has to hear of it, and why', async () => {
				const held = await changed((_, channel) => {
					Object.defineProperty(channel, 'conversion', {
						value: { state: 'adopted', held: true }
					});
				});
				expect(held).to.deep.include({
					stage: 'wrong',
					reason: 'CHANNEL_HELD',
					progress: null,
					send: none('CHANNEL_HELD')
				});
				expect(held.balance.units).to.equal('300000');
				const failed = await changed((several, channel) => {
					several.over(B).channel.info.state = 'ERRORED';
					channel.state = 'ERRORED';
				});
				expect(failed).to.deep.include({
					stage: 'wrong',
					reason: 'CHANNEL_FAILED',
					send: none('CHANNEL_FAILED')
				});
			});

			it('stays `ready` while the primary is away, which passes', async () => {
				const several = await up();
				await listedBy(several);
				several.node.peers.pop();
				for (const assetId of [A, B])
					expect(await rowOf(several, assetId)).to.deep.include({
						stage: 'ready',
						reason: null,
						send: none('PEER_UNREACHABLE'),
						receive: none('PEER_UNREACHABLE')
					});
			});

			it('is `wrong` where the ledger of its channel does not read, and the channel is in its row by the switch that made it', async () => {
				const several = await up();
				await listedBy(several);
				const quote = await quoteOf(several, 'bitcoin', C);
				await startOf(several, quote);
				await confirms(several, 'free', quote, {
					assetId: C,
					units: [900n, 100n],
					sats: 6_600
				});
				// The ledger of it is gone, and with it the name of the asset.
				const store = viewOf(several.rows);
				const keys = Object.keys(allRows(several.rows)).filter(
					(key) => key.startsWith('ln/') && key.includes(several.ids.free)
				);
				expect(keys).to.not.deep.equal([]);
				for (const key of keys) store.delete(key);
				const state = await stateOf(several);
				const row = state.assets.find(({ assetId }) => assetId === C)!;
				expect(row).to.deep.include({
					stage: 'wrong',
					reason: 'RECORDS_UNREADABLE',
					send: { maxUnits: null, reason: 'RECORDS_UNREADABLE' }
				});
				expect(row.balance).to.deep.include({
					units: null,
					inChannels: null,
					reason: 'RECORDS_UNREADABLE'
				});
				expect(channelIds(row.channels)).to.deep.equal([several.ids.free]);
				expect(state.unknown).to.deep.equal([]);
			});
		});

		it('has a channel whose asset nobody can name in `unknown`, and in no row', async () => {
			const several = await up();
			const lost = asset(several, 6, { units: null });
			const { assets, unknown } = await stateOf(several);
			expect(channelIds(unknown)).to.deep.equal([lost]);
			expect(unknown[0]).to.include({ state: 'open', units: null });
			expect(
				assets.flatMap(({ channels }) => channelIds(channels))
			).to.have.members([several.ids.a, several.ids.b]);
		});

		describe('what the primary offers', () => {
			it('is kept over a restart and while it is away, and says from when it is', async () => {
				const first = await up();
				await listedBy(first);
				first.node.peers.length = 0;
				const several = await restarted(first);
				several.clock.ms += 3_600_000;
				const state = await stateOf(several);
				expect(state.offers).to.deep.equal({
					at: START,
					reason: 'PEER_UNREACHABLE'
				});
				expect(state.assets.map(brief)).to.deep.include([
					C,
					true,
					'none',
					null,
					'0'
				]);
			});

			it('is asked for again every two minutes, by a pass, and the app is told when it changed', async () => {
				const several = await up();
				await listedBy(several);
				const asks = (): number =>
					several.primary.asked.filter((what) => what === 'ids').length;
				const before = asks();
				await passOf(several);
				expect(asks()).to.equal(before);
				several.primary.offers.pop();
				several.clock.ms += 120_001;
				several.events.length = 0;
				several.node.emit('block:processed', 122);
				await until(
					async () =>
						(await stateOf(several)).assets.every(
							({ assetId }) => assetId !== C
						),
					'the new list'
				);
				expect(asks()).to.equal(before + 1);
				await until(
					() => several.events.some(({ name }) => name === 'assets:state'),
					'the word to the app'
				);
				// One that the wallet holds nothing of goes with its offer.
				expect(
					(await stateOf(several)).assets.map(({ assetId }) => assetId)
				).to.have.members([A, B]);
			});

			it('is unknown before it has ever said so, and what the wallet holds is shown all the same', async () => {
				const several = await up({ primaryPeer: () => undefined });
				const state = await stateOf(several);
				expect(state.offers).to.deep.equal({ at: null, reason: 'NO_PRIMARY' });
				expect(state.bitcoinChannels).to.deep.equal([]);
				expect(state.assets.map(brief)).to.have.deep.members([
					[A, null, 'ready', null, '5000000'],
					[B, null, 'ready', null, '300000']
				]);
			});

			it('is none where the primary cannot do this at all, told at once and apart from one that is away', async () => {
				const several = await up();
				several.node.peers[0].remoteInit = { features: ABLE };
				await listedBy(several);
				expect((await stateOf(several)).offers!.reason).to.equal(null);
				several.node.peers[0].remoteInit = { features: UNABLE };
				const state = await stateOf(several);
				expect(state.offers).to.deep.equal({
					at: null,
					reason: 'PRIMARY_UNSUPPORTED'
				});
				expect(state.assets.map(brief)).to.have.deep.members([
					[A, false, 'ready', null, '5000000'],
					[B, false, 'ready', null, '300000']
				]);
				// It is not asked then.
				several.primary.asked.length = 0;
				several.clock.ms += 120_001;
				await passOf(several);
				expect(several.primary.asked).to.not.include('ids');
				// What it once offered is not offered by it while it is away either.
				several.node.peers.splice(0);
				expect((await stateOf(several)).offers).to.deep.equal({
					at: null,
					reason: 'PEER_UNREACHABLE'
				});
			});

			it('says that it does not answer, where it is connected and is silent', async () => {
				const several = await up();
				await listedBy(several);
				several.primary.silent = true;
				several.clock.ms += 120_001;
				several.node.emit('block:processed', 121);
				await until(
					async () =>
						(await stateOf(several)).offers!.reason === 'PEER_UNREACHABLE',
					'the word that it is silent',
					// An ask is given up after five.
					8
				);
				expect((await stateOf(several)).offers!.at).to.equal(START);
			});

			it('is not what another primary said', async () => {
				let primary = PRIMARY;
				const several = await up({ primaryPeer: () => primary });
				await listedBy(several);
				primary = STRANGER;
				const state = await stateOf(several);
				expect(state.offers).to.deep.equal({
					at: null,
					reason: 'PEER_UNREACHABLE'
				});
				expect(state.assets.map(brief)).to.have.deep.members([
					[A, null, 'ready', null, '5000000'],
					[B, null, 'ready', null, '300000']
				]);
			});
		});

		it('has a primary show the channels of all its wallets, and no offers of another', async () => {
			const booted = await boot({ role: 'primary', now: () => START }, {});
			running.push(booted);
			await until(
				async () => (await booted.get<{ ready: boolean }>('/info')).ready
			);
			const other = Buffer.from(B, 'hex');
			const ids = [
				asset(booted, 2, { assetId: other, units: [700n, 300n] }),
				asset(booted, 3, {
					assetId: other,
					units: [50n, 50n],
					info: { peerPubkey: STRANGER },
					row: { peerPubkey: STRANGER }
				})
			];
			const free = plain(booted, 4, { peerPubkey: STRANGER });
			ordinary(booted, 9, { peerPubkey: STRANGER });
			const { assets, bitcoinChannels, offers } = await stateOf(booted);
			expect(offers).to.equal(null);
			expect(assets.map(brief)).to.deep.equal([
				[B, false, 'ready', null, '750']
			]);
			expect(channelIds(assets[0].channels)).to.have.members(ids);
			expect(channelIds(bitcoinChannels)).to.deep.equal([free]);
		});
	});

	describe('an asset that is not named, or that nobody knows', () => {
		it('is refused with one code, by every route that acts on one', async () => {
			const several = await up();
			await listedBy(several);
			const invoice = invoiceFor(several, 1_000_000n, 0x31).bolt11;
			const posts: [string, string, object][] = [
				['/receive/quote', 'assetId', { amountUnits: '25' }],
				['/send/quote', 'assetId', { request: invoice }],
				['/onchain/send/quote', 'assetId', { address: 'taprt1' }],
				['/switch/quote', 'to', { from: 'bitcoin' }],
				['/switch/quote', 'from', { to: 'bitcoin' }]
			];
			for (const [route, name, body] of posts)
				for (const wrong of [undefined, null, '', 'bitcoins', 7, NOBODYS])
					expect(
						await several.refused(route, {
							...body,
							...(wrong === undefined ? {} : { [name]: wrong })
						}),
						`${route} ${name} ${String(wrong)}`
					).to.include(NOT_KNOWN);
			for (const query of [
				'/switch?from=bitcoin',
				'/switch?to=bitcoin',
				`/switch?from=bitcoin&to=${NOBODYS}`,
				`/switch?from=${NOBODYS}&to=bitcoin`,
				'/switch?from=bitcoin&to=',
				'/history',
				'/history?unit=',
				'/history?unit=sats',
				`/history?unit=${NOBODYS}`
			])
				expect(await several.refused(query), query).to.include(NOT_KNOWN);
		});

		it('has bitcoin on exactly one side of a switch', async () => {
			const several = await up();
			for (const [from, to] of [
				['bitcoin', 'bitcoin'],
				[A, B],
				[A, A]
			]) {
				const wrong = { code: 'INVALID_PARAMS', status: 400 };
				expect(
					await several.refused('/switch/quote', { from, to }),
					`${from} ${to}`
				).to.include(wrong);
				expect(
					await several.refused(`/switch?from=${from}&to=${to}`)
				).to.include(wrong);
			}
		});

		it('is let through to the primary where that has never said what it offers', async () => {
			const several = await up({}, { silent: true });
			expect(
				await several.refused('/receive/quote', {
					assetId: NOBODYS,
					amountUnits: '25'
				})
			).to.include({ code: 'NO_CHANNEL' });
			expect(
				await several.get<AssetExtensionSwitchCheck>(
					`/switch?from=bitcoin&to=${NOBODYS}`
				)
			).to.include({ can: true });
		});

		it('is taken in either case', async () => {
			const several = await up();
			const { assetId } = await several.post<{ assetId: string }>(
				'/receive/quote',
				{ assetId: B.toUpperCase(), amountUnits: '25' }
			);
			expect(assetId).to.equal(B);
		});
	});

	describe('payments', () => {
		it('come in and go out in each asset over the channel of that asset, and change nothing of the other', async () => {
			const several = await up();
			await listedBy(several);
			for (const [assetId, other] of [
				[B, A],
				[A, B]
			]) {
				const before = await rowOf(several, other);
				await paidIn(several, assetId, '25');
				const sent = await pays(several, assetId);
				expect(sent).to.include({ assetId, phase: 'paid' });
				expect(await rowOf(several, other)).to.deep.equal(before);
			}
			// Each HTLC was in the channel of its asset.
			for (const assetId of [A, B])
				expect(several.over(assetId).channel.info.nextLocalHtlcId).to.equal(1n);
			expect(await history(several, A)).to.deep.equal([
				'send paid',
				'receive paid'
			]);
			expect(await history(several, B)).to.deep.equal([
				'send paid',
				'receive paid'
			]);
			expect(await history(several, 'bitcoin')).to.deep.equal([]);
		});

		it('name their asset to the app', async () => {
			const several = await up();
			await listedBy(several);
			several.events.length = 0;
			await paidIn(several, B, '25');
			await pays(several, A);
			const told = (kind: string): unknown[] => [
				...new Set(
					several.events
						.filter(({ name }) => name === `assets:${kind}`)
						.map(({ data }) => (data as { assetId: string }).assetId)
				)
			];
			expect(told('receive')).to.deep.equal([B]);
			expect(told('payment')).to.deep.equal([A]);
		});

		it('are as large as the channel of that asset carries, and no larger', async () => {
			const several = await up();
			await listedBy(several);
			// A has room for a million, and B for 200,000.
			const over = { assetId: B, amountUnits: '200001' };
			expect(await several.refused('/receive/quote', over)).to.deep.include({
				code: 'INSUFFICIENT_INBOUND',
				details: { maxUnits: '200000' }
			});
			expect(several.primary.asked).to.not.include('quote');
			expect(
				await several.post('/receive/quote', { ...over, assetId: A })
			).to.include({ amountUnits: '200001' });
			// B has 300,000 units, and A five million.
			const { bolt11: request } = invoiceFor(several, 4_000_000_000n, 0x33);
			expect(
				await several.refused('/send/quote', { assetId: B, request })
			).to.include({ code: 'INSUFFICIENT_OUTBOUND' });
			expect(
				await several.post('/send/quote', { assetId: A, request })
			).to.include({ amountUnits: '400000' });
		});

		it('wait in the one while the other works', async () => {
			const several = await up();
			await listedBy(several);
			several.over(B).channel.info.state = 'AWAITING_REESTABLISH';
			const request = invoiceFor(several, 1_000_000n, 0x34).bolt11;
			for (const [route, body] of [
				['/receive/quote', { amountUnits: '25' }],
				['/send/quote', { request }]
			] as const) {
				expect(
					await several.refused(route, { ...body, assetId: B })
				).to.include({ code: 'CHANNEL_SETTLING' });
				expect(
					await several.post(route, { ...body, assetId: A })
				).to.have.property('quoteId');
				expect(
					await several.refused(route, { ...body, assetId: C })
				).to.include({ code: 'NO_CHANNEL' });
			}
		});
	});

	describe('switches', () => {
		it('make a third asset of the bitcoin, while both others go on, and bitcoin of it again', async () => {
			const several = await up();
			await listedBy(several);
			const quote = await quoteOf(several, 'bitcoin', C);
			expect(quote).to.include({
				channelId: several.ids.free,
				from: 'bitcoin',
				to: C
			});
			expect(await startOf(several, quote)).to.include({
				id: quote.quoteId,
				channelId: several.ids.free,
				assetId: C,
				from: 'bitcoin',
				to: C,
				phase: 'agreeing'
			});
			const going = await stateOf(several);
			expect(going.bitcoinChannels).to.deep.equal([]);
			const row = going.assets.find(({ assetId }) => assetId === C)!;
			expect(row).to.deep.include({
				stage: 'setting-up',
				reason: null,
				progress: {
					step: 'switching',
					confirmations: null,
					needed: 3,
					reason: null,
					since: null
				},
				send: none('SWITCH_IN_PROGRESS'),
				receive: none('SWITCH_IN_PROGRESS')
			});
			expect(row.balance).to.include({ units: '0', inChannels: '0' });
			expect(channelIds(row.channels)).to.deep.equal([several.ids.free]);
			expect(row.channels[0].switch).to.include({ id: quote.quoteId });
			// The others are paid and pay meanwhile.
			await paidIn(several, A, '10');
			await pays(several, B);

			await confirms(several, 'free', quote, {
				assetId: C,
				units: [900n, 100n],
				sats: 6_600
			});
			expect(brief(await rowOf(several, C))).to.deep.equal([
				C,
				true,
				'ready',
				null,
				'900'
			]);

			const back = await quoteOf(several, C, 'bitcoin');
			expect(back).to.include({
				channelId: several.ids.free,
				from: C,
				to: 'bitcoin',
				mostSats: null,
				receiveUnits: null
			});
			expect(back.gives).to.include({ assetId: C });
			await startOf(several, back);
			expect(await rowOf(several, C)).to.deep.include({
				stage: 'closing',
				send: none('SWITCH_IN_PROGRESS')
			});
			expect((await rowOf(several, C)).progress).to.include({
				step: 'switching-back'
			});
			expect((await rowOf(several, C)).balance.units).to.equal('900');
			await confirms(several, 'free', back, 9_000);
			const state = await stateOf(several);
			expect(channelIds(state.bitcoinChannels)).to.deep.equal([
				several.ids.free
			]);
			expect(state.bitcoinChannels[0].sats).to.equal(9_000);
			expect(await rowOf(several, C)).to.deep.equal(empty(C));
			expect(await history(several, C)).to.deep.equal([
				'switch to bitcoin done',
				'switch to an asset done'
			]);
			expect(await history(several, 'bitcoin')).to.deep.equal([
				'switch to bitcoin done',
				'switch to an asset done'
			]);
			expect(await history(several, A)).to.deep.equal(['receive paid']);
		});

		it('have a quote for each channel, and one that runs is in the way of its own channel alone', async () => {
			const several = await up();
			await listedBy(several);
			const there = await quoteOf(several, 'bitcoin', C);
			const back = await quoteOf(several, A, 'bitcoin');
			expect(back).to.include({ channelId: several.ids.a, from: A });
			// Each is given again until it ends.
			expect((await quoteOf(several, 'bitcoin', C)).quoteId).to.equal(
				there.quoteId
			);
			expect((await quoteOf(several, A, 'bitcoin')).quoteId).to.equal(
				back.quoteId
			);
			await startOf(several, back);
			expect(
				await several.refused('/switch/quote', { from: A, to: 'bitcoin' })
			).to.include({ code: 'SWITCH_IN_PROGRESS' });
			await startOf(several, there);
			for (const [quote, assetId] of [
				[there, C],
				[back, A]
			] as const)
				expect(await standing(several, quote)).to.include({
					id: quote.quoteId,
					assetId,
					phase: 'agreeing'
				});
			expect(brief(await rowOf(several, A))[2]).to.equal('closing');
			expect(brief(await rowOf(several, B))[2]).to.equal('ready');
			expect(brief(await rowOf(several, C))[2]).to.equal('setting-up');
			expect(
				await several.get<AssetExtensionSwitchCheck>(
					`/switch?from=${B}&to=bitcoin`
				)
			).to.include({ can: true, channelId: several.ids.b });
		});

		it('go on after a restart, each by its own quote, and are told with their asset', async () => {
			const first = await up();
			await listedBy(first);
			const there = await quoteOf(first, 'bitcoin', C);
			const back = await quoteOf(first, B, 'bitcoin');
			const several = await restarted(first);
			expect((await quoteOf(several, 'bitcoin', C)).quoteId).to.equal(
				there.quoteId
			);
			await startOf(several, there);
			await startOf(several, back);
			for (const place of ['free', 'b'] as const)
				several.switching[place].moves({ state: 'funded', txid: TXID });
			const last = await restarted(several);
			last.events.length = 0;
			for (const quote of [there, back])
				expect(await standing(last, quote)).to.include({ phase: 'confirming' });
			turned(last, 'b', 40_000);
			last.switching.b.moves({ state: 'adopted', traded: 'everything' });
			expect((await standing(last, back)).phase).to.equal('done');
			expect((await standing(last, there)).phase).to.equal('confirming');
			expect(
				last.events
					.filter(({ name }) => name === 'assets:switch')
					.map(({ data }) => data as { id: string; assetId: string })
					.filter(({ id }) => id === back.quoteId)
					.every(({ assetId }) => assetId === B)
			).to.equal(true);
		});

		it('are looked after in each channel, whatever began later in another one', async () => {
			const several = await up();
			await listedBy(several);
			const first = await quoteOf(several, A, 'bitcoin');
			await startOf(several, first);
			turned(several, 'a', 40_000);
			several.switching.a.moves({
				state: 'adopted',
				txid: TXID,
				traded: 'everything'
			});
			expect((await standing(several, first)).phase).to.equal('done');
			// One that the engine did not take, as far as it said.
			several.switching.free.goes = 'refused';
			const second = await quoteOf(several, 'bitcoin', C, {
				channelId: several.ids.free
			});
			expect(
				await several.refused('/switch/start', { quoteId: second.quoteId })
			).to.include({ code: 'SWITCH_FAILED' });
			expect((await standing(several, second)).phase).to.equal('returned');
			several.clock.ms += 1_000;
			const third = await quoteOf(several, B, 'bitcoin');
			await startOf(several, third);
			several.events.length = 0;
			/** The last phase that the app was told of each. */
			const heard = (): Map<string, string> =>
				new Map(
					several.events
						.filter(({ name }) => name === 'assets:switch')
						.map(({ data }) => data as { id: string; phase: string })
						.map(({ id, phase }) => [id, phase])
				);
			// A reorganization takes the first one back.
			several.switching.a.moves({ held: true, traded: undefined });
			await until(() => heard().size > 0, 'the word of the first');
			expect([...heard()]).to.deep.equal([[first.quoteId, 'uncertain']]);
			// The second went on after all.
			several.switching.free.moves({
				attempt: '99'.repeat(32),
				quoteId: second.quoteId,
				to: C,
				state: 'funded',
				txid: TXID,
				agreed: true
			});
			await until(() => heard().size > 1, 'the word of the second');
			expect(heard().get(second.quoteId)).to.equal('confirming');
			expect((await standing(several, third)).phase).to.equal('agreeing');
		});

		it('take the channel with the most of the wallet\u{2019}s bitcoin in it, or the one that is named, and never an ordinary one', async () => {
			const several = await up();
			await listedBy(several);
			const larger = plain(several, 5, {
				...several.channels.find(
					({ channelId }) => channelId.toString('hex') === several.ids.free
				),
				channelId: Buffer.alloc(32, 5),
				conversion: undefined,
				localBalanceMsat: 90_000_000n
			});
			const ask = (more = ''): Promise<AssetExtensionSwitchCheck> =>
				several.get(`/switch?from=bitcoin&to=${C}${more}`);
			expect((await ask()).channelId).to.equal(larger);
			expect((await ask(`&channelId=${several.ids.free}`)).channelId).to.equal(
				several.ids.free
			);
			for (const id of [several.ids.ordinary, several.ids.a, 'f6'.repeat(32)])
				expect(await ask(`&channelId=${id}`), id).to.include({
					can: false,
					reason: 'NO_CHANNEL',
					channelId: null
				});
			expect(
				await several.refused('/switch/quote', {
					from: 'bitcoin',
					to: C,
					channelId: several.ids.ordinary
				})
			).to.include({ code: 'NO_CHANNEL' });
		});

		it('take a channel of their own where two hold bitcoin, and the same one again while its quote is live', async () => {
			const several = await up();
			await listedBy(several);
			turned(several, 'b', 40_000);
			const two = channelIds((await stateOf(several)).bitcoinChannels);
			expect(two).to.have.members([several.ids.free, several.ids.b]);
			const toC = await quoteOf(several, 'bitcoin', C);
			expect(toC.channelId).to.equal(two[0]);
			several.clock.ms += 60_000;
			expect(
				await several.get<AssetExtensionSwitchCheck>(
					`/switch?from=bitcoin&to=${B}`
				)
			).to.include({ can: true, channelId: two[1] });
			const toB = await quoteOf(several, 'bitcoin', B);
			expect(toB.channelId).to.equal(two[1]);
			expect((await quoteOf(several, 'bitcoin', C)).quoteId).to.equal(
				toC.quoteId
			);
			// The one that is named is asked for, and its quote is in the way.
			expect(
				await several.refused('/switch/quote', {
					from: 'bitcoin',
					to: B,
					channelId: two[0]
				})
			).to.include({ code: 'SWITCH_BUSY' });
			// The first has no quote any more, and the second still has its own.
			several.clock.ms += 61_000;
			expect((await quoteOf(several, 'bitcoin', B)).quoteId).to.equal(
				toB.quoteId
			);
			// A channel that closes is taken by none, whatever it was quoted.
			several.channels.find(
				({ channelId }) => channelId.toString('hex') === two[1]
			)!.state = 'SHUTTING_DOWN';
			expect((await quoteOf(several, 'bitcoin', B)).channelId).to.equal(two[0]);
		});

		it('have nothing to do where the asset has a channel already, and no channel where none holds bitcoin', async () => {
			const several = await up();
			await listedBy(several);
			expect(
				await several.refused('/switch/quote', { from: 'bitcoin', to: A })
			).to.include({ code: 'SWITCH_NOTHING' });
			expect(
				await several.refused('/switch/quote', { from: C, to: 'bitcoin' })
			).to.include({ code: 'NO_CHANNEL' });
			const quote = await quoteOf(several, 'bitcoin', C);
			await startOf(several, quote);
			expect(
				await several.refused('/switch/quote', { from: 'bitcoin', to: C })
			).to.include({ code: 'SWITCH_IN_PROGRESS' });
			await confirms(several, 'free', quote, {
				assetId: C,
				units: [900n, 100n],
				sats: 6_600
			});
			several.primary.offers.push(offerOf(NOBODYS));
			several.clock.ms += 120_001;
			await listedBy(several);
			await until(async () =>
				(await stateOf(several)).assets.some(
					({ assetId }) => assetId === NOBODYS
				)
			);
			expect(
				await several.refused('/switch/quote', { from: 'bitcoin', to: NOBODYS })
			).to.include({ code: 'NO_CHANNEL' });
		});

		it('name the invoices that nobody can pay afterwards: those of that asset alone, and none in bitcoin while an ordinary channel takes them', async () => {
			const several = await up();
			await listedBy(several);
			for (const [assetId, count] of [
				[A, 2],
				[B, 1]
			] as const)
				for (let i = 0; i < count; i++) {
					const { quoteId } = await several.post<{ quoteId: string }>(
						'/receive/quote',
						{ assetId, amountUnits: '25' }
					);
					await several.post('/receive', { quoteId });
				}
			const warnings = async (from: string, to: string): Promise<unknown> =>
				(
					await several.get<AssetExtensionSwitchCheck>(
						`/switch?from=${from}&to=${to}`
					)
				).warnings;
			const unpaid = (count: number): object[] => [
				{ code: 'UNPAID_INVOICES', count }
			];
			expect(await warnings(A, 'bitcoin')).to.deep.equal(unpaid(2));
			expect(await warnings(B, 'bitcoin')).to.deep.equal(unpaid(1));
			const paymentHash = Buffer.alloc(32, 0x61);
			several.node.payments.set(paymentHash.toString('hex'), {
				paymentHash,
				direction: native.node.PaymentDirection.INCOMING,
				status: native.node.PaymentStatus.PENDING
			} as never);
			several.node.listInvoices = (): unknown[] => [
				{
					paymentHash: paymentHash.toString('hex'),
					bolt11: 'lnbcrt1',
					createdAt: START / 1000,
					expiry: 3_600
				}
			];
			expect(await warnings('bitcoin', C)).to.deep.equal([]);
			// Without any other channel for bitcoin they are in the way.
			several.channels.splice(
				several.channels.findIndex(
					({ channelId }) => channelId.toString('hex') === several.ids.ordinary
				),
				1
			);
			expect(await warnings('bitcoin', C)).to.deep.equal(unpaid(1));
		});

		it('say what the channel lacks, by what it needs alone: no number is the least', async () => {
			const several = await up();
			await listedBy(several);
			const needs = { side: 'local' as const, satoshis: 1_234n };
			// The host calls it nothing to trade, and says what would be enough.
			several.switching.free.no = { reason: 'nothing', needs };
			expect(
				await several.get<AssetExtensionSwitchCheck>(
					`/switch?from=bitcoin&to=${C}`
				)
			).to.deep.include({
				can: false,
				reason: 'SWITCH_BELOW_LIMIT',
				needs: { side: 'wallet', sats: 1_234 }
			});
			expect(
				await several.refused('/switch/quote', { from: 'bitcoin', to: C })
			).to.deep.include({
				code: 'SWITCH_BELOW_LIMIT',
				details: { needs: { side: 'wallet', sats: 1_234 } }
			});
			several.switching.free.no = { reason: 'nothing' };
			expect(
				await several.get<AssetExtensionSwitchCheck>(
					`/switch?from=bitcoin&to=${C}`
				)
			).to.deep.include({ can: false, reason: 'SWITCH_NOTHING', needs: null });
		});

		it('need what today\u{2019}s fee takes, where the host would go by a lower one', async () => {
			const several = await up();
			await listedBy(several);
			const row = several.channels.find(
				({ channelId }) => channelId.toString('hex') === several.ids.free
			)!;
			const holds = (own: bigint): void =>
				void Object.assign(row, {
					localBalanceMsat: own,
					remoteBalanceMsat: 300_000_000n - own
				});
			for (const [own, sats] of [
				[10_000_000n, 1_051],
				// The fee, and what the channel keeps. With no more there is nothing to trade.
				[11_050_000n, 1],
				[11_051_000n, null]
			] as const) {
				holds(own);
				expect(
					await several.get<AssetExtensionSwitchCheck>(
						`/switch?from=bitcoin&to=${C}`
					),
					String(own)
				).to.deep.include({
					channelId: several.ids.free,
					can: sats === null,
					reason: sats === null ? null : 'SWITCH_BELOW_LIMIT',
					needs: sats === null ? null : { side: 'wallet', sats }
				});
			}
			holds(10_000_000n);
			several.wallet.feeEstimates = {
				...several.wallet.feeEstimates,
				fast: 2
			};
			expect(
				await several.get<AssetExtensionSwitchCheck>(
					`/switch?from=bitcoin&to=${C}`
				)
			).to.include({ can: true, reason: null });
		});

		it('cost what they cost: the quote says the fee, and a small amount needs no word of the person\u{2019}s', async () => {
			const several = await up();
			await listedBy(several);
			several.switching.free.trade = {
				about: { units: 4_000n, bitcoinMsat: 4_900_000n },
				exact: { units: 4_000n, bitcoinMsat: 4_900_000n },
				receiveUnits: 250_000n
			};
			expect(await quoteOf(several, 'bitcoin', C)).to.deep.include({
				gives: { sats: 4_900 },
				feeSats: FEE_SATS,
				receiveUnits: '250000',
				mostSats: null
			});
		});
	});

	describe('closes', () => {
		it('end one asset while the other goes on', async () => {
			const several = await up();
			await listedBy(several);
			await paidIn(several, A, '10');
			const check = await several.get<AssetExtensionCloseCheck>(
				`/close?channelId=${several.ids.b}`
			);
			expect(check.gets).to.include({ assetId: B, units: '300000' });
			const row = several.channels.find(
				({ channelId }) => channelId.toString('hex') === several.ids.b
			)!;
			several.over(B).channel.info.state = 'FORCE_CLOSED';
			row.state = 'FORCE_CLOSED';
			several.node.emit('block:processed', 121);
			await until(
				async () => (await history(several, B)).length === 1,
				'the row of the close'
			);
			expect(await history(several, B)).to.deep.equal(['close forced']);
			expect(await history(several, A)).to.deep.equal(['receive paid']);
			await paidIn(several, A, '20');
			expect(await pays(several, A)).to.include({ phase: 'paid' });
			expect(
				await several.refused('/receive/quote', {
					assetId: B,
					amountUnits: '25'
				})
			).to.include({ code: 'CHANNEL_CLOSING' });
			// Its units come home, and a new channel can take the asset meanwhile.
			expect(await quoteOf(several, 'bitcoin', B)).to.include({
				channelId: several.ids.free,
				to: B
			});
		});

		it('name the invoices of that asset alone', async () => {
			const several = await up();
			await listedBy(several);
			several.node.peers[0].remoteInit = { features: features(462, 466) };
			Object.assign(several.node, {
				getLocalFeatures: () => features(462, 466)
			});
			const { quoteId } = await several.post<{ quoteId: string }>(
				'/receive/quote',
				{ assetId: A, amountUnits: '25' }
			);
			await several.post('/receive', { quoteId });
			const codes = async (id: string): Promise<string[]> =>
				(
					await several.get<AssetExtensionCloseCheck>(`/close?channelId=${id}`)
				).warnings.map(({ code }) => code);
			expect(await codes(several.ids.a)).to.include('UNPAID_INVOICES');
			expect(await codes(several.ids.b)).to.not.include('UNPAID_INVOICES');
		});
	});

	describe('GET /history', () => {
		it('goes through the acts of one unit page by page, past those of the others', async () => {
			const several = await up();
			await listedBy(several);
			for (let i = 0; i < 3; i++) {
				await paidIn(several, A, '10');
				await paidIn(several, B, '20');
			}
			const pages: string[][] = [];
			let before = '';
			do {
				const { rows, next } = await several.get<AssetExtensionHistory>(
					`/history?unit=${B}&limit=2${before}`
				);
				pages.push(
					rows.map(
						(row) =>
							`${row.assetId} ${row.kind === 'swap' ? row.gets : row.units}`
					)
				);
				before = next === null ? '' : `&before=${next}`;
			} while (before);
			expect(pages).to.deep.equal([[`${B} 20`, `${B} 20`], [`${B} 20`]]);
		});

		it('still has the acts of an asset that is neither offered nor held any more', async () => {
			const several = await up({}, { offers: [A, C] });
			await listedBy(several);
			await paidIn(several, B, '20');
			turned(several, 'b', 40_000);
			expect(
				(await stateOf(several)).assets.map(({ assetId }) => assetId)
			).to.not.include(B);
			expect(await history(several, B)).to.deep.equal(['receive paid']);
			expect(
				await several.refused('/receive/quote', {
					assetId: B,
					amountUnits: '25'
				})
			).to.include(NOT_KNOWN);
		});
	});

	describe('a database of the release before', () => {
		/** What 0.2.0 wrote of a switch that had begun, and of its quote. */
		const released = (several: Several): void => {
			const rows = viewOf(several.rows);
			const standIn = several.switching.free;
			const quote = {
				quoteId: '1a'.repeat(32),
				gives: { sats: 589_501 },
				getsAbout: { assetId: C, units: '5890000' },
				feeSats: 4_500,
				feeFromBalanceSats: 0,
				keepsSats: 10_499,
				receiveUnits: '2000000',
				expiresAt: START + 120_000,
				channelId: several.ids.free,
				peer: PRIMARY,
				to: C,
				assetId: C,
				satPerVbyte: 6,
				holds: '10000000'
			};
			rows.set('app/1/switch/quote', JSON.stringify(quote));
			rows.set(
				'app/1/history/0000000000000001',
				JSON.stringify({
					row: {
						kind: 'switch',
						phase: 'confirming',
						units: '5889992',
						sats: 589_501,
						gives: { sats: 589_501 },
						gets: { assetId: C, units: '5889992' },
						receiveUnits: '2000000',
						feeFromBalanceSats: 0,
						satPerVbyte: 6,
						txid: TXID,
						confirmations: 1,
						needed: 3,
						held: false,
						reason: null,
						id: '1a'.repeat(32),
						to: C,
						assetId: C,
						feeSats: 4_500,
						since: null,
						at: START - 60_000,
						updatedAt: START - 30_000
					},
					own: {
						channelId: several.ids.free,
						peer: PRIMARY,
						attempt: 'a1'.repeat(32)
					},
					open: true
				})
			);
			rows.set(
				'stand-in2',
				JSON.stringify([
					{
						attempt: 'a1'.repeat(32),
						quoteId: '1a'.repeat(32),
						to: C,
						agreed: true,
						state: 'funded',
						txid: TXID
					}
				])
			);
			expect(standIn.newest).to.include({ state: 'funded' });
		};

		it('opens, and its switch goes on in the row of its asset', async () => {
			const first = await up();
			await first.stop();
			released(first);
			const several = await restarted(first);
			await listedBy(several);
			const row = await rowOf(several, C);
			expect(row).to.include({ stage: 'setting-up' });
			expect(row.channels[0].switch).to.include({
				id: '1a'.repeat(32),
				from: 'bitcoin',
				to: C,
				assetId: C,
				channelId: several.ids.free,
				at: START - 60_000
			});
			turned(several, 'free', {
				assetId: C,
				units: [5_889_992n, 2_000_000n],
				sats: 6_600
			});
			several.switching.free.moves({ state: 'adopted', traded: 'everything' });
			expect(brief(await rowOf(several, C))).to.deep.equal([
				C,
				true,
				'ready',
				null,
				'5889992'
			]);
			await passOf(several);
			expect(await history(several, C)).to.deep.equal([
				'switch to an asset done'
			]);
			expect(await quoteOf(several, C, 'bitcoin')).to.include({ from: C });
		});
	});
});
