import {
	courier,
	encoding,
	proof,
	TapError,
	tapfreighter,
	type address
} from 'doberge';
import { AssetRefusal } from './extension-codes';
import type { ExtensionSettings, KnownCourier } from './extension-options';
import { within } from './extension-pass';
import { BeignetErrorCode } from './keys';

/*
 * The proof servers that the wallet may talk to, which are those that the app
 * names. The library hands a proof over while it holds the lock of its send,
 * in two steps of every pass. So what it is given here answers at once, and
 * the proof goes up beside the pass.
 */

/** How long a server may take to say that it is there, or that it has a proof. */
const CHECK_MS = 5_000;

const hashOf = (...parts: (string | Buffer)[]): string =>
	encoding
		.sha256(Buffer.concat(parts.map((part) => Buffer.from(part as string))))
		.toString('hex');

/** One proof file on its way to its server. */
interface Upload {
	/** The hash of the file. */
	file: string;
	/** The requests that the server took, by their hash: none of them is made twice. */
	taken: Set<string>;
	running: boolean;
	/** The pass that it was begun in last. */
	begun?: number;
	/** The server has all of it. */
	done: boolean;
	/** The last attempt did not get there. */
	failed: boolean;
}

interface Report {
	/** A server has a whole file. */
	taken(): void;
	/** A file did not get to its server. */
	failed(): void;
	/** What went wrong, for the log alone. */
	fault(error: unknown): void;
}

export class ProofServers {
	/** By the output that the file proves. */
	private readonly uploads = new Map<string, Upload>();
	private pass = 0;
	private stopped = false;

	constructor(
		private readonly settings: Pick<ExtensionSettings, 'courier' | 'couriers'>,
		private readonly report: Report
	) {}

	/** What the library gets: a courier for any address, since a transfer that is stored to be sent goes out whatever became of its server. */
	readonly courier = (uri: string): tapfreighter.FlowCourier => ({
		deliverProof: async (locator, file, to) =>
			this.deliver(uri, locator, file, to),
		receiveProof: async (locator) => this.client(uri).receiveProof(locator),
		receiveGroupProof: async (groupKey) =>
			this.client(uri).receiveGroupProof(groupKey),
		receiveIssuanceProof: async (ref) =>
			this.client(uri).receiveIssuanceProof(ref)
	});

	/** The server that an address names, where the app knows it. */
	named(uri: string): KnownCourier | undefined {
		const host = encoding.parseRequestUri(uri)?.host.toLowerCase();
		return host === undefined ? undefined : this.settings.couriers.get(host);
	}

	/** Refuses where the server does not answer as one. */
	async check(uri: string): Promise<void> {
		try {
			await this.soon(this.client(uri).info());
		} catch (error) {
			this.report.fault(error);
			throw new AssetRefusal('COURIER_UNREACHABLE');
		}
	}

	/** Whether the server has the proof of an output, as somebody else may have handed it over. */
	async has(uri: string, locator: courier.ProofLocator): Promise<boolean> {
		const { assetId, scriptKey, anchorOutPoint } = locator;
		const at = [assetId, ...anchorOutPoint.split(':'), scriptKey].join('/');
		try {
			const answer = await this.soon(
				this.client(uri).http.request(
					`/v1/taproot-assets/universe/proofs/asset-id/${at}`
				)
			);
			const leaf = courier.jsonObject(answer.asset_leaf ?? answer.assetLeaf);
			const bytes = courier.rpcBytes(leaf.proof);
			return (
				courier.locatorKey(courier.proofLocator(proof.decodeProof(bytes))) ===
				courier.locatorKey(locator)
			);
		} catch (error) {
			// What it has not got it says with one of these.
			if (
				error instanceof courier.CourierHttpError &&
				[404, 500].includes(error.status)
			)
				return false;
			this.report.fault(error);
			throw new AssetRefusal('COURIER_UNREACHABLE');
		}
	}

	/** Lets each upload that failed be tried once more. */
	again(): void {
		this.pass++;
	}

	/** Whether the server of a proof failed last. Undefined where this process has not handed it over yet. */
	failing(locator: courier.ProofLocator): boolean | undefined {
		return this.uploads.get(courier.locatorKey(locator))?.failed;
	}

	/** No request begins from here on, and nothing is told any more. */
	stop(): void {
		this.stopped = true;
	}

	private client(
		uri: string,
		through?: (ask: courier.CourierFetch) => courier.CourierFetch
	): courier.UniverseRpcCourier {
		const { courier: known } = this.settings;
		if (!known)
			throw new TapError(
				tapfreighter.TapfreighterErrorCode.CourierRequired,
				uri
			);
		return known(uri, through);
	}

	private async soon<T>(work: Promise<T>): Promise<T> {
		const answer = await within(work, CHECK_MS, undefined);
		if (answer === undefined) throw new Error('The courier does not answer');
		return answer;
	}

	/** Returns once the server has the file. Until then it throws that it is on its way, or that the server fails. */
	private deliver(
		uri: string,
		locator: courier.ProofLocator,
		file: Buffer,
		to?: address.TapAddress
	): void {
		const key = courier.locatorKey(locator);
		const hash = hashOf(file);
		let upload = this.uploads.get(key);
		if (upload?.file !== hash) {
			upload = {
				file: hash,
				taken: upload?.taken ?? new Set(),
				running: false,
				done: false,
				failed: false
			};
			this.uploads.set(key, upload);
		}
		if (upload.done) return;
		if (!upload.running && upload.begun !== this.pass)
			void this.run(upload, uri, locator, file, to);
		if (upload.failed) throw new AssetRefusal('COURIER_UNREACHABLE');
		throw new TapError(
			BeignetErrorCode.Timeout,
			'the proof is on its way to its server'
		);
	}

	private async run(
		upload: Upload,
		uri: string,
		locator: courier.ProofLocator,
		file: Buffer,
		to?: address.TapAddress
	): Promise<void> {
		upload.running = true;
		upload.begun = this.pass;
		const { size } = upload.taken;
		try {
			await this.client(uri, this.remembering(upload)).deliverProof(
				locator,
				file,
				to
			);
			upload.done = true;
			upload.failed = false;
			upload.taken.clear();
			if (!this.stopped) this.report.taken();
		} catch (error) {
			upload.failed = true;
			// A server that refuses what comes next can have lost what it took.
			if (
				error instanceof courier.CourierHttpError &&
				upload.taken.size === size
			)
				upload.taken.clear();
			if (this.stopped) return;
			this.report.fault(error);
			this.report.failed();
		} finally {
			upload.running = false;
		}
	}

	/** The proofs of a file go up one by one, and a second attempt goes on where the first one ended. */
	private remembering =
		({ taken }: Upload) =>
		(ask: courier.CourierFetch): courier.CourierFetch => {
			let last: string | undefined;
			return async (url, init): Promise<courier.FetchResponse> => {
				if (this.stopped) throw new Error('The wallet stops');
				// The next request says that the answer to the one before was good.
				if (last !== undefined) taken.add(last);
				const { body } = init;
				if (body === undefined) return ask(url, init);
				last = hashOf(url, '\n', body);
				return taken.has(last)
					? { ok: true, status: 200, json: async () => JSON.parse(body) }
					: ask(url, init);
			};
		};
}
