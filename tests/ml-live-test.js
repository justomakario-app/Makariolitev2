/* Mercado Libre Live: el motor, la capa de datos y el registro del módulo.

   No prueba que la pantalla se dibuje. Prueba lo que, si está mal, nadie
   ve a simple vista:

     · FÓRMULAS — conversión, ACOS (directo y el de ML) y TACOS con
       números hechos a mano, que cualquier operando en 0 dé 0 (nunca
       Infinity ni NaN en pantalla), y que la pantalla de Grow Sellers del
       informe (17:51) dé exactamente lo mismo acá.

     · RANKING — solo lo vendido, todo (sin tope), ordenado por lo vendido,
       desempatado por lo vendido con publicidad, sin tocar el arreglo
       original.

     · CORTE DE HORA — la curva de hoy llega hasta la hora en curso con su
       valor y después es null (no 0: un 0 la haría desplomarse). Un día
       que ya pasó tiene las 24 horas.

     · FORMATOS — $ 7.240.062,44 · 254.028 · 6,72 %.

     · REGRESO DE MERCADO LIBRE — ?ml=… se lee, se traduce a un aviso
       claro y se limpia sin tocar el resto de la query.

     · DATOS — que el front solo llame rpc/invoke (nunca escribe tablas) y
       que el realtime propio junte la ráfaga en una sola recarga y se
       limpie al salir.

   node tests/ml-live-test.js [ROOT] */

const fs   = require('fs');
const path = require('path');

const ROOT = process.argv[2] || path.join(__dirname, '..');
let pass = 0, fail = 0;

function check(nombre, ok, detalle) {
  if (ok) { pass++; console.log('  ok   ' + nombre); }
  else {
    fail++;
    console.log('  MAL  ' + nombre);
    if (detalle) console.log('         → ' + String(detalle).replace(/\n/g, '\n         → '));
  }
}
const igual = (nombre, dio, esperado) =>
  check(nombre, dio === esperado, `dio ${JSON.stringify(dio)}, esperaba ${JSON.stringify(esperado)}`);
const mismo = (nombre, dio, esperado) =>
  check(nombre, JSON.stringify(dio) === JSON.stringify(esperado), `dio ${JSON.stringify(dio)}, esperaba ${JSON.stringify(esperado)}`);
const leer = (rel) => {
  const abs = path.join(ROOT, rel);
  return fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n') : null;
};
const terminar = () => {
  console.log('\n--------------------------------');
  console.log(`${pass} ok · ${fail} fail`);
  process.exit(fail ? 1 : 0);
};

/* ══ Cargar el motor de verdad (el archivo real, no una copia) ══════════ */
const ARCHIVO = 'web/components/ml-live-motor.js';
const srcMotor = leer(ARCHIVO);
if (!srcMotor) { check(`existe ${ARCHIVO}`, false); terminar(); }
const w = {};
new Function('window', 'module', srcMotor)(w, undefined);
const M = w.MlLiveMotor;
check(`${ARCHIVO} exporta window.MlLiveMotor`, !!M && typeof M.indicadores === 'function');
if (!M) terminar();

/* También como módulo de Node (module.exports). */
const mod = { exports: {} };
new Function('window', 'module', srcMotor)(undefined, mod);
check('también se exporta por module.exports', typeof mod.exports.ranking === 'function');


