#!/bin/sh
# All component checks, run from any working directory. No remote operations.
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"
(
  cd collector
  pnpm check
  pnpm test
  pnpm test:price-sync
  node scripts/sync-legacy-pricing.mjs --check
)
cargo fmt --manifest-path reporters/rust/Cargo.toml --check
cargo clippy --locked --manifest-path reporters/rust/Cargo.toml --all-targets -- -D warnings
cargo test --locked --manifest-path reporters/rust/Cargo.toml
cargo build --locked --manifest-path reporters/rust/Cargo.toml
python3 -m unittest discover -s reporters/rust/tests -v
python3 -m unittest discover -s reporters/shell/tests -v
python3 -m unittest discover -s tools/claude-tmux/tests -v
shellcheck hook.sh install-hooks.sh reporters/shell/*.sh clients/awesomewm/local-hook.sh scripts/check.sh
stylua --config-path clients/awesomewm/stylua.toml --check init.lua clients/awesomewm
lua5.4 clients/awesomewm/tests/cloud_state.lua
lua5.4 clients/awesomewm/tests/entrypoints.lua
lua5.4 clients/awesomewm/tests/finished.lua
lua5.4 clients/awesomewm/tests/format.lua
