import { MongoClient, type Db } from 'mongodb';

export type Post = {
  _id: string; // slug
  title: string;
  pubDate?: string;
  author?: string;
  description?: string;
  image?: { url: string; alt: string };
  body: string; // markdown
  draft: boolean;
};

export type Project = { _id: string; order: number; draft: boolean; [field: string]: unknown };

export type User = { _id: string; salt: string; hash: string; N: number; r: number; p: number };
export type Session = { _id: string; user: string; expiresAt: Date }; // _id: sha256 of the token

export type Visit = {
  _id?: string; // the id of the page view; older visits have the one Mongo gave them
  at: Date;
  ip: string;
  path: string;
  kind: 'human' | 'bot' | 'lan';
  // Only with consent
  referrer?: string;
  browser?: string;
  os?: string;
  session?: string;
};
export type Visitor = { _id: string; count: number; firstSeen?: Date; lastSeen: Date }; // _id: IP

// Totals of one week, kept forever, without IPs. _id: its Monday (AAAA-MM-DD, Madrid)
export type Week = {
  _id: string;
  views: number;
  visitors: number;
  newVisitors?: number;
  sessions?: number;
  bots?: number;
  lan?: number;
  pages?: { path: string; views: number }[];
  sentAt?: Date;
};

// A message of the contact form. The sender's IP is not stored
export type Message = {
  _id: string; // also the name of its file
  at: Date;
  name: string;
  email: string;
  message: string;
  read: boolean;
  complete: boolean; // false while the attachment is uploading
  file?: { name: string; size: number };
  token?: string; // sha256 of the upload token
  received?: number;
  activeAt?: Date; // last chunk, to drop abandoned uploads
};

export type Translation = {
  _id: string; // <lang>:<sha256 of the text and what decides its translation>
  lang: string;
  page: string;
  source: string;
  text?: string;
  status: 'pending' | 'done' | 'failed';
  attempts: number; // answers that were not valid
  retryAt?: Date;
  at: Date;
  usedAt: Date;
};

export type Counts = { requests: number; errors: number; input: number; cached: number; output: number };
// What Gemini was used in one day. _id: AAAA-MM-DD, Madrid
export type AiUsage = { _id: string; chat?: Counts; translate?: Counts; languages?: Record<string, number> };

// The section "ai" of the panel, or what counts until it is saved
export async function aiSettings(db: Db) {
  const saved = await collections(db).content.findOne({ _id: 'ai' });
  return {
    translateOff: false,
    chatOff: false,
    languages: ['es', 'en'],
    keep: [] as string[],
    notes: '',
    ...(saved?.value as object | undefined),
  };
}

export function createClient(url: string): MongoClient {
  // ignoreUndefined: a post without pubDate is stored without it, not as null
  return new MongoClient(url, { ignoreUndefined: true, serverSelectionTimeoutMS: 5000 });
}

export function collections(db: Db) {
  return {
    content: db.collection<{ _id: string; value: unknown }>('content'),
    projects: db.collection<Project>('projects'),
    posts: db.collection<Post>('posts'),
    settings: db.collection<{ _id: string; count?: number; at?: Date }>('settings'),
    users: db.collection<User>('users'),
    sessions: db.collection<Session>('sessions'),
    visits: db.collection<Visit>('visits'),
    visitors: db.collection<Visitor>('visitors'),
    weeks: db.collection<Week>('weeks'),
    messages: db.collection<Message>('messages'),
    translations: db.collection<Translation>('translations'),
    aiUsage: db.collection<AiUsage>('aiUsage'),
    // Old collection, read only: it is the way back
    blogposts: db.collection<{ url: string }>('blogposts'),
  };
}

// Safe to repeat on every start
export async function createIndexes(db: Db): Promise<void> {
  const { sessions, visits, visitors, translations } = collections(db);
  const year = 365 * 24 * 60 * 60;
  await sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  // Visits, and the IPs not seen again, are dropped after a year
  await visits.createIndex({ at: 1 }, { expireAfterSeconds: year });
  await visitors.createIndex({ lastSeen: 1 }, { expireAfterSeconds: year });
  // Translations of texts no longer on the site go away
  await translations.createIndex({ usedAt: 1 }, { expireAfterSeconds: 180 * 24 * 60 * 60 });
}
