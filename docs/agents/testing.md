# Testing

## Fuzzing the sync queues

`web/src/syncFuzz.test.ts` runs random sequences of edits, renames, lost answers, offline periods and closed tabs on the real `SyncQueue` and `OpsQueue`, with a server in memory. Its rules: every word typed and not discarded ends up in the vault, and no conflict appears unless the note was edited in two places, an edit was discarded, or a save lost its answer. `pnpm test:web` runs a few sequences from a fixed seed.

After a change to `syncQueue.ts`, `opsQueue.ts`, `localCache.ts`, `noteContent.ts` or the save logic of `DocumentView.tsx`, search further with other seeds:

```sh
SYNC_FUZZ_SEED=$RANDOM SYNC_FUZZ_RUNS=10000 pnpm --dir web test src/syncFuzz.test.ts
```

A failure prints the shortest sequence it found; the same seed and number of runs find it again. Before fixing the app, reproduce the loss in a test of its own, next to those of the module at fault: a sequence stops meeting the bug as soon as the steps change.

The `Tab` class there repeats the save logic of `DocumentView` without rendering, so keep the two alike. Not covered: folders, moves, notes not yet created, and on S3 a second tab or a lost answer to a rename (the edit then stays on the device under the old path).

## Reproducing a load flake

A web test that passes alone but fails on a busy machine (CI, a shared host) depends on timing. Make it red on demand before fixing it:

1. Saturate the CPU with N busy loops, where N is 1 to 1.5 × `nproc`, and kill them on exit so none outlives the shell (bash; zsh does not word-split `$pids`):

   ```sh
   n=$(nproc)   # up to 1.5 × nproc
   pids=""
   trap 'kill $pids' EXIT
   for _ in $(seq "$n"); do node -e "while(1){}" & pids="$pids $!"; done
   ```

2. Run only the suspect files under that load: `pnpm --dir web test <files>`.
3. The reproduction counts when it is red at the base commit and green with the fix over 5 runs each. Then run the full `pnpm test:web` under the same load: it passes 5 runs in a row.

Reference numbers from #13 on a 4-core machine: 3 loops failed 2 of 5 runs, 6 loops failed 5 of 5.

The fix belongs in the test: fake timers, or awaiting the state the assertion needs. To assert that something did not happen, await `settled()` (`web/src/test-settled.ts`) instead of sleeping. Production code and timeouts stay as they are (`CODING_STANDARDS.md`). `pnpm check:web` enforces the timeout half with `scripts/check-test-timeouts.mjs`: an explicit `timeout` option in a web test passes only with a `// test-timeout-allowed: <reason>` comment on the line above, for a wait on a real production delay at least as long as the 1 s default.