/* ══ A · Fórmulas a mano ═══════════════════════════════════════════════ */
console.log('\nA · fórmulas');
// 106 / 1577 × 100 = 6,7216… → 6,72
igual('conversión 106 unidades / 1.577 clics = 6,72', M.conversion(106, 1577), 6.72);
// 2 / 40 × 100 = 5
igual('conversión 2 / 40 = 5', M.conversion(2, 40), 5);
// 9.000 / 240.000 × 100 = 3,75
igual('ACOS 9.000 / 240.000 = 3,75', M.acos(9000, 240000), 3.75);
// 325.800,10 / 3.209.752,22 × 100 = 10,1503… → 10,15
igual('ACOS 325.800,10 / 3.209.752,22 = 10,15', M.acos(325800.10, 3209752.22), 10.15);
// 325.800,10 / 7.240.062,44 × 100 = 4,49996… → 4,5
igual('TACOS 325.800,10 / 7.240.062,44 = 4,50', M.tacos(325800.10, 7240062.44), 4.5);
// 1 / 3 × 100 = 33,333… → 33,33
igual('redondeo a 2 decimales (1/3 → 33,33)', M.pct(1, 3), 33.33);
// 2 / 3 × 100 = 66,666… → 66,67
igual('redondeo hacia arriba (2/3 → 66,67)', M.pct(2, 3), 66.67);
// Casos en ,xx5: dividir y después × 100 dejaba 14,374999… y redondeaba
// para abajo. Se multiplica antes de dividir.
igual('23 / 160 = 14,375 → 14,38 (no 14,37)', M.conversion(23, 160), 14.38);
igual('41 / 160 = 25,625 → 25,63', M.pct(41, 160), 25.63);
igual('87 / 160 = 54,375 → 54,38', M.acos(87, 160), 54.38);

console.log('\nA · guardas en 0');
igual('conversión sin clics = 0', M.conversion(5, 0), 0);
igual('conversión sin unidades = 0', M.conversion(0, 10), 0);
igual('ACOS sin venta por publicidad = 0', M.acos(1500, 0), 0);
igual('ACOS sin costo = 0', M.acos(0, 1500), 0);
igual('TACOS sin facturación = 0', M.tacos(1500, 0), 0);
igual('ACOS de ML sin venta total = 0', M.acosMl(1500, 0), 0);
igual('null / undefined / texto no dan NaN', M.pct(null, undefined) + M.pct('x', 3) + M.pct(3, 'y'), 0);

/* El día de ejemplo de la spec (4.1). */
const DIA = {
  fecha: '2026-12-09', ahora: '2026-12-09T18:51:00-03:00',
  cuenta: { estado: 'ok', nickname: 'X', ultima_sync_at: '2026-12-09T18:45:00-03:00', publicidad: true },
  horas_hoy: Array.from({ length: 24 }, (_, h) => (h <= 18 ? 1000 + h : 0)),
  horas_ayer: Array.from({ length: 24 }, (_, h) => 500 + h),
  ventas: { bruta: 7240062.44, pedidos: 98, unidades: 106 },
  ads: { disponible: true, impresiones: 254028, clics: 1577, costo: 325800.10,
         venta_directa: 3209752.22, venta_indirecta: 410000, venta_total: 3619752.22,
         unidades_directas: 106, unidades_indirectas: 12 },
  productos: [],
};
const ind = M.indicadores(DIA);
igual('facturación bruta = ventas.bruta', ind.bruta, 7240062.44);
igual('facturación por publicidad = ads.venta_directa', ind.porPublicidad, 3209752.22);
// (106 directas + 12 indirectas) / 1.577 × 100 = 7,4825… → 7,48
igual('indicador conversión = (directas + indirectas) / clics', ind.conversion, 7.48);
igual('indicador ACOS directo', ind.acos, 10.15);
// 325.800,10 / 3.619.752,22 × 100 = 9,0006… → 9
igual('indicador ACOS de ML = costo / venta total por publicidad', ind.acosMl, 9);
igual('indicador TACOS', ind.tacos, 4.5);
igual('indicador impresiones', ind.impresiones, 254028);
igual('indicador unidades por publicidad (directas + indirectas)', ind.unidadesAds, 118);
igual('pedidos y unidades', `${ind.pedidos}/${ind.unidades}`, '98/106');

/* Si el servidor ya manda unidades_total (0180), se usa ese; si vino en 0
   con directas/indirectas cargadas, gana la suma. */
igual('unidades_total del servidor', M.unidadesAds({ unidades_total: 120, unidades_directas: 106, unidades_indirectas: 12 }), 120);
igual('unidades_total en 0 no tapa a las directas', M.unidadesAds({ unidades_total: 0, unidades_directas: 1 }), 1);
igual('sin nada: 0', M.unidadesAds(undefined), 0);
const sinTotal = M.indicadores(Object.assign({}, DIA, { ads: Object.assign({}, DIA.ads, { venta_total: 0 }) }));
igual('ACOS de ML sin venta_total: usa directa + indirecta', sinTotal.acosMl, 9);

