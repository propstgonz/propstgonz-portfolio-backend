// The contact form against the real server. The mail goes to a tiny SMTP server in here.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readdir, rm, truncate, utimes, writeFile } from 'node:fs/promises';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { setUser } from '../src/auth.ts';
import { createInbox } from '../src/contact.ts';
import { collections } from '../src/db.ts';
import { startServer, testDatabase } from './helpers.ts';

const database = testDatabase('messages');
const { client, db } = database;
const { messages } = collections(db);
const MB = 1024 ** 2;
const MAX = 20 * MB;

const mails: string[] = [];
let mailDown = false;
const smtp = createServer((socket: Socket) => {
  if (mailDown) return void socket.destroy();
  let data = '';
  let inMail = false;
  socket.write('220 test\r\n');
  socket.on('data', (chunk) => {
    data += chunk;
    if (inMail) {
      if (!data.endsWith('\r\n.\r\n')) return;
      mails.push(data);
      inMail = false;
      socket.write('250 ok\r\n');
    } else if (data.startsWith('DATA')) {
      inMail = true;
      socket.write('354 go\r\n');
    } else socket.write(data.startsWith('QUIT') ? '221 bye\r\n' : '250 ok\r\n');
    data = '';
  });
});

let server: Awaited<ReturnType<typeof startServer>>;
let call: (typeof server)['call'];
let session: Record<string, string>;
let dir: string;
let ip = 0;

before(async () => {
  smtp.listen(0);
  await once(smtp, 'listening');
  server = await startServer(database, {
    MESSAGES_MAX_GB: String(MAX / 1024 ** 3),
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String((smtp.address() as AddressInfo).port),
    SMTP_USER: 'web@example.test',
    CONTACT_TO: 'yo@example.test',
  });
  call = server.call;
  dir = server.dirs.messages;
  await setUser(db, 'admin', 'una contraseña larga');
  const { body } = await call('POST', '/login', { body: { user: 'admin', password: 'una contraseña larga' } });
  session = { 'x-session': body.token };
});

beforeEach(async () => {
  mails.length = 0;
  mailDown = false;
  await messages.deleteMany({});
});

after(async () => {
  server.server.kill();
  smtp.close();
  await db.dropDatabase();
  await client.close();
  await rm(server.root, { recursive: true, force: true });
});

const form = { name: 'Ana', email: 'ana@example.test', message: 'Texto secreto\nen dos líneas' };
// Every message from a new IP, or the rate limit gets in the way
const open = (body: unknown, from = `198.51.100.${++ip}`) =>
  call('POST', '/contact', { body, headers: { 'x-client-ip': from } });
const put = (id: string, token: string, offset: number, data: Buffer) =>
  call('PUT', `/contact/${id}/file`, {
    body: data,
    headers: { 'x-upload-token': token, 'x-offset': String(offset), 'content-type': 'application/octet-stream' },
  });
const list = async () => (await call('GET', '/admin/messages', { headers: session })).body;
// Waits for a mail that says `text`; earlier tests may still be delivering theirs
const mail = async (text = '') => {
  const found = () => mails.filter((m) => m.includes(text));
  for (let i = 0; i < 50 && !found().length; i++) await wait(100);
  return found().join('').replace(/=\r\n/g, '');
};
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');

