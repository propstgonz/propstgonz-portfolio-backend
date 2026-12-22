import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Post } from '../src/db.ts';
import { extractExcerpt, newestFirst, parseFrontmatter, toMarkdown } from '../src/posts.ts';

test('frontmatter: quotes, nested image and body', () => {
  const { data, body } = parseFrontmatter(
    "---\r\ntitle: 'Hola'\r\npubDate: 2025-12-01\r\nimage:\r\n    url: \"https://x/a.png\"\r\n    alt: \r\n---\r\n\r\n## Texto\r\n",
  );
  assert.deepEqual(data, { title: 'Hola', pubDate: '2025-12-01', image: { url: 'https://x/a.png', alt: '' } });
  assert.equal(body, '\r\n## Texto\r\n');
  assert.deepEqual(parseFrontmatter('## sin cabecera').data, {});
});

test('excerpt: strips markdown and html, cuts at a word', () => {
  assert.equal(extractExcerpt('## **Hola**\n<br>\n<img src="a.png">\n<a href="x">mundo</a>'), 'Hola mundo');
  const long = extractExcerpt('palabra '.repeat(40));
  assert.ok(long.length <= 161 && long.endsWith('palabra…'), long);
});

test('.md copy: what is written is read back', () => {
  const post: Post = {
    _id: 'x',
    title: 'Con "comillas", dos puntos: y \\ barra',
    pubDate: '2025-12-01',
    author: "O'Brien",
    description: 'línea 1\nlínea 2',
    image: { url: '', alt: '# no es un comentario' },
    body: '\n## Texto\n---\nmás\n',
    draft: true,
  };
  const { _id, body, draft, ...fields } = post;
  assert.deepEqual(parseFrontmatter(toMarkdown(post)), { data: fields, body });
});

test('posts sort newest first, undated last', () => {
  const posts = [{ pubDate: '2025-01-01' }, {}, { pubDate: '2026-01-01' }] as Post[];
  assert.deepEqual(posts.sort(newestFirst).map((p) => p.pubDate), ['2026-01-01', '2025-01-01', undefined]);
});
