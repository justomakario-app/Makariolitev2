/* ══ SHARED: Icons, Logo, Toast, Helpers ══ */

const { useState, useEffect, useRef, useMemo, useCallback, createContext, useContext } = React;

/* ── ICONS (24x24, stroke 1.5) ── */
const Icon = ({ n, s = 16, c = 'currentColor' }) => {
  const props = { width: s, height: s, viewBox: '0 0 24 24', fill: 'none', stroke: c, strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' };
  switch (n) {
    case 'home':       return <svg {...props}><path d="M3 12l9-9 9 9"/><path d="M5 10v10a1 1 0 001 1h4v-6h4v6h4a1 1 0 001-1V10"/></svg>;
    case 'truck':      return <svg {...props}><rect x="1" y="6" width="14" height="11" rx="1"/><path d="M15 9h4l3 4v4h-7"/><circle cx="6" cy="18" r="2"/><circle cx="18" cy="18" r="2"/></svg>;
    case 'box':        return <svg {...props}><path d="M21 8l-9-5-9 5 9 5 9-5z"/><path d="M3 8v8l9 5 9-5V8"/><path d="M12 13v8"/></svg>;
    case 'layers':     return <svg {...props}><path d="M12 2l10 6-10 6L2 8l10-6z"/><path d="M2 16l10 6 10-6"/><path d="M2 12l10 6 10-6"/></svg>;
    case 'package':    return <svg {...props}><path d="M16.5 9.4l-9-5.19"/><path d="M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 003 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16z"/><path d="M3.27 6.96L12 12.01l8.73-5.05"/><path d="M12 22V12"/></svg>;
    case 'qr':         return <svg {...props}><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><path d="M14 14h3v3h-3z"/><path d="M20 14v7"/><path d="M14 20h3"/></svg>;
    case 'tag':        return <svg {...props}><path d="M20.59 13.41l-7.17 7.17a2 2 0 01-2.83 0L2 12V2h10l8.59 8.59a2 2 0 010 2.82z"/><circle cx="7" cy="7" r="1.5"/></svg>;
    case 'tools':      return <svg {...props}><path d="M14.7 6.3a1 1 0 000 1.4l1.6 1.6a1 1 0 001.4 0l3.77-3.77a6 6 0 01-7.94 7.94l-6.91 6.91a2.12 2.12 0 01-3-3l6.91-6.91a6 6 0 017.94-7.94l-3.76 3.76z"/></svg>;
    case 'history':    return <svg {...props}><path d="M3 12a9 9 0 109-9 9.7 9.7 0 00-7 3l-2 2"/><path d="M3 4v5h5"/><path d="M12 7v5l4 2"/></svg>;
    case 'users':      return <svg {...props}><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 00-3-3.87"/><path d="M16 3.13a4 4 0 010 7.75"/></svg>;
    case 'settings':   return <svg {...props}><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 11-4 0v-.09a1.65 1.65 0 00-1-1.51 1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 11-2.83-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 110-4h.09a1.65 1.65 0 001.51-1 1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 112.83-2.83l.06.06a1.65 1.65 0 001.82.33h0a1.65 1.65 0 001-1.51V3a2 2 0 114 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 112.83 2.83l-.06.06a1.65 1.65 0 00-.33 1.82v0a1.65 1.65 0 001.51 1H21a2 2 0 110 4h-.09a1.65 1.65 0 00-1.51 1z"/></svg>;
    case 'bell':       return <svg {...props}><path d="M18 8a6 6 0 00-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 01-3.46 0"/></svg>;
    case 'logout':     return <svg {...props}><path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4"/><path d="M16 17l5-5-5-5"/><path d="M21 12H9"/></svg>;
    case 'trending-up': return <svg {...props}><path d="M23 6l-9.5 9.5-5-5L1 18"/><path d="M17 6h6v6"/></svg>;
    case 'plus':       return <svg {...props}><path d="M12 5v14M5 12h14"/></svg>;
    case 'check':      return <svg {...props}><path d="M20 6L9 17l-5-5"/></svg>;
    case 'check-circle': return <svg {...props}><path d="M22 11.08V12a10 10 0 11-5.93-9.14"/><path d="M22 4L12 14.01l-3-3"/></svg>;
    case 'x':          return <svg {...props}><path d="M18 6L6 18M6 6l12 12"/></svg>;
    case 'arrow-left': return <svg {...props}><path d="M19 12H5M12 19l-7-7 7-7"/></svg>;
    case 'arrow-right':return <svg {...props}><path d="M5 12h14M12 5l7 7-7 7"/></svg>;
    case 'chev-down':  return <svg {...props}><path d="M6 9l6 6 6-6"/></svg>;
    case 'chev-right': return <svg {...props}><path d="M9 18l6-6-6-6"/></svg>;
    case 'search':     return <svg {...props}><circle cx="11" cy="11" r="8"/><path d="M21 21l-4.35-4.35"/></svg>;
    case 'filter':     return <svg {...props}><path d="M22 3H2l8 9.46V19l4 2v-8.54L22 3z"/></svg>;
    case 'download':   return <svg {...props}><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/></svg>;
    case 'upload':     return <svg {...props}><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><path d="M17 8l-5-5-5 5"/><path d="M12 3v12"/></svg>;
    case 'edit':       return <svg {...props}><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>;
    case 'trash':      return <svg {...props}><path d="M3 6h18"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>;
    case 'lock':       return <svg {...props}><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0110 0v4"/></svg>;
    case 'user':       return <svg {...props}><path d="M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>;
    case 'menu':       return <svg {...props}><path d="M3 12h18M3 6h18M3 18h18"/></svg>;
    case 'eye':        return <svg {...props}><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>;
    case 'eye-off':    return <svg {...props}><path d="M17.94 17.94A10.07 10.07 0 0112 20c-7 0-11-8-11-8a18.45 18.45 0 015.06-5.94M9.9 4.24A9.12 9.12 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.16 3.19m-6.72-1.07a3 3 0 11-4.24-4.24"/><path d="M1 1l22 22"/></svg>;
    case 'copy':       return <svg {...props}><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg>;
    case 'refresh':    return <svg {...props}><path d="M23 4v6h-6"/><path d="M1 20v-6h6"/><path d="M3.51 9a9 9 0 0114.85-3.36L23 10"/><path d="M20.49 15A9 9 0 015.64 18.36L1 14"/></svg>;
    case 'alert':      return <svg {...props}><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><path d="M12 9v4M12 17h.01"/></svg>;
    case 'info':       return <svg {...props}><circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/></svg>;
    case 'calendar':   return <svg {...props}><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>;
    case 'clock':      return <svg {...props}><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg>;
    case 'shield':     return <svg {...props}><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>;
    case 'spark':      return <svg {...props}><path d="M3 12h4l3-9 4 18 3-9h4"/></svg>;
    case 'send':       return <svg {...props}><path d="M22 2L11 13"/><path d="M22 2l-7 20-4-9-9-4 20-7z"/></svg>;
    case 'chart':      return <svg {...props}><path d="M3 3v18h18"/><path d="M7 14l4-4 3 3 5-6"/></svg>;
    case 'dollar':     return <svg {...props}><path d="M12 1v22"/><path d="M17 5H9.5a3.5 3.5 0 000 7h5a3.5 3.5 0 010 7H6"/></svg>;
    case 'package-check': return <svg {...props}><path d="M16 16l2 2 4-4"/><path d="M21 10V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 003 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l2-1.13"/><path d="M3.27 6.96L12 12.01l8.73-5.05"/><path d="M12 22V12"/></svg>;
    case 'flame':      return <svg {...props}><path d="M8.5 14.5A2.5 2.5 0 0011 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 11-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 002.5 2.5z"/></svg>;
    case 'briefcase':  return <svg {...props}><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 21V5a2 2 0 00-2-2h-4a2 2 0 00-2 2v16"/></svg>;
    case 'store':      return <svg {...props}><path d="M3 9l1-5h16l1 5"/><path d="M3 9a2 2 0 002 2h14a2 2 0 002-2"/><path d="M5 11v9h14v-9"/><path d="M9 21v-6h6v6"/></svg>;
    case 'clip':       return <svg {...props}><path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/></svg>;
    case 'file':       return <svg {...props}><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><path d="M14 2v6h6"/></svg>;
    case 'megaphone':  return <svg {...props}><path d="M3 11l19-9-9 19-2-8-8-2z"/></svg>;
    /* Línea de pulso cardíaco (Mercado Libre Live) */
    case 'pulso':      return <svg {...props}><path d="M2 12h4.5l2-4.5 3.5 10 3-8 2 2.5H22"/></svg>;
    default: return null;
  }
};

/* ── Próximamente placeholder reutilizable ── */
const ProximamentePlaceholder = ({ nombre }) => (
  <div className="proximamente-placeholder">
    <span className="proximamente-icon">🔧</span>
    <h3>{nombre || 'Próximamente'}</h3>
    <p>Esta sección está en desarrollo.</p>
  </div>
);
window.ProximamentePlaceholder = ProximamentePlaceholder;

/* ── LOGO — JUSTO MAKARIO Home ── */
function Logo({ size = 'sm' }) {
  // size: 'sm' (sidebar) | 'lg' (login)
  const dims = size === 'lg'
    ? { main: 22, sub: 16, regGap: -8 }
    : { main: 14, sub: 11, regGap: -5 };
  return (
    <div style={{
      display:'flex', flexDirection:'column', alignItems:'center', justifyContent:'center',
      lineHeight: 1, position:'relative', textAlign:'center',
    }}>
      <div style={{
        position:'relative',
        fontFamily:'var(--font)',
        fontWeight: 900,
        fontSize: dims.main,
        letterSpacing: '-0.01em',
        color: 'var(--ink)',
        lineHeight: 1.05,
      }}>
        <span style={{display:'block'}}>JUSTO</span>
        <span style={{display:'block'}}>MAKARIO</span>
        {/* ® */}
        <span style={{
          position:'absolute',
          top: 1,
          right: -10,
          fontSize: dims.main * 0.42,
          fontWeight: 600,
          color: 'var(--ink-muted)',
        }}>®</span>
      </div>
      <div style={{
        fontFamily: 'Georgia, "Times New Roman", serif',
        fontStyle: 'italic',
        fontWeight: 400,
        fontSize: dims.sub,
        color: 'var(--ink)',
        marginTop: 2,
      }}>
        Home
      </div>
    </div>
  );
}

/* ── TOAST CONTEXT ── */
const ToastCtx = createContext(null);
function useToast() { return useContext(ToastCtx); }

/* ── MOCK reactivity hook — se re-renderiza cuando MOCK_BUS emite ── */
function useMockData() {
  const [, set] = useState(0);
  useEffect(() => {
    if (!window.MOCK_BUS) return;
    return window.MOCK_BUS.subscribe(() => set(n => n + 1));
  }, []);
  return window.MOCK;
}

function ToastProvider({ children }) {
  const [items, setItems] = useState([]);

  const dismiss = useCallback((id) => {
    setItems(s => s.map(i => i.id===id ? {...i, show:false} : i));
    setTimeout(() => setItems(s => s.filter(i => i.id !== id)), 400);
  }, []);

  /* Marca el action como "consumido" (botón ya disparado). El toast
     queda visible un poco más para que el operario vea el feedback,
     pero el botón no acepta clicks subsiguientes. */
  const consumeAction = useCallback((id) => {
    setItems(s => s.map(i => i.id === id ? { ...i, consumed: true } : i));
  }, []);

  /* push(msg, kind='info', opts?)
     opts puede ser un number (back-compat: dur en ms) o un objeto:
       { dur?: number = 2800, action?: { label, onClick } } */
  const push = useCallback((msg, kind='info', opts) => {
    const isObj = opts && typeof opts === 'object';
    const dur = isObj ? (opts.dur ?? 2800) : (typeof opts === 'number' ? opts : 2800);
    const action = isObj ? opts.action : null;
    const id = Math.random().toString(36).slice(2);
    setItems(s => [...s, { id, msg, kind, action, show:false, consumed:false }]);
    requestAnimationFrame(() => setItems(s => s.map(i => i.id===id ? {...i, show:true} : i)));
    setTimeout(() => dismiss(id), dur);
    return id;
  }, [dismiss]);

  const api = useMemo(() => ({
    success: (m, opts) => push(m, 'success', opts),
    error:   (m, opts) => push(m, 'error',   opts),
    info:    (m, opts) => push(m, 'info',    opts),
    warning: (m, opts) => push(m, 'warning', opts),
    dismiss,
  }), [push, dismiss]);

  return (
    <ToastCtx.Provider value={api}>
      {children}
      <div style={{position:'fixed', top:24, right:24, zIndex:5000, display:'flex', flexDirection:'column', gap:8, pointerEvents:'none'}}>
        {items.map(t => (
          <div key={t.id} className={`toast toast-${t.kind} ${t.show?'show':''}`} style={{pointerEvents:'auto'}}>
            <Icon n={t.kind==='success'?'check-circle':t.kind==='error'?'alert':t.kind==='warning'?'alert':'info'} s={16}/>
            <span style={{flex:1}}>{t.msg}</span>
            {t.action && (
              <button
                disabled={!!t.consumed}
                onClick={() => {
                  if (t.consumed) return;
                  consumeAction(t.id);
                  try { t.action.onClick(); } catch (e) {}
                  setTimeout(() => dismiss(t.id), 800);
                }}
                style={{
                  marginLeft:8, padding:'4px 10px', fontSize:11, fontWeight:700,
                  letterSpacing:'.06em', textTransform:'uppercase',
                  background:'rgba(255,255,255,.18)', color:'inherit',
                  border:'1px solid rgba(255,255,255,.35)', borderRadius:4,
                  cursor: t.consumed ? 'default' : 'pointer',
                  opacity: t.consumed ? 0.5 : 1,
                  whiteSpace:'nowrap',
                }}
              >{t.consumed ? 'Hecho' : t.action.label}</button>
            )}
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

/* ── HELPERS ── */
/* Fix TZ (Cambio 2B hotfix): `YYYY-MM-DD` puro debe interpretarse como
   fecha local. new Date('2026-05-14') lo parsea como UTC midnight, lo
   que en Argentina (UTC-3) renderiza como "13 may" — bug visual que el
   cliente reportó al abrir jornada. Para timestamps con hora (con 'T')
   sigue comportándose como antes. */
function parseLocalDate(iso) {
  if (typeof iso === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    const [y, m, d] = iso.split('-').map(Number);
    return new Date(y, m - 1, d);
  }
  return new Date(iso);
}

/* Helper público: devuelve la fecha LOCAL de hoy como "YYYY-MM-DD".
   Usar este en lugar de `new Date().toISOString().slice(0,10)` para
   evitar shifts de timezone al elegir fechas. */
function todayLocalStr(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/* Color de acento por día de la semana (Cambio 2B hotfix parte 2).
   Cada jornada tiene un acento sutil que rota según el día. La idea es
   dar "personalidad" a cada día sin abrumar — se usa en el borde inferior
   de la pestaña seleccionada y en el chip "VIENDO X". El punto verde de
   la jornada activa NO se ve afectado (sigue verde fijo).
   Mapping pedido por cliente:
     lun/vie → azul cielo · mar/sab → verde menta
     mié/dom → violeta lavanda · jue → ámbar suave */
function getJornadaAccentColor(fechaStr) {
  const d = parseLocalDate(fechaStr);
  const day = d.getDay(); // 0=dom .. 6=sab
  switch (day) {
    case 1: case 5: return { name:'sky',     hex:'#3b82f6' };
    case 2: case 6: return { name:'emerald', hex:'#10b981' };
    case 3: case 0: return { name:'violet',  hex:'#8b5cf6' };
    case 4:         return { name:'amber',   hex:'#f59e0b' };
    default:        return { name:'sky',     hex:'#3b82f6' };
  }
}
function jornadaAccentRgba(fechaStr, alpha) {
  const hex = getJornadaAccentColor(fechaStr).hex;
  const r = parseInt(hex.slice(1,3), 16);
  const g = parseInt(hex.slice(3,5), 16);
  const b = parseInt(hex.slice(5,7), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

const fmt = {
  date: iso => {
    if (!iso) return '—';
    return parseLocalDate(iso).toLocaleDateString('es-AR', { day:'2-digit', month:'short' });
  },
  dateTime: iso => {
    if (!iso) return '—';
    const d = new Date(iso);
    return d.toLocaleString('es-AR', { day:'2-digit', month:'short', hour:'2-digit', minute:'2-digit' });
  },
  agoSimple: iso => {
    if (!iso) return '—';
    const min = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
    if (min < 1)   return 'ahora';
    if (min < 60)  return `hace ${min} min`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `hace ${hr}h`;
    const d = Math.floor(hr / 24);
    return `hace ${d}d`;
  },
  todayLocal: () => todayLocalStr(),
};

/* ── EXPORT GLOBALS ── */
Object.assign(window, { Icon, Logo, ToastProvider, ToastCtx, useToast, useMockData, fmt, parseLocalDate, todayLocalStr, getJornadaAccentColor, jornadaAccentRgba });
