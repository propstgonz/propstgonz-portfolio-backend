// The only file that talks to Google: the Interactions API, streamed. It also counts what is
// spent and stops calling for a while when Google says no.
import type { Db } from 'mongodb';
import { collections, type Counts } from './db.ts';

export type Feature = 'chat' | 'translate';
export type Turn = { type: 'user_input' | 'model_output'; content: { type: 'text'; text: string }[] };
export const turn = (type: Turn['type'], text: string): Turn => ({ type, content: [{ type: 'text', text }] });

const DAILY_TOKENS = { chat: 2_000_000, translate: 1_000_000 };
const MODELS = { chat: 'gemini-3.5-flash-lite', translate: 'gemini-helium' };

// retryable: worth asking again at once (the network or Google itself failed)
export class GeminiError extends Error {
  retryable: boolean;
  constructor(message: string, retryable = false) {
    super(message);
    this.name = 'GeminiError';
    this.retryable = retryable;
  }
}

// Read when used, not when imported. Trimmed: a stray line break would make fetch quote it in its error
export const apiKey = () => process.env.GEMINI_API_KEY?.trim() ?? '';
const model = (feature: Feature) => process.env[`GEMINI_${feature.toUpperCase()}_MODEL`] || MODELS[feature];
const OTHER = { chat: 'translate', translate: 'chat' } as const;

// Pauses, only in memory. The key or the credit (401, 402, 403): everything. Too many
// requests (429) or an overloaded model (503): that model, for as long as Google says
let refusedUntil = 0;
const limitedUntil = new Map<string, number>();

// The model of the feature or, while that one is paused, that of the other
function available(feature: Feature, swap = false): string | undefined {
  const models = [model(feature), model(OTHER[feature])];
  if (swap) models.reverse();
  return models.find((name) => Date.now() >= (limitedUntil.get(name) ?? 0));
}
export const paused = () => Date.now() < refusedUntil || !available('chat');
export const ready = () => Boolean(apiKey()) && Date.now() >= refusedUntil;

const madrid = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' });
export const today = (now = new Date()) => madrid.format(now); // YYYY-MM-DD

export async function overBudget(db: Db, feature: Feature): Promise<boolean> {
  const spent = (await collections(db).aiUsage.findOne({ _id: today() }))?.[feature];
  const max = Number(process.env[`${feature.toUpperCase()}_DAILY_TOKENS`] || DAILY_TOKENS[feature]);
  return (spent?.input ?? 0) + (spent?.output ?? 0) >= max;
}

// The last 30 days for the panel, newest first, with zeros where nothing happened
export async function usageReport(db: Db) {
  const now = Date.parse(today());
  const days = Array.from({ length: 30 }, (_, i) => new Date(now - i * 24 * 60 * 60 * 1000).toISOString().slice(0, 10));
  const found = await collections(db).aiUsage.find({ _id: { $in: days } }).toArray();
  const zero: Counts = { requests: 0, errors: 0, input: 0, cached: 0, output: 0 };
  return days.map((day) => {
    const doc = found.find(({ _id }) => _id === day);
    return { day, chat: { ...zero, ...doc?.chat }, translate: { ...zero, ...doc?.translate }, languages: doc?.languages ?? {} };
  });
}

// The data of each server-sent event. An event, or a character, may arrive split in two chunks
export async function* events(body: ReadableStream<Uint8Array>): AsyncGenerator<any> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    const blocks = buffer.split(/\r?\n\r?\n/);
    buffer = blocks.pop()!;
    for (const block of blocks) {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .join('\n');
      if (data && data !== '[DONE]') yield JSON.parse(data);
    }
  }
}

export type Options = {
  db: Db;
  feature: Feature;
  system: string;
  input: Turn[];
  schema: object;
  maxTokens: number;
  thinking?: 'minimal' | 'low'; // it is paid as part of the answer
  signal?: AbortSignal;
  language?: string; // counted in the usage, for translations
  swap?: boolean; // better with the model of the other feature
};

export type Result = { truncated: boolean; input: number; cached: number; output: number };

