// What the banner promises is guaranteed here: from everyone only the full IP, the date and
// the page. Where they came from, browser, system and session only with consent.
// The user agent is never stored: it is only read to tell bots apart.
import { isIP } from 'node:net';
import type { RequestHandler } from 'express';
import type { Db } from 'mongodb';
import { collections, type Visit } from './db.ts';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// A referrer from the site itself is internal navigation
const siteHost = () => new URL(process.env.SITE_URL || 'https://propstgonz.baronette.es').hostname;

const BOT = /bot|crawl|spider|slurp|curl|wget|python|headless|preview|monitor|uptime|lighthouse|http[-_ ]?client|okhttp|axios|node-fetch|libwww|scrapy|facebookexternalhit/i;

// parseUserAgent and referrerHost come from the web (src/lib/metrics.ts)
function parseUserAgent(ua: string): { browser: string; os: string } {
  const browser = /\bEdg\//.test(ua)
    ? 'Edge'
    : /\bOPR\/|\bOpera\b/.test(ua)
      ? 'Opera'
      : /\bFirefox\//.test(ua)
        ? 'Firefox'
        : /\bChrome\//.test(ua)
          ? 'Chrome'
          : /\bSafari\//.test(ua)
            ? 'Safari'
            : 'other';

  const os = /\bWindows\b/.test(ua)
    ? 'Windows'
    : /\bAndroid\b/.test(ua)
      ? 'Android'
      : /\biPhone\b|\biPad\b|\biPod\b/.test(ua)
        ? 'iOS'
        : /\bMacintosh\b|\bMac OS X\b/.test(ua)
          ? 'macOS'
          : /\bLinux\b/.test(ua)
            ? 'Linux'
            : 'other';

  return { browser, os };
}

// Empty for no referrer, an unreadable one or the site itself
function referrerHost(referrer: string): string {
  try {
    const host = new URL(referrer).hostname.replace(/^www\./, '');
    return host === siteHost() ? '' : host;
  } catch {
    return '';
  }
}

const text = (value: unknown) => (typeof value === 'string' ? value : '');

// Without query, control characters or endless length
export const cleanPath = (value: unknown) =>
  text(value).startsWith('/') ? text(value).split(/[?#]/)[0].replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200) : '/';

// What is only kept with consent
const consented = (input: Record<string, unknown>) => ({
  ...parseUserAgent(text(input.userAgent)),
  referrer: referrerHost(text(input.referrer)) || undefined,
  session: text(input.session).replace(/[^\w-]/g, '').slice(0, 64) || undefined,
});

// false: the IP is not valid and nothing is stored
export async function recordVisit(db: Db, input: Record<string, unknown>, now = new Date()): Promise<boolean> {
  const { visits, visitors } = collections(db);
  const ip = text(input.ip);
  if (!isIP(ip)) return false;

  const ua = text(input.userAgent);
  const kind = input.lan === true ? 'lan' : !ua || BOT.test(ua) ? 'bot' : 'human';
  const visit: Visit = { at: now, ip, path: cleanPath(input.path), kind };
  // the web names each page view, so that accepting can find it again
  if (UUID.test(text(input.id))) visit._id = text(input.id);
  if (input.consent === true) Object.assign(visit, consented(input));
  await visits.insertOne(visit);

  if (kind === 'human') {
    await visitors.updateOne(
      { _id: ip },
      { $inc: { count: 1 }, $max: { lastSeen: now }, $setOnInsert: { firstSeen: now } },
      { upsert: true },
    );
  }
  return true;
}

// The page where the banner is accepted was counted before, without details: this fills in
// that visit, the one with the id the page carried. Nothing is created. false: the IP is not valid
export async function completeVisit(db: Db, input: Record<string, unknown>, now = new Date()): Promise<boolean> {
  const ip = text(input.ip);
  if (!isIP(ip)) return false;

  const hourAgo = new Date(now.getTime() - 60 * 60 * 1000);
  // browser: only stored with consent, so a visit without it has no details yet
  await collections(db).visits.updateOne(
    { _id: text(input.visit), ip, kind: 'human', browser: { $exists: false }, at: { $gte: hourAgo } },
    { $set: consented(input) },
  );
  return true;
}

export function visit(db: Db, store = recordVisit): RequestHandler {
  return async (req, res) => {
    if (await store(db, req.body ?? {})) res.status(204).end();
    else res.status(400).json({ error: 'Invalid IP address' });
  };
}
