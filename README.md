# propstgonz-backend

Backend del portfolio. Es el único que habla con MongoDB: sirve el contenido, los proyectos,
el blog y el contador, permite editarlos desde el panel, registra las visitas, envía el reporte
semanal y guarda los mensajes del formulario de contacto. La web lo llama por la red interna de Docker
con una clave compartida; no se publica ningún puerto.

Express + MongoDB, en TypeScript que Node 24 ejecuta directamente (no hay compilación).

## Arrancarlo en local

```sh
npm install
node --env-file=.env --watch src/index.ts   # .env a partir de .env.example
npm run check                               # tipos
npm test                                    # necesita el Mongo de pruebas
```

Los tests **borran** las bases que usan: por defecto `portfolio_test` y las que empiezan así, en
`mongodb://prueba:prueba@localhost:27018/portfolio_test?authSource=admin`
(se cambia con `TEST_DATABASE_URL`, y el nombre tiene que contener `test`).

## Variables

| Variable | Para qué |
| --- | --- |
| `API_KEY` | Obligatoria. Clave que la web manda en `x-api-key` |
| `DATABASE_URL` | Obligatoria. MongoDB; la ruta de la URL es el nombre de la base |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS` | Servidor de correo |
| `CONTACT_TO` | Dónde llega el aviso de un mensaje nuevo |
| `METRICS_REPORT_TO` | Dónde llega el reporte semanal (vacío: no se envía, los totales se guardan igual) |
| `BUCKET_URL` | Dirección pública de `bucket/` (`https://bucket.baronette.es`) |
| `SITE_URL` | Dirección de la web (`https://propstgonz.baronette.es`): enlace del aviso y procedencia interna |
| `MESSAGES_DIR` | Carpeta de los adjuntos (`/messages`) |
| `MESSAGES_MAX_GB` | Lo que pueden ocupar todos los adjuntos juntos (30) |
| `PORT` | Puerto (3000) |
| `PORTFOLIO_DIR` | Carpeta con `bucket/`, `blog/`, `projects/` y `papelera/` (`/portfolio`) |
| `LEGACY_DIR` | Carpeta del `counter.json` y `metrics.json` antiguos (`/legacy`) |

## Usuario del panel

Hay un solo usuario y se crea por consola. Pide la contraseña dos veces (mínimo 12 caracteres);
repetirlo sustituye al usuario anterior y cierra sus sesiones.

```sh
docker exec -it propstgonz-backend node src/create-user.ts <usuario>
```

## Endpoints

Todos devuelven JSON. Todos menos `/health` piden la cabecera `x-api-key`.
Los errores son `{ "error": "..." }`; el detalle sale en el log.

| Método y ruta | Qué hace |
| --- | --- |
| `GET /health` | `{ok:true}`, o 503 si Mongo no responde |
| `GET /content` | `about`, `tags`, `socials`, `rigs`, `tools`, `faq`, `links`, `logs` (sin las entradas `hidden`) |
| `GET /projects` | Proyectos en orden, sin borradores. Sin `doc`, con `hasDoc` |
| `GET /projects/:slug` | Un proyecto con su documentación (`doc`) |
| `GET /posts` | Lista de posts publicados, del más nuevo al más viejo |
| `GET /posts/:slug` | Un post con su markdown (distingue mayúsculas) |
| `GET /counter` | `{count}` |
| `POST /counter` | Suma 1 y devuelve `{count}` |
| `POST /contact` | `{name, email, message, file?: {name, size}}` y cabecera `x-client-ip` → 201 `{id, uploadToken?}`. Máximo 3 mensajes cada 10 minutos por IP |
| `PUT /contact/:id/file` | Un trozo del adjunto (cuerpo crudo, máximo 4 MB) con `x-upload-token` y `x-offset` → `{received, done}`. 409 `{error, received}` si no empieza donde toca |

| `POST /visits` | `{ip, path, lan, consent, userAgent, referrer, session}` → 204 |
| `POST /login` | `{user, password}` y cabecera `x-client-ip` → `{token, expiresAt}`. Bloquea 15 min tras 5 fallos |

### Panel

Todo lo de `/admin` pide además la cabecera `x-session` con el token del login (dura 12 horas).
Los errores salen en español, listos para enseñarlos.

