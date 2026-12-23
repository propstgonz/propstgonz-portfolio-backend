import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import express, { type RequestHandler } from 'express';

// An SVG is a document that can run code when opened on its own: anything that could is refused
function isSafeSvg(data: Buffer): boolean {
  const text = data.toString('utf8');
  const startsAsSvg = /^\uFEFF?\s*(?:<\?xml[^>]*>\s*|<!--(?:(?!-->)[\s\S])*-->\s*|<!DOCTYPE[^>[]*>\s*)*<svg[\s/>]/i;
  if (!startsAsSvg.test(text)) return false;
  // <script, <foreignObject (with or without prefix) and on...= attributes
  if (/<(?:[\w.-]+:)?(?:script|foreignObject)|[\s"'/]on[a-z]+\s*=/i.test(text)) return false;
  // javascript: can be spelled with character references and line breaks
  const decoded = text.replace(/&#(x?)([0-9a-f]+);/gi, (_, hex, code) => String.fromCharCode(parseInt(code, hex ? 16 : 10)));
  return !/javascript:/i.test(decoded.replace(/[\t\r\n]/g, ''));
}

const at = (data: Buffer, start: number, end: number) => data.toString('latin1', start, end);
const isJpeg = (data: Buffer) => at(data, 0, 3) === '\xff\xd8\xff';

// The extension says what it claims to be; the first bytes have to agree
const IMAGE_TYPES: Record<string, (data: Buffer) => boolean> = {
  png: (data) => at(data, 0, 8) === '\x89PNG\r\n\x1a\n',
  jpg: isJpeg,
  jpeg: isJpeg,
  gif: (data) => /^GIF8[79]a/.test(at(data, 0, 6)),
  webp: (data) => at(data, 0, 4) === 'RIFF' && at(data, 8, 12) === 'WEBP',
  // The first box lists the brands the file follows
  avif: (data) => at(data, 4, 8) === 'ftyp' && /avi[fs]/.test(at(data, 8, Math.min(data.readUInt32BE(0), 64))),
  svg: isSafeSvg,
};

export function uploadImage(portfolioDir: string, bucketUrl: string): RequestHandler[] {
  const save: RequestHandler = async (req, res) => {
    let name = '';
    try {
      name = decodeURIComponent(req.get('x-filename') ?? '');
    } catch {
      // a broken name is rejected below
    }
    const ext = path.extname(name).slice(1).toLowerCase();
    if (!Object.hasOwn(IMAGE_TYPES, ext)) {
      res.status(400).json({ error: 'Solo se admiten imágenes png, jpg, webp, gif, avif y svg' });
      return;
    }
    const data = req.body;
    if (!Buffer.isBuffer(data) || !IMAGE_TYPES[ext](data)) {
      const extra = ext === 'svg' ? ' (un SVG no puede llevar código)' : '';
      res.status(400).json({ error: `El contenido no es una imagen ${ext} válida${extra}` });
      return;
    }

    const clean = path
      .basename(name, path.extname(name))
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .slice(0, 60)
      .replace(/^-|-$/g, '');
    const month = new Date().toISOString().slice(0, 7);
    const file = `${clean || 'imagen'}-${randomBytes(3).toString('hex')}.${ext}`;
    const dir = path.join(portfolioDir, 'bucket', 'uploads', month);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, file), data, { flag: 'wx' });
    res.json({ url: `${bucketUrl}/uploads/${month}/${file}` });
  };

  const body = express.raw({ type: () => true, limit: 10 * 1024 * 1024 });
  return [body, save];
}
