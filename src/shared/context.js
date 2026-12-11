import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Per-request (or per-job) context, so every log line carries the request id
 * without passing it through every function.
 * @type {AsyncLocalStorage<{ requestId?: string, jobId?: string }>}
 */
export const context = new AsyncLocalStorage();

export function currentRequestId() {
  return context.getStore()?.requestId;
}

/**
 * @template T
 * @param {{ requestId?: string, jobId?: string }} store
 * @param {() => T} fn
 * @returns {T}
 */
export function runWithContext(store, fn) {
  return context.run(store, fn);
}
