/**
 * Edge Function: ml_sync  ·  v1  (Mercado Libre Live, migración 0179)
 *
 * Red de seguridad + publicidad. La pantalla la llama al abrir, cada 15 min
 * (pestaña visible) y con el botón "Actualizar" ({ forzar: true }).
 * Desplegar con verify_jwt = true. Solo owner/admin activos. Con CORS.
 *
 * body: { forzar?: boolean }
 *
 * ml_fn_sync_reclamar decide si corre (advisory lock, así dos pestañas no
 * sincronizan a la vez): no corre si la cuenta no está conectada, si hay otra
 * corriendo o si la última empezó hace < 10 min (< 1 min con forzar).
 * En ese caso devuelve { ok, omitida: true, motivo, estado, ultima_sync_at }.
 *
 * Pasos (si uno falla, sigue con los demás y queda en ultimo_error / ml_sync_log):
 *   1. token vigente (lease de renovación, igual que ml_webhook)
 *   2. /orders/search con date_closed desde ayer 00:00 (hora Argentina), 50 por
 *      página, tope 20 páginas → ml_fn_upsert_pedidos
 *   3. /missed_feeds de orders_v2 → vuelve a pedir esos pedidos → upsert
 *   4. Product Ads de HOY (grupos → anuncios) → ml_fn_upsert_ads
 *   5. fotos/títulos faltantes con /items/bulk (lotes de 20) → ml_items_cache
 *   6. ml_fn_sync_fin: marcas de la cuenta + log
 *
 * Devuelve { ok, omitida: false, pedidos, ads, errores }.
 * Del comprador no se guarda nada: cada pedido pasa por una lista blanca.
 * Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY,
 *      ML_CLIENT_ID, ML_CLIENT_SECRET.
 */
import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const ML_API = 'https://api.mercadolibre.com';
const TZ = 'America/Argentina/Buenos_Aires';
const METRICAS = 'clicks,prints,cost,direct_amount,indirect_amount,total_amount,direct_units_quantity,indirect_units_quantity,units_quantity';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
const ML_CLIENT_ID = (Deno.env.get('ML_CLIENT_ID') ?? '').trim();
const ML_CLIENT_SECRET = (Deno.env.get('ML_CLIENT_SECRET') ?? '').trim();

// Margen para no pasarse del tiempo máximo de una Edge Function.
const PRESUPUESTO_MS = 110_000;

// deno-lint-ignore no-explicit-any
type Obj = Record<string, any>;

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

// ── Fechas en hora Argentina ────────────────────────────────────────────
const fmtAR = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset',
});

function partesAR(d: Date): { fecha: string; hora: string; off: string } {
  const p: Record<string, string> = {};
  for (const x of fmtAR.formatToParts(d)) p[x.type] = x.value;
  // 'GMT-03:00' → '-03:00' ('GMT' a secas = UTC)
  const off = (p.timeZoneName ?? '').replace('GMT', '') || '+00:00';
  return { fecha: `${p.year}-${p.month}-${p.day}`, hora: `${p.hour}:${p.minute}:${p.second}`, off };
}
// /orders/search descarta minutos, segundos y milisegundos de los filtros de
// fecha: el "hasta" es el comienzo de la hora SIGUIENTE, así entra la hora en curso.
function inicioHoraSiguienteAR(): string {
  const p = partesAR(new Date(Date.now() + 3_600_000));
  return `${p.fecha}T${p.hora.slice(0, 2)}:00:00.000${p.off}`;
}
const hoyAR = () => partesAR(new Date()).fecha;
function inicioAyerAR(): string {
  const hoy = partesAR(new Date());
  const p = partesAR(new Date(Date.parse(`${hoy.fecha}T12:00:00${hoy.off}`) - 86_400_000));
  return `${p.fecha}T00:00:00.000${p.off}`;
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
  const m = String(j?.message ?? j?.error_description ?? '').slice(0, 160);
  return new MlError(res.status, codigo, `HTTP ${res.status} ${codigo}${m ? `: ${m}` : ''}`, txt.slice(0, 2000));
}