/* La pantalla de Grow Sellers del informe (hoy 17:51). Mismos datos de
   entrada → mismos números en pantalla. */
console.log('\nA · igual que Grow Sellers (pantalla de las 17:51)');
const GS = M.indicadores({
  ventas: { bruta: 6564842.44, pedidos: 0, unidades: 165 },
  ads: { disponible: true, impresiones: 252387, clics: 1552, costo: 323301.26,
         venta_directa: 3131442.22, venta_indirecta: 912066.66, venta_total: 4043508.88,
         unidades_directas: 78, unidades_indirectas: 23, unidades_total: 101 },
});
igual('Facturación bruta $ 6.564.842,44', M.moneda(GS.bruta), '$ 6.564.842,44');
igual('Facturación ads $ 3.131.442,22 (sin indirectas)', M.moneda(GS.porPublicidad), '$ 3.131.442,22');
igual('Impresiones 252.387', M.entero(GS.impresiones), '252.387');
igual('Clics 1.552', M.entero(GS.clics), '1.552');
igual('Unidades por publicidad 101 (78 + 23)', M.entero(GS.unidadesAds), '101');
igual('Conversión 6,51 %', M.porcentaje(GS.conversion), '6,51 %');
igual('ACOS directo 10,32 %', M.porcentaje(GS.acos), '10,32 %');
igual('ACOS según ML 8,00 %', M.porcentaje(GS.acosMl), '8,00 %');
igual('TACOS 4,92 %', M.porcentaje(GS.tacos), '4,92 %');
const gsProd = M.ranking([{ item_id: 'MLA3211845924', vendido: 2117390, unidades: 55,
  ads: { impresiones: 28079, clics: 496, unidades_directas: 30, unidades_indirectas: 7, unidades_total: 37 } }])[0];
igual('ranking: Ventas $ 2.117.390,00 (55 × 38.498)', M.moneda(gsProd.vendido), '$ 2.117.390,00');
igual('ranking: Conv. 7,46 % (37 / 496)', M.porcentaje(gsProd.conversion), '7,46 %');

const sinAds = M.indicadores(Object.assign({}, DIA, { ads: { disponible: false, clics: 10, costo: 5 } }));
check('sin publicidad: los 6 indicadores quedan en null ("—")',
  ['impresiones', 'clics', 'conversion', 'unidadesAds', 'acos', 'acosMl', 'tacos'].every((k) => sinAds[k] === null) && sinAds.porPublicidad === null);
igual('sin publicidad: la venta sigue', sinAds.bruta, 7240062.44);
const vacio = M.indicadores(null);
check('día vacío (null) no rompe: todo en 0 y sin publicidad', vacio.bruta === 0 && vacio.pedidos === 0 && vacio.adsDisponible === false);


/* ══ B · Ranking ═══════════════════════════════════════════════════════ */
console.log('\nB · ranking');
const muchos = Array.from({ length: 27 }, (_, i) => ({
  item_id: 'MLA' + (100 + i), titulo: 'P' + i, vendido: (i % 9) * 1000 + i, unidades: 1, ads: null,
}));
const congelado = JSON.stringify(muchos);
const top = M.ranking(muchos);
igual('sin tope: devuelve los 27 vendidos (la lista tiene scroll)', top.length, 27);
check('ordenado por vendido de mayor a menor',
  top.every((p, i) => i === 0 || top[i - 1].vendido >= p.vendido));
mismo('puestos del 1 al 27', top.map((p) => p.puesto), Array.from({ length: 27 }, (_, i) => i + 1));
igual('no toca el arreglo original', JSON.stringify(muchos), congelado);
igual('el tope sigue siendo opcional', M.ranking(muchos, 5).length, 5);
mismo('sin productos: lista vacía', M.ranking(undefined), []);
mismo('solo publicidad (vendido 0, sin unidades): no entra',
  M.ranking([{ item_id: 'X', vendido: 0, unidades: 0, ads: { clics: 9 } }, { item_id: 'Y', vendido: 10, unidades: 1 }]).map((p) => p.item_id), ['Y']);

