# propstgonz-backend

Backend del portfolio. Es el único que habla con MongoDB: sirve el contenido, los proyectos,
el blog y el contador, y envía los correos del formulario de contacto. La web lo llama por la
red interna de Docker con una clave compartida; no se publica ningún puerto.

Express + MongoDB, en TypeScript que Node 24 ejecuta directamente (no hay compilación).

## Arrancarlo en local

```sh
npm install
node --env-file=.env --watch src/index.ts   # .env a partir de .env.example
npm run check                               # tipos
npm test                                    # necesita el Mongo de pruebas
```

Los tests **borran** la base que usan: por defecto
`mongodb://prueba:prueba@localhost:27018/portfolio_test?authSource=admin`
(se cambia con `TEST_DATABASE_URL`, y el nombre tiene que contener `test`).

## Variables

| Variable | Para qué |
| --- | --- |
| `API_KEY` | Obligatoria. Clave que la web manda en `x-api-key` |
| `DATABASE_URL` | Obligatoria. MongoDB; la ruta de la URL es el nombre de la base |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS` | Servidor de correo |
| `CONTACT_TO` | Dónde llegan los mensajes del formulario |
| `PORT` | Puerto (3000) |
| `PORTFOLIO_DIR` | Carpeta con `bucket/` y `blog/` (`/portfolio`) |
| `LEGACY_DIR` | Carpeta del `counter.json` antiguo (`/legacy`) |

## Endpoints

Todos devuelven JSON. Todos menos `/health` piden la cabecera `x-api-key`.
Los errores son `{ "error": "..." }`; el detalle sale en el log.

| Método y ruta | Qué hace |
| --- | --- |
| `GET /health` | `{ok:true}`, o 503 si Mongo no responde |
| `GET /content` | `about`, `tags`, `socials`, `rigs`, `tools`, `faq`, `links`, `logs` (sin las entradas `hidden`) |
| `GET /projects` | Proyectos en orden, sin borradores |
| `GET /posts` | Lista de posts publicados, del más nuevo al más viejo |
| `GET /posts/:slug` | Un post con su markdown (distingue mayúsculas) |
| `GET /counter` | `{count}` |
| `POST /counter` | Suma 1 y devuelve `{count}` |
| `POST /contact` | Multipart: `name`, `email`, `message`, `file` opcional (25 MB). Cabecera `x-client-ip`: máximo 3 mensajes cada 10 minutos por IP |

## Migración

Se ejecuta sola al arrancar, antes de aceptar peticiones, y solo una vez
(deja la marca `migration` en la colección `settings`):

1. Carga `content` y `projects` desde `seed/content.json`.
2. Importa los `.md` de `bucket/posts`. Quedan publicados los que aparecen en la colección
   antigua `blogposts`; el resto, como borrador. Los que no tienen título se saltan (salvo los de `blogposts`: ver abajo).
3. Copia la imagen que hay que mover (no borra la original) y actualiza el enlace.
4. Deja una copia `.md` de cada post en `blog/`.

`blogposts` solo se lee: es la vuelta atrás. El proceso termina con un error, antes de escribir
nada en Mongo, si falta la carpeta de posts o `counter.json`, si `blogposts` está vacía (suele ser
un `DATABASE_URL` mal puesto) o si alguno de sus ficheros no existe o no tiene título. Si se
corta a medias, la migración se repite en el siguiente arranque sin duplicar ni pisar nada.

Aparte, en **cada** arranque, si existe `counter.json` el contador sube hasta ese valor
(nunca baja).
