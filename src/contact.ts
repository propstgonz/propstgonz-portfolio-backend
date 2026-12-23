import express, { type RequestHandler } from 'express';
import nodemailer from 'nodemailer';

const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_BODY_BYTES = MAX_ATTACHMENT_BYTES + 64 * 1024;

const MAX_NAME = 100;
const MAX_EMAIL = 254;
const MAX_MESSAGE = 5000;

// Sliding window per key, kept in memory: a restart clears it. Also used by the login
export function rateLimiter(max: number, windowMs: number) {
  const hits = new Map<string, number[]>();

  function limited(key: string): boolean {
    const now = Date.now();
    const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);

    if (recent.length >= max) {
      hits.set(key, recent);
      return true;
    }

    recent.push(now);
    hits.set(key, recent);

    if (hits.size > 1000) {
      for (const [other, times] of hits) {
        if (times.every((t) => now - t >= windowMs)) hits.delete(other);
      }
    }

    return false;
  }

  return { limited, clear: (key: string) => hits.delete(key) };
}

const contactLimit = rateLimiter(3, 10 * 60 * 1000);

// Before reading the body, so a blocked visitor cannot keep uploading
const rateLimit: RequestHandler = (req, res, next) => {
  // The web sends the visitor's IP: req.ip here would be the web container
  if (contactLimit.limited(req.get('x-client-ip') || 'unknown')) {
    res.status(429).json({ error: 'Too many messages, try again later' });
    return;
  }
  next();
};

function cleanField(value: FormDataEntryValue | null, max: number, multiline = false): string | null {
  if (typeof value !== 'string') return null;
  // Forms send line breaks as CRLF: count each one as a single character
  const trimmed = value.replace(/\r\n?/g, '\n').trim();
  if (!trimmed || trimmed.length > max) return null;
  // Name and email end up in mail headers: one line only
  if (!multiline && trimmed.includes('\n')) return null;
  return trimmed;
}

// The SMTP server from the environment. Also used by the weekly report
export const mailer = () =>
  nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT ?? 587),
    secure: process.env.SMTP_SECURE === 'true',
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });

const send: RequestHandler = async (req, res) => {
  try {
    const headers = { 'content-type': req.get('content-type') ?? '' };
    const formData = await new Response(req.body, { headers }).formData();
    const name = cleanField(formData.get('name'), MAX_NAME);
    const email = cleanField(formData.get('email'), MAX_EMAIL);
    const message = cleanField(formData.get('message'), MAX_MESSAGE, true);

    if (!name || !email || !message) {
      res.status(400).json({ error: 'Missing or invalid fields' });
      return;
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: 'Invalid email address' });
      return;
    }

    const attachments: { filename: string; content: Buffer; contentType: string }[] = [];
    const file = formData.get('file');

    if (file && typeof file !== 'string') {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        res.status(400).json({ error: 'Your file exceeds 25MB' });
        return;
      }

      if (file.size > 0) {
        attachments.push({
          filename: file.name,
          content: Buffer.from(await file.arrayBuffer()),
          contentType: file.type || 'application/octet-stream',
        });
      }
    }

    await mailer().sendMail({
      from: { name, address: process.env.SMTP_USER ?? '' },
      replyTo: email,
      to: process.env.CONTACT_TO,
      subject: `[portfolio] Message from ${name}`,
      text: `From: ${name} <${email}>\n\n${message}`,
      attachments,
    });

    res.json({ ok: true });
  } catch (err) {
    console.error('[contact]', err);
    res.status(500).json({ error: 'Failed to send' });
  }
};

export const contact = [rateLimit, express.raw({ type: 'multipart/form-data', limit: MAX_BODY_BYTES }), send];
