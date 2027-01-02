import { useQuery } from '@tanstack/react-query'
import { NavLink, Outlet } from 'react-router-dom'

import { get } from '../api/client.js'
import { useAuth } from '../auth/AuthContext.jsx'

const LINKS = [
  { to: '/', label: 'Overview', end: true },
  { to: '/servers', label: 'Servers' },
  { to: '/models', label: 'llama.cpp models' },
  { to: '/loom-models', label: 'Loom packages' },
  { to: '/media-models', label: 'Media API models' },
  { to: '/images', label: 'Images' },
  { to: '/network', label: 'Network' },
  { to: '/profiles', label: 'Profiles' },
  { to: '/updates', label: 'Updates' },
  { to: '/settings', label: 'Settings' },
]

export function Layout() {
  const { user, logout } = useAuth()
  const version = useQuery({
    queryKey: ['version'],
    queryFn: () => get('/version'),
    staleTime: 5 * 60_000,
  })

  return (
    <div className="shell">
      <nav className="nav" aria-label="Main">
        <div className="nav-brand">
          <strong>Strix Halo</strong>
          <span>WebUI</span>
        </div>

        {LINKS.map((link) => (
          <NavLink
            key={link.to}
            to={link.to}
            end={link.end}
            className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}
          >
            {link.label}
          </NavLink>
        ))}

        <div className="nav-foot">
          <div className="row-between">
            <span className="truncate">{user?.username}</span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={logout}>
              Sign out
            </button>
          </div>
          {version.data ? (
            <span className="mono truncate" title={version.data.sha}>
              {version.data.shortSha || 'Unknown version'}
              {version.data.dirty ? ' (modified)' : ''}
            </span>
          ) : null}
        </div>
      </nav>

      <main className="main">
        <Outlet />
      </main>
    </div>
  )
}

/** Standard page header: title, one-line explanation, optional actions. */
export function PageHead({ title, description, children }) {
  return (
    <header className="page-head">
      <div>
        <h1>{title}</h1>
        {description ? <p className="muted small">{description}</p> : null}
      </div>
      {children ? <div className="row wrap">{children}</div> : null}
    </header>
  )
}
