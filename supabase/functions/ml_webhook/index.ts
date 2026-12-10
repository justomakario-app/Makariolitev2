/**
 * Edge Function: ml_webhook  ·  v1  (Mercado Libre Live, migración 0179)
 *
 * Recibe las notificaciones `orders_v2` de Mercado Libre. Entra por
 * https://justomakario.lat/ml/notificaciones (nginx lo reenvía acá).
 * Desplegar con verify_jwt = false (`--no-verify-jwt`): ML no manda JWT.
 *
 * ML pide 200 en menos de 500 ms y los avisos no traen firma. Entonces:
 *   1. Valida sin I/O: POST, JSON, topic = orders_v2, application_id = ML_CLIENT_ID,
 *      resource = /orders/<id>. Si algo no cuadra: 200 y nada más.
 *   2. ml_fn_notif_registrar: chequea user_id contra la cuenta conectada y
 *      descarta repetidos. Si la base falla: 500 (que ML reintente).
 *   3. Responde 200 YA y, en EdgeRuntime.waitUntil, vuelve a pedir el pedido
 *      a la API (nunca se confía en el aviso), lo guarda con
 *      ml_fn_upsert_pedidos (dispara Realtime) y marca procesada_at o error.
 *
 * Del comprador no se guarda nada: el pedido pasa por una lista blanca.
 * Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ML_CLIENT_ID, ML_CLIENT_SECRET.
 */
import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;

const ML_API = 'https://api.mercadolibre.com';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const ML_CLIENT_ID = (Deno.env.get('ML_CLIENT_ID') ?? '').trim();
const ML_CLIENT_SECRET = (Deno.env.get('ML_CLIENT_SECRET') ?? '').trim();

// deno-lint-ignore no-explicit-any
type Obj = Record<string, any>;

const ok = () => new Response('ok', { status: 200, headers: { 'Cache-Control': 'no-store' } });

function enSegundoPlano(p: Promise<unknown>): void {
  const seguro = p.catch((e) => console.error('ml_webhook bg:', e instanceof Error ? e.message.slice(0, 200) : 'error'));
  if (typeof EdgeRuntime !== 'undefined' && EdgeRuntime?.waitUntil) EdgeRuntime.waitUntil(seguro);
}

// ── HTTP contra Mercado Libre ───────────────────────────────────────────
const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));
const espera = (intento: number) => 500 * 2 ** intento + Math.floor(Math.random() * 400);

// La renovación del token tiene que terminar ANTES de que venza el lease
// (30 s): si no, otro proceso toma el lease vencido y gasta el mismo refresh
// token (de un solo uso) → invalid_grant → 'reautorizar' sin motivo.
// 20 s para el POST a /oauth/token deja margen para leer y guardar en la base.
const RENOVAR_MAX_MS = 20_000;
const MIN_INTENTO_MS = 5_000;

class MlError extends Error {
  constructor(public status: number, public codigo: string, mensaje: string, public crudo = '') {
    super(mensaje);
  }
}

/**
 * fetch con reintento (429 / 5xx / red), máx 3. soloSi429 para /oauth/token.
 * limite (epoch ms): cada intento corta ahí como mucho y no se reintenta si
 * no queda tiempo para otro intento completo (lo usa la renovación del token).
 */
async function mlFetch(url: string, init: RequestInit, soloSi429 = false, limite = Infinity): Promise<Response> {
  for (let intento = 0; ; intento++) {
    let res: Response;
    const timeout = Math.max(1_000, Math.min(15_000, limite - Date.now()));
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeout) });
    } catch (e) {
      if (soloSi429 || intento >= 3) throw e;
      await dormir(espera(intento));
      continue;
    }
    const reintentable = res.status === 429 || (!soloSi429 && res.status >= 500);
    if (!reintentable || intento >= 3) return res;
    const ms = espera(intento);
    if (Date.now() + ms + MIN_INTENTO_MS > limite) return res;
    await res.body?.cancel();
    await dormir(ms);
  }
}

