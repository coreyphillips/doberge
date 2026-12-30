import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { lightning, type rfq } from 'doberge';
import { formatHeight } from '../../../tests/unit/joint_format';
import {
	createAssetLightningHost,
	lightningStore,
	type AssetConversionChange,
	type AssetConversionStatusView,
	type AssetLightningHost,
	type AssetLightningService
} from '../src/lightning';
import { conversionTermsDigest } from '../src/lightning-conversion-terms';
import { ConversionWatch } from '../src/lightning-conversion-watch';
import {
	conversionToldKey,
	readToldConversion
} from '../src/lightning-dual-conversion-store';
import type {
	ConversionChannelInfo,
	IAssetConversionTermsContext,
	IConversionStatus
} from '../src/lightning-engine';
import type { AssetPayments } from '../src/lightning-payments';
import {
	conversionAccepted,
	ownedRecords
} from './lightning-conversion-fixture';
import {
	ATTEMPT_HEX,
	CHANNEL_ID,
	engineContext,
	PEER_HEX,
	row
} from './lightning-conversion-start-world';
import {
	engineStatesItsOwnContract,
	fakeBackend,
	fakeNode,
	fakeWallet,
	innards,
	KEY,
	withAssetEngine,
	type FakeBackend
} from './lightning-fakes';

/*
 * The `conversion` event: each change of a conversion said once, at either
 * side, also one that came while the wallet was not running.
 */

/** Timers that run by hand, in the order they were set. */
const timers = (): {
	/** What is waiting, in ms. */
	waits(): number[];
	/** Lets the first one come due. */
	next(): void;
	restore(): void;
} => {
	const { setTimeout, clearTimeout } = global;
	let waiting: { run: () => void; ms: number; unref(): void }[] = [];
	global.setTimeout = ((run: () => void, ms: number) => {
		const timer = { run, ms, unref: (): void => undefined };
		waiting.push(timer);
		return timer;
	}) as never;
	global.clearTimeout = ((timer: unknown): void => {
		waiting = waiting.filter((one) => one !== timer);
	}) as never;
	return {
		waits: (): number[] => waiting.map((timer) => timer.ms),
		next: (): void => waiting.shift()?.run(),
		restore: (): void => {
			Object.assign(global, { setTimeout, clearTimeout });
		}
	};
};

const id = (n: number): Buffer => Buffer.alloc(32, n);

