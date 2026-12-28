# propstgonz-backend

Backend del portfolio. Es el único que habla con MongoDB: sirve el contenido, los proyectos,
el blog y el contador, permite editarlos desde el panel, registra las visitas, envía el reporte
semanal, guarda los mensajes del formulario de contacto, traduce la web y responde en el
asistente (con Gemini). La web lo llama por la red interna de Docker
con una clave compartida; no se publica ningún puerto.

Express + MongoDB, en TypeScript que Node 24 ejecuta directamente (no hay compilación).

## Arrancarlo en local

```sh
npm install
node --env-file=.env --watch src/index.ts   # .env a partir de .env.example
npm run check                               # tipos
npm test                                    # necesita el Mongo de pruebas
```

Fuera de Docker, `PORTFOLIO_DIR`, `MESSAGES_DIR` y `LEGACY_DIR` tienen que apuntar a carpetas que
existan (por defecto son `/portfolio`, `/messages` y `/legacy`, las de Docker). `MESSAGES_DIR` y
`PORTFOLIO_DIR` se comprueban al arrancar: si no se puede escribir en ellas, el backend no arranca.
En una base vacía, la migración necesita además `bucket/posts` dentro de `PORTFOLIO_DIR` y un
`counter.json` en `LEGACY_DIR`.

Los tests **borran** las bases que usan: por defecto `portfolio_test` y las que empiezan así, en
`mongodb://prueba:prueba@localhost:27018/portfolio_test?authSource=admin`
(se cambia con `TEST_DATABASE_URL`, y el nombre tiene que contener `test`).

## Antes del primer despliegue

Las carpetas del servidor tienen que existir y ser del usuario 1000, el del contenedor. En
`bucket/` va el contenido de la carpeta `blog` que sirve hoy `bucket.baronette.es`:

```sh
sudo mkdir -p /home/propstgonz/portfolio/bucket /media/raid/database/portfolio-messages
sudo cp -a /home/propstgonz/blog/. /home/propstgonz/portfolio/bucket/
sudo chown -R 1000:1000 /home/propstgonz/portfolio /media/raid/database/portfolio-messages
```

`/media/raid/database/portfolio-counter` es la carpeta que ya usa la web antigua. Si el backend
no puede escribir en `/home/propstgonz/portfolio` ni en la carpeta de mensajes, no arranca y el log
dice el `chown` que falta.

## Despliegue

Se lanza a mano: `git push` a `main` y Build Now en el job `portofolio-backend` de Jenkins. Si también
cambia la web, primero este y después el suyo. El `Jenkinsfile` hace, en este orden:

1. Comprueba Docker y `docker compose config`. Copia el `.env` de
   `/var/jenkins_home/envs/propstgonz-portfolio-backend/.env`, fuera del workspace para que
   sobreviva a los borrados. Si no está ahí, usa el `.env` del workspace si existe; si tampoco,
   se para.
2. Guarda la imagen que corre ahora como `propstgonz-backend:rollback`.
3. `docker compose build --no-cache --pull`, con reintento.
4. `docker compose up -d --remove-orphans`.
5. Pide `/health` dentro del contenedor hasta 12 veces, cada 5 segundos. La primera vez el
   arranque espera a la migración.

Si el despliegue falla o no queda sano, vuelve a la imagen `rollback`. En el primer despliegue de
un host no hay, y hay que arreglarlo a mano. El pipeline tiene 25 minutos como máximo.

