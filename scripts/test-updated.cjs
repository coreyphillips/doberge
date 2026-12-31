#!/usr/bin/env node
/*
 * Runs the tests of jointly funded channels once more in the form that mainnet
 * makes: `JOINT_FORMAT=updated` (tests/unit/joint_format.ts). Channels begin
 * there with coins of the older proof format, and wallets make the newer one.
 * A test file belongs here when its imports reach the fixtures of such
 * channels, so a new one is in by itself. `--list` only names them.
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

/** Files that set the format themselves, or test what only regtest has. */
const LEFT_OUT = {
	'extension-coins': 'the module on regtest makes the older format',
	'extension-primary': 'the module on regtest makes the older format',
	'extension-primary-view': 'the module on regtest makes the older format',
	'extension-switch-world': 'the module on regtest makes the older format',
	'extension-together': 'the module on regtest makes the older format',
	'lightning-asset-offer': 'makes its wallet and its host for the older format',
	'lightning-late-listing': 'goes through both formats, test by test'
};

const root = path.resolve(__dirname, '..');
const adapter = path.join(root, 'packages/beignet');
const FIXTURES = [
	path.join(root, 'tests/unit/dual_funding_fixtures.ts'),
	path.join(adapter, 'tests/lightning-joint-hosts.ts')
];
const known = new Map(FIXTURES.map((file) => [file, true]));
/** Whether a file of the tests reaches one of the fixtures. */
const reaches = (file) => {
	if (known.has(file)) return known.get(file);
	// Not yet, for files that import each other.
	known.set(file, false);
	const text = fs.readFileSync(file, 'utf8');
	const found = [...text.matchAll(/from '(\.[^']+)'/g)]
		.map(([, name]) => path.join(path.dirname(file), `${name}.ts`))
		.some(
			(next) => next.includes('/tests/') && fs.existsSync(next) && reaches(next)
		);
	known.set(file, found);
	return found;
};
const testsIn = (folder) =>
	fs
		.readdirSync(folder)
		.filter((name) => name.endsWith('.test.ts'))
		.map((name) => path.join(folder, name))
		.filter(reaches);
const nameOf = (file) => path.basename(file, '.test.ts');

const core = testsIn(path.join(root, 'tests/unit'));
const all = testsIn(path.join(adapter, 'tests'));
const gone = Object.keys(LEFT_OUT).filter(
	(name) => !all.some((file) => nameOf(file) === name)
);
if (gone.length || !core.length)
	throw new Error(`No test of jointly funded channels: ${gone.join(', ')}`);
const host = all.filter((file) => !(nameOf(file) in LEFT_OUT));

if (process.argv.includes('--list')) {
	for (const file of [...core, ...host]) console.log(path.relative(root, file));
	for (const [name, why] of Object.entries(LEFT_OUT))
		console.log(`left out: ${name}, ${why}`);
	return;
}
const mocha = require.resolve('mocha/bin/mocha.js');
const loader = path.join(__dirname, 'register-ts.cjs');
for (const [cwd, files] of [
	[root, core],
	[adapter, host]
]) {
	const { status, error } = spawnSync(
		process.execPath,
		[mocha, '--exit', '--timeout', '60000', '--require', loader, ...files],
		{
			cwd,
			stdio: 'inherit',
			env: { ...process.env, JOINT_FORMAT: 'updated' }
		}
	);
	if (error) throw error;
	if (status !== 0) process.exit(status ?? 1);
}
