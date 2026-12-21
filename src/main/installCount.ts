// How many people use Loom. Once a day a copy of Loom says it is running: a random id made on its
// first start, which says nothing about who you are, and its version. Nothing else is sent: no
// account, name, projects or chats. Settings, About turns it off. A copy run from source (and so
// every test run) sends nothing.

import { app } from 'electron'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { LoomSettings } from '@shared/types'
import { REMOTE_ADDRESS } from '@shared/remote'

const ADDRESS = (process.env.LOOM_REMOTE_URL || REMOTE_ADDRESS).replace(/\/+$/, '')
const ID = /^[A-Za-z0-9_-]{22}$/

interface UsageFile {
  id: string
  /** The last day (UTC) it was sent */
  last?: string
}

const file = (): string => join(app.getPath('userData'), 'install-count.json')

function load(): UsageFile {
  try {
    if (existsSync(file())) {
      const saved = JSON.parse(readFileSync(file(), 'utf8')) as Partial<UsageFile>
      if (typeof saved.id === 'string' && ID.test(saved.id)) return { id: saved.id, last: typeof saved.last === 'string' ? saved.last : undefined }
    }
  } catch {
    // A damaged file: a new id, as on a first start.
  }
  const made = { id: randomBytes(16).toString('base64url') }
  save(made)
  return made
}

function save(u: UsageFile): void {
  try {
    writeFileSync(file(), JSON.stringify(u))
  } catch {
    // Tried again tomorrow.
  }
}

let sending = false

async function maybeSend(settings: () => LoomSettings): Promise<void> {
  if (sending || settings().shareUsage === false) return
  const u = load()
  const today = new Date().toISOString().slice(0, 10)
  if (u.last === today) return
  sending = true
  try {
    const r = await fetch(`${ADDRESS}/v1/ping`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: u.id, v: app.getVersion() }),
      signal: AbortSignal.timeout(15_000)
    })
    if (r.ok) save({ ...u, last: today })
  } catch {
    // Offline: the next check tries again.
  } finally {
    sending = false
  }
}

export function setupInstallCount(settings: () => LoomSettings): void {
  // From source: a developer's copy or a test run, not someone using Loom.
  if (!app.isPackaged && process.env.LOOM_USAGE_TEST !== '1') return
  setTimeout(() => void maybeSend(settings), process.env.LOOM_USAGE_TEST === '1' ? 2_000 : 60_000)
  // A copy left open for days still counts on each of them.
  setInterval(() => void maybeSend(settings), 60 * 60_000)
}
