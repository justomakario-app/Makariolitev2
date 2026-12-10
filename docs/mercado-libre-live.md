# Mercado Libre Live — especificación del módulo

> Fuente única para construir el módulo. Rama: `feature/ml-live`. Solo web (como `metricas-seller`).

## 1. Qué es

Pantalla nueva de Makario Lite que muestra **las ventas de hoy de la cuenta de Mercado Libre de Justo Makario, casi en tiempo real**:
facturación del día, métricas de publicidad (Product Ads), curva de ventas por hora (hoy contra ayer) y ranking de los productos más vendidos del día.
Incluye la **conexión real con Mercado Libre**: autorización OAuth, recepción de notificaciones de ventas y sincronización.

Visible para `owner` y para los `admin` con permiso de módulo (mismo mecanismo que el resto: `ROLE_NAV` + `MODULE_TO_NAV` + `canSeeNav`).

## 2. Arquitectura (solo Supabase)

Prohibido: n8n, Cloudflare, cualquier servicio externo propio, Management API con PAT. Todo vive en Supabase (Postgres + Edge Functions + Realtime).

```
Mercado Libre ──(notificación orders_v2)──▶ Edge Function ml_webhook ──▶ ml_ventas (upsert)
                                                                            │ Realtime
Pantalla ◀──────────────────────────────────────────────────────────────────┘ (segundos)
Pantalla ──(al abrir y cada 15 min)──▶ Edge Function ml_sync ──▶ reconciliación + publicidad + fotos
Pantalla ──(botón Conectar)──▶ ml_oauth (start) ──▶ Mercado Libre ──▶ ml_oauth (callback) ──▶ tokens
```

- **Ventas en segundos:** cada venta nueva o cambio de estado llega por notificación (`orders_v2`) a `ml_webhook`. Responde 200 al instante y, en segundo plano (`EdgeRuntime.waitUntil`), vuelve a pedir el pedido a la API con el token y lo guarda. La tabla `ml_ventas` está en la publicación `supabase_realtime`, así que la pantalla se entera sola.
- **Publicidad cada 15 min:** Mercado Libre no avisa de publicidad, así que `ml_sync` la consulta. La pantalla llama a `ml_sync` al abrirse y cada 15 minutos mientras está abierta, más un botón "Actualizar".
- **Red de seguridad:** `ml_sync` también reconcilia los pedidos de hoy y de ayer con `/orders/search` y recupera notificaciones perdidas con `/missed_feeds`.
- **Sin pg_cron** por ahora (no está instalado). Fase 2 opcional, solo con OK del dueño.

## 3. Datos de Mercado Libre (hechos verificados de la API)

**OAuth**
- Autorización: `https://auth.mercadolibre.com.ar/authorization?response_type=code&client_id=…&redirect_uri=…&state=…&code_challenge=…&code_challenge_method=S256`.
- Token: `POST https://api.mercadolibre.com/oauth/token`, `application/x-www-form-urlencoded`.
  - Código: `grant_type=authorization_code`, `client_id`, `client_secret`, `code`, `redirect_uri`, `code_verifier`.
  - Renovación: `grant_type=refresh_token`, `client_id`, `client_secret`, `refresh_token`.
  - Respuesta: `access_token`, `token_type`, `expires_in` (segundos; usar este valor, no suponer 6 h), `scope`, `user_id`, `refresh_token`.
- El refresh token es de **un solo uso**: cada renovación devuelve uno nuevo y el viejo deja de servir. Por eso hay **un solo renovador a la vez** (lease, ver 4.2).
- `invalid_grant` al renovar → la cuenta hay que volver a conectarla (estado `reautorizar`).
- `invalid_operator_user_id` → quien autorizó es un colaborador; tiene que autorizar el titular de la cuenta.
- El `redirect_uri` debe coincidir exacto con el registrado en la app de Mercado Libre. Los datos variables viajan en `state`.

**Notificaciones (`orders_v2`)**
- Cuerpo: `{ "_id", "resource": "/orders/2000001234", "user_id", "topic", "application_id", "attempts", "sent", "received" }`.
- Hay que responder 200 en menos de 500 ms. Si falla, reintentan durante 1 h; muchos fallos pueden desactivar el tópico.
- No traen firma: validar `topic`, `application_id` (= ML_CLIENT_ID) y `user_id` (= cuenta conectada), y **siempre** volver a pedir el recurso a la API. Nunca confiar en el contenido del aviso.
- Perdidas: `GET /missed_feeds?app_id=…&topic=orders_v2&offset=&limit=` (guarda 2 días).