describe('the watch over conversions', () => {
	let clock: ReturnType<typeof timers>;
	beforeEach(() => {
		clock = timers();
	});
	afterEach(() => clock.restore());

	/** A node's listing, and a watch over the channels a conversion was agreed for. */
	const world = (
		store: lightning.LightningStore = new lightning.MemoryLightningStore()
	): {
		store: lightning.LightningStore;
		rows: Map<string, ConversionChannelInfo>;
		/** The channel's conversion as the node lists it now. */
		set(
			channel: Buffer,
			conversion: Partial<IConversionStatus> & { close?: string },
			state?: string
		): void;
		/** This side agrees to a conversion of the channel, as its verify writes it. */
		agree(channel: Buffer, attempt?: string): void;
		watch: ConversionWatch;
		/** The channels read one by one. */
		reads: string[];
		told: string[];
		errors: unknown[];
		fault: { status?: Error; tell?: Error };
	} => {
		const rows = new Map<string, ConversionChannelInfo>();
		const reads: string[] = [];
		const told: string[] = [];
		const errors: unknown[] = [];
		const fault: { status?: Error; tell?: Error } = {};
		const watch = new ConversionWatch(
			store,
			(channel) => {
				reads.push(channel.toString('hex').slice(0, 2));
				return rows.get(channel.toString('hex'));
			},
			(listed) => {
				if (fault.status) throw fault.status;
				const { attempt, close, ...conversion } =
					listed.conversion as IConversionStatus & { close?: string };
				return {
					...conversion,
					channelId: listed.channelId,
					direction: 'to-asset',
					...(attempt && { attempt: Buffer.from(attempt, 'hex'), host: {} }),
					...(close && { close })
				} as AssetConversionStatusView;
			},
			(change) => {
				if (fault.tell) throw fault.tell;
				// Never from inside a transaction: this one could not open.
				store.transaction(() => undefined);
				const { state, held, close } = change;
				told.push(
					[
						change.channelId.toString('hex').slice(0, 2),
						change.attempt.toString('hex').slice(0, 2),
						state,
						...(held ? ['held'] : []),
						...(close ? [close] : [])
					].join(' ')
				);
			},
			(error) => errors.push(error)
		);
		return {
			store,
			rows,
			set: (channel, conversion, state = 'NORMAL'): void => {
				rows.set(channel.toString('hex'), {
					channelId: channel,
					state,
					conversion: { attempt: ATTEMPT_HEX, ...conversion }
				} as never);
			},
			agree: (channel, attempt = ATTEMPT_HEX): void =>
				store.transaction((tx) =>
					tx.put(
						conversionToldKey(channel.toString('hex')),
						JSON.stringify({ version: 1, attempt })
					)
				),
			watch,
			reads,
			told,
			errors,
			fault
		};
	};
	const taken = <T>(list: T[]): T[] => list.splice(0);

	it('says each state once, and the last one ends it', () => {
		const w = world();
		w.agree(id(0xc1));
		for (const state of ['pending', 'released', 'funded', 'adopted'] as const) {
			w.set(id(0xc1), { state });
			for (let i = 0; i < 3; i++) {
				w.watch.moved();
				clock.next();
			}
			expect(taken(w.told)).to.deep.equal([`c1 a1 ${state}`]);
		}
		expect(
			w.store.transaction((tx) =>
				readToldConversion(tx, id(0xc1).toString('hex'))
			)
		).to.equal(undefined);
		w.watch.moved();
		clock.next();
		w.watch.listed([...w.rows.values()]);
		expect(w.told).to.deep.equal([]);
		expect(w.errors).to.deep.equal([]);
	});

	it('looks in the next turn, then for a minute while a message may move it, however often it is told', () => {
		const w = world();
		w.agree(id(0xc1));
		w.set(id(0xc1), { state: 'pending' });
		// Several calls of one turn make one look.
		for (let i = 0; i < 5; i++) w.watch.moved();
		expect(clock.waits()).to.deep.equal([0]);
		const seen: number[] = [];
		while (clock.waits().length) {
			expect(clock.waits()).to.have.length(1);
			seen.push(...clock.waits());
			clock.next();
		}
		expect(seen).to.deep.equal([0, 1_000, 2_000, 4_000, 8_000, 16_000, 32_000]);
		expect(w.reads).to.have.length(7);
		expect(w.told).to.deep.equal(['c1 a1 pending']);
		// Another call starts them afresh.
		w.watch.moved();
		clock.next();
		clock.next();
		expect(clock.waits()).to.deep.equal([2_000]);
		w.watch.moved();
		expect(clock.waits()).to.deep.equal([0]);
		// Nothing a message moves on: the next block's look will do.
		for (const [conversion, state] of [
			[{ state: 'cancelled' }, 'NORMAL'],
			[{ state: 'released', close: 'open' }, 'FORCE_CLOSED'],
			[{ state: 'adopted', held: true as const }, 'ERRORED']
		] as const) {
			w.set(id(0xc1), conversion, state);
			clock.next();
			expect(clock.waits(), conversion.state).to.deep.equal([]);
			w.watch.moved();
		}
	});

	it('reads only the channels of conversions that are not over, by their own row', () => {
		const w = world();
		for (let n = 0; n < 500; n++) {
			const channel = Buffer.alloc(32);
			channel.writeUInt16BE(n + 1);
			w.set(channel, { state: 'adopted' });
		}
		w.set(id(0xc1), { state: 'pending' });
		w.set(id(0xc2), { state: 'funded' });
		w.watch.moved();
		clock.next();
		expect(w.reads).to.deep.equal([]);
		expect(clock.waits()).to.deep.equal([]);
		w.agree(id(0xc1));
		w.agree(id(0xc2));
		w.watch.moved();
		while (clock.waits().length) clock.next();
		expect(w.reads).to.have.length(14);
		expect([...new Set(w.reads)].sort()).to.deep.equal(['c1', 'c2']);
	});

	it('says after a restart what came meanwhile, and nothing twice', () => {
		const first = world();
		first.agree(id(0xc1));
		first.set(id(0xc1), { state: 'released' });
		first.watch.moved();
		clock.next();
		expect(first.told).to.deep.equal(['c1 a1 released']);
		first.watch.stop();
		expect(clock.waits()).to.deep.equal([]);
		first.watch.moved();
		expect(clock.waits()).to.deep.equal([]);

		const second = world(first.store);
		second.set(id(0xc1), { state: 'released' });
		second.watch.moved();
		clock.next();
		expect(second.told).to.deep.equal([]);
		second.watch.stop();

		const third = world(first.store);
		third.set(id(0xc1), { state: 'adopted' });
		third.watch.moved();
		clock.next();
		expect(third.told).to.deep.equal(['c1 a1 adopted']);
	});

	it('of a listing takes up what runs or holds a channel with no row yet, and nothing that was over before', () => {
		const w = world();
		w.set(id(0xc1), { state: 'released' });
		w.set(id(0xc2), { state: 'adopted', held: true }, 'ERRORED');
		w.set(id(0xc3), { state: 'cancelled' });
		w.set(id(0xc4), { state: 'adopted' });
		w.set(id(0xc5), { state: 'withdrawn' });
		w.set(id(0xc6), { state: 'reverted' });
		const listed = [
			...w.rows.values(),
			{ channelId: id(0xc7), state: 'NORMAL' } as never
		];
		w.watch.listed(listed);
		expect(taken(w.told)).to.deep.equal([
			'c1 a1 released',
			'c2 a1 adopted held',
			'c3 a1 cancelled'
		]);
		expect(w.reads).to.deep.equal([]);
		w.watch.listed(listed);
		expect(w.told).to.deep.equal([]);
	});

	it('says a hold when it begins and when it ends', () => {
		const w = world();
		const look = (
			conversion: Partial<IConversionStatus> & { close?: string },
			state?: string
		): string[] => {
			w.set(id(0xc1), conversion, state);
			w.watch.listed([...w.rows.values()]);
			return taken(w.told);
		};
		// A refused adoption, which a restart then takes up.
		expect(look({ state: 'funded', held: true }, 'ERRORED')).to.deep.equal([
			'c1 a1 funded held'
		]);
		expect(look({ state: 'adopted' })).to.deep.equal(['c1 a1 adopted']);
		expect(look({ state: 'adopted' })).to.deep.equal([]);
		// The block of the finished conversion leaves the chain: held for good.
		expect(look({ state: 'adopted', held: true }, 'ERRORED')).to.deep.equal([
			'c1 a1 adopted held'
		]);
		expect(look({ state: 'stuck', held: true }, 'ERRORED')).to.deep.equal([
			'c1 a1 stuck held'
		]);
		// Its channel is still to be closed.
		expect(look({ state: 'stuck', held: true }, 'ERRORED')).to.deep.equal([]);
		expect(
			look({ state: 'stuck', close: 'bitcoin' }, 'FORCE_CLOSED')
		).to.deep.equal(['c1 a1 stuck bitcoin']);
	});

	it('says how a channel closed that was held, and each word of it once, however often the node starts', () => {
		for (const [state, ...closes] of [
			['adopted', 'open', 'asset'],
			['reverted', 'open', 'asset'],
			['stuck', 'bitcoin'],
			// Held for an earlier one, of which its status says no more.
			['withdrawn', undefined]
		] as const) {
			const w = world();
			const look = (
				conversion: Partial<IConversionStatus> & { close?: string },
				listed = 'FORCE_CLOSED'
			): string[] => {
				w.set(id(0xc1), { state, ...conversion }, listed);
				w.watch.listed([...w.rows.values()]);
				return taken(w.told);
			};
			expect(look({ held: true }, 'ERRORED')).to.deep.equal([
				`c1 a1 ${state} held`
			]);
			for (const close of closes) {
				expect(look({ close })).to.deep.equal([
					`c1 a1 ${state}${close ? ` ${close}` : ''}`
				]);
				// A node that started again has not read the peer's close yet.
				expect(look({ held: true }, 'ERRORED'), state).to.deep.equal([]);
				expect(look({ close }), state).to.deep.equal([]);
			}
			// There is no more to look for between blocks.
			w.watch.moved();
			clock.next();
			expect(w.reads, state).to.deep.equal([]);
			// A block that leaves the chain too opens the close again.
			if (closes.length < 2) continue;
			for (const close of closes)
				expect(look({ close })).to.deep.equal([`c1 a1 ${state} ${close}`]);
		}
	});

	it('says what became of a channel that closed on the way', () => {
		const w = world();
		w.agree(id(0xc1));
		w.set(id(0xc1), { state: 'released' });
		w.watch.listed([...w.rows.values()]);
		for (const close of ['open', 'open', 'bitcoin', 'bitcoin']) {
			w.set(id(0xc1), { state: 'released', close }, 'FORCE_CLOSED');
			w.watch.moved();
			clock.next();
		}
		// A node that started again has not read the peer's close yet.
		for (const [conversion, state] of [
			[{ state: 'released' }, 'NORMAL'],
			[{ state: 'funded' }, 'NORMAL'],
			[{ state: 'released', close: 'bitcoin' }, 'FORCE_CLOSED']
		] as const) {
			w.set(id(0xc1), conversion, state);
			w.watch.listed([...w.rows.values()]);
		}
		expect(w.told).to.deep.equal([
			'c1 a1 released',
			'c1 a1 released open',
			'c1 a1 released bitcoin'
		]);
	});

	it('says no close twice after a restart, before which the node reads it again', () => {
		const first = world();
		first.agree(id(0xc1));
		first.set(id(0xc1), { state: 'released', close: 'open' }, 'FORCE_CLOSED');
		first.watch.listed([...first.rows.values()]);
		expect(first.told).to.deep.equal(['c1 a1 released open']);

		const w = world(first.store);
		const look = (
			conversion: Partial<IConversionStatus> & { close?: string },
			state?: string
		): string[] => {
			w.set(id(0xc1), conversion, state);
			w.watch.listed([...w.rows.values()]);
			return taken(w.told);
		};
		expect(look({ state: 'released' })).to.deep.equal([]);
		expect(
			look({ state: 'released', close: 'open' }, 'FORCE_CLOSED')
		).to.deep.equal([]);
		// The close is gone from the chain, and the conversion goes on.
		expect(look({ state: 'funded' })).to.deep.equal(['c1 a1 funded']);
		expect(
			look({ state: 'funded', close: 'open' }, 'FORCE_CLOSED')
		).to.deep.equal(['c1 a1 funded open']);
		expect(look({ state: 'adopted' })).to.deep.equal(['c1 a1 adopted']);
		expect(w.store.transaction((tx) => tx.keys(''))).to.deep.equal([]);
	});

	it("follows the channel's next conversion, and leaves out what this side did not agree to", () => {
		const w = world();
		w.agree(id(0xc1));
		w.set(id(0xc1), { state: 'pending' });
		w.watch.moved();
		clock.next();
		w.agree(id(0xc1), 'b2'.repeat(32));
		w.set(id(0xc1), { state: 'pending', attempt: 'b2'.repeat(32) });
		w.watch.moved();
		clock.next();
		expect(taken(w.told)).to.deep.equal(['c1 a1 pending', 'c1 b2 pending']);
		// No record of this side, and a status that names no attempt.
		w.set(id(0xc1), { state: 'unreadable', attempt: undefined });
		w.watch.moved();
		clock.next();
		expect(w.told).to.deep.equal([]);
		// It reads again.
		w.set(id(0xc1), { state: 'released', attempt: 'b2'.repeat(32) });
		w.watch.moved();
		clock.next();
		expect(w.told).to.deep.equal(['c1 b2 released']);
	});

	it('forgets a channel the node lists no more', () => {
		const w = world();
		w.agree(id(0xc1));
		w.watch.moved();
		clock.next();
		expect(w.reads).to.deep.equal(['c1']);
		expect(w.told).to.deep.equal([]);
		expect(clock.waits()).to.deep.equal([]);
		expect(w.store.transaction((tx) => tx.keys(''))).to.deep.equal([]);
	});

	it('is ended by no fault of a read, a write or a listener, and says each', () => {
		const backend = fakeBackend();
		const w = world(lightningStore(backend, 'tap/ln/'));
		for (const channel of [0xc1, 0xc2]) {
			w.agree(id(channel));
			w.set(id(channel), { state: 'pending' });
		}
		const look = (): string[] => {
			w.watch.moved();
			clock.next();
			return taken(w.told);
		};
		const said = (): string[] =>
			taken(w.errors).map((error) => (error as Error).message);
		w.fault.status = Error('the status');
		expect(look()).to.deep.equal([]);
		expect(said()).to.deep.equal(['the status', 'the status']);
		delete w.fault.status;
		// Not stored, so not said either: it comes with the next look.
		backend.broken = 'set';
		expect(look()).to.deep.equal([]);
		expect(said()).to.have.length(2);
		backend.broken = 'transaction';
		expect(look()).to.deep.equal([]);
		expect(said()).to.have.length(1);
		delete backend.broken;
		expect(look()).to.deep.equal(['c1 a1 pending', 'c2 a1 pending']);
		w.fault.tell = Error('the listener');
		w.set(id(0xc1), { state: 'released' });
		w.set(id(0xc2), { state: 'released' });
		expect(look()).to.deep.equal([]);
		expect(said()).to.deep.equal(['the listener', 'the listener']);
		delete w.fault.tell;
		w.set(id(0xc1), { state: 'funded' });
		expect(look()).to.deep.equal(['c1 a1 funded']);
		// A row that does not read counts as nothing said yet.
		w.store.transaction((tx) =>
			tx.put(conversionToldKey(id(0xc2).toString('hex')), 'no JSON')
		);
		expect(look()).to.deep.equal(['c2 a1 released']);
		expect(w.errors).to.deep.equal([]);
	});
});

