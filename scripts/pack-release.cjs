#!/usr/bin/env node
/*
 * Builds the tarballs a release publishes: doberge and @doberge/beignet. It
 * publishes nothing itself: docs/releasing.md has the steps.
 *
 *   npm run pack:release -- <out-dir> [--beignet <version>] [--allow-dirty]
 *
 * Installs from the lockfile, builds both packages, stamps each build with
 * the source commit, and packs them into <out-dir> beside a SHA256SUMS file.
 * A tarball with anything but the compiled files, their declarations and
 * their maps is refused, and so is one with the text of src/ in a map.
 * It then installs the tarballs with Beignet into an empty CommonJS project,
 * as a host does, and fails unless every entry point loads and is the only
 * way in, `npm ls` is clean, and npm resolved one copy of each package in
 * ONE_COPY.
 *
 * `--beignet` is the Beignet version to install them with, by default the
 * one the adapter is tested on. A working tree with uncommitted changes is
 * refused, and so is a commit on no remote branch, which nobody else could
 * pack again. `--allow-dirty` takes both, and marks the commit `-dirty` when
 * there are changes. Set SOURCE_DATE_EPOCH to fix the build time, so one
 * commit always packs to the same bytes.
 */
const childProcess = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.resolve(__dirname, '..');
const PACKAGES = [root, path.join(root, 'packages', 'beignet')];
const USAGE =
	'usage: npm run pack:release -- <out-dir> [--beignet <version>] [--allow-dirty]';
/** Scripts npm runs when a package is installed as a dependency. */
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall'];
const INSTALLED_FIELDS = [
	'dependencies',
	'peerDependencies',
	'optionalDependencies'
];
/**
 * Passed to tsc for a release build. tsconfig.json embeds the sources in
 * the maps so a local build can be debugged without src/; a tarball keeps
 * the maps, which name each source file and line, and none of the text.
 */
const RELEASE_TSC_ARGS = ['--inlineSources', 'false'];
/** Every file a tarball may hold. */
const SHIPPED =
	/^package\/(package\.json|README\.md|LICENSE|dist\/([\w-]+\/)*(build-info\.json|[\w-]+\.(js|js\.map|d\.ts)))$/;
/**
 * The packages whose objects, classes or module state cross between Beignet,
 * these two packages and their host, each with what a second copy would break.
 */
const ONE_COPY = {
	beignet:
		"the host's Wallet and node come from it, and the adapter asks the copy it loads itself what the engine can do and takes its scripts and enums",
	doberge:
		'its errors and tree nodes are told by instanceof, and the locks over one set of stores live in the module',
	'@doberge/beignet':
		"its entries share modules, and the extension's refusals are told by instanceof",
	'bitcoinjs-lib':
		'its Transaction and Psbt objects go both ways, some told by instanceof, and initEccLib sets the curve library for the whole module',
	bip32:
		"the wallet's keys are its nodes: the engine makes them, and the adapter derives from them and signs with them",
	'@bitcoinerlab/secp256k1':
		'both sides hand this module to initEccLib of the one bitcoinjs-lib, which knows it by identity, so the last one loaded serves both'
};
/**
 * What these packages install that only turns bytes into bytes. npm nests a
 * copy of it wherever something else in the tree takes a newer version, and
 * as many copies as it likes do no harm (#190).
 */
const BYTES_ONLY = ['@noble/hashes', '@noble/ciphers', 'bech32'];

/**
 * The file with the gate of jointly funded channels on mainnet. No entry point
 * may lead to it, so that no app can shut it over channels that it holds.
 */
const SWITCH = 'doberge/dist/lightning/dual-funding-network.js';

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** The file `npm pack` writes for a package. */
const tarballName = ({ name, version }) =>
	`${name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`;

/**
 * Why a manifest cannot ship in a tarball, one line per problem. npm refuses
 * a private package, and keeps a scoped one from everyone else unless told
 * otherwise. A `file:`, git, URL or alias spec does not resolve on the
 * machine that installs the tarball, and an install script would run there.
 */