**Pedidos**
- `GET /orders/{id}` con `Authorization: Bearer <token>`. Campos usados: `id`, `status`, `date_created`, `date_closed` (momento en que se confirmó/pagó), `last_updated`, `total_amount`, `paid_amount`, `currency_id`, `pack_id`, `tags`, `order_items[{ item{ id, title, variation_id, seller_sku }, quantity, unit_price }]`.
- Estados: `confirmed`, `payment_required`, `payment_in_process`, `partially_paid`, `paid`, `partially_refunded`, `pending_cancel`, `cancelled`.
- Búsqueda: `GET /orders/search?seller={user_id}&order.date_closed.from=…&order.date_closed.to=…&sort=date_desc&offset=&limit=50`. Paginación `paging{ total, offset, limit }`, resultados en `results`.
- **No guardar datos personales del comprador** (nombre, email, teléfono, dirección, documento). Solo datos del pedido y de los productos.

**Productos (fotos y títulos)**
- `GET /items/bulk?ids=MLA1,MLA2,…` (lotes de 20). `/items?ids=` está deprecado. Respuesta: lista de `{ status_code (o code), body{ id, title, secure_thumbnail, permalink } }`. Parsear a la defensiva.

**Publicidad (Product Ads, API de Ad Groups)**
- Anunciante: `GET /advertising/advertisers?product_id=PADS` con header `Api-Version: 1` → elegir el del sitio `MLA`. Si no hay, la publicidad queda "no disponible" (la pantalla sigue funcionando con ventas).
- Grupos con métricas del día: `GET /advertising/MLA/advertisers/{advertiser_id}/product_ads/ad_groups/search?date_from=YYYY-MM-DD&date_to=YYYY-MM-DD&metrics=…` con header `api-version: 2`.
- Anuncios (por producto) de un grupo: `GET /advertising/MLA/product_ads/ad_groups/{ad_group_id}/ads?date_from=…&date_to=…&metrics=clicks,prints,cost,direct_amount,indirect_amount,total_amount,direct_units_quantity,indirect_units_quantity,units_quantity` con `api-version: 2`. Cada resultado trae `item_id`, `title`, `thumbnail`, `permalink` y `metrics`.
- Los nombres de métricas pueden venir en minúsculas o MAYÚSCULAS según el endpoint: leer ambos. Los datos son por día (no por hora) y pueden demorar: la pantalla lo avisa.
- Errores 403 `PA_UNAUTHORIZED_RESULT_FROM_POLICIES` = a la app le falta el permiso de Publicidad → guardar en `ultimo_error` y seguir sin publicidad.

**Límites**: no hay números publicados. Ante 429 o 5xx: reintento con espera exponencial + jitter, máximo 3.

## 4. Backend

### 4.1 Migración `supabase/migrations/0179_ml_live.sql`

Estilo del repo: cabecera con recuadro `═` en español, línea "Depende de:", `begin; … commit;`, idempotente (`IF NOT EXISTS`, `CREATE OR REPLACE`, `DO $$ … EXCEPTION WHEN duplicate_object …`), rollback comentado al final.

Tablas:

