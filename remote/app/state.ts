// What the phone page knows: whether it is linked, the projects and chats, and the chat that is
// open. Loom on the PC is the source of all of it; this only holds what it was sent.

import { create } from 'zustand'
import type { ChatItem, EffortLevel, GitCommit, GitPatch, PermissionResponse } from '@shared/types'
import type { FromPhone, RemoteChatState, RemoteDone, RemoteGit, RemoteList, RemoteSavedChat, RemoteServer, RemoteTarget, ToPhone } from '@shared/remote'
import type { Attached } from './images'
import { forgetLink, loadLink, pair, post, reconnect, start, stop, type Conn, type Link, type PairError } from './link'

export interface PhoneChat {
  /** The whole chat has arrived at least once */
  loaded: boolean
  items: ChatItem[]
  /** Older steps Loom still has */
  earlier: number
  askedEarlier: boolean
  state: RemoteChatState | null
  /** The reply being written */
  partial: string
  thinking: { text: string; since: number } | null
  /** Closed in Loom */
  gone: boolean
  /** Messages sent from here that Loom hasn't shown back yet */
  pending: string[]
}

type Phase =
  | { at: 'starting' }
  | { at: 'unlinked'; note?: 'removed' | 'forgotten' }
  /** digits: Loom is asking on the PC, and shows the same digits there */
  | { at: 'linking'; pcOff: boolean; digits?: string }
  | { at: 'link-failed'; why: PairError }
  | { at: 'linked' }

export type ProjectTab = 'chats' | 'servers' | 'git'

/**
 * The screen on show, from the address: #/ , #/p/<project> , #/p/<project>/servers ,
 * #/p/<project>/git , #/p/<project>/git/<commit> , #/p/<project>/diff/<file> ,
 * #/p/<project>/git/<commit>/<file> , #/s/<server> , #/c/<chat>
 */
export type Route =
  | { at: 'home' }
  | { at: 'project'; id: string; tab: ProjectTab }
  | { at: 'chat'; tabId: string }
  | { at: 'log'; serverId: string }
  | { at: 'commit'; id: string; hash: string }
  | { at: 'diff'; id: string; path: string; commit?: string }

/** A project's dev servers, as Loom sent them */
export interface PhoneServers {
  targets: RemoteTarget[]
  servers: RemoteServer[]
  /** Public links can be made: cloudflared is on the PC */
  cloudflared: boolean
}

export interface PhoneHistory {
  commits: GitCommit[]
  more: boolean
  asking: boolean
}

/** What Loom answers a request with, by the request's name */
export type Reply =
  | { t: 'done'; done: RemoteDone }
  | { t: 'git-patch'; patch: GitPatch }
  | { t: 'git-commit-files'; files: { path: string; status: string }[] }
  | { t: 'git-message'; message?: string; error?: string }

/** The most of a server's output the phone keeps */
const LOG_KEEP = 60_000

interface State {
  phase: Phase
  conn: Conn
  pc: string
  /** What the Loom on the PC takes beyond the first version's messages: 'images' */
  can: string[]
  list: RemoteList | null
  route: Route
  chats: Record<string, PhoneChat>
  /** Each project's own icon, by project id */
  icons: Record<string, string>
  /** Saved chats of the projects looked at, and how many more each has */
  saved: Record<string, { chats: RemoteSavedChat[]; more: number }>
  /** A saved chat or a new chat being opened in Loom: what was tapped, and the request's name */
  opening: { what: string; ref: string; failed?: boolean } | null

  boot: () => Promise<void>
  onRoute: () => void
  unlink: () => Promise<void>
  retry: () => void
  send: (tabId: string, text: string, images?: Attached[]) => boolean
  stopChat: (tabId: string) => void
  respond: (tabId: string, requestId: string, response: PermissionResponse) => void
  more: (tabId: string) => void
  setModel: (tabId: string, model: string) => void
  setEffort: (tabId: string, effort: EffortLevel | null) => void
  /** Opens a saved chat in Loom, then shows it */
  openSaved: (sessionId: string) => void
  /** Starts a chat in a project, then shows it */
  newChat: (projectId: string) => void

