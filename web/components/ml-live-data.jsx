/* ══ MERCADO LIBRE LIVE: la capa de datos ══

   Todo lo que el módulo le pide a Supabase pasa por acá:
     - ml_live_dia (RPC): el día completo, ya armado por el servidor.
     - ml_sync (Edge Function): trae lo nuevo de Mercado Libre.
     - ml_oauth (Edge Function): arranca la autorización y devuelve la URL.
     - ml_live_desconectar (RPC): solo el dueño.
     - Realtime propio sobre ml_ventas: canal dedicado, NO el
       subscribeRealtime global (ese recarga media app con cada cambio).

   El front nunca escribe en tablas: solo rpc y functions.invoke.

   Además guarda el "regreso" de Mercado Libre (?ml=conectado|error|
   cancelado) apenas carga la página, antes de que nadie toque la URL. La
   App lo usa al aterrizar (ver app.jsx) y lo consume con tomarRetorno(),
   que además limpia la URL con history.replaceState.

   Va todo dentro de una función para no dejar nombres de nivel superior
   en el scope compartido de los scripts babel (tests/checkjsx.js). */
window.ML_LIVE_DATA = window.ML_LIVE_DATA || (function () {
  const sb = () => window.SUPA;
  const motor = () => window.MlLiveMotor;

  /* ── Regreso de Mercado Libre ── */
  let retorno = null;
  try {
    if (motor() && typeof location !== 'undefined') retorno = motor().leerRetorno(location.search);
  } catch (e) { retorno = null; }

  function limpiarUrl() {
    try {
      const limpia = motor().limpiarBusqueda(location.search);
      window.history.replaceState(window.history.state, '', location.pathname + limpia + location.hash);
    } catch (e) { /* si no se puede, queda la query; no rompe nada */ }
  }
  /* ¿Volvimos de Mercado Libre? (sin consumirlo) */
  const hayRetorno = () => !!retorno;
  /* Lo devuelve una sola vez y deja la URL limpia. */
  function tomarRetorno() {
    const r = retorno;
    retorno = null;
    if (r) limpiarUrl();
    return r;
  }

  /* ── Errores ── */
  /* functions.invoke trae el cuerpo de la respuesta en error.context: de
     ahí sale el mensaje real (mismo patrón que invite_user en data.js). */
  async function errorDeInvoke(error) {
    try {
      const ctx = error && error.context;
      if (ctx && typeof ctx.json === 'function') {
        const body = await ctx.json();
        const cod = body && (body.error || body.mensaje);
        if (cod) {
          /* Los códigos cortos (por ejemplo 'sin_config') se traducen con el
             texto del motor; los mensajes que ya vienen en español, tal cual. */
          const M = motor();
          const txt = (M && M.textoMotivo && M.textoMotivo(cod)) || cod;
          return new Error(typeof txt === 'string' ? txt : 'Error del servidor');
        }
      }
    } catch (e) { /* cuerpo no JSON: queda el mensaje genérico */ }
    return new Error((error && error.message) || 'Error de conexión');
  }
  function sinCliente() {
    if (!sb()) throw new Error('Sin conexión con el servidor');
  }

  /* ── Llamadas ── */
  async function dia(fecha) {
    sinCliente();
    const { data, error } = await sb().rpc('ml_live_dia', { p_payload: fecha ? { fecha } : {} });
    if (error) throw new Error(error.message || 'No se pudo leer el día');
    return data;
  }
  async function sync(forzar) {
    sinCliente();
    const { data, error } = await sb().functions.invoke('ml_sync', { body: { forzar: !!forzar } });
    if (error) throw await errorDeInvoke(error);
    return data;
  }
  /* Devuelve la URL de autorización de Mercado Libre; la pantalla navega. */
  async function conectar() {
    sinCliente();
    const { data, error } = await sb().functions.invoke('ml_oauth', { body: { action: 'start' } });
    if (error) throw await errorDeInvoke(error);
    if (!data || !data.url) throw new Error('Mercado Libre no devolvió la dirección para autorizar');
    return data.url;
  }
  async function desconectar() {
    sinCliente();
    const { data, error } = await sb().rpc('ml_live_desconectar');
    if (error) throw new Error(error.message || 'No se pudo desconectar');
    return data;
  }

  /* ── Realtime propio sobre ml_ventas ──
     Cada cambio arma (o rearma) un timer: la ráfaga de cambios de una venta
     (pedido + pago + actualización) termina en UNA sola recarga, 2 s
     después del último. Devuelve la función para limpiar canal y timer.
     onEstado(true|false), opcional: avisa si el canal está unido o caído. */
  function suscribir(alCambiar, esperaMs, onEstado) {
    const client = sb();
    if (!client || typeof client.channel !== 'function') return function () {};
    const espera = Number.isFinite(esperaMs) ? esperaMs : 2000;
    let timer = null;
    let vivo = true;
    const disparar = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (vivo) { try { alCambiar(); } catch (e) { console.warn('[ml-live] realtime:', e); } }
      }, espera);
    };
    const avisar = (ok) => {
      if (vivo && typeof onEstado === 'function') { try { onEstado(ok); } catch (e) {} }
    };
    let ch = null;
    let unido = false;
    try {
      ch = client.channel('ml-live-rt-' + Date.now() + '-' + Math.floor(Math.random() * 1e6));
      ch.on('postgres_changes', { event: '*', schema: 'public', table: 'ml_ventas' }, disparar);
      /* realtime-js se vuelve a unir solo después de una caída (suspensión,
         Wi-Fi, pestaña en segundo plano), pero NO reenvía los cambios que se
         perdieron mientras estuvo caído. Por eso, cada SUBSCRIBED que no sea
         el primero (el montaje ya cargó) relee el día. */
      ch.subscribe((status) => {
        if (!vivo) return;
        if (status === 'SUBSCRIBED') {
          if (unido) disparar();
          unido = true;
          avisar(true);
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          avisar(false);
        }
      });
    } catch (e) {
      console.warn('[ml-live] no se pudo abrir el canal realtime:', e);
    }
    return function () {
      vivo = false;
      if (timer) { clearTimeout(timer); timer = null; }
      if (ch) { try { client.removeChannel(ch); } catch (e) {} ch = null; }
    };
  }

  return { dia, sync, conectar, desconectar, suscribir, hayRetorno, tomarRetorno };
})();