test('without a file: saved, listed, marked as read; the notice has no text', async () => {
  const { status, body } = await open(form);
  assert.deepEqual([status, Object.keys(body)], [201, ['id']]);
  const sent = await mail();
  assert.match(sent, /Nuevo mensaje de Ana/);
  assert.match(sent, /panel#mensajes/);
  assert.doesNotMatch(sent, /secreto/);

  const [message] = (await list()).messages;
  assert.deepEqual({ ...message, at: 0 }, { id: body.id, at: 0, ...form, read: false });
  assert.equal((await call('PUT', `/admin/messages/${body.id}`, { headers: session, body: { read: true } })).status, 200);
  assert.equal((await list()).messages[0].read, true);
  assert.equal((await call('GET', '/admin/messages')).status, 401);

  assert.equal((await open({ ...form, name: 'a\nb' })).status, 400);
  assert.deepEqual((await open({ ...form, file: { name: 'x', size: 3 * 1024 ** 3 + 1 } })).body, { error: 'Your file exceeds 3GB' });
  for (let i = 0; i < 3; i++) await open(form, '192.0.2.9');
  assert.equal((await open(form, '192.0.2.9')).status, 429);
});

test('upload in chunks, download it whole or by range, delete it', async () => {
  const data = randomBytes(9 * MB);
  const { body } = await open({ ...form, file: { name: '../informe "año".pdf', size: data.length } });
  const { id, uploadToken } = body;
  assert.equal((await list()).messages.length, 0); // not while it is uploading
  assert.equal((await list()).used, 0);

  assert.equal((await put(id, 'otro', 0, data.subarray(0, 10))).status, 403);
  assert.deepEqual((await put(id, uploadToken, 0, data.subarray(0, 4 * MB))).body, { received: 4 * MB, done: false });
  assert.equal((await list()).used, 4 * MB);
  const wrong = await put(id, uploadToken, 0, data.subarray(0, 10));
  assert.deepEqual([wrong.status, wrong.body.received], [409, 4 * MB]);
  assert.equal((await put(id, uploadToken, 4 * MB, data.subarray(0, 4 * MB + 1))).status, 400); // over 4 MB
  // The same chunk twice at once: one goes in, the other one does not (busy, or already there)
  const twice = await Promise.all([1, 2].map(() => put(id, uploadToken, 4 * MB, data.subarray(4 * MB, 8 * MB))));
  const [ok, no] = twice.map((r) => r.status).sort();
  assert.ok(ok === 200 && (no === 409 || no === 429), `${ok} ${no}`);
  assert.equal((await put(id, uploadToken, 8 * MB, data.subarray(0, 2 * MB))).status, 400); // more than declared
  assert.ok(!mails.some((m) => m.includes('informe'))); // no notice until it is whole
  assert.deepEqual((await put(id, uploadToken, 8 * MB, data.subarray(8 * MB))).body, { received: data.length, done: true });
  assert.equal((await put(id, uploadToken, data.length, Buffer.from('x'))).status, 409);
  assert.match(await mail('informe'), /informe/);

  const file = await call('GET', `/admin/messages/${id}/file`, { headers: session });
  assert.equal(hash(file.body), hash(data));
  assert.equal(file.headers.get('content-type'), 'application/octet-stream');
  assert.equal(file.headers.get('x-content-type-options'), 'nosniff');
  assert.match(file.headers.get('content-disposition')!, /^attachment; filename="informe .*filename\*=UTF-8''informe%20%22a%C3%B1o%22\.pdf$/);
  const part = await call('GET', `/admin/messages/${id}/file`, { headers: { ...session, range: 'bytes=100-199' } });
  assert.deepEqual([part.status, part.body], [206, data.subarray(100, 200)]);

  assert.equal((await call('DELETE', `/admin/messages/${id}`, { headers: session })).status, 200);
  assert.deepEqual(await readdir(dir), []);
  assert.equal((await list()).used, 0);
});

// A PUT that sends its headers and three bytes, and then nothing
async function stalled(id: string, token: string) {
  const socket = connect(server.port, 'localhost');
  await once(socket, 'connect');
  let answer = '';
  socket.on('data', (chunk) => (answer += chunk));
  socket.write(`PUT /contact/${id}/file HTTP/1.1\r\nHost: x\r\nx-api-key: key\r\nx-upload-token: ${token}\r\n`);
  socket.write('x-offset: 0\r\nContent-Length: 3000000\r\n\r\nabc');
  await wait(200);
  return { socket, answer: () => answer };
}

test('the token is checked before the body; one chunk at a time per message', async () => {
  const { id, uploadToken } = (await open({ ...form, file: { name: 'x', size: 3 * MB } })).body;
  const stranger = await stalled(id, 'otro');
  assert.match(stranger.answer(), /^HTTP\/1\.1 403 /); // answered without waiting for the rest
  stranger.socket.destroy();

  const slow = await stalled(id, uploadToken);
  assert.equal(slow.answer(), '');
  assert.equal((await put(id, uploadToken, 0, Buffer.from('abc'))).status, 429);
  slow.socket.destroy(); // once it is gone, the next one gets in
  await wait(200);
  assert.equal((await put(id, uploadToken, 0, Buffer.from('abc'))).status, 200);
  await clearFiles();
});

test('a file shorter than what Mongo says is not padded: the upload goes back', async () => {
  const data = Buffer.from('abcdefghi');
  const { id, uploadToken } = (await open({ ...form, file: { name: 'x', size: 9 } })).body;
  await put(id, uploadToken, 0, data.subarray(0, 6));
  await truncate(path.join(dir, id), 2); // as after a power cut
  const short = await put(id, uploadToken, 6, data.subarray(6));
  assert.deepEqual([short.status, short.body.received], [409, 2]);
  assert.deepEqual((await put(id, uploadToken, 2, data.subarray(2))).body, { received: 9, done: true });
  const file = await call('GET', `/admin/messages/${id}/file`, { headers: session });
  assert.equal(file.body.toString(), 'abcdefghi');
  await clearFiles();
});

test('broken JSON leaves nothing of what was typed in the log', async () => {
  // The parse error quotes the text around the mistake, and carries the whole body
  const broken = Buffer.from('{"email":"ana@example.test","password": hunter2-secreto}');
  for (const route of ['/contact', '/login']) {
    const headers = { 'content-type': 'application/json' };
    assert.equal((await call('POST', route, { body: broken, headers })).status, 400);
  }
  await wait(200);
  assert.match(server.log(), /\[POST \/login\] 400 entity\.parse\.failed/);
  assert.doesNotMatch(server.log(), /hunter2|ana@example/);
});

const clearFiles = async () => {
  for (const name of await readdir(dir)) await rm(path.join(dir, name), { force: true });
};

test('announcing a file takes no room: only what arrives does', async () => {
  const huge = { ...form, file: { name: 'x', size: MAX } };
  const results = await Promise.all(Array.from({ length: 10 }, () => open(huge)));
  assert.deepEqual([...new Set(results.map((r) => r.status))], [201]);
  assert.equal((await list()).used, 0);
  assert.equal((await open({ ...form, file: { name: 'x', size: MB } })).status, 201);
  assert.equal((await open({ ...form, file: { name: 'x', size: MAX + 1 } })).status, 507);
  await clearFiles();
});

test('a chunk that no longer fits drops the upload; without a file it always fits', async () => {
  const data = randomBytes(4 * MB);
  const big = { ...form, file: { name: 'x', size: 12 * MB } };
  const first = (await open(big)).body;
  const second = (await open(big)).body;
  for (const offset of [0, 4 * MB, 8 * MB]) assert.equal((await put(first.id, first.uploadToken, offset, data)).status, 200);
  for (const offset of [0, 4 * MB]) assert.equal((await put(second.id, second.uploadToken, offset, data)).status, 200);
  const full = await put(second.id, second.uploadToken, 8 * MB, data); // 12 + 12 > 20
  assert.deepEqual(full, { ...full, status: 507, body: { error: 'No room for attachments right now, send the message without the file' } });
  assert.deepEqual(await readdir(dir), [first.id]);
  assert.equal(await messages.countDocuments(), 1);
  assert.deepEqual([(await list()).used, (await list()).max], [12 * MB, MAX]);
  assert.equal((await open(form)).status, 201);
  await clearFiles();
});

test('one unfinished upload per visitor, IPv6 by /64; a finished one stays', async () => {
  const small = { ...form, file: { name: 'x', size: 3 } };
  const done = (await open(small, '2001:db8:1:2::1')).body;
  await put(done.id, done.uploadToken, 0, Buffer.from('abc'));
  const half = (await open(small, '2001:db8:1:2::2')).body;
  const newer = (await open(small, '2001:0db8:0001:0002:ffff::3')).body;
  assert.equal((await put(half.id, half.uploadToken, 0, Buffer.from('abc'))).status, 403);
  assert.deepEqual((await readdir(dir)).sort(), [done.id, newer.id].sort());
  // Same /64: the fourth message is one too many
  assert.equal((await open(form, '2001:db8:1:2::4')).status, 429);
  assert.equal((await open(form, '2001:db8:1:3::1')).status, 201);
  await clearFiles();
});

test('if the mail is down the message is saved and the visitor gets OK', async () => {
  mailDown = true;
  assert.equal((await open(form)).status, 201);
  assert.equal((await list()).messages.length, 1);
  for (let i = 0; i < 50 && !server.log().includes('notice not sent'); i++) await wait(100);
  assert.match(server.log(), /notice not sent/);
});

test('cleanup only drops abandoned uploads and old files without a message', async () => {
  const data = Buffer.from('abc');
  const done = (await open({ ...form, file: { name: 'x', size: 3 } })).body;
  await put(done.id, done.uploadToken, 0, data);
  const abandoned = (await open({ ...form, file: { name: 'x', size: 3 } })).body;
  const running = (await open({ ...form, file: { name: 'x', size: 3 } })).body;
  const endless = (await open({ ...form, file: { name: 'x', size: 3 } })).body;
  const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
  await messages.updateMany({ _id: { $in: [done.id, abandoned.id] } }, { $set: { activeAt: old, at: old } });
  await messages.updateOne({ _id: endless.id }, { $set: { at: new Date(Date.now() - 25 * 60 * 60 * 1000) } });
  const orphan = 'f'.repeat(32);
  for (const name of [orphan, 'e'.repeat(32), 'ajeno.txt']) await writeFile(path.join(dir, name), 'x');
  for (const name of [orphan, 'ajeno.txt', done.id]) await utimes(path.join(dir, name), old, old);

  await createInbox(db, { dir, maxBytes: MAX, siteUrl: '' }).cleanup();
  assert.deepEqual((await readdir(dir)).sort(), [done.id, running.id, 'e'.repeat(32), 'ajeno.txt'].sort());
  assert.deepEqual((await messages.find().toArray()).map((m) => m._id).sort(), [done.id, running.id].sort());
});
