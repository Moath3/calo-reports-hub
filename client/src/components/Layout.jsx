import { useState, useEffect, useRef } from 'react';
import { Outlet, NavLink, useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import api from '../utils/api';

// Path → tool name for usage tracking (matched by prefix).
const TOOL_MAP = [
  ['/leave-balances', 'Leave Balances'], ['/time-attendance', 'Time & Attendance'],
  ['/data-hygiene', 'Data Hygiene'], ['/mobility', 'Mobility'], ['/entity-admins', 'Entity Admins'],
  ['/reports', 'Reports'], ['/zelt-report', 'Report from Zelt'], ['/activity', 'Activity Log'],
  ['/guide', 'Guide'], ['/settings', 'Settings'],
];
const toolForPath = (p) => (TOOL_MAP.find(([pre]) => p === pre || p.startsWith(pre + '/')) || [])[1] || null;
import CaloLogo from './CaloLogo';
import { Icon } from './ui';
import { Menu, X, LogOut, Settings as SettingsIcon } from 'lucide-react';

const SIDEBAR_WIDTH = 240;
const SIDEBAR_WIDTH_COLLAPSED = 76;

// Grouped nav: the people tools lead (that's what the hub is now); the report
// builder + templates live under their own Reports group.
const navGroups = [
  { label: null, items: [
    { to: '/',               icon: 'Home',           label: 'Home' },
  ]},
  { label: 'People tools', items: [
    { to: '/assistant',       icon: 'Sparkles',       label: 'Data Assistant', hrOrAdmin: true },
    { to: '/sheet-merge',     icon: 'GitMerge',       label: 'Sheet Merge', tool: 'sheet-merge' },
    { to: '/leave-balances',  icon: 'CalendarCheck',  label: 'Leave Balances' },
    { to: '/time-attendance', icon: 'Clock',          label: 'Time & Attendance' },
    { to: '/data-hygiene',    icon: 'ShieldCheck',    label: 'Data Hygiene', hrOrAdmin: true, beta: true },
    { to: '/mobility',        icon: 'TrendingUp',     label: 'Mobility', hrOrAdmin: true },
    { to: '/entity-admins',   icon: 'Users',          label: 'Entity Admins', hrOrAdmin: true },
    { to: '/activity',        icon: 'Activity',       label: 'Activity log', adminOnly: true },
  ]},
  { label: 'Reports', items: [
    { to: '/reports', icon: 'FileText', label: 'Reports', accent: true, children: [
      { tab: 'list', icon: 'FolderOpen', label: 'My reports' },
      { tab: 'new',  icon: 'Plus',       label: 'New report' },
      { tab: 'zelt', icon: 'Table',      label: 'From Zelt' },
    ]},
  ]},
];

const footerNav = [
  { to: '/guide',    icon: 'BookOpen', label: 'Guide' },
  { to: '/settings', icon: 'Settings', label: 'Settings' },
];

function NavItem({ to, icon, label, active, accent, beta, collapsed, onClick, child }) {
  const [hovered, setHovered] = useState(false);
  let bg = 'transparent', fg = child ? 'var(--ink-500)' : 'var(--ink-700)';
  if (accent && !active) { bg = 'var(--calo-500)'; fg = '#fff'; }
  if (active) { bg = 'var(--ink-900)'; fg = '#fff'; }
  else if (hovered && !accent) { bg = 'var(--ink-100)'; fg = 'var(--ink-900)'; }
  return (
    <NavLink
      to={to}
      end={to === '/'}
      onClick={onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        display: 'flex', alignItems: 'center', gap: child ? 10 : 12,
        padding: child ? '7px 12px' : '10px 12px', borderRadius: 'var(--r-md)',
        background: bg, color: fg, fontSize: child ? 13 : 14, fontWeight: child ? 600 : 700,
        textDecoration: 'none', letterSpacing: '-0.01em',
        justifyContent: collapsed ? 'center' : 'flex-start',
        transition: 'all .16s ease',
      }}
    >
      <Icon name={icon} size={child ? 16 : 18} />
      {!collapsed && <span>{label}</span>}
      {!collapsed && beta && (
        <span style={{
          fontSize: 8.5, fontWeight: 900, letterSpacing: '.1em',
          padding: '2px 6px', borderRadius: 999, lineHeight: 1.3,
          background: active ? 'rgba(255,255,255,.18)' : 'var(--calo-50)',
          color: active ? '#fff' : 'var(--calo-700)',
          border: active ? '1px solid rgba(255,255,255,.3)' : '1px solid var(--calo-200)',
        }}>BETA</span>
      )}
    </NavLink>
  );
}

