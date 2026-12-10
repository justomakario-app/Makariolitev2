/* ══ MERCADO LIBRE LIVE: la pantalla ══

   Las ventas de hoy de la cuenta de Mercado Libre, casi en tiempo real:
   facturación, publicidad, curva por hora (hoy contra ayer) y los más
   vendidos del día. Spec: docs/mercado-libre-live.md (secciones 5.1 y 5.2).

   Las cuentas las hace window.MlLiveMotor (puro, con tests) y los datos
   los trae window.ML_LIVE_DATA. Acá solo hay pantalla y relojes:
     - al abrir: ml_live_dia de hoy y, sin esperarla, ml_sync;
     - realtime propio sobre ml_ventas (2 s de espera para juntar ráfagas);
     - cada 15 min, solo con la pestaña visible: ml_sync + recarga;
     - a medianoche (hora Argentina) pasa sola al día nuevo;
     - si falla la red, reintenta a los 2 min sin romper la pantalla.
   Todo eso se limpia al salir de la pantalla (canal, intervalos, timers y
   el gráfico).

   Nombres de nivel superior con prefijo Mll/mll: todos los scripts babel
   comparten scope (tests/checkjsx.js). */

const MLL_CADA_SYNC_MS = 15 * 60 * 1000;
const MLL_REINTENTO_MS = 2 * 60 * 1000;
/* Si ml_sync contesta "en_curso" (otra pestaña u otro usuario ya está
   sincronizando), se vuelve a pedir a los 30 s para traer publicidad, fotos
   y ultima_sync_at cuando esa corrida termine (no llegan por realtime). */
const MLL_EN_CURSO_MS = 30 * 1000;
const MLL_EN_CURSO_TOPE = 10;
/* Al volver a la pestaña, se relee el día si la última carga tiene más de 1 min. */
const MLL_RELEER_AL_VOLVER_MS = 60 * 1000;

/* Texto del toast de error: si el servidor ya trae una frase completa
   ("No se pudo…"), va sola; si no, con el prefijo de la acción. */
function mllTextoError(prefijo, e) {
  const m = (e && e.message) || '';
  return /^No (se pudo|pudimos)/.test(m) ? m : prefijo + ': ' + (m || 'error de conexión');
}

/* Iconos de línea fina de los indicadores, propios del módulo. Toman el
   color del texto (el principal, --ink). */
function MllGlifo({ n, s = 20 }) {
  const p = { width: s, height: s, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true };
  if (n === 'ojo') return <svg {...p}><path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="2.8"/></svg>;
  if (n === 'clic') return <svg {...p}><path d="M9 9l5 12 1.8-5.2L21 14 9 9z"/><path d="M7.2 2.2l.8 2.9M2.2 7.2l2.9.8M14 4.1l-2.1 2.1M4.1 14l2.1-2.1"/></svg>;
  if (n === 'sube') return <svg {...p}><path d="M3 17l5.5-5.5 4 4L21 7"/><path d="M15 7h6v6"/></svg>;
  if (n === 'carrito') return <svg {...p}><path d="M3 4h2.2l2.3 10.5a1.5 1.5 0 001.5 1.2h8.4a1.5 1.5 0 001.5-1.1L21 8H6.2"/><circle cx="9.5" cy="19.5" r="1.4"/><circle cx="17" cy="19.5" r="1.4"/></svg>;
  if (n === 'porcentaje') return <svg {...p}><path d="M19 5L5 19"/><circle cx="6.5" cy="6.5" r="2.5"/><circle cx="17.5" cy="17.5" r="2.5"/></svg>;
  return <Icon n={n} s={s}/>;
}

function MllCargando({ texto }) {
  return (
    <div className="mll-cargando">
      <span className="loader"/>
      {texto && <span>{texto}</span>}
    </div>
  );
}

/* Título centrado de cada uno de los tres bloques, con la línea fina debajo. */
function MllBloqueCab({ titulo }) {
  return <div className="mll-bloque-cab"><h2 className="mll-bloque-tit">{titulo}</h2></div>;
}

