// The fields of every section, described once: the backend validates with this and the
// web draws its forms from it (GET /admin/schema).
import { SLUG } from './posts.ts';

type Type =
  | 'text' | 'textarea' | 'markdown' | 'url' | 'image' | 'color' | 'date'
  | 'checkbox' | 'select' | 'strings' | 'list' | 'object';

export type Field = {
  name: string;
  label: string;
  type: Type;
  required?: boolean;
  max?: number; // characters (of each item, in strings)
  options?: string[];
  fields?: Field[];
  help?: string;
};

export type Section = { label: string; kind: 'object' | 'list'; title?: string; fields: Field[] };

const field = (name: string, label: string, type: Type = 'text', more: Partial<Field> = {}): Field => ({
  name,
  label,
  type,
  ...more,
});
const required = (name: string, label: string, type: Type = 'text', more: Partial<Field> = {}): Field =>
  field(name, label, type, { required: true, ...more });

const list = (label: string, title: string, fields: Field[]): Section => ({ label, kind: 'list', title, fields });

// What the web loops over is required: it must always receive a list
export const schema: Record<string, Section> = {
  about: {
    label: 'Sobre mí',
    kind: 'object',
    fields: [
      required('name', 'Nombre'),
      field('fullName', 'Nombre completo'),
      required('role', 'Rol'),
      required('tagline', 'Lema'),
      required('bio', 'Biografía', 'textarea'),
      required('philosophy', 'Filosofía', 'textarea'),
      required('typewriter', 'Frases de la máquina de escribir', 'strings'),
    ],
  },
  tags: list('Etiquetas', 'label', [
    required('label', 'Texto'),
    required('color', 'Color', 'select', { options: ['amber', 'cyan', 'green', 'purple', 'red', 'default'] }),
  ]),
  socials: list('Redes', 'label', [
    required('label', 'Texto'),
    required('href', 'Enlace', 'url'),
    required('icon', 'Icono', 'image'),
    field('external', 'Abrir en otra pestaña', 'checkbox'),
  ]),
  rigs: list('Rigs', 'name', [
    required('id', 'Identificador'),
    required('name', 'Nombre'),
    required('os', 'Sistema'),
    required('role', 'Uso'),
    required('color', 'Color', 'color'),
    required('specs', 'Especificaciones', 'list', {
      fields: [required('label', 'Dato'), required('value', 'Valor', 'text', { max: 500 })],
    }),
  ]),
  tools: list('Stack', 'name', [
    required('name', 'Nombre'),
    required('icon', 'Icono', 'image'),
    field('href', 'Enlace', 'url'),
  ]),
  faq: list('FAQ', 'q', [
    required('q', 'Pregunta', 'text', { max: 500 }),
    required('a', 'Respuesta', 'markdown'),
    field('hidden', 'Oculta', 'checkbox'),
  ]),
  links: list('Links', 'name', [
    required('name', 'Nombre del grupo'),
    required('items', 'Enlaces', 'list', {
      fields: [
        required('label', 'Texto'),
        required('href', 'Enlace', 'url'),
        field('description', 'Descripción', 'text', { max: 500 }),
      ],
    }),
  ]),
  logs: list('Changelog', 'date', [required('date', 'Fecha', 'date'), required('message', 'Mensaje', 'textarea')]),
  projects: list('Proyectos', 'name', [
    required('slug', 'Identificador en la URL', 'text', { max: 80, help: 'Letras, números, - y _. No se puede cambiar' }),
    required('name', 'Nombre'),
    required('tagline', 'Lema'),
    field('date', 'Fecha', 'date'),
    required('description', 'Descripción', 'textarea'),
    required('highlights', 'Puntos destacados', 'strings'),
    required('stack', 'Tecnologías', 'strings'),
    field('repo', 'Repositorio', 'url'),
    field('extraRepo', 'Segundo repositorio', 'url'),
    field('live', 'Web en marcha', 'url'),
    field('image', 'Imagen', 'image'),
    field('cover', 'Portada', 'object', {
      fields: [
        field('url', 'Imagen', 'image', { help: 'Ancha, 1600×686. Se ve arriba en la página del proyecto' }),
        field('alt', 'Texto alternativo', 'text', { max: 500 }),
      ],
    }),
    field('doc', 'Documentación completa', 'markdown'),
    field('draft', 'Borrador', 'checkbox'),
  ]),
  posts: list('Blog', 'title', [
    required('slug', 'Identificador en la URL', 'text', { max: 80, help: 'Letras, números, - y _. No se puede cambiar' }),
    required('title', 'Título'),
    field('pubDate', 'Fecha', 'date'),
    field('author', 'Autor'),
    field('description', 'Resumen', 'textarea', { help: 'Vacío: se usa el principio del texto' }),
    field('image', 'Imagen', 'object', {
      fields: [field('url', 'Imagen', 'image'), field('alt', 'Texto alternativo', 'text', { max: 500 })],
    }),
    required('body', 'Texto', 'markdown'),
    field('draft', 'Borrador', 'checkbox'),
  ]),
  // Not part of the site: GET /content leaves it out
  ai: {
    label: 'IA',
    kind: 'object',
    fields: [
      field('translateOff', 'Desactivar la traducción automática', 'checkbox'),
      field('chatOff', 'Desactivar el asistente', 'checkbox'),
      field('languages', 'Idiomas que se traducen por adelantado', 'strings', { help: 'Códigos: es, en, de, fr, pt-BR…' }),
      field('keep', 'Términos que no se traducen', 'strings'),
      field('notes', 'Notas para el asistente', 'textarea', {
        help: 'Datos que puede contar y no están en la web: certificaciones, experiencia…',
      }),
    ],
  },
};