describe('the conversion event of a started host', () => {
	let undo: () => void;
	const closing: (() => void)[] = [];
	beforeEach(() => {
		undo = withAssetEngine();
	});
	afterEach(() => {
		for (const close of closing.splice(0)) close();
		undo();
	});

	/** The hook's members this test calls, as the engine calls them. */
	interface Members {
		conversionTerms(
			start: Omit<IAssetConversionTermsContext, 'attempt'>,
			request: { reference: Buffer }
		): Promise<unknown>;
		verifyConversionTerms(
			ctx: IAssetConversionTermsContext,
			terms: unknown,
			digest: Buffer
		): Promise<boolean>;
		abandonConversion(
			ctx: IAssetConversionTermsContext,
			reason: string
		): Promise<void>;
	}
	interface Running {
		host: AssetLightningHost<unknown>;
		hook: Members;
		service: AssetLightningService;
		events: AssetConversionChange[];
		errors: unknown[];
	}
	/** One process of a wallet that converts, or of a primary, over what `backend` keeps. */
	const running = (
		backend: FakeBackend,
		rows: Partial<ConversionChannelInfo>[],
		options: { primary?: true; listen?: false } = {}
	): Running => {
		const store = lightningStore(backend, 'tap/ln/');
		const events: AssetConversionChange[] = [];
		const errors: unknown[] = [];
		const host = createAssetLightningHost<unknown>({
			store,
			hrp: 'taprt',
			...formatHeight(),
			now: (): bigint => 1_000n,
			...(options.primary && { forwards: true, fixedOutputFees: {} }),
			dualFunding: {
				contribution: (): bigint => 50_000n,
				selectContribution: async (): Promise<never> => {
					throw Error('No fixture opening');
				},
				selectSplice: async (): Promise<never> => {
					throw Error('No fixture splice');
				},
				assetSpliceRecovery: true,
				assetConversion: {}
			}
		});
		const node = fakeNode([{ pubkey: PEER_HEX, remoteInit: {} }]);
		Object.assign(node, {
			listChannels: (): unknown[] => rows,
			getChannel: (channelId: Buffer): unknown =>
				rows.find((one) => one.channelId!.equals(channelId))
		});
		host.attachment.bind(node);
		const wallet = fakeWallet();
		wallet.stores.assets.listAssets = async (): Promise<
			ReturnType<typeof ownedRecords>
		> => ownedRecords(20_000_000n);
		const service = host.start(wallet, {
			fetchProvenance: async (): Promise<never> => {
				throw Error('not reached in this test');
			},
			now: (): bigint => 1_000n,
			...(options.primary && {
				forwarding: true,
				primary: {
					assets: [
						{
							asset: { assetId: Buffer.alloc(32, 0xa5) },
							rate: (): rfq.FixedPoint => ({
								coefficient: 100_000_000n,
								scale: 0
							}),
							spreadPpm: 0,
							maxUnitsOut: 1n,
							maxUnitsIn: 1n
						}
					]
				}
			}),
			...(options.listen !== false && {
				onEvent: (event): void => {
					// Outside any transaction of the node's own database.
					store.transaction(() => undefined);
					if (event.type !== 'conversion') return;
					const { type: _type, ...change } = event;
					events.push(change);
				}
			}),
			onError: (error): number => errors.push(error)
		});
		closing.push(() => {
			service.close();
			host.close();
		});
		return {
			host,
			hook: host.attachment.auxiliaryChannels.dualFunding as unknown as Members,
			service,
			events,
			errors
		};
	};
	const converts = (): boolean =>
		engineStatesItsOwnContract() &&
		(
			native.channel as {
				AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
			}
		).AUXILIARY_CHANNELS_API?.surfaces.includes('assetConversion:v1') === true;
	const until = async (done: () => boolean): Promise<void> => {
		for (let i = 0; i < 200 && !done(); i++)
			await new Promise((resolve) => setTimeout(resolve, 5));
	};
	/** Some turns in which nothing more is said. */
	const quiet = (): Promise<void> =>
		new Promise((resolve) => setTimeout(resolve, 40));
	/** This side agrees to the terms of an attempt, as the engine asks it to. */
	const agrees = async (
		w: Running,
		ctx: IAssetConversionTermsContext
	): Promise<void> => {
		const payments = innards(w.service).payments as unknown as AssetPayments;
		const accepted = conversionAccepted(KEY, { expiry: 1_120n });
		const kept = payments.quotes.put(
			accepted,
			ctx.isInitiator ? 'peer' : 'local'
		);
		// The taker's terms, whichever side this is.
		const { attempt: _attempt, ...start } = ctx;
		const terms = await w.hook.conversionTerms(start, {
			reference: Buffer.from(kept.id, 'hex')
		});
		expect(
			await w.hook.verifyConversionTerms(
				ctx,
				terms,
				conversionTermsDigest(JSON.stringify(terms))
			)
		).to.equal(true);
	};

	for (const side of ['taker', 'primary'] as const)
		it(`says each change once at the ${side}, also one that came while it was not running, and never inside a transaction`, async function () {
			if (!converts()) return this.skip();
			const backend = fakeBackend();
			const rows = [row(true)];
			const taker = side === 'taker';
			// The taker opened the channel; the primary is its other end.
			if (!taker)
				Object.assign(rows[0], {
					isOpener: false,
					localBalanceMsat: 400_000_000n,
					remoteBalanceMsat: 600_000_000n
				});
			const ctx: IAssetConversionTermsContext = {
				...engineContext(true),
				isOpener: taker,
				isInitiator: taker
			};
			const list = (conversion: IConversionStatus): void => {
				rows[0].conversion = {
					attempt: ATTEMPT_HEX,
					direction: 'to-asset',
					giver: 'acceptor',
					isInitiator: taker,
					...conversion
				};
			};
			const change = (state: string): AssetConversionChange => ({
				channelId: CHANNEL_ID,
				attempt: Buffer.from(ATTEMPT_HEX, 'hex'),
				direction: 'to-asset',
				state: state as AssetConversionChange['state']
			});
			const options = taker ? {} : { primary: true as const };
			const first = running(backend, rows, options);
			await quiet();
			expect(first.events).to.deep.equal([]);
			// The engine lists the attempt before it asks for the terms.
			list({ state: 'pending' });
			await agrees(first, ctx);
			await until(() => first.events.length > 0);
			expect(first.events.splice(0)).to.deep.equal([change('pending')]);
			await first.service.resume();
			await quiet();
			expect(first.events).to.deep.equal([]);
			// A block: the listing's own look.
			list({ state: 'released' });
			await first.service.resume();
			await until(() => first.events.length > 0);
			expect(first.events.splice(0)).to.deep.equal([change('released')]);
			closing.pop()!();

			// While it was down the funding confirmed.
			list({ state: 'funded' });
			const second = running(backend, rows, options);
			await until(() => second.events.length > 0);
			expect(second.events.splice(0)).to.deep.equal([change('funded')]);
			closing.pop()!();
			// A process in which no app listens leaves it to the next one.
			list({ state: 'adopted' });
			running(backend, rows, { ...options, listen: false });
			await quiet();
			closing.pop()!();
			const third = running(backend, rows, options);
			await until(() => third.events.length > 0);
			await third.service.resume();
			await quiet();
			expect(third.events).to.deep.equal([change('adopted')]);
			expect(
				[...backend.rows.keys()].filter((key) => key.includes('/told/'))
			).to.deep.equal([]);
			expect([
				...first.errors,
				...second.errors,
				...third.errors
			]).to.deep.equal([]);
			return undefined;
		});

	it('says an attempt that ended before its funding, at once and also when a restart ended it', async function () {
		if (!converts()) return this.skip();
		for (const how of ['the engine tells it', 'a restart'] as const) {
			const backend = fakeBackend();
			const rows = [row(true)];
			const first = running(backend, rows);
			rows[0].conversion = {
				state: 'pending',
				attempt: ATTEMPT_HEX,
				direction: 'to-asset'
			};
			await agrees(first, engineContext(true));
			await until(() => first.events.length > 0);
			first.events.splice(0);
			let last = first;
			delete rows[0].conversion;
			if (how === 'a restart') {
				closing.pop()!();
				last = running(backend, rows);
			} else await first.hook.abandonConversion(engineContext(true), 'text');
			await until(() => last.events.length > 0);
			await quiet();
			expect(last.events, how).to.deep.equal([
				{
					channelId: CHANNEL_ID,
					attempt: Buffer.from(ATTEMPT_HEX, 'hex'),
					direction: 'to-asset',
					state: 'withdrawn'
				}
			]);
			expect(last.service.conversionStatus(CHANNEL_ID)).to.deep.include({
				state: 'withdrawn',
				traded: 'nothing',
				reasonCode: how === 'a restart' ? 'failed' : 'declined'
			});
			closing.pop()!();
		}
		return undefined;
	});

	it('is not sent for a start that was refused, and a listener that throws ends nothing', async function () {
		if (!converts()) return this.skip();
		const rows = [row(true)];
		const w = running(fakeBackend(), rows);
		// Refused by this side's own terms member: no record names a quote.
		rows[0].conversion = {
			state: 'withdrawn',
			attempt: 'b2'.repeat(32),
			direction: 'to-asset'
		};
		await w.hook.abandonConversion(
			{ ...engineContext(true), attempt: Buffer.alloc(32, 0xb2) },
			'refused'
		);
		await w.service.resume();
		await quiet();
		expect(w.events).to.deep.equal([]);
		// Its own listener, in place of the one above.
		const seen: string[] = [];
		(
			w.service as unknown as { options: { onEvent(event: unknown): void } }
		).options.onEvent = (event): void => {
			const { type, state } = event as { type: string; state: string };
			if (type !== 'conversion') return;
			seen.push(state);
			throw Error('the listener');
		};
		rows[0].conversion = {
			state: 'pending',
			attempt: ATTEMPT_HEX,
			direction: 'to-asset'
		};
		await agrees(w, engineContext(true));
		await until(() => seen.length > 0);
		rows[0].conversion.state = 'released';
		await w.service.resume();
		await until(() => seen.length > 1);
		expect(seen).to.deep.equal(['pending', 'released']);
		expect(w.errors.map((e) => (e as Error).message)).to.deep.equal([
			'the listener',
			'the listener'
		]);
		return undefined;
	});
});
