-- ════════════════════════════════════════════════════════════════════
-- 0179 — Mercado Libre Live: ventas de hoy de la cuenta de ML, casi en vivo
-- ════════════════════════════════════════════════════════════════════
-- Backend del módulo "Mercado Libre Live" (spec: docs/mercado-libre-live.md,
-- secciones 2 a 4). Todo vive en Supabase: las Edge Functions ml_oauth,
-- ml_webhook y ml_sync escriben acá, y la pantalla lee con ml_live_dia.
--
-- Qué agrega:
--   · ml_cuenta          fila única con el estado de la conexión (la ve owner/admin).
--   · ml_tokens          SECRETA. access/refresh token + lease de renovación.
--   · ml_oauth_state     SECRETA. state + code_verifier (PKCE) del "Conectar".
--   · ml_notificaciones  interna. Avisos orders_v2 que llegaron al webhook.
--   · ml_ventas          pedidos (sin datos del comprador). Va por Realtime.
--   · ml_venta_items     líneas de cada pedido.
--   · ml_items_cache     título / foto / link de cada publicación.
--   · ml_ads_dia         métricas de Product Ads por día y publicación.
--   · ml_sync_log        interna. Bitácora de sync / oauth / desconexión.
--
-- RPC públicas (authenticated): ml_live_dia(jsonb) y ml_live_desconectar().
-- Funciones ml_fn_*: SOLO service_role (las llaman las Edge Functions).
--
-- Ojo: este módulo NO escribe en public.orders (esa alimenta producción).
-- Los datos personales del comprador no se guardan: las Edge Functions arman
-- un pedido "mínimo" con lista blanca de campos antes de mandarlo acá.
--
-- Depende de: 0001 (profiles, role_enum), 0002 (is_owner_or_admin),
--             0010 (publicación supabase_realtime).
-- Rollback y smoke tests al pie.
-- ════════════════════════════════════════════════════════════════════

begin;

-- ── 1. Tablas ───────────────────────────────────────────────────────────

create table if not exists public.ml_cuenta (
  id                 smallint primary key default 1 check (id = 1),
  ml_user_id         bigint,
  nickname           text,
  site_id            text,
  advertiser_id      bigint,
  estado             text not null default 'desconectada'
                     check (estado in ('desconectada','ok','reautorizar','error')),
  conectada_at       timestamptz,
  ultima_sync_at     timestamptz,
  ultima_sync_ads_at timestamptz,
  ultimo_error       text,
  updated_at         timestamptz not null default now()
);
comment on table public.ml_cuenta is
  '0179: una sola fila (id = 1). Estado de la conexión con Mercado Libre. Solo la escriben las funciones ml_fn_* y ml_live_desconectar.';

insert into public.ml_cuenta (id) values (1) on conflict (id) do nothing;

create table if not exists public.ml_tokens (
  id               smallint primary key default 1 check (id = 1),
  access_token     text,
  refresh_token    text,
  expires_at       timestamptz,
  scope            text,
  renovando_hasta  timestamptz,
  updated_at       timestamptz not null default now()
);
comment on table public.ml_tokens is
  '0179: SECRETA. Una fila. RLS prendida sin policies: solo service_role y funciones security definer. renovando_hasta = lease del único renovador (el refresh token de ML es de un solo uso).';

create table if not exists public.ml_oauth_state (
  state          text primary key,
  code_verifier  text not null,
  created_by     uuid,
  created_at     timestamptz not null default now(),
  expires_at     timestamptz not null default (now() + interval '10 minutes'),
  usado_at       timestamptz
);
comment on table public.ml_oauth_state is
  '0179: SECRETA. state + code_verifier (PKCE) de cada "Conectar Mercado Libre". Vence a los 10 min y se usa una sola vez.';

create table if not exists public.ml_notificaciones (
  id              bigserial primary key,
  notif_id        text unique,
  topic           text,
  resource        text,
  ml_user_id      bigint,
  application_id  bigint,
  attempts        int,
  recibida_at     timestamptz not null default now(),
  procesada_at    timestamptz,
  error           text
);
create index if not exists ix_ml_notificaciones_recibida on public.ml_notificaciones (recibida_at desc);
comment on table public.ml_notificaciones is
  '0179: interna. Avisos orders_v2 aceptados por ml_webhook. procesada_at = el pedido se volvió a pedir a la API y se guardó.';

create table if not exists public.ml_ventas (
  order_id        bigint primary key,
  pack_id         bigint,
  status          text,
  date_created    timestamptz,
  date_closed     timestamptz,
  last_updated    timestamptz,
  total_amount    numeric(14,2),
  paid_amount     numeric(14,2),
  currency_id     text,
  tags            text[] not null default '{}',
  actualizado_at  timestamptz not null default now()
);
create index if not exists ix_ml_ventas_date_closed on public.ml_ventas (date_closed);
comment on table public.ml_ventas is
  '0179: pedidos de Mercado Libre, sin datos del comprador. Venta del día = date_closed en el día (hora Argentina) y status paid/partially_refunded. Está en supabase_realtime.';

create table if not exists public.ml_venta_items (
  order_id         bigint not null references public.ml_ventas(order_id) on delete cascade,
  linea            smallint not null,
  item_id          text,
  variation_id     bigint,
  titulo           text,
  seller_sku       text,
  cantidad         int not null default 0,
  precio_unitario  numeric(14,2) not null default 0,
  primary key (order_id, linea)
);
create index if not exists ix_ml_venta_items_item on public.ml_venta_items (item_id);

create table if not exists public.ml_items_cache (
  item_id         text primary key,
  titulo          text,
  thumbnail       text,
  permalink       text,
  actualizado_at  timestamptz not null default now()
);
comment on table public.ml_items_cache is
  '0179: título, foto y link de cada publicación, sacados de /items/bulk.';

create table if not exists public.ml_ads_dia (
  fecha                date not null,
  item_id              text not null,
  impresiones          bigint not null default 0,
  clics                bigint not null default 0,
  costo                numeric(14,2) not null default 0,
  venta_directa        numeric(14,2) not null default 0,
  venta_indirecta      numeric(14,2) not null default 0,
  venta_total          numeric(14,2) not null default 0,
  unidades_directas    int not null default 0,
  unidades_indirectas  int not null default 0,
  unidades_total       int not null default 0,
  -- Título/foto/link que trae el anuncio: respaldo para los productos que
  -- solo tienen publicidad y todavía no están en ml_items_cache.
  titulo               text,
  thumbnail            text,
  permalink            text,
  actualizado_at       timestamptz not null default now(),
  primary key (fecha, item_id)
);
comment on table public.ml_ads_dia is
  '0179: métricas de Product Ads por día (hora Argentina) y publicación. ML las da por día, no por hora, y pueden demorar.';

create table if not exists public.ml_sync_log (
  id       bigserial primary key,
  tipo     text not null,
  inicio   timestamptz not null default now(),
  fin      timestamptz,
  ok       boolean,
  detalle  jsonb
);
create index if not exists ix_ml_sync_log_tipo_inicio on public.ml_sync_log (tipo, inicio desc);
comment on table public.ml_sync_log is
  '0179: interna. Una fila por sync / conexión / desconexión. Nunca lleva tokens ni códigos.';

-- ── 2. RLS y permisos de tablas ─────────────────────────────────────────
-- Secretas/internas: RLS prendida y CERO policies (mismo patrón que
-- app_mail_config, 0167). Ni con sesión de owner se leen por PostgREST.
alter table public.ml_tokens         enable row level security;
alter table public.ml_oauth_state    enable row level security;
alter table public.ml_notificaciones enable row level security;
alter table public.ml_sync_log       enable row level security;

revoke all on table public.ml_tokens         from public, anon, authenticated;
revoke all on table public.ml_oauth_state    from public, anon, authenticated;
revoke all on table public.ml_notificaciones from public, anon, authenticated;
revoke all on table public.ml_sync_log       from public, anon, authenticated;
revoke all on sequence public.ml_notificaciones_id_seq from public, anon, authenticated;
revoke all on sequence public.ml_sync_log_id_seq       from public, anon, authenticated;

-- Las que ve la pantalla: solo SELECT y solo owner/admin activos. Escribir
-- es únicamente por las funciones security definer de más abajo.
alter table public.ml_cuenta      enable row level security;
alter table public.ml_ventas      enable row level security;
alter table public.ml_venta_items enable row level security;
alter table public.ml_items_cache enable row level security;
alter table public.ml_ads_dia     enable row level security;

