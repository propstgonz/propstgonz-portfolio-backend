// docker exec -it propstgonz-backend node src/gemini-check.ts
// Tries the real key and models: three texts into five languages and two questions about
// the portfolio in the database. No translation is stored; the usage is counted.
import { chatRequest } from './chat.ts';
import { aiSettings, createClient } from './db.ts';
import { apiKey, stream, type Result } from './gemini.ts';
import { language, translateItems } from './translate.ts';

const { DATABASE_URL } = process.env;
if (!apiKey() || !DATABASE_URL) {
  console.error(DATABASE_URL ? 'Falta la variable GEMINI_API_KEY' : 'Falta la variable DATABASE_URL');
  process.exit(1);
}

const SAMPLES = [
  { lang: 'en', text: 'Run <x1>docker compose up -d</x1> and check the <2>logs</2> before you blame the network.' },
  { lang: 'es', text: 'Vale, esto está montado un poco a lo bruto, pero funciona y no pienso tocarlo.' },
  { lang: 'en', text: 'A reverse proxy terminates TLS and routes each request to its container by host name.' },
];
const QUESTIONS = ['Which project uses Docker, and what for?', 'What is the favourite food of the owner?'];

const cost = (start: number, { input, cached, output, truncated }: Result) =>
  `${Date.now() - start} ms · tokens: ${input} in (${cached} cached), ${output} out${truncated ? ' · CUT' : ''}`;

const client = createClient(DATABASE_URL);
try {
  const db = client.db();
  const { keep } = await aiSettings(db);
  const items = SAMPLES.map((sample) => ({ ...sample, terms: keep.filter((term) => sample.text.includes(term)) }));
  for (const code of ['es', 'en', 'de', 'fr', 'ja']) {
    const start = Date.now();
    const { texts, usage } = await translateItems(db, language(code)!, items, keep);
    console.log(`\n[${code}] ${cost(start, usage)}`);
    texts.forEach((text) => console.log(`  ${text ?? '(sin traducción válida)'}`));
  }
  for (const question of QUESTIONS) {
    const start = Date.now();
    const answer = stream(await chatRequest(db, [{ role: 'user', text: question }], 'English', '/'));
    let json = '';
    let step: IteratorResult<string, Result>;
    while (!(step = await answer.next()).done) json += step.value;
    console.log(`\n${question}\n${cost(start, step.value)}\n${json}`);
  }
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  await client.close();
}
