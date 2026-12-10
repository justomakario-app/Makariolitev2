/* ══ MERCADO LIBRE LIVE: el motor ══

   Toda la cuenta del módulo vive acá: fórmulas de publicidad, ranking de
   los más vendidos, corte de la curva de hoy en la hora en curso, formatos
   es-AR y la lectura del regreso desde Mercado Libre (?ml=...).

   Es PURO a propósito: sin DOM, sin red, sin React. Lo único "de afuera"
   que usa es Intl (para la hora de Argentina), y aun eso tiene plan B con
   el huso fijo UTC-3. Así los tests lo cargan con
   new Function('window','module',src) y lo prueban con números a mano.

   Lo exporta como window.MlLiveMotor y como module.exports. Va envuelto en
   una función para no dejar nombres sueltos en el scope compartido de los
   scripts (ver tests/checkjsx.js). */
(function () {
  'use strict';

  const ZONA = 'America/Argentina/Buenos_Aires';

  /* ── Números ── */
  const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  /* Redondeo a 2 decimales. El EPSILON evita que 1,005 quede en 1,00. */
  const r2 = (v) => {
    const n = num(v);
    const s = n < 0 ? -1 : 1;
    return s * Math.round((Math.abs(n) + Number.EPSILON) * 100) / 100;
  };
  /* a / b × 100 con 2 decimales. Si alguno de los dos es 0 (o no vino), da 0:
     nunca un Infinity ni un NaN en pantalla.
     Se multiplica ANTES de dividir: x / y * 100 arrastra un error de coma
     flotante por debajo del valor exacto y los casos en ,xx5 redondeaban
     para abajo (23 / 160 = 14,375 daba 14,37 en vez de 14,38). */
  const pct = (a, b) => {
    const x = num(a), y = num(b);
    if (!x || !y) return 0;
    return r2(x * 100 / y);
  };

  /* ── Fórmulas de la spec (5.3), las mismas que usa Grow Sellers ── */
  const conversion = (unidades, clics) => pct(unidades, clics);
  /* ACOS "directo": costo / lo vendido directo por el anuncio. Es el que
     muestra Grow Sellers como ACOS. */
  const acos = (costo, ventaDirecta) => pct(costo, ventaDirecta);
  /* ACOS como lo calcula Mercado Libre: costo / venta total por
     publicidad (directa + indirecta). Siempre da igual o menos. */
  const acosMl = (costo, ventaTotal) => pct(costo, ventaTotal);
  const tacos = (costo, bruta) => pct(costo, bruta);

  /* Unidades vendidas por publicidad = directas + indirectas (el
     units_quantity de ML; Grow Sellers lo muestra como "Cantidad de
     ventas" y lo usa para la conversión). Desde la 0180 el servidor lo
     manda en unidades_total; con la 0179 se suma acá. Si los dos vienen,
     gana el mayor (una fila con total en 0 y directas en 1 vale 1). */
  const unidadesAds = (a) => {
    const x = a || {};
    return Math.round(Math.max(num(x.unidades_total),
      num(x.unidades_directas) + num(x.unidades_indirectas)));
  };
  /* Venta total por publicidad: la de ML o, si no vino, directa + indirecta. */
  const ventaAds = (a) => {
    const x = a || {};
    return Math.max(num(x.venta_total), num(x.venta_directa) + num(x.venta_indirecta));
  };

  /* Los números de la tarjeta de facturación y los 6 indicadores, a partir
     de lo que devuelve ml_live_dia. Si no hay publicidad, los de publicidad
     quedan en null (la pantalla muestra "—") y la venta sigue igual. */
  function indicadores(dia) {
    const d = dia || {};
    const v = d.ventas || {};
    const a = d.ads || {};
    const conAds = !!a.disponible;
    const bruta = r2(v.bruta);
    const uAds = unidadesAds(a);
    return {
      bruta,
      pedidos: Math.round(num(v.pedidos)),
      unidades: Math.round(num(v.unidades)),
      adsDisponible: conAds,
      porPublicidad: conAds ? r2(a.venta_directa) : null,
      impresiones: conAds ? Math.round(num(a.impresiones)) : null,
      clics: conAds ? Math.round(num(a.clics)) : null,
      conversion: conAds ? conversion(uAds, a.clics) : null,
      unidadesAds: conAds ? uAds : null,
      acos: conAds ? acos(a.costo, a.venta_directa) : null,
      acosMl: conAds ? acosMl(a.costo, ventaAds(a)) : null,
      tacos: conAds ? tacos(a.costo, bruta) : null,
    };
  }

  /* ── Ranking "Más vendidos de hoy" ──
     Solo lo que se vendió hoy (vendido o unidades > 0; un producto que
     solo tuvo publicidad no entra), TODOS (la lista tiene scroll propio;
     tope opcional). Ordena por vendido (desc), desempata por lo vendido
     con publicidad (desc) y después por el orden de llegada. No toca el
     arreglo que le pasan. Cada fila sale con su puesto y su conversión
     (unidades por publicidad / clics; null si no tuvo publicidad). */
  function ranking(productos, tope) {
    const max = Number.isFinite(tope) && tope > 0 ? Math.floor(tope) : Infinity;
    const lista = Array.isArray(productos)
      ? productos.filter((p) => p && (num(p.vendido) > 0 || num(p.unidades) > 0))
      : [];
    const vd = (p) => (p.ads ? num(p.ads.venta_directa) : 0);
    return lista
      .map((p, i) => ({ p, i }))
      .sort((x, y) => (num(y.p.vendido) - num(x.p.vendido))
        || (vd(y.p) - vd(x.p))
        || (x.i - y.i))
      .slice(0, max)
      .map(({ p }, i) => ({
        puesto: i + 1,
        item_id: p.item_id || '',
        titulo: p.titulo || '',
        thumbnail: p.thumbnail || '',
        permalink: p.permalink || '',
        vendido: r2(p.vendido),
        unidades: Math.round(num(p.unidades)),
        ads: p.ads ? {
          impresiones: Math.round(num(p.ads.impresiones)),
          clics: Math.round(num(p.ads.clics)),
          costo: r2(p.ads.costo),
          venta_directa: r2(p.ads.venta_directa),
          unidades_directas: Math.round(num(p.ads.unidades_directas)),
          unidades_total: unidadesAds(p.ads),
        } : null,
        conversion: p.ads ? conversion(unidadesAds(p.ads), p.ads.clics) : null,
      }));
  }

  /* ── Corte de hora ──
     Siempre 24 posiciones. Con la hora en curso h: valores de 0 a h (la
     hora en curso con su valor, aunque vaya por la mitad) y null después,
     para que la línea termine ahí y no se desplome a 0. Sin hora (un día
     que ya pasó): las 24 horas. */
  function cortarHoras(horas, horaActual) {
    const base = Array.isArray(horas) ? horas : [];
    const h = (horaActual === null || horaActual === undefined || horaActual === '')
      ? 23
      : Math.max(-1, Math.min(23, Math.floor(Number(horaActual))));
    const out = [];
    for (let i = 0; i < 24; i++) out.push(i <= h ? r2(base[i]) : null);
    return out;
  }

  /* El índice del último valor con dato (para el punto grande del final). */
  function ultimoConDato(serie) {
    const s = Array.isArray(serie) ? serie : [];
    for (let i = s.length - 1; i >= 0; i--) if (s[i] !== null && s[i] !== undefined) return i;
    return -1;
  }

  /* ── Formatos es-AR (5.4) ──
     Armados a mano para que den exactamente lo mismo en cualquier
     navegador y en Node: punto de miles, coma decimal. */
  const miles = (entero) => String(entero).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  function decimal(v, dec) {
    const n = num(v);
    const neg = n < 0;
    const fijo = (Math.round((Math.abs(n) + Number.EPSILON) * Math.pow(10, dec)) / Math.pow(10, dec)).toFixed(dec);
    const [ent, frac] = fijo.split('.');
    const cuerpo = miles(ent) + (dec > 0 ? ',' + frac : '');
    return (neg && Number(fijo) !== 0 ? '-' : '') + cuerpo;
  }
  /* $ 7.240.062,44 (siempre 2 decimales) */
  function moneda(v) {
    const s = decimal(v, 2);
    return s.charAt(0) === '-' ? '-$ ' + s.slice(1) : '$ ' + s;
  }
  /* 254.028 */
  const entero = (v) => decimal(Math.round(num(v)), 0);
  /* 6,72 % */
  const porcentaje = (v) => decimal(v, 2) + ' %';
  /* Para el eje Y del gráfico: $ 1.200.000 (sin centavos) */
  const monedaCorta = (v) => {
    const s = entero(v);
    return s.charAt(0) === '-' ? '-$ ' + s.slice(1) : '$ ' + s;
  };

  /* ── Hora de Argentina ──
     Con Intl y la zona de Buenos Aires. Si el entorno no tiene Intl con
     zonas (raro), cae al huso fijo UTC-3, que es el de Argentina desde 2009. */
  const dos = (n) => (n < 10 ? '0' : '') + n;
  let fmtPartes = null;
  function partesAR(fecha) {
    const d = fecha instanceof Date ? fecha : new Date(fecha === undefined ? Date.now() : fecha);
    if (isNaN(d.getTime())) return null;
    try {
      if (!fmtPartes) {
        fmtPartes = new Intl.DateTimeFormat('en-CA', {
          timeZone: ZONA, year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
        });
      }
      const p = {};
      fmtPartes.formatToParts(d).forEach((x) => { p[x.type] = x.value; });
      const hora = Number(p.hour) % 24;
      return {
        fecha: `${p.year}-${p.month}-${p.day}`,
        hora, minuto: Number(p.minute), segundo: Number(p.second),
      };
    } catch (e) {
      const u = new Date(d.getTime() - 3 * 3600 * 1000);
      return {
        fecha: `${u.getUTCFullYear()}-${dos(u.getUTCMonth() + 1)}-${dos(u.getUTCDate())}`,
        hora: u.getUTCHours(), minuto: u.getUTCMinutes(), segundo: u.getUTCSeconds(),
      };
    }
  }
  const hoyAR = (fecha) => { const p = partesAR(fecha); return p ? p.fecha : ''; };
  const horaAR = (fecha) => { const p = partesAR(fecha); return p ? p.hora : 0; };
  /* "18:51" */
  const horaMinAR = (fecha) => {
    const p = partesAR(fecha);
    return p ? `${dos(p.hora)}:${dos(p.minuto)}` : '';
  };
  /* Milisegundos que faltan para la próxima medianoche de Argentina. */
  function msHastaMedianoche(fecha) {
    const d = fecha instanceof Date ? fecha : new Date(fecha === undefined ? Date.now() : fecha);
    const p = partesAR(d);
    if (!p) return 60 * 1000;
    const pasado = ((p.hora * 60 + p.minuto) * 60 + p.segundo) * 1000 + (d.getTime() % 1000 + 1000) % 1000;
    return Math.max(1000, 24 * 3600 * 1000 - pasado);
  }
  /* Chip de fecha: "mié, 9 dic". La fecha viene como YYYY-MM-DD (día de
     Argentina); se toma el mediodía de ese día para no correrse de fecha. */
  function fechaCorta(ymd) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ymd || ''))) return '';
    const d = new Date(ymd + 'T12:00:00-03:00');
    try {
      return new Intl.DateTimeFormat('es-AR', {
        timeZone: ZONA, weekday: 'short', day: 'numeric', month: 'short',
      }).format(d).replace(/\./g, '');
    } catch (e) {
      return ymd.split('-').reverse().join('/');
    }
  }

  /* Píldora de la tarjeta de facturación: "9 de diciembre de 2026". Igual
     que fechaCorta, se toma el mediodía de ese día en Argentina. Si el
     entorno no tiene Intl con zonas, se arma a mano (mismo texto). */
  const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio',
    'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  function fechaLarga(ymd) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
    if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) return '';
    const aMano = `${Number(m[3])} de ${MESES[Number(m[2]) - 1]} de ${m[1]}`;
    try {
      const txt = new Intl.DateTimeFormat('es-AR', {
        timeZone: ZONA, day: 'numeric', month: 'long', year: 'numeric',
      }).format(new Date(ymd + 'T12:00:00-03:00'));
      return /^\d{1,2} de [a-záéíóúñ]+ de \d{4}$/i.test(txt) ? txt.toLowerCase() : aMano;
    } catch (e) {
      return aMano;
    }
  }

  /* La serie de hoy según qué día se está mirando: si es hoy, cortada en la
     hora en curso; si es un día que ya pasó, completa. */
  function serieDelDia(horas, fechaDia, ahora) {
    const hoy = hoyAR(ahora);
    if (fechaDia && hoy && fechaDia < hoy) return cortarHoras(horas, null);
    return cortarHoras(horas, horaAR(ahora));
  }

  /* ── Regreso desde Mercado Libre ──
     ml_oauth redirige a /?ml=conectado, /?ml=error&motivo=… o /?ml=cancelado. */
  const ESTADOS_RETORNO = ['conectado', 'error', 'cancelado'];
  function parametros(search) {
    const s = String(search || '').replace(/^\?/, '');
    const out = [];
    if (!s) return out;
    s.split('&').forEach((par) => {
      if (!par) return;
      const i = par.indexOf('=');
      const k = i < 0 ? par : par.slice(0, i);
      const v = i < 0 ? '' : par.slice(i + 1);
      let kk = k, vv = v;
      try { kk = decodeURIComponent(k.replace(/\+/g, ' ')); } catch (e) {}
      try { vv = decodeURIComponent(v.replace(/\+/g, ' ')); } catch (e) {}
      out.push({ crudo: par, k: kk, v: vv });
    });
    return out;
  }
  function leerRetorno(search) {
    const ps = parametros(search);
    const ml = ps.find((x) => x.k === 'ml');
    if (!ml || ESTADOS_RETORNO.indexOf(ml.v) < 0) return null;
    const mot = ps.find((x) => x.k === 'motivo');
    return { estado: ml.v, motivo: ml.v === 'error' && mot ? mot.v : null };
  }
  /* Saca solo ml y motivo; el resto de la query (por ejemplo ?desktop=1)
     queda como estaba. Devuelve '' o '?…'. */
  function limpiarBusqueda(search) {
    const resto = parametros(search).filter((x) => x.k !== 'ml' && x.k !== 'motivo');
    return resto.length ? '?' + resto.map((x) => x.crudo).join('&') : '';
  }
  const MOTIVOS = Object.freeze({
    state_invalido: 'La autorización venció o ya se usó. Probá conectar de nuevo.',
    colaborador: 'Tiene que autorizar el titular de la cuenta, no un colaborador',
    canje_fallido: 'Mercado Libre no terminó de autorizar la conexión. Probá de nuevo en unos minutos.',
    sin_config: 'Falta configurar la conexión con Mercado Libre en el servidor. Avisale a quien administra el sistema.',
  });
  /* Texto claro de un código corto (o null si no es uno conocido). Solo
     claves PROPIAS de MOTIVOS: el código viene de la URL o del servidor, y
     un "__proto__" o "constructor" devolvería un objeto o una función que
     React no puede pintar (tumbaba la app entera desde el toast). */
  function textoMotivo(codigo) {
    if (typeof codigo !== 'string') return null;
    return Object.prototype.hasOwnProperty.call(MOTIVOS, codigo) ? MOTIVOS[codigo] : null;
  }
  function textoRetorno(r) {
    if (!r) return null;
    if (r.estado === 'conectado') return { tipo: 'success', texto: 'Cuenta de Mercado Libre conectada' };
    if (r.estado === 'cancelado') return { tipo: 'info', texto: 'Cancelaste la conexión con Mercado Libre. No se cambió nada.' };
    return {
      tipo: 'error',
      texto: textoMotivo(r.motivo) || 'No pudimos conectar la cuenta de Mercado Libre. Probá de nuevo.',
    };
  }

  const API = {
    ZONA,
    r2, pct, conversion, acos, acosMl, tacos, unidadesAds, indicadores,
    ranking, cortarHoras, ultimoConDato, serieDelDia,
    moneda, entero, porcentaje, monedaCorta,
    partesAR, hoyAR, horaAR, horaMinAR, msHastaMedianoche, fechaCorta, fechaLarga,
    leerRetorno, limpiarBusqueda, textoRetorno, MOTIVOS, textoMotivo,
  };

  if (typeof window !== 'undefined' && window) window.MlLiveMotor = API;
  if (typeof module !== 'undefined' && module && module.exports) module.exports = API;
})();