drop policy if exists ml_cuenta_sel on public.ml_cuenta;
create policy ml_cuenta_sel on public.ml_cuenta
  for select to authenticated using (public.is_owner_or_admin());

drop policy if exists ml_ventas_sel on public.ml_ventas;
create policy ml_ventas_sel on public.ml_ventas
  for select to authenticated using (public.is_owner_or_admin());

drop policy if exists ml_venta_items_sel on public.ml_venta_items;
create policy ml_venta_items_sel on public.ml_venta_items
  for select to authenticated using (public.is_owner_or_admin());

drop policy if exists ml_items_cache_sel on public.ml_items_cache;
create policy ml_items_cache_sel on public.ml_items_cache
  for select to authenticated using (public.is_owner_or_admin());

drop policy if exists ml_ads_dia_sel on public.ml_ads_dia;
create policy ml_ads_dia_sel on public.ml_ads_dia
  for select to authenticated using (public.is_owner_or_admin());

revoke all on table public.ml_cuenta      from public, anon, authenticated;
revoke all on table public.ml_ventas      from public, anon, authenticated;
revoke all on table public.ml_venta_items from public, anon, authenticated;
revoke all on table public.ml_items_cache from public, anon, authenticated;
revoke all on table public.ml_ads_dia     from public, anon, authenticated;
grant select on table public.ml_cuenta      to authenticated;
grant select on table public.ml_ventas      to authenticated;
grant select on table public.ml_venta_items to authenticated;
grant select on table public.ml_items_cache to authenticated;
grant select on table public.ml_ads_dia     to authenticated;

-- service_role ya lo tiene por los default privileges de Supabase; lo dejamos
-- explícito porque las Edge Functions leen ml_tokens / ml_cuenta directo.
grant all on table public.ml_cuenta, public.ml_tokens, public.ml_oauth_state,
                   public.ml_notificaciones, public.ml_ventas, public.ml_venta_items,
                   public.ml_items_cache, public.ml_ads_dia, public.ml_sync_log
  to service_role;
grant usage, select on sequence public.ml_notificaciones_id_seq, public.ml_sync_log_id_seq
  to service_role;

-- ── 3. ml_ventas → Realtime ─────────────────────────────────────────────
-- Idempotente y silencioso, igual que 0077/0078/0173. La pantalla escucha
-- ml_ventas y vuelve a pedir ml_live_dia. RLS filtra: solo owner/admin
-- reciben el evento.
do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    raise notice 'publicacion supabase_realtime inexistente - se omite';
  elsif not exists (
    select 1 from pg_publication_tables
     where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'ml_ventas'
  ) then
    alter publication supabase_realtime add table public.ml_ventas;
  end if;
end $$;

-- ── 4. Ayudante interno de formato ──────────────────────────────────────
-- ISO 8601 en hora Argentina con su offset, ej. 2026-12-09T18:51:00-03:00.
-- El offset se calcula con la zona, no se escribe a mano.
create or replace function public.ml_fn_iso_ar(p_ts timestamptz)
returns text language plpgsql stable
set search_path = public, pg_temp as $fn$
declare
  v_local timestamp;
  v_off   interval;
begin
  if p_ts is null then return null; end if;
  v_local := p_ts at time zone 'America/Argentina/Buenos_Aires';
  v_off   := v_local - (p_ts at time zone 'UTC');
  return to_char(v_local, 'YYYY-MM-DD"T"HH24:MI:SS')
      || case when v_off < interval '0' then '-' else '+' end
      || to_char(case when v_off < interval '0' then -v_off else v_off end, 'HH24:MI');
end $fn$;

-- ── 5. Funciones internas (solo service_role) ───────────────────────────

-- 5.1 OAuth: guardar el state del "Conectar" (y barrer los viejos).
create or replace function public.ml_fn_oauth_state_crear(
  p_state text, p_code_verifier text, p_created_by uuid
) returns timestamptz language plpgsql security definer
set search_path = public, pg_temp as $fn$
declare v_vence timestamptz;
begin
  if coalesce(length(p_state), 0) < 32 or coalesce(length(p_code_verifier), 0) < 43 then
    raise exception 'state o code_verifier invalidos' using errcode = '22023';
  end if;
  delete from public.ml_oauth_state where expires_at < now() - interval '1 day';
  insert into public.ml_oauth_state (state, code_verifier, created_by, expires_at)
  values (p_state, p_code_verifier, p_created_by, now() + interval '10 minutes')
  returning expires_at into v_vence;
  return v_vence;
end $fn$;

-- 5.2 OAuth: consumir el state. Atómico y de un solo uso: devuelve el
-- code_verifier solo si existe, no venció y nadie lo usó.
create or replace function public.ml_fn_oauth_state_consumir(p_state text)
returns jsonb language plpgsql security definer
set search_path = public, pg_temp as $fn$
declare v_cv text; v_por uuid;
begin
  update public.ml_oauth_state
     set usado_at = now()
   where state = p_state and usado_at is null and expires_at > now()
  returning code_verifier, created_by into v_cv, v_por;
  if v_cv is null then return null; end if;
  return jsonb_build_object('code_verifier', v_cv, 'created_by', v_por);
end $fn$;

-- 5.3 Tokens: guardar los dos al CONECTAR (callback de ml_oauth). Crea la
-- fila si no está y libera el lease. Las renovaciones usan
-- ml_fn_token_renovado (5.3b), que nunca crea la fila.
create or replace function public.ml_fn_token_guardar(
  p_access_token text, p_refresh_token text, p_expires_in integer, p_scope text
) returns timestamptz language plpgsql security definer
set search_path = public, pg_temp as $fn$
declare v_vence timestamptz;
begin
  if coalesce(trim(p_access_token), '') = '' then
    raise exception 'access_token vacio' using errcode = '22023';
  end if;
  insert into public.ml_tokens as t
    (id, access_token, refresh_token, expires_at, scope, renovando_hasta, updated_at)
  values
    (1, p_access_token, nullif(trim(p_refresh_token), ''),
     now() + make_interval(secs => greatest(coalesce(p_expires_in, 3600), 60)),
     nullif(trim(p_scope), ''), null, now())
  on conflict (id) do update set
    access_token    = excluded.access_token,
    refresh_token   = coalesce(excluded.refresh_token, t.refresh_token),
    expires_at      = excluded.expires_at,
    scope           = coalesce(excluded.scope, t.scope),
    renovando_hasta = null,
    updated_at      = now()
  returning expires_at into v_vence;
  return v_vence;
end $fn$;

-- 5.3b Tokens: guardar los dos tras una RENOVACIÓN. Solo UPDATE: si el owner
-- desconectó mientras se renovaba, la fila ya no está y devuelve null (no
-- resucita tokens borrados). Libera el lease. Si ML no manda refresh nuevo,
-- se conserva el anterior. Si una carrera dejó la cuenta en 'reautorizar',
-- la vuelve a 'ok': el permiso acaba de funcionar.
create or replace function public.ml_fn_token_renovado(
  p_access_token text, p_refresh_token text, p_expires_in integer, p_scope text
) returns timestamptz language plpgsql security definer
set search_path = public, pg_temp as $fn$
declare v_vence timestamptz;
begin
  if coalesce(trim(p_access_token), '') = '' then
    raise exception 'access_token vacio' using errcode = '22023';
  end if;
  update public.ml_tokens set
    access_token    = p_access_token,
    refresh_token   = coalesce(nullif(trim(p_refresh_token), ''), refresh_token),
    expires_at      = now() + make_interval(secs => greatest(coalesce(p_expires_in, 3600), 60)),
    scope           = coalesce(nullif(trim(p_scope), ''), scope),
    renovando_hasta = null,
    updated_at      = now()
  where id = 1
  returning expires_at into v_vence;

  if v_vence is not null then
    update public.ml_cuenta set estado = 'ok', ultimo_error = null, updated_at = now()
     where id = 1 and estado = 'reautorizar';
  end if;
  return v_vence;
end $fn$;

-- 5.4 Tokens: tomar el lease de renovación. Solo uno a la vez, y solo si de
-- verdad falta poco para vencer: si otro acaba de renovar, devuelve false y
-- quien llama vuelve a leer el token nuevo (así nunca se gasta un refresh viejo).
create or replace function public.ml_fn_token_tomar_lease(p_segundos integer default 30)
returns boolean language plpgsql security definer
set search_path = public, pg_temp as $fn$
begin
  update public.ml_tokens
     set renovando_hasta = now() + make_interval(secs => least(greatest(coalesce(p_segundos, 30), 5), 120))
   where id = 1
     and refresh_token is not null
     and (renovando_hasta is null or renovando_hasta < now())
     and (expires_at is null or expires_at < now() + interval '15 minutes');
  return found;
