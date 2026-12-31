# @doberge/beignet

Connects the asset library [doberge](https://github.com/coreyphillips/doberge)
to the [Beignet](https://github.com/coreyphillips/beignet) engine, and neither
contains nor replaces that engine: `beignet` is installed beside it, from its
own package. Together the three let a Beignet wallet hold, send and receive
Taproot Assets. The adapter has three entries:

- `@doberge/beignet`: assets on chain. Keys, signing, fee funding, chain
  access and protection of the coins that carry assets.
- `@doberge/beignet/lightning`: asset channels, for a host that runs Beignet's
  own Lightning node.
- `@doberge/beignet/extension`: both of them as the extension a Beignet daemon
  loads, with HTTP routes for an app. It runs on regtest, and on mainnet within
  the limits below. The daemon has to run the Beignet installed beside the
  module, so start it from the loader's own folder.

> **Young: use small amounts only.** It is tested on regtest and has run on
> testnet4, but it has not been tested on mainnet, so use no more than you can
> afford to lose. The units in an open Lightning channel have no way back once
> the device that runs the channel is lost: neither a backup nor the recovery
> phrase brings them home. A channel that both sides fund, and so the switch of
> a channel between bitcoin and an asset, runs on regtest. On mainnet it is
> early: it has [limits](https://github.com/coreyphillips/doberge/blob/main/docs/beignet.md#channels-on-mainnet),
> and needs a Beignet that is open for it, which none was by 30 December 2026.
> Read [what asset channels do not do](https://github.com/coreyphillips/doberge/blob/main/docs/lightning-limits.md)
> first.

On chain, too, the recovery phrase alone brings no asset back: keep a copy of
the wallet's asset stores with it.

## Install

```sh
npm install @doberge/beignet doberge beignet@0.47
```

`doberge` and `beignet` are peer dependencies: the adapter works on the
host's own `Wallet` instance. It takes Beignet 0.47.11 or a later 0.47, and
exactly its own version of `doberge`, so update the two together.

npm 12 does not build Beignet's SQLite module by itself. For a daemon or a
store on disk, run
`npm install-scripts approve better-sqlite3 && npm rebuild better-sqlite3`.

## Use

This runs as it is, offline and in memory:

```js
const { Wallet, generateMnemonic } = require('beignet');
const { createBeignetAdapter } = require('@doberge/beignet');

(async () => {
	const created = await Wallet.create({
		mnemonic: generateMnemonic(),
		network: 'regtest',
		remainOffline: true
	});
	if (created.isErr()) throw created.error;
	const tap = createBeignetAdapter(created.value);
	console.log(await tap.freighter.listBalances()); // []
})();
```

An app opens its own wallet and gives the adapter durable stores,
`createBeignetAdapter(wallet, { stores, keyIndexes })`: the same ones every
time the adapter is rebuilt, or it forgets its assets and hands out keys it
has already used. The wallet's recovery phrase alone brings no asset back, so
back these stores up too. The
[Beignet walkthrough](https://github.com/coreyphillips/doberge/blob/main/docs/beignet.md)
covers persistence, couriers, fees, recovery, asset channels and the
extension.

## What later versions keep

Until 1.0 a new minor version may change the JavaScript API. This holds for
every 0.x after 0.1.0:

- **Stored rows.** It reads every row an earlier one wrote. It may add rows
  and optional fields. Going back to an earlier version is not covered while
  an asset channel is open.
- **Messages between two hosts.** It may add messages and odd records, which
  an earlier host passes over. A changed opening, splice, conversion or close
  gets a new version number, and a host that does not know that number
  refuses before it signs the transaction. What both sides build for the
  payments of an open channel stays as it is.
- **The extension's routes.** It may add routes, fields, options, events and
  codes, so pass over what you do not know. It does not rename or remove one,
  or change its meaning or its unit. Texts for people may change.

## License

MIT
