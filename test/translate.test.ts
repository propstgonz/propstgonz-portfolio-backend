// POST /translate of the real server against the test Mongo and an imitation of Gemini.
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { collections } from '../src/db.ts';
import { today } from '../src/gemini.ts';
import { startFakeGemini } from './fake-gemini.ts';
import { startServer, testDatabase } from './helpers.ts';

const database = testDatabase('translate');
const { client, db } = database;
const { translations, aiUsage, content } = collections(db);

let fake: Awaited<ReturnType<typeof startFakeGemini>>;
let server: Awaited<ReturnType<typeof startServer>>;

before(async () => {
  fake = await startFakeGemini();
  server = await startServer(database, { GEMINI_API_KEY: 'gemini-secret', GEMINI_URL: fake.url });
});
beforeEach(async () => {
  fake.requests.length = 0;
  await Promise.all([translations.deleteMany(), aiUsage.deleteMany(), content.deleteOne({ _id: 'ai' })]);
});
after(async () => {
  server.server.kill();
  fake.close();
  await db.dropDatabase();
  await client.close();
  await rm(server.root, { recursive: true, force: true });
});

const translate = (texts: string[], { wait = true, lang = 'de', ip = '203.0.113.1' } = {}) =>
  server.call('POST', '/translate', {
    body: { lang, page: '/x?y', segments: texts.map((text) => ({ text, lang: 'en' })), wait },
    headers: { 'x-client-ip': ip },
  });
const sent = () => fake.requests.map((r) => JSON.parse(r.body.input[0].content[0].text).items.map((i: { text: string }) => i.text));

test('asked once, stored, reused by everyone; only what changes is asked again', async () => {
  const texts = ['uno <1>two</1> <x2>docker ps</x2><3/>', 'three', 'three'];
  assert.deepEqual((await translate(texts, { wait: false })).body, { texts: [null, null, null] });
  assert.equal(fake.requests.length, 0);

  const first = await translate(texts);
  const expected = ['[de] UNO <1>TWO</1> <x2>docker ps</x2><3/>', '[de] THREE', '[de] THREE'];
  assert.deepEqual([first.status, first.body], [200, { texts: expected }]);
  assert.deepEqual(sent(), [[texts[0], 'three']]);
  const { body, headers } = fake.requests[0];
  assert.deepEqual([body.model, body.store, body.stream, headers['api-revision']], ['gemini-3.5-flash-lite', false, true, '2026-05-20']);

  // Another visitor, with and without waiting
  assert.deepEqual((await translate(texts, { ip: '203.0.113.2' })).body, first.body);
  assert.deepEqual((await translate(texts, { wait: false })).body, first.body);
  assert.equal(fake.requests.length, 1);

  await translate(['uno changed', 'three']);
  assert.deepEqual(sent().at(-1), ['uno changed']);

  const usage = await aiUsage.findOne({ _id: today() });
  assert.deepEqual(usage?.translate, { requests: 2, errors: 0, input: 200, cached: 20, output: 50 });
  assert.deepEqual(usage?.languages, { de: 2 });
  assert.equal((await translations.findOne({ source: 'three' }))?.page, '/x');
});

test('the original language comes back as it is', async () => {
  assert.deepEqual((await translate(['hello'], { lang: 'en' })).body, { texts: ['hello'] });
  assert.equal(fake.requests.length, 0);
  for (const body of [{ lang: 'qq', segments: [] }, { lang: 'de', segments: [{ text: 'a' }] }, {}]) {
    assert.deepEqual((await server.call('POST', '/translate', { body })).body, { error: 'invalid' });
  }
  const huge = await server.call('POST', '/translate', { body: { lang: 'de', segments: 'x'.repeat(2 * 1024 * 1024) } });
  assert.deepEqual([huge.status, huge.body], [400, { error: 'invalid' }]);
});

test('two visitors at the same time make one request', async () => {
  fake.next.push('slow');
  const first = translate(['together']);
  await sleep(300);
  const [a, b] = await Promise.all([first, translate(['together'], { ip: '203.0.113.2' })]);
  assert.deepEqual(a.body, b.body);
  assert.equal(a.body.texts[0], '[de] TOGETHER');
  assert.equal(fake.requests.length, 1);
});

test('broken tags are asked again alone, then failed until retryAt', async () => {
  const bad = 'a <1>!broken</1> one';
  assert.deepEqual((await translate([bad, 'fine'])).body, { texts: [null, '[de] FINE'] });
  assert.deepEqual(sent(), [[bad, 'fine'], [bad]]);
  const doc = await translations.findOne({ source: bad });
  assert.deepEqual([doc?.status, doc?.attempts], ['failed', 1]);
  const wait = doc!.retryAt!.getTime() - Date.now();
  assert.ok(wait > 9 * 60_000 && wait <= 10 * 60_000);

  assert.deepEqual((await translate([bad])).body, { texts: [null] });
  assert.equal(fake.requests.length, 2);
  await translations.updateOne({ source: bad }, { $set: { retryAt: new Date(0) } });
  await translate([bad]);
  assert.equal(fake.requests.length, 4);
  assert.equal((await translations.findOne({ source: bad }))?.attempts, 2);
});