end $fn$;

-- 5.5 Tokens: soltar el lease (renovación fallida).
create or replace function public.ml_fn_token_soltar_lease()
returns void language plpgsql security definer
set search_path = public, pg_temp as $fn$
begin
  update public.ml_tokens set renovando_hasta = null where id = 1;
end $fn$;

-- 5.6 Cuenta: quedó conectada (callback de OAuth).
create or replace function public.ml_fn_cuenta_conectar(
  p_ml_user_id bigint, p_nickname text, p_site_id text,
  p_advertiser_id bigint, p_ultimo_error text default null
) returns void language plpgsql security definer
set search_path = public, pg_temp as $fn$
begin
  if p_ml_user_id is null then
    raise exception 'ml_user_id requerido' using errcode = '22023';
  end if;
  insert into public.ml_cuenta (id) values (1) on conflict (id) do nothing;
  update public.ml_cuenta set
    ml_user_id    = p_ml_user_id,
    nickname      = nullif(trim(p_nickname), ''),
    site_id       = nullif(trim(p_site_id), ''),
    advertiser_id = p_advertiser_id,
    estado        = 'ok',
    conectada_at  = now(),
    -- Conexión nueva = arranca de cero: la pantalla muestra "Sincronizando
    -- por primera vez…" hasta que corra ml_sync.
    ultima_sync_at     = null,
    ultima_sync_ads_at = null,
    ultimo_error  = left(p_ultimo_error, 500),
    updated_at    = now()
  where id = 1;
end $fn$;

-- 5.7 Cuenta: cambiar estado y/o dejar el último error.
-- p_estado null = no toca el estado (solo el error).
-- Una cuenta 'desconectada' no se toca: un trabajo que ya estaba en marcha
-- al desconectar no puede pasarla a 'reautorizar' ni dejarle errores.
create or replace function public.ml_fn_cuenta_estado(p_estado text, p_ultimo_error text)
returns void language plpgsql security definer
set search_path = public, pg_temp as $fn$
begin
  update public.ml_cuenta set
    estado       = coalesce(p_estado, estado),
    ultimo_error = left(p_ultimo_error, 500),
    updated_at   = now()
  where id = 1 and estado <> 'desconectada';
end $fn$;

-- 5.8 Cuenta: anunciante de Product Ads (null = no tiene / sin permiso).
create or replace function public.ml_fn_cuenta_anunciante(p_advertiser_id bigint)
returns void language plpgsql security definer
set search_path = public, pg_temp as $fn$
begin
  update public.ml_cuenta set advertiser_id = p_advertiser_id, updated_at = now() where id = 1;
end $fn$;

-- 5.9 Webhook: registrar un aviso. Devuelve el id si es nuevo y válido;
-- null si es repetido, de otra cuenta, o la cuenta está 'desconectada' /
-- 'reautorizar' (sin tokens que sirvan). 'error' SÍ se acepta: es un fallo
-- pasajero de la última sync y el tiempo real tiene que seguir andando.
-- (topic y application_id los valida la Edge Function contra sus env.)
create or replace function public.ml_fn_notif_registrar(p_notif jsonb)
returns bigint language plpgsql security definer
set search_path = public, pg_temp as $fn$
declare
  v_user   bigint;
  v_estado text;
  v_id     bigint;
  v_uid    text := p_notif->>'user_id';
  v_app    text := p_notif->>'application_id';
  v_att    text := p_notif->>'attempts';
begin
  select ml_user_id, estado into v_user, v_estado from public.ml_cuenta where id = 1;
  if v_user is null or v_estado not in ('ok', 'error') then return null; end if;
  if v_uid is null or v_uid !~ '^\d{1,18}$' or v_uid::bigint <> v_user then return null; end if;
  if coalesce(p_notif->>'resource', '') !~ '^/orders/\d{1,20}$' then return null; end if;

  insert into public.ml_notificaciones (notif_id, topic, resource, ml_user_id, application_id, attempts)
  values (
    nullif(left(p_notif->>'_id', 100), ''),
    left(p_notif->>'topic', 40),
    left(p_notif->>'resource', 100),
    v_uid::bigint,
    case when v_app ~ '^\d{1,18}$' then v_app::bigint end,
    case when v_att ~ '^\d{1,9}$'  then v_att::int end)
  on conflict (notif_id) do nothing
  returning id into v_id;
  return v_id;
end $fn$;

-- 5.10 Webhook: aviso procesado (p_error null) o con error.
create or replace function public.ml_fn_notif_procesada(p_id bigint, p_error text)
returns void language plpgsql security definer
set search_path = public, pg_temp as $fn$
begin
  update public.ml_notificaciones set
    procesada_at = case when p_error is null then now() else procesada_at end,
    error        = left(p_error, 500)
  where id = p_id;
end $fn$;

-- 5.11 Pedidos: upsert de un lote (array de pedidos "mínimos" que arma la
-- Edge Function). Cada pedido va en su propio sub-bloque: si uno viene roto
-- se cuenta como error y el resto se guarda igual. Pedido e ítems se escriben
-- juntos, así el evento de Realtime nunca llega con los ítems a medias.
-- Un dato más viejo (last_updated menor) no pisa a uno más nuevo, y si no
-- cambió nada no se reescribe (no dispara Realtime de gusto).
create or replace function public.ml_fn_upsert_pedidos(p_pedidos jsonb)
returns jsonb language plpgsql security definer
set search_path = public, pg_temp as $fn$
declare
  v_p          jsonb;
  v_id         bigint;
  v_items      jsonb;
  v_tags       text[];
  v_n          int;
  v_cambiados  int := 0;
  v_iguales    int := 0;
  v_errores    int := 0;
  v_err        text;
begin
  if jsonb_typeof(p_pedidos) is distinct from 'array' then
    raise exception 'p_pedidos tiene que ser un array' using errcode = '22023';
  end if;

  for v_p in select value from jsonb_array_elements(p_pedidos) loop
    begin
      if coalesce(v_p->>'order_id', '') !~ '^\d{1,20}$' then
        raise exception 'pedido sin order_id valido';
      end if;
      v_id    := (v_p->>'order_id')::bigint;
      v_items := case when jsonb_typeof(v_p->'items') = 'array' then v_p->'items' else '[]'::jsonb end;
      v_tags  := case when jsonb_typeof(v_p->'tags') = 'array'
                      then array(select left(t, 60) from jsonb_array_elements_text(v_p->'tags') t)
                      else '{}'::text[] end;

      insert into public.ml_ventas as v
        (order_id, pack_id, status, date_created, date_closed, last_updated,
         total_amount, paid_amount, currency_id, tags, actualizado_at)
      values (
        v_id,
        case when v_p->>'pack_id' ~ '^\d{1,20}$' then (v_p->>'pack_id')::bigint end,
        left(nullif(v_p->>'status', ''), 40),
        nullif(v_p->>'date_created', '')::timestamptz,
        nullif(v_p->>'date_closed', '')::timestamptz,
        nullif(v_p->>'last_updated', '')::timestamptz,
        nullif(v_p->>'total_amount', '')::numeric,
        nullif(v_p->>'paid_amount', '')::numeric,
        left(nullif(v_p->>'currency_id', ''), 10),
        v_tags,
        now())
      on conflict (order_id) do update set
        pack_id        = excluded.pack_id,
        status         = excluded.status,
        date_created   = excluded.date_created,
        date_closed    = excluded.date_closed,
        last_updated   = excluded.last_updated,
        total_amount   = excluded.total_amount,
        paid_amount    = excluded.paid_amount,
        currency_id    = excluded.currency_id,
        tags           = excluded.tags,
        actualizado_at = now()
      where (v.last_updated is null or excluded.last_updated is null
             or excluded.last_updated >= v.last_updated)
        and (v.pack_id, v.status, v.date_created, v.date_closed, v.last_updated,
             v.total_amount, v.paid_amount, v.currency_id, v.tags)
            is distinct from
            (excluded.pack_id, excluded.status, excluded.date_created, excluded.date_closed,
             excluded.last_updated, excluded.total_amount, excluded.paid_amount,
             excluded.currency_id, excluded.tags);

      get diagnostics v_n = row_count;
      if v_n = 0 then
        v_iguales := v_iguales + 1;
        continue;
      end if;

      delete from public.ml_venta_items where order_id = v_id;
      insert into public.ml_venta_items
        (order_id, linea, item_id, variation_id, titulo, seller_sku, cantidad, precio_unitario)
      select v_id,
             e.ord::smallint,
             left(nullif(e.it->>'item_id', ''), 40),
             case when e.it->>'variation_id' ~ '^\d{1,18}$' then (e.it->>'variation_id')::bigint end,
             left(nullif(e.it->>'titulo', ''), 300),
             left(nullif(e.it->>'seller_sku', ''), 100),
             coalesce(nullif(e.it->>'cantidad', '')::numeric, 0)::int,
             coalesce(nullif(e.it->>'precio_unitario', '')::numeric, 0)
        from jsonb_array_elements(v_items) with ordinality as e(it, ord);

      v_cambiados := v_cambiados + 1;
    exception when others then
      v_errores := v_errores + 1;
      v_err := left(sqlerrm, 200);
    end;
  end loop;

  return jsonb_build_object(
    'recibidos',   jsonb_array_length(p_pedidos),
    'cambiados',   v_cambiados,
    'sin_cambios', v_iguales,
    'errores',     v_errores,
    'ultimo_error', v_err);
