// Sliding window per key, kept in memory: a restart clears it
export function rateLimiter(max: number, windowMs: number) {
  const hits = new Map<string, number[]>();

  function limited(key: string): boolean {
    const now = Date.now();
    const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);

    if (recent.length >= max) {
      hits.set(key, recent);
      return true;
    }

    recent.push(now);
    hits.set(key, recent);

    if (hits.size > 1000) {
      for (const [other, times] of hits) {
        if (times.every((t) => now - t >= windowMs)) hits.delete(other);
      }
    }

    return false;
  }

  return { limited, clear: (key: string) => hits.delete(key) };
}