const empate = M.ranking([
  { item_id: 'MLA1', vendido: 1000, ads: null },
  { item_id: 'MLA2', vendido: 1000, ads: { venta_directa: 200, clics: 10, unidades_directas: 1 } },
  { item_id: 'MLA3', vendido: 1000, ads: { venta_directa: 800, clics: 0, unidades_directas: 0 } },
  { item_id: 'MLA4', vendido: 5000, ads: null },
  { item_id: 'MLA5', vendido: 0,    ads: { venta_directa: 999, clics: 3, unidades_directas: 0 } },
]);
mismo('desempate por venta con publicidad; lo no vendido (MLA5) no entra',
  empate.map((p) => p.item_id), ['MLA4', 'MLA3', 'MLA2', 'MLA1']);
const conAds = M.ranking([{ item_id: 'MLA9', vendido: 480000, unidades: 4,
  ads: { impresiones: 1200, clics: 40, costo: 9000, venta_directa: 240000, unidades_directas: 2 } }])[0];
igual('conversión por producto sin unidades_total (0179) = directas / clics (2/40 = 5)', conAds.conversion, 5);
const conTotal = M.ranking([{ item_id: 'MLA8', vendido: 1, unidades: 1,
  ads: { clics: 40, unidades_directas: 2, unidades_total: 3 } }])[0];
igual('conversión por producto = unidades_total / clics (3/40 = 7,5)', conTotal.conversion, 7.5);
igual('el producto lleva unidades_total', conTotal.ads.unidades_total, 3);
igual('producto sin publicidad: conversión null', empate[0].conversion, null);
igual('producto con clics en 0: conversión 0', empate[1].conversion, 0);
const tieTotal = M.ranking([{ item_id: 'A', vendido: 1 }, { item_id: 'B', vendido: 1 }, { item_id: 'C', vendido: 1 }]);
mismo('empate total: respeta el orden en que vinieron', tieTotal.map((p) => p.item_id), ['A', 'B', 'C']);


/* ══ C · Corte de hora ═════════════════════════════════════════════════ */
console.log('\nC · corte de hora');
const horas = Array.from({ length: 24 }, (_, h) => (h + 1) * 100);
horas[17] = 1500.5;
const a17 = M.cortarHoras(horas, 17);
igual('siempre 24 posiciones', a17.length, 24);
igual('la hora en curso tiene su valor (aunque vaya por la mitad)', a17[17], 1500.5);
igual('la hora anterior también', a17[16], 1700);
check('después de la hora en curso: null, no 0', a17.slice(18).every((v) => v === null));
const cero = horas.slice(); cero[9] = 0;
igual('si la hora en curso todavía no vendió, es 0 (dato real) y no null', M.cortarHoras(cero, 9)[9], 0);
mismo('a las 00: solo la primera hora', M.cortarHoras(horas, 0).map((v) => v !== null), [true].concat(Array(23).fill(false)));
check('a las 23: las 24 horas con valor', M.cortarHoras(horas, 23).every((v) => v !== null));
const pasado = M.cortarHoras(horas, null);
check('día que ya pasó: las 24 horas con valor', pasado.length === 24 && pasado.every((v) => v !== null));
const corto = M.cortarHoras([5, 6], 3);
mismo('serie incompleta: completa con 0 hasta la hora y null después', corto.slice(0, 5), [5, 6, 0, 0, null]);

const ahora = new Date('2026-12-09T18:51:00-03:00');
const hoySerie = M.serieDelDia(DIA.horas_hoy, '2026-12-09', ahora);
check('serie de hoy cortada a las 18 (hora Argentina)', hoySerie[18] === 1018 && hoySerie[19] === null);
check('serie de un día pasado: 24 horas', M.serieDelDia(DIA.horas_ayer, '2026-12-08', ahora).every((v) => v !== null));
igual('último punto con dato (el punto grande) a las 18', M.ultimoConDato(hoySerie), 18);
igual('serie toda vacía: sin último punto', M.ultimoConDato([null, null]), -1);