| Tabla | Contenido | Acceso |
|---|---|---|
| `ml_cuenta` | Fila única (`id smallint PK default 1 check (id = 1)`): `ml_user_id bigint`, `nickname`, `site_id`, `advertiser_id bigint`, `estado text` (`desconectada` / `ok` / `reautorizar` / `error`, default `desconectada`), `conectada_at`, `ultima_sync_at`, `ultima_sync_ads_at`, `ultimo_error text`, `updated_at` | RLS: SELECT para `is_owner_or_admin()`. Sin escritura desde el front |
| `ml_tokens` | Fila única: `access_token`, `refresh_token`, `expires_at timestamptz`, `scope`, `renovando_hasta timestamptz`, `updated_at` | **Secreta**: RLS activado sin políticas, `revoke all` a `anon`, `authenticated`, `public` (mismo patrón que `app_mail_config`; buscá esa tabla en las migraciones) |
| `ml_oauth_state` | `state text PK`, `code_verifier text`, `created_by uuid`, `expires_at` (10 min), `usado_at` | Secreta (igual que `ml_tokens`) |
| `ml_notificaciones` | `id bigserial`, `notif_id text unique`, `topic`, `resource`, `ml_user_id bigint`, `application_id bigint`, `attempts int`, `recibida_at default now()`, `procesada_at`, `error` | Secreta/interna |
| `ml_ventas` | `order_id bigint PK`, `pack_id bigint`, `status`, `date_created`, `date_closed`, `last_updated`, `total_amount numeric(14,2)`, `paid_amount numeric(14,2)`, `currency_id`, `tags text[]`, `actualizado_at` | RLS: SELECT `is_owner_or_admin()`. **En la publicación `supabase_realtime`** (bloque DO idempotente, como 0077/0078) |
| `ml_venta_items` | `order_id bigint FK → ml_ventas on delete cascade`, `linea smallint`, `item_id text`, `variation_id bigint`, `titulo`, `seller_sku`, `cantidad int`, `precio_unitario numeric(14,2)`; PK `(order_id, linea)` | RLS: SELECT `is_owner_or_admin()` |
| `ml_items_cache` | `item_id text PK`, `titulo`, `thumbnail`, `permalink`, `actualizado_at` | RLS: SELECT `is_owner_or_admin()` |
| `ml_ads_dia` | `fecha date`, `item_id text`, PK `(fecha, item_id)`: `impresiones`, `clics`, `costo numeric(14,2)`, `venta_directa`, `venta_indirecta`, `venta_total`, `unidades_directas`, `unidades_indirectas`, `unidades_total`, `actualizado_at` | RLS: SELECT `is_owner_or_admin()` |
| `ml_sync_log` | `id bigserial`, `tipo`, `inicio`, `fin`, `ok bool`, `detalle jsonb` | Interna |

**No** escribir en la tabla `orders` (alimenta producción). Este módulo usa solo sus tablas `ml_*`.

RPCs públicas (SECURITY DEFINER, `SET search_path = public, pg_temp`, chequeo de rol con `profiles WHERE id = auth.uid()` o `is_owner_or_admin()`, `RAISE … USING ERRCODE = '42501', HINT = 'not_authorized'`, `revoke` de `anon`/`public`, `grant execute` a `authenticated`):

1. `ml_live_dia(p_payload jsonb) returns jsonb` — owner/admin. `p_payload = { "fecha": "YYYY-MM-DD" }` (si falta: hoy en `America/Argentina/Buenos_Aires`). Devuelve exactamente:

```json
{
  "fecha": "2026-12-09",
  "ahora": "2026-12-09T18:51:00-03:00",
  "cuenta": { "estado": "ok", "nickname": "…", "conectada_at": "…", "ultima_sync_at": "…", "ultima_sync_ads_at": "…", "ultimo_error": null, "publicidad": true },
  "horas_hoy":  [0, 0, …24 números],
  "horas_ayer": [0, 0, …24 números],
  "ventas": { "bruta": 7240062.44, "pedidos": 98, "unidades": 106 },
  "ads": { "disponible": true, "impresiones": 254028, "clics": 1577, "costo": 325800.10,
           "venta_directa": 3209752.22, "venta_indirecta": 410000.00, "venta_total": 3619752.22,
           "unidades_directas": 106, "unidades_indirectas": 12, "unidades_total": 118 },
  "productos": [
    { "item_id": "MLA123", "titulo": "…", "thumbnail": "https://…", "permalink": "https://…",
      "vendido": 480000.00, "unidades": 4,
      "ads": { "impresiones": 1200, "clics": 40, "costo": 9000.00, "venta_directa": 240000.00,
               "unidades_directas": 2, "unidades_total": 3 } }
  ]
}
```

   Reglas:
   Desde la **0180** los números son los mismos que muestra Grow Sellers en "Ventas de hoy en vivo" (la referencia del dueño):
   - **Venta del día** = pedido con `date_created` (si faltara, `date_closed`) dentro del día en hora Argentina y `status in ('paid','partially_refunded')`. Las canceladas no cuentan. Un pedido creado a las 23:59 y pagado a las 00:05 es de ayer.
   - `bruta` = Σ `cantidad × precio_unitario` de las líneas de esos pedidos (sin envío ni otros cargos; por eso no se usa `total_amount`). `horas_*[h]` = lo mismo, por la hora de **creación** del pedido (hora Argentina): un pedido creado a las 17:38 va en la hora 17. La curva de hoy suma exactamente la `bruta`.
   - `ads.unidades_total` y `productos[].ads.unidades_total` = unidades por publicidad **directas + indirectas** (el `units_quantity` de ML; si una fila lo trae en 0, vale directas + indirectas).
   - `productos` = solo los productos vendidos ese día (agrupados por `item_id`: `vendido` = Σ `cantidad × precio_unitario`, `unidades` = Σ `cantidad`), todos, sin recortar. Los que solo tuvieron publicidad no entran. `ads` es `null` si el producto no tuvo publicidad hoy. Título/foto: de `ml_items_cache`, si no del ítem del pedido o de publicidad.
   - (Hasta la 0179: día por `date_closed`, `bruta` = Σ `total_amount`, y `productos` incluía los de solo publicidad con `vendido` 0.)
   - `ads.disponible` = false si la cuenta no tiene anunciante o no hay filas de publicidad del día y nunca hubo sync de publicidad.