`docker-compose.yml` levanta también `bucket` (nginx), que sirve `bucket/` en
`bucket.baronette.es` y no deja pasar los `.md`.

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
| `GEMINI_API_KEY` | Traducción y asistente (vacía: apagados). De un proyecto con facturación: para visitantes de la UE, Google solo permite el servicio de pago |
| `GEMINI_CHAT_MODEL` | Modelo rápido: el asistente, y la traducción si un visitante la está esperando (`gemini-3.5-flash-lite`) |
| `GEMINI_TRANSLATE_MODEL` | Modelo cuidadoso: lo que se traduce por adelantado (`gemini-helium`) |
| `GEMINI_URL` | Solo para pruebas: dirección de `test/fake-gemini.ts` (por defecto, Google) |
| `CHAT_DAILY_TOKENS`, `TRANSLATE_DAILY_TOKENS` | Tope diario de tokens de entrada más salida (2000000, 1000000) |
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
| `GET /content` | `about`, `tags`, `socials`, `rigs`, `tools`, `faq`, `links`, `logs` (sin las entradas `hidden`) y `features: {translate, chat, languages}` |
| `GET /projects` | Proyectos en orden, sin borradores. Sin `doc`, con `hasDoc` |
| `GET /projects/:slug` | Un proyecto con su documentación (`doc`) |
| `GET /posts` | Lista de posts publicados, del más nuevo al más viejo |
| `GET /posts/:slug` | Un post con su markdown (distingue mayúsculas) |
| `GET /counter` | `{count}` |
| `POST /counter` | Suma 1 y devuelve `{count}` |
| `POST /contact` | `{name, email, message, file?: {name, size}}` y cabecera `x-client-ip` → 201 `{id, uploadToken?}`. Máximo 3 mensajes cada 10 minutos por IP. Nombre 100 caracteres, correo 254, mensaje 5000 |
| `PUT /contact/:id/file` | Un trozo del adjunto (cuerpo crudo, máximo 4 MB) con `x-upload-token` y `x-offset` → `{received, done}`. 403 si el token no es el de ese mensaje; 409 `{error, received}` si no empieza donde toca; 429 si el trozo anterior del mismo mensaje sigue subiendo; 507 si ya no cabe (la subida se borra) |
| `POST /visits` | `{id?, ip, path, lan, consent, userAgent, referrer, session}` → 204. `id`: un UUID de esa visita |
| `POST /visits/consent` | `{visit, ip, userAgent, referrer, session}` → 204. Al aceptar el aviso: completa la visita con ese `id`, si es de esa IP, humana, sin completar y de la última hora |
| `POST /translate` | `{lang, segments: {text, lang, page}[], wait?}` y cabecera `x-client-ip` → `{texts}`: el texto traducido, `null` si no hay traducción, o el original si ya está en ese idioma. `page` es solo informativo (si falta, `/`). Máximo 400 textos de 8000 caracteres. Sin `wait` solo mira la base; con `wait` pide lo que falte (30 esperas cada 10 min por IP; las de la propia web no cuentan). 404 si está apagado o sin clave, 429 si se pasa un límite, 503 si Google está pausado |
| `POST /chat` | `{messages, lang, page}` y cabecera `x-client-ip` → NDJSON: trozos `{text}` y al final `{end, basis, refs, truncated}`. `basis` es `portfolio`, `mixed`, `general`, `unknown` u `outside` (fuera del portfolio: la respuesta es una frase). 12 preguntas cada 10 min y 60 al día por IP. Pregunta de 1000 caracteres como máximo, con 12 mensajes de historial. 404 si está apagado o sin clave, 503 `busy` si esa IP ya tiene una respuesta en curso o hay cuatro |
| `POST /login` | `{user, password}` y cabecera `x-client-ip` → `{token, expiresAt}`. 429 tras 5 intentos en 15 minutos por IP; un acierto borra el contador |

Los límites por IP cuentan una IPv6 por su red `/64`.

### Panel

Todo lo de `/admin` pide además la cabecera `x-session` con el token del login (dura 12 horas).
Los errores salen en español, listos para enseñarlos.

| Método y ruta | Qué hace |
| --- | --- |
| `GET /admin/me`, `POST /admin/logout` | Quién soy; cerrar sesión (204) |
| `GET /admin/schema` | Campos de cada sección (`src/schema.ts`), para pintar los formularios |
| `GET /admin/content` | Como `/content`, con lo oculto y la sección `ai` |
| `PUT /admin/content/:section` | `{value}`: guarda la sección entera (así se crea, borra y ordena) |
| `GET /admin/projects`, `GET /admin/posts` | Todos, borradores incluidos |
| `POST /admin/projects`, `POST /admin/posts` | Crea; el cuerpo es el propio proyecto o post, con su `slug`. 409 si ya existe |
| `PUT /admin/projects/:slug`, `PUT /admin/posts/:slug` | Guarda (mismo cuerpo). El `slug` no se puede cambiar |
| `DELETE /admin/projects/:slug`, `DELETE /admin/posts/:slug` | Borra, dejando antes una copia en `papelera/` |
| `PUT /admin/projects-order` | `{slugs}`: todos los proyectos en su nuevo orden |
| `GET /admin/ai-usage` | Uso de Gemini de los últimos 30 días: peticiones, errores, tokens e idiomas |
| `GET /admin/reports` | Totales de cada semana, de la más nueva a la más vieja, con la que está en curso. `detail`: si se puede abrir |
| `GET /admin/reports/:lunes` | El reporte de esa semana (`AAAA-MM-DD`), igual que el del correo. 404 si ya no están sus visitas |
| `POST /admin/upload` | La imagen tal cual como cuerpo y su nombre en `x-filename` (con `encodeURIComponent`). Máximo 10 MB; png, jpg, webp, gif, avif o svg (sin código) → `{url}` |

