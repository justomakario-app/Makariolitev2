/**
 * Edge Function: ml_oauth  ·  v1  (Mercado Libre Live, migración 0179)
 *
 * Conecta la cuenta de Mercado Libre de la empresa (OAuth 2.0 + PKCE S256).
 * Desplegar con verify_jwt = false (`--no-verify-jwt`): la vuelta desde
 * Mercado Libre llega sin sesión, así que el JWT se valida a mano en "start".
 *
 * ─── Dos caminos ─────────────────────────────────────────────────────────
 *   A. POST { action: 'start' }  (botón "Conectar Mercado Libre")
 *      Con el JWT del usuario. Solo owner/admin activos. Genera state y
 *      code_verifier, los guarda en ml_oauth_state (10 min, un solo uso) y
 *      devuelve { url } para mandar al usuario a autorizar.
 *
 *   B. GET ?code=…&state=…  (vuelta desde Mercado Libre)
 *      Entra por https://justomakario.lat/ml/callback (nginx lo reenvía acá).
 *      Consume el state, canjea el código, chequea quién autorizó, busca el
 *      anunciante de Product Ads, guarda tokens y deja la cuenta en 'ok'.
 *      Siempre termina en un 302 a APP_URL:
 *        /?ml=conectado · /?ml=cancelado · /?ml=error&motivo=<codigo>
 *      con motivo = state_invalido | colaborador | canje_fallido | sin_config.
 *
 * Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY (ya están),
 *      ML_CLIENT_ID, ML_CLIENT_SECRET, ML_REDIRECT_URI, APP_URL.
 *
 * Nunca se loguean ni se devuelven tokens, code, code_verifier ni el secret.
 */
import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const ML_API = 'https://api.mercadolibre.com';
const ML_AUTH = 'https://auth.mercadolibre.com.ar/authorization';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
const ML_CLIENT_ID = (Deno.env.get('ML_CLIENT_ID') ?? '').trim();
const ML_CLIENT_SECRET = (Deno.env.get('ML_CLIENT_SECRET') ?? '').trim();
const ML_REDIRECT_URI = (Deno.env.get('ML_REDIRECT_URI') ?? '').trim() || 'https://justomakario.lat/ml/callback';
const APP_URL = ((Deno.env.get('APP_URL') ?? '').trim() || 'https://justomakario.lat').replace(/\/+$/, '');

// deno-lint-ignore no-explicit-any
type Obj = Record<string, any>;

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function redirigir(query: string): Response {
  return new Response(null, {
    status: 302,
    headers: { Location: `${APP_URL}/?${query}`, 'Cache-Control': 'no-store' },
  });
}

const redirigirError = (motivo: string) => redirigir(`ml=error&motivo=${encodeURIComponent(motivo)}`);

function hayConfig(): boolean {
  return Boolean(SUPABASE_URL && SERVICE_ROLE && ANON_KEY && ML_CLIENT_ID && ML_CLIENT_SECRET);
}

function adminClient(): SupabaseClient {
  return createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { persistSession: false, autoRefreshToken: false } });
}

// ── PKCE ────────────────────────────────────────────────────────────────
function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const aleatorio = (n: number) => b64url(crypto.getRandomValues(new Uint8Array(n)));
async function s256(v: string): Promise<string> {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v));
  return b64url(new Uint8Array(h));
}

// ── HTTP contra Mercado Libre ───────────────────────────────────────────
const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));
const espera = (intento: number) => 500 * 2 ** intento + Math.floor(Math.random() * 400);

class MlError extends Error {
  constructor(public status: number, public codigo: string, mensaje: string, public crudo = '') {
    super(mensaje);
  }
}

/**
 * fetch con reintento (429 / 5xx / red): espera exponencial + jitter, máx 3.
 * soloSi429 = para /oauth/token: el code y el refresh son de un solo uso, así
 * que solo se reintenta si ML dijo 429 (no llegó a procesar el pedido).
 */