2. `ml_live_desconectar() returns jsonb` — solo `owner`. Borra tokens, pone `ml_cuenta.estado = 'desconectada'`. No borra ventas.

Funciones internas para las Edge Functions (SECURITY DEFINER, **sin** grant a `authenticated`; solo `service_role`): las que hagan falta para guardar tokens, tomar/soltar el lease de renovación, hacer upsert de pedidos con sus ítems (en una transacción), upsert de publicidad y de caché de ítems, y escribir el log. Nombres con prefijo `ml_fn_`.

### 4.2 Edge Functions (`supabase/functions/<nombre>/index.ts`)

Siguen el estilo del repo: un `index.ts` autocontenido por función (sin `_shared`, sin `config.toml`), `Deno.serve`, `https://esm.sh/@supabase/supabase-js@2.45.4`, objeto CORS copiado como en las existentes. Variables de entorno: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY` (ya existen) y nuevas `ML_CLIENT_ID`, `ML_CLIENT_SECRET`, `ML_REDIRECT_URI` (default `https://justomakario.lat/ml/callback`), `APP_URL` (default `https://justomakario.lat`).

**URLs públicas en el dominio propio.** Mercado Libre solo ve `justomakario.lat`. El `nginx.conf` del repo reenvía por dentro a Supabase:
- `location = /ml/callback` → `proxy_pass https://ditmbqkvzreekqnkimqv.supabase.co/functions/v1/ml_oauth;` (conserva la query `?code=&state=`; usar `proxy_ssl_server_name on;` y `proxy_set_header Host ditmbqkvzreekqnkimqv.supabase.co;`; sin cache; dejar pasar el 302 tal cual).
- `location = /ml/notificaciones` → `proxy_pass https://ditmbqkvzreekqnkimqv.supabase.co/functions/v1/ml_webhook;` (solo POST, timeouts cortos, sin cache, sin buffering de respuesta).
- Ponerlos **antes** del `location /` y repetir los tres headers de seguridad como hace el resto del archivo. **Nunca** escribir valores de secretos en el código ni mostrarlos en logs (ni tokens, ni `code`, ni `code_verifier`).

Ayudante de token (copiado en cada función que lo use):
- Lee `ml_tokens`. Si faltan menos de 15 min para `expires_at`, intenta tomar el lease (`renovando_hasta = now() + 30 s` solo si está vacío o vencido). Con lease: renueva, guarda **los dos** tokens nuevos y libera. Sin lease: espera 1–2 s y vuelve a leer.
- `invalid_grant` → `ml_cuenta.estado = 'reautorizar'` y error claro.

