// async-pool.mjs: run async work over a list with a fixed concurrency cap.
// Used by Sleeper sync so per-week fetches can overlap without opening 18 sockets at once.

export async function mapPool(items, concurrency, mapper) {
  const list = Array.from(items);
  const limit = Math.max(1, Number(concurrency) || 1);
  const out = new Array(list.length);
  let next = 0;

  async function worker() {
    while (next < list.length) {
      const index = next;
      next += 1;
      out[index] = await mapper(list[index], index);
    }
  }

  const workers = Array.from({ length: Math.min(limit, list.length) }, () => worker());
  await Promise.all(workers);
  return out;
}
