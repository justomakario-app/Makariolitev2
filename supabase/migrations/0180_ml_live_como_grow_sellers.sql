-- ════════════════════════════════════════════════════════════════════
-- 0180 — Mercado Libre Live: los números del día como Grow Sellers
-- ════════════════════════════════════════════════════════════════════
-- La pantalla de Grow Sellers ("Ventas de hoy en vivo") es la referencia
-- del dueño. Para que los dos paneles den lo mismo, ml_live_dia cambia
-- cuatro cosas (nada más):
--
--   1. Día y hora de una venta = date_created en hora Argentina (antes:
--      date_closed). Si un pedido viniera sin date_created, se usa
--      date_closed para no perderlo.
--   2. Facturación bruta y curva por hora = Σ cantidad × precio unitario
--      de las líneas (antes: Σ total_amount). Así no entra el envío ni
--      otros cargos del pedido.
--   3. "productos" = solo lo vendido en el día (antes: también los que
--      solo tuvieron publicidad, con vendido 0).
--   4. ads y productos[].ads traen unidades_total = unidades directas +
--      indirectas (el units_quantity de ML). Grow Sellers usa ese número
--      para "Cantidad de ventas" y "Conversión".
--
-- El resto queda igual: quién puede leer (owner/admin activo), la fecha
-- por defecto (hoy en Argentina), los estados que suman (paid y
-- partially_refunded), la cuenta, la publicidad "disponible", las claves
-- que ya existían y los permisos.
--
-- Las Edge Functions ya guardan date_created (ml_sync y ml_webhook arman
-- el pedido mínimo con ese campo) y ml_sync ya busca pedidos cerrados
-- desde ayer 00:00: un pedido creado ayer o hoy siempre se cierra después
-- de creado, así que ninguna venta del día queda afuera.
--
-- El front (ml-live-motor.js) funciona con o sin esta migración: si falta
-- unidades_total la calcula, y el ranking descarta lo que no se vendió.
--
-- Depende de: 0179 (tablas ml_* y ml_live_dia).
-- Rollback y smoke tests al pie (reemplazan a los de la 0179).
-- ════════════════════════════════════════════════════════════════════

begin;

-- ── 1. Índice para el nuevo filtro del día ──────────────────────────────
-- La función filtra por esta misma expresión, así que el índice se usa.
create index if not exists ix_ml_ventas_dia_venta
  on public.ml_ventas ((coalesce(date_created, date_closed)));

comment on table public.ml_ventas is
  '0179/0180: pedidos de Mercado Libre, sin datos del comprador. Venta del día = date_created (o date_closed si falta) en el día, hora Argentina, y status paid/partially_refunded. Facturación = Σ cantidad × precio_unitario de ml_venta_items. Está en supabase_realtime.';

