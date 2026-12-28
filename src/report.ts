// Weekly visit report: Monday to Monday, Madrid time, sent on Monday from 08:00.
import type { Db } from 'mongodb';
import type { SendMailOptions } from 'nodemailer';
import { mailer } from './contact.ts';
import { collections, type Visit, type Week } from './db.ts';

const TZ = 'Europe/Madrid';
const WEEK = { unit: 'week', startOfWeek: 'monday', timezone: TZ };
const CHECK_MS = 10 * 60 * 1000;
const MAX_PAGES = 100; // kept per week forever

const format = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('es-ES', { timeZone: TZ, ...options });
const longDay = format({ weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const weekDay = format({ weekday: 'long', day: 'numeric' });
const dateTime = format({ day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' });

// Fields of a $project that names the week starting at `start`
const weekFields = (start: string) => {
  const id = (date: unknown) => ({ $dateToString: { date, format: '%Y-%m-%d', timezone: TZ } });
  return {
    id: id(start),
    previous: id({ $dateSubtract: { startDate: start, unit: 'week', amount: 1, timezone: TZ } }),
    end: { $dateAdd: { startDate: start, unit: 'week', amount: 1, timezone: TZ } },
  };
};
type Bounds = { start: Date; end: Date; id: string; previous: string };

// Every week with visits, plus the last one: up to the one of `date`, or to the one before.
// Never one that was over before the migration: it only has what the old web left
async function weeksUntil(db: Db, date: Date, included: boolean): Promise<Bounds[]> {
  const [{ limit, last }] = await db
    .aggregate<{ limit: Date; last: Date }>([
      { $documents: [{}] },
      { $project: { start: { $dateTrunc: { date, ...WEEK } } } },
      { $project: { limit: { $dateAdd: { startDate: '$start', unit: 'week', amount: included ? 1 : 0, timezone: TZ } } } },
      { $project: { limit: 1, last: { $dateSubtract: { startDate: '$limit', unit: 'week', amount: 1, timezone: TZ } } } },
    ])
    .toArray();

  const { visits, settings } = collections(db);
  const migration = await settings.findOne({ _id: 'migration' });
  return visits
    .aggregate<Bounds>([
      { $match: { at: { $lt: limit } } },
      { $project: { _id: 0, start: { $dateTrunc: { date: '$at', ...WEEK } } } },
      { $unionWith: { pipeline: [{ $documents: [{ start: last }] }] } },
      { $group: { _id: '$start' } },
      { $sort: { _id: 1 } },
      { $project: { _id: 0, start: '$_id', ...weekFields('$_id') } },
      { $match: { end: { $gt: migration?.at ?? new Date(0) } } },
    ])
    .toArray();
}

// A week is due from the following Monday at 08:00. Madrid changes its clocks on Sunday nights,
// so those are always 8 real hours: go back 8 hours and take the weeks before the one of then
const dueWeeks = (db: Db, now: Date) => weeksUntil(db, new Date(now.getTime() - 8 * 60 * 60 * 1000), false);

// Monday of the week before the one of `date`, as in the weeks collection
export async function weekBefore(db: Db, date: Date): Promise<string> {
  const [{ previous }] = await db
    .aggregate<{ previous: string }>([
      { $documents: [{}] },
      { $project: { start: { $dateTrunc: { date, ...WEEK } } } },
      { $project: weekFields('$start') },
    ])
    .toArray();
  return previous;
}

function count(values: string[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]);
}

type Table = { title: string; note?: string; head?: string[]; rows?: (string | number)[][] };

async function buildWeek(db: Db, { start, end, id, previous }: Bounds) {
  const { visits, visitors, weeks } = collections(db);
  const found = await visits.find({ at: { $gte: start, $lt: end } }).sort({ at: 1 }).toArray();
  const humans = found.filter((visit) => visit.kind === 'human');
  const bots = found.filter((visit) => visit.kind === 'bot');
  const lan = found.filter((visit) => visit.kind === 'lan').length;
  // Browser is only stored with consent
  const consented = humans.filter((visit) => visit.browser);
  const agent = (visit: Visit) => `${visit.browser} / ${visit.os}`;

  const byIp: Map<string, Visit[]> = Map.groupBy(humans, (visit) => visit.ip);
  const known = await visitors.find({ _id: { $in: [...byIp.keys()] } }).toArray();
  const info = new Map(known.map((visitor) => [visitor._id, visitor]));
  const pages = count(humans.map((visit) => visit.path));

  const week: Week = {
    _id: id,
    views: humans.length,
    visitors: byIp.size,
    newVisitors: known.filter((visitor) => visitor.firstSeen && visitor.firstSeen >= start).length,
    sessions: new Set(consented.map((visit) => visit.session).filter(Boolean)).size,
    bots: bots.length,
    lan,
    pages: pages.slice(0, MAX_PAGES).map(([path, views]) => ({ path, views })),
  };

  const before = await weeks.findOne({ _id: previous });
  const total = (label: string, key: 'views' | 'visitors' | 'newVisitors' | 'sessions') => [
    label,
    week[key]!,
    before?.[key] ?? 'sin datos',
  ];
  // Noon of each day, so a clock change cannot move it to another one
  const days = [0, 1, 2, 3, 4, 5, 6].map((i) => weekDay.format(new Date(start.getTime() + (i * 24 + 12) * 60 * 60 * 1000)));
  const perDay = new Map(count(humans.map((visit) => weekDay.format(visit.at))));
  const onlyConsented = 'Solo de quien aceptó el aviso de privacidad.';
  const seen = (date?: Date) => (date ? dateTime.format(date) : 'sin dato');

  const people: Table[] = [
    { title: 'Páginas más vistas', head: ['Página', 'Visitas'], rows: pages.slice(0, 10) },
    {
      title: 'Procedencia',
      note: onlyConsented,
      head: ['Desde', 'Visitas'],
      rows: count(consented.map((visit) => visit.referrer ?? 'directo o desde la propia web')),
    },
    { title: 'Navegador y sistema', note: onlyConsented, head: ['Cuál', 'Visitas'], rows: count(consented.map(agent)) },
    { title: 'Visitas por día', head: ['Día', 'Visitas'], rows: days.map((day) => [day, perDay.get(day) ?? 0]) },
    {
      title: 'Personas',
      // Four columns so it can be read on a phone
      head: ['IP', 'Semana / total', 'Primera / última vez', 'Páginas y navegador'],
      rows: [...byIp]
        .sort((a, b) => b[1].length - a[1].length)
        .map(([ip, own]) => {
          const pagesSeen = [...new Set(own.map((visit) => visit.path))].join(' ');
          const agents = [...new Set(own.filter((visit) => visit.browser).map(agent))].join(', ');
          return [
            ip,
            `${own.length} / ${info.get(ip)?.count ?? own.length}`,
            `${seen(info.get(ip)?.firstSeen)}\n${seen(info.get(ip)?.lastSeen)}`,
            agents ? `${pagesSeen}\n${agents}` : pagesSeen,
          ];
        }),
    },
  ];

  const tables: Table[] = [
    {
      title: 'Totales',
      head: ['', 'Esta semana', 'Semana anterior'],
      rows: [
        total('Visitas', 'views'),
        total('Visitantes (IP distintas)', 'visitors'),
        total('Visitantes nuevos', 'newVisitors'),
        total('Sesiones (quien aceptó)', 'sessions'),
      ],
    },
    ...(humans.length ? people : [{ title: 'Esta semana no ha habido visitas.' }]),
    { title: 'Bots', head: ['IP', 'Visitas'], rows: count(bots.map((visit) => visit.ip)) },
    { title: `Visitas desde la red local: ${lan}` },
  ];

  const range = `Del ${longDay.format(start)} al ${longDay.format(new Date(end.getTime() - 12 * 60 * 60 * 1000))} (hora de Madrid)`;
  return { week, range, tables };
}

// Paths and referrers are whatever anyone sends
const escape = (value: unknown) =>
  String(value).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function render(range: string, tables: Table[]): Pick<SendMailOptions, 'text' | 'html'> {
  const text = tables.map(({ title, note, head, rows }) =>
    [
      title.toUpperCase(),
      ...(note ? [note] : []),
      ...(head ? (rows!.length ? [head, ...rows!].map((row) => row.join(' | ').replaceAll('\n', ', ')) : ['(nada)']) : []),
    ].join('\n'),
  );

  const cell = (tag: string, value: unknown) =>
    `<${tag} style="border:1px solid #ddd;padding:4px 6px;text-align:left;vertical-align:top;white-space:pre-line;word-break:break-word">${escape(value)}</${tag}>`;
  const row = (tag: string, values: unknown[]) => `<tr>${values.map((value) => cell(tag, value)).join('')}</tr>`;
  const html = tables.map(({ title, note, head, rows }) =>
    [
      `<h3 style="margin:20px 0 6px">${escape(title)}</h3>`,
      note ? `<p style="margin:0 0 6px;color:#666">${escape(note)}</p>` : '',
      !head
        ? ''
        : rows!.length
          ? `<table style="border-collapse:collapse;width:100%">${row('th', head)}${rows!.map((r) => row('td', r)).join('')}</table>`
          : '<p>(nada)</p>',
    ].join(''),
  );

  return {
    text: [range, ...text].join('\n\n'),
    html: `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="font-family:Arial,sans-serif;font-size:13px;color:#222;margin:0;padding:12px"><p>${escape(range)}</p>${html.join('')}</body></html>`,
  };
}

const sendMail = (message: SendMailOptions) => mailer().sendMail(message);

// Sends what is due and saves its totals. A week is only saved after its mail went out,
// so a failed one is tried again on the next check, without holding back the others
export async function sendReports(db: Db, now = new Date(), send: (message: SendMailOptions) => Promise<unknown> = sendMail) {
  const { weeks } = collections(db);
  const due = await dueWeeks(db, now);
  const done = new Set((await weeks.find({ _id: { $in: due.map((week) => week.id) } }).toArray()).map((week) => week._id));

  for (const bounds of due.filter((week) => !done.has(week.id))) {
    try {
      const { week, range, tables } = await buildWeek(db, bounds);
      const to = process.env.METRICS_REPORT_TO;
      if (to) {
        await send({
          from: process.env.SMTP_USER,
          to,
          subject: `propstgonz.baronette.es - visitas de la semana del ${week._id}`,
          ...render(range, tables),
        });
        week.sentAt = now;
      }
      await weeks.insertOne(week);
    } catch (err) {
      console.error(`[report] week ${bounds.id}`, err);
    }
  }
}

// For the panel. The weeks that can be shown whole: the one in course and those with all their
// visits, which are dropped after a year
async function openWeeks(db: Db, now: Date): Promise<Bounds[]> {
  const yearAgo = now.getTime() - 365 * 24 * 60 * 60 * 1000;
  return (await weeksUntil(db, now, true)).filter((week) => week.start.getTime() > yearAgo);
}

// The totals of every week, newest first, also of those whose mail has not gone out
export async function listReports(db: Db, now = new Date()) {
  const open = await openWeeks(db, now);
  const saved = await collections(db).weeks.find().toArray();
  const done = new Set(saved.map((week) => week._id));
  const missing: Week[] = [];
  for (const bounds of open) if (!done.has(bounds.id)) missing.push((await buildWeek(db, bounds)).week);
  return [...saved, ...missing]
    .sort((a, b) => b._id.localeCompare(a._id))
    .map(({ _id, pages, ...totals }) => ({ id: _id, ...totals, detail: open.some((week) => week.id === _id) }));
}

// The same report as the mail
export async function readReport(db: Db, id: string, now = new Date()) {
  const bounds = (await openWeeks(db, now)).find((week) => week.id === id);
  if (!bounds) return null;
  const { range, tables } = await buildWeek(db, bounds);
  return { range, tables };
}

export function scheduleReports(db: Db): void {
  let running = false; // a slow mail server must not get the same week twice
  const check = async () => {
    if (running) return;
    running = true;
    try {
      await sendReports(db);
    } catch (err) {
      console.error('[report]', err);
    } finally {
      running = false;
    }
  };
  check();
  setInterval(check, CHECK_MS).unref();
}