async function leer(res: Response): Promise<{ j: Obj | null; txt: string }> {
  const txt = await res.text();
  try {
    const j = JSON.parse(txt);
    return { j: j && typeof j === 'object' ? j : null, txt };
  } catch {
    return { j: null, txt };
  }
}

function errorDe(res: Response, j: Obj | null, txt: string): MlError {
  const codigo = String(j?.error ?? j?.code ?? `http_${res.status}`).slice(0, 80);
  const msg = String(j?.message ?? j?.error_description ?? '').slice(0, 160);
  return new MlError(res.status, codigo, `HTTP ${res.status} ${codigo}${msg ? `: ${msg}` : ''}`, txt.slice(0, 2000));
}

async function mlGet(path: string, token: string): Promise<Obj> {
  const res = await mlFetch(`${ML_API}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  const { j, txt } = await leer(res);
  if (!res.ok) throw errorDe(res, j, txt);
  return j ?? {};
}

async function rpc(admin: SupabaseClient, fn: string, args: Obj): Promise<unknown> {
  const { data, error } = await admin.rpc(fn, args);
  if (error) throw new Error(`${fn}: ${String(error.message ?? 'error').slice(0, 160)}`);
  return data;
}

// ── Ayudante de token (mismo en ml_sync) ────────────────────────────────
// El refresh token de ML es de un solo uso: renueva uno solo a la vez (lease
// en ml_tokens.renovando_hasta). Los demás esperan y vuelven a leer.
async function renovarToken(admin: SupabaseClient, limite: number): Promise<string> {
  try {
    const { data: t, error } = await admin.from('ml_tokens').select('refresh_token').eq('id', 1).maybeSingle();
    if (error || !t?.refresh_token) throw new Error('No hay refresh token guardado.');
    const enviado = String(t.refresh_token);
    const res = await mlFetch(`${ML_API}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: ML_CLIENT_ID,
        client_secret: ML_CLIENT_SECRET,
        refresh_token: enviado,
      }),
    }, true, limite);
    const { j, txt } = await leer(res);
    if (!res.ok || !j?.access_token) {
      const err = errorDe(res, j, txt);
      if (/invalid_grant/i.test(`${err.codigo} ${err.crudo}`)) {
        // Si el refresh guardado ya no es el que mandamos, otro proceso renovó
        // (o se reconectó la cuenta) en el medio: el token guardado sirve y no
        // hay que pedir reautorizar.
        const { data: ahora } = await admin
          .from('ml_tokens').select('access_token, refresh_token').eq('id', 1).maybeSingle();
        if (ahora?.access_token && ahora.refresh_token && String(ahora.refresh_token) !== enviado) {
          return String(ahora.access_token);
        }
        await admin.rpc('ml_fn_cuenta_estado', {
          p_estado: 'reautorizar',
          p_ultimo_error: 'Mercado Libre rechazó la renovación del permiso: hay que volver a conectar la cuenta.',
        });
        await admin.rpc('ml_fn_log', { p_tipo: 'token', p_ok: false, p_detalle: { error: 'invalid_grant' } });
        throw new MlError(err.status, 'reautorizar', 'Hay que volver a conectar la cuenta de Mercado Libre (invalid_grant).');
      }
      throw new Error(`No se pudo renovar el token: ${err.message}`);
    }
    // Guardar los dos tokens nuevos (libera el lease). El refresh viejo ya no
    // sirve, así que se reintenta una vez si la base falla. Solo UPDATE: si
    // el owner desconectó mientras tanto, devuelve null y no se resucita la fila.
    const args = {
      p_access_token: String(j.access_token),
      p_refresh_token: j.refresh_token ? String(j.refresh_token) : null,
      p_expires_in: Number.isFinite(Number(j.expires_in)) ? Math.floor(Number(j.expires_in)) : null,
      p_scope: j.scope ? String(j.scope) : null,
    };
    let { data: vence, error: gErr } = await admin.rpc('ml_fn_token_renovado', args);
    if (gErr) ({ data: vence, error: gErr } = await admin.rpc('ml_fn_token_renovado', args));
    if (gErr) throw new Error('Token renovado pero no se pudo guardar.');
    if (!vence) throw new MlError(401, 'sin_token', 'La cuenta de Mercado Libre se desconectó mientras se renovaba el permiso.');
    return String(j.access_token);
  } catch (e) {
    await admin.rpc('ml_fn_token_soltar_lease');
    throw e;
  }
}