async function mlFetch(url: string, init: RequestInit, soloSi429 = false): Promise<Response> {
  for (let intento = 0; ; intento++) {
    let res: Response;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      if (soloSi429 || intento >= 3) throw e;
      await dormir(espera(intento));
      continue;
    }
    const reintentable = res.status === 429 || (!soloSi429 && res.status >= 500);
    if (!reintentable || intento >= 3) return res;
    await res.body?.cancel();
    await dormir(espera(intento));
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

async function mlGet(path: string, token: string, extra: Record<string, string> = {}): Promise<Obj> {
  const res = await mlFetch(`${ML_API}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...extra },
  });
  const { j, txt } = await leer(res);
  if (!res.ok) throw errorDe(res, j, txt);
  return j ?? {};
}

const esColaborador = (e: unknown) =>
  e instanceof MlError && /invalid_operator_user_id/i.test(`${e.codigo} ${e.crudo}`);

// ── A. start ────────────────────────────────────────────────────────────
async function iniciar(req: Request): Promise<Response> {
  if (!hayConfig()) return jsonRes({ error: 'sin_config' }, 500);

  const authHeader = req.headers.get('Authorization') ?? '';
  if (!authHeader.startsWith('Bearer ')) return jsonRes({ error: 'Falta la sesión.' }, 401);

  let body: Obj = {};
  try {
    body = await req.json();
  } catch {
    // body vacío o roto: lo resuelve el chequeo de action
  }
  if (body?.action !== 'start') return jsonRes({ error: 'Acción inválida.' }, 400);

  const userClient = createClient(SUPABASE_URL, ANON_KEY, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: { user }, error: userErr } = await userClient.auth.getUser();
  if (userErr || !user) return jsonRes({ error: 'Tu sesión expiró.' }, 401);

  const admin = adminClient();
  const { data: profile } = await admin.from('profiles').select('role, active').eq('id', user.id).single();
  if (!profile || profile.active === false || !['owner', 'admin'].includes(profile.role)) {
    return jsonRes({ error: 'Solo owner/admin pueden conectar Mercado Libre.' }, 403);
  }

  const state = aleatorio(32);
  const verifier = aleatorio(64);
  const challenge = await s256(verifier);

  const { error } = await admin.rpc('ml_fn_oauth_state_crear', {
    p_state: state,
    p_code_verifier: verifier,
    p_created_by: user.id,
  });
  if (error) {
    console.error('ml_oauth start: no se pudo guardar el state', error.code ?? '');
    return jsonRes({ error: 'No se pudo iniciar la conexión. Probá de nuevo.' }, 500);
  }

  const qs = new URLSearchParams({
    response_type: 'code',
    client_id: ML_CLIENT_ID,
    redirect_uri: ML_REDIRECT_URI,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  return jsonRes({ url: `${ML_AUTH}?${qs.toString()}` });
}

// ── B. callback ─────────────────────────────────────────────────────────
async function buscarAnunciante(token: string): Promise<{ id: number | null; aviso: string | null }> {
  try {
    const j = await mlGet('/advertising/advertisers?product_id=PADS', token, { 'Api-Version': '1' });
    const lista: Obj[] = Array.isArray(j?.advertisers) ? j.advertisers : Array.isArray(j?.results) ? j.results : [];
    const mla = lista.find((a) => String(a?.site_id ?? '').toUpperCase() === 'MLA');
    const id = Number(mla?.advertiser_id ?? mla?.id);
    return { id: Number.isFinite(id) && id > 0 ? id : null, aviso: null };
  } catch (e) {
    if (e instanceof MlError && (e.status === 403 || /PA_UNAUTHORIZED/i.test(`${e.codigo} ${e.crudo}`))) {
      return { id: null, aviso: 'La app de Mercado Libre no tiene permiso de Publicidad (Product Ads).' };
    }
    if (e instanceof MlError && e.status === 404) return { id: null, aviso: null };
    return { id: null, aviso: 'No se pudo consultar la cuenta de Publicidad; se reintenta en la próxima sincronización.' };
  }
}

async function volver(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (url.searchParams.get('error')) return redirigir('ml=cancelado');
  if (!hayConfig()) return redirigirError('sin_config');

  const code = url.searchParams.get('code') ?? '';
  const state = url.searchParams.get('state') ?? '';
  if (!code || !state || state.length > 200) return redirigirError('state_invalido');

  const admin = adminClient();
  const log = (ok: boolean, detalle: Obj) =>
    admin.rpc('ml_fn_log', { p_tipo: 'oauth', p_ok: ok, p_detalle: detalle }).then(() => undefined, () => undefined);

  const { data: st, error: stErr } = await admin.rpc('ml_fn_oauth_state_consumir', { p_state: state });
  if (stErr || !st?.code_verifier) {
    await log(false, { motivo: 'state_invalido' });
    return redirigirError('state_invalido');
  }

  try {
    // 1) Canje del código (un solo uso: sin reintentos salvo 429).
    const res = await mlFetch(`${ML_API}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: ML_CLIENT_ID,
        client_secret: ML_CLIENT_SECRET,
        code,
        redirect_uri: ML_REDIRECT_URI,
        code_verifier: String(st.code_verifier),
      }),
    }, true);
    const { j: tok, txt } = await leer(res);
    if (!res.ok || !tok?.access_token) {
      const err = errorDe(res, tok, txt);
      const motivo = esColaborador(err) ? 'colaborador' : 'canje_fallido';
      await log(false, { motivo, http: res.status, codigo: err.codigo });
      return redirigirError(motivo);
    }
    const accessToken = String(tok.access_token);

    // 2) Quién autorizó. Si es un colaborador, no se guarda nada.
    let yo: Obj = {};
    try {
      yo = await mlGet('/users/me', accessToken);
    } catch (e) {
      if (esColaborador(e)) {
        await log(false, { motivo: 'colaborador' });
        return redirigirError('colaborador');
      }
      // Sin /users/me igual alcanza con el user_id del canje.
    }
    const mlUserId = Number(yo?.id ?? tok.user_id);
    if (!Number.isFinite(mlUserId) || mlUserId <= 0) {
      await log(false, { motivo: 'canje_fallido', detalle: 'sin user_id' });
      return redirigirError('canje_fallido');
    }

    // Sin refresh_token (falta offline_access en la app de ML) la conexión
    // moriría a las ~6 h sin poder renovarse: no se guarda nada.
    if (!tok.refresh_token) {
      await log(false, { motivo: 'sin_config', detalle: 'sin refresh_token (offline_access)' });
      return redirigirError('sin_config');
    }

    // 3) Anunciante de Product Ads (si falla, la cuenta queda igual, sin publicidad).
    const anunciante = await buscarAnunciante(accessToken);

    // 4) Guardar tokens y dejar la cuenta en 'ok'.
    const { error: tErr } = await admin.rpc('ml_fn_token_guardar', {
      p_access_token: accessToken,
      p_refresh_token: tok.refresh_token ? String(tok.refresh_token) : null,
      p_expires_in: Number.isFinite(Number(tok.expires_in)) ? Math.floor(Number(tok.expires_in)) : null,
      p_scope: tok.scope ? String(tok.scope) : null,
    });
    if (tErr) throw new Error('no se pudieron guardar los tokens');

    const { error: cErr } = await admin.rpc('ml_fn_cuenta_conectar', {
      p_ml_user_id: mlUserId,
      p_nickname: yo?.nickname ? String(yo.nickname) : null,
      p_site_id: yo?.site_id ? String(yo.site_id) : null,
      p_advertiser_id: anunciante.id,
      p_ultimo_error: anunciante.aviso,
    });
    if (cErr) throw new Error('no se pudo actualizar ml_cuenta');

    await log(true, { ml_user_id: mlUserId, publicidad: anunciante.id !== null, con_refresh: Boolean(tok.refresh_token) });
    return redirigir('ml=conectado');
  } catch (e) {
    const msg = e instanceof Error ? e.message.slice(0, 200) : 'error';
    console.error('ml_oauth callback:', msg);
    await log(false, { motivo: 'canje_fallido', error: msg });
    return redirigirError('canje_fallido');
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  try {
    if (req.method === 'GET') return await volver(req);
    if (req.method === 'POST') return await iniciar(req);
    return jsonRes({ error: 'Método no permitido.' }, 405);
  } catch (e) {
    console.error('ml_oauth:', e instanceof Error ? e.message.slice(0, 200) : 'error');
    return req.method === 'GET' ? redirigirError('canje_fallido') : jsonRes({ error: 'Error inesperado.' }, 500);
  }
});