1. **`ml_oauth`** — `verify_jwt = false` (se valida a mano):
   - `POST { "action": "start" }` con `Authorization: Bearer <jwt del usuario>` → `auth.getUser()`; rol `owner` o `admin` leyendo `profiles` con service role. Genera `state` (32 bytes aleatorios, base64url), `code_verifier` (64 bytes) y `code_challenge` S256; guarda en `ml_oauth_state` (vence en 10 min); responde `{ "url": "<url de autorización>" }`. Con CORS.
   - `GET ?code=…&state=…` (vuelta desde Mercado Libre) → valida `state` (existe, no vencido, no usado; lo marca usado), canjea el código, guarda tokens (`expires_at = now() + expires_in`), pide `GET /users/me` (id, nickname, site_id) y el anunciante. Pone `ml_cuenta.estado = 'ok'`, `conectada_at = now()`. Redirige 302 a `APP_URL + '/?ml=conectado'`.
   - Errores: redirige a `APP_URL + '/?ml=error&motivo=<codigo>'` con códigos cortos (`state_invalido`, `colaborador`, `canje_fallido`, `sin_config`). Si vuelve con `?error=` (el usuario canceló): `?ml=cancelado`.
2. **`ml_webhook`** — `verify_jwt = false`:
   - Acepta POST JSON. Si `topic !== 'orders_v2'` o `application_id` ≠ `ML_CLIENT_ID` o `user_id` ≠ `ml_cuenta.ml_user_id`: responde 200 y no hace nada.
   - Si es válido: inserta en `ml_notificaciones` (on conflict do nothing por `notif_id`), responde **200 enseguida** y en `EdgeRuntime.waitUntil(...)` pide el pedido, hace upsert y marca `procesada_at` (o `error`).
3. **`ml_sync`** — `verify_jwt = true`, solo owner/admin, con CORS. Body `{ "forzar": false }`.
   - Si la última sync fue hace menos de 10 min (o menos de 1 min con `forzar`), no hace nada y devuelve el estado.
   - Pasos: token válido → pedidos con `date_closed` desde ayer 00:00 (hora Argentina) hasta ahora, paginando (tope 20 páginas) → `missed_feeds` de `orders_v2` y procesar esos recursos → si hay anunciante: grupos y anuncios con métricas de **hoy** → upsert `ml_ads_dia` → fotos/títulos faltantes con `/items/bulk` → actualiza `ultima_sync_at` / `ultima_sync_ads_at` → log.
   - Si un paso falla, sigue con los demás y lo deja en `ultimo_error` / `ml_sync_log`.
   - Devuelve `{ "ok": true, "omitida": false, "pedidos": n, "ads": n }`.

## 5. Frontend

Archivos nuevos en `web/components/`:
- `ml-live-motor.js` — **puro** (sin DOM ni red), exporta `window.MlLiveMotor` y `module.exports` (los tests lo cargan con `new Function('window','module',src)`). Contiene fórmulas, ranking, corte de hora y formatos.
- `ml-live-data.jsx` — llamadas: `SUPA.rpc('ml_live_dia', { p_payload })`, `SUPA.functions.invoke('ml_sync', { body })`, `SUPA.functions.invoke('ml_oauth', { body: { action: 'start' } })`, `SUPA.rpc('ml_live_desconectar')`, y suscripción realtime propia a `ml_ventas` (canal dedicado, no tocar el `subscribeRealtime` global).
- `ml-live.jsx` — `window.MlLivePage`.

Registro (seguir lo que hizo `metricas-seller`): scripts antes de `sidebar.jsx` en `web/Macario Lite.html` con `?v=1`; id `ml-live` en `ROLE_NAV.owner.items` y en `MODULE_TO_NAV` (no en admin directo); ítem en `sidebar.jsx` `{ id: 'ml-live', label: 'Mercado Libre Live', icon: 'pulso' }`; ruta en `app.jsx` con `canSee`; caso `pulso` nuevo en el `Icon` de `shared.jsx` (línea de pulso cardíaco); CSS con prefijo `.mll-` en `styles.css`; subir `?v=` de cada archivo tocado. No tocar los archivos legacy congelados (`produccion.jsx`, `dashboard.jsx`, `carrier.jsx`) ni el resto de `data.js` fuera de esas dos entradas.

### 5.1 Comportamiento

