// Phone access, part two: a linked phone's dev servers and git. These live in Loom's main process,
// so they are answered here rather than by a window. The phone only names things Loom listed for
// it (a project, a target, a server, a changed file, a commit): folders and commands are always
// Loom's own, looked up here, never taken from the phone.

import type { GitChanges, GitPatch, LoomSettings, RunTarget, ServerInfo, TunnelInfo } from '@shared/types'
import type { PhoneWork, RemoteDone, RemoteGit, RemoteServer, ToPhone } from '@shared/remote'
import { writeCommitMessage } from './claude'
import { diffForMessage, gitChanges, gitCommit, gitCommitFiles, gitFetch, gitLog, gitPatch, gitPull, gitPush } from './git'
import { detectRunTargets, listServers, missingPackages, onServerOutput, onServersChanged, restartServer, serverLog, startServer, stopServer, userEnv } from './servers'
import { findCloudflared, listTunnels, onTunnelsChanged, startTunnel, stopTunnel } from './tunnels'

/** One connected phone, as this file needs it */
export interface WorkPhone {
  id: string
  /** The project whose servers it looks at */
  servers: string | null
  /** The server whose output it reads */
  log: string | null
  post: (m: ToPhone) => void
}

interface WorkDeps {
  projects: () => { id: string; name: string; path: string }[]
  settings: () => LoomSettings
  phones: () => WorkPhone[]
}

let deps: WorkDeps | null = null

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]/g
/** The most of a server's output a phone gets when it starts reading */
const LOG_TAIL = 30_000
const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200
const HASH = /^[0-9a-f]{7,40}$/i

/**
 * Output as a phone can show it: no colour codes, and a line a progress bar rewrites with a
 * carriage return shows only its last state.
 */
function plain(text: string): string {
  return text.replace(ANSI, '').replace(/\r\n/g, '\n').replace(/[^\n]*\r(?!\n)/g, '')
}

function projectOf(id: unknown): { id: string; name: string; path: string } | null {
  return (isId(id) && deps?.projects().find((p) => p.id === id)) || null
}

// ---------- Servers ----------

/** What each project can run, looked up again after half a minute (a package.json may change). */
const targetCache = new Map<string, { at: number; targets: RunTarget[] }>()
async function targetsOf(project: { id: string; path: string }, fresh = false): Promise<RunTarget[]> {
  const hit = targetCache.get(project.id)
  if (hit && !fresh && Date.now() - hit.at < 30_000) return hit.targets
  const others = (deps?.projects() ?? []).filter((p) => p.id !== project.id).map((p) => p.path)
  const targets = await detectRunTargets(project.path, others).catch(() => [])
  targetCache.set(project.id, { at: Date.now(), targets })
  return targets
}

function remoteServer(s: ServerInfo, tunnels: TunnelInfo[]): RemoteServer {
  const t = tunnels.find((x) => x.serverId === s.id)
  return {
    id: s.id,
    projectId: s.projectId,
    targetId: s.target.id,
    script: s.target.script,
    where: s.target.where,
    command: s.target.command,
    status: s.status,
    url: s.url,
    startedAt: s.startedAt,
    reason: s.reason,
    needsInstall: s.needsInstall,
    installing: s.installing,
    adopted: s.adopted,
    share: t ? { state: t.state, url: t.url ? `${t.url}${t.path}` : undefined, error: t.error } : undefined
  }
}

function serversNow(): RemoteServer[] {
  const tunnels = listTunnels()
  return listServers().map((s) => remoteServer(s, tunnels))
}

async function sendServers(phone: WorkPhone, projectId: string, fresh = false): Promise<void> {
  const project = projectOf(projectId)
  if (!project) return
  const targets = await targetsOf(project, fresh)
  phone.post({
    t: 'servers',
    projectId,
    targets: targets.map((x) => ({ id: x.id, script: x.script, where: x.where, command: x.command })),
    servers: serversNow().filter((s) => s.projectId === projectId),
    cloudflared: !!findCloudflared()
  })
}

/** Every phone hears which servers run; the ones looking at a project get its list again. */
let pushTimer: ReturnType<typeof setTimeout> | null = null
let lastRunning = ''
function serversChanged(): void {
  if (pushTimer) return
  pushTimer = setTimeout(() => {
    pushTimer = null
    const running = serversNow()
    const key = JSON.stringify(running)
    const changed = key !== lastRunning
    lastRunning = key
    for (const phone of deps?.phones() ?? []) {
      if (changed) phone.post({ t: 'running', servers: running })
      if (changed && phone.servers) void sendServers(phone, phone.servers)
    }
  }, 300)
}

/** Output waiting to go out, per server: sent in batches, as the relay counts messages. */
const pendingLog = new Map<string, string>()
let logTimer: ReturnType<typeof setTimeout> | null = null
function serverOutput(id: string, data: string): void {
  if (!deps?.phones().some((p) => p.log === id)) return
  pendingLog.set(id, (pendingLog.get(id) ?? '') + data)
  logTimer ??= setTimeout(() => {
    logTimer = null
    for (const [serverId, raw] of pendingLog) {
      const add = plain(raw).slice(-LOG_TAIL)
      if (!add) continue
      for (const phone of deps?.phones() ?? []) if (phone.log === serverId) phone.post({ t: 'server-log', serverId, log: { add } })
    }
    pendingLog.clear()
  }, 700)
}

