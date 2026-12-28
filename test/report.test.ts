// Needs the local test Mongo. The mails are collected, not sent.
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import type { SendMailOptions } from 'nodemailer';
import { collections, createIndexes } from '../src/db.ts';
import { listReports, readReport, sendReports } from '../src/report.ts';
import { recordVisit } from '../src/visits.ts';
import { testDatabase } from './helpers.ts';

const { client, db } = testDatabase('report');
const { visits, weeks, settings } = collections(db);
process.env.METRICS_REPORT_TO = 'yo@example.test';

let mails: SendMailOptions[];
const send = async (mail: SendMailOptions) => void mails.push(mail);

beforeEach(async () => {
  mails = [];
  await db.dropDatabase();
  await createIndexes(db);
});

after(async () => {
  await db.dropDatabase();
  await client.close();
});

// Dates close to today, or the TTL index would drop the visits: the week of 2026-12-14
const add = (at: string, ip: string, path = '/') =>
  recordVisit(db, { ip, path, userAgent: 'Mozilla/5.0 Firefox/130', consent: true, session: ip }, new Date(at));

test('Monday 07:59 no, 08:00 yes, only once; full IPs and escaped HTML', async () => {
  await add('2026-12-15T10:00:00Z', '203.0.113.7', '/<script>alert(1)</script>');
  await add('2026-12-20T22:30:00Z', '2001:db8:85a3::8a2e:370:7334'); // Sunday 23:30 in Madrid
  await recordVisit(db, { ip: '198.51.100.1', path: '/', userAgent: 'curl/8' }, new Date('2026-12-16T10:00:00Z'));

  // The week before had nothing: it is sent as soon as it is due, saying so
  await sendReports(db, new Date('2026-12-21T06:59:00Z'), send);
  assert.equal(mails.length, 1);
  assert.match(mails[0].text as string, /NO HA HABIDO VISITAS/);
  await sendReports(db, new Date('2026-12-21T07:00:00Z'), send);
  await sendReports(db, new Date('2026-12-21T07:10:00Z'), send);
  assert.equal(mails.length, 2);

  const { text, html, subject } = mails[1] as Record<string, string>;
  assert.match(subject, /2026-12-14/);
  for (const part of [text, html]) {
    assert.ok(part.includes('203.0.113.7') && part.includes('2001:db8:85a3::8a2e:370:7334') && part.includes('198.51.100.1'));
  }
  assert.ok(!html.includes('<script>') && html.includes('&#60;script&#62;'));
  const week = await weeks.findOne({ _id: '2026-12-14' });
  assert.deepEqual([week?.views, week?.visitors, week?.newVisitors, week?.sessions, week?.bots], [2, 2, 2, 2, 1]);
  assert.ok(week?.sentAt && !JSON.stringify(week).includes('203.0.113.7'));
});

test('a week that fails is logged and tried again, without holding back the others', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  await add('2026-12-01T10:00:00Z', '203.0.113.7');
  await add('2026-12-15T10:00:00Z', '203.0.113.7');
  const monday = new Date('2026-12-21T09:00:00Z');

  await sendReports(db, monday, async (mail) => {
    if (mail.subject?.endsWith('2026-11-30')) throw new Error('too big');
    await send(mail);
  });
  assert.equal(errors.mock.callCount(), 1);
  assert.deepEqual((await weeks.find().toArray()).map((w) => w._id), ['2026-12-14']);

  await sendReports(db, monday, send);
  assert.deepEqual(mails.map((mail) => mail.subject?.slice(-10)), ['2026-12-14', '2026-11-30']);
});

test('no week over before the migration is sent; the first one is the week in course then', async () => {
  await add('2026-12-01T10:00:00Z', '203.0.113.7');
  await add('2026-12-08T10:00:00Z', '203.0.113.7');
  await add('2026-12-15T10:00:00Z', '203.0.113.7');
  // As the migration leaves it: its date and the totals of the last report of the old web
  await settings.insertOne({ _id: 'migration', at: new Date('2026-12-16T10:00:00Z') });
  await weeks.insertOne({ _id: '2026-12-07', views: 41, visitors: 5 });
  const sent = () => mails.map((mail) => mail.subject?.slice(-10));

  await sendReports(db, new Date('2026-12-16T10:00:00Z'), send); // just deployed
  await sendReports(db, new Date('2026-12-21T06:59:00Z'), send);
  assert.deepEqual(sent(), []);
  await sendReports(db, new Date('2026-12-21T07:00:00Z'), send);
  assert.deepEqual(sent(), ['2026-12-14']);
  assert.match(mails[0].text as string, /Visitas \| 1 \| 41/);
  assert.equal(await weeks.findOne({ _id: '2026-11-30' }), null);

  // Server off for two Mondays: both weeks are recovered
  await add('2026-12-22T10:00:00Z', '203.0.113.7');
  await sendReports(db, new Date('2027-01-04T09:00:00Z'), send);
  assert.deepEqual(sent(), ['2026-12-14', '2026-12-21', '2026-12-28']);
});

