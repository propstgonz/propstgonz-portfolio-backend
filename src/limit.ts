import { isIP } from 'node:net';

// Who counts as one visitor. An IPv6 user owns a whole /64 and can change address at will
export function ipKey(ip: string): string {
  const plain = ip.replace(/^::ffff:(?=\d+\.)/i, '').split('%')[0];
  if (isIP(plain) !== 6) return plain;
  // URL writes it in one canonical form; then "::" is expanded to reach the first 4 groups
  const [head, tail] = new URL(`http://[${plain}]`).hostname.slice(1, -1).split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return `${groups.slice(0, 4).join(':')}::/64`;
}

// Sliding window per IP, kept in memory: a restart clears it
export function rateLimiter(max: number, windowMs: number) {
  const hits = new Map<string, number[]>();

  function limited(ip: string): boolean {
    const key = ipKey(ip);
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

  return { limited, clear: (ip: string) => hits.delete(ipKey(ip)) };
}
