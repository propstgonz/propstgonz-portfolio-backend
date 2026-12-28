// The two readers of what arrives in pieces, with every possible cut.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { partialAnswer } from '../src/chat.ts';
import { events } from '../src/gemini.ts';

test('partialAnswer only gives whole characters, whatever the cut', () => {
  const answer = 'é "quoted" \\ / 🚀 🚀\nñ\tfin';
  // Every character outside ASCII and the quotes written as escapes, and also raw
  const escaped = JSON.stringify({ basis: 'mixed', answer, refs: [] }).replace(
    /[\u0080-\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  const value = { basis: 'mixed', answer, refs: [] };
  for (const json of [escaped, JSON.stringify(value), JSON.stringify(value, null, 2)]) {
    let before = '';
    for (let i = 0; i <= json.length; i++) {
      const text = partialAnswer(json.slice(0, i));
      assert.ok(answer.startsWith(text), `cut at ${i}: ${text}`);
      assert.ok(text.startsWith(before), `cut at ${i} took text back`);
      assert.ok(!/[\uD800-\uDBFF]$/.test(text), `half a pair at ${i}`);
      before = text;
    }
    assert.equal(before, answer);
  }
});

const chunked = (...chunks: Uint8Array[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });

test('the event reader gets the same events wherever the chunks are cut', async () => {
  const sent = [{ event_type: 'step.delta', delta: { text: 'á 🚀' } }, { event_type: 'interaction.completed' }];
  for (const end of ['\n', '\r\n']) {
    const bytes = Buffer.from(
      `${sent.map((data) => `event: ${data.event_type}${end}data: ${JSON.stringify(data)}${end}${end}`).join('')}data: [DONE]${end}${end}`,
    );
    for (let i = 0; i <= bytes.length; i++) {
      for (const j of [i, i + 1]) {
        const got = await Array.fromAsync(events(chunked(bytes.subarray(0, i), bytes.subarray(i, j), bytes.subarray(j))));
        assert.deepEqual(got, sent, `cut at ${i} and ${j}`);
      }
    }
  }
});