async function tokenValido(admin: SupabaseClient): Promise<string> {
  let ultimo: { access_token: string; vence: number } | null = null;
  for (let i = 0; i < 5; i++) {
    const { data: t, error } = await admin
      .from('ml_tokens').select('access_token, expires_at').eq('id', 1).maybeSingle();
    if (error) throw new Error('No se pudo leer el token de Mercado Libre.');
    if (!t?.access_token) throw new MlError(401, 'sin_token', 'La cuenta de Mercado Libre no está conectada.');
    const vence = Date.parse(t.expires_at ?? '') || 0;
    ultimo = { access_token: String(t.access_token), vence };
    if (vence - Date.now() > 15 * 60_000) return ultimo.access_token;

    const t0 = Date.now();
    const { data: lease, error: lErr } = await admin.rpc('ml_fn_token_tomar_lease', { p_segundos: 30 });
    if (lErr) throw new Error('No se pudo tomar el lease del token.');
    if (lease === true) return await renovarToken(admin, t0 + RENOVAR_MAX_MS);
    await dormir(1000 + Math.floor(Math.random() * 1000));
  }
  // Otro está renovando hace rato: si el token actual todavía sirve, se usa.
  if (ultimo && ultimo.vence - Date.now() > 30_000) return ultimo.access_token;
  throw new Error('No se pudo obtener un token vigente de Mercado Libre.');
}

// ── Pedido "mínimo" (lista blanca: nada del comprador) ──────────────────
const texto = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v : null);
const numero = (v: unknown) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const idTexto = (v: unknown) => (v === null || v === undefined || !/^\d{1,20}$/.test(String(v)) ? null : String(v));

function pedidoMinimo(o: Obj): Obj {
  const items: Obj[] = Array.isArray(o?.order_items) ? o.order_items : [];
  return {
    order_id: idTexto(o?.id),
    pack_id: idTexto(o?.pack_id),
    status: texto(o?.status),
    date_created: texto(o?.date_created),
    date_closed: texto(o?.date_closed),
    last_updated: texto(o?.last_updated),
    total_amount: numero(o?.total_amount),
    paid_amount: numero(o?.paid_amount),
    currency_id: texto(o?.currency_id),
    tags: Array.isArray(o?.tags) ? o.tags.filter((t: unknown) => typeof t === 'string') : [],
    items: items.map((oi) => ({
      item_id: texto(oi?.item?.id),
      variation_id: idTexto(oi?.item?.variation_id),
      titulo: texto(oi?.item?.title),
      seller_sku: texto(oi?.item?.seller_sku),
      cantidad: numero(oi?.quantity) ?? 0,
      precio_unitario: numero(oi?.unit_price) ?? 0,
    })),
  };
}