- Al abrir: `ml_sync` (sin esperar a que termine para pintar) + `ml_live_dia` de hoy.
- **Realtime:** cambio en `ml_ventas` → esperar 2 s (agrupar ráfagas) → volver a pedir `ml_live_dia`. La venta aparece sola.
- Cada 15 min (solo con la pestaña visible): `ml_sync` + `ml_live_dia`. Botón "Actualizar" = `ml_sync { forzar: true }` + recarga.
- **Cambio de día:** a medianoche (hora Argentina) pasa sola al día nuevo.
- Limpiar canal, intervalos y timers al salir de la pantalla.
- Volver de Mercado Libre: `?ml=conectado` → toast "Cuenta de Mercado Libre conectada"; `?ml=error&motivo=…` → toast con texto claro por motivo (`colaborador`: "Tiene que autorizar el titular de la cuenta, no un colaborador"); `?ml=cancelado` → toast neutro. Después limpiar la URL (`history.replaceState`) y abrir el módulo (`NAV_INTENT` o equivalente).
- Estados:
  - `desconectada`: tarjeta explicando qué hace el módulo y botón **"Conectar Mercado Libre"** (owner/admin).
  - `reautorizar`: banner "Hay que volver a conectar la cuenta de Mercado Libre" + botón.
  - `ok` sin `ultima_sync_at`: aviso "Sincronizando por primera vez…".
  - Cargando: `.loader` por bloque. Error de red: "No pudimos cargar los datos. Lo intentamos de nuevo en unos minutos." sin romper la pantalla.
  - Sin ventas: "Todavía no hay ventas hoy".
  - Publicidad no disponible: los 6 indicadores de publicidad muestran "—" y una nota "Publicidad no disponible" (la venta sigue).
- Owner: link discreto "Desconectar" (con confirmación) en la cabecera.

### 5.2 Pantalla

La pantalla tiene **cuatro zonas de arriba abajo**: cabecera centrada, tarjeta de facturación centrada y tres bloques de la misma altura en fila. Todo centrado con un ancho máximo de ~1480 px (el de `.page`).