function getInitials(name) {
  if (!name) return 'U';
  const parts = name.trim().split(/\s+/);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

export default function Layout() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [sideOpen, setSideOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [userMenu, setUserMenu] = useState(false);

  const handleLogout = () => {
    setUserMenu(false);
    logout();
    navigate('/login');
  };

  const sidebarWidth = collapsed ? SIDEBAR_WIDTH_COLLAPSED : SIDEBAR_WIDTH;
  const isActive = (to) => to === '/' ? location.pathname === '/' : location.pathname.startsWith(to);
  const reportsTab = new URLSearchParams(location.search).get('tab') || 'list';

  // Record a tool open once per distinct path per session (server dedups per 10m).
  const trackedRef = useRef(new Set());
  useEffect(() => {
    const tool = toolForPath(location.pathname);
    if (!tool || trackedRef.current.has(location.pathname)) return;
    trackedRef.current.add(location.pathname);
    api.trackTool(tool, location.pathname).catch(() => {});
  }, [location.pathname]);

  return (
    <div style={{ display: 'flex', minHeight: '100vh', background: 'var(--ink-50)' }}>
      {/* Mobile-only CSS — inline styles were winning over Tailwind's lg:hidden,
          so we use an explicit media query instead. */}
      <style>{`
        .calo-mobile-only { display: flex; }
        .calo-mobile-overlay { display: block; }
        @media (min-width: 1024px) {
          .calo-mobile-only { display: none !important; }
          .calo-mobile-overlay { display: none !important; }
        }
      `}</style>

      {/* Mobile overlay */}
      {sideOpen && (
        <div
          className="calo-mobile-overlay"
          style={{ position: 'fixed', inset: 0, background: 'rgba(10,31,23,.35)', zIndex: 30 }}
          onClick={() => setSideOpen(false)}
        />
      )}

      {/* Sidebar */}
      <aside
        className={sideOpen ? 'sidebar-open' : ''}
        style={{
          width: sidebarWidth,
          flexShrink: 0,
          background: '#fff',
          borderRight: '1px solid var(--ink-200)',
          display: 'flex', flexDirection: 'column',
          transition: 'width .25s ease, transform .25s ease',
          position: 'sticky', top: 0, height: '100vh',
          zIndex: 40,
        }}
      >
        <style>{`
          @media (max-width: 1023px) {
            aside {
              position: fixed !important;
              top: 0 !important;
              left: 0 !important;
              bottom: 0 !important;
              transform: translateX(-100%);
              width: ${SIDEBAR_WIDTH}px !important;
              z-index: 40 !important;
            }
            aside.sidebar-open { transform: translateX(0); }
          }
        `}</style>

        {/* Logo + collapse toggle */}
        <div style={{ padding: '22px 20px 14px 20px', display: 'flex', alignItems: 'center', gap: 10 }}>
          <CaloLogo size={22} color="var(--calo-500)" />
          {!collapsed && (
            <span style={{ fontSize: 11, fontWeight: 900, letterSpacing: '.16em', color: 'var(--ink-500)' }}>PEOPLE HUB</span>
          )}
          <div style={{ flex: 1 }} />
          {!collapsed && (
            <button
              className="lg:hidden"
              onClick={() => setSideOpen(false)}
              style={{ padding: 4, color: 'var(--ink-500)', border: 'none', background: 'none', cursor: 'pointer' }}
            >
              <X size={18} />
            </button>
          )}
        </div>

        {/* Main nav */}
        <nav style={{ padding: '8px 12px', display: 'flex', flexDirection: 'column', gap: 2 }}>
          {navGroups.map((g, gi) => {
            const items = g.items.filter(n =>
              (!n.adminOnly || user?.role === 'admin') &&
              (!n.hrOrAdmin || user?.role === 'admin' || user?.role === 'hr') &&
              (!n.tool || user?.role === 'admin' || (user?.tools || []).includes(n.tool)));
            if (!items.length) return null;
            return (
              <div key={g.label || gi} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                {g.label && !collapsed && (
                  <div style={{ fontSize: 10, fontWeight: 900, letterSpacing: '.14em', textTransform: 'uppercase', color: 'var(--ink-400)', padding: '12px 12px 4px' }}>
                    {g.label}
                  </div>
                )}
                {g.label && collapsed && <div style={{ height: 1, background: 'var(--ink-100)', margin: '10px 8px' }} />}
                {items.map(n => (
                  <div key={n.to} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <NavItem
                      {...n}
                      active={isActive(n.to)}
                      collapsed={collapsed}
                      onClick={() => setSideOpen(false)}
                    />
                    {/* Reports sub-tabs expand while you're in the Reports section. */}
                    {n.children && !collapsed && isActive(n.to) && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginLeft: 14 }}>
                        {n.children.map(c => (
                          <NavItem
                            key={c.tab}
                            to={`/reports?tab=${c.tab}`}
                            icon={c.icon}
                            label={c.label}
                            active={location.pathname === '/reports' && reportsTab === c.tab}
                            collapsed={collapsed}
                            onClick={() => setSideOpen(false)}
                            child
                          />
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            );
          })}
        </nav>

        <div style={{ flex: 1 }} />

        {/* Footer nav + user */}
        <div style={{ padding: '8px 12px 16px 12px', borderTop: '1px solid var(--ink-100)' }}>
          {footerNav.map(n => (
            <NavItem
              key={n.to}
              {...n}
              active={isActive(n.to)}
              collapsed={collapsed}
              onClick={() => setSideOpen(false)}
            />
          ))}

          {/* User profile */}
          <div style={{ position: 'relative' }}>
            <button
              onClick={() => setUserMenu(v => !v)}
              style={{
                display: 'flex', alignItems: 'center', gap: 10,
                padding: '10px 10px', marginTop: 8, width: '100%',
                background: userMenu ? 'var(--ink-100)' : 'transparent',
                borderRadius: 'var(--r-md)', border: 'none',
                cursor: 'pointer', textAlign: 'left',
              }}
            >
              <div style={{
                width: 32, height: 32, borderRadius: '50%',
                background: 'linear-gradient(135deg, var(--calo-400), var(--calo-700))',
                color: '#fff', fontWeight: 900, fontSize: 12,
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                flexShrink: 0,
              }}>{getInitials(user?.name)}</div>
              {!collapsed && (
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 700, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', color: 'var(--ink-900)' }}>
                    {user?.name || 'User'}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--ink-500)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {user?.role === 'admin' ? 'Admin' : user?.role === 'hr' ? 'HR' : 'Employee'}{user?.department ? ` · ${user.department}` : ''}
                  </div>
                </div>
              )}
            </button>

            {userMenu && (
              <div style={{
                position: 'absolute', bottom: '100%', left: 0, right: 0, marginBottom: 4,
                background: '#fff', borderRadius: 'var(--r-md)',
                border: '1px solid var(--ink-200)', boxShadow: 'var(--shadow-lg)',
                padding: 4, zIndex: 50,
              }}>
                <button
                  onClick={() => { setUserMenu(false); navigate('/settings'); }}
                  style={{
                    width: '100%', textAlign: 'left', padding: '8px 12px', border: 'none', background: 'transparent',
                    fontSize: 13, fontWeight: 700, color: 'var(--ink-700)',
                    borderRadius: 'var(--r-sm)', cursor: 'pointer',
                    display: 'flex', alignItems: 'center', gap: 8,
                  }}
                  onMouseEnter={e => e.currentTarget.style.background = 'var(--ink-50)'}
                  onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                >
                  <SettingsIcon size={14} /> Settings
                </button>
                <button
                  onClick={handleLogout}
                  style={{
                    width: '100%', textAlign: 'left', padding: '8px 12px', border: 'none', background: 'transparent',
                    fontSize: 13, fontWeight: 700, color: 'var(--danger)',
                    borderRadius: 'var(--r-sm)', cursor: 'pointer',
                    display: 'flex', alignItems: 'center', gap: 8,
                  }}
                  onMouseEnter={e => e.currentTarget.style.background = '#FDECEC'}
                  onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                >
                  <LogOut size={14} /> Sign out
                </button>
              </div>
            )}
          </div>
        </div>
      </aside>

      {/* Main */}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        {/* Mobile top bar — hamburger opens drawer, logo goes home.
            Uses .calo-mobile-only so inline styles don't fight the media query. */}
        <header
          className="calo-mobile-only"
          style={{
            height: 56, borderBottom: '1px solid var(--ink-200)',
            background: '#fff', alignItems: 'center',
            padding: '0 8px', flexShrink: 0,
            position: 'sticky', top: 0, zIndex: 20,
          }}
        >
          <button
            onClick={() => setSideOpen(true)}
            aria-label="Open menu"
            title="Open menu"
            style={{
              width: 44, height: 44, display: 'inline-flex',
              alignItems: 'center', justifyContent: 'center',
              border: 'none', background: 'none', cursor: 'pointer',
              color: 'var(--ink-700)', borderRadius: 10,
              transition: 'background .15s',
            }}
            onMouseEnter={e => e.currentTarget.style.background = 'var(--ink-100)'}
            onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
          >
            <Menu size={22} />
          </button>
          <button
            onClick={() => navigate('/')}
            aria-label="Go to home"
            title="Go to home"
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 8,
              marginLeft: 4, padding: '8px 12px',
              border: 'none', background: 'none', cursor: 'pointer', borderRadius: 10,
              transition: 'background .15s',
            }}
            onMouseEnter={e => e.currentTarget.style.background = 'var(--ink-100)'}
            onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
          >
            <CaloLogo size={18} color="var(--calo-500)" />
            <span style={{ fontSize: 11, fontWeight: 900, letterSpacing: '.16em', color: 'var(--ink-500)' }}>PEOPLE HUB</span>
          </button>
        </header>

        <main className="app-main" style={{ flex: 1, minWidth: 0, overflowX: 'hidden' }}>
          <Outlet />
        </main>
      </div>
    </div>
  );
}
