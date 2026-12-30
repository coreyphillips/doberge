import { expect } from 'chai';
import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { buildInfo, readBuildInfo } from '../../src';

const ROOT = path.join(__dirname, '..', '..');
const pack = require('../../scripts/pack-release.cjs') as {
	ONE_COPY: Record<string, string>;
	BYTES_ONLY: string[];
	copyProblems(locked: string[]): string[];
	fileProblems(name: string, dir: string): string[];
	manifestProblems(manifest: Record<string, unknown>): string[];
	tarballName(manifest: { name: string; version: string }): string;
};
const manifest = (dir: string): Record<string, unknown> =>
	JSON.parse(fs.readFileSync(path.join(ROOT, dir, 'package.json'), 'utf8'));

describe('build info', () => {
	it('is undefined for a build pack:release did not stamp', () => {
		expect(buildInfo()).to.equal(undefined);
		expect(readBuildInfo({})).to.equal(undefined);
		expect(readBuildInfo({ commit: 'abc' })).to.equal(undefined);
		expect(readBuildInfo({ builtAt: '2026-01-01T00:00:00.000Z' })).to.equal(
			undefined
		);
	});

	it('returns the commit and time of a stamped build', () => {
		const stamped = { commit: 'abc', builtAt: '2026-01-01T00:00:00.000Z' };
		expect(readBuildInfo({ ...stamped, extra: 1 } as never)).to.deep.equal(
			stamped
		);
	});

	it('checks in an unstamped record for each package', () => {
		for (const dir of ['src', 'packages/beignet/src'])
			expect(
				JSON.parse(
					fs.readFileSync(path.join(ROOT, dir, 'build-info.json'), 'utf8')
				)
			).to.deep.equal({ commit: '', builtAt: '' });
	});
});