const manifestProblems = (manifest) => {
	const problems = [];
	if (manifest.private) problems.push(`${manifest.name} is private`);
	if (manifest.publishConfig?.access !== 'public')
		problems.push(
			`${manifest.name} does not set publishConfig.access to "public"`
		);
	for (const field of INSTALLED_FIELDS)
		for (const [name, spec] of Object.entries(manifest[field] ?? {}))
			if (typeof spec !== 'string' || !/^[0-9A-Za-z.^~<>=|*+ -]+$/.test(spec))
				problems.push(
					`${manifest.name} ${field}.${name} is "${spec}", not a registry version`
				);
	for (const script of INSTALL_SCRIPTS)
		if (manifest.scripts?.[script] !== undefined)
			problems.push(`${manifest.name} has a ${script} script`);
	if (manifest.gypfile) problems.push(`${manifest.name} sets gypfile`);
	return problems;
};

/** True when a source map carries the text of a source file. */
const embedsSources = (map) =>
	Array.isArray(map?.sourcesContent) &&
	map.sourcesContent.some((text) => text !== null && text !== undefined);

/**
 * Why the unpacked files of a tarball are not what a reader should get, one
 * line per problem: a file that is no part of a build, one that names a
 * folder of this machine, or a source map with the text of a file in it.
 */
const fileProblems = (name, dir) => {
	const problems = [];
	const embedded = [];
	const files = fs
		.readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => !entry.isDirectory())
		.map((entry) => path.join(entry.parentPath, entry.name))
		.sort();
	for (const file of files) {
		const rel = path.relative(dir, file).split(path.sep).join('/');
		if (!SHIPPED.test(rel)) {
			problems.push(`${name} ships ${rel}`);
			continue;
		}
		const text = fs.readFileSync(file, 'utf8');
		if ([root, os.homedir()].some((folder) => text.includes(folder + path.sep)))
			problems.push(`${name} names a folder of this machine in ${rel}`);
		if (!rel.endsWith('.map')) continue;
		let map;
		try {
			map = JSON.parse(text);
		} catch {
			map = undefined;
		}
		// A map that does not parse cannot be shown to be free of them.
		if (map === undefined || embedsSources(map)) embedded.push(rel);
	}
	if (embedded.length)
		problems.push(
			`${name} embeds source text in ${embedded.length} source map${embedded.length === 1 ? '' : 's'}, the first ${embedded[0]}`
		);
	return problems;
};

/**
 * Why npm's tree does not hold exactly one copy of each package in ONE_COPY,
 * one line per problem. `locked` is the folders its package-lock.json names.
 */
