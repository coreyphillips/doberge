#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
compose=(docker compose -f docker/compose.yml)
# The proof rules mainnet has now, with a released tapd that has them, under a
# project of its own.
if [ "${REGTEST_ACTIVATION:-}" = 1 ]; then
	compose+=(-f docker/compose.activation.yml)
	export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-doberge-regtest-activation}"
	export TAP_ACTIVATION_HEIGHT=1
fi
cert_dir=
finish() {
	status=$?
	[ -n "$cert_dir" ] && rm -rf "$cert_dir"
	if [ "$status" -ne 0 ]; then
		echo "regtest failed. The stack is left running for inspection:" >&2
		echo "  ${compose[*]} logs" >&2
		echo "Stop it with: ${COMPOSE_PROJECT_NAME:+COMPOSE_PROJECT_NAME=$COMPOSE_PROJECT_NAME }npm run regtest:stop" >&2
	fi
}
trap finish EXIT
"${compose[@]}" up -d --wait bitcoind electrs lnd
npm run build:all
node scripts/check-uri.cjs
TS_REGISTER_PROJECT=examples/tsconfig.json node -r ./scripts/register-ts.cjs examples/run.ts --bootstrap
# CI sets TAPD_PREBUILT=1 after loading a cached image, since compiling tapd
# takes most of the run.
if [ "${TAPD_PREBUILT:-}" = 1 ]; then tapd_build=--no-build; else tapd_build=--build; fi
"${compose[@]}" up -d "$tapd_build" --wait tapd
cert_dir=$(mktemp -d)
"${compose[@]}" cp tapd:/root/.tapd/tls.cert "$cert_dir/tapd.cert"
export NODE_EXTRA_CA_CERTS="$cert_dir/tapd.cert"
TS_REGISTER_PROJECT=examples/tsconfig.json node -r ./scripts/register-ts.cjs examples/run.ts --configure-universe
TS_REGISTER_PROJECT=examples/tsconfig.json node -r ./scripts/register-ts.cjs examples/run.ts
TS_REGISTER_PROJECT=examples/tsconfig.json node -r ./scripts/register-ts.cjs examples/interop.cjs
