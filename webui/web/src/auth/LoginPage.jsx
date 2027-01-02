import { useState } from 'react'

import { useAuth } from './AuthContext.jsx'

export function LoginPage() {
  const { login } = useAuth()
  // Deliberately empty, and deliberately not remembered anywhere: a prefilled
  // box hands a valid account name to whoever reaches the login screen. It used
  // to default to "admin", which both gave that name away and was wrong for
  // any account that had been renamed.
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)

  async function onSubmit(event) {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await login(username, password)
    } catch (err) {
      setError(err.message)
      setPassword('')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="login-wrap">
      <form className="card login-card" onSubmit={onSubmit}>
        <div className="login-title">
          <h1>Strix Halo WebUI</h1>
          <span>Servers, models and images on this box</span>
        </div>

        {error ? (
          <div className="alert alert-danger small" role="alert">
            {error}
          </div>
        ) : null}

        <div className="field">
          <label htmlFor="username">Username</label>
          <input
            id="username"
            type="text"
            autoComplete="username"
            required
            autoFocus
            value={username}
            onChange={(e) => setUsername(e.target.value)}
          />
        </div>

        <div className="field">
          <label htmlFor="password">Password</label>
          <input
            id="password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>

        <button className="btn btn-primary" type="submit" disabled={busy || !password || !username}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>

        <p className="small faint">
          <code>webui/install.sh</code> printed the password once. Forgotten? Reset it on the box with{' '}
          <code>webui/scripts/shx-passwd</code>.
        </p>
      </form>
    </div>
  )
}