function sendLog(phone: WorkPhone, serverId: string): void {
  const log = serverLog(serverId)
  phone.post({ t: 'server-log', serverId, log: { set: log ? plain(log.text).slice(-LOG_TAIL) : '' } })
}

// ---------- Git ----------

function remoteGit(c: GitChanges | null): RemoteGit | null {
  if (!c) return null
  // A file can be both staged and changed again since: the phone shows it once, by its main side.
  const files = c.files.map((f) => ({
    path: f.path,
    letter: f.conflicted ? '!' : f.untracked ? 'U' : f.staged ? f.index : f.work,
    staged: f.staged,
    lines: f.unstaged ? f.workLines : f.stagedLines,
    from: f.from
  }))
  return {
    branch: c.branch,
    upstream: c.upstream,
    remote: c.remote,
    ahead: c.ahead,
    behind: c.behind,
    fetchedAt: c.fetchedAt,
    files,
    operation: c.operation,
    stashes: c.stashes,
    hasCommits: c.hasCommits
  }
}

async function sendGit(phone: WorkPhone, projectId: string): Promise<void> {
  const project = projectOf(projectId)
  if (!project) return
  phone.post({ t: 'git', projectId, git: remoteGit(await gitChanges(project.path).catch(() => null)) })
}

function firstLine(text: string): string {
  return text.split('\n').find((l) => l.trim())?.trim() ?? ''
}

/** A git command's result, in the words the panel on the PC uses. */
function said(r: { ok: boolean; output: string; diverged?: boolean }, ok: string): RemoteDone {
  return r.ok ? { ok: true, text: ok, detail: r.output || undefined } : { ok: false, text: firstLine(r.output) || 'That did not work.', detail: r.output, diverged: r.diverged }
}

// ---------- What a phone asks ----------