const copyProblems = (locked) =>
	Object.keys(ONE_COPY).flatMap((name) => {
		const copies = locked.filter(
			(key) =>
				key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`)
		);
		return copies.length === 1
			? []
			: [
					`npm resolved ${copies.length} copies of ${name}: ${copies.join(', ')}`
				];
	});

const fail = (message) => {
	throw new Error(message);
};

const spawn = (cmd, args, opts) => {
	const result = childProcess.spawnSync(cmd, args, {
		cwd: root,
		encoding: 'utf8',
		maxBuffer: 64 * 1024 * 1024,
		...opts
	});
	if (result.error) throw result.error;
	if (result.status !== 0)
		fail(
			`${cmd} ${args.join(' ')} exited with ${result.status}\n${result.stdout ?? ''}${result.stderr ?? ''}`
		);
	return result.stdout;
};
/** Runs a step whose output the caller should see as it happens. */
const step = (cmd, args, opts) => {
	console.log(`\n> ${cmd} ${args.join(' ')}`);
	spawn(cmd, args, { stdio: 'inherit', ...opts });
};
const capture = (cmd, args, opts) => spawn(cmd, args, opts);

const parseArgs = (argv) => {
	const args = { allowDirty: false };
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--allow-dirty') args.allowDirty = true;
		else if (argv[i] === '--beignet') args.beignet = argv[++i] ?? fail(USAGE);
		else if (argv[i].startsWith('-') || args.out !== undefined) fail(USAGE);
		else args.out = argv[i];
	}
	if (args.out === undefined) fail(USAGE);
	return args;
};

/** The commit being packed, refusing a tree that differs from it and a commit nobody else has. */
const sourceCommit = (out, allowDirty) => {
	// The output directory may sit inside the repository.
	const inside = path.relative(root, out);
	const pathspec =
		inside && !inside.startsWith('..') && !path.isAbsolute(inside)
			? ['--', '.', `:(exclude)${inside}`]
			: [];
	const changes = capture('git', ['status', '--porcelain', ...pathspec]).trim();
	if (changes && !allowDirty)
		fail(
			`the working tree differs from HEAD, so no commit describes this build:\n${changes}\nCommit the changes, or pass --allow-dirty.`
		);
	if (
		!allowDirty &&
		!capture('git', ['branch', '-r', '--contains', 'HEAD']).trim()
	)
		fail(
			'HEAD is on no remote branch, so nobody else can pack it again. Push it, or pass --allow-dirty.'
		);
	return (
		capture('git', ['rev-parse', 'HEAD']).trim() + (changes ? '-dirty' : '')
	);
};

const buildTime = () => {
	const epoch = process.env.SOURCE_DATE_EPOCH;
	if (epoch === undefined) return new Date().toISOString();
	if (!/^\d+$/.test(epoch))
		fail(`SOURCE_DATE_EPOCH is "${epoch}", not seconds`);
	return new Date(Number(epoch) * 1000).toISOString();
};

/** Installs the tarballs beside Beignet in an empty project and checks the result. */
const smokeTest = (tarballs, manifests, beignet, info) => {
	const project = fs.mkdtempSync(path.join(os.tmpdir(), 'doberge-pack-'));
	try {
		fs.writeFileSync(
			path.join(project, 'package.json'),
			JSON.stringify({ name: 'pack-smoke', version: '0.0.0', private: true })
		);
		// As a host installs them, with no flag that shapes the tree. Nothing
		// here needs a dependency's install script to load.
		step(
			'npm',
			[
				'install',
				'--no-audit',
				'--no-fund',
				'--ignore-scripts',
				`beignet@${beignet}`,
				...tarballs
			],
			{ cwd: project }
		);
		// Exits non-zero for a missing, invalid or extraneous package, an
		// unmet peer range included.
		const tree = JSON.parse(
			capture('npm', ['ls', '--all', '--json'], { cwd: project })
		);
		if (tree.problems?.length) fail(`npm ls: ${tree.problems.join('\n')}`);

		const copies = copyProblems(
			Object.keys(readJson(path.join(project, 'package-lock.json')).packages)
		);
		if (copies.length) fail(copies.join('\n'));

		const entries = manifests.flatMap((manifest) =>
			Object.keys(manifest.exports ?? { '.': 0 }).map((key) =>
				path.posix.join(manifest.name, key)
			)
		);
		const probe = `
			const names = ${JSON.stringify(manifests.map((m) => m.name))};
			const loaded = {};
			const given = new Set();
			const walk = (value) => {
				if (!value || typeof value !== 'object' || given.has(value)) return;
				given.add(value);
				Object.values(value).forEach(walk);
			};
			for (const id of ${JSON.stringify(entries)}) {
				loaded[id] = Object.keys(require(id)).length;
				walk(require(id));
			}
			const builds = names.map((id) => require(id).buildInfo());
			const { version } = require('@doberge/beignet/extension')
				.createAssetExtension({ role: 'primary' });
			const reached = names
				.flatMap((name) =>
					fs
						.readdirSync('node_modules/' + name + '/dist', { recursive: true })
						.filter((file) => file.endsWith('.js'))
						.map((file) => name + '/dist/' + file.replaceAll(path.sep, '/'))
				)
				.filter((id) => {
					try {
						return require.resolve(id);
					} catch (error) {
						return error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED';
					}
				});
			const { mainnetDualFunding } = require(
				path.resolve('node_modules', ${JSON.stringify(SWITCH)})
			);
			if (!mainnetDualFunding || given.has(mainnetDualFunding))
				reached.push('mainnetDualFunding');
			process.stdout.write(
				JSON.stringify({ loaded, builds, version, reached })
			);
		`;
		const { loaded, builds, version, reached } = JSON.parse(
			capture(process.execPath, ['-e', probe], { cwd: project })
		);
		for (const id of entries)
			if (!loaded[id]) fail(`require('${id}') exported nothing`);
		if (reached.length)
			fail(`a host reaches past the entry points: ${reached.join(', ')}`);
		for (const build of builds)
			if (build?.commit !== info.commit || build?.builtAt !== info.builtAt)
				fail(`buildInfo() returned ${JSON.stringify(build)}`);
		if (version !== manifests[1].version)
			fail(`the extension says it is ${version}`);
		console.log(
			`\nInstalled with beignet@${beignet}: ${entries.length} entry points load, npm ls is clean, one copy each of ${Object.keys(ONE_COPY).join(', ')}.`
		);
	} finally {
		fs.rmSync(project, { recursive: true, force: true });
	}
};

const main = () => {
	const args = parseArgs(process.argv.slice(2));
	const out = path.resolve(args.out);
	const info = {
		commit: sourceCommit(out, args.allowDirty),
		builtAt: buildTime()
	};
	const beignet =
		args.beignet ??
		readJson(path.join(PACKAGES[1], 'package.json')).devDependencies.beignet;

	step('npm', ['ci']);
	// build:all, with the release arguments handed to each package's tsc.
	step('npm', ['run', 'build', '--', ...RELEASE_TSC_ARGS]);
	step('npm', [
		'run',
		'build',
		'--workspace=@doberge/beignet',
		'--',
		...RELEASE_TSC_ARGS
	]);

	const manifests = PACKAGES.map((dir) =>
		readJson(path.join(dir, 'package.json'))
	);
	if (manifests[1].peerDependencies[manifests[0].name] !== manifests[0].version)
		fail(
			`${manifests[1].name} must peer on ${manifests[0].name} ${manifests[0].version} exactly`
		);
	const stamps = PACKAGES.map((dir) =>
		path.join(dir, 'dist', 'build-info.json')
	);
	const unstamped = stamps.map((file) => fs.readFileSync(file));
	fs.mkdirSync(out, { recursive: true });
	const tarballs = manifests.map((manifest) =>
		path.join(out, tarballName(manifest))
	);
	try {
		for (const file of stamps)
			fs.writeFileSync(file, `${JSON.stringify(info, null, '\t')}\n`);
		for (const [i, dir] of PACKAGES.entries()) {
			fs.rmSync(tarballs[i], { force: true });
			// No lifecycle script may rebuild over the stamped build.
			capture('npm', ['pack', '--ignore-scripts', '--pack-destination', out], {
				cwd: dir
			});
			if (!fs.existsSync(tarballs[i])) fail(`npm pack wrote no ${tarballs[i]}`);
		}
	} finally {
		// A later run from dist/ is an ordinary build again.
		for (const [i, file] of stamps.entries())
			fs.writeFileSync(file, unstamped[i]);
	}

	const problems = [];
	for (const [i, file] of tarballs.entries()) {
		const packed = JSON.parse(
			capture('tar', ['-xOzf', file, 'package/package.json'])
		);
		problems.push(...manifestProblems(packed));
		const stamped = capture('tar', [
			'-xOzf',
			file,
			'package/dist/build-info.json'
		]);
		if (JSON.parse(stamped).commit !== info.commit)
			problems.push(`${manifests[i].name} is not stamped with ${info.commit}`);
		const unpacked = fs.mkdtempSync(path.join(os.tmpdir(), 'doberge-unpack-'));
		try {
			capture('tar', ['-xzf', file, '-C', unpacked]);
			problems.push(...fileProblems(manifests[i].name, unpacked));
		} finally {
			fs.rmSync(unpacked, { recursive: true, force: true });
		}
	}
	if (problems.length) fail(problems.join('\n'));

	smokeTest(tarballs, manifests, beignet, info);

	const sums = tarballs.map((file) => {
		const digest = crypto
			.createHash('sha256')
			.update(fs.readFileSync(file))
			.digest('hex');
		return `${digest}  ${path.basename(file)}`;
	});
	fs.writeFileSync(path.join(out, 'SHA256SUMS'), `${sums.join('\n')}\n`);
	console.log(`\ncommit   ${info.commit}\nbuiltAt  ${info.builtAt}\n`);
	for (const [i, file] of tarballs.entries())
		console.log(`${sums[i]}  (${fs.statSync(file).size} bytes)`);
	console.log(`\nWrote ${tarballs.length} tarballs and SHA256SUMS to ${out}`);
};

if (require.main === module) {
	try {
		main();
	} catch (error) {
		console.error(`pack:release failed: ${error.message}`);
		process.exit(1);
	}
}

module.exports = {
	BYTES_ONLY,
	ONE_COPY,
	copyProblems,
	fileProblems,
	manifestProblems,
	tarballName
};
