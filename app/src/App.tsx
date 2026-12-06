import { tr } from '@/lib/i18n';
import { Routes, Route } from 'react-router'
import { Toaster } from '@/components/ui/sonner'
import Layout from './components/Layout'
import LoginPage, { accountLinkInUrl } from './components/LoginPage'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { authApi } from './services/hdApi'
import { AuthProvider, useAuth } from './lib/auth'
import { I18nProvider } from './lib/i18n'

function Gate() {
  const { me, loading, refresh } = useAuth()
  const [resetLink, setResetLink] = useState(() => Boolean(accountLinkInUrl().reset))
  /* Already signed in when a "confirm your new email" link is opened (the
     login screen handles it, and clears the URL, when signed out). */
  useEffect(() => {
    const token = accountLinkInUrl().verify
    if (loading || !me || !token) return
    window.history.replaceState(null, '', window.location.pathname)
    authApi.verify(token)
      .then(() => { toast.success(tr('Email confirmed')); void refresh() })
      .catch(() => toast.error(tr('This link is invalid or has expired')))
  }, [loading, me, refresh])
  if (loading) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-bg-primary">
        <span className="text-[11px] font-jetbrains uppercase tracking-[0.12em] text-text-tertiary">{tr("Loading…")}</span>
      </div>
    )
  }
  /* A password-reset link opens the reset form even inside a session. */
  if (!me || resetLink) return <LoginPage onLoggedIn={() => { setResetLink(false); void refresh() }} />
  /* Tenant-scoped tabs are keyed by company inside Layout, so switching
     company reloads their data without resetting the whole shell. */
  return <Layout key={me.user.id} />
}

export default function App() {
  return (
    <I18nProvider>
    <AuthProvider>
      <Toaster position="top-right" richColors theme="dark" />
      <Routes>
        <Route path="/" element={<Gate />} />
      </Routes>
    </AuthProvider>
    </I18nProvider>
  )
}