/* ── 1. Cabecera centrada: grilla 1fr | título | controles ── */
function MllCabecera({ nick, hora, enVivo, conectada, actualizando, onActualizar, puedeDesconectar, onDesconectar }) {
  return (
    <header className="mll-cabecera">
      <div className="mll-cab-lado" aria-hidden="true"/>
      <div className="mll-cab-centro">
        <div className="mll-titulo-fila">
          <h1 className="mll-titulo">Mercado Libre Live</h1>
          {nick && <span className="mll-nick">{nick}</span>}
        </div>
        <div className={'mll-actualizado' + (hora ? '' : ' mll-oculto')} aria-hidden={hora ? undefined : true}>
          <Icon n="clock" s={13}/>
          <span>Actualizado a las <b>{hora || '00:00'}</b></span>
        </div>
        <p className="mll-nota-cab">Las ventas entran al instante · la publicidad se actualiza cada 15 minutos</p>
      </div>
      <div className="mll-controles">
        {enVivo && (
          <span className="mll-envivo"><span className="mll-latido" aria-hidden="true"/>En vivo</span>
        )}
        {conectada && (
          <button className="btn-ghost mll-btn-actualizar" onClick={onActualizar} disabled={actualizando}>
            {actualizando ? <span className="loader mll-loader-chico"/> : <Icon n="refresh" s={13}/>}
            Actualizar
          </button>
        )}
        {puedeDesconectar && (
          <button className="mll-desconectar" onClick={onDesconectar}>Desconectar</button>
        )}
      </div>
    </header>
  );
}

/* ── 2. Tarjeta de facturación: píldora con la fecha larga y dos columnas ── */
function MllFacturacion({ ind, fecha, cargando }) {
  const M = window.MlLiveMotor;
  const larga = M.fechaLarga ? M.fechaLarga(fecha) : '';
  const columnas = [
    { k: 'bruta', label: 'Facturación bruta', valor: M.moneda(ind.bruta) },
    { k: 'ads', label: 'Facturación por publicidad', valor: ind.adsDisponible ? M.moneda(ind.porPublicidad) : '—' },
  ];
  return (
    <section className="card mll-fact" aria-label="Facturación del día">
      {larga && <span className="mll-fact-fecha">{larga}</span>}
      <div className="mll-fact-cols">
        {columnas.map((c) => (
          <div key={c.k} className={'mll-fact-col mll-fact-col-' + c.k}>
            <span className="mll-fact-label">{c.label}</span>
            {cargando
              ? <span className="mll-fact-cifra mll-fact-cargando"><span className="loader"/></span>
              : <span className="mll-fact-cifra">{c.valor}</span>}
          </div>
        ))}
      </div>
    </section>
  );
}

/* ── 3a. "Indicadores del día": 2 × 3 ── */
function MllIndicadores({ ind, cuenta }) {
  const M = window.MlLiveMotor;
  const sinAds = !ind.adsDisponible;
  /* "6,72 %" → "6,72" y el "%" aparte, más chico y gris. */
  const sinPct = (v) => M.porcentaje(v).replace(/\s*%$/, '');
  /* Mismas cuentas que Grow Sellers; cada etiqueta dice qué mide y el
     title (al pasar el mouse) da la fórmula. ACOS y TACOS (la última
     fila) llevan un renglón chico debajo, los dos, para que sus números
     queden a la misma altura. */
  const lista = [
    { k: 'imp',   label: 'Impresiones', ico: 'ojo', valor: M.entero(ind.impresiones),
      ayuda: 'Veces que se mostraron tus anuncios hoy' },
    { k: 'clics', label: 'Clics', ico: 'clic', valor: M.entero(ind.clics),
      ayuda: 'Clics en tus anuncios hoy' },
    { k: 'conv',  label: 'Conversión de publicidad', ico: 'sube', valor: sinPct(ind.conversion), pct: true,
      ayuda: 'Unidades vendidas por publicidad (directas + indirectas) / clics' },
    { k: 'unid',  label: 'Unidades por publicidad', ico: 'carrito', valor: M.entero(ind.unidadesAds),
      ayuda: 'Unidades vendidas por publicidad hoy: directas + indirectas' },
    { k: 'acos',  label: 'ACOS directo', ico: 'porcentaje', valor: sinPct(ind.acos), pct: true,
      sub: sinAds ? '' : `Según ML: ${M.porcentaje(ind.acosMl)}`,
      ayuda: 'Inversión en publicidad / venta directa por publicidad. Mercado Libre lo calcula sobre la venta total por publicidad (directa + indirecta): ese es el "Según ML".' },
    { k: 'tacos', label: 'TACOS', ico: 'porcentaje', valor: sinPct(ind.tacos), pct: true,
      sub: sinAds ? '' : 'Sobre la facturación',
      ayuda: 'Inversión en publicidad / facturación bruta del día' },
  ];
  const ultimaAds = cuenta && cuenta.ultima_sync_ads_at ? M.horaMinAR(cuenta.ultima_sync_ads_at) : '';
  return (
    <>
      <div className={'mll-inds' + (sinAds ? ' mll-inds-off' : '')}>
        {lista.map((x) => (
          <div key={x.k} className={'mll-ind mll-ind-' + x.k} title={x.ayuda}>
            <span className="mll-ind-ico"><MllGlifo n={x.ico} s={20}/></span>
            <span className="mll-ind-label">{x.label}</span>
            <span className="mll-ind-valor">
              {sinAds ? '—' : x.valor}
              {!sinAds && x.pct && <small className="mll-ind-pct">%</small>}
            </span>
            {x.sub !== undefined && <small className="mll-ind-sub">{x.sub}</small>}
          </div>
        ))}
      </div>
      {(sinAds || ultimaAds) && (
        <div className="mll-nota">
          {sinAds ? 'Publicidad no disponible' : `Publicidad leída a las ${ultimaAds} · puede demorar`}
        </div>
      )}
    </>
  );
}

