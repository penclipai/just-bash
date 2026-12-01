# Verification for automa/rsi-round4 nounset fixes (2026-12-01)

Commit `cdee5301` (`fix(interpreter,python3): fix nounset fatal paths and worker bridge stop`) on `automa/rsi-round4`, based on vendored Automa pin `dab7d77a`. Upstream `vercel-labs/just-bash` `ec5ab766` was already an ancestor (merge `42de63de`); no new upstream sync commit.

## Product fixes (class a)

- `isFatalInterpreterError` now treats fatal interpreter paths, including `SecurityViolationError`, as fatal under `set -u` rather than swallowing them in arith / `[[` / `let`.
- `${!undef}` under `set -u` is fatal.
- Three stale Oils `## SKIP` markers that had started passing were removed.
- `BridgeHandler.stop` runs when the python3 worker fails.

## Gates (Node unit tests after the fix)

- Targeted nounset tests in `nounset-fatal.test.ts` plus related suites: 126/126 before commit (unit1-cont).
- Full `pnpm test:unit`: 9 failed / 667 passed files, 25 failed / 16517 passed / 98 skipped (baseline at `dab7d77a` was 30 failed / 16503 passed / 98 skipped). `spec.test.ts` 20→16 failing cases. Zero new failures.
- comment-sicko: 0 comments on added lines; it asked to include `SecurityViolationError` in `isFatalInterpreterError`, which landed in `cdee5301`.

## Residuals (not fixed in this PR)

- **(b) environment.** `python.wasm` is a 132-byte Git LFS pointer (no `git-lfs` here). `tar` xz needs native `node-liblzma` (`pkg-config` / `liblzma-dev` absent).
- **(c) documented Oils / wc mismatches.** 15 Oils nounset tests still expect status 1 vs GNU `bash -c` 127 (`CHANGES-AUTOMA.md`). One `wc -l` 3-column padding mismatch vs coreutils 9.7.
- Automa `vendor/just-bash` is not updated by this fork PR; Automa still pins `dab7d77a` until a separate vendor bump.
