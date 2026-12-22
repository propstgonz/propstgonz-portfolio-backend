import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Post } from './db.ts';

// parseFrontmatter, extractExcerpt and slugFromUrl behave like the ones in the web (src/lib)

export type Frontmatter = Partial<Pick<Post, 'title' | 'pubDate' | 'author' | 'description' | 'image'>>;

function stripQuotes(value: string): string {
  const singleQuoted = value.match(/^'([^']*)'$/);
  if (singleQuoted) return singleQuoted[1];
  const doubleQuoted = value.match(/^"(.*)"$/);
  if (!doubleQuoted) return value;
  try {
    return JSON.parse(value); // undoes the escapes of our own .md copies
  } catch {
    return doubleQuoted[1].includes('"') ? value : doubleQuoted[1];
  }
}

export function parseFrontmatter(raw: string): { data: Frontmatter; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { data: {}, body: raw };

  const [, block, body] = match;
  const data: Frontmatter = {};
  let inImage = false;

  for (const line of block.split(/\r?\n/)) {
    if (/^image:\s*$/.test(line)) {
      inImage = true;
      continue;
    }

    const nested = inImage ? line.match(/^\s+(\w+):\s*(.*)$/) : null;
    if (nested) {
      const [, key, value] = nested;
      const clean = stripQuotes(value.trim());
      if (key === 'url') data.image = { url: clean, alt: data.image?.alt ?? '' };
      else if (key === 'alt') data.image = { url: data.image?.url ?? '', alt: clean };
      continue;
    }

    inImage = false;
    const top = line.match(/^(\w+):\s*(.*)$/);
    if (!top) continue;
    const [, key, value] = top;
    const clean = stripQuotes(value.trim());
    if (key === 'title') data.title = clean;
    else if (key === 'pubDate') data.pubDate = clean;
    else if (key === 'author') data.author = clean;
    else if (key === 'description') data.description = clean;
  }

  return { data, body };
}

export function extractExcerpt(body: string, maxLen = 160): string {
  const text = body
    .replace(/\r\n/g, '\n')
    .replace(/<\/?h[1-6]>/gi, ' ')
    .replace(/<a\b[^>]*>/gi, ' ')
    .replace(/<\/a>/gi, ' ')
    .split('\n')
    .map((line) =>
      line
        .replace(/^#{1,6}\s+/, '')
        .replace(/<br\s*\/?>/gi, ' ')
        .replace(/<img\b[^>]*>/gi, '')
        .replace(/[*_`]/g, '')
        .trim()
    )
    .filter(Boolean)
    .join(' ')
    .trim();

  if (text.length <= maxLen) return text;

  const cut = text.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > 40 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

export function slugFromUrl(url: string): string {
  const seg = url.split('/').pop() ?? url;
  return seg.replace(/\.md$/, '');
}

export const describe = (post: Post): string => post.description ?? extractExcerpt(post.body);

// Newest first; posts without a readable date go last
export function newestFirst(a: Post, b: Post): number {
  const time = (post: Post) => Date.parse(post.pubDate ?? '') || -Number.MAX_VALUE;
  return time(b) - time(a);
}

export function toMarkdown(post: Post): string {
  const line = (key: string, value?: string) => (value === undefined ? [] : [`${key}: ${JSON.stringify(value)}`]);
  return [
    '---',
    ...line('title', post.title),
    ...line('pubDate', post.pubDate),
    ...line('author', post.author),
    ...line('description', post.description),
    ...(post.image ? ['image:', ...line('  url', post.image.url), ...line('  alt', post.image.alt)] : []),
    `draft: ${post.draft}`,
    '---',
    post.body,
  ].join('\n');
}

export async function writeMarkdownCopy(portfolioDir: string, post: Post): Promise<void> {
  // The slug becomes a file name: nothing that could leave the folder
  if (!/^[\p{L}\p{M}\p{N}_-]+$/u.test(post._id)) {
    throw new Error(`"${post._id}" cannot be used as a file name (only letters, numbers, - and _)`);
  }
  const dir = path.join(portfolioDir, 'blog');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${post._id}.md`), toMarkdown(post));
}