test('a failure of the service is retried once and does not count as an attempt', async () => {
  fake.next.push('500');
  assert.deepEqual((await translate(['again'])).body, { texts: ['[de] AGAIN'] });
  assert.deepEqual(fake.requests.map((r) => r.body.model), ['gemini-3.5-flash-lite', 'gemini-helium']);

  fake.next.push('500', 'cut');
  assert.deepEqual((await translate(['never'])).body, { texts: [null] });
  const doc = await translations.findOne({ source: 'never' });
  assert.deepEqual([doc?.status, doc?.attempts], ['failed', 0]);
  assert.ok(doc!.retryAt!.getTime() - Date.now() <= 2 * 60_000);
  assert.equal((await aiUsage.findOne({ _id: today() }))?.translate?.errors, 3);
});

test('a model over its limit is left alone and the other does its work; with both, a pause', async () => {
  const other = testDatabase('limits');
  const own = await startServer(other, { GEMINI_API_KEY: 'test-key', GEMINI_URL: fake.url });
  const ask = async (text: string) =>
    (await own.call('POST', '/translate', { headers: { 'x-client-ip': '203.0.113.9' }, body: { lang: 'de', page: '/x', wait: true, segments: [{ text, lang: 'en' }] } })).body;
  try {
    fake.next.push('429');
    assert.deepEqual(await ask('first'), { texts: ['[de] FIRST'] });
    assert.deepEqual(await ask('second'), { texts: ['[de] SECOND'] });
    const models = () => fake.requests.map((r) => r.body.model);
    assert.deepEqual(models(), ['gemini-3.5-flash-lite', 'gemini-helium', 'gemini-helium']);

    fake.next.push('429');
    await ask('third');
    assert.equal(models().length, 4);
    await ask('fourth');
    assert.equal(models().length, 4);
  } finally {
    own.server.kill();
    await other.db.dropDatabase();
    await other.client.close();
    await rm(own.root, { recursive: true, force: true });
  }
});

test('a term to keep stays, and only changes the texts that have it', async () => {
  await translate(['my homelab', 'other']);
  await content.insertOne({ _id: 'ai', value: { keep: ['homelab'] } });
  assert.deepEqual((await translate(['my homelab', 'other'])).body.texts, ['[de] MY homelab', '[de] OTHER']);
  assert.deepEqual(sent().at(-1), ['my homelab']);
  assert.match(fake.requests.at(-1)!.body.system_instruction, /Never translate these terms: homelab\./);
});

test('what a restart left pending is picked up', async () => {
  await translate(['left']);
  await translations.updateMany({}, { $set: { status: 'pending' }, $unset: { text: '' } });
  assert.deepEqual((await translate(['left'], { wait: false })).body, { texts: [null] });
  assert.deepEqual((await translate(['left'])).body, { texts: ['[de] LEFT'] });
  assert.equal(fake.requests.length, 2);
});

test('30 waits per IP, none counted if stored, no limit for the web itself', async () => {
  const ip = '203.0.113.9';
  for (let i = 0; i < 30; i++) assert.equal((await translate([`n ${i}`], { ip })).status, 200);
  assert.deepEqual((await translate(['one more'], { ip })).body, { error: 'limit' });
  assert.equal((await translate(['n 1'], { ip })).status, 200);
  for (const own of ['127.0.0.1', '::1']) {
    for (let i = 0; i < 31; i++) assert.equal((await translate([`${own} ${i}`], { ip: own })).status, 200);
    // Nobody is waiting: with the good model
    assert.equal(fake.requests.at(-1)!.body.model, 'gemini-helium');
  }
});

test('with the daily tokens spent only what is stored is served', async () => {
  await translate(['kept']);
  await aiUsage.updateOne({ _id: today() }, { $set: { 'translate.input': 1_000_000 } });
  assert.deepEqual((await translate(['new'])).body, { error: 'limit' });
  assert.equal((await translate(['kept'])).status, 200);
  assert.equal(fake.requests.length, 1);
});

test('switched off from the panel', async () => {
  const features = async () => (await server.call('GET', '/content')).body;
  assert.deepEqual((await features()).features, { translate: true, chat: true, languages: ['es', 'en'] });
  await content.insertOne({ _id: 'ai', value: { translateOff: true, languages: ['de'] } });
  const body = await features();
  assert.deepEqual(body.features, { translate: false, chat: true, languages: ['de'] });
  assert.equal('ai' in body, false);
  const off = await translate(['x']);
  assert.deepEqual([off.status, off.body], [404, { error: 'off' }]);
});

test('without a key everything is off', async () => {
  const other = testDatabase('nokey');
  const bare = await startServer(other, { GEMINI_API_KEY: '', GEMINI_URL: fake.url });
  try {
    assert.deepEqual((await bare.call('GET', '/content')).body.features, { translate: false, chat: false, languages: ['es', 'en'] });
    for (const route of ['/translate', '/chat']) {
      const res = await bare.call('POST', route, { body: {} });
      assert.deepEqual([res.status, res.body], [404, { error: 'off' }]);
    }
    assert.equal(fake.requests.length, 0);
  } finally {
    bare.server.kill();
    await other.db.dropDatabase();
    await other.client.close();
    await rm(bare.root, { recursive: true, force: true });
  }
});