| Método y ruta | Qué hace |
| --- | --- |
| `GET /admin/me`, `POST /admin/logout` | Quién soy; cerrar sesión (204) |
| `GET /admin/schema` | Campos de cada sección (`src/schema.ts`), para pintar los formularios |
| `GET /admin/content` | Como `/content`, con lo oculto |
| `PUT /admin/content/:section` | `{value}`: guarda la sección entera (así se crea, borra y ordena) |
| `GET /admin/projects`, `GET /admin/posts` | Todos, borradores incluidos |
| `POST /admin/projects`, `POST /admin/posts` | Crea; el cuerpo es el propio proyecto o post, con su `slug`. 409 si ya existe |
| `PUT /admin/projects/:slug`, `PUT /admin/posts/:slug` | Guarda (mismo cuerpo). El `slug` no se puede cambiar |
| `DELETE /admin/projects/:slug`, `DELETE /admin/posts/:slug` | Borra, dejando antes una copia en `papelera/` |
| `PUT /admin/projects-order` | `{slugs}`: todos los proyectos en su nuevo orden |
| `POST /admin/upload` | La imagen tal cual como cuerpo y su nombre en `x-filename` (con `encodeURIComponent`). Máximo 10 MB → `{url}` |

Al guardar un post o un proyecto con documentación se escribe su copia `.md` en `blog/` o
`projects/`. Si la base guarda pero el fichero falla, responde 200 con `warning`.

## Mensajes de contacto

Se guardan en el servidor (colección `messages`, sin la IP) y se leen en el panel. Al correo
solo llega un aviso, sin el texto. El adjunto se sube en trozos, hasta 3 GB.

| Método y ruta | Qué hace |
| --- | --- |
| `GET /admin/messages` | `{messages, used, max}`, del más nuevo al más viejo |
| `PUT /admin/messages/:id` | `{read}` |
| `DELETE /admin/messages/:id` | Borra el mensaje y su fichero **sin papelera**, para liberar espacio |
| `GET /admin/messages/:id/file` | Descarga (admite `Range`) |

Para no llenar el disco: todos los adjuntos juntos no pasan de `MESSAGES_MAX_GB`, contando las
subidas en marcha, y siempre quedan 10 GB libres (si no, 507; sin fichero siempre se acepta).
Las subidas abandonadas se borran a las 2 horas.

Antes del primer despliegue hay que crear la carpeta en el servidor:

```sh
sudo mkdir -p /media/raid/database/portfolio-messages
sudo chown 1000:1000 /media/raid/database/portfolio-messages
```

## Visitas y reporte

De todos se guarda solo la IP completa, la fecha y la página. De dónde venía, navegador, sistema
y sesión, solo con `consent: true`. El user-agent no se guarda nunca. Todo se borra al año.

El lunes a partir de las 08:00 (hora de Madrid) se envía el reporte de la semana anterior, y de
cada semana se guardan para siempre los totales, sin IP (colección `weeks`). Si el correo falla
se reintenta cada 10 minutos, y las semanas perdidas con el servidor apagado se recuperan.

## Migración

Se ejecuta sola al arrancar, antes de aceptar peticiones, y solo una vez
(deja la marca `migration` en la colección `settings`):

1. Carga `content` y `projects` desde `seed/content.json`.
2. Importa los `.md` de `bucket/posts`. Quedan publicados los que aparecen en la colección
   antigua `blogposts`; el resto, como borrador. Los que no tienen título se saltan (salvo los de `blogposts`: ver abajo).
3. Copia la imagen que hay que mover (no borra la original) y actualiza el enlace.
4. Deja una copia `.md` de cada post en `blog/`.
5. Si existe `metrics.json` (el histórico de visitas de la web antigua), lo importa sin tocar el
   fichero. Si no existe, avisa y sigue; si está corrupto, es un error.

`blogposts` solo se lee: es la vuelta atrás. El proceso termina con un error, antes de escribir
nada en Mongo, si falta la carpeta de posts o `counter.json`, si `metrics.json` está corrupto, si `blogposts` está vacía (suele ser
un `DATABASE_URL` mal puesto) o si alguno de sus ficheros no existe o no tiene título. Si se
corta a medias, la migración se repite en el siguiente arranque sin duplicar ni pisar nada.

Aparte, en **cada** arranque, si existe `counter.json` el contador sube hasta ese valor
(nunca baja).