/* ══ D · Hora de Argentina ═════════════════════════════════════════════ */
console.log('\nD · hora de Argentina');
igual('21:51 UTC son las 18:51 en Argentina', M.horaMinAR(new Date('2026-12-09T21:51:00Z')), '18:51');
igual('hora en curso 18', M.horaAR(new Date('2026-12-09T21:51:00Z')), 18);
igual('02:30 UTC del 10 todavía es el 9 en Argentina', M.hoyAR(new Date('2026-12-10T02:30:00Z')), '2026-12-09');
igual('03:00 UTC del 10 ya es el 10 en Argentina', M.hoyAR(new Date('2026-12-10T03:00:00Z')), '2026-12-10');
igual('a las 23:30 faltan 30 minutos para la medianoche', M.msHastaMedianoche(new Date('2026-12-10T02:30:00Z')), 30 * 60 * 1000);
check('chip de fecha legible (día 9)', /\b9\b/.test(M.fechaCorta('2026-12-09')), M.fechaCorta('2026-12-09'));
igual('chip con fecha inválida: vacío', M.fechaCorta('ayer'), '');
igual('píldora de fecha larga: 9 de diciembre de 2026', M.fechaLarga('2026-12-09'), '9 de diciembre de 2026');
igual('fecha larga del 1 de enero (sin correrse de día)', M.fechaLarga('2027-01-01'), '1 de enero de 2027');
igual('fecha larga inválida: vacía', M.fechaLarga('2026-13-01') + M.fechaLarga('ayer') + M.fechaLarga(null), '');


/* ══ E · Formatos es-AR ════════════════════════════════════════════════ */
console.log('\nE · formatos');
igual('moneda $ 7.240.062,44', M.moneda(7240062.44), '$ 7.240.062,44');
igual('moneda siempre con 2 decimales', M.moneda(1234.5), '$ 1.234,50');
igual('moneda en 0', M.moneda(0), '$ 0,00');
igual('moneda sin dato', M.moneda(null), '$ 0,00');
igual('moneda negativa', M.moneda(-1500), '-$ 1.500,00');
igual('moneda redondea al centavo', M.moneda(10.005), '$ 10,01');
igual('entero 254.028', M.entero(254028), '254.028');
igual('entero 1.000.000', M.entero(1000000), '1.000.000');
igual('entero chico sin punto', M.entero(999), '999');
igual('porcentaje 6,72 %', M.porcentaje(6.72), '6,72 %');
igual('porcentaje de la conversión real', M.porcentaje(M.conversion(106, 1577)), '6,72 %');
igual('porcentaje 0,00 %', M.porcentaje(0), '0,00 %');
igual('porcentaje 10,00 %', M.porcentaje(10), '10,00 %');
igual('eje Y: $ 1.200.000', M.monedaCorta(1200000), '$ 1.200.000');


/* ══ F · Regreso de Mercado Libre ══════════════════════════════════════ */
console.log('\nF · regreso de Mercado Libre');
mismo('?ml=conectado', M.leerRetorno('?ml=conectado'), { estado: 'conectado', motivo: null });
mismo('?ml=error&motivo=colaborador', M.leerRetorno('?ml=error&motivo=colaborador'), { estado: 'error', motivo: 'colaborador' });
mismo('?ml=cancelado', M.leerRetorno('?ml=cancelado'), { estado: 'cancelado', motivo: null });
igual('sin ?ml= no hay regreso', M.leerRetorno('?desktop=1'), null);
igual('query vacía', M.leerRetorno(''), null);
igual('un ?ml= desconocido se ignora', M.leerRetorno('?ml=otra'), null);
igual('conectado → aviso verde', JSON.stringify(M.textoRetorno({ estado: 'conectado' })),
  JSON.stringify({ tipo: 'success', texto: 'Cuenta de Mercado Libre conectada' }));
igual('colaborador → el texto de la spec', M.textoRetorno({ estado: 'error', motivo: 'colaborador' }).texto,
  'Tiene que autorizar el titular de la cuenta, no un colaborador');
