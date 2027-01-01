import { expect } from 'chai';
import type { AssetExtensionOptions } from '../src/extension';
import { engineFits, until } from './extension-harness';
import {
	answers,
	ENDPOINT,
	ProofServer,
	quiet,
	redirected,
	Sender,
	SendState,
	SERVER
} from './extension-onchain-fixture';

/*
 * The proof servers of an app: a send goes to those on its list alone, no
 * request follows a redirect, and a slow or broken server holds up nothing but
 * its own delivery, which goes on where it stopped.
 */
describe('The proof servers that units on chain are sent over', function () {
	this.timeout(60_000);
	before(function () {
		if (!engineFits()) this.skip();
	});
	let sender: Sender;
	const open = async (
		given: Parameters<(typeof Sender)['with']>[0] = {}
	): Promise<Sender> => (sender = await Sender.with(given));
	afterEach(() => sender.stop());

	const OTHER = {
		address: 'authmailbox+universerpc://second.test:443',
		endpoint: 'https://rest.second.test'
	};
	const LISTED = { courier: { address: SERVER, endpoint: ENDPOINT } };
	/** A module that has both of them, each answered by its own stand-in. */
	const openBoth = async (
		options: Partial<AssetExtensionOptions>
	): Promise<ProofServer> => {
		const second = new ProofServer(OTHER.endpoint);
		await open({
			first: async (world) => {
				const { fetch } = world.proofs;
				Object.assign(world.proofs, {
					fetch: (...given: Parameters<typeof fetch>) =>
						(given[0].startsWith(OTHER.endpoint) ? second.fetch : fetch)(
							...given
						)
				});
			},
			options
		});
		return second;
	};

	for (const [name, options] of [
		['one of them named apart', { ...LISTED, couriers: [OTHER] }],
		[
			'both in the list, one of them twice',
			{ courier: undefined, couriers: [OTHER, LISTED.courier, OTHER] }
		]
	] as [string, Partial<AssetExtensionOptions>][])
		it(`are found by what an address names, ${name}`, async () => {
			const second = await openBoth(options);
			const proofCourierAddr = 'universerpc://second.test:443';
			const to = await sender.to(40n, { proofCourierAddr });
			const quote = await sender.quote(to);
			expect(quote.courier).to.equal('second.test:443');
			expect((await sender.quote(await sender.to(40n))).courier).to.equal(
				'localhost:10029'
			);
			sender.proofs.asked.length = 0;
			await sender.begin(quote);
			await sender.finish(quote.quoteId);
			expect(sender.proofs.asked).to.deep.equal([]);
			expect(second.leaves.size).to.equal(2);
			expect(
				await sender.noQuote(
					await sender.to(5n, { proofCourierAddr: 'universerpc://third:443' })
				)
			).to.deep.include({
				code: 'COURIER_UNKNOWN',
				details: { host: 'third:443' }
			});
		});

	it('are asked nothing that could lead elsewhere', async () => {
		await open();
		const { quoteId } = await sender.sends(await sender.to(40n));
		await sender.bury();
		await sender.comes(quoteId, 'done');
		const { asked } = sender.proofs;
		expect(asked.length).to.be.above(3);
		for (const { url, redirect } of asked) {
			expect(url.startsWith(`${ENDPOINT}/v1/taproot-assets/`)).to.equal(true);
			expect(redirect).to.equal('error');
		}
	});

	it('that lead elsewhere have not got the proof, whatever they answer', async () => {
		await open();
		const { quoteId } = await sender.sends(await sender.to(40n));
		sender.proofs.before = ({
			proof
		}): ReturnType<NonNullable<ProofServer['before']>> =>
			proof === undefined ? undefined : redirected({ asset_leaf: { proof } });
		await sender.bury();
		await sender.comes(quoteId, 'delivering', 'COURIER_UNREACHABLE');
		sender.proofs.before = undefined;
		await sender.goes();
		await sender.comes(quoteId, 'done');
		expect(sender.proofs.leaves.size).to.equal(2);
	});

	it('hold up nothing but their own delivery', async () => {
		await open({ coins: [20_000] });
		const first = await sender.sends(await sender.to(40n));
		let go = (): void => undefined;
		const held = new Promise<void>((resolve) => (go = resolve));
		let isSlow = true;
		sender.proofs.before = async ({ proof }): Promise<void> => {
			if (proof !== undefined && isSlow) await held;
		};
		await sender.bury();
		// The blocks came and every step of the pass was over.
		expect(await sender.row(first.quoteId)).to.include({
			phase: 'delivering',
			reason: null
		});
		await sender.goes();
		const posts = sender.proofs.handed.length;
		expect(posts).to.equal(1);
		const to = await sender.to(30n);
		const second = await sender.sends(to);
		expect(second.phase).to.equal('confirming');
		await sender.blocks(3);
		expect(await sender.row(second.quoteId)).to.include({ confirmations: 3 });
		expect(await sender.held()).to.include({ sending: 30, onChain: 30 });
		expect(await sender.row(first.quoteId)).to.include({
			phase: 'delivering',
			reason: null
		});
		expect(sender.proofs.handed.length).to.equal(posts);
		isSlow = false;
		go();
		await sender.comes(first.quoteId, 'done');
		await sender.blocks(3);
		await sender.comes(second.quoteId, 'done');
		expect(await sender.receives(to)).to.equal(30n);
	});

	/** How many proofs each attempt gets through before it fails that way. The last one is the end of the file. */
	const PARTS: [string, number[], NonNullable<ProofServer['before']>][] = [
		[
			'whose line breaks',
			[0, 1, 0, 1, 1],
			(): never => {
				throw new Error('the line is cut');
			}
		],
		[
			'that are busy',
			[0, 1, 1, 1],
			(): ReturnType<typeof answers> =>
				answers(503, { code: 14, message: 'busy' })
		]
	];
	for (const [name, parts, fails] of PARTS)
		it(`${name} in the middle of a file get the rest of it alone`, async () => {
			await open({
				coins: [20_000],
				first: async (world) => {
					await world.split(50n);
					world.proofs.leaves.clear();
				}
			});
			const { proofs } = sender;
			const to = await sender.to(40n);
			const { quoteId } = await sender.sends(to);
			await sender.blocks(5);
			const taken: string[] = [];
			let left = 0;
			proofs.before = (asked): ReturnType<typeof fails> => {
				if (asked.proof === undefined) return;
				if (!left--) return fails(asked);
				taken.push(asked.proof);
			};
			let sum = 0;
			for (const [at, part] of parts.entries()) {
				left = part;
				sum += part;
				await (at ? sender.goes() : sender.block());
				if (at < parts.length - 1)
					await sender.comes(quoteId, 'delivering', 'COURIER_UNREACHABLE');
				else await sender.comes(quoteId, 'done');
				expect(taken).to.have.length(sum);
			}
			// One each: of the issuance, of what it was split into, and of the send.
			expect(new Set(taken).size).to.equal(3);
			expect(await sender.receives(to)).to.equal(40n);
		});

	it('that lost what they had taken get all of it again', async () => {
		await open({
			coins: [20_000],
			first: async (world) => {
				await world.split(50n);
				world.proofs.leaves.clear();
			}
		});
		const { proofs } = sender;
		const to = await sender.to(40n);
		const { quoteId } = await sender.sends(to);
		const file: string[] = [];
		let isBusy = true;
		// It takes each proof after the one before it, and only the first while it is busy.
		proofs.before = ({
			proof
		}): ReturnType<NonNullable<ProofServer['before']>> => {
			if (proof === undefined) return;
			if (!file.includes(proof)) file.push(proof);
			const { size } = proofs.leaves;
			if (file.indexOf(proof) !== size || (isBusy && size))
				return answers(500, { code: 2, message: 'no universe proof found' });
		};
		await sender.bury();
		await sender.comes(quoteId, 'delivering', 'COURIER_UNREACHABLE');
		expect(proofs.leaves.size).to.equal(1);
		proofs.leaves.clear();
		isBusy = false;
		for (let pass = 0; pass < 3; pass++) await sender.goes();
		await sender.comes(quoteId, 'done');
		expect(proofs.leaves.size).to.equal(3);
		expect(await sender.receives(to)).to.equal(40n);
	});

	it('get the whole file again from a daemon that was ended in the middle', async () => {
		await open();
		const to = await sender.to(40n);
		const { quoteId } = await sender.sends(to);
		let posts = 0;
		sender.proofs.before = async ({ proof }): Promise<void> => {
			if (proof !== undefined && ++posts === 2)
				await new Promise(() => undefined);
		};
		await sender.bury();
		await until(() => posts === 2);
		await sender.up();
		await sender.comes(quoteId, 'done');
		expect(posts).to.equal(4);
		expect(await sender.receives(to)).to.equal(40n);
	});

	it('that refuse it are asked again at every pass, and their words stay in the log', async () => {
		await open();
		const { quoteId } = await sender.sends(await sender.to(40n));
		const words = `no such universe ${'5e'.repeat(300)}`;
		sender.proofs.before = ({
			proof
		}): ReturnType<NonNullable<ProofServer['before']>> =>
			proof === undefined
				? undefined
				: answers(500, { code: 2, message: words });
		await sender.bury();
		await sender.comes(quoteId, 'delivering', 'COURIER_UNREACHABLE');
		const posts = sender.proofs.handed.length;
		for (let pass = 1; pass <= 3; pass++) {
			await sender.goes();
			await until(() => sender.proofs.handed.length === posts + pass);
			await quiet();
		}
		const { app } = sender;
		const said = JSON.stringify([
			app.events,
			await sender.row(quoteId),
			await app.get('/state'),
			await app.get('/info')
		]);
		expect(said).to.not.include('universe');
		const lines = app.log.filter(({ level }) => level !== 'info');
		expect(lines).to.have.length(1);
		expect(lines[0].message.length).to.be.below(400);
		expect(lines[0].message).to.not.include('5e'.repeat(40));
	});

	it('that the app no longer lists are not asked, and the delivery waits for one that it does', async () => {
		await open();
		const to = await sender.to(40n);
		const { quoteId, txid } = await sender.sends(to);
		const gone = {
			courier: undefined,
			couriers: [{ address: OTHER.address, endpoint: OTHER.endpoint }]
		};
		for (const options of [gone, { courier: undefined }]) {
			await sender.up(options);
			sender.proofs.asked.length = 0;
			await sender.blocks(3);
			expect(await sender.row(quoteId)).to.include({ txid });
		}
		await sender.comes(quoteId, 'delivering', 'COURIER_UNREACHABLE');
		expect(sender.proofs.asked).to.deep.equal([]);
		expect((await sender.proofOf(quoteId)).file).to.be.a('string');
		await sender.up();
		await sender.comes(quoteId, 'done');
		expect(await sender.receives(to)).to.equal(40n);
	});

	it('that the app no longer lists do not keep a stored send from going out', async () => {
		await open();
		const to = await sender.to(40n);
		const quote = await sender.quote(to);
		await sender.killedWhen(
			sender.stands(SendState.Broadcast),
			() => sender.begin(quote),
			{ courier: undefined }
		);
		expect(await sender.comes(quote.quoteId, 'confirming')).to.include({
			reason: null
		});
		expect(sender.server.mempool).to.have.length(1);
		expect(await sender.noQuote(await sender.to(10n))).to.include({
			code: 'COURIER_UNKNOWN'
		});
		await sender.up();
		await sender.finish(quote.quoteId);
	});

	it('have more time for a longer proof, and never without an end', async () => {
		await open();
		const { quoteId } = await sender.sends(await sender.to(40n));
		const real = globalThis.setTimeout;
		const limits: number[] = [];
		globalThis.setTimeout = ((run: () => void, ms?: number) => {
			if (ms !== undefined && ms >= 30_000 && ms < 60_000) limits.push(ms);
			return real(run, ms !== undefined && ms > 30_000 && ms < 60_000 ? 5 : ms);
		}) as typeof setTimeout;
		try {
			sender.proofs.before = ({ proof }): Promise<void> | void =>
				proof === undefined ? undefined : new Promise(() => undefined);
			await sender.bury();
			await sender.comes(quoteId, 'delivering', 'COURIER_UNREACHABLE');
		} finally {
			globalThis.setTimeout = real;
		}
		const [body] = sender.proofs.handed;
		expect(limits.find((ms) => ms > 30_000)).to.be.within(
			30_000 + body.length / 5,
			30_100 + body.length / 5
		);
	});
});