end $fn$;

-- 5.12 Publicidad: upsert de las métricas de un día. Agrupa por item_id por
-- si un mismo ítem viene en dos grupos de anuncios.
create or replace function public.ml_fn_upsert_ads(p_fecha date, p_ads jsonb)
returns integer language plpgsql security definer
set search_path = public, pg_temp as $fn$
declare v_n int;
begin
  if p_fecha is null or jsonb_typeof(p_ads) is distinct from 'array' then
    raise exception 'p_fecha y p_ads (array) requeridos' using errcode = '22023';
  end if;

  insert into public.ml_ads_dia as d
    (fecha, item_id, impresiones, clics, costo, venta_directa, venta_indirecta, venta_total,
     unidades_directas, unidades_indirectas, unidades_total, titulo, thumbnail, permalink, actualizado_at)
  select p_fecha, x.item_id,
         sum(x.impresiones), sum(x.clics), sum(x.costo), sum(x.venta_directa),
         sum(x.venta_indirecta), sum(x.venta_total), sum(x.unidades_directas),
         sum(x.unidades_indirectas), sum(x.unidades_total),
         max(x.titulo), max(x.thumbnail), max(x.permalink), now()
    from (
      select left(a->>'item_id', 40)                                      as item_id,
             coalesce(nullif(a->>'impresiones', '')::numeric, 0)::bigint   as impresiones,
             coalesce(nullif(a->>'clics', '')::numeric, 0)::bigint         as clics,
             coalesce(nullif(a->>'costo', '')::numeric, 0)                 as costo,
             coalesce(nullif(a->>'venta_directa', '')::numeric, 0)         as venta_directa,
             coalesce(nullif(a->>'venta_indirecta', '')::numeric, 0)       as venta_indirecta,
             coalesce(nullif(a->>'venta_total', '')::numeric, 0)           as venta_total,
             coalesce(nullif(a->>'unidades_directas', '')::numeric, 0)::int   as unidades_directas,
             coalesce(nullif(a->>'unidades_indirectas', '')::numeric, 0)::int as unidades_indirectas,
             coalesce(nullif(a->>'unidades_total', '')::numeric, 0)::int      as unidades_total,
             left(nullif(a->>'titulo', ''), 300)                           as titulo,
             left(nullif(a->>'thumbnail', ''), 500)                        as thumbnail,
             left(nullif(a->>'permalink', ''), 500)                        as permalink
        from jsonb_array_elements(p_ads) a
       where nullif(a->>'item_id', '') is not null
    ) x
   group by x.item_id
  on conflict (fecha, item_id) do update set
    impresiones         = excluded.impresiones,
    clics               = excluded.clics,
    costo               = excluded.costo,
    venta_directa       = excluded.venta_directa,
    venta_indirecta     = excluded.venta_indirecta,
    venta_total         = excluded.venta_total,
    unidades_directas   = excluded.unidades_directas,
    unidades_indirectas = excluded.unidades_indirectas,
    unidades_total      = excluded.unidades_total,
    titulo              = coalesce(excluded.titulo, d.titulo),
    thumbnail           = coalesce(excluded.thumbnail, d.thumbnail),
    permalink           = coalesce(excluded.permalink, d.permalink),
    actualizado_at      = now();

  get diagnostics v_n = row_count;
  return v_n;
end $fn$;

-- 5.13 Fotos/títulos: upsert de la caché (lo que devolvió /items/bulk).
create or replace function public.ml_fn_upsert_items_cache(p_items jsonb)
returns integer language plpgsql security definer
set search_path = public, pg_temp as $fn$
declare v_n int;
begin
  if jsonb_typeof(p_items) is distinct from 'array' then
    raise exception 'p_items tiene que ser un array' using errcode = '22023';
  end if;
  insert into public.ml_items_cache as c (item_id, titulo, thumbnail, permalink, actualizado_at)
  select left(i->>'item_id', 40),
         max(left(nullif(i->>'titulo', ''), 300)),
         max(left(nullif(i->>'thumbnail', ''), 500)),
         max(left(nullif(i->>'permalink', ''), 500)),
         now()
    from jsonb_array_elements(p_items) i
   where nullif(i->>'item_id', '') is not null
   group by left(i->>'item_id', 40)
  on conflict (item_id) do update set
    titulo         = coalesce(excluded.titulo, c.titulo),
    thumbnail      = coalesce(excluded.thumbnail, c.thumbnail),
    permalink      = coalesce(excluded.permalink, c.permalink),
    actualizado_at = now();
  get diagnostics v_n = row_count;
  return v_n;
end $fn$;

-- 5.14 Fotos/títulos: qué ítems (vendidos o con publicidad desde p_desde)
-- no tienen caché, no tienen foto o la tienen vieja (> 7 días).
create or replace function public.ml_fn_items_sin_cache(
  p_desde timestamptz default now() - interval '2 days', p_limite integer default 200
) returns text[] language sql stable security definer
set search_path = public, pg_temp as $fn$
  select coalesce(array_agg(x.item_id), '{}'::text[])
    from (
      select u.item_id
        from (
          select i.item_id
            from public.ml_venta_items i
            join public.ml_ventas v on v.order_id = i.order_id
           where v.date_closed >= p_desde and i.item_id is not null
          union
          select a.item_id
            from public.ml_ads_dia a
           where a.fecha >= (p_desde at time zone 'America/Argentina/Buenos_Aires')::date
        ) u
        left join public.ml_items_cache c on c.item_id = u.item_id
       where c.item_id is null
          or c.thumbnail is null
          or c.actualizado_at < now() - interval '7 days'
       order by u.item_id
       limit greatest(coalesce(p_limite, 200), 1)
    ) x;
$fn$;

-- 5.15 Sync: reclamar una corrida. Serializado con advisory lock para que
-- dos pestañas abiertas no sincronicen a la vez. Reglas:
--   · cuenta desconectada / reautorizar / sin token → no corre.
--   · hay otra corriendo (empezó hace < 3 min y no terminó) → no corre.
--   · la última empezó hace < 10 min (< 1 min con forzar, o si nunca hubo
--     una sync buena desde que se conectó) → no corre.
-- Si corre, abre la fila de ml_sync_log y devuelve su id.
create or replace function public.ml_fn_sync_reclamar(p_forzar boolean default false)
returns jsonb language plpgsql security definer
set search_path = public, pg_temp as $fn$
declare
  v_c       public.ml_cuenta%rowtype;
  v_token   boolean;
  v_ultimo  timestamptz;
  v_min     interval;
  v_id      bigint;
  v_base    jsonb;
