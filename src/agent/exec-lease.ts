// exec-lease.ts — how long a worker-built run's isolated exec runs attached before it detaches into a task, how long a
// detached one may run, and the bounds of its cancel (docs/spec/ASYNC_CALLS.md, mode 1; the executor is sw-exec-task.ts).

// Every number here is a PLACEHOLDER under the spec's rule 1, as py-lease.ts's are: the lease's value is a bench question,
// so a bench cell sets it with the build define `__EXEC_LEASE_MS__`. Pure: the prompt's lifetimes list (prompts.ts) reads
// the cap, and the service worker the rest.

/** The lease a bench cell builds in (build.mjs `--define __EXEC_LEASE_MS__=…`); undefined when nothing defined it. */
declare const __EXEC_LEASE_MS__: number | undefined;

/** How long an isolated exec runs attached, its served `ml.sh` calls not counted, before it detaches into a task. A
 *  PLACEHOLDER under the spec's rule 1 (its value is a bench question), as `PY_LEASE_MS` and `SH_LEASE_MS` are. */
export const EXEC_LEASE_MS = typeof __EXEC_LEASE_MS__ === "number" ? __EXEC_LEASE_MS__ : 15_000;   // state: fixed

/** The longest a detached exec runs, from its start, before its cancel: 5 min. A placeholder; a pending evaluate keeps the
 *  service worker alive past it (measured M2: 330 s), so nothing is lost to an eviction within it. */
export const EXEC_DETACHED_MAX_MS = 5 * 60_000;   // state: fixed

/** The longest an exec runs attached, whatever its `expect_ms`: 150 s, half the detached cap, as python's. */
export const EXEC_LEASE_MAX_MS = Math.min(150_000, Math.floor(EXEC_DETACHED_MAX_MS / 2));   // state: fixed

/** How long the detach waits for the Debugger domain to arm. An enable that misses it stays pending and arms the task when
 *  the thread frees (about 40 µs a parsed script, measured F2: past roughly 20,000 scripts it is missed too). */
export const EXEC_ARM_MS = 1000;   // state: fixed

/** How long a cancel waits for its pause to land. None by then: our script was idle at an await (measured M3). */
export const EXEC_PAUSE_WAIT_MS = 200;   // state: fixed

/** How long a cancel waits for the terminate's answer, and then for a fresh evaluate that confirms the thread is free. */
export const EXEC_TERMINATE_MS = 1000;   // state: fixed

/** How much of a detached exec's console the worker keeps for `task tail`, from the end: 64 KiB (as characters). */
export const EXEC_TAIL_BYTES = 64 * 1024;   // state: fixed
