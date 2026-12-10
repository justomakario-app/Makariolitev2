/* ══ SIDEBAR — filtrado por rol ══ */

function Sidebar({ current, onNav, onLogout, unread }) {
  const u = window.MOCK.user;
  /* S2.22: set efectivo de navegación. Para un admin con permisos por
     módulo es allowedNavSet() (reemplazo total); para el resto (owner /
     admin sin permisos / operarios) es su ROLE_NAV de siempre. */
  const allowed = window.effectiveNavSet
    ? window.effectiveNavSet()
    : new Set(window.MOCK.ROLE_NAV[u.role]?.items || []);

  /* todos los items posibles */
  const all = [
    { sec:'principal', label:'Principal' },
    { id:'dashboard',     label:'Dashboard',          icon:'home' },
    /* En vivo: va arriba, en rojo y con un punto que titila (pedido del dueño). */
    { id:'ml-live',        label:'Mercado Libre Live', icon:'pulso', live: true },
    { id:'stock',         label:'Stock',              icon:'package' },

    { sec:'produccion', label:'Producción' },
    { id:'produccion-hub', label:'Producción',          icon:'tools' },
    { id:'registrar',      label:'Registrar producción', icon:'plus' },

    { sec:'gestion', label:'Gestión' },
    { id:'administracion', label:'Administración',     icon:'briefcase' },
    { id:'ventas',         label:'Ventas',             icon:'store' },
    { id:'finanzas',       label:'Finanzas',           icon:'dollar' },
    { id:'rrhh',           label:'Recursos Humanos',   icon:'users' },
    { id:'marketing',      label:'Marketing',          icon:'megaphone' },
    { id:'metricas-seller', label:'Métricas Seller',   icon:'chart' },

    { sec:'otros', label:'Otros' },
    { id:'historico',     label:'Histórico',          icon:'history' },
    { id:'catalogo',      label:'Catálogo',           icon:'tag' },
    { id:'equipo',        label:'Equipo',             icon:'users' },

    { sec:'sistema', label:'Sistema' },
    { id:'notificaciones', label:'Notificaciones',    icon:'bell', badge: unread },
    { id:'perfil',        label:'Mi Perfil',          icon:'user' },
  ];

  /* filtrar por rol — quitar items y secciones vacías.
     Toda la sección Gestión requiere FEATURE_ADMIN=true (heredado de B.1). */
  const GESTION_IDS = new Set(['administracion','ventas','finanzas','rrhh','marketing']);
  const visible = all.filter(it =>
    it.sec || (allowed.has(it.id) && (!GESTION_IDS.has(it.id) || window.FEATURE_ADMIN === true))
  );
  /* quitar headers de sección que quedaron sin items debajo */
  const cleaned = visible.filter((it, i) => {
    if (!it.sec) return true;
    const next = visible[i+1];
    return next && !next.sec;
  });

  return (
    <aside className="sidebar">
      <div className="sidebar-logo">
        <Logo size="sm"/>
      </div>

      <nav className="sidebar-nav">
        {cleaned.map((it, i) => it.sec ? (
          <div key={`s-${i}`} className="nav-section-label">{it.label}</div>
        ) : (
          <button
            key={it.id}
            className={`nav-item ${it.live ? 'nav-item-live' : ''} ${current === it.id ? 'active' : ''}`}
            onClick={() => onNav(it.id)}
          >
            <span className="nav-icon" style={it.tint?{color:it.tint}:undefined}><Icon n={it.icon} s={15}/></span>
            <span className="nav-label">{it.label}</span>
            {it.badge ? <span className="nav-badge">{it.badge}</span> : null}
            {it.live ? <span className="nav-live-dot" aria-label="En vivo" title="En vivo"/> : null}
          </button>
        ))}
      </nav>

      <div className="sidebar-user">
        <div className="user-row">
          <div className="user-avatar">{u.initials}</div>
          <div style={{flex:1, minWidth:0}}>
            <div style={{fontSize:12, fontWeight:700, color:'var(--ink)', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap'}}>{u.name}</div>
            <div style={{fontSize:9, color:'var(--ink-muted)', textTransform:'uppercase', letterSpacing:'.1em', fontWeight:700}}>{u.roleLabel}</div>
          </div>
        </div>
        <button className="logout-btn" onClick={onLogout}>
          <Icon n="logout" s={11}/>
          Cerrar sesión
        </button>
      </div>
    </aside>
  );
}

window.Sidebar = Sidebar;
