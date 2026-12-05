/**
 * Polls an async predicate every 10 ms until it resolves truthy, or throws
 * after `timeoutMs`. Use in place of fixed `setTimeout` sleeps wherever a
 * test waits for an async chain (WebCrypto hashing, a peer transport's
 * routing, a Resource assembly) to settle: a fixed sleep races the very
 * chain it waits for and flakes under CPU contention when the whole suite
 * runs in parallel.
 *
 * @param {() => any} fn - Predicate; may be async. Truthy settles the wait.
 * @param {number} [timeoutMs] Deadline (default 2000 ms).
 * @returns {Promise<any>} The truthy value `fn` produced.
 * @throws {Error} when `fn` has not settled within the deadline.
 */
export async function waitFor(fn, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() >= deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}
