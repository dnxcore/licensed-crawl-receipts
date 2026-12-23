#!/bin/sh
# Build both contracts and copy the WASM to contracts/wasm/, the files the tests and deploy use.
# Needs the Stellar CLI 30: soroban-sdk 30 refuses to build a contract without it.
set -eu
cd "$(dirname "$0")/../contracts"
stellar contract build --locked
mkdir -p wasm
cp target/wasm32v1-none/release/receipts_registry.wasm target/wasm32v1-none/release/payment_slot.wasm wasm/
