'use client'

import { useState, useEffect } from 'react'
import { canAccessModule } from '@/lib/modules'
import { supabase } from '@/lib/supabase'

// Role and allowed modules come from /api/me/access, which reads them on the
// server. Reading them straight from Supabase in the browser failed for users
// whose profile row the row-level-security policies hide.
//
// The answer is shared by every component and kept for a short time, so going
// from one module to another does not wait on the server again. It is dropped
// when the user signs in or out, and refreshed in the background once stale.
// The server still checks access on every API call; this cache only decides
// what the sidebar and pages show.

type Access = { role: string | null; modules: string[] }

const FRESH_MS = 60_000
let cached: Access | null = null
let cachedAt = 0
let inflight: Promise<Access> | null = null
const listeners = new Set<(a: Access) => void>()

// "Access Denied" used to appear when this request failed for a moment: most
// often the login token had just expired (it lasts an hour, and a laptop
// waking from sleep sends the request before the token is renewed). A failure
// is now never taken as "no access": the session is renewed and the request
// tried again, and if it still fails the last known access is kept.
async function fetchOnce(): Promise<{ ok: true; access: Access } | { ok: false; status: number }> {
  try {
    const res = await fetch('/api/me/access', { cache: 'no-store' })
    if (!res.ok) return { ok: false, status: res.status }
    const data = await res.json()
    return { ok: true, access: { role: data.role ?? null, modules: Array.isArray(data.modules) ? data.modules : [] } }
  } catch {
    return { ok: false, status: 0 }
  }
}

async function fetchAccess(): Promise<Access> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetchOnce()
    if (r.ok) return r.access
    if (r.status === 403) return { role: null, modules: [] } // a real "no"
    // Expired token or network blip: renew the session, wait a moment, retry
    try { if (r.status === 401) await supabase.auth.refreshSession(); else await supabase.auth.getSession() } catch {}
    await new Promise(res => setTimeout(res, 600 * (attempt + 1)))
  }
  // Still failing: keep what we knew rather than locking the user out
  return cached ?? { role: null, modules: [] }
}

function loadAccess(): Promise<Access> {
  if (!inflight) {
    inflight = fetchAccess().then(a => {
      cached = a
      cachedAt = Date.now()
      inflight = null
      listeners.forEach(fn => fn(a))
      return a
    })
  }
  return inflight
}

let authWatching = false
function watchAuth() {
  if (authWatching || typeof window === 'undefined') return
  authWatching = true
  supabase.auth.onAuthStateChange(event => {
    if (event === 'SIGNED_IN' || event === 'SIGNED_OUT' || event === 'USER_UPDATED') {
      cached = null
      cachedAt = 0
      if (event !== 'SIGNED_OUT') loadAccess()
    }
  })
}

export function useAllowedModules() {
  const [access, setAccess] = useState<Access | null>(cached)

  useEffect(() => {
    watchAuth()
    listeners.add(setAccess)
    // Fresh enough: use it. Stale: show it and refresh behind it. None: load.
    if (!cached || Date.now() - cachedAt > FRESH_MS) loadAccess().then(setAccess)
    return () => { listeners.delete(setAccess) }
  }, [])

  const role = access?.role ?? null
  const allowedModules = access?.modules ?? []

  function canAccess(moduleId: string) {
    if (role === 'admin') return true
    return canAccessModule(allowedModules, moduleId)
  }

  return { role, allowedModules, canAccess, loading: access === null }
}