/* Línea vertical fina en la hora que está bajo el mouse (plugin en línea,
   solo para este gráfico). */
const MLL_PLUGIN_LINEA = {
  id: 'mllLineaHora',
  beforeDatasetsDraw(chart) {
    const tt = chart.tooltip;
    const activos = tt && tt.getActiveElements ? tt.getActiveElements() : [];
    const a = (activos || []).find((x) => x && x.element && Number.isFinite(x.element.x));
    if (!a || !chart.chartArea) return;
    const { top, bottom } = chart.chartArea;
    const ctx = chart.ctx;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(a.element.x, top);
    ctx.lineTo(a.element.x, bottom);
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(10, 10, 10, 0.28)';
    ctx.stroke();
    ctx.restore();
  },
};

/* ── 3b. "Ventas por hora: hoy y ayer" (Chart.js global) ──
   El gráfico se crea una vez y después solo se le cambian los datos; se
   destruye al desmontar. Dataset 0 = Ayer, dataset 1 = Hoy. */
function MllGrafico({ hoy, ayer, cargando }) {
  const canvasRef = useRef(null);
  const chartRef = useRef(null);

  useEffect(() => {
    if (cargando || !window.Chart || !canvasRef.current) return;
    const M = window.MlLiveMotor;
    const ultimo = M.ultimoConDato(hoy);
    const radios = hoy.map((v, i) => (i === ultimo ? 7 : 0));
    const radiosHover = hoy.map((v, i) => (i === ultimo ? 8 : 5));
    if (chartRef.current) {
      const ch = chartRef.current;
      ch.data.datasets[0].data = ayer;
      ch.data.datasets[1].data = hoy;
      ch.data.datasets[1].pointRadius = radios;
      ch.data.datasets[1].pointHoverRadius = radiosHover;
      ch.update('none');
      return;
    }
    const css = getComputedStyle(document.documentElement);
    const v = (nombre, porDefecto) => (css.getPropertyValue(nombre) || '').trim() || porDefecto;
    const principal = v('--ink', '#0A0A0A');
    const gris = v('--ink-faint', '#C4C4C4');
    const tenue = v('--ink-muted', '#888888');
    const suave = v('--ink-soft', '#3A3A3A');
    const fuente = v('--font', 'sans-serif');
    const dos = (n) => (n < 10 ? '0' : '') + n;
    /* Leyenda con puntos limpios (sin el borde grueso de la línea). */
    const etiquetasBase = window.Chart.defaults && window.Chart.defaults.plugins
      && window.Chart.defaults.plugins.legend && window.Chart.defaults.plugins.legend.labels
      && window.Chart.defaults.plugins.legend.labels.generateLabels;
    const etiquetas = {
      usePointStyle: true, pointStyle: 'circle', boxWidth: 7, boxHeight: 7, padding: 14,
      color: suave, font: { family: fuente, size: 11, weight: '600' },
      sort: (a, b) => a.datasetIndex - b.datasetIndex,
    };
    if (typeof etiquetasBase === 'function') {
      etiquetas.generateLabels = (chart) => etiquetasBase(chart).map((it) => Object.assign(it, { lineWidth: 0 }));
    }
    try {
      chartRef.current = new window.Chart(canvasRef.current.getContext('2d'), {
        type: 'line',
        data: {
          labels: Array.from({ length: 24 }, (_, h) => dos(h)),
          datasets: [
            {
              label: 'Ayer', data: ayer, borderColor: gris, backgroundColor: gris,
              borderWidth: 3, cubicInterpolationMode: 'monotone',
              pointRadius: 0, pointHoverRadius: 4, pointHoverBorderWidth: 0,
              order: 2,
            },
            {
              label: 'Hoy', data: hoy, borderColor: principal, backgroundColor: principal,
              borderWidth: 3, cubicInterpolationMode: 'monotone', spanGaps: false,
              pointRadius: radios, pointHoverRadius: radiosHover,
              pointBackgroundColor: principal, pointBorderColor: '#fff', pointBorderWidth: 2,
              clip: 10,
              order: 1,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: false,
          interaction: { mode: 'index', intersect: false },
          layout: { padding: { top: 10, right: 10 } },
          scales: {
            x: {
              grid: { display: false },
              border: { display: false },
              ticks: { color: tenue, font: { family: fuente, size: 10 }, maxRotation: 0, autoSkip: true, autoSkipPadding: 6 },
            },
            y: {
              beginAtZero: true,
              min: 0,
              border: { display: false, dash: [2, 4] },
              grid: { color: 'rgba(0, 0, 0, 0.09)', drawTicks: false },
              title: { display: true, text: 'Ventas', color: tenue, font: { family: fuente, size: 11, weight: '600' } },
              ticks: { color: tenue, font: { family: fuente, size: 10 }, padding: 6, maxTicksLimit: 6, precision: 0, callback: (val) => M.entero(val) },
            },
          },
          plugins: {
            legend: { display: true, position: 'top', align: 'center', labels: etiquetas },
            tooltip: {
              backgroundColor: '#FFFFFF',
              borderColor: 'rgba(0, 0, 0, 0.11)',
              borderWidth: 1,
              titleColor: principal,
              bodyColor: suave,
              titleFont: { family: fuente, size: 12, weight: '700' },
              bodyFont: { family: fuente, size: 12 },
              padding: 10,
              cornerRadius: 6,
              boxPadding: 4,
              usePointStyle: true,
              caretSize: 0,
              itemSort: (a, b) => a.datasetIndex - b.datasetIndex,
              filter: (item) => item.raw !== null && item.raw !== undefined,
              callbacks: {
                title: (items) => `${dos(items && items[0] ? items[0].dataIndex : 0)} hs`,
                label: (ctx) => (ctx.raw === null || ctx.raw === undefined)
                  ? null
                  : `${ctx.dataset.label}: ${M.moneda(ctx.raw)}`,
                labelColor: (ctx) => ({ borderColor: ctx.dataset.borderColor, backgroundColor: ctx.dataset.borderColor, borderWidth: 0 }),
                labelPointStyle: () => ({ pointStyle: 'circle', rotation: 0 }),
              },
            },
          },
        },
        plugins: [MLL_PLUGIN_LINEA],
      });
    } catch (e) {
      console.error('[ml-live] gráfico:', e);
    }
  }, [hoy, ayer, cargando]);

  /* Al salir de la pantalla (o al pasar a "cargando") se destruye. */
  useEffect(() => () => {
    if (chartRef.current) { try { chartRef.current.destroy(); } catch (e) {} chartRef.current = null; }
  }, [cargando]);

  if (cargando) return <MllCargando/>;
  if (!window.Chart) return <div className="mll-vacio">No se pudo cargar el gráfico.</div>;
  return (
    <div className="mll-graf-cuerpo">
      <div className="mll-graf-lienzo">
        <canvas ref={canvasRef} aria-label="Ventas por hora, hoy contra ayer" role="img"/>
      </div>
    </div>
  );
}

/* ── 3c. "Más vendidos de hoy": todos los vendidos, con scroll propio ── */
function MllRanking({ lista, sinVentas }) {
  const M = window.MlLiveMotor;
  if (sinVentas) {
    return (
      <div className="mll-vacio">
        <Icon n="package" s={22}/>
        <span>Todavía no hay ventas hoy</span>
      </div>
    );
  }
  return (
    <div className="mll-rank-lista">
      {lista.map((p) => {
        const contenido = (
          <>
            <span className={'mll-puesto' + (p.puesto === 1 ? ' mll-puesto-1' : '')}>
              {p.puesto === 1 && <Icon n="flame" s={10}/>}#{p.puesto}
            </span>
            <div className="mll-prod-foto">
              {p.thumbnail
                ? <img src={p.thumbnail} alt="" loading="lazy" referrerPolicy="no-referrer"/>
                : <Icon n="package" s={18}/>}
            </div>
            <div className="mll-prod-info">
              <div className="mll-prod-id" title={p.item_id || ''}>{p.item_id || '—'}</div>
              <div className="mll-prod-tit" title={p.titulo || ''}>{p.titulo || 'Sin título'}</div>
              <div className="mll-prod-vend-fila">
                <span className="mll-prod-vend">Vendido: <b>{M.moneda(p.vendido)}</b></span>
                {p.ads && <span className="mll-pill-ads" title="Tuvo publicidad hoy"><i aria-hidden="true"/>Publicidad</span>}
              </div>
              <div className="mll-prod-met">
                <span>Unid.: {M.entero(p.unidades)}</span>
                {p.ads && <span>Imp.: {M.entero(p.ads.impresiones)}</span>}
                {p.ads && <span>Clics: {M.entero(p.ads.clics)}</span>}
                {p.ads && <span title="Unidades vendidas por publicidad / clics">Conv.: {M.porcentaje(p.conversion)}</span>}
              </div>
            </div>
          </>
        );
        return p.permalink
          ? <a key={p.item_id || p.puesto} className="mll-prod" href={p.permalink} target="_blank" rel="noopener noreferrer"
               title="Abrir la publicación en Mercado Libre">{contenido}</a>
          : <div key={p.item_id || p.puesto} className="mll-prod">{contenido}</div>;
      })}
    </div>
  );
}

/* ── La página ──
   Si el motor o la capa de datos no cargaron, se avisa en vez de tumbar la
   app (mismo criterio que el resto de los módulos opcionales). */
function MlLivePage() {
  if (!window.MlLiveMotor || !window.ML_LIVE_DATA) {
    return (
      <div className="page mll-page">
        <div className="mll-zona">
          <header className="mll-cabecera">
            <div className="mll-cab-lado" aria-hidden="true"/>
            <div className="mll-cab-centro">
              <div className="mll-titulo-fila"><h1 className="mll-titulo">Mercado Libre Live</h1></div>
            </div>
            <div className="mll-controles"/>
          </header>
          <div className="card mll-aviso-card"><Icon n="alert" s={18}/><span>No se pudo cargar el módulo. Recargá la página.</span></div>
        </div>
      </div>
    );
  }
  return <MllPantalla/>;
}

function MllPantalla() {
  const toast = useToast();
  const M = window.MlLiveMotor;
  const D = window.ML_LIVE_DATA;
  const rol = ((window.MOCK && window.MOCK.user && window.MOCK.user.role) || '').toLowerCase();
  const esDueno = rol === 'owner';

  /* El regreso de Mercado Libre llega por NAV_INTENT (lo deja app.jsx al
     aterrizar). Se lee una sola vez, como hacen Ventas y la tienda. */
  const [retornoML] = useState(() => {
    const it = window.NAV_INTENT;
    return it && it.page === 'ml-live' && it.mlRetorno ? it.mlRetorno : null;
  });

  const [fecha, setFecha] = useState(() => M.hoyAR(new Date()));
  const [dia, setDia] = useState(null);
  const [cargando, setCargando] = useState(true);
  const [fallos, setFallos] = useState(0);
  const [horaActual, setHoraActual] = useState(() => M.horaAR(new Date()));
  const [cargadoAt, setCargadoAt] = useState(null);
  const [actualizando, setActualizando] = useState(false);
  const [conectando, setConectando] = useState(false);
  const [confirmarDesc, setConfirmarDesc] = useState(false);
  /* ¿El canal realtime está unido? "En vivo" se muestra solo si lo está. */
  const [canalOk, setCanalOk] = useState(false);

  const vivoRef = useRef(true);
  const fechaRef = useRef(fecha);
  const pedidoRef = useRef(0);
  const estadoRef = useRef(null);
  const pendienteRef = useRef(false);
  const ultimaCargaRef = useRef(0);
  const reintentoRef = useRef(null);
  const reintentosRef = useRef(0);
  const sincronizarRef = useRef(null);

  useEffect(() => {
    vivoRef.current = true;
    return () => {
      vivoRef.current = false;
      if (reintentoRef.current) { clearTimeout(reintentoRef.current); reintentoRef.current = null; }
    };
  }, []);

  /* ml_live_dia. Si llegan respuestas fuera de orden, gana la última pedida. */
  const cargar = useCallback(async () => {
    if (!D) return;
    const id = ++pedidoRef.current;
    const f = fechaRef.current;
    try {
      const data = await D.dia(f);
      if (!vivoRef.current || id !== pedidoRef.current) return;
      setDia(data || null);
      estadoRef.current = data && data.cuenta ? data.cuenta.estado : null;
      ultimaCargaRef.current = Date.now();
      setCargadoAt(new Date());
      setFallos(0);
    } catch (e) {
      if (!vivoRef.current || id !== pedidoRef.current) return;
      console.warn('[ml-live] ml_live_dia:', e);
      setFallos((n) => n + 1);
    } finally {
      if (vivoRef.current && id === pedidoRef.current) setCargando(false);
    }
  }, []);

  /* ml_sync y después recarga. Los errores de sync no rompen nada: el día
     se vuelve a leer igual (las ventas que entran por notificación ya están). */
  const sincronizar = useCallback(async (forzar) => {
    if (!D) return;
    let r = null;
    try {
      r = await D.sync(!!forzar);
    } catch (e) {
      console.warn('[ml-live] ml_sync:', e);
      if (forzar && vivoRef.current) toast.error(mllTextoError('No pudimos sincronizar con Mercado Libre', e), { dur: 5000 });
    }
    if (!vivoRef.current) return;
    const motivo = r && r.omitida ? r.motivo : null;
    /* "en_curso": otra corrida está trabajando. Lo que guarda después de los
       pedidos (publicidad, fotos, ultima_sync_at) no llega por realtime, así
       que se vuelve a pedir en 30 s; cuando termine, contesta "reciente" y la
       recarga trae todo. Con tope, por si el servidor se queda trabado. */
    if (r) {
      if (reintentoRef.current) { clearTimeout(reintentoRef.current); reintentoRef.current = null; }
      if (motivo !== 'en_curso') reintentosRef.current = 0;
      else if (reintentosRef.current < MLL_EN_CURSO_TOPE) {
        reintentosRef.current += 1;
        reintentoRef.current = setTimeout(() => {
          reintentoRef.current = null;
          if (vivoRef.current && sincronizarRef.current) sincronizarRef.current(false);
        }, MLL_EN_CURSO_MS);
      }
    }
    if (forzar && (motivo === 'en_curso' || motivo === 'reciente')) {
      toast.info(motivo === 'en_curso'
        ? 'Ya se está actualizando con Mercado Libre'
        : 'Se actualizó hace menos de un minuto', { dur: 3500 });
    }
    await cargar();
  }, [cargar, toast]);
  sincronizarRef.current = sincronizar;

  /* Al abrir: el día (pinta ya) y la sync en paralelo, sin esperarla. */
  useEffect(() => {
    window.NAV_INTENT = null;
    if (retornoML) {
      const t = M.textoRetorno(retornoML);
      if (t && toast[t.tipo]) toast[t.tipo](t.texto, { dur: t.tipo === 'success' ? 3500 : 6500 });
    }
    cargar();
    sincronizar(false);
  }, []);

  /* Realtime propio sobre ml_ventas (2 s para juntar la ráfaga). Al volver a
     unirse después de una caída, la capa de datos relee el día sola. */
  useEffect(() => {
    if (!D) return undefined;
    return D.suscribir(() => cargar(), 2000, (ok) => setCanalOk(!!ok));
  }, [cargar]);

  /* Cada 15 min, solo con la pestaña visible. Si estaba oculta, se pone al
     día apenas vuelve a estar a la vista. */
  useEffect(() => {
    const tocar = () => {
      const est = estadoRef.current;
      if (est === 'desconectada' || est === 'reautorizar') cargar();
      else sincronizar(false);
    };
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') tocar();
      else pendienteRef.current = true;
    }, MLL_CADA_SYNC_MS);
    const alVolver = () => {
      if (document.visibilityState !== 'visible') return;
      if (pendienteRef.current) {
        pendienteRef.current = false;
        tocar();
      } else if (Date.now() - ultimaCargaRef.current > MLL_RELEER_AL_VOLVER_MS) {
        /* Con la pestaña oculta el socket puede haberse caído y las ventas de
           ese rato no llegaron por realtime: se relee el día. */
        cargar();
      }
    };
    document.addEventListener('visibilitychange', alVolver);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', alVolver); };
  }, [cargar, sincronizar]);

  /* Reloj: cada minuto mueve el corte de la curva y, si cambió el día en
     Argentina, pasa al día nuevo. Además un timer justo a la medianoche. */
  useEffect(() => {
    const revisar = () => {
      const ahora = new Date();
      setHoraActual(M.horaAR(ahora));
      const hoy = M.hoyAR(ahora);
      if (hoy && hoy !== fechaRef.current) {
        fechaRef.current = hoy;
        setFecha(hoy);
        cargar();
      }
    };
    const id = setInterval(revisar, 60 * 1000);
    let t = null;
    const programar = () => {
      t = setTimeout(() => { revisar(); programar(); }, M.msHastaMedianoche(new Date()) + 1500);
    };
    programar();
    return () => { clearInterval(id); if (t) clearTimeout(t); };
  }, [cargar]);

  /* Error de red: reintento a los 2 min (y de nuevo si vuelve a fallar). */
  useEffect(() => {
    if (!fallos) return undefined;
    const t = setTimeout(() => { cargar(); }, MLL_REINTENTO_MS);
    return () => clearTimeout(t);
  }, [fallos, cargar]);

  const actualizar = async () => {
    if (actualizando) return;
    setActualizando(true);
    try { await sincronizar(true); }
    finally { if (vivoRef.current) setActualizando(false); }
  };

  const conectar = async () => {
    if (conectando || !D) return;
    setConectando(true);
    try {
      const url = await D.conectar();
      window.location.assign(url);
    } catch (e) {
      if (vivoRef.current) {
        setConectando(false);
        toast.error(mllTextoError('No pudimos iniciar la conexión con Mercado Libre', e), { dur: 6000 });
      }
    }
  };

  const desconectar = async () => {
    if (!D) return;
    try {
      await D.desconectar();
      if (vivoRef.current) toast.success('Cuenta de Mercado Libre desconectada');
    } catch (e) {
      if (vivoRef.current) toast.error('No se pudo desconectar: ' + (e.message || 'error de conexión'), { dur: 5000 });
    }
    if (vivoRef.current) cargar();
  };

  /* ── Lo que se pinta ── */
  const cuenta = (dia && dia.cuenta) || null;
  const estado = cuenta ? cuenta.estado : null;
  const ind = useMemo(() => M.indicadores(dia), [dia]);
  const lista = useMemo(() => M.ranking(dia && dia.productos), [dia]);
  const serieHoy = useMemo(
    () => M.serieDelDia(dia && dia.horas_hoy, dia && dia.fecha, new Date()),
    [dia, horaActual]
  );
  const serieAyer = useMemo(() => M.cortarHoras(dia && dia.horas_ayer, null), [dia]);

  const sinDatos = !dia;
  const bloquesCargando = cargando && sinDatos;
  const conectada = !!estado && estado !== 'desconectada';
  /* "En vivo" solo con la cuenta sincronizando Y el canal realtime unido. */
  const enVivo = (estado === 'ok' || estado === 'error') && canalOk;
  const actualizadoHHMM = dia && dia.ahora ? M.horaMinAR(dia.ahora) : (cargadoAt ? M.horaMinAR(cargadoAt) : '');
  const textoErrorRed = 'No pudimos cargar los datos. Lo intentamos de nuevo en unos minutos.';

  /* Sin facturación bruta hoy (o sin productos vendidos), el ranking
     muestra el aviso en vez de la lista. */
  const sinVentasHoy = !(ind.bruta > 0) || lista.length === 0;
  const errorSinDatos = sinDatos && !cargando && fallos > 0;

  return (
    <div className="page mll-page">
      {/* .mll-zona es el contenedor de los cortes por ancho del módulo
          (@container mll-zona). El ConfirmModal queda afuera: se pinta sin
          portal y con position: fixed. */}
      <div className="mll-zona">
        <MllCabecera
          nick={conectada && cuenta && cuenta.nickname ? cuenta.nickname : ''}
          hora={conectada ? actualizadoHHMM : ''}
          enVivo={enVivo}
          conectada={conectada}
          actualizando={actualizando}
          onActualizar={actualizar}
          puedeDesconectar={esDueno && conectada}
          onDesconectar={() => setConfirmarDesc(true)}
        />

        {/* Avisos: entre la cabecera y la tarjeta de facturación */}
        {fallos > 0 && !sinDatos && (
          <div className="mll-banner mll-banner-error"><Icon n="alert" s={14}/><span className="mll-banner-txt">{textoErrorRed}</span></div>
        )}
        {estado === 'reautorizar' && (
          <div className="mll-banner mll-banner-alerta">
            <Icon n="alert" s={15}/>
            <span className="mll-banner-txt">Hay que volver a conectar la cuenta de Mercado Libre</span>
            <button className="btn-primary" onClick={conectar} disabled={conectando}>
              {conectando ? 'Abriendo…' : 'Volver a conectar'}
            </button>
          </div>
        )}
        {estado === 'error' && (
          <div className="mll-banner mll-banner-alerta">
            <Icon n="alert" s={15}/>
            <span className="mll-banner-txt">La última sincronización con Mercado Libre tuvo un problema. Las ventas que entran solas se siguen viendo; lo reintentamos en unos minutos.</span>
          </div>
        )}
        {estado === 'ok' && cuenta && !cuenta.ultima_sync_at && (
          <div className="mll-banner mll-banner-info">
            <span className="loader mll-loader-chico"/>
            <span className="mll-banner-txt">Sincronizando por primera vez…</span>
          </div>
        )}
        {estado === 'desconectada' && !errorSinDatos && (
          <div className="card mll-conectar">
            <div className="mll-conectar-ico"><Icon n="pulso" s={26}/></div>
            <h2 className="mll-conectar-tit">Conectá tu cuenta de Mercado Libre</h2>
            <p className="mll-conectar-txt">
              Vas a ver las ventas de hoy casi en tiempo real: la facturación del día, cómo rinde la
              publicidad (impresiones, clics, conversión, ACOS y TACOS), la curva de ventas por hora
              contra ayer y los productos que más se venden.
            </p>
            <p className="mll-conectar-txt mll-conectar-chico">
              Te vamos a llevar a Mercado Libre para que autorices el acceso. Tiene que hacerlo el
              titular de la cuenta, no un colaborador. Podés desconectarla cuando quieras.
            </p>
            <button className="btn-primary" onClick={conectar} disabled={conectando}>
              {conectando ? 'Abriendo Mercado Libre…' : 'Conectar Mercado Libre'}
            </button>
          </div>
        )}

        {errorSinDatos ? (
          <div className="card mll-aviso-card">
            <Icon n="alert" s={18}/>
            <span>{textoErrorRed}</span>
          </div>
        ) : (
          <>
            <MllFacturacion ind={ind} fecha={(dia && dia.fecha) || fecha} cargando={bloquesCargando}/>
            <div className="mll-grid">
              <section className="card mll-bloque mll-b-ind">
                <MllBloqueCab titulo="Indicadores del día"/>
                {bloquesCargando ? <MllCargando/> : <MllIndicadores ind={ind} cuenta={cuenta}/>}
              </section>
              <section className="card mll-bloque mll-b-graf">
                <MllBloqueCab titulo="Ventas por hora: hoy y ayer"/>
                <MllGrafico hoy={serieHoy} ayer={serieAyer} cargando={bloquesCargando}/>
              </section>
              <section className="card mll-bloque mll-b-rank">
                <MllBloqueCab titulo="Más vendidos de hoy"/>
                {bloquesCargando ? <MllCargando/> : <MllRanking lista={lista} sinVentas={sinVentasHoy}/>}
              </section>
            </div>
          </>
        )}
      </div>

      {window.ConfirmModal && (
        <window.ConfirmModal
          open={confirmarDesc}
          title="Desconectar Mercado Libre"
          message="Se deja de recibir ventas y publicidad de Mercado Libre hasta que la vuelvas a conectar. Lo que ya se guardó no se borra."
          confirmText="Desconectar"
          danger
          onClose={() => setConfirmarDesc(false)}
          onConfirm={desconectar}
        />
      )}
    </div>
  );
}

window.MlLivePage = MlLivePage;
