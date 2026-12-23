// docker exec -it propstgonz-backend node src/create-user.ts <usuario>
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { setUser } from './auth.ts';
import { createClient } from './db.ts';

const [name, ...extra] = process.argv.slice(2);
const { DATABASE_URL } = process.env;

// The password is never an argument: it would stay in the shell history
if (!name || extra.length || !DATABASE_URL) {
  console.error(DATABASE_URL ? 'Uso: node src/create-user.ts <usuario>' : 'Falta la variable DATABASE_URL');
  process.exit(1);
}

// The output swallows what is typed, so the password is never shown.
// Without a terminal (stdin piped) it reads one line per question
const rl = createInterface({
  input: process.stdin,
  output: new Writable({ write: (_chunk, _encoding, done) => done() }),
  terminal: process.stdin.isTTY,
  historySize: 0,
});
rl.on('SIGINT', () => process.exit(130));
const lines = rl[Symbol.asyncIterator]();

async function ask(question: string): Promise<string> {
  process.stdout.write(question);
  const { value } = await lines.next();
  process.stdout.write('\n');
  return value ?? '';
}

const client = createClient(DATABASE_URL);
try {
  const password = await ask('Contraseña (mínimo 12 caracteres): ');
  if ((await ask('Repítela: ')) !== password) throw new Error('Las contraseñas no coinciden');
  await setUser(client.db(), name, password);
  console.log(`Usuario "${name}" guardado. Las sesiones anteriores quedan cerradas.`);
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  rl.close();
  await client.close();
}