// Rejected input, with a message in Spanish for the panel (400)
export class Invalid extends Error {}

const MAX_CHARS: Partial<Record<Type, number>> = { text: 200, textarea: 5000, markdown: 200_000, url: 500, image: 500, strings: 500 };
const MAX_ITEMS = 500;

function fail(where: string[], problem: string): never {
  throw new Invalid(`${where.join(', ')}: ${problem}`);
}

function isSafeUrl(value: string, mailto: boolean): boolean {
  // Browsers drop control characters and read \ as /, which would turn a path into another site
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return false;
  if (value.startsWith('/')) return !value.startsWith('//');
  if (mailto && /^mailto:/i.test(value)) return true;
  return /^https?:\/\//i.test(value) && URL.canParse(value);
}

// Returns the value to store, or undefined when it is empty
function check(f: Field, value: unknown, where: string[]): unknown {
  if (value === undefined || value === null) return undefined;
  const max = f.max ?? MAX_CHARS[f.type];

  if (f.type === 'checkbox') {
    if (typeof value !== 'boolean') fail(where, 'tiene que ser sí o no');
    return value;
  }
  if (f.type === 'object') {
    const object = checkObject(f.fields!, value, where);
    return Object.keys(object).length ? object : undefined;
  }
  if (f.type === 'list' || f.type === 'strings') {
    if (!Array.isArray(value)) fail(where, 'tiene que ser una lista');
    if (value.length > MAX_ITEMS) fail(where, `no puede tener más de ${MAX_ITEMS} elementos`);
    const items = value.map((item, i) => {
      const at = [...where, `elemento ${i + 1}`];
      if (f.type === 'list') return checkObject(f.fields!, item, at);
      if (typeof item !== 'string' || !item.trim()) fail(at, 'no puede estar vacío');
      if (item.length > max!) fail(at, `no puede pasar de ${max} caracteres`);
      return item;
    });
    return items.length ? items : undefined;
  }

  if (typeof value !== 'string') fail(where, 'tiene que ser un texto');
  if (!value.trim()) return undefined;
  if (max && value.length > max) fail(where, `no puede pasar de ${max} caracteres`);
  if (f.type === 'url' && !isSafeUrl(value, true)) fail(where, 'tiene que ser http(s), mailto: o una ruta que empiece por /');
  if (f.type === 'image' && !isSafeUrl(value, false)) fail(where, 'tiene que ser http(s) o una ruta que empiece por /');
  if (f.type === 'color' && !/^#[0-9a-f]{6}$/i.test(value)) fail(where, 'tiene que ser un color #rrggbb');
  if (f.type === 'date' && !(/^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(value).toJSON()?.startsWith(value))) {
    fail(where, 'tiene que ser una fecha AAAA-MM-DD');
  }
  if (f.type === 'select' && !f.options!.includes(value)) fail(where, `tiene que ser una de: ${f.options!.join(', ')}`);
  // Both end up in a URL: /rigs/<id>
  if ((f.name === 'slug' || f.name === 'id') && !SLUG.test(value)) fail(where, 'solo letras, números, - y _');
  return value;
}

function checkObject(fields: Field[], value: unknown, where: string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(where, 'faltan los datos');
  const given = value as Record<string, unknown>;
  const unknown = Object.keys(given).find((key) => !fields.some((f) => f.name === key));
  if (unknown !== undefined) fail(where, `campo desconocido «${unknown}»`);

  const result: Record<string, unknown> = {};
  for (const f of fields) {
    const at = [...where, `campo «${f.label}»`];
    const clean = check(f, given[f.name], at);
    if (clean !== undefined) result[f.name] = clean;
    else if (f.required) fail(at, 'es obligatorio');
  }
  return result;
}

// One project or one post
export function validateItem(name: string, value: unknown): Record<string, unknown> {
  return checkObject(schema[name].fields, value, [schema[name].label]);
}

// A whole section of the content
export function validateSection(name: string, value: unknown): unknown {
  const { label, kind, fields } = schema[name];
  if (kind === 'object') return checkObject(fields, value, [label]);
  if (!Array.isArray(value)) fail([label], 'tiene que ser una lista');
  if (value.length > MAX_ITEMS) fail([label], `no puede tener más de ${MAX_ITEMS} elementos`);
  const items = value.map((item, i) => checkObject(fields, item, [label, `elemento ${i + 1}`]));
  // Only rigs have an id: a repeated one would leave a page unreachable
  items.forEach(({ id }, i) => {
    if (id && items.findIndex((item) => item.id === id) < i) {
      fail([label, `elemento ${i + 1}`, 'campo «Identificador»'], 'ya lo usa otro elemento de la lista');
    }
  });
  return items;
}