begin
  perform pg_advisory_xact_lock(hashtext('ml_live_sync'));

  select * into v_c from public.ml_cuenta where id = 1;
  select exists (select 1 from public.ml_tokens where id = 1 and access_token is not null)
    into v_token;

  v_base := jsonb_build_object(
    'estado',         coalesce(v_c.estado, 'desconectada'),
    'ml_user_id',     v_c.ml_user_id,
    'advertiser_id',  v_c.advertiser_id,
    'ultima_sync_at', public.ml_fn_iso_ar(v_c.ultima_sync_at));

  if v_c.id is null or v_c.estado in ('desconectada', 'reautorizar') or not v_token
     or v_c.ml_user_id is null then
    return v_base || jsonb_build_object('reclamada', false,
      'motivo', case when v_c.estado = 'reautorizar' then 'reautorizar' else 'desconectada' end);
  end if;

  if exists (select 1 from public.ml_sync_log
              where tipo = 'sync' and fin is null and inicio > now() - interval '3 minutes') then
    return v_base || jsonb_build_object('reclamada', false, 'motivo', 'en_curso');
  end if;

  v_min := case
             when coalesce(p_forzar, false)
               or v_c.ultima_sync_at is null
               or v_c.ultima_sync_at < v_c.conectada_at then interval '1 minute'
             else interval '10 minutes'
           end;
  select max(inicio) into v_ultimo from public.ml_sync_log where tipo = 'sync';
  if v_ultimo is not null and v_ultimo > now() - v_min then
    return v_base || jsonb_build_object('reclamada', false, 'motivo', 'reciente');
  end if;

  insert into public.ml_sync_log (tipo, inicio, detalle)
  values ('sync', now(), jsonb_build_object('forzar', coalesce(p_forzar, false)))
  returning id into v_id;

  return v_base || jsonb_build_object('reclamada', true, 'log_id', v_id);
end $fn$;

-- 5.16 Sync: cerrar la corrida. Actualiza las marcas de la cuenta y barre
-- lo viejo (avisos, states y log de más de 30 días).
-- estado: 'ok' <-> 'error' según si se pudieron traer los pedidos. Nunca
-- pisa 'desconectada' ni 'reautorizar'.
create or replace function public.ml_fn_sync_fin(
  p_log_id bigint, p_pedidos_ok boolean, p_ads_ok boolean, p_error text, p_detalle jsonb
) returns void language plpgsql security definer
set search_path = public, pg_temp as $fn$
begin
  update public.ml_sync_log set
    fin     = now(),
    ok      = coalesce(p_pedidos_ok, false) and p_error is null,
    detalle = coalesce(detalle, '{}'::jsonb) || coalesce(p_detalle, '{}'::jsonb)
  where id = p_log_id;

  update public.ml_cuenta set
    ultima_sync_at     = case when p_pedidos_ok then now() else ultima_sync_at end,
    ultima_sync_ads_at = case when p_ads_ok then now() else ultima_sync_ads_at end,
    ultimo_error       = left(p_error, 500),
    estado             = case when estado in ('ok', 'error')
                              then case when p_pedidos_ok then 'ok' else 'error' end
                              else estado end,
    updated_at         = now()
  where id = 1;

  delete from public.ml_notificaciones where recibida_at < now() - interval '30 days';
  delete from public.ml_oauth_state    where expires_at  < now() - interval '1 day';
  delete from public.ml_sync_log       where inicio      < now() - interval '30 days';
end $fn$;

-- 5.17 Log suelto (oauth, renovación de token, etc.). Sin secretos.
create or replace function public.ml_fn_log(p_tipo text, p_ok boolean, p_detalle jsonb)
returns bigint language plpgsql security definer
set search_path = public, pg_temp as $fn$
declare v_id bigint;
begin
  insert into public.ml_sync_log (tipo, inicio, fin, ok, detalle)
  values (left(coalesce(p_tipo, 'otro'), 40), now(), now(), p_ok, p_detalle)
  returning id into v_id;
  return v_id;
end $fn$;

-- ── 6. RPC públicas ─────────────────────────────────────────────────────

-- 6.1 ml_live_dia: todo lo que pinta la pantalla para un día.
-- Contrato EXACTO de la spec 4.1 (el front se arma contra esto).
create or replace function public.ml_live_dia(p_payload jsonb default '{}'::jsonb)
returns jsonb language plpgsql stable security definer
set search_path = public, pg_temp as $fn$
declare
  c_tz        constant text := 'America/Argentina/Buenos_Aires';
  v_role      role_enum;
  v_active    boolean;
  v_txt       text := nullif(trim(coalesce(p_payload, '{}'::jsonb)->>'fecha'), '');
  v_fecha     date;
  v_desde     timestamptz;
  v_hasta     timestamptz;
  v_desde_ay  timestamptz;
  v_c         public.ml_cuenta%rowtype;
  v_hay_ads   boolean;
  v_disp      boolean;
  v_horas_hoy jsonb;
  v_horas_ay  jsonb;
  v_ventas    jsonb;
  v_ads       jsonb;
  v_prods     jsonb;
begin
  select role, active into v_role, v_active from public.profiles where id = auth.uid();
  if v_role is null or v_active is distinct from true then
    raise exception 'Tu sesion expiro.' using errcode = '42501', hint = 'auth';
  end if;
  if v_role not in ('owner', 'admin') then
    raise exception 'Solo owner/admin.' using errcode = '42501', hint = 'not_authorized';
  end if;

  if v_txt is null then
    v_fecha := (now() at time zone c_tz)::date;
  elsif v_txt !~ '^\d{4}-\d{2}-\d{2}$' then
    raise exception 'Fecha invalida: usa YYYY-MM-DD.' using errcode = '22023', hint = 'fecha_invalida';
  else
    begin
      v_fecha := v_txt::date;
    exception when others then
      raise exception 'Fecha invalida: usa YYYY-MM-DD.' using errcode = '22023', hint = 'fecha_invalida';
    end;
  end if;

  -- Bordes del día en hora Argentina, pasados a timestamptz.
  v_desde    := v_fecha::timestamp at time zone c_tz;
  v_hasta    := (v_fecha + 1)::timestamp at time zone c_tz;
  v_desde_ay := (v_fecha - 1)::timestamp at time zone c_tz;

  select * into v_c from public.ml_cuenta where id = 1;

  -- Curva por hora: hoy y ayer (24 números cada una).
  select coalesce(jsonb_agg(coalesce(s.total, 0) order by g.h), '[]'::jsonb) into v_horas_hoy
    from generate_series(0, 23) g(h)
    left join (
      select extract(hour from (v.date_closed at time zone c_tz))::int as h,
             sum(v.total_amount) as total
        from public.ml_ventas v
       where v.date_closed >= v_desde and v.date_closed < v_hasta
         and v.status in ('paid', 'partially_refunded')
       group by 1
    ) s on s.h = g.h;

  select coalesce(jsonb_agg(coalesce(s.total, 0) order by g.h), '[]'::jsonb) into v_horas_ay
    from generate_series(0, 23) g(h)
    left join (
      select extract(hour from (v.date_closed at time zone c_tz))::int as h,
             sum(v.total_amount) as total
        from public.ml_ventas v
       where v.date_closed >= v_desde_ay and v.date_closed < v_desde
         and v.status in ('paid', 'partially_refunded')
       group by 1
    ) s on s.h = g.h;

  -- Totales de venta del día.
  with dia as (
    select v.order_id, v.total_amount
      from public.ml_ventas v
     where v.date_closed >= v_desde and v.date_closed < v_hasta
       and v.status in ('paid', 'partially_refunded')
  )
  select jsonb_build_object(
           'bruta',    coalesce((select sum(total_amount) from dia), 0),
           'pedidos',  (select count(*) from dia),
           'unidades', coalesce((select sum(i.cantidad)
                                   from public.ml_venta_items i
                                   join dia d on d.order_id = i.order_id), 0))
    into v_ventas;

  -- Publicidad del día. Una fila toda en cero no cuenta como "tuvo publicidad".
  select exists (
    select 1 from public.ml_ads_dia a
     where a.fecha = v_fecha
       and (a.impresiones > 0 or a.clics > 0 or a.costo > 0 or a.venta_directa > 0
            or a.venta_indirecta > 0 or a.unidades_total > 0)
  ) into v_hay_ads;
  v_disp := v_c.advertiser_id is not null and (v_hay_ads or v_c.ultima_sync_ads_at is not null);

  select jsonb_build_object(
           'disponible',          v_disp,
           'impresiones',         coalesce(sum(a.impresiones), 0),
           'clics',               coalesce(sum(a.clics), 0),
           'costo',               coalesce(sum(a.costo), 0),
           'venta_directa',       coalesce(sum(a.venta_directa), 0),
           'venta_indirecta',     coalesce(sum(a.venta_indirecta), 0),
           'venta_total',         coalesce(sum(a.venta_total), 0),
           'unidades_directas',   coalesce(sum(a.unidades_directas), 0),
           'unidades_indirectas', coalesce(sum(a.unidades_indirectas), 0))
    into v_ads
    from public.ml_ads_dia a
   where a.fecha = v_fecha;

  -- Productos: vendidos del día + los que solo tuvieron publicidad (vendido 0).
  with vend as (
    select i.item_id,
           sum(i.cantidad * i.precio_unitario) as vendido,
           sum(i.cantidad)                     as unidades,
           max(i.titulo)                       as titulo
      from public.ml_venta_items i
      join public.ml_ventas v on v.order_id = i.order_id
     where v.date_closed >= v_desde and v.date_closed < v_hasta
       and v.status in ('paid', 'partially_refunded')
       and i.item_id is not null
     group by i.item_id
  ), pub as (
    select a.*
      from public.ml_ads_dia a
     where a.fecha = v_fecha
       and (a.impresiones > 0 or a.clics > 0 or a.costo > 0 or a.venta_directa > 0
            or a.venta_indirecta > 0 or a.unidades_total > 0)
  ), ids as (
    select item_id from vend union select item_id from pub
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'item_id',   ids.item_id,
           'titulo',    coalesce(c.titulo, vend.titulo, pub.titulo),
           'thumbnail', coalesce(c.thumbnail, pub.thumbnail),
           'permalink', coalesce(c.permalink, pub.permalink),
           'vendido',   round(coalesce(vend.vendido, 0), 2),
           'unidades',  coalesce(vend.unidades, 0),
           'ads',       case when pub.item_id is null then null else jsonb_build_object(
                          'impresiones',       pub.impresiones,
                          'clics',             pub.clics,
                          'costo',             pub.costo,
                          'venta_directa',     pub.venta_directa,
                          'unidades_directas', pub.unidades_directas) end)
           order by coalesce(vend.vendido, 0) desc, coalesce(pub.venta_directa, 0) desc, ids.item_id),
         '[]'::jsonb)
    into v_prods
    from ids
    left join vend on vend.item_id = ids.item_id
    left join pub  on pub.item_id  = ids.item_id
    left join public.ml_items_cache c on c.item_id = ids.item_id;

  return jsonb_build_object(
    'fecha',  to_char(v_fecha, 'YYYY-MM-DD'),
    'ahora',  public.ml_fn_iso_ar(now()),
    'cuenta', jsonb_build_object(
                'estado',             coalesce(v_c.estado, 'desconectada'),
                'nickname',           v_c.nickname,
                'conectada_at',       public.ml_fn_iso_ar(v_c.conectada_at),
                'ultima_sync_at',     public.ml_fn_iso_ar(v_c.ultima_sync_at),
                'ultima_sync_ads_at', public.ml_fn_iso_ar(v_c.ultima_sync_ads_at),
                'ultimo_error',       v_c.ultimo_error,
                'publicidad',         v_c.advertiser_id is not null),
    'horas_hoy',  v_horas_hoy,
    'horas_ayer', v_horas_ay,
    'ventas',     v_ventas,
    'ads',        v_ads,
    'productos',  v_prods);