-- ── 2. ml_live_dia ──────────────────────────────────────────────────────
-- Contrato de la spec 4.1, con los cambios de arriba marcados "0180".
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
  -- 0180: hora de creación del pedido y Σ cantidad × precio de sus líneas.
  select coalesce(jsonb_agg(coalesce(s.total, 0) order by g.h), '[]'::jsonb) into v_horas_hoy
    from generate_series(0, 23) g(h)
    left join (
      select extract(hour from (coalesce(v.date_created, v.date_closed) at time zone c_tz))::int as h,
             sum(i.cantidad * i.precio_unitario) as total
        from public.ml_ventas v
        join public.ml_venta_items i on i.order_id = v.order_id
       where coalesce(v.date_created, v.date_closed) >= v_desde
         and coalesce(v.date_created, v.date_closed) <  v_hasta
         and v.status in ('paid', 'partially_refunded')
       group by 1
    ) s on s.h = g.h;

  select coalesce(jsonb_agg(coalesce(s.total, 0) order by g.h), '[]'::jsonb) into v_horas_ay
    from generate_series(0, 23) g(h)
    left join (
      select extract(hour from (coalesce(v.date_created, v.date_closed) at time zone c_tz))::int as h,
             sum(i.cantidad * i.precio_unitario) as total
        from public.ml_ventas v
        join public.ml_venta_items i on i.order_id = v.order_id
       where coalesce(v.date_created, v.date_closed) >= v_desde_ay
         and coalesce(v.date_created, v.date_closed) <  v_desde
         and v.status in ('paid', 'partially_refunded')
       group by 1
    ) s on s.h = g.h;

  -- Totales de venta del día. 0180: bruta = Σ cantidad × precio de las líneas.
  with dia as (
    select v.order_id
      from public.ml_ventas v
     where coalesce(v.date_created, v.date_closed) >= v_desde
       and coalesce(v.date_created, v.date_closed) <  v_hasta
       and v.status in ('paid', 'partially_refunded')
  ), lin as (
    select i.cantidad, i.precio_unitario
      from public.ml_venta_items i
      join dia d on d.order_id = i.order_id
  )
  select jsonb_build_object(
           'bruta',    coalesce((select sum(cantidad * precio_unitario) from lin), 0),
           'pedidos',  (select count(*) from dia),
           'unidades', coalesce((select sum(cantidad) from lin), 0))
    into v_ventas;

  -- Publicidad del día. Una fila toda en cero no cuenta como "tuvo publicidad".
  select exists (
    select 1 from public.ml_ads_dia a
     where a.fecha = v_fecha
       and (a.impresiones > 0 or a.clics > 0 or a.costo > 0 or a.venta_directa > 0
            or a.venta_indirecta > 0 or a.unidades_total > 0)
  ) into v_hay_ads;
  v_disp := v_c.advertiser_id is not null and (v_hay_ads or v_c.ultima_sync_ads_at is not null);

  -- 0180: unidades_total = units_quantity de ML. Si una fila lo trajo en 0
  -- pero sí trajo directas/indirectas, vale la suma de esas dos.
  select jsonb_build_object(
           'disponible',          v_disp,
           'impresiones',         coalesce(sum(a.impresiones), 0),
           'clics',               coalesce(sum(a.clics), 0),
           'costo',               coalesce(sum(a.costo), 0),
           'venta_directa',       coalesce(sum(a.venta_directa), 0),
           'venta_indirecta',     coalesce(sum(a.venta_indirecta), 0),
           'venta_total',         coalesce(sum(a.venta_total), 0),
           'unidades_directas',   coalesce(sum(a.unidades_directas), 0),
           'unidades_indirectas', coalesce(sum(a.unidades_indirectas), 0),
           'unidades_total',      coalesce(sum(greatest(a.unidades_total,
                                    a.unidades_directas + a.unidades_indirectas)), 0))
    into v_ads
    from public.ml_ads_dia a
   where a.fecha = v_fecha;

  -- Productos. 0180: solo los vendidos en el día; la publicidad se pega
  -- al producto si la tuvo (los que solo tuvieron publicidad no entran).
  with vend as (
    select i.item_id,
           sum(i.cantidad * i.precio_unitario) as vendido,
           sum(i.cantidad)                     as unidades,
           max(i.titulo)                       as titulo
      from public.ml_venta_items i
      join public.ml_ventas v on v.order_id = i.order_id
     where coalesce(v.date_created, v.date_closed) >= v_desde
       and coalesce(v.date_created, v.date_closed) <  v_hasta
       and v.status in ('paid', 'partially_refunded')
       and i.item_id is not null
     group by i.item_id
  ), pub as (
    select a.*
      from public.ml_ads_dia a
     where a.fecha = v_fecha
       and (a.impresiones > 0 or a.clics > 0 or a.costo > 0 or a.venta_directa > 0
            or a.venta_indirecta > 0 or a.unidades_total > 0)
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'item_id',   vend.item_id,
           'titulo',    coalesce(c.titulo, vend.titulo, pub.titulo),
           'thumbnail', coalesce(c.thumbnail, pub.thumbnail),
           'permalink', coalesce(c.permalink, pub.permalink),
           'vendido',   round(vend.vendido, 2),
           'unidades',  vend.unidades,
           'ads',       case when pub.item_id is null then null else jsonb_build_object(
                          'impresiones',       pub.impresiones,
                          'clics',             pub.clics,
                          'costo',             pub.costo,
                          'venta_directa',     pub.venta_directa,
                          'unidades_directas', pub.unidades_directas,
                          'unidades_total',    greatest(pub.unidades_total,
                                                 pub.unidades_directas + pub.unidades_indirectas)) end)
           order by vend.vendido desc, coalesce(pub.venta_directa, 0) desc, vend.item_id),
         '[]'::jsonb)
    into v_prods
    from vend
    left join pub on pub.item_id = vend.item_id
    left join public.ml_items_cache c on c.item_id = vend.item_id;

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

