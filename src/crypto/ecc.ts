import * as raw from '@bitcoinerlab/secp256k1';
import { BoundedCache } from '../cache';

type Tweak = NonNullable<ReturnType<typeof raw.xOnlyPointAddTweak>>;

const hex = (p: Uint8Array): string =>
	Buffer.from(p.buffer, p.byteOffset, p.byteLength).toString('hex');

/** Repeated public point checks and Taproot tweaks share a bounded cache.
 * The other provider functions, including all signing, run directly. */
export const cachedEcc = (provider: typeof raw, limit = 8192): typeof raw => {
	const results = new BoundedCache<true | Tweak>(limit);

	const check = (p: Uint8Array, validate: typeof raw.isPoint): boolean => {
		// The two checks take disjoint lengths, so their keys cannot coincide.
		const key = hex(p);
		if (results.get(key) === true) return true;
		if (!validate(p)) return false;
		results.set(key, true);
		return true;
	};

	return {
		...provider,
		isPoint(p): boolean {
			return p instanceof Uint8Array &&
				p.buffer instanceof ArrayBuffer &&
				(p.length === 33 || p.length === 65)
				? check(p, provider.isPoint)
				: provider.isPoint(p);
		},
		isXOnlyPoint(p): boolean {
			return p instanceof Uint8Array &&
				p.buffer instanceof ArrayBuffer &&
				p.length === 32
				? check(p, provider.isXOnlyPoint)
				: provider.isXOnlyPoint(p);
		},
		xOnlyPointAddTweak(p, tweak): Tweak | null {
			if (
				!(p instanceof Uint8Array) ||
				!(p.buffer instanceof ArrayBuffer) ||
				p.length !== 32 ||
				!(tweak instanceof Uint8Array) ||
				!(tweak.buffer instanceof ArrayBuffer) ||
				tweak.length !== 32
			)
				return provider.xOnlyPointAddTweak(p, tweak);
			const key = hex(p) + '/' + hex(tweak);
			let result = results.get(key);
			if (!result || result === true) {
				const made = provider.xOnlyPointAddTweak(p, tweak);
				if (!made) return null;
				result = made;
				results.set(key, made);
			}
			return {
				parity: result.parity,
				xOnlyPubkey: new Uint8Array(result.xOnlyPubkey)
			};
		}
	};
};

export const ecc = cachedEcc(raw);