  /** Each project's dev servers, once looked at */
  servers: Record<string, PhoneServers>
  /** Every server Loom has, in any project */
  running: RemoteServer[]
  /** The output of the server being read */
  logs: Record<string, string>
  /** Each project's git state: null when it is not a repository */
  git: Record<string, RemoteGit | null>
  history: Record<string, PhoneHistory>
  /** Sends a request that names itself, and waits for Loom's answer to it */
  work: <R extends Reply['t']>(make: (ref: string) => FromPhone, ms?: number) => Promise<Extract<Reply, { t: R }>>
  refreshGit: (projectId: string) => void
  /** The first page of a project's commits again, or the next one */
  loadHistory: (projectId: string, next?: boolean) => void
}

function emptyChat(): PhoneChat {
  return { loaded: false, items: [], earlier: 0, askedEarlier: false, state: null, partial: '', thinking: null, gone: false, pending: [] }
}

const PART = '([^/?#]{1,2000})'
const ID = '([^/?#]{1,400})'

function routeFromHash(): Route {
  const h = location.hash
  const m = (re: string): string[] | null => {
    const found = h.match(new RegExp(`^#/${re}$`))
    return found ? found.slice(1).map((x) => decodeURIComponent(x)) : null
  }
  let x: string[] | null
  if ((x = m(`c/${ID}`))) return { at: 'chat', tabId: x[0] }
  if ((x = m(`s/${ID}`))) return { at: 'log', serverId: x[0] }
  if ((x = m(`p/${ID}`))) return { at: 'project', id: x[0], tab: 'chats' }
  if ((x = m(`p/${ID}/(servers|git)`))) return { at: 'project', id: x[0], tab: x[1] as ProjectTab }
  if ((x = m(`p/${ID}/diff/${PART}`))) return { at: 'diff', id: x[0], path: x[1] }
  if ((x = m(`p/${ID}/git/([0-9a-f]{7,40})`))) return { at: 'commit', id: x[0], hash: x[1] }
  if ((x = m(`p/${ID}/git/([0-9a-f]{7,40})/${PART}`))) return { at: 'diff', id: x[0], commit: x[1], path: x[2] }
  return { at: 'home' }
}

const openTab = (r: Route): string | null => (r.at === 'chat' ? r.tabId : null)

/** The address of a screen */
export function hrefOf(to: Route): string {
  const e = encodeURIComponent
  switch (to.at) {
    case 'chat':
      return `#/c/${e(to.tabId)}`
    case 'log':
      return `#/s/${e(to.serverId)}`
    case 'project':
      return `#/p/${e(to.id)}${to.tab === 'chats' ? '' : `/${to.tab}`}`
    case 'commit':
      return `#/p/${e(to.id)}/git/${to.hash}`
    case 'diff':
      return to.commit ? `#/p/${e(to.id)}/git/${to.commit}/${e(to.path)}` : `#/p/${e(to.id)}/diff/${e(to.path)}`
    default:
      return '#/'
  }
}

/** Goes to a screen. With replace, the one on show is swapped for it: Back skips it. */
export function go(to: Route, replace = false): void {
  if (replace) location.replace(hrefOf(to))
  else location.hash = hrefOf(to)
}

