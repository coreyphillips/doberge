# Security policy

doberge is experimental and young. Use it for small amounts only: the
[README](README.md) says why.
Reports are welcome, for `main` and for the latest release.

## Reporting a vulnerability

Report privately through
[GitHub security advisories](https://github.com/coreyphillips/doberge/security/advisories/new).
Do not open a public issue, pull request or discussion for a vulnerability.

Include the affected version or commit, what an attacker can do, and the
steps or a test that shows it.

## Scope

In scope: anything under `src/` and `packages/`, such as proof or
signature verification that accepts something it should reject, loss or
misdirection of assets or keys, and a peer or courier that can crash or
stall a client.

Out of scope: the regtest stack under `docker/`, which uses fixed local
credentials by design, and vulnerabilities in tapd, lnd or Bitcoin Core
themselves. Report those upstream.
