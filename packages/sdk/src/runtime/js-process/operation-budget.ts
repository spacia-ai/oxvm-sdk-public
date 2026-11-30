/**
 * How many Linux operations one JS process may have in flight beyond the fixed limits of the transport, the broker
 * relay and the driver. A `node:worker_threads` thread keeps three operations of its parent in flight for as long as it
 * lives: one thread wait and the two pipe reads that pump its stdout and stderr. Without the allowance nine threads
 * leave a process nothing to open a socket with.
 *
 * The transport, the relay, the driver and Rust each count the thread waits the process sent in its life, the one being
 * checked included, so the allowance never comes down. Requests reach each check in the order they were sent, so no
 * check may refuse what the one before it let through; a count of the current waits could, because each layer still
 * counts a wait whose reply is on its way back, and a shrinking allowance could leave more in flight than the reserve
 * for wakes and cancellations above it.
 */

/** OXJR 65543: resolves when a worker thread of the process has ended. */
export const THREAD_WAIT_OPERATION = 65543;
/** Operations in flight per thread wait. Twin: `THREAD_OPERATIONS` in the engine's `runtime/js_process/services/budget.rs`,
 * which counts thread waits the same way. */
const THREAD_OPERATIONS = 3;
/** Threads the allowance counts: the most one process runs (`createWorker` in `workers/native-node-api/worker-threads.ts`).
 * Twin: `BUDGET_THREADS` in the engine's `runtime/js_process/services/budget.rs`. */
const BUDGET_THREADS = 31;

/** The extra operations a process may have in flight once it sent `threadWaits` thread waits. */
export function threadAllowance(threadWaits: number): number {
  return THREAD_OPERATIONS * Math.min(threadWaits, BUDGET_THREADS);
}
