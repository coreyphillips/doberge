import ts from '@doberge/typescript6';
import { expect } from 'chai';
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import {
	ACTIVATION_HEIGHTS,
	SPLIT_TREE_ACTIVATION_HEIGHTS
} from '../../src/proof/activation';

/*
 * Where the code of the two packages knows a network. A place that is not
 * listed here takes it from a record instead: `network.ts` of the adapter,
 * and `dual-funding-network.ts` for what a jointly funded channel needs.
 * Comments are not code and are not read.
 */
const ROOT = path.join(__dirname, '../..');
const SOURCES = ['src', 'packages/beignet/src'];

/** The words for a network that each file writes, in a string or a name. */
const WORDS: Record<string, string> = {
	// The two records.
	'src/lightning/dual-funding-network.ts':
		'MAINNET Mainnet REGTEST Regtest mainnet tapbc taprt',
	'packages/beignet/src/network.ts':
		'mainnet regtest signet tapbc taprt taptb testnet testnet3 testnet4',
	// The networks themselves: their prefixes, coin types and heights.
	'src/address/params.ts':
		'mainnet regtest signet simnet tapbc taprt tapsb taptb testnet3 testnet4',
	'src/tappsbt/interface.ts': 'mainnet regtest simnet testnet3',
	'src/proof/activation.ts': 'mainnet signet testnet3 testnet4',
	// One confirmation on a chain whose blocks its user mines.
	'src/tapgarden/reorg.ts': 'regtest simnet',
	// The version bytes of the extended key a group key is derived with.
	'src/crypto/pedersen.ts': 'MAINNET',
	'src/asset/group-key.ts': 'MAINNET',
	// Samples of a store's rows.
	'src/store/conformance.ts': 'taprt',
	// The module's own networks, each with its servers.
	'packages/beignet/src/extension-networks.ts': 'mainnet regtest',
	// The engine's word for the rules that a wallet runs by.
	'packages/beignet/src/extension-types.ts': 'mainnet'
};
const WORD =
	/tapbc|taptb|taprt|tapsb|mainnet|regtest|signet|simnet|testnet\d?/gi;

/** Who asks for a record, and how often. All others are handed one. */
const ASKED: Record<string, string[]> = {
	// The core: once in each request, whose plan keeps the answer.
	dualFundingNetwork: [
		'packages/beignet/src/network.ts',
		'src/lightning/dual-funding-close.ts',
		'src/lightning/dual-funding-conversion.ts',
		'src/lightning/dual-funding.ts'
	],
	// A host with `dualFunding`: once, where it is made.
	jointNetwork: ['packages/beignet/src/lightning-host.ts'],
	networksWith: [
		'packages/beignet/src/lightning-channel.ts',
		'packages/beignet/src/lightning-host.ts',
		'packages/beignet/src/network.ts'
	],
	networksOf: ['packages/beignet/src/index.ts', 'packages/beignet/src/keys.ts']
};
/** The switch of jointly funded channels on mainnet: declared, off, and read once. */
const SWITCH = 'mainnetDualFunding';
/** What a network is told by, and may not be asked for in place. */
const TOLD_BY = /(^|\W)(network|hrp|chainParamsHrp|coinType)$/i;
/** The functions that are told a coin type, and as which argument. */
const COIN_TYPE_OF: Record<string, number> = {
	tapKeyPath: 0,
	bip32DerivationFromKeyDesc: 1
};

const HEIGHTS = new Set<number>([
	...Object.values(ACTIVATION_HEIGHTS),
	...Object.values(SPLIT_TREE_ACTIVATION_HEIGHTS)
]);

interface Known {
	/** Words for a network, by file. */
	words: Record<string, string>;
	/** Files that ask for a record, by what they call. */
	asked: Record<string, string[]>;
	/** Each time that the switch is named, by file, and what it is made. */
	switched: string[];
	/** What is asked of a network, a coin type or a height, written in place. */
	written: string[];
}

const filesIn = (dir: string): string[] =>
	readdirSync(path.join(ROOT, dir), { recursive: true, encoding: 'utf8' })
		.filter((name) => name.endsWith('.ts'))
		.map((name) => path.posix.join(dir, name.split(path.sep).join('/')));
const FILES = SOURCES.flatMap(filesIn).sort();

const hasNumber = (n: ts.Node): boolean =>
	ts.isNumericLiteral(n) || !!ts.forEachChild(n, hasNumber);
const isLiteral = (n: ts.Node): boolean =>
	ts.isStringLiteralLike(n) || ts.isNumericLiteral(n);
/** What `n` gives a name to, with that name, if it does. */
const named = (n: ts.Node): [ts.Node, ts.Node] | undefined => {
	if (
		(ts.isPropertyAssignment(n) ||
			ts.isPropertyDeclaration(n) ||
			ts.isVariableDeclaration(n) ||
			ts.isParameter(n) ||
			ts.isBindingElement(n)) &&
		n.initializer
	)
		return [n.name, n.initializer];
	return ts.isBinaryExpression(n) &&
		n.operatorToken.kind === ts.SyntaxKind.EqualsToken
		? [n.left, n.right]
		: undefined;
};