end $fn$;

-- 6.2 ml_live_desconectar: solo owner. Borra tokens y deja la cuenta en
-- 'desconectada'. Las ventas guardadas quedan (no se borran).
create or replace function public.ml_live_desconectar()
returns jsonb language plpgsql security definer
set search_path = public, pg_temp as $fn$
declare
  v_role   role_enum;
  v_active boolean;
begin
  select role, active into v_role, v_active from public.profiles where id = auth.uid();
  if v_role is null or v_active is distinct from true then
    raise exception 'Tu sesion expiro.' using errcode = '42501', hint = 'auth';
  end if;
  if v_role <> 'owner' then
    raise exception 'Solo el owner puede desconectar Mercado Libre.' using errcode = '42501', hint = 'not_authorized';
  end if;

  delete from public.ml_tokens where id = 1;
  -- Un "Conectar" que haya quedado a medio camino ya no sirve.
  update public.ml_oauth_state set usado_at = now() where usado_at is null;
  update public.ml_cuenta set
    estado       = 'desconectada',
    ultimo_error = null,
    updated_at   = now()
  where id = 1;

  insert into public.ml_sync_log (tipo, inicio, fin, ok, detalle)
  values ('desconexion', now(), now(), true, jsonb_build_object('por', auth.uid()));

  return jsonb_build_object('ok', true, 'estado', 'desconectada');
end $fn$;

-- ── 7. Permisos de funciones ────────────────────────────────────────────
-- Postgres le da EXECUTE a PUBLIC por defecto y Supabase además a anon y
-- authenticated: hay que sacárselo a los tres (ver 0167, sección 13).
revoke all on function public.ml_fn_iso_ar(timestamptz)                           from public, anon, authenticated;
revoke all on function public.ml_fn_oauth_state_crear(text, text, uuid)           from public, anon, authenticated;
revoke all on function public.ml_fn_oauth_state_consumir(text)                    from public, anon, authenticated;
revoke all on function public.ml_fn_token_guardar(text, text, integer, text)      from public, anon, authenticated;
revoke all on function public.ml_fn_token_renovado(text, text, integer, text)     from public, anon, authenticated;
revoke all on function public.ml_fn_token_tomar_lease(integer)                   from public, anon, authenticated;
revoke all on function public.ml_fn_token_soltar_lease()                          from public, anon, authenticated;
revoke all on function public.ml_fn_cuenta_conectar(bigint, text, text, bigint, text) from public, anon, authenticated;
revoke all on function public.ml_fn_cuenta_estado(text, text)                     from public, anon, authenticated;
revoke all on function public.ml_fn_cuenta_anunciante(bigint)                     from public, anon, authenticated;
revoke all on function public.ml_fn_notif_registrar(jsonb)                        from public, anon, authenticated;
revoke all on function public.ml_fn_notif_procesada(bigint, text)                 from public, anon, authenticated;
revoke all on function public.ml_fn_upsert_pedidos(jsonb)                         from public, anon, authenticated;
revoke all on function public.ml_fn_upsert_ads(date, jsonb)                       from public, anon, authenticated;
revoke all on function public.ml_fn_upsert_items_cache(jsonb)                     from public, anon, authenticated;
revoke all on function public.ml_fn_items_sin_cache(timestamptz, integer)         from public, anon, authenticated;
revoke all on function public.ml_fn_sync_reclamar(boolean)                        from public, anon, authenticated;
revoke all on function public.ml_fn_sync_fin(bigint, boolean, boolean, text, jsonb) from public, anon, authenticated;
revoke all on function public.ml_fn_log(text, boolean, jsonb)                     from public, anon, authenticated;

grant execute on function public.ml_fn_iso_ar(timestamptz)                           to service_role;
grant execute on function public.ml_fn_oauth_state_crear(text, text, uuid)           to service_role;
grant execute on function public.ml_fn_oauth_state_consumir(text)                    to service_role;
grant execute on function public.ml_fn_token_guardar(text, text, integer, text)      to service_role;
grant execute on function public.ml_fn_token_renovado(text, text, integer, text)     to service_role;
grant execute on function public.ml_fn_token_tomar_lease(integer)                   to service_role;
grant execute on function public.ml_fn_token_soltar_lease()                          to service_role;
grant execute on function public.ml_fn_cuenta_conectar(bigint, text, text, bigint, text) to service_role;
grant execute on function public.ml_fn_cuenta_estado(text, text)                     to service_role;
grant execute on function public.ml_fn_cuenta_anunciante(bigint)                     to service_role;
grant execute on function public.ml_fn_notif_registrar(jsonb)                        to service_role;
grant execute on function public.ml_fn_notif_procesada(bigint, text)                 to service_role;
grant execute on function public.ml_fn_upsert_pedidos(jsonb)                         to service_role;
grant execute on function public.ml_fn_upsert_ads(date, jsonb)                       to service_role;
grant execute on function public.ml_fn_upsert_items_cache(jsonb)                     to service_role;
grant execute on function public.ml_fn_items_sin_cache(timestamptz, integer)         to service_role;
grant execute on function public.ml_fn_sync_reclamar(boolean)                        to service_role;
grant execute on function public.ml_fn_sync_fin(bigint, boolean, boolean, text, jsonb) to service_role;
grant execute on function public.ml_fn_log(text, boolean, jsonb)                     to service_role;

