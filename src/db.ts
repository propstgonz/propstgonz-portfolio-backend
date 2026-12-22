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
    // Old collection, read only: it is the way back
    blogposts: db.collection<{ url: string }>('blogposts'),
  };
}
