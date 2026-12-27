import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { validateItem, validateSection } from '../src/schema.ts';

const seed = JSON.parse(await readFile(new URL('../seed/content.json', import.meta.url), 'utf8'));

test('the whole seed passes and comes out unchanged', () => {
  for (const [name, value] of Object.entries(seed.content)) assert.deepEqual(validateSection(name, value), value);
  for (const project of seed.projects) assert.deepEqual(validateItem('projects', project), project);
});

test('a post like the real ones passes; empty optional fields are left out', () => {
  const post = {
    slug: 'Pensamientos-que-surgen',
    title: 'Pensamientos',
    pubDate: '2026-02-03',
    author: 'Propst',
    image: { url: '', alt: 'Yo cuando te pille' },
    body: '## Texto\n<br>\n<a href="x">y</a>',
    draft: false,
  };
  assert.deepEqual(validateItem('posts', post), { ...post, image: { alt: 'Yo cuando te pille' } });
  assert.deepEqual(validateItem('posts', { ...post, author: '', description: '  ', image: { url: '', alt: '' } }), {
    slug: post.slug,
    title: post.title,
    pubDate: post.pubDate,
    body: post.body,
    draft: false,
  });
});

test('what is rejected says which field of which item', () => {
  const social = { label: 'x', href: '/x', icon: '/x.svg' };
  const reject = (value: unknown, message: RegExp) => assert.throws(() => validateSection('socials', value), message);
  for (const href of ['javascript:alert(1)', 'JavaScript:alert(1)', 'data:text/html,x', '//evil.example', '/\\evil.example', '/\t/evil.example']) {
    reject([social, { ...social, href }], /Redes, elemento 2, campo «Enlace»/);
  }
  reject([{ ...social, icon: 'mailto:a@b.es' }], /campo «Icono»/);
  reject([{ ...social, other: 1 }], /elemento 1: campo desconocido «other»/);
  reject([{ ...social, label: ' ' }], /campo «Texto»: es obligatorio/);
  reject([{ ...social, label: 'x'.repeat(201) }], /200 caracteres/);
  assert.throws(() => validateItem('posts', { slug: '../x', title: 't', body: 'b' }), /«Identificador en la URL»/);
  assert.throws(() => validateItem('posts', { slug: 'x', title: 't', body: 'b', pubDate: '2026-02-30' }), /AAAA-MM-DD/);
});

test('a project takes a cover and a date, both checked', () => {
  const project = { slug: 'x', name: 'n', tagline: 't', description: 'd', highlights: ['h'], stack: ['s'] };
  const full = { ...project, date: '2026-02-03', cover: { url: '/c.webp', alt: 'a' } };
  assert.deepEqual(validateItem('projects', full), full);
  assert.throws(() => validateItem('projects', { ...full, cover: { url: 'javascript:alert(1)' } }), /«Portada», campo «Imagen»/);
  assert.throws(() => validateItem('projects', { ...full, date: '2026-02-30' }), /AAAA-MM-DD/);
});

test('a rig id works in a URL and is not repeated', () => {
  const rig = { id: 'main-pc', name: 'n', os: 'o', role: 'r', color: '#000000', specs: [{ label: 'l', value: 'v' }] };
  for (const id of ['a/b', 'c#', '.', '..', 'a b']) {
    assert.throws(() => validateSection('rigs', [{ ...rig, id }]), {
      message: 'Rigs, elemento 1, campo «Identificador»: solo letras, números, - y _',
    });
  }
  assert.throws(() => validateSection('rigs', [rig, { ...rig, id: 'nas' }, rig]), {
    message: 'Rigs, elemento 3, campo «Identificador»: ya lo usa otro elemento de la lista',
  });
});