/** What the code of `files` knows. `texts` stands in for the text of a file. */
const known = (
	files: readonly string[],
	texts: Record<string, string> = {}
): Known => {
	const asked = new Map(
		Object.keys(ASKED).map((name): [string, string[]] => [name, []])
	);
	const words: Known['words'] = {};
	const switched: string[] = [];
	const written: string[] = [];
	for (const file of files) {
		const source = ts.createSourceFile(
			file,
			texts[file] ?? readFileSync(path.join(ROOT, file), 'utf8'),
			ts.ScriptTarget.ES2022,
			true
		);
		const text = (n: ts.Node): string => n.getText(source);
		const found = new Set<string>();
		const visit = (n: ts.Node): void => {
			// The path of an import names a file, and not a network.
			if (ts.isImportDeclaration(n)) return;
			if (ts.isExportDeclaration(n)) {
				if (n.exportClause) visit(n.exportClause);
				return;
			}
			if (
				ts.isIdentifier(n) ||
				ts.isStringLiteralLike(n) ||
				ts.isTemplateHead(n) ||
				ts.isTemplateMiddleOrTemplateTail(n)
			) {
				for (const [word] of n.text.matchAll(WORD)) found.add(word);
				if (n.text === SWITCH)
					switched.push(
						file +
							(ts.isVariableDeclaration(n.parent) ? `: ${text(n.parent)}` : '')
					);
			}
			const given = named(n);
			if (
				(ts.isNumericLiteral(n) && HEIGHTS.has(Number(n.text))) ||
				(given && /coinType$/.test(text(given[0])) && hasNumber(given[1])) ||
				(!given &&
					ts.isBinaryExpression(n) &&
					[n.left, n.right].some(isLiteral) &&
					[n.left, n.right].some((side) => TOLD_BY.test(text(side)))) ||
				(ts.isElementAccessExpression(n) &&
					TOLD_BY.test(text(n.argumentExpression)))
			)
				written.push(`${file}: ${text(n)}`);
			if (ts.isSwitchStatement(n) && TOLD_BY.test(text(n.expression)))
				written.push(`${file}: switch (${text(n.expression)})`);
			if (ts.isCallExpression(n)) {
				const callee = ts.isPropertyAccessExpression(n.expression)
					? n.expression.name
					: n.expression;
				asked.get(text(callee))?.push(file);
				const told = n.arguments[COIN_TYPE_OF[text(callee)]];
				if (told && hasNumber(told)) written.push(`${file}: ${text(n)}`);
			}
			ts.forEachChild(n, visit);
		};
		visit(source);
		if (found.size) words[file] = [...found].sort().join(' ');
	}
	return { words, asked: Object.fromEntries(asked), switched, written };
};

describe('where the code knows a network', () => {
	it('is in the records, and in the places listed here', () => {
		const { words, asked, switched, written } = known(FILES);
		expect(words).to.deep.equal(WORDS);
		expect(asked).to.deep.equal(ASKED);
		expect(switched).to.deep.equal([
			'src/lightning/dual-funding-network.ts: mainnetDualFunding = { enabled: false }',
			'src/lightning/dual-funding-network.ts'
		]);
		expect(
			written.filter(
				(at) =>
					!/^(src\/proof\/activation|packages\/beignet\/src\/network)\.ts:/.test(
						at
					)
			)
		).to.deep.equal([
			'src/lightning/funding-wallet.ts: TapHrp[cfg.network]',
			'src/tapfreighter/freighter.ts: TapHrp[this.cfg.network]',
			"src/tapgarden/reorg.ts: network === 'regtest'",
			"src/tapgarden/reorg.ts: network === 'simnet'",
			"src/tappsbt/interface.ts: hrp === ''"
		]);
	});

	it('is noticed anywhere else, however it is written', () => {
		const file = 'src/other.ts';
		const other = (text: string): unknown => {
			const { words, asked, switched, written } = known([file], {
				[file]: text
			});
			return [words[file], Object.values(asked).flat(), switched, written];
		};
		expect(
			other("/** On regtest, `taprt`. */ import './mainnet';")
		).to.deep.equal([undefined, [], [], []]);
		const cases: [text: string, seen: Partial<Record<keyof Known, string>>][] =
			[
				["prepare({ chainParamsHrp: 'taprt' })", { words: 'taprt' }],
				['hdCoinType(TapHrp.mainnet)', { words: 'mainnet' }],
				['Error(`${step} runs on regtest only`)', { words: 'regtest' }],
				["taggedHash('TaprootAssets/Splice/Regtest/v1')", { words: 'Regtest' }],
				[
					"if (wallet.network === 'bitcoin') return",
					{ written: "wallet.network === 'bitcoin'" }
				],
				[
					"'x' !== this.wallet.network",
					{ written: "'x' !== this.wallet.network" }
				],
				['const coinType = on ? 0 : 1', { written: 'coinType = on ? 0 : 1' }],
				['this.coinType = 1', { written: 'this.coinType = 1' }],
				[
					'const at = (index: bigint, coinType = 1) => index',
					{ written: 'coinType = 1' }
				],
				['if (keys.coinType === 1) return', { written: 'keys.coinType === 1' }],
				['switch (wallet.network) {}', { written: 'switch (wallet.network)' }],
				['TapHrp[adapter.network]', { written: 'TapHrp[adapter.network]' }],
				[
					'tapKeyPath(1, family, index)',
					{ written: 'tapKeyPath(1, family, index)' }
				],
				[
					'tappsbt.bip32DerivationFromKeyDesc(key, 1)',
					{ written: 'tappsbt.bip32DerivationFromKeyDesc(key, 1)' }
				],
				['const from = 978_493', { written: '978_493' }],
				['const again = jointNetwork(hrp)', { asked: file }],
				['lightning.dualFundingNetwork(hrp)', { asked: file }],
				[
					'core.mainnetDualFunding.enabled = on',
					{ words: 'mainnet', switched: file }
				]
			];
		for (const [text, seen] of cases)
			expect(other(text), text).to.deep.equal([
				seen.words,
				seen.asked ? [file] : [],
				seen.switched ? [file] : [],
				seen.written ? [`${file}: ${seen.written}`] : []
			]);
	});
});