test('100,000 visits from one IP are grouped without copying the list each time', async () => {
  const at = new Date('2026-12-15T10:00:00Z');
  const visit = { at, ip: '203.0.113.7', path: '/', kind: 'human' as const };
  await visits.insertMany(Array.from({ length: 100_000 }, () => ({ ...visit })));
  const start = Date.now();
  await sendReports(db, new Date('2026-12-21T09:00:00Z'), send);
  const took = Date.now() - start;
  assert.ok(took < 8000, `${took} ms`);
  console.log(`report of 100,000 visits: ${took} ms`);
});

test('without METRICS_REPORT_TO nothing is sent but the totals are saved', async () => {
  process.env.METRICS_REPORT_TO = '';
  await add('2026-12-15T10:00:00Z', '203.0.113.7');
  await sendReports(db, new Date('2026-12-21T09:00:00Z'), send);
  process.env.METRICS_REPORT_TO = 'yo@example.test';
  assert.equal(mails.length, 0);
  assert.equal((await weeks.findOne())?.views, 1);
  assert.equal((await weeks.findOne())?.sentAt, undefined);
});

test('clock changes: weeks start at midnight in Madrid and are due at 08:00 there', async () => {
  // Spring forward on Sunday 2027-03-28
  await add('2027-03-28T21:30:00Z', '203.0.113.7'); // Sunday 23:30
  await add('2027-03-28T22:30:00Z', '203.0.113.8'); // Monday 00:30
  await sendReports(db, new Date('2027-03-29T05:59:00Z'), send); // Monday 07:59
  assert.equal(await weeks.findOne({ _id: '2027-03-22' }), null);
  await sendReports(db, new Date('2027-03-29T06:00:00Z'), send);
  assert.equal((await weeks.findOne({ _id: '2027-03-22' }))?.views, 1);

  // Fall back on Sunday 2027-10-31
  await db.dropDatabase();
  await add('2027-10-31T22:30:00Z', '203.0.113.7'); // Sunday 23:30
  await add('2027-10-31T23:30:00Z', '203.0.113.8'); // Monday 00:30
  await sendReports(db, new Date('2027-11-01T06:59:00Z'), send);
  assert.equal(await weeks.findOne({ _id: '2027-10-25' }), null);
  await sendReports(db, new Date('2027-11-01T07:00:00Z'), send);
  assert.equal((await weeks.findOne({ _id: '2027-10-25' }))?.views, 1);
  assert.equal(await visits.countDocuments(), 2);
});

test('the panel lists the week in course, the ones not sent and the old totals, and opens the first two', async () => {
  await settings.insertOne({ _id: 'migration', at: new Date('2026-12-16T10:00:00Z') });
  await weeks.insertOne({ _id: '2026-12-07', views: 41, visitors: 5 });
  await add('2026-12-15T10:00:00Z', '203.0.113.7', '/blog');
  await add('2026-12-20T23:30:00Z', '203.0.113.8'); // Monday 00:30 in Madrid
  const monday = new Date('2026-12-21T01:00:00Z'); // before 08:00: the mail is not due yet
  const summary = async () => (await listReports(db, monday)).map((w) => [w.id, w.views, w.detail, Boolean(w.sentAt)]);

  assert.deepEqual(await summary(), [
    ['2026-12-21', 1, true, false],
    ['2026-12-14', 1, true, false],
    ['2026-12-07', 41, false, false],
  ]);
  await sendReports(db, new Date('2026-12-21T07:00:00Z'), send);
  assert.deepEqual((await summary())[1], ['2026-12-14', 1, true, true]);

  const report = await readReport(db, '2026-12-14', monday);
  assert.match(report!.range, /14 de diciembre/);
  assert.deepEqual(report!.tables.find((t) => t.title === 'Páginas más vistas')?.rows, [['/blog', 1]]);
  assert.equal(await readReport(db, '2026-12-07', monday), null);
  assert.equal(await readReport(db, 'nada', monday), null);

  // A year later its visits are being dropped: only the totals are left
  assert.equal(await readReport(db, '2026-12-14', new Date('2027-12-20T10:00:00Z')), null);
});