igual('cancelado → aviso neutro', M.textoRetorno({ estado: 'cancelado' }).tipo, 'info');
const motivos = ['state_invalido', 'colaborador', 'canje_fallido', 'sin_config', 'raro'];
const textos = motivos.map((m) => M.textoRetorno({ estado: 'error', motivo: m }));
check('cada motivo tiene su texto (y uno genérico para el resto)',
  new Set(textos.map((t) => t.texto)).size === motivos.length && textos.every((t) => t.tipo === 'error'));
// Un motivo que es el nombre de algo de Object (__proto__, constructor…)
// devolvía un objeto o una función y el toast tumbaba la app entera.
const generico = M.textoRetorno({ estado: 'error', motivo: 'raro' }).texto;
const trampas = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf'];
check('motivos con nombre de Object (__proto__, constructor…) → texto genérico',
  trampas.every((m) => M.textoRetorno({ estado: 'error', motivo: m }).texto === generico),
  trampas.map((m) => typeof M.textoRetorno({ estado: 'error', motivo: m }).texto).join(','));
igual('lo mismo leyendo la URL (?ml=error&motivo=__proto__)',
  M.textoRetorno(M.leerRetorno('?ml=error&motivo=__proto__')).texto, generico);
igual('textoMotivo de un código conocido', M.textoMotivo('sin_config'), M.MOTIVOS.sin_config);
igual('textoMotivo de "__proto__" es null', M.textoMotivo('__proto__'), null);
igual('textoMotivo de algo que no es texto es null', M.textoMotivo({ a: 1 }), null);
check('MOTIVOS está congelado', Object.isFrozen(M.MOTIVOS));
igual('limpiar deja el resto de la query', M.limpiarBusqueda('?desktop=1&ml=error&motivo=colaborador'), '?desktop=1');
igual('limpiar sin nada más deja la URL sin query', M.limpiarBusqueda('?ml=conectado'), '');