-- ── 3. Permisos (los mismos de la 0179) ─────────────────────────────────
-- create or replace conserva los grants, pero se re-emiten por si acaso.
revoke all on function public.ml_live_dia(jsonb) from public, anon;
grant execute on function public.ml_live_dia(jsonb) to authenticated;

commit;

-- ════════════════════════════════════════════════════════════════════
-- ROLLBACK (manual). Vuelve a los números de la 0179:
--   1) Correr de nuevo el bloque "create or replace function
--      public.ml_live_dia" de 0179_ml_live.sql (sección 6.1) y sus
--      revoke/grant de la sección 7.
--   2) drop index if exists public.ix_ml_ventas_dia_venta;
--   3) comment on table public.ml_ventas is '0179: pedidos de Mercado
--      Libre, sin datos del comprador. Venta del día = date_closed en el
--      día (hora Argentina) y status paid/partially_refunded. Está en
--      supabase_realtime.';
-- No borra datos: solo cambia cómo se cuentan.
-- ════════════════════════════════════════════════════════════════════

/* ════════════════════════════════════════════════════════════════════
   SMOKE TESTS — correr TODO junto en el SQL editor (como postgres).
   Reemplazan a los de la 0179 (los pasos 3 y 4 de aquella esperan los
   números viejos). Van dentro de begin … rollback: no queda nada
   escrito. Usan el día 2020-03-10 para no chocar con ventas reales.
   Si un ASSERT falla, la transacción aborta con el mensaje del caso.

begin;

-- 0) Sesión de un owner activo (auth.uid() lee request.jwt.claims) y cuenta de prueba.
select set_config('request.jwt.claims', json_build_object(
  'sub', (select id from public.profiles where role = 'owner' and active limit 1),
  'role', 'authenticated')::text, true);
update public.ml_cuenta
   set estado = 'ok', ml_user_id = 999000111, nickname = 'PRUEBA', advertiser_id = 555,
       conectada_at = now(), ultima_sync_ads_at = now()
 where id = 1;

-- 1) Pedidos de prueba (hora Argentina = UTC-3). Cuenta la hora de CREACIÓN.
--    #1 paid creado 17:38 → hora 17 · #2 cancelled → no suma
--    #3 partially_refunded creado 09:04 → suma en la hora 9
--    #4 creado 23:59:59 del día anterior y cerrado hoy 13:00 → ayer, hora 23 (no hoy)
--    #5 creado 00:00 justo → hoy, hora 0 · #6 sin pagar → no suma
--    #7 total_amount 150 con envío, líneas 1 × 120 → suma 120, no 150
--    #8 sin date_created, cerrado 15:30 → usa date_closed, hora 15
select public.ml_fn_upsert_pedidos('[
  {"order_id": 9900000000001, "status": "paid", "date_created": "2020-03-10T17:38:00.000-03:00",
   "date_closed": "2020-03-10T17:40:00.000-03:00", "last_updated": "2020-03-10T17:41:00.000-03:00",
   "total_amount": 1000, "paid_amount": 1000, "currency_id": "ARS", "tags": ["paid"],
   "items": [{"item_id": "MLATEST1", "titulo": "Mesa de prueba", "cantidad": 2, "precio_unitario": 500}]},
  {"order_id": 9900000000002, "status": "cancelled", "date_created": "2020-03-10T17:49:00.000-03:00",
   "date_closed": "2020-03-10T17:50:00.000-03:00", "last_updated": "2020-03-10T18:00:00.000-03:00",
   "total_amount": 777,
   "items": [{"item_id": "MLATEST2", "cantidad": 1, "precio_unitario": 777}]},
  {"order_id": 9900000000003, "status": "partially_refunded", "date_created": "2020-03-10T09:04:00.000-03:00",
   "date_closed": "2020-03-10T09:05:00.000-03:00", "last_updated": "2020-03-11T10:00:00.000-03:00",
   "total_amount": 250.50,
   "items": [{"item_id": "MLATEST1", "cantidad": 1, "precio_unitario": 250.50}]},
  {"order_id": 9900000000004, "status": "paid", "date_created": "2020-03-10T02:59:59.000Z",
   "date_closed": "2020-03-10T16:00:00.000Z", "last_updated": "2020-03-10T16:00:00.000Z",
   "total_amount": 300,
   "items": [{"item_id": "MLATEST3", "cantidad": 3, "precio_unitario": 100}]},
  {"order_id": 9900000000005, "status": "paid", "date_created": "2020-03-10T03:00:00.000Z",
   "date_closed": "2020-03-10T03:00:30.000Z", "last_updated": "2020-03-10T03:00:30.000Z",
   "total_amount": 50,
   "items": [{"item_id": "MLATEST3", "cantidad": 1, "precio_unitario": 50}]},
  {"order_id": 9900000000006, "status": "payment_required", "date_created": "2020-03-10T12:00:00.000-03:00",
   "date_closed": null, "total_amount": 999,
   "items": [{"item_id": "MLATEST4", "cantidad": 1, "precio_unitario": 999}]},
  {"order_id": 9900000000007, "status": "paid", "date_created": "2020-03-10T12:10:00.000-03:00",
   "date_closed": "2020-03-10T12:11:00.000-03:00", "last_updated": "2020-03-10T12:11:00.000-03:00",
   "total_amount": 150,
   "items": [{"item_id": "MLATEST3", "cantidad": 1, "precio_unitario": 120}]},
  {"order_id": 9900000000008, "status": "paid",
   "date_closed": "2020-03-10T15:30:00.000-03:00", "last_updated": "2020-03-10T15:30:00.000-03:00",
   "total_amount": 30,
   "items": [{"item_id": "MLATEST3", "cantidad": 1, "precio_unitario": 30}]}
]'::jsonb);
-- esperado: recibidos 8, cambiados 8, errores 0

-- 2) Publicidad: MLATEST1 con ads (2 directas + 1 indirecta), MLATEST9 solo
--    ads (sin unidades_total pero con 1 directa), MLATEST8 toda en cero.
select public.ml_fn_upsert_ads('2020-03-10', '[
  {"item_id": "MLATEST1", "impresiones": 1200, "clics": 40, "costo": 9000, "venta_directa": 240000,
   "venta_indirecta": 15000, "venta_total": 255000, "unidades_directas": 2,
   "unidades_indirectas": 1, "unidades_total": 3},
  {"item_id": "MLATEST9", "titulo": "Solo publicidad", "thumbnail": "https://x/9.jpg",
   "impresiones": 500, "clics": 5, "costo": 100.10, "unidades_directas": 1},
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
               'unidades_total','venta_directa','venta_indirecta','venta_total'], 'claves de ads';
  assert r->>'fecha' = '2020-03-10', 'fecha';
  assert r->>'ahora' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}-03:00$', 'ahora con offset -03:00';
  assert jsonb_array_length(r->'horas_hoy') = 24 and jsonb_array_length(r->'horas_ayer') = 24, '24 horas';
  assert (r->'horas_hoy'->>17)::numeric = 1000,   'creado 17:38 va en la hora 17 (la cancelada no suma)';
  assert (r->'horas_hoy'->>9)::numeric  = 250.50, 'partially_refunded suma';
  assert (r->'horas_hoy'->>0)::numeric  = 50,     '00:00 Argentina es la hora 0 de hoy';
  assert (r->'horas_hoy'->>12)::numeric = 120,    'suma las lineas (120), no el total con envio (150)';
  assert (r->'horas_hoy'->>15)::numeric = 30,     'sin date_created usa date_closed';
  assert (r->'horas_hoy'->>13)::numeric = 0,      'cerrado hoy pero creado ayer: no va en hoy';
  assert (r->'horas_ayer'->>23)::numeric = 300,   'creado 23:59:59 del dia anterior va a ayer, hora 23';
  assert (r->'ventas'->>'bruta')::numeric = 1450.50, 'bruta = lineas de los pedidos creados hoy';
  assert (r->'ventas'->>'pedidos')::int  = 5, 'pedidos';
  assert (r->'ventas'->>'unidades')::int = 6, 'unidades';
  assert (select sum(x::numeric) from jsonb_array_elements_text(r->'horas_hoy') x)
       = (r->'ventas'->>'bruta')::numeric, 'la curva suma lo mismo que la bruta';
  assert (r->'ads'->>'disponible')::boolean, 'ads disponibles';
  assert (r->'ads'->>'impresiones')::int = 1700 and (r->'ads'->>'clics')::int = 45, 'totales de ads';
  assert (r->'ads'->>'unidades_directas')::int = 3, 'unidades directas';
  assert (r->'ads'->>'unidades_total')::int = 4, 'unidades_total = 3 (ML) + 1 (directas sin total)';
  assert jsonb_array_length(r->'productos') = 2, 'productos: solo MLATEST1 y MLATEST3 (ni la cancelada, ni sin pagar, ni solo publicidad)';
  assert r->'productos'->0->>'item_id' = 'MLATEST1', 'el que mas vendio va primero';
  assert (select sum((e->>'vendido')::numeric) from jsonb_array_elements(r->'productos') e)
       = (r->'ventas'->>'bruta')::numeric, 'los productos suman lo mismo que la bruta';
  select e into p from jsonb_array_elements(r->'productos') e where e->>'item_id' = 'MLATEST1';
  assert (p->>'vendido')::numeric = 1250.50 and (p->>'unidades')::int = 3, 'MLATEST1 vendido/unidades';
  assert (p->'ads'->>'clics')::int = 40 and p->>'titulo' = 'Mesa de prueba', 'MLATEST1 ads y titulo del pedido';
  assert (p->'ads'->>'unidades_total')::int = 3, 'MLATEST1 unidades_total de publicidad';
  select e into p from jsonb_array_elements(r->'productos') e where e->>'item_id' = 'MLATEST3';
  assert (p->>'vendido')::numeric = 200 and (p->>'unidades')::int = 3, 'MLATEST3: 50 + 120 + 30 (el de ayer no)';
  assert jsonb_typeof(p->'ads') = 'null', 'MLATEST3 sin publicidad → ads null';
end $$;

-- 4) Un dato viejo no pisa al nuevo; una cancelación posterior sí saca la venta.
select public.ml_fn_upsert_pedidos('[{"order_id": 9900000000001, "status": "cancelled",
  "date_created": "2020-03-10T17:38:00.000-03:00",
  "date_closed": "2020-03-10T17:40:00.000-03:00", "last_updated": "2020-03-10T17:00:00.000-03:00",
  "total_amount": 1000, "items": []}]'::jsonb);            -- esperado: cambiados 0, sin_cambios 1
select public.ml_fn_upsert_pedidos('[{"order_id": 9900000000003, "status": "partially_refunded",
  "date_created": "2020-03-10T09:04:00.000-03:00",
  "date_closed": "2020-03-10T09:05:00.000-03:00", "last_updated": "2020-03-11T10:00:00.000-03:00",
  "total_amount": 250.50, "tags": [],
  "items": [{"item_id": "MLATEST1", "cantidad": 1, "precio_unitario": 250.50}]}]'::jsonb); -- esperado: sin_cambios 1
select public.ml_fn_upsert_pedidos('[{"order_id": 9900000000001, "status": "cancelled",
  "date_created": "2020-03-10T17:38:00.000-03:00",
  "date_closed": "2020-03-10T17:40:00.000-03:00", "last_updated": "2020-03-10T20:00:00.000-03:00",
  "total_amount": 1000, "items": [{"item_id": "MLATEST1", "cantidad": 2, "precio_unitario": 500}]}]'::jsonb);
do $$
declare r jsonb := public.ml_live_dia('{"fecha":"2020-03-10"}');
begin
  assert (r->'horas_hoy'->>17)::numeric = 0, 'cancelada despues: hora 17 en 0';
  assert (r->'ventas'->>'bruta')::numeric = 450.50, 'cancelada despues: sale de la bruta';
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

-- 10) Permisos e índice.
select has_function_privilege('authenticated', 'public.ml_fn_upsert_pedidos(jsonb)', 'execute') as debe_ser_false_1,
       has_function_privilege('anon',          'public.ml_live_dia(jsonb)',          'execute') as debe_ser_false_2,
       has_table_privilege   ('authenticated', 'public.ml_tokens',      'select')               as debe_ser_false_3,
       has_table_privilege   ('authenticated', 'public.ml_oauth_state', 'select')               as debe_ser_false_4,
       has_table_privilege   ('authenticated', 'public.ml_ventas',      'insert')               as debe_ser_false_5,
       has_function_privilege('authenticated', 'public.ml_live_dia(jsonb)',          'execute') as debe_ser_true_1,
       exists (select 1 from pg_publication_tables
                where pubname = 'supabase_realtime' and tablename = 'ml_ventas')                as debe_ser_true_2,
       exists (select 1 from pg_indexes
                where schemaname = 'public' and indexname = 'ix_ml_ventas_dia_venta')          as debe_ser_true_3;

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
       (select count(*) from public.ml_ventas where order_id between 9900000000001 and 9900000000008) as ventas_8;

rollback;
   ════════════════════════════════════════════════════════════════════ */