Al guardar un post o un proyecto con documentación se escribe su copia `.md` en `blog/` o
`projects/`. Si la base guarda pero el fichero falla, responde 200 con `warning`. Un proyecto sin
documentación no tiene copia: la que hubiera pasa a `papelera/`.

## Traducción y asistente

En el panel, sección `IA`: apagar cada uno, idiomas que se preparan por adelantado, términos que no
se traducen y notas para el asistente. Sin `GEMINI_API_KEY`, o con uno apagado, su endpoint responde 404.

El recorrido completo (cómo se corta y se cambia la página, límites por visitante, costes, privacidad
y qué se ve cuando algo falla) está en
[docs/ARCHITECTURE.md](https://github.com/propstgonz/propstgonz-portfolio/blob/main/docs/ARCHITECTURE.md#translation-and-assistant)
de la web. Aquí, lo que hace el backend.

Colecciones: `translations` (ver abajo) y `aiUsage` (el uso de cada día). Las conversaciones no se
guardan ni salen en el log.

Si Google rechaza la clave o el crédito (401, 402, 403) no se le llama en 10 minutos. Si un modelo
ha llegado a su límite (429) o está saturado (503), descansa lo que diga Google (si no lo dice: 1
minuto con 429 y 15 segundos con 503) y mientras trabaja el otro.

Con el plan gratuito, `gemini-helium` solo admite 20 peticiones al día, y `gemini-3.5-flash-lite`, 500 al día
y 15 por minuto. Una copia local con la misma clave gasta del mismo cupo.

### Traducciones

Se guardan en la base de `DATABASE_URL` (`portfolio-web` en producción), en la colección `translations`, con un documento por texto
e idioma (no por página ni por visitante). Así, lo que comparten las páginas (menú, cabecera, pie,
chat) existe una sola vez. Son textos de la web, nunca lo que escriben los visitantes. Entran en
cualquier `mongodump` de la base; si se pierden, solo cuesta volver a traducirlos.

| Campo | Qué guarda |
| --- | --- |
| `_id` | Idioma de destino y SHA-256 de la versión del prompt, el idioma de origen, el texto y los términos que no se traducen |
| `lang` | Idioma de destino |
| `page` | Página donde estaba el texto la última vez que se tradujo o se reintentó (lo manda la web; si falta, `/`) |
| `source` | El texto original |
| `text` | La traducción (solo con `status: done`) |
| `status` | `pending`, `done` o `failed` |
| `attempts` | Intentos fallidos seguidos; vuelve a 0 al traducirse |
| `retryAt` | Cuándo se vuelve a intentar un `failed`: 10 minutos, y en cada nuevo fallo, cuatro veces más, hasta 24 horas. Si el fallo es de Google, 2 minutos |
| `at` | Última vez que cambió |
| `usedAt` | Última vez que se usó; se renueva como mucho una vez al día |

Caducan a los 180 días sin usarse (índice TTL sobre `usedAt`). Consulta de solo lectura, en mongosh:

```js
db.translations.find({ lang: 'de' }, { source: 1, text: 1, status: 1, page: 1 })
```

La web pide de una vez los textos de varias páginas, sin repetidos: mientras alguien lee una página
traducida prepara las que enlaza, y tras cada cambio en el panel, la web entera en los idiomas de la
sección `IA`. El backend los manda a Gemini
en lotes de hasta 40 textos o 6000 caracteres, con tres llamadas a la vez en todo el proceso:

- Desde la propia web (`x-client-ip` de loopback, `127.0.0.1` o `::1`): modelo cuidadoso, y no
  cuenta para el límite de 30 esperas.
- Desde un visitante (cualquier otra IP): modelo rápido, y sí cuenta para el límite.

Las dos cuentan para el tope diario de `TRANSLATE_DAILY_TOKENS`.

### Asistente

En cada pregunta lee de la base todo lo publicado, así que un cambio en el panel sale en la siguiente
respuesta. Los borradores y lo oculto no se mandan. Para gastar menos tokens:

- Siempre van las secciones, la ficha de cada proyecto, la cabecera de cada post y las notas del panel:
  unos 6.800 tokens con las instrucciones (con todo eran 15.000).
- La documentación de un proyecto o el texto de un post van solo si el visitante está en su página o
  dice una palabra de su nombre. Si al modelo le falta alguno, lo pide en el campo `open` (hasta tres) y se le
  pregunta otra vez con ellos, una sola vez.
- El modelo no razona antes de contestar (`thinking_level: minimal`): esos tokens se pagan y no se ven.

`/chat` solo responde sobre el portfolio. Quedan fuera las tareas para el visitante (escribir código
o scripts, deberes, cuentas, traducciones, recetas), aunque la tecnología salga en el portfolio. El
modelo escribe `language`, `open` y `basis` antes que `answer` (es el orden de los campos del esquema), así
que decide antes de redactar. `outside` es la pregunta fuera del portfolio: la respuesta es una
sola frase que lo dice. Las instrucciones están en `system()` de `src/chat.ts`.

La respuesta a la primera pregunta de una conversación se guarda en memoria 24 horas (100 como
mucho), para no pagar dos veces la misma; un reinicio las borra.

Para probar la clave y los modelos reales (no guarda traducciones, pero el uso sí cuenta):

```sh
docker exec -it propstgonz-backend node src/gemini-check.ts
```

Sin clave, `node test/fake-gemini.ts 8787` imita a Google: `GEMINI_URL=http://localhost:8787`.

## Mensajes de contacto

Se guardan en el servidor (colección `messages`, sin la IP) y se leen en el panel. Al correo
solo llega un aviso, sin el texto. El adjunto se sube en trozos, hasta 3 GB.

| Método y ruta | Qué hace |
| --- | --- |
| `GET /admin/messages` | `{messages, used, max}`, del más nuevo al más viejo |
| `PUT /admin/messages/:id` | `{read}` |
| `DELETE /admin/messages/:id` | Borra el mensaje y su fichero **sin papelera**, para liberar espacio |
| `GET /admin/messages/:id/file` | Descarga (admite `Range`) |

Para no llenar el disco: lo recibido de todos los adjuntos no pasa de `MESSAGES_MAX_GB` y siempre
quedan 10 GB libres (si no, 507; sin fichero siempre se acepta). Se comprueba al empezar y en cada
trozo: anunciar un fichero no reserva sitio.

Cada visitante tiene una sola subida a medias: al empezar otra se borra la anterior. Una subida a
medias caduca a las 2 horas sin actividad o a las 24 de empezar (la limpieza pasa cada hora).

## Visitas y reporte

De todos se guarda solo la IP completa, la fecha y la página. De dónde venía, navegador, sistema
y sesión, solo con `consent: true` (o al aceptar después, con `/visits/consent`). El user-agent no
se guarda nunca. Todo se borra al año.

El lunes a partir de las 08:00 (hora de Madrid) se envía el reporte de la semana anterior, y de
cada semana se guardan para siempre los totales, sin IP (colección `weeks`). Si el correo de una
semana falla, se siguen enviando las demás y esa se reintenta cada 10 minutos. Las semanas
perdidas con el servidor apagado se recuperan. De las semanas que terminaron antes de la migración
no se envía ni se guarda nada: el primer reporte llega el lunes siguiente al despliegue.

El panel enseña los mismos reportes sin esperar al correo, también el de la semana en curso. No se
guardan: se calculan cada vez con las visitas, así que pasado un año solo quedan los totales.

## Migración

Se ejecuta sola al arrancar, antes de aceptar peticiones, y solo una vez
(deja la marca `migration` en la colección `settings`):

1. Carga `content` y `projects` desde `seed/content.json`.
2. Importa los `.md` de `bucket/posts`. Quedan publicados los que aparecen en la colección antigua
   `blogposts`; el resto, como borrador. Los que `seed/content.json` marca como borrador
   (`posts.drafts`) quedan en borrador aunque estén en `blogposts`. Los que no tienen título se
   saltan (salvo los de `blogposts`: ver abajo).
3. Copia la imagen que hay que mover (no borra la original) y actualiza el enlace.
4. Deja una copia `.md` de cada post en `blog/` y de cada proyecto con documentación en `projects/`.
5. Si existe `metrics.json` (el histórico de visitas de la web antigua), lo importa sin tocar el
   fichero. Si no existe, avisa y sigue; si está corrupto, es un error. Las IP privadas entran como
   red local, no como personas.

`blogposts` solo se lee: es la vuelta atrás. El proceso termina con un error, antes de escribir
nada en Mongo, si falta la carpeta de posts o `counter.json`, si `metrics.json` está corrupto, si
`blogposts` está vacía (suele ser un `DATABASE_URL` mal puesto), si alguno de sus ficheros no existe
o no tiene título, o si el nombre de un post lleva algo más que letras, números, `-` y `_`. Si se
corta a medias, la migración se repite en el siguiente arranque sin duplicar ni pisar nada.

Aparte, en **cada** arranque, para recoger lo que la web antigua apunte entre los dos despliegues:
si existe `counter.json` el contador sube hasta ese valor (nunca baja), y si existe `metrics.json`
se importan las visitas que falten. Después de migrar, cada visita humana nueva suma además en los
totales de su IP; los de `metrics.json` (por IP y del último reporte) solo se leen en la migración.
Un fichero corrupto después de migrar solo da un aviso.