revoke all on function public.ml_live_dia(jsonb)    from public, anon;
revoke all on function public.ml_live_desconectar() from public, anon;
grant execute on function public.ml_live_dia(jsonb)    to authenticated;
grant execute on function public.ml_live_desconectar() to authenticated;

commit;

-- ════════════════════════════════════════════════════════════════════
-- ROLLBACK (manual). Borra los datos de Mercado Libre Live (no toca
-- orders ni nada fuera de ml_*; ml_sku_map / ml_norm son de otro módulo):
--   alter publication supabase_realtime drop table public.ml_ventas;
--   drop function if exists public.ml_live_dia(jsonb);
--   drop function if exists public.ml_live_desconectar();
--   drop function if exists public.ml_fn_iso_ar(timestamptz);
--   drop function if exists public.ml_fn_oauth_state_crear(text, text, uuid);
--   drop function if exists public.ml_fn_oauth_state_consumir(text);
--   drop function if exists public.ml_fn_token_guardar(text, text, integer, text);
--   drop function if exists public.ml_fn_token_renovado(text, text, integer, text);
--   drop function if exists public.ml_fn_token_tomar_lease(integer);
--   drop function if exists public.ml_fn_token_soltar_lease();
--   drop function if exists public.ml_fn_cuenta_conectar(bigint, text, text, bigint, text);
--   drop function if exists public.ml_fn_cuenta_estado(text, text);
--   drop function if exists public.ml_fn_cuenta_anunciante(bigint);
--   drop function if exists public.ml_fn_notif_registrar(jsonb);
--   drop function if exists public.ml_fn_notif_procesada(bigint, text);
--   drop function if exists public.ml_fn_upsert_pedidos(jsonb);
--   drop function if exists public.ml_fn_upsert_ads(date, jsonb);
--   drop function if exists public.ml_fn_upsert_items_cache(jsonb);
--   drop function if exists public.ml_fn_items_sin_cache(timestamptz, integer);
--   drop function if exists public.ml_fn_sync_reclamar(boolean);
--   drop function if exists public.ml_fn_sync_fin(bigint, boolean, boolean, text, jsonb);
--   drop function if exists public.ml_fn_log(text, boolean, jsonb);
--   drop table if exists public.ml_venta_items, public.ml_ventas, public.ml_items_cache,
--     public.ml_ads_dia, public.ml_notificaciones, public.ml_sync_log,
--     public.ml_oauth_state, public.ml_tokens, public.ml_cuenta;
-- ════════════════════════════════════════════════════════════════════

