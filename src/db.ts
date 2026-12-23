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
    // Old collection, read only: it is the way back
    blogposts: db.collection<{ url: string }>('blogposts'),
  };
}

// Safe to repeat on every start
export async function createIndexes(db: Db): Promise<void> {
  const { sessions } = collections(db);
  await sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
}