/* ══ G · Capa de datos (con un Supabase de mentira) ════════════════════ */
console.log('\nG · capa de datos');
const srcDatos = leer('web/components/ml-live-data.jsx');
const srcPantalla = leer('web/components/ml-live.jsx');
check('existen ml-live-data.jsx y ml-live.jsx', !!srcDatos && !!srcPantalla);
if (!srcDatos || !srcPantalla) terminar();
// Sin comentarios, para que una explicación no cuente como uso.
const sinComentarios = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
const codigo = sinComentarios(srcDatos) + '\n' + sinComentarios(srcPantalla);
check('el front nunca toca tablas: sin .from(…) de Supabase (Array.from no cuenta)',
  !/(?<!Array)\.from\s*\(/.test(codigo));
check('ni .insert / .update / .upsert / .delete', !/\.(insert|update|upsert|delete)\s*\(\s*[{\[]/.test(codigo));
check('no usa el subscribeRealtime global', !/subscribeRealtime\s*\(/.test(codigo));

const llamadas = [];
const canales = [];
let respuestaInvoke = { data: { url: 'https://auth.example/x' }, error: null };
const SUPA = {
  rpc: async (nombre, args) => { llamadas.push(['rpc', nombre, args]); return { data: { ok: true, nombre }, error: null }; },
  functions: { invoke: async (nombre, opts) => { llamadas.push(['invoke', nombre, opts]); return respuestaInvoke; } },
  channel: (nombre) => {
    const ch = { nombre, filtros: [], handler: null, suscripto: false, quitado: false,
      on(tipo, filtro, fn) { this.filtros.push([tipo, filtro]); this.handler = fn; return this; },
      subscribe(fn) { this.suscripto = true; this.alEstado = fn || null; return this; } };
    canales.push(ch);
    return ch;
  },
  removeChannel: (ch) => { ch.quitado = true; },
};
const reemplazos = [];
const wd = { SUPA, MlLiveMotor: M, history: { state: null, replaceState: (s, t, url) => reemplazos.push(url) } };
const loc = { search: '?desktop=1&ml=error&motivo=colaborador', pathname: '/', hash: '' };
new Function('window', 'location', srcDatos)(wd, loc);
const D = wd.ML_LIVE_DATA;
check('exporta window.ML_LIVE_DATA', !!D && typeof D.dia === 'function');
if (!D) terminar();

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  check('guardó el regreso al cargar', D.hayRetorno() === true);
  mismo('tomarRetorno lo devuelve', D.tomarRetorno(), { estado: 'error', motivo: 'colaborador' });
  mismo('y limpia la URL dejando el resto de la query', reemplazos, ['/?desktop=1']);
  igual('se consume una sola vez', D.tomarRetorno(), null);

  await D.dia('2026-12-09');
  mismo('dia → rpc ml_live_dia con p_payload.fecha', llamadas.pop(), ['rpc', 'ml_live_dia', { p_payload: { fecha: '2026-12-09' } }]);
  await D.sync(true);
  mismo('sync(true) → invoke ml_sync { forzar: true }', llamadas.pop(), ['invoke', 'ml_sync', { body: { forzar: true } }]);
  await D.sync();
  mismo('sync() → { forzar: false }', llamadas.pop(), ['invoke', 'ml_sync', { body: { forzar: false } }]);
  igual('conectar devuelve la URL de autorización', await D.conectar(), 'https://auth.example/x');
  mismo('conectar → invoke ml_oauth { action: start }', llamadas.pop(), ['invoke', 'ml_oauth', { body: { action: 'start' } }]);
  await D.desconectar();
  igual('desconectar → rpc ml_live_desconectar', llamadas.pop()[1], 'ml_live_desconectar');

  respuestaInvoke = { data: null, error: { message: 'Edge Function returned a non-2xx status code',
    context: { json: async () => ({ error: 'Solo owner o admin' }) } } };
  let msj = '';
  try { await D.sync(true); } catch (e) { msj = e.message; }
  igual('error de una función: se lee el mensaje real del cuerpo', msj, 'Solo owner o admin');

  /* Los códigos cortos del servidor ({error:'sin_config'}) se traducen; uno
     raro o que no es texto nunca llega como objeto al toast. */
  const errorConCuerpo = (cuerpo) => ({ data: null, error: { message: 'Edge Function returned a non-2xx status code',
    context: { json: async () => cuerpo } } });
  const mensajeDe = async (fn) => { try { await fn(); return '(no falló)'; } catch (e) { return e.message; } };
  respuestaInvoke = errorConCuerpo({ ok: false, error: 'sin_config' });
  igual('ml_sync {error:"sin_config"} → texto claro', await mensajeDe(() => D.sync(true)), M.MOTIVOS.sin_config);
  respuestaInvoke = errorConCuerpo({ error: 'sin_config' });
  igual('ml_oauth {error:"sin_config"} → texto claro', await mensajeDe(() => D.conectar()), M.MOTIVOS.sin_config);
  respuestaInvoke = errorConCuerpo({ error: '__proto__' });
  igual('código "__proto__" queda como texto', await mensajeDe(() => D.sync(true)), '__proto__');
  respuestaInvoke = errorConCuerpo({ error: { code: 1 } });
  igual('error que no es texto → mensaje genérico', await mensajeDe(() => D.sync(true)), 'Error del servidor');
  respuestaInvoke = { data: { url: 'https://auth.example/x' }, error: null };

  let veces = 0;
  const quitar = D.suscribir(() => { veces++; }, 30);
  const ch = canales[canales.length - 1];
  check('canal propio sobre ml_ventas', !!ch && ch.suscripto && ch.filtros[0][1].table === 'ml_ventas' && /^ml-live-rt-/.test(ch.nombre));
  ch.handler({}); ch.handler({}); ch.handler({});
  await esperar(80);
  igual('una ráfaga de 3 cambios → una sola recarga', veces, 1);
  ch.handler({});
  quitar();
  await esperar(80);
  igual('al salir no queda ningún timer pendiente', veces, 1);
  check('al salir se quita el canal', ch.quitado === true);

  /* Reconexión: realtime se vuelve a unir solo pero no reenvía lo que se
     perdió. El primer SUBSCRIBED no recarga (el montaje ya cargó); cada
     SUBSCRIBED después de una caída relee el día una vez. */
  let recargas = 0;
  const estados = [];
  const quitar2 = D.suscribir(() => { recargas++; }, 30, (ok) => estados.push(ok));
  const ch2 = canales[canales.length - 1];
  check('el canal escucha su estado', typeof ch2.alEstado === 'function');
  ch2.alEstado('SUBSCRIBED');
  await esperar(80);
  igual('primer SUBSCRIBED: no recarga', recargas, 0);
  ch2.alEstado('CHANNEL_ERROR');
  ch2.alEstado('SUBSCRIBED');
  await esperar(80);
  igual('SUBSCRIBED después de una caída: relee el día una vez', recargas, 1);
  ch2.alEstado('TIMED_OUT');
  ch2.alEstado('CLOSED');
  mismo('onEstado avisa unido (true) y caído (false)', estados, [true, false, true, false, false]);
  quitar2();
  ch2.alEstado('SUBSCRIBED');
  await esperar(80);
  igual('después de quitar: ni recarga ni aviso', `${recargas}/${estados.length}`, '1/5');
  const quitar3 = D.suscribir(() => {}, 30);
  const ch3 = canales[canales.length - 1];
  ch3.alEstado('SUBSCRIBED'); ch3.alEstado('CHANNEL_ERROR'); ch3.alEstado('SUBSCRIBED');
  quitar3();
  await esperar(80);
  check('sin onEstado (2 argumentos) tampoco rompe', ch3.quitado === true);


  /* ══ H · Registro del módulo ════════════════════════════════════════ */
  console.log('\nH · registro');
  const html = leer('web/Macario Lite.html') || '';
  const posMotor = html.search(/components\/ml-live-motor\.js\?v=\d+"/);
  const posDatos = html.search(/components\/ml-live-data\.jsx\?v=\d+"/);
  const posPant  = html.search(/components\/ml-live\.jsx\?v=\d+"/);
  const posSide  = html.search(/components\/sidebar\.jsx\?v=\d+"/);
  check('los 3 scripts con ?v=N, en orden y antes de sidebar.jsx',
    posMotor > 0 && posDatos > posMotor && posPant > posDatos && posSide > posPant);
  check('ml-live-data.jsx y ml-live.jsx cargan como text/babel',
    /type="text\/babel" src="components\/ml-live-data\.jsx/.test(html) && /type="text\/babel" src="components\/ml-live\.jsx/.test(html));

  const data = leer('web/components/data.js') || '';
  const owner = (data.match(/owner:\s*\{[^}]*items:\s*\[([^\]]*)\]/) || [])[1] || '';
  const admin = (data.match(/admin:\s*\{[^}]*items:\s*\[([^\]]*)\]/) || [])[1] || '';
  check("'ml-live' en ROLE_NAV.owner", /'ml-live'/.test(owner));
  check("'ml-live' NO en ROLE_NAV.admin (solo con permiso de módulo)", !/'ml-live'/.test(admin));
  check("'ml-live' en MODULE_TO_NAV", /'ml-live':\s*\['ml-live'\]/.test(data));

  const side = leer('web/components/sidebar.jsx') || '';
  check('ítem del sidebar con icono pulso', /id:\s*'ml-live',\s*label:\s*'Mercado Libre Live',\s*icon:\s*'pulso'/.test(side));
  check("icono 'pulso' en el Icon compartido", /case 'pulso':/.test(leer('web/components/shared.jsx') || ''));
  const app = leer('web/components/app.jsx') || '';
  check("ruta 'ml-live' con canSee", /p === 'ml-live'[\s\S]{0,200}canSee\('ml-live'\)/.test(app));
  check('exporta window.MlLivePage', /window\.MlLivePage\s*=\s*MlLivePage/.test(srcPantalla));
  check('eje Y del gráfico sin escalones con centavos (precision: 0)', /precision:\s*0/.test(sinComentarios(srcPantalla)));
  check('"En vivo" depende de que el canal realtime esté unido',
    /const enVivo\s*=[^;]*canalOk/.test(sinComentarios(srcPantalla)));
  check('la pantalla limpia canal, intervalos y gráfico',
    /clearInterval/.test(srcPantalla) && /removeChannel/.test(srcDatos) && /\.destroy\(\)/.test(srcPantalla));

  terminar();
})().catch((e) => { check('la suite terminó sin excepción', false, e && e.stack); terminar(); });
