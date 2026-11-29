/**
 * Runs `fn` over `items` with at most `concurrency` in flight; results keep the input order.
 * Stops taking new items once `signal` aborts or an item throws, and only returns (or throws the
 * first error) after every in-flight item has settled, so nothing keeps running behind the caller.
 */
export async function mapLimit<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (next < items.length && !failed && !signal?.aborted) {
      const index = next++;
      try {
        results[index] = await fn(items[index], index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  const settled = await Promise.allSettled(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  const rejected = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
  if (rejected) throw rejected.reason;
  if (signal?.aborted) throw signal.reason ?? new Error("Stopped");
  return results;
}

/**
 * Like mapLimit, but one failing item does not sink the rest: it is reported and left out.
 * Errors that `isFatal` accepts (out of credit) still stop everything.
 */
export async function mapSettled<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
  isFatal: (error: unknown) => boolean,
  signal?: AbortSignal,
): Promise<{ results: (R | null)[]; errors: string[] }> {
  const errors: string[] = [];
  const results = await mapLimit(
    items,
    concurrency,
    async (item, index) => {
      try {
        return await fn(item, index);
      } catch (error) {
        if (isFatal(error)) throw error;
        errors.push((error as Error).message);
        return null;
      }
    },
    signal,
  );
  return { results, errors };
}
