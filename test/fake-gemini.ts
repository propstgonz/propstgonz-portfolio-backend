// Imitates POST /v1beta/interactions of Gemini, with the events cut at awkward places.
// By hand: node test/fake-gemini.ts 8787, then GEMINI_URL=http://localhost:8787
// A text or question with !401, !429, !500, !cut, !error, !broken, !slow or !truncated fails that way.
// With !open, the assistant asks first for one of the long texts it was not given.
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setImmediate as tick, setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export type Received = { headers: IncomingHttpHeaders; body: any; aborted: boolean };

// Upper case, but the tags, what the x ones hold and the terms to keep
function upper(text: string, keep: string[]): string {
  const terms = keep.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const kept = new RegExp([String.raw`<x(\d+)>[\s\S]*?</x\1>`, String.raw`</?x?\d+/?>`, ...terms].join('|'), 'g');
  let result = '';
  let from = 0;
  for (const match of text.matchAll(kept)) {
    result += text.slice(from, match.index).toUpperCase() + match[0];
    from = match.index + match[0].length;
  }
  return result + text.slice(from).toUpperCase();
}

function translation(body: any, mode: string | undefined): string {
  const { items } = JSON.parse(body.input[0].content[0].text);
  const to = /into .*? \(([A-Za-z0-9-]+)\)\./.exec(body.system_instruction)![1];
  const keep = /Never translate these terms: (.*)\./.exec(body.system_instruction)?.[1].split(', ') ?? [];
  return JSON.stringify({
    items: items.map(({ id, text }: { id: number; text: string }) => ({
      id,
      text: `[${to}] ${mode === 'broken' || text.includes('!broken') ? text.replace(/<\/?x?\d+\/?>/, '') : upper(text, keep)}`,
    })),
  });
}

export function chatAnswer(question: string, paths: string[]) {
  const link = paths.find((path) => path.startsWith('/projects/')) ?? '/projects';
  return {
    basis: 'mixed',
    answer:
      `About: ${question} é ó 🚀 "quoted" [a project](${link}) [nope](/projects/invented) ` +
      `[out](https://invented.example/x)\n\n\`\`\`bash\ndocker ps\n\`\`\``,
    refs: [link, '/invented', link, '/projects'],
  };
}

export async function startFakeGemini(port = 0) {
  const requests: Received[] = [];
  // Modes for the next requests, one each; the text of a request can ask for one too
  const next: string[] = [];
  const settings = { slowMs: 1500 };

  async function answer(res: ServerResponse, request: Received) {
    const { body } = request;
    const chat = Boolean(body.response_format.schema.properties.answer);
    const asked: string = body.input.at(-1).content[0].text;
    const queued = next.shift();
    const mode = queued ?? /!(401|429|500|cut|error|broken|slow|truncated)\b/.exec(asked)?.[1];
    if (mode === '401' || mode === '429' || mode === '500') {
      // The key in the message: the server must not repeat it anywhere
      res.writeHead(Number(mode), { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: Number(mode), message: `refused key ${request.headers['x-goog-api-key']}` } }));
      return;
    }

    // Google sends it both ways: every other answer pretty-printed, its first step with no content
    const pretty = requests.length % 2 === 0;
    const { open, refs } = body.response_format.schema.properties;
    let text = chat
      ? JSON.stringify({ ...(open && { open: asked.includes('!open') ? [open.items.enum[0]] : [] }), ...chatAnswer(asked, refs.items.enum) })
          // Half of it written as \uXXXX escapes, half as raw UTF-8
          .replaceAll('é', '\\u00e9')
      : translation(body, queued);
    if (pretty) text = JSON.stringify(JSON.parse(text), null, 2).replaceAll('é', '\\u00e9');
    if (mode === 'truncated') text = text.slice(0, text.indexOf('docker'));
    const pieces = text.match(/[\s\S]{1,11}/g)!;
    const events: object[] = [
      { event_type: 'interaction.created', interaction: { status: 'in_progress' } },
      { event_type: 'step.start', index: 0, step: { type: 'thought' } },
      { event_type: 'step.delta', index: 0, delta: { type: 'thought_summary', content: { type: 'text', text: 'hmm' } } },
      { event_type: 'interaction.status_update', status: 'in_progress' },
      { event_type: 'step.start', index: 1, step: { type: 'model_output', ...(pretty ? {} : { content: [{ type: 'text', text: pieces[0] }] }) } },
      ...pieces.slice(pretty ? 0 : 1).map((piece) => ({ event_type: 'step.delta', index: 1, delta: { type: 'text', text: piece } })),
      {
        event_type: 'interaction.completed',
        interaction: {
          status: mode === 'truncated' ? 'incomplete' : 'completed',
          usage: { total_input_tokens: 100, total_cached_tokens: 10, total_output_tokens: 20, total_thought_tokens: 5 },
        },
      },
    ];
    const half = Math.ceil(events.length / 2) + 2;
    if (mode === 'cut') events.length = half;
    if (mode === 'error') events.splice(half, Infinity, { event_type: 'error', error: { code: 'internal', message: 'boom' } });

    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const blocks = events.map((data: any) => `event: ${data.event_type}\ndata: ${JSON.stringify(data)}\n\n`);
    const bytes = Buffer.from(`${blocks.join('')}${mode === 'cut' || mode === 'error' ? '' : 'data: [DONE]\n\n'}`);
    // 7 bytes at a time cuts events, accented letters, emojis and escapes
    for (let i = 0; i < bytes.length && !res.destroyed; i += 7) {
      res.write(bytes.subarray(i, i + 7));
      if (mode === 'slow' && i <= bytes.length / 2 && i + 7 > bytes.length / 2) await sleep(settings.slowMs);
      if (i % 70 === 0) await tick();
    }
    res.end();
  }

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const request: Received = { headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString()), aborted: false };
    requests.push(request);
    res.on('close', () => (request.aborted = !res.writableFinished));
    await answer(res, request);
  });
  await new Promise<void>((resolve) => server.listen(port, resolve));
  const url = `http://localhost:${(server.address() as AddressInfo).port}`;
  const close = () => {
    server.closeAllConnections();
    server.close();
  };
  return { url, requests, next, settings, close };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { url } = await startFakeGemini(Number(process.argv[2] ?? 8787));
  console.log(`Fake Gemini on ${url}`);
}