export const useApp = create<State>((set, get) => {
  const patchChat = (tabId: string, fn: (c: PhoneChat) => Partial<PhoneChat>): void =>
    set((s) => {
      const cur = s.chats[tabId] ?? emptyChat()
      return { chats: { ...s.chats, [tabId]: { ...cur, ...fn(cur) } } }
    })

  /** Asks Loom for what the screen on show needs. */
  const ask = (r: Route): void => {
    if (r.at === 'chat') post({ t: 'open', tabId: r.tabId })
    else if (r.at === 'project' && r.tab === 'chats') post({ t: 'project', projectId: r.id })
    const can = get().can
    if (can.includes('servers')) {
      // Loom sends a project's servers, and a server's output, only while they are on show.
      post({ t: 'servers', projectId: r.at === 'project' && r.tab === 'servers' ? r.id : null })
      post({ t: 'server-log', serverId: r.at === 'log' ? r.serverId : null })
    }
    if (can.includes('git') && r.at === 'project' && r.tab === 'git') {
      post({ t: 'git', projectId: r.id })
      // Asked again after a gap: an answer lost with the connection would leave it waiting.
      const h = get().history[r.id]
      if (!h || h.asking) get().loadHistory(r.id)
    }
  }

  /** Requests waiting for an answer, by name */
  const waiting = new Map<string, { resolve: (r: Reply) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  const answer = (ref: string, r: Reply): void => {
    const w = waiting.get(ref)
    if (!w) return
    waiting.delete(ref)
    clearTimeout(w.timer)
    w.resolve(r)
  }

  const onMessage = (m: ToPhone): void => {
    switch (m.t) {
      case 'hello':
        set((s) => ({
          pc: m.pc,
          can: m.can ?? [],
          opening: null,
          // Pages of history asked for before the gap are not coming.
          history: Object.fromEntries(Object.entries(s.history).map(([k, h]) => [k, { ...h, asking: false }]))
        }))
        post({ t: 'list' })
        // Back after a gap: whatever was on screen is asked for again, whole.
        ask(get().route)
        break
      case 'list': {
        const before = get().list
        set({ list: m.list })
        // A chat opened or closed in Loom changes which of a project's chats count as saved.
        const r = get().route
        if (r.at === 'project' && before?.projects.find((p) => p.id === r.id)?.saved !== m.list.projects.find((p) => p.id === r.id)?.saved) post({ t: 'project', projectId: r.id })
        break
      }
      case 'icons':
        set({ icons: m.icons })
        break
      case 'project':
        set((s) => ({ saved: { ...s.saved, [m.projectId]: { chats: m.saved, more: m.more } } }))
        break
      case 'opened': {
        const opening = get().opening
        if (!opening || opening.ref !== m.ref) break
        if (!m.tabId) return set({ opening: { ...opening, failed: true } })
        set({ opening: null })
        go({ at: 'chat', tabId: m.tabId })
        break
      }
      case 'chat':
        patchChat(m.tabId, (c) => {
          let items: ChatItem[]
          if (m.reset) {
            items = m.items
          } else {
            const gone = new Set(m.remove ?? [])
            items = gone.size ? c.items.filter((i) => !gone.has(i.id)) : [...c.items]
            for (const item of m.items) {
              const at = items.findIndex((i) => i.id === item.id)
              if (at >= 0) items[at] = item
              else items.push(item)
            }
          }
          const have = new Set(items.map((i) => i.id))
          return {
            loaded: c.loaded || m.reset,
            gone: false,
            items,
            earlier: m.earlier ?? c.earlier,
            askedEarlier: m.reset ? false : c.askedEarlier,
            state: m.state ?? c.state,
            pending: c.pending.filter((id) => !have.has(id))
          }
        })
        break
      case 'live':
        patchChat(m.tabId, (c) => {
          const patch: Partial<PhoneChat> = {}
          if (m.partial) patch.partial = m.partial.set ?? c.partial + (m.partial.add ?? '')
          if (m.thinking === null) patch.thinking = null
          else if (m.thinking) patch.thinking = { text: m.thinking.set ?? (c.thinking?.text ?? '') + (m.thinking.add ?? ''), since: m.thinking.since }
          return patch
        })
        break
      case 'earlier':
        patchChat(m.tabId, (c) => {
          const have = new Set(c.items.map((i) => i.id))
          return { items: [...m.items.filter((i) => !have.has(i.id)), ...c.items], earlier: m.earlier, askedEarlier: false }
        })
        break
      case 'gone':
        patchChat(m.tabId, () => ({ gone: true, loaded: true }))
        break
      case 'servers':
        set((s) => ({ servers: { ...s.servers, [m.projectId]: { targets: m.targets, servers: m.servers, cloudflared: m.cloudflared } } }))
        break
      case 'running':
        set({ running: m.servers })
        break
      case 'server-log':
        set((s) => {
          const text = (m.log.set ?? (s.logs[m.serverId] ?? '') + (m.log.add ?? '')).slice(-LOG_KEEP)
          return { logs: { ...s.logs, [m.serverId]: text } }
        })
        break
      case 'git': {
        // A commit, pull or merge made anywhere moves the branch: the history is fetched again.
        const tip = (g: RemoteGit | null | undefined): string => (g ? `${g.branch}|${g.ahead}|${g.behind}|${g.hasCommits}` : '')
        const before = get().git[m.projectId]
        set((s) => ({ git: { ...s.git, [m.projectId]: m.git } }))
        if (before !== undefined && tip(before) !== tip(m.git) && get().history[m.projectId]) get().loadHistory(m.projectId)
        break
      }
      case 'git-log':
        set((s) => {
          const had = s.history[m.projectId]
          const commits = m.skip && had ? [...had.commits.slice(0, m.skip), ...m.commits] : m.commits
          return { history: { ...s.history, [m.projectId]: { commits, more: m.more, asking: false } } }
        })
        break
      case 'done':
        answer(m.ref, { t: 'done', done: m.done })
        break
      case 'git-patch':
        answer(m.ref, { t: 'git-patch', patch: m.patch })
        break
      case 'git-commit-files':
        answer(m.ref, { t: 'git-commit-files', files: m.files })
        break
      case 'git-message':
        answer(m.ref, { t: 'git-message', message: m.message, error: m.error })
        break
    }
  }

  const cleared = {
    list: null,
    chats: {},
    icons: {},
    saved: {},
    opening: null,
    route: { at: 'home' } as Route,
    servers: {},
    running: [],
    logs: {},
    git: {},
    history: {}
  }

  const connect = (link: Link): void => {
    set({ phase: { at: 'linked' }, pc: link.pc })
    start(link, {
      conn: (conn) => set({ conn }),
      message: onMessage,
      revoked: () => set({ ...cleared, phase: { at: 'unlinked', note: 'removed' } })
    })
  }

  /** Asks Loom to open something, and remembers what, so the row tapped can say it is opening. */
  const request = (what: string, make: (ref: string) => Parameters<typeof post>[0]): void => {
    if (get().opening && !get().opening?.failed) return
    const ref = crypto.randomUUID()
    if (post(make(ref))) set({ opening: { what, ref } })
  }

  return {
    phase: { at: 'starting' },
    conn: 'connecting',
    pc: '',
    can: [],
    list: null,
    route: { at: 'home' },
    chats: {},
    icons: {},
    saved: {},
    opening: null,
    servers: {},
    running: [],
    logs: {},
    git: {},
    history: {},

    boot: async () => {
      // A link from Loom's QR code: use it, and take the secret out of the address at once.
      if (/[#&]s=/.test(location.hash)) {
        const hash = location.hash
        history.replaceState(null, '', location.pathname)
        stop()
        set({ ...cleared, phase: { at: 'linking', pcOff: false } })
        try {
          const link = await pair(hash, {
            waiting: (pcOff) => set({ phase: { at: 'linking', pcOff } }),
            confirm: (digits) => set({ phase: { at: 'linking', pcOff: false, digits } })
          })
          connect(link)
        } catch (why) {
          set({ phase: { at: 'link-failed', why: why as PairError } })
        }
        return
      }
      const link = await loadLink()
      if (!link) return set({ phase: { at: 'unlinked' } })
      set({ route: routeFromHash() })
      connect(link)
    },

    onRoute: () => {
      // A code opened in a page that was already showing (pasted, or scanned into the same tab).
      if (/[#&]s=/.test(location.hash)) return void get().boot()
      if (get().phase.at !== 'linked') return
      const next = routeFromHash()
      const prev = get().route
      if (JSON.stringify(next) === JSON.stringify(prev)) return
      const was = openTab(prev)
      if (was && was !== openTab(next)) post({ t: 'close', tabId: was })
      set({ route: next, opening: null })
      // A chat is shown again from what was held, then brought up to date when Loom answers.
      if (next.at === 'chat') patchChat(next.tabId, () => ({ gone: false }))
      ask(next)
    },

    unlink: async () => {
      stop()
      await forgetLink()
      history.replaceState(null, '', location.pathname)
      set({ ...cleared, phase: { at: 'unlinked', note: 'forgotten' } })
    },

    retry: () => reconnect(),

    send: (tabId, text, images = []) => {
      const id = crypto.randomUUID()
      const sent = images.map(({ mediaType, data }) => ({ mediaType, data }))
      if (!post({ t: 'send', tabId, text, id, ...(sent.length ? { images: sent } : {}) })) return false
      // Shown at once; Loom's own copy of the message, with the same id, takes its place.
      patchChat(tabId, (c) => ({
        items: [
          ...c.items,
          { kind: 'user', id, text, images: images.length, previews: images.length ? images.map((i) => ({ thumb: i.thumb })) : undefined, ts: new Date().toISOString() }
        ],
        pending: [...c.pending, id]
      }))
      return true
    },

    stopChat: (tabId) => void post({ t: 'stop', tabId }),

    respond: (tabId, requestId, response) => {
      if (!post({ t: 'respond', tabId, requestId, response })) return
      patchChat(tabId, (c) => (c.state ? { state: { ...c.state, permissions: c.state.permissions.filter((p) => p.requestId !== requestId) } } : {}))
    },

    more: (tabId) => {
      const c = get().chats[tabId]
      if (!c?.items.length || c.askedEarlier || c.earlier <= 0) return
      if (post({ t: 'more', tabId, before: c.items[0].id })) patchChat(tabId, () => ({ askedEarlier: true }))
    },

    // Shown at once; what Loom sends back is what counts.
    setModel: (tabId, model) => {
      if (post({ t: 'set-model', tabId, model })) patchChat(tabId, (c) => (c.state ? { state: { ...c.state, modelValue: model } } : {}))
    },

    setEffort: (tabId, effort) => {
      if (post({ t: 'set-effort', tabId, effort })) patchChat(tabId, (c) => (c.state ? { state: { ...c.state, effort } } : {}))
    },

    openSaved: (sessionId) => request(sessionId, (ref) => ({ t: 'open-saved', ref, sessionId })),

    newChat: (projectId) => request(`new:${projectId}`, (ref) => ({ t: 'new-chat', ref, projectId })),

    work: <R extends Reply['t']>(make: (ref: string) => FromPhone, ms = 30_000) =>
      new Promise<Extract<Reply, { t: R }>>((resolve, reject) => {
        const ref = crypto.randomUUID()
        if (!post(make(ref))) return reject(new Error('Not connected to your PC.'))
        const timer = setTimeout(() => {
          waiting.delete(ref)
          reject(new Error('Loom on your PC did not answer in time.'))
        }, ms)
        waiting.set(ref, { resolve: resolve as (r: Reply) => void, reject, timer })
      }),

    refreshGit: (projectId) => void post({ t: 'git', projectId }),

    loadHistory: (projectId, next = false) => {
      const had = get().history[projectId]
      if (next && (!had?.more || had.asking)) return
      const skip = next && had ? had.commits.length : 0
      if (!post({ t: 'git-log', projectId, skip })) return
      set((s) => ({ history: { ...s.history, [projectId]: { commits: had?.commits ?? [], more: had?.more ?? false, asking: true } } }))
    }
  }
})