describe('release tarballs', () => {
	const shipped = { name: 'x', publishConfig: { access: 'public' } };

	it('names each tarball as npm pack does', () => {
		expect(pack.tarballName({ name: 'doberge', version: '0.0.1' })).to.equal(
			'doberge-0.0.1.tgz'
		);
		expect(
			pack.tarballName({ name: '@doberge/beignet', version: '1.2.3' })
		).to.equal('doberge-beignet-1.2.3.tgz');
	});

	it('both manifests ship and install from a tarball as they are', () => {
		for (const dir of ['.', 'packages/beignet'])
			expect(pack.manifestProblems(manifest(dir)), dir).to.deep.equal([]);
	});

	it('refuses a dependency that only resolves on the build machine', () => {
		for (const spec of [
			'file:../..',
			'git+https://example.com/a/b.git',
			'github:a/b',
			'a/b',
			'https://example.com/a.tgz',
			'npm:other@1.0.0',
			'workspace:*',
			'link:../a',
			''
		])
			for (const field of [
				'dependencies',
				'peerDependencies',
				'optionalDependencies'
			])
				expect(
					pack.manifestProblems({ ...shipped, [field]: { dep: spec } }),
					`${field} ${spec}`
				).to.have.length(1);
		expect(
			pack.manifestProblems({
				...shipped,
				dependencies: { a: '1.0.0', b: '^1.2.3', c: '>=0.41.0 <0.43.0' },
				devDependencies: { d: 'file:../..' }
			})
		).to.deep.equal([]);
	});

	it('refuses a package that runs code when installed', () => {
		for (const script of ['preinstall', 'install', 'postinstall'])
			expect(
				pack.manifestProblems({ ...shipped, scripts: { [script]: 'node x' } })
			).to.deep.equal([`x has a ${script} script`]);
		expect(pack.manifestProblems({ ...shipped, gypfile: true })).to.deep.equal([
			'x sets gypfile'
		]);
		expect(
			pack.manifestProblems({ ...shipped, scripts: { build: 'tsc' } })
		).to.deep.equal([]);
	});

	it('refuses a package npm would not publish, or not for everyone', () => {
		expect(pack.manifestProblems({ ...shipped, private: true })).to.deep.equal([
			'x is private'
		]);
		for (const publishConfig of [undefined, {}, { access: 'restricted' }])
			expect(
				pack.manifestProblems({ ...shipped, publishConfig })
			).to.deep.equal(['x does not set publishConfig.access to "public"']);
	});

	it('refuses a tarball that holds more than the build, or the text of the sources', () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doberge-sources-'));
		const write = (file: string, text: string): void => {
			fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
			fs.writeFileSync(path.join(dir, file), text);
		};
		const map = (extra: Record<string, unknown>): string =>
			JSON.stringify({
				version: 3,
				file: 'a.js',
				sources: ['../src/a.ts'],
				mappings: 'AAAA',
				...extra
			});
		try {
			// What a release build holds: maps that name the sources, compiled
			// files and declarations.
			write('package/dist/a.js', 'exports.a = 1;');
			write('package/dist/a.js.map', map({}));
			write('package/dist/b.js.map', map({ sourcesContent: [null] }));
			write('package/dist/types/b/a.d.ts', 'export declare const a = 1;');
			for (const file of [
				'package.json',
				'README.md',
				'LICENSE',
				'dist/build-info.json'
			])
				write(`package/${file}`, 'x');
			expect(pack.fileProblems('x', dir)).to.deep.equal([]);

			write('package/dist/z.js.map', map({ sourcesContent: ['const a = 1;'] }));
			write('package/dist/c.js.map', map({ sourcesContent: ['const c = 1;'] }));
			expect(pack.fileProblems('x', dir)).to.deep.equal([
				'x embeds source text in 2 source maps, the first package/dist/c.js.map'
			]);
			fs.rmSync(path.join(dir, 'package/dist/z.js.map'));
			expect(pack.fileProblems('x', dir)).to.deep.equal([
				'x embeds source text in 1 source map, the first package/dist/c.js.map'
			]);
			fs.rmSync(path.join(dir, 'package/dist/c.js.map'));

			// A map nobody can read is not known to be free of them.
			write('package/dist/d.js.map', '{');
			expect(pack.fileProblems('x', dir)).to.have.length(1);
			fs.rmSync(path.join(dir, 'package/dist/d.js.map'));

			for (const file of [
				'.env',
				'binding.gyp',
				'dist/a.test.js',
				'dist/a.ts',
				'dist/notes.txt',
				'src/a.js'
			])
				write(`package/${file}`, 'x');
			write('package/dist/d.js', `// ${ROOT}/src/d.ts`);
			write('package/dist/e.js.map', map({ sourceRoot: `${os.homedir()}/e` }));
			expect(pack.fileProblems('x', dir)).to.deep.equal([
				'x ships package/.env',
				'x ships package/binding.gyp',
				'x ships package/dist/a.test.js',
				'x ships package/dist/a.ts',
				'x names a folder of this machine in package/dist/d.js',
				'x names a folder of this machine in package/dist/e.js.map',
				'x ships package/dist/notes.txt',
				'x ships package/src/a.js'
			]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('the commit a release is packed from', () => {
	it('has to be on a remote branch, or nobody else could pack it again', () => {
		const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'doberge-commit-'));
		const git = (...args: string[]): string =>
			execFileSync(
				'git',
				[
					...['user.name=x', 'user.email=x', 'commit.gpgsign=false'].flatMap(
						(setting) => ['-c', setting]
					),
					...args
				],
				{ cwd: repo, encoding: 'utf8' }
			);
		// A time that is no number ends each run right after the commit was taken.
		const taken = 'SOURCE_DATE_EPOCH is "x"';
		const run = (...args: string[]): string =>
			spawnSync(
				process.execPath,
				['scripts/pack-release.cjs', 'out', ...args],
				{
					cwd: repo,
					encoding: 'utf8',
					env: { ...process.env, SOURCE_DATE_EPOCH: 'x' }
				}
			).stderr;
		try {
			fs.mkdirSync(path.join(repo, 'scripts'));
			fs.copyFileSync(
				path.join(ROOT, 'scripts/pack-release.cjs'),
				path.join(repo, 'scripts/pack-release.cjs')
			);
			git('init', '-q');
			git('add', '.');
			git('commit', '-q', '-m', 'one');
			expect(run()).to.include('HEAD is on no remote branch');
			expect(run('--allow-dirty')).to.include(taken);
			git('update-ref', 'refs/remotes/origin/main', 'HEAD');
			expect(run()).to.include(taken);
			git('commit', '-q', '--allow-empty', '-m', 'two');
			expect(run()).to.include('HEAD is on no remote branch');
		} finally {
			fs.rmSync(repo, { recursive: true, force: true });
		}
	});
});

describe('one copy of each package whose objects cross', () => {
	const names = Object.keys(pack.ONE_COPY);
	const one = names.map((name) => `node_modules/${name}`);

	it('refuses a second copy, and a missing one', () => {
		expect(pack.copyProblems(one)).to.deep.equal([]);
		for (const name of names) {
			const second = `node_modules/some-host/node_modules/${name}`;
			expect(pack.copyProblems([...one, second])).to.deep.equal([
				`npm resolved 2 copies of ${name}: node_modules/${name}, ${second}`
			]);
			expect(
				pack.copyProblems(one.filter((key) => key !== `node_modules/${name}`))
			).to.deep.equal([`npm resolved 0 copies of ${name}: `]);
		}
		// Another package that only ends like one is not a copy of it.
		expect(
			pack.copyProblems([...one, 'node_modules/@other/beignet'])
		).to.deep.equal([]);
	});

	it('lets npm nest a library that only turns bytes into bytes (#190)', () => {
		// What `npm install` makes of an exact 1.8.0 beside a ^1.2.0.
		expect(
			pack.copyProblems([
				...one,
				'node_modules/@noble/hashes',
				'node_modules/beignet/node_modules/@noble/hashes',
				'node_modules/doberge/node_modules/@noble/hashes'
			])
		).to.deep.equal([]);
	});

	it('decides on every package that either of ours installs', () => {
		const installed = new Set<string>();
		for (const dir of ['.', 'packages/beignet']) {
			const m = manifest(dir);
			installed.add(m.name as string);
			for (const field of ['dependencies', 'peerDependencies'])
				for (const name of Object.keys((m[field] ?? {}) as object))
					installed.add(name);
		}
		expect([...names, ...pack.BYTES_ONLY]).to.have.members([...installed]);
	});
});