// deno-lint-ignore no-explicit-any
async function mlGet(path: string, token: string, extra: Record<string, string> = {}): Promise<any> {
  const res = await mlFetch(`${ML_API}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...extra },
  });
  const { j, txt } = await leer(res);
  if (!res.ok) throw errorDe(res, j, txt);
  return j ?? {};
}

const sinPermisoAds = (e: unknown) =>
  e instanceof MlError && (e.status === 403 || /PA_UNAUTHORIZED/i.test(`${e.codigo} ${e.crudo}`));

async function rpc(admin: SupabaseClient, fn: string, args: Obj): Promise<unknown> {
  const { data, error } = await admin.rpc(fn, args);
  if (error) throw new Error(`${fn}: ${String(error.message ?? 'error').slice(0, 160)}`);
  return data;
}

/** Corre fn sobre xs con n en paralelo. fn no debería tirar. */
async function enParalelo<T, R>(xs: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(xs.length);
  let i = 0;
  const trabajador = async () => {
    while (i < xs.length) {
      const k = i++;
      out[k] = await fn(xs[k]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, xs.length) }, trabajador));
  return out;
}

const lotes = <T>(xs: T[], n: number): T[][] =>
  Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

// ── Ayudante de token (mismo en ml_webhook) ─────────────────────────────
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

async function guardarPedidos(admin: SupabaseClient, pedidos: Obj[]): Promise<{ errores: number; ultimo: string | null }> {
  let errores = 0;
  let ultimo: string | null = null;
  for (const lote of lotes(pedidos.filter((p) => p.order_id), 50)) {
    const r = (await rpc(admin, 'ml_fn_upsert_pedidos', { p_pedidos: lote })) as Obj | null;
    errores += Number(r?.errores ?? 0);
    if (r?.ultimo_error) ultimo = String(r.ultimo_error);
  }
  return { errores, ultimo };
}

// ── Paso 2: pedidos de ayer y hoy ───────────────────────────────────────
async function reconciliarPedidos(
  admin: SupabaseClient, token: string, mlUserId: string, quedaTiempo: () => boolean,
): Promise<{ n: number; vistos: Set<string>; truncado: boolean; errores: number; ultimo: string | null }> {
  const desde = inicioAyerAR();
  const hasta = inicioHoraSiguienteAR();
  const vistos = new Set<string>();
  let n = 0, errores = 0, offset = 0, total = Infinity, pagina = 0;
  let ultimo: string | null = null;

  while (pagina < 20 && offset < total) {
    if (!quedaTiempo()) break;
    const qs = new URLSearchParams({
      seller: mlUserId,
      'order.date_closed.from': desde,
      'order.date_closed.to': hasta,
      sort: 'date_desc',
      offset: String(offset),
      limit: '50',
    });
    const j = await mlGet(`/orders/search?${qs.toString()}`, token);
    const res: Obj[] = Array.isArray(j?.results) ? j.results : [];
    const t = Number(j?.paging?.total);
    total = Number.isFinite(t) ? t : Infinity;

    const pedidos = res.map(pedidoMinimo).filter((p) => p.order_id);
    pedidos.forEach((p) => vistos.add(p.order_id));
    const g = await guardarPedidos(admin, pedidos);
    errores += g.errores;
    if (g.ultimo) ultimo = g.ultimo;
    n += pedidos.length;

    if (res.length < 50) break;
    offset += 50;
    pagina++;
  }
  const truncado = Number.isFinite(total) && offset < total && pagina >= 20;
  return { n, vistos, truncado, errores, ultimo };
}

// ── Paso 3: notificaciones perdidas ─────────────────────────────────────
async function recuperarPerdidas(
  admin: SupabaseClient, token: string, mlUserId: string, vistos: Set<string>, quedaTiempo: () => boolean,
): Promise<{ n: number; fallidos: number }> {
  const pendientes = new Set<string>();
  for (let pagina = 0, offset = 0; pagina < 4 && quedaTiempo(); pagina++, offset += 50) {
    const qs = new URLSearchParams({ app_id: ML_CLIENT_ID, topic: 'orders_v2', offset: String(offset), limit: '50' });
    const j = await mlGet(`/missed_feeds?${qs.toString()}`, token);
    const mensajes: Obj[] = Array.isArray(j?.messages) ? j.messages : Array.isArray(j?.results) ? j.results : Array.isArray(j) ? j : [];
    for (const m of mensajes) {
      const r = String(m?.resource ?? '').trim().match(/^\/orders\/(\d{1,20})$/);
      if (!r) continue;
      if (m?.user_id != null && String(m.user_id) !== mlUserId) continue;
      if (!vistos.has(r[1])) pendientes.add(r[1]);
    }
    if (mensajes.length < 50) break;
  }

  const ids = [...pendientes].slice(0, 100);
  let fallidos = 0;
  const pedidos = await enParalelo(ids, 4, async (id) => {
    if (!quedaTiempo()) return null;
    try {
      const p = pedidoMinimo(await mlGet(`/orders/${id}`, token));
      return p.order_id === id ? p : null;
    } catch {
      fallidos++;
      return null;
    }
  });
  const buenos = pedidos.filter((p): p is Obj => p !== null);
  const g = await guardarPedidos(admin, buenos);
  return { n: buenos.length, fallidos: fallidos + g.errores };
}

// ── Paso 4: Product Ads de hoy ──────────────────────────────────────────
function met(m: Obj | null | undefined, k: string): number {
  if (!m) return 0;
  const n = Number(m[k] ?? m[k.toUpperCase()]);
  return Number.isFinite(n) ? n : 0;
}
const metricasDe = (x: Obj) => (x?.metrics ?? x?.METRICS ?? null) as Obj | null;
function filaAds(ad: Obj): Obj | null {
  const m = metricasDe(ad) ?? ad;
  const fila = {
    item_id: texto(ad?.item_id ?? ad?.ITEM_ID),
    titulo: texto(ad?.title),
    thumbnail: texto(ad?.thumbnail)?.replace(/^http:\/\//i, 'https://') ?? null,
    permalink: texto(ad?.permalink),
    impresiones: met(m, 'prints'),
    clics: met(m, 'clicks'),
    costo: met(m, 'cost'),
    venta_directa: met(m, 'direct_amount'),
    venta_indirecta: met(m, 'indirect_amount'),
    venta_total: met(m, 'total_amount'),
    unidades_directas: met(m, 'direct_units_quantity'),
    unidades_indirectas: met(m, 'indirect_units_quantity'),
    unidades_total: met(m, 'units_quantity'),
  };
  if (!fila.item_id) return null;
  const algo = fila.impresiones || fila.clics || fila.costo || fila.venta_directa ||
    fila.venta_indirecta || fila.venta_total || fila.unidades_total;
  return algo ? fila : null;
}

/** Trae todas las páginas, pero solo pagina si `paging` dice que hay más. */
async function todasLasPaginas(base: string, token: string, quedaTiempo: () => boolean, maxPaginas = 10): Promise<Obj[]> {
  const out: Obj[] = [];
  let j = await mlGet(base, token, { 'api-version': '2' });
  for (let pagina = 1; ; pagina++) {
    const res: Obj[] = Array.isArray(j?.results) ? j.results : [];
    out.push(...res);
    const total = Number(j?.paging?.total);
    const limit = Number(j?.paging?.limit) || 50;
    if (!res.length || !Number.isFinite(total) || out.length >= total || pagina >= maxPaginas || !quedaTiempo()) break;
    const sep = base.includes('?') ? '&' : '?';
    j = await mlGet(`${base}${sep}offset=${out.length}&limit=${limit}`, token, { 'api-version': '2' });
  }
  return out;
}

async function buscarAnunciante(token: string): Promise<number | null> {
  const j = await mlGet('/advertising/advertisers?product_id=PADS', token, { 'Api-Version': '1' });
  const lista: Obj[] = Array.isArray(j?.advertisers) ? j.advertisers : Array.isArray(j?.results) ? j.results : [];
  const mla = lista.find((a) => String(a?.site_id ?? '').toUpperCase() === 'MLA');
  const id = Number(mla?.advertiser_id ?? mla?.id);
  return Number.isFinite(id) && id > 0 ? id : null;
}

async function sincronizarAds(
  admin: SupabaseClient, token: string, advertiserId: number | null, quedaTiempo: () => boolean,
): Promise<{ ok: boolean; n: number; error: string | null }> {
  let adv = advertiserId;
  try {
    if (!adv) {
      try {
        adv = await buscarAnunciante(token);
      } catch (e) {
        if (e instanceof MlError && e.status === 404) adv = null;
        else throw e;
      }
      if (!adv) return { ok: false, n: 0, error: null }; // sin cuenta de publicidad: no es un error
      await rpc(admin, 'ml_fn_cuenta_anunciante', { p_advertiser_id: adv });
    }

    const hoy = hoyAR();
    const fechas = `date_from=${hoy}&date_to=${hoy}&metrics=${METRICAS}`;
    const grupos = await todasLasPaginas(
      `/advertising/MLA/advertisers/${adv}/product_ads/ad_groups/search?${fechas}`, token, quedaTiempo);

    // Grupos con métricas todas en cero: no tienen anuncios con datos hoy.
    const activos = grupos.filter((g) => {
      const m = metricasDe(g);
      if (!m) return true;
      return ['prints', 'clicks', 'cost', 'direct_amount', 'indirect_amount', 'total_amount', 'units_quantity']
        .some((k) => met(m, k) !== 0);
    }).slice(0, 200);

    let fallidos = 0;
    let ultimoFallo = '';
    const porGrupo = await enParalelo(activos, 3, async (g) => {
      const gid = String(g?.id ?? g?.ad_group_id ?? '');
      if (!/^\d{1,20}$/.test(gid) || !quedaTiempo()) return [] as Obj[];
      try {
        const ads = await todasLasPaginas(`/advertising/MLA/product_ads/ad_groups/${gid}/ads?${fechas}`, token, quedaTiempo);
        return ads.map(filaAds).filter((f): f is Obj => f !== null);
      } catch (e) {
        fallidos++;
        ultimoFallo = msg(e);
        return [] as Obj[];
      }
    });
    const filas = porGrupo.flat();
    const n = filas.length ? Number(await rpc(admin, 'ml_fn_upsert_ads', { p_fecha: hoy, p_ads: filas })) || 0 : 0;
    if (fallidos) return { ok: false, n, error: `publicidad: ${fallidos} grupo(s) sin datos (${ultimoFallo})` };
    return { ok: true, n, error: null };
  } catch (e) {
    if (sinPermisoAds(e)) {
      return { ok: false, n: 0, error: 'La app de Mercado Libre no tiene permiso de Publicidad (Product Ads).' };
    }
    return { ok: false, n: 0, error: `publicidad: ${msg(e)}` };
  }
}

// ── Paso 5: fotos y títulos ─────────────────────────────────────────────
async function completarFotos(admin: SupabaseClient, token: string, quedaTiempo: () => boolean): Promise<number> {
  const ids = ((await rpc(admin, 'ml_fn_items_sin_cache', { p_desde: inicioAyerAR(), p_limite: 200 })) ?? []) as string[];
  if (!ids.length) return 0;
  const porLote = await enParalelo(lotes(ids, 20), 3, async (lote) => {
    if (!quedaTiempo()) return [] as Obj[];
    try {
      const j = await mlGet(`/items/bulk?ids=${lote.map(encodeURIComponent).join(',')}`, token);
      const lista: Obj[] = Array.isArray(j) ? j : Array.isArray(j?.results) ? j.results : [];
      return lista
        .filter((r) => Number(r?.code ?? r?.status_code ?? 200) === 200 && r?.body?.id)
        .map((r) => ({
          item_id: String(r.body.id),
          titulo: texto(r.body.title),
          thumbnail: texto(r.body.secure_thumbnail ?? r.body.thumbnail)?.replace(/^http:\/\//i, 'https://') ?? null,
          permalink: texto(r.body.permalink),
        }));
    } catch {
      return [] as Obj[];
    }
  });
  const filas = porLote.flat();
  if (!filas.length) return 0;
  return Number(await rpc(admin, 'ml_fn_upsert_items_cache', { p_items: filas })) || 0;
}

// ── Sync completa ───────────────────────────────────────────────────────
async function sincronizar(admin: SupabaseClient, claim: Obj): Promise<Obj> {
  const inicio = Date.now();
  const quedaTiempo = () => Date.now() - inicio < PRESUPUESTO_MS;
  const mlUserId = String(claim.ml_user_id);
  const advertiserId = Number(claim.advertiser_id) > 0 ? Number(claim.advertiser_id) : null;

  const errores: string[] = [];
  const detalle: Obj = {};
  let pedidosOk = false, adsOk = false, nPedidos = 0, nAds = 0;

  try {
    let token: string | null = null;
    try {
      token = await tokenValido(admin);
    } catch (e) {
      errores.push(`token: ${msg(e)}`);
    }

    if (token) {
      // 2) pedidos de ayer y hoy
      let vistos = new Set<string>();
      try {
        const r = await reconciliarPedidos(admin, token, mlUserId, quedaTiempo);
        vistos = r.vistos;
        nPedidos += r.n;
        detalle.pedidos_busqueda = r.n;
        if (r.truncado) detalle.truncado = true;
        if (r.errores) errores.push(`pedidos: ${r.errores} sin guardar (${r.ultimo ?? 'error'})`);
        pedidosOk = r.errores === 0;
      } catch (e) {
        errores.push(`pedidos: ${msg(e)}`);
      }

      // 3) notificaciones perdidas
      try {
        if (!quedaTiempo()) throw new Error('sin tiempo');
        const r = await recuperarPerdidas(admin, token, mlUserId, vistos, quedaTiempo);
        nPedidos += r.n;
        detalle.pedidos_perdidos = r.n;
        if (r.fallidos) errores.push(`missed_feeds: ${r.fallidos} pedido(s) sin recuperar`);
      } catch (e) {
        errores.push(`missed_feeds: ${msg(e)}`);
      }

      // 4) publicidad de hoy
      if (quedaTiempo()) {
        const r = await sincronizarAds(admin, token, advertiserId, quedaTiempo);
        adsOk = r.ok;
        nAds = r.n;
        detalle.ads = r.n;
        if (r.error) errores.push(r.error);
      } else {
        errores.push('publicidad: sin tiempo');
      }

      // 5) fotos y títulos
      try {
        if (quedaTiempo()) detalle.fotos = await completarFotos(admin, token, quedaTiempo);
      } catch (e) {
        errores.push(`fotos: ${msg(e)}`);
      }
    }
  } finally {
    detalle.ms = Date.now() - inicio;
    if (errores.length) detalle.errores = errores;
    const { error } = await admin.rpc('ml_fn_sync_fin', {
      p_log_id: claim.log_id,
      p_pedidos_ok: pedidosOk,
      p_ads_ok: adsOk,
      p_error: errores.length ? errores.join(' | ').slice(0, 500) : null,
      p_detalle: detalle,
    });
    if (error) console.error('ml_sync: no se pudo cerrar el log', error.code ?? '');
  }

  return { ok: pedidosOk, omitida: false, pedidos: nPedidos, ads: nAds, errores };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return jsonRes({ ok: false, error: 'Método no permitido.' }, 405);

  try {
    if (!SUPABASE_URL || !SERVICE_ROLE || !ANON_KEY || !ML_CLIENT_ID || !ML_CLIENT_SECRET) {
      return jsonRes({ ok: false, error: 'sin_config' }, 500);
    }

    const authHeader = req.headers.get('Authorization') ?? '';
    if (!authHeader.startsWith('Bearer ')) return jsonRes({ ok: false, error: 'Falta la sesión.' }, 401);

    const userClient = createClient(SUPABASE_URL, ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: { user }, error: userErr } = await userClient.auth.getUser();
    if (userErr || !user) return jsonRes({ ok: false, error: 'Tu sesión expiró.' }, 401);

    const admin = createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: profile } = await admin.from('profiles').select('role, active').eq('id', user.id).single();
    if (!profile || profile.active === false || !['owner', 'admin'].includes(profile.role)) {
      return jsonRes({ ok: false, error: 'Solo owner/admin.' }, 403);
    }

    let body: Obj = {};
    try {
      body = await req.json();
    } catch {
      // body vacío: forzar = false
    }
    const forzar = body?.forzar === true;

    const claim = (await rpc(admin, 'ml_fn_sync_reclamar', { p_forzar: forzar })) as Obj;
    if (!claim?.reclamada) {
      const conectada = !['desconectada', 'reautorizar'].includes(String(claim?.motivo));
      return jsonRes({
        ok: conectada,
        omitida: true,
        motivo: claim?.motivo ?? null,
        estado: claim?.estado ?? null,
        ultima_sync_at: claim?.ultima_sync_at ?? null,
      });
    }

    return jsonRes(await sincronizar(admin, claim));
  } catch (e) {
    console.error('ml_sync:', msg(e));
    return jsonRes({ ok: false, error: 'No se pudo sincronizar con Mercado Libre.' }, 500);
  }
});
