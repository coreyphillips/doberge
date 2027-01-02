import { expect } from 'chai';
import * as provider from '@bitcoinerlab/secp256k1';
import { sha256 } from '@noble/hashes/sha256';
import { cachedEcc } from '../../src/crypto/ecc';
import { ecc, toXOnly } from '../../src/crypto/keys';
import { BoundedCache } from '../../src/cache';

const bytes = (i: number): Uint8Array => sha256(Buffer.from(String(i)));
const point = (i: number): Uint8Array =>
	provider.pointFromScalar(bytes(i), true)!;

describe('reuse of public point results', () => {
	it('keeps only the most recent entries within a fixed space', () => {
		const cache = new BoundedCache<number>(2);
		cache.set('a', 1);
		cache.set('b', 2);
		expect(cache.get('a')).to.equal(1);
		cache.set('c', 3);
		expect(cache.get('a')).to.equal(1);
		expect(cache.get('b')).to.equal(undefined);
		expect(cache.get('c')).to.equal(3);
		cache.set('c', 4);
		expect(cache.get('c')).to.equal(4);
		expect(cache.get('a')).to.equal(1);
	});

	it('drops a batch at capacity without evicting the most recent entries', () => {
		const cache = new BoundedCache<number>(16);
		for (let i = 0; i < 16; i++) cache.set(String(i), i);
		expect(cache.get('0')).to.equal(0);
		cache.set('16', 16);
		expect(cache.get('1')).to.equal(undefined);
		expect(cache.get('2')).to.equal(undefined);
		expect(cache.get('3')).to.equal(3);
		expect(cache.get('0')).to.equal(0);
		expect(cache.get('16')).to.equal(16);
	});

	it('only wraps the three public point functions used repeatedly by proofs', () => {
		for (const name of Object.keys(provider) as (keyof typeof provider)[]) {
			if (['isPoint', 'isXOnlyPoint', 'xOnlyPointAddTweak'].includes(name))
				expect(ecc[name], name).not.to.equal(provider[name]);
			else expect(ecc[name], name).to.equal(provider[name]);
		}
	});

	it('keys by bytes including the view offset, and copies every tweak result', () => {
		const calls = { point: 0, x: 0, tweak: 0 };
		const cached = cachedEcc({
			...provider,
			isPoint(p) {
				calls.point++;
				return provider.isPoint(p);
			},
			isXOnlyPoint(p) {
				calls.x++;
				return provider.isXOnlyPoint(p);
			},
			xOnlyPointAddTweak(p, t) {
				calls.tweak++;
				return provider.xOnlyPointAddTweak(p, t);
			}
		});
		const buf = new Uint8Array(100);
		buf.set(point(1), 3);
		buf.set(point(2), 36);
		const p = buf.subarray(3, 36);
		const x = p.subarray(1);
		const y = buf.subarray(37, 69);
		const tweak = bytes(3);
		const expected = provider.xOnlyPointAddTweak(x, tweak)!;
		for (const input of [p, Buffer.from(p), point(1)]) {
			expect(cached.isPoint(input)).to.equal(true);
			expect(cached.isXOnlyPoint(input.subarray(1))).to.equal(true);
			const got = cached.xOnlyPointAddTweak(input.subarray(1), tweak)!;
			expect(got).to.deep.equal(expected);
			got.parity = got.parity ? 0 : 1;
			got.xOnlyPubkey.fill(0);
		}
		expect(calls).to.deep.equal({ point: 1, x: 1, tweak: 1 });
		for (const [key, t] of [
			[x, bytes(4)],
			[y, tweak]
		]) {
			expect(cached.xOnlyPointAddTweak(key, t)).to.deep.equal(
				provider.xOnlyPointAddTweak(key, t)
			);
		}
		expect(calls.tweak).to.equal(3);
		p.fill(0xff);
		expect(cached.isPoint(p)).to.equal(false);
		expect(cached.isXOnlyPoint(x)).to.equal(false);
		expect(cached.isPoint(point(1))).to.equal(true);
		expect(calls.point).to.equal(2);
	});

	it('rechecks refusals, nulls and exceptions without evicting a valid result', () => {
		let points = 0,
			xs = 0,
			tweaks = 0;
		const cached = cachedEcc(
			{
				...provider,
				isPoint(p) {
					points++;
					return provider.isPoint(p);
				},
				isXOnlyPoint(p) {
					xs++;
					return provider.isXOnlyPoint(p);
				},
				xOnlyPointAddTweak(p, t) {
					tweaks++;
					return provider.xOnlyPointAddTweak(p, t);
				}
			},
			1
		);
		const p = point(5);
		const x = toXOnly(p);
		const bad = Buffer.alloc(32, 0xff);
		const opposite = p[0] === 3 ? bytes(5) : provider.privateNegate(bytes(5));
		expect(cached.isPoint(p)).to.equal(true);
		for (let i = 0; i < 2; i++) {
			expect(cached.isPoint(Buffer.alloc(33, 0xff))).to.equal(false);
			expect(cached.isPoint(x)).to.equal(false);
			expect(cached.isXOnlyPoint(bad)).to.equal(false);
			expect(cached.isXOnlyPoint(p)).to.equal(false);
			expect(cached.xOnlyPointAddTweak(x, opposite)).to.equal(null);
			expect(() => cached.xOnlyPointAddTweak(bad, bytes(7))).to.throw(
				'Expected Point'
			);
			expect(() => cached.xOnlyPointAddTweak(x, bad)).to.throw(
				'Expected Tweak'
			);
			expect(() => cached.xOnlyPointAddTweak(x, bad.subarray(1))).to.throw(
				'Expected Tweak'
			);
		}
		expect(cached.isPoint(p)).to.equal(true);
		expect([points, xs, tweaks]).to.deep.equal([5, 4, 8]);
	});

	it('matches the provider across valid and invalid points, including evictions', () => {
		const cached = cachedEcc(provider, 4);
		for (let i = 0; i < 64; i++) {
			const p = provider.pointFromScalar(bytes(i), i % 2 === 0)!;
			const x = toXOnly(point(i));
			const tweak = bytes(i + 1);
			const expected = provider.xOnlyPointAddTweak(x, tweak);
			for (let j = 0; j < 2; j++) {
				expect(cached.isPoint(p)).to.equal(provider.isPoint(p));
				expect(cached.isXOnlyPoint(tweak)).to.equal(
					provider.isXOnlyPoint(tweak)
				);
				expect(cached.xOnlyPointAddTweak(x, tweak)).to.deep.equal(expected);
			}
		}
	});
});
