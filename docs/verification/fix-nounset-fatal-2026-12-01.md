# Verification for automa/rsi-round4 nounset fixes (2026-12-01)

Commit `cdee5301` (`fix(interpreter,python3): fix nounset fatal paths and worker bridge stop`) on `automa/rsi-round4`, based on vendored Automa pin `dab7d77a`. Upstream `vercel-labs/just-bash` `ec5ab766` was already an ancestor (merge `42de63de`); no new upstream sync commit.

## Product fixes (class a)

- `isFatalInterpreterError` (including `SecurityViolationError`) now treats fatal interpreter errors as fatal rather than swallowing them in arith / `[[` / `let`. This applies unconditionally, not only under `set -u`. Self-review added `SecurityViolationError` to that predicate.
- `${!undef}` under `set -u` is a non-fatal `BadSubstitutionError` (exit 1, execution continues), matching GNU Bash 5.2.37. Indirect target lookup remains fatal: `r=unset_target; echo "${!r}"` exits 127.
- Three stale Oils `## SKIP` markers that had started passing were removed.
- `BridgeHandler.stop` runs when the python3 worker fails.

## Gates (Node unit tests after the fix)

- Pre-edit targeted nounset suite (unit1, before `unit1-cont`): 126/126.
- unit1-cont targeted files (`nounset-fatal`, `bridge-handler`, `python3.queue-timeout-exploit`, `python3.worker-protocol-abuse`): 26/26.
- Full `pnpm test:unit`: 9 failed / 667 passed files, 25 failed / 16517 passed / 98 skipped (baseline at `dab7d77a` was 30 failed / 16503 passed / 98 skipped). `spec.test.ts` 20→16 failing cases. Zero new failures. One of the five resolved file failures (`python-sqlite-information-disclosure.test.ts`) is a vacuous pass because `python.wasm` is still an unhydrated 132-byte Git LFS pointer.

## Residuals (not fixed in this PR)

- **(b) environment.** `python.wasm` is a 132-byte Git LFS pointer (no `git-lfs` here). `tar` xz needs native `node-liblzma` (`pkg-config` / `liblzma-dev` absent).
- **(c) documented Oils / wc mismatches.** 15 Oils nounset tests still expect status 1 vs GNU `bash -c` 127 (`CHANGES-AUTOMA.md`). One `wc -l` 3-column padding mismatch vs coreutils 9.7.
- Automa `vendor/just-bash` is not updated by this fork PR; Automa still pins `dab7d77a` until a separate vendor bump.