// Yields the pieces of text of the answer as they arrive
export async function* stream(options: Options): AsyncGenerator<string, Result> {
  const { db, feature, system, input, schema, maxTokens, thinking = 'low', signal, language, swap } = options;
  const key = apiKey();
  const name = available(feature, swap);
  if (!key || paused() || !name) throw new GeminiError('paused');

  const used = { input: 0, cached: 0, output: 0 };
  let accepted = false;
  let measured = false;
  let failed = false;
  let written = 0;
  try {
    const url = process.env.GEMINI_URL || 'https://generativelanguage.googleapis.com';
    const res = await fetch(`${url}/v1beta/interactions?alt=sse`, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: { 'x-goog-api-key': key, 'content-type': 'application/json', 'Api-Revision': '2026-05-20' },
      body: JSON.stringify({
        model: name,
        stream: true,
        store: false, // otherwise Google keeps the conversation
        system_instruction: system,
        input,
        generation_config: { thinking_level: thinking, max_output_tokens: maxTokens },
        response_format: { type: 'text', mime_type: 'application/json', schema },
      }),
    });
    if (!res.ok) {
      if ([401, 402, 403].includes(res.status)) refusedUntil = Date.now() + 10 * 60 * 1000;
      if ([429, 503].includes(res.status)) {
        const seconds = Number(res.headers.get('retry-after')) || (res.status === 429 ? 60 : 15);
        limitedUntil.set(name, Date.now() + Math.min(seconds, 24 * 60 * 60) * 1000);
      }
      const { error } = (await res.json().catch(() => ({}))) as { error?: { code?: unknown; message?: string } };
      const retryable = res.status >= 500 || (res.status === 429 && !paused());
      throw new GeminiError(`${res.status} ${error?.code ?? ''} ${error?.message ?? ''}`, retryable);
    }
    accepted = true;

    for await (const event of events(res.body!)) {
      let pieces: string[] = [];
      if (event.event_type === 'step.start' && event.step?.type === 'model_output') {
        pieces = (event.step.content ?? []).map((part: { text?: string }) => part.text ?? '');
      } else if (event.event_type === 'step.delta' && event.delta?.type === 'text') {
        pieces = [event.delta.text ?? ''];
      } else if (event.event_type === 'error') {
        throw new GeminiError(`stream ${event.error?.code ?? ''} ${event.error?.message ?? ''}`, true);
      } else if (event.event_type === 'interaction.completed') {
        const { status, usage } = event.interaction ?? {};
        if (usage) {
          measured = true;
          used.input = usage.total_input_tokens ?? 0;
          used.cached = usage.total_cached_tokens ?? 0;
          used.output = (usage.total_output_tokens ?? 0) + (usage.total_thought_tokens ?? 0);
        }
        if (status !== 'completed' && status !== 'incomplete') throw new GeminiError(`interaction ${status}`, true);
        return { truncated: status === 'incomplete', ...used };
      }
      for (const piece of pieces) {
        if (!piece) continue;
        written += piece.length;
        yield piece;
      }
    }
    throw new GeminiError('the stream was cut', true);
  } catch (err) {
    // A visitor who leaves is not an error; a timeout is
    if (signal?.aborted && signal.reason?.name !== 'TimeoutError') throw err;
    failed = true;
    // Anything else is the network. Its message is not printed: it could quote the request
    const { name, cause } = err as Error & { cause?: { code?: string } };
    const error = err instanceof GeminiError ? err : new GeminiError(`network ${cause?.code ?? name}`, true);
    console.error(`[gemini] ${feature} ${error.message.replaceAll(key, '***').slice(0, 300)}`);
    throw error;
  } finally {
    // Google charges what it began to answer even if its count never arrives: a rough one
    // (4 characters a token), so that leaving early does not get around the daily limit
    if (accepted && !measured) {
      used.input = Math.ceil((system.length + JSON.stringify(input).length) / 4);
      used.output = Math.ceil(written / 4);
    }
    const inc: Record<string, number> = {
      [`${feature}.requests`]: 1,
      [`${feature}.errors`]: failed ? 1 : 0,
      [`${feature}.input`]: used.input,
      [`${feature}.cached`]: used.cached,
      [`${feature}.output`]: used.output,
    };
    if (language) inc[`languages.${language}`] = 1;
    await collections(db)
      .aiUsage.updateOne({ _id: today() }, { $inc: inc }, { upsert: true })
      .catch((err) => console.error('[gemini] usage not recorded', err));
  }
}