/* ════════════════════════════════════════════════════════════════════
   SMOKE TESTS — correr TODO junto en el SQL editor (como postgres).
   Van dentro de begin … rollback: no queda nada escrito. Usan el día
   2020-03-10 para no chocar con ventas reales. Si un ASSERT falla, la
   transacción aborta con el mensaje del caso.

   OJO: con la 0180 aplicada, ml_live_dia cuenta por date_created y
   suma las líneas, así que los pasos 3 y 4 de acá fallan a propósito.
   En ese caso correr los smoke tests del pie de la 0180 (los reemplazan).

begin;

-- 0) Sesión de un owner activo (auth.uid() lee request.jwt.claims) y cuenta de prueba.
select set_config('request.jwt.claims', json_build_object(
  'sub', (select id from public.profiles where role = 'owner' and active limit 1),
  'role', 'authenticated')::text, true);
update public.ml_cuenta
   set estado = 'ok', ml_user_id = 999000111, nickname = 'PRUEBA', advertiser_id = 555,
       conectada_at = now(), ultima_sync_ads_at = now()
 where id = 1;

-- 1) Pedidos de prueba (hora Argentina = UTC-3).
--    #1 paid 17:40 → hora 17 · #2 cancelled 17:50 → no suma · #3 partially_refunded 09:05 → suma
--    #4 23:59:59 del día anterior → ayer, hora 23 · #5 00:00 justo → hoy, hora 0 · #6 sin pagar → no suma
select public.ml_fn_upsert_pedidos('[
  {"order_id": 9900000000001, "status": "paid", "date_closed": "2020-03-10T17:40:00.000-03:00",
   "last_updated": "2020-03-10T17:41:00.000-03:00", "total_amount": 1000, "paid_amount": 1000,
   "currency_id": "ARS", "tags": ["paid"],
   "items": [{"item_id": "MLATEST1", "titulo": "Mesa de prueba", "cantidad": 2, "precio_unitario": 500}]},
  {"order_id": 9900000000002, "status": "cancelled", "date_closed": "2020-03-10T17:50:00.000-03:00",
   "last_updated": "2020-03-10T18:00:00.000-03:00", "total_amount": 777,
   "items": [{"item_id": "MLATEST2", "cantidad": 1, "precio_unitario": 777}]},
  {"order_id": 9900000000003, "status": "partially_refunded", "date_closed": "2020-03-10T09:05:00.000-03:00",
   "last_updated": "2020-03-11T10:00:00.000-03:00", "total_amount": 250.50,
   "items": [{"item_id": "MLATEST1", "cantidad": 1, "precio_unitario": 250.50}]},
  {"order_id": 9900000000004, "status": "paid", "date_closed": "2020-03-10T02:59:59.000Z",
   "last_updated": "2020-03-10T03:00:00.000Z", "total_amount": 300,
   "items": [{"item_id": "MLATEST3", "cantidad": 3, "precio_unitario": 100}]},
  {"order_id": 9900000000005, "status": "paid", "date_closed": "2020-03-10T03:00:00.000Z",
   "last_updated": "2020-03-10T03:00:00.000Z", "total_amount": 50,
   "items": [{"item_id": "MLATEST3", "cantidad": 1, "precio_unitario": 50}]},
  {"order_id": 9900000000006, "status": "payment_required", "date_closed": null, "total_amount": 999,
   "items": [{"item_id": "MLATEST4", "cantidad": 1, "precio_unitario": 999}]}
]'::jsonb);
-- esperado: recibidos 6, cambiados 6, errores 0

-- 2) Publicidad: MLATEST1 con ads, MLATEST9 solo ads, MLATEST8 toda en cero (no cuenta).
select public.ml_fn_upsert_ads('2020-03-10', '[
  {"item_id": "MLATEST1", "impresiones": 1200, "clics": 40, "costo": 9000, "venta_directa": 240000,
   "venta_indirecta": 0, "venta_total": 240000, "unidades_directas": 2, "unidades_total": 2},
  {"item_id": "MLATEST9", "titulo": "Solo publicidad", "thumbnail": "https://x/9.jpg",
   "impresiones": 500, "clics": 5, "costo": 100.10},
  {"item_id": "MLATEST8", "impresiones": 0, "clics": 0, "costo": 0}
]'::jsonb);
-- esperado: 3

-- 3) Contrato y números de ml_live_dia.
do $$
declare r jsonb; p jsonb;
begin
  r := public.ml_live_dia('{"fecha":"2020-03-10"}');
  assert (select array_agg(k order by k) from jsonb_object_keys(r) k)
       = array['ads','ahora','cuenta','fecha','horas_ayer','horas_hoy','productos','ventas'], 'claves de primer nivel';
  assert (select array_agg(k order by k) from jsonb_object_keys(r->'cuenta') k)
       = array['conectada_at','estado','nickname','publicidad','ultima_sync_ads_at','ultima_sync_at','ultimo_error'], 'claves de cuenta';
  assert (select array_agg(k order by k) from jsonb_object_keys(r->'ventas') k)
       = array['bruta','pedidos','unidades'], 'claves de ventas';
  assert (select array_agg(k order by k) from jsonb_object_keys(r->'ads') k)
       = array['clics','costo','disponible','impresiones','unidades_directas','unidades_indirectas',
               'venta_directa','venta_indirecta','venta_total'], 'claves de ads';
  assert r->>'fecha' = '2020-03-10', 'fecha';
  assert r->>'ahora' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}-03:00$', 'ahora con offset -03:00';
  assert jsonb_array_length(r->'horas_hoy') = 24 and jsonb_array_length(r->'horas_ayer') = 24, '24 horas';
  assert (r->'horas_hoy'->>17)::numeric = 1000,  'la venta de las 17:40 va en la hora 17 (la cancelada no suma)';
  assert (r->'horas_hoy'->>9)::numeric  = 250.50, 'partially_refunded suma';
  assert (r->'horas_hoy'->>0)::numeric  = 50,    '00:00 Argentina es la hora 0 de hoy';
  assert (r->'horas_ayer'->>23)::numeric = 300,  '23:59:59 Argentina del dia anterior va a ayer, hora 23';
  assert (r->'ventas'->>'bruta')::numeric = 1300.50, 'bruta sin canceladas ni sin pagar';
  assert (r->'ventas'->>'pedidos')::int  = 3, 'pedidos';
  assert (r->'ventas'->>'unidades')::int = 4, 'unidades';
  assert (r->'ads'->>'disponible')::boolean, 'ads disponibles';
  assert (r->'ads'->>'impresiones')::int = 1700 and (r->'ads'->>'clics')::int = 45, 'totales de ads';
  assert jsonb_array_length(r->'productos') = 3, 'productos: MLATEST1, MLATEST3 y MLATEST9 (ni la cancelada ni la fila en cero)';
  select e into p from jsonb_array_elements(r->'productos') e where e->>'item_id' = 'MLATEST1';
  assert (p->>'vendido')::numeric = 1250.50 and (p->>'unidades')::int = 3, 'MLATEST1 vendido/unidades';
  assert (p->'ads'->>'clics')::int = 40 and p->>'titulo' = 'Mesa de prueba', 'MLATEST1 ads y titulo del pedido';
  select e into p from jsonb_array_elements(r->'productos') e where e->>'item_id' = 'MLATEST3';
  assert (p->>'vendido')::numeric = 50 and jsonb_typeof(p->'ads') = 'null', 'MLATEST3 sin publicidad → ads null';
  select e into p from jsonb_array_elements(r->'productos') e where e->>'item_id' = 'MLATEST9';
  assert (p->>'vendido')::numeric = 0 and p->>'titulo' = 'Solo publicidad', 'MLATEST9 solo publicidad';
end $$;

-- 4) Un dato viejo no pisa al nuevo; una cancelación posterior sí saca la venta.
select public.ml_fn_upsert_pedidos('[{"order_id": 9900000000001, "status": "cancelled",
  "date_closed": "2020-03-10T17:40:00.000-03:00", "last_updated": "2020-03-10T17:00:00.000-03:00",
  "total_amount": 1000, "items": []}]'::jsonb);            -- esperado: cambiados 0, sin_cambios 1
select public.ml_fn_upsert_pedidos('[{"order_id": 9900000000003, "status": "partially_refunded",
  "date_closed": "2020-03-10T09:05:00.000-03:00", "last_updated": "2020-03-11T10:00:00.000-03:00",
  "total_amount": 250.50, "tags": [],
  "items": [{"item_id": "MLATEST1", "cantidad": 1, "precio_unitario": 250.50}]}]'::jsonb); -- esperado: sin_cambios 1
select public.ml_fn_upsert_pedidos('[{"order_id": 9900000000001, "status": "cancelled",
  "date_closed": "2020-03-10T17:40:00.000-03:00", "last_updated": "2020-03-10T20:00:00.000-03:00",
  "total_amount": 1000, "items": [{"item_id": "MLATEST1", "cantidad": 2, "precio_unitario": 500}]}]'::jsonb);
do $$ begin
  assert (public.ml_live_dia('{"fecha":"2020-03-10"}')->'horas_hoy'->>17)::numeric = 0, 'cancelada despues: hora 17 en 0';
end $$;

-- 5) Fecha por defecto = hoy en Argentina; fecha mal escrita = 22023.
do $$ begin
  assert public.ml_live_dia('{}')->>'fecha' = to_char((now() at time zone 'America/Argentina/Buenos_Aires')::date, 'YYYY-MM-DD'), 'hoy AR';
  begin perform public.ml_live_dia('{"fecha":"10/03/2020"}'); raise exception 'debia fallar';
  exception when invalid_parameter_value then null; end;
end $$;

-- 6) Webhook: válido, repetido, de otra cuenta.
select public.ml_fn_notif_registrar('{"_id":"n-prueba-1","resource":"/orders/9900000000001","user_id":999000111,"topic":"orders_v2","application_id":1,"attempts":1}');  -- id
select public.ml_fn_notif_registrar('{"_id":"n-prueba-1","resource":"/orders/9900000000001","user_id":999000111,"topic":"orders_v2","application_id":1,"attempts":2}');  -- null
select public.ml_fn_notif_registrar('{"_id":"n-prueba-2","resource":"/orders/9900000000001","user_id":123,"topic":"orders_v2","application_id":1,"attempts":1}');        -- null
update public.ml_cuenta set estado = 'error' where id = 1;
select public.ml_fn_notif_registrar('{"_id":"n-prueba-3","resource":"/orders/9900000000001","user_id":999000111,"topic":"orders_v2","application_id":1,"attempts":1}');  -- id ('error' se acepta)
update public.ml_cuenta set estado = 'reautorizar' where id = 1;
select public.ml_fn_notif_registrar('{"_id":"n-prueba-4","resource":"/orders/9900000000001","user_id":999000111,"topic":"orders_v2","application_id":1,"attempts":1}');  -- null
update public.ml_cuenta set estado = 'ok' where id = 1;

-- 7) Tokens y lease: un solo renovador, y nadie renueva un token que no está por vencer.
select public.ml_fn_token_guardar('AT-prueba', 'RT-prueba', 60, 'offline_access read');
select public.ml_fn_token_tomar_lease(30);   -- true
select public.ml_fn_token_tomar_lease(30);   -- false (ya lo tiene otro)
select public.ml_fn_token_guardar('AT-prueba-2', 'RT-prueba-2', 21600, null);   -- guarda y libera
select public.ml_fn_token_tomar_lease(30);   -- false (falta mucho para vencer)
select public.ml_fn_token_renovado('AT-prueba-3', null, 21600, null);   -- fecha (conserva RT-prueba-2)

-- 8) Sync: reclama una vez; la segunda dice 'en_curso'.
select public.ml_fn_sync_reclamar(false);    -- reclamada true + log_id
select public.ml_fn_sync_reclamar(true);     -- reclamada false, motivo en_curso

-- 9) OAuth state: un solo uso.
select public.ml_fn_oauth_state_crear(repeat('s', 43), repeat('v', 86), null);
select public.ml_fn_oauth_state_consumir(repeat('s', 43));   -- {"code_verifier": "vvv…", …}
select public.ml_fn_oauth_state_consumir(repeat('s', 43));   -- null

-- 10) Permisos.
select has_function_privilege('authenticated', 'public.ml_fn_upsert_pedidos(jsonb)', 'execute') as debe_ser_false_1,
       has_function_privilege('anon',          'public.ml_live_dia(jsonb)',          'execute') as debe_ser_false_2,
       has_table_privilege   ('authenticated', 'public.ml_tokens',      'select')               as debe_ser_false_3,
       has_table_privilege   ('authenticated', 'public.ml_oauth_state', 'select')               as debe_ser_false_4,
       has_table_privilege   ('authenticated', 'public.ml_ventas',      'insert')               as debe_ser_false_5,
       has_function_privilege('authenticated', 'public.ml_live_dia(jsonb)',          'execute') as debe_ser_true_1,
       exists (select 1 from pg_publication_tables
                where pubname = 'supabase_realtime' and tablename = 'ml_ventas')                as debe_ser_true_2;

-- 11) Un usuario que no es owner/admin recibe 42501.
do $$ begin
  perform set_config('request.jwt.claims', json_build_object('sub',
    (select id from public.profiles where role not in ('owner','admin') and active limit 1))::text, true);
  begin perform public.ml_live_dia('{}'); raise exception 'debia fallar';
  exception when insufficient_privilege then null; end;
end $$;

-- 12) Desconectar (owner): borra tokens, no borra ventas.
select set_config('request.jwt.claims', json_build_object(
  'sub', (select id from public.profiles where role = 'owner' and active limit 1))::text, true);
select public.ml_live_desconectar();
-- Una renovación que termina después de desconectar no resucita la fila ni pisa el estado.
select public.ml_fn_token_renovado('AT-tarde', 'RT-tarde', 21600, null) as debe_ser_null;
select public.ml_fn_cuenta_estado('reautorizar', 'tarde');
select (select count(*) from public.ml_tokens) as tokens_0,
       (select estado from public.ml_cuenta where id = 1) as desconectada,
       (select count(*) from public.ml_ventas where order_id between 9900000000001 and 9900000000006) as ventas_6;

rollback;
   ════════════════════════════════════════════════════════════════════ */