**Color principal del módulo:** `--ink` (#0A0A0A, el negro de Makario). Se usa para la línea de hoy, los iconos de los indicadores, la cifra de "Vendido" y la etiqueta del puesto. Ayer en gris claro (`--ink-faint`). El rojo (`--red`) solo para el punto de "En vivo".

**1. Cabecera (centrada).** No usar el `.page-header` con título a la izquierda: aquí va todo centrado.
- Título grande: **"Mercado Libre Live"**. Si hay cuenta conectada, el apodo (`cuenta.nickname`) va al lado, chico y en gris.
- Debajo, una línea chica con icono de reloj: "Actualizado a las **HH:mm**" (hora Argentina, la hora en negrita).
- Debajo, en cursiva, más chico y gris: "Las ventas entran al instante · la publicidad se actualiza cada 15 minutos".
- Controles discretos, en una fila chica a la derecha de la cabecera, sin pisar el título: punto rojo que late + "En vivo", botón chico "Actualizar" (icono `refresh`) y, solo para el owner, el link "Desconectar". La cabecera es una grilla `1fr auto 1fr` (izquierda vacía, centro el bloque de título, derecha los controles alineados al final). Si el ancho del módulo baja de 900 px, los controles pasan debajo del título, centrados.

**2. Tarjeta de facturación (centrada, debajo de la cabecera).**
- Tarjeta blanca (`.card`) de `width: 100%; max-width: 460px`, centrada, con margen arriba para que entre la píldora.
- Montada sobre su borde superior y centrada: una **píldora oscura** (fondo `--ink`, texto blanco) con la fecha larga del día: "9 de diciembre de 2026".
- Dentro, dos columnas iguales separadas por una línea vertical fina. En cada una, la etiqueta arriba (tamaño medio, `--ink-soft`) y la cifra debajo, grande y en negrita (`--mono`):
  - "Facturación bruta" → `ventas.bruta`.
  - "Facturación por publicidad" → `ads.venta_directa` (o "—" si la publicidad no está disponible).
- Las cifras nunca se salen de su columna: se achican con el ancho (`clamp` o `cqi`) antes que cortarse.

**3. Tres bloques en fila (debajo).** Los tres son `.card`, tienen la **misma altura (550 px)** y una separación de 10 px.

- **Bloque izquierdo, "Indicadores del día".** Título centrado y una línea fina gris debajo. Rejilla de **2 columnas × 3 filas** que ocupa el alto del bloque. Cada indicador, centrado: un círculo gris muy claro (46 px, `--paper-dim`) con un icono de línea fina en el color principal (SVG propio, `MllGlifo`); debajo la etiqueta chica en gris; debajo el valor grande y en negrita (`--mono`). Si es un porcentaje, el "%" va al lado, más chico y en gris.

  | Posición | Indicador | Icono |
  | --- | --- | --- |
  | Fila 1, izquierda | Impresiones | ojo |
  | Fila 1, derecha | Clics | flecha de mouse haciendo clic |
  | Fila 2, izquierda | Conversión de publicidad (%) | línea que sube |
  | Fila 2, derecha | Unidades por publicidad | carrito |
  | Fila 3, izquierda | ACOS directo (%), con un renglón chico debajo: "Según ML: 8,00 %" | símbolo de porcentaje |
  | Fila 3, derecha | TACOS (%), con un renglón chico debajo: "Sobre la facturación" | símbolo de porcentaje |

  Cada indicador tiene un `title` con su fórmula. Los dos de la fila 3 llevan renglón chico para que sus números queden a la misma altura.

  Publicidad no disponible: los 6 valores muestran "—" y abajo del bloque una nota chica "Publicidad no disponible".

- **Bloque central, "Ventas por hora: hoy y ayer".** Título centrado. Leyenda arriba y centrada: punto gris "Ayer" y punto del color principal "Hoy". Gráfico de líneas con Chart.js global (`window.Chart`) que llena el resto del bloque:
  - Eje X con las 24 horas "00" … "23". Eje Y con separador de miles ("1.200.000"), `precision: 0` y título vertical "Ventas".
  - Grilla horizontal fina, punteada y muy clara; sin grilla vertical.
  - Ayer: gris claro, grosor 3, las 24 horas, sin puntos.
  - Hoy: color principal, grosor 3, **solo hasta la hora actual** (después `null`, no ceros) y nunca cae a 0 en la hora en curso. Termina en un **punto grande (radio 7)** del mismo color; las demás horas sin punto.
  - Curvas suaves que nunca bajan de 0: `cubicInterpolationMode: 'monotone'`.
  - Al pasar el mouse: `interaction: { mode: 'index', intersect: false }`, una línea vertical fina en esa hora (plugin propio en línea) y un recuadro con la hora ("14 hs") y lo vendido ayer y hoy en esa hora, en pesos. El recuadro no se sale del gráfico.
  - Destruir el chart al desmontar.

- **Bloque derecho, "Más vendidos de hoy".** Todos los productos vendidos hoy (no solo 20). Título centrado. Lista con **su propio scroll** que llena el alto del bloque (la página no se alarga). Cada fila mide ~90 px y la separa de la siguiente una línea fina gris. Click en la fila abre `permalink` en otra pestaña.
  - A la izquierda, foto cuadrada de 50 × 50 px con esquinas redondeadas (o un placeholder gris si no hay foto).
  - A la derecha, de arriba abajo: el código de la publicación muy chico y gris (cortado con "…" si no entra, `title` con el código entero); el título en **dos líneas como máximo** con "…"; "Vendido: **$ X**" con la cifra en negrita y en el color principal; si tuvo publicidad hoy, una píldora chica con borde y un punto que dice "Publicidad"; y una línea chica en gris "Unid.: 62 · Imp.: 28.079 · Clics: 496 · Conv.: 7,66 %" (sin publicidad, solo "Unid.: X").
  - En la **esquina superior derecha** de la fila, una etiqueta oscura (fondo `--ink`, texto blanco) con el puesto: "#1", "#2"… El #1 lleva además un icono de llama. Dejar padding a la derecha del texto para que la etiqueta no pise el código ni el título.
  - Los productos con publicidad que hoy no vendieron **no** entran (igual que Grow Sellers).
  - Si la facturación bruta del día es 0: en lugar de la lista, "Todavía no hay ventas hoy".

**4. Anchos.** Los cortes se miden por el **ancho del módulo**, no de la ventana, porque la barra lateral de Makario ocupa 196 px. Envolver la grilla en un div nuevo con `container: mll-zona / inline-size` y usar `@container mll-zona (...)`. No ponerlo en `.mll-page` (ahí se pinta `ConfirmModal` sin portal y `position: fixed` se rompería).

| Ancho del módulo | Reparto de los tres bloques | Altura |
| --- | --- | --- |
| 1100 px o más (ventana de 1440) | `260px \| 1fr \| 340px` | los tres 550 px |
| 900 a 1099 px (ventana de 1280) | `1fr 2fr 1fr` | los tres 550 px |
| 640 a 899 px (ventana de 1024) | gráfico arriba a todo el ancho (380 px); debajo indicadores y ranking lado a lado | indicadores y ranking 550 px |
| menos de 640 px | una columna: indicadores (alto automático), gráfico (320 px) y ranking (550 px) | — |

En los anchos más angostos se achican paddings, el círculo de los iconos (hasta 38 px) y los tamaños de letra, pero **nada se encima ni se corta** en 1440, 1280 y 1024 px de ventana. A 1024 px, la página puede bajar su padding lateral a 24 px.

**5. Estados** (los de 5.1): la tarjeta "Conectar Mercado Libre" y los banners (`reautorizar`, error de sincronización, "Sincronizando por primera vez…", error de red) van entre la cabecera y la tarjeta de facturación, centrados y con el mismo ancho máximo que la grilla. Mientras carga por primera vez, cada bloque muestra su `.loader` centrado; al recargar se siguen viendo los números anteriores, sin parpadeo.

**Estética Makario:** tokens de `styles.css` (`--ink`, `--ink-soft`, `--ink-muted`, `--ink-faint`, `--paper`, `--paper-dim`, `--red`, `--font`, `--mono` para números, `--radius`, `--shadow-sm`), clases `.card`, `.btn-*`, `.loader`. Tipografía y colores de Makario; nada de otros productos.

### 5.3 Fórmulas (en el motor, redondeo a 2 decimales; si algún operando es 0 → 0)

- Facturación bruta = `ventas.bruta`. Facturación por publicidad = `ads.venta_directa`.
- Unidades por publicidad = `unidades_total` (directas + indirectas; si no viene, `unidades_directas + unidades_indirectas`).
- Conversión % = `unidades por publicidad / clics × 100`.
- ACOS directo % = `costo / venta_directa × 100` (el que muestra Grow Sellers).
- ACOS según ML % = `costo / venta_total × 100` (venta por publicidad directa + indirecta; es la definición de Mercado Libre y siempre da igual o menos).
- TACOS % = `costo / bruta × 100`.
- Ranking: solo productos con `vendido` o `unidades` > 0, ordenados por `vendido` desc, desempate por `ads.venta_directa` desc y después por orden de llegada. Sin tope. Conversión por producto = `ads.unidades_total / ads.clics × 100`.
- Control contra la pantalla de Grow Sellers de las 17:51 (informe): impresiones 252.387, clics 1.552, unidades 101 (78 + 23), conversión 6,51 %, ACOS directo 10,32 %, ACOS ML 8,00 %, TACOS 4,92 %; en el ranking, 37 / 496 = 7,46 %. Está en `tests/ml-live-test.js`.
- Corte de hora: con la hora actual `h`, la serie de hoy tiene valores en `0..h` y `null` después. Para un día pasado, las 24 horas.

### 5.4 Formatos (es-AR)

- Moneda: `$ 7.240.062,44` (siempre 2 decimales y separador de miles).
- Enteros: `254.028`. Porcentajes: `6,72 %`.
- Horas y fechas con `Intl.DateTimeFormat('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' })`.
- Textos de interfaz en español rioplatense con voseo.

## 6. Pruebas

- `tests/ml-live-test.js` para el motor: fórmulas con números a mano, guardas en 0, los números de la pantalla de Grow Sellers, ranking (solo vendidos, sin tope, orden y desempate), corte de hora (hora en curso con su valor, después `null`), día pasado con 24 horas, formatos (`$ 7.240.062,44`, `6,72 %`).
- Sumar la suite a `tests/run-all.js` (`SUITES`) y actualizar el conteo de la cabecera.
- `npm test` y el chequeo de JSX (`tests/checkjsx.js`: no repetir nombres `const` de nivel superior entre scripts).
- SQL: revisar a mano que sea idempotente. Si hay `deno`, `deno check` de las funciones.

## 7. Fuera de alcance (más adelante)

Selector de días, varias cuentas, versión móvil (`/m/`), pg_cron para sincronizar con la pantalla cerrada.