// Fotos/títulos de los ítems que todavía no están en la caché.
async function completarFotos(admin: SupabaseClient, token: string, ids: string[]): Promise<void> {
  if (!ids.length) return;
  const { data: hay } = await admin.from('ml_items_cache').select('item_id, thumbnail').in('item_id', ids);
  const conFoto = new Set((hay ?? []).filter((r: Obj) => r.thumbnail).map((r: Obj) => r.item_id));
  const faltan = ids.filter((id) => !conFoto.has(id)).slice(0, 20);
  if (!faltan.length) return;
  const j = await mlGet(`/items/bulk?ids=${faltan.map(encodeURIComponent).join(',')}`, token);
  const lista: Obj[] = Array.isArray(j) ? j : Array.isArray(j?.results) ? j.results : [];
  const filas = lista
    .filter((r) => Number(r?.code ?? r?.status_code ?? 200) === 200 && r?.body?.id)
    .map((r) => ({
      item_id: String(r.body.id),
      titulo: texto(r.body.title),
      thumbnail: texto(r.body.secure_thumbnail ?? r.body.thumbnail)?.replace(/^http:\/\//i, 'https://') ?? null,
      permalink: texto(r.body.permalink),
    }));
  if (filas.length) await rpc(admin, 'ml_fn_upsert_items_cache', { p_items: filas });
}

async function procesar(admin: SupabaseClient, notifId: number, orderId: string): Promise<void> {
  try {
    const token = await tokenValido(admin);
    const orden = await mlGet(`/orders/${orderId}`, token);
    const pedido = pedidoMinimo(orden);
    if (pedido.order_id !== orderId) throw new Error('El pedido devuelto no coincide con el aviso.');
    const r = (await rpc(admin, 'ml_fn_upsert_pedidos', { p_pedidos: [pedido] })) as Obj | null;
    if (r?.errores) throw new Error(`upsert: ${String(r.ultimo_error ?? 'error').slice(0, 160)}`);
    await rpc(admin, 'ml_fn_notif_procesada', { p_id: notifId, p_error: null });
    try {
      const ids = [...new Set((pedido.items as Obj[]).map((i) => i.item_id).filter(Boolean))] as string[];
      await completarFotos(admin, token, ids);
    } catch (e) {
      console.warn('ml_webhook fotos:', e instanceof Error ? e.message.slice(0, 160) : 'error');
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message.slice(0, 300) : 'error';
    await admin.rpc('ml_fn_notif_procesada', { p_id: notifId, p_error: msg });
  }
}

// Ids de ML como texto exacto, leídos del JSON crudo (un número de 16+
// dígitos pierde precisión en JS).
function idCrudo(raw: string, campo: string): string | null {
  const m = raw.match(new RegExp(`"${campo}"\\s*:\\s*"?(\\d{1,20})"?`));
  return m ? m[1] : null;
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('Método no permitido.', { status: 405, headers: { Allow: 'POST' } });

  let raw = '';
  let body: Obj | null = null;
  try {
    raw = await req.text();
    if (raw.length > 20_000) return ok();
    body = JSON.parse(raw);
  } catch {
    return ok();
  }
  if (!body || typeof body !== 'object' || !SUPABASE_URL || !SERVICE_ROLE || !ML_CLIENT_ID) return ok();

  const appId = idCrudo(raw, 'application_id');
  const userId = idCrudo(raw, 'user_id');
  const resource = typeof body.resource === 'string' ? body.resource.trim() : '';
  const orden = resource.match(/^\/orders\/(\d{1,20})$/);
  if (body.topic !== 'orders_v2' || appId !== ML_CLIENT_ID || !userId || !orden) return ok();

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: id, error } = await admin.rpc('ml_fn_notif_registrar', {
    p_notif: {
      _id: typeof body._id === 'string' ? body._id : body._id != null ? String(body._id) : null,
      topic: body.topic,
      resource,
      user_id: userId,
      application_id: appId,
      attempts: numero(body.attempts),
    },
  });
  if (error) {
    console.error('ml_webhook: no se pudo registrar el aviso', error.code ?? '');
    return new Response('error', { status: 500 });
  }
  // null = repetido, de otra cuenta o cuenta 'desconectada' / 'reautorizar'
  // ('error' se acepta: es un fallo pasajero de la última sync).
  if (id === null || id === undefined) return ok();

  enSegundoPlano(procesar(admin, Number(id), orden[1]));
  return ok();
});