export async function phoneWork(phone: WorkPhone, m: PhoneWork): Promise<void> {
  const done = (ref: string, d: RemoteDone): void => phone.post({ t: 'done', ref, done: d })
  switch (m.t) {
    case 'servers': {
      phone.servers = m.projectId === null ? null : projectOf(m.projectId)?.id ?? null
      if (phone.servers) await sendServers(phone, phone.servers, true)
      phone.post({ t: 'running', servers: serversNow() })
      return
    }
    case 'server-log': {
      phone.log = m.serverId === null ? null : listServers().some((s) => s.id === m.serverId) ? m.serverId : null
      if (phone.log) sendLog(phone, phone.log)
      return
    }
    case 'server-start': {
      if (!isId(m.ref)) return
      const project = projectOf(m.projectId)
      const target = project && isId(m.targetId) ? (await targetsOf(project, true)).find((x) => x.id === m.targetId) : undefined
      if (!project || !target) return done(m.ref, { ok: false, text: 'Loom no longer finds that in the project.' })
      // A project whose packages were never installed installs them first, as on the PC.
      const install = m.install === true || !!(await missingPackages(target).catch(() => null))
      const started = await startServer(project.id, target, install)
      return done(m.ref, { ok: true, text: install ? 'Installing its packages, then starting it.' : 'Starting.', serverId: started.id })
    }
    case 'server-stop': {
      if (!isId(m.ref)) return
      // Gone already (it ended, or was stopped on the PC): said, so the phone isn't left waiting.
      if (!listServers().some((s) => s.id === m.serverId)) return done(m.ref, { ok: false, text: 'That server is no longer running.' })
      stopServer(m.serverId)
      return done(m.ref, { ok: true, text: 'Stopping.' })
    }
    case 'server-restart': {
      if (!isId(m.ref)) return
      if (!listServers().some((s) => s.id === m.serverId)) return done(m.ref, { ok: false, text: 'That server is no longer in Loom. Start it again from the project.' })
      await restartServer(m.serverId, m.install === true)
      return done(m.ref, { ok: true, text: m.install ? 'Installing its packages, then starting it again.' : 'Starting it again.' })
    }
    case 'share': {
      if (!isId(m.ref)) return
      const server = listServers().find((s) => s.id === m.serverId)
      if (!server) return done(m.ref, { ok: false, text: 'That server is no longer running.' })
      if (!m.on) {
        stopTunnel(server.id)
        return done(m.ref, { ok: true, text: 'The public link is closed.' })
      }
      const r = startTunnel(server, userEnv())
      if (r.ok) return done(m.ref, { ok: true, text: 'Getting a public link. It takes a few seconds.' })
      return done(m.ref, {
        ok: false,
        text: r.missing ? "Public links need Cloudflare's cloudflared on the PC. Install it from Loom on the PC: Dev servers, Share." : (r.message ?? 'Loom could not open a public link.')
      })
    }
    case 'git': {
      return sendGit(phone, m.projectId)
    }
    case 'git-log': {
      const project = projectOf(m.projectId)
      if (!project) return
      const skip = typeof m.skip === 'number' && m.skip >= 0 ? Math.min(Math.floor(m.skip), 100_000) : 0
      const page = await gitLog(project.path, skip, 30).catch(() => ({ commits: [], more: false }))
      phone.post({ t: 'git-log', projectId: project.id, skip, commits: page.commits, more: page.more })
      return
    }
    case 'git-commit-files': {
      const project = projectOf(m.projectId)
      if (!project || !isId(m.ref) || !HASH.test(m.hash)) return
      const files = await gitCommitFiles(project.path, m.hash)
      phone.post({ t: 'git-commit-files', ref: m.ref, files: files.map((f) => ({ path: f.path, status: f.status })) })
      return
    }
    case 'git-patch': {
      const project = projectOf(m.projectId)
      if (!project || !isId(m.ref) || typeof m.path !== 'string') return
      const reply = (patch: GitPatch): void => phone.post({ t: 'git-patch', ref: m.ref, patch })
      // Only a file Loom itself listed: a changed one, or one the commit touched.
      if (m.commit !== undefined) {
        if (!HASH.test(m.commit)) return
        const file = (await gitCommitFiles(project.path, m.commit)).find((f) => f.path === m.path)
        return reply(file ? await gitPatch(project.path, file.abs, m.commit) : { text: '', error: 'That file is not in this commit.' })
      }
      const file = (await gitChanges(project.path))?.files.find((f) => f.path === m.path)
      return reply(file ? await gitPatch(project.path, file.abs) : { text: '', error: 'That file has no changes now.' })
    }
    case 'git-commit': {
      const project = projectOf(m.projectId)
      if (!project || !isId(m.ref)) return
      const message = typeof m.message === 'string' ? m.message.trim().slice(0, 20_000) : ''
      if (!message) return done(m.ref, { ok: false, text: 'Write a commit message first.' })
      const c = await gitChanges(project.path)
      if (!c?.files.length) return done(m.ref, { ok: false, text: 'There is nothing to commit.' })
      if (c.operation) return done(m.ref, { ok: false, text: 'A merge or rebase is half way on the PC. Finish it there first.' })
      // As Commit on the PC: what is staged, or everything when nothing is.
      const stageAll = !c.files.some((f) => f.staged)
      const count = stageAll ? c.files.length : c.files.filter((f) => f.staged).length
      const r = await gitCommit(project.path, message, stageAll)
      let result = said(r, `Committed ${count === 1 ? '1 file' : `${count} files`}.`)
      if (r.ok && m.push === true) {
        const p = await gitPush(project.path)
        // The commit is made either way: the phone clears its message, and says why the push failed.
        result = p.ok
          ? { ok: true, text: `${result.text.replace(/\.$/, '')} and pushed.` }
          : { ok: false, committed: true, text: `Committed, but the push did not go through. ${firstLine(p.output)}`, detail: p.output, diverged: p.diverged }
      }
      done(m.ref, result)
      // A push turned down: the remote has new commits. Fetched, the phone can offer to pull them.
      if (result.diverged) await gitFetch(project.path, true).catch(() => null)
      return sendGit(phone, project.id)
    }
    case 'git-write': {
      const project = projectOf(m.projectId)
      if (!project || !isId(m.ref)) return
      const d = await diffForMessage(project.path)
      if (!d?.files.trim()) return phone.post({ t: 'git-message', ref: m.ref, error: 'There is nothing to commit.' })
      const r = await writeCommitMessage(project.path, d.files, d.text, deps!.settings())
      phone.post({ t: 'git-message', ref: m.ref, ...r })
      return
    }
    case 'git-sync': {
      const project = projectOf(m.projectId)
      if (!project || !isId(m.ref)) return
      const dir = project.path
      const r =
        m.what === 'fetch'
          ? said(await gitFetch(dir), 'Fetched. The counts are up to date.')
          : m.what === 'push'
            ? said(await gitPush(dir), 'Pushed.')
            : m.what === 'pull'
              ? said(await gitPull(dir, 'ff'), 'Up to date with the remote.')
              : m.what === 'merge'
                ? said(await gitPull(dir, 'merge'), 'Merged the remote in.')
                : m.what === 'rebase'
                  ? said(await gitPull(dir, 'rebase'), 'Your commits are on top of the remote now.')
                  : null
      if (!r) return
      done(m.ref, r)
      if (m.what === 'push' && r.diverged) await gitFetch(dir, true).catch(() => null)
      return sendGit(phone, project.id)
    }
  }
}

/** The kinds of message this file answers */
export const WORK_KINDS = new Set<string>([
  'servers',
  'server-start',
  'server-stop',
  'server-restart',
  'server-log',
  'share',
  'git',
  'git-patch',
  'git-log',
  'git-commit-files',
  'git-commit',
  'git-write',
  'git-sync'
])

export function setupRemoteWork(d: WorkDeps): void {
  deps = d
  onServersChanged(serversChanged)
  onTunnelsChanged(serversChanged)
  onServerOutput(serverOutput)
}
