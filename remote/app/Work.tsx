// Dev servers and git on the phone: what a project can run and what runs, a server's output, the
// changes waiting to be committed, a file's diff, and the project's history. Loom on the PC does
// all of it; the phone names what it wants by what Loom listed.

import { ArrowDown, ArrowUp, Check, ChevronLeft, Copy, ExternalLink, GitBranch, Globe, Play, RefreshCw, RotateCw, Sparkles, Square } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { GitOperation, GitPatch } from '@shared/types'
import type { RemoteDone, RemoteGit, RemoteGitFile, RemoteProject, RemoteServer } from '@shared/remote'
import { timeAgo } from '@renderer/lib/paths'
import { post } from './link'
import { go, hrefOf, useApp, type Reply } from './state'

// ---------- Shared bits ----------

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

function dirName(path: string): string {
  const at = path.lastIndexOf('/')
  return at > 0 ? path.slice(0, at) : ''
}

/** An action's result under the buttons that started it */
interface Said {
  ok: boolean
  text: string
  detail?: string
  diverged?: boolean
}

/** Runs one request at a time and keeps what Loom said about it. */
function useAct(): {
  busy: string | null
  said: Said | null
  setSaid: (s: Said | null) => void
  act: (name: string, make: Parameters<ReturnType<typeof useApp.getState>['work']>[0], ms?: number) => Promise<RemoteDone | null>
} {
  const work = useApp((s) => s.work)
  const [busy, setBusy] = useState<string | null>(null)
  const [said, setSaid] = useState<Said | null>(null)
  const alive = useRef(true)
  useEffect(
    () => () => {
      alive.current = false
    },
    []
  )
  const act = async (name: string, make: Parameters<typeof work>[0], ms?: number): Promise<RemoteDone | null> => {
    setBusy(name)
    setSaid(null)
    try {
      const r = await work<'done'>(make, ms)
      if (alive.current) setSaid(r.done)
      return r.done
    } catch (e) {
      if (alive.current) setSaid({ ok: false, text: (e as Error).message })
      return null
    } finally {
      if (alive.current) setBusy(null)
    }
  }
  return { busy, said, setSaid, act }
}

function SaidNote({ said, children }: { said: Said | null; children?: ReactNode }): ReactNode {
  const [open, setOpen] = useState(false)
  if (!said) return null
  const detail = said.detail?.trim()
  return (
    <div className={`said-note${said.ok ? '' : ' is-error'}`} role="status">
      <p>{said.text}</p>
      {!said.ok && detail && detail !== said.text ? (
        open ? (
          <pre className="note-detail">{detail}</pre>
        ) : (
          <button className="well-more" onClick={() => setOpen(true)}>
            Show what git said
          </button>
        )
      ) : null}
      {children}
    </div>
  )
}

function Bar({ back, backLabel, title, sub, project }: { back: string; backLabel: string; title: string; sub?: string; project?: RemoteProject }): ReactNode {
  return (
    <header className="bar">
      <a className="back" href={back} aria-label={backLabel}>
        <ChevronLeft />
      </a>
      {project ? <ProjectMark project={project} /> : null}
      <div className="bar-title">
        <div className="bar-name">{title}</div>
        {sub ? <div className="bar-sub">{sub}</div> : null}
      </div>
    </header>
  )
}

function ProjectMark({ project }: { project: RemoteProject }): ReactNode {
  const icon = useApp((s) => s.icons[project.id])
  if (icon) return <img className="tile is-icon" src={icon} alt="" decoding="async" />
  return (
    <span className="tile" style={{ background: `var(--t-${project.color})` }} aria-hidden="true">
      {project.name.trim()[0]?.toUpperCase() ?? ''}
    </span>
  )
}

function useProject(id: string | undefined): RemoteProject | undefined {
  return useApp((s) => (id ? s.list?.projects.find((p) => p.id === id) : undefined))
}

/** Copies text, and says so on the button for a moment. */
function CopyButton({ text, label }: { text: string; label: string }): ReactNode {
  const [done, setDone] = useState(false)
  return (
    <button
      className="btn small"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true)
          setTimeout(() => setDone(false), 1600)
        })
      }}
    >
      {done ? <Check /> : <Copy />} {done ? 'Copied' : label}
    </button>
  )
}

// ---------- Dev servers ----------

type Tone = 'run' | 'wait' | 'off' | 'err'

function serverState(s: RemoteServer): { tone: Tone; words: string } {
  if (s.installing) return { tone: 'wait', words: 'Installing its packages' }
  switch (s.status) {
    case 'running':
      return { tone: 'run', words: s.adopted ? 'Running, started outside Loom' : 'Running' }
    case 'starting':
      return { tone: 'wait', words: 'Starting' }
    case 'stopping':
      return { tone: 'wait', words: 'Stopping' }
    case 'stopped':
      return { tone: 'off', words: 'Stopped' }
    default:
      return { tone: 'err', words: s.needsInstall ? 'Stopped: its packages are not installed' : (s.reason ?? 'Stopped on its own') }
  }
}

const isLive = (s: RemoteServer): boolean => s.status === 'running' || s.status === 'starting' || s.status === 'stopping' || !!s.installing

function Dot({ tone }: { tone: Tone }): ReactNode {
  return <span className={`srv-dot is-${tone}`} aria-hidden="true" />
}

/** A server in a list: where it runs and how it is, opening its output. */
export function ServerRow({ s, project }: { s: RemoteServer; project?: RemoteProject }): ReactNode {
  const st = serverState(s)
  return (
    <a className="row" href={hrefOf({ at: 'log', serverId: s.id })}>
      {project ? <ProjectMark project={project} /> : <Dot tone={st.tone} />}
      <span className="row-text">
        <span className="row-title">
          {s.script}
          {s.where ? <span className="row-where"> in {s.where}</span> : null}
        </span>
        <span className="row-preview">
          {project ? <Dot tone={st.tone} /> : null}
          {st.words}
          {s.share?.state === 'live' ? ', with a public link' : ''}
        </span>
      </span>
    </a>
  )
}

/** Every server Loom has, on the first screen */
export function RunningSection(): ReactNode {
  const running = useApp((s) => s.running)
  const projects = useApp((s) => s.list?.projects)
  if (!running.length) return null
  const live = running.filter(isLive).length
  return (
    <section className="group">
      <h2>Dev servers{live ? <span className="count">{live} running</span> : null}</h2>
      {running.map((s) => (
        <ServerRow key={s.id} s={s} project={projects?.find((p) => p.id === s.projectId)} />
      ))}
    </section>
  )
}

/** A project's dev servers: what runs, and what else it can run. */
export function ServersTab({ id }: { id: string }): ReactNode {
  const data = useApp((s) => s.servers[id])
  const conn = useApp((s) => s.conn)
  const { busy, said, act } = useAct()
  const off = conn !== 'online'
  if (!data) return <p className="empty">{off ? 'Dev servers show once this phone reaches your PC.' : 'Looking at what this project can run.'}</p>
  const running = new Set(data.servers.map((s) => s.targetId))
  const idle = data.targets.filter((t) => !running.has(t.id))
  const start = (targetId: string): void => {
    void act(`start:${targetId}`, (ref) => ({ t: 'server-start', ref, projectId: id, targetId })).then((d) => {
      // Straight to its output, where starting up shows.
      if (d?.ok && d.serverId) go({ at: 'log', serverId: d.serverId })
    })
  }
  return (
    <>
      {data.servers.length ? (
        <section className="group">
          <h2>Running</h2>
          {data.servers.map((s) => (
            <ServerRow key={s.id} s={s} />
          ))}
        </section>
      ) : null}
      <section className="group">
        <h2>{data.servers.length ? 'Can also run' : 'Can run'}</h2>
        {!data.targets.length ? (
          <p className="hint">Loom found nothing to run in this project: no dev script in package.json, and no other kind of server it knows.</p>
        ) : !idle.length ? (
          <p className="hint">Everything this project can run is running.</p>
        ) : (
          idle.map((t) => (
            <div key={t.id} className="row is-static">
              <span className="row-text">
                <span className="row-title">
                  {t.script}
                  {t.where ? <span className="row-where"> in {t.where}</span> : null}
                </span>
                <span className="row-preview is-code">{t.command}</span>
              </span>
              <button className="btn small" disabled={off || !!busy} onClick={() => start(t.id)}>
                <Play /> {busy === `start:${t.id}` ? 'Starting' : 'Run'}
              </button>
            </div>
          ))
        )}
        <SaidNote said={said && !said.ok ? said : null} />
      </section>
    </>
  )
}

/** One server: how it is, what to do with it, and its output as it comes. */
export function LogScreen({ serverId }: { serverId: string }): ReactNode {
  const found = useApp((s) => s.running.find((x) => x.id === serverId) ?? Object.values(s.servers).flatMap((x) => x.servers).find((x) => x.id === serverId))
  // Stopped from here or on the PC, a server leaves Loom's list. Its screen stays, to start it again.
  const seen = useRef<RemoteServer | null>(null)
  if (found) seen.current = found
  const gone = !found && !!seen.current
  const server: RemoteServer | undefined = found ?? (seen.current ? { ...seen.current, status: 'stopped', installing: false, share: undefined } : undefined)
  const log = useApp((s) => s.logs[serverId])
  const cloudflared = useApp((s) => (server ? s.servers[server.projectId]?.cloudflared : undefined))
  const conn = useApp((s) => s.conn)
  const project = useProject(server?.projectId)
  const { busy, said, act } = useAct()
  const scroller = useRef<HTMLPreElement>(null)
  const stick = useRef(true)
  const off = conn !== 'online'
  // A server just started reaches the phone's lists a moment after its id does.
  const [patient, setPatient] = useState(true)
  useEffect(() => {
    const t = setTimeout(() => setPatient(false), 4000)
    return () => clearTimeout(t)
  }, [])

  useLayoutEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [log])

  // Output only streams while the page is in front: a phone put away stops it, and gets the
  // whole tail again when it comes back.
  useEffect(() => {
    const onShow = (): void => void post({ t: 'server-log', serverId: document.visibilityState === 'visible' ? serverId : null })
    document.addEventListener('visibilitychange', onShow)
    return () => document.removeEventListener('visibilitychange', onShow)
  }, [serverId])

  const back = server ? hrefOf({ at: 'project', id: server.projectId, tab: 'servers' }) : '#/'
  if (!server) {
    return (
      <div className="screen">
        <Bar back="#/" backLabel="Back to your projects" title="Dev server" />
        <main className="list">
          <p className="empty">{off ? 'This shows once the phone reaches your PC.' : patient ? 'Getting the server.' : 'This server is no longer in Loom.'}</p>
        </main>
      </div>
    )
  }

  const st = serverState(server)
  const live = isLive(server)
  const share = server.share
  const stopping = server.status === 'stopping'
  return (
    <div className="screen">
      <Bar back={back} backLabel={`Back to ${project?.name ?? 'the project'}`} title={server.script} sub={[project?.name, server.where].filter(Boolean).join(', ')} />
      <div className="srv-head">
        <div className="srv-state">
          <Dot tone={st.tone} />
          <span>{st.words}</span>
        </div>
        <div className="srv-actions">
          {live ? (
            <>
              <button className="btn small" disabled={off || !!busy || stopping} onClick={() => void act('restart', (ref) => ({ t: 'server-restart', ref, serverId }))}>
                <RotateCw /> Restart
              </button>
              <button className="btn small danger" disabled={off || !!busy || stopping} onClick={() => void act('stop', (ref) => ({ t: 'server-stop', ref, serverId }))}>
                <Square /> Stop
              </button>
            </>
          ) : (
            <button
              className="btn small"
              disabled={off || !!busy}
              onClick={() =>
                void (
                  gone
                    ? act('restart', (ref) => ({ t: 'server-start', ref, projectId: server.projectId, targetId: server.targetId })).then((d) => {
                        if (d?.serverId && d.serverId !== serverId) go({ at: 'log', serverId: d.serverId }, true)
                      })
                    : act('restart', (ref) => ({ t: 'server-restart', ref, serverId, install: server.needsInstall }))
                )
              }
            >
              <Play /> {server.needsInstall ? 'Install packages and start' : 'Start again'}
            </button>
          )}
        </div>
        {server.status === 'running' ? (
          <div className="srv-share">
            {share?.state === 'live' && share.url ? (
              <>
                <a className="srv-link" href={share.url} target="_blank" rel="noreferrer">
                  <Globe /> <span>{share.url.replace(/^https:\/\//, '')}</span>
                </a>
                <div className="srv-actions">
                  <a className="btn small" href={share.url} target="_blank" rel="noreferrer">
                    <ExternalLink /> Open
                  </a>
                  <CopyButton text={share.url} label="Copy link" />
                  <button className="btn small ghost" disabled={off || !!busy} onClick={() => void act('unshare', (ref) => ({ t: 'share', ref, serverId, on: false }))}>
                    Close the link
                  </button>
                </div>
              </>
            ) : share?.state === 'starting' || share?.state === 'checking' ? (
              <p className="hint">Getting a public link. It takes a few seconds.</p>
            ) : (
              <>
                <p className="hint">
                  {share?.state === 'error'
                    ? (share.error ?? 'The public link stopped working.')
                    : 'Its address only works on your PC. A public link opens it here, and anywhere else, until you close it.'}
                </p>
                {cloudflared === false ? (
                  <p className="hint">Public links need Cloudflare&apos;s cloudflared. Install it from Loom on your PC: Dev servers, Share.</p>
                ) : (
                  <div className="srv-actions">
                    <button className="btn small" disabled={off || !!busy} onClick={() => void act('share', (ref) => ({ t: 'share', ref, serverId, on: true }))}>
                      <Globe /> {share?.state === 'error' ? 'Try again' : 'Get a public link'}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        ) : null}
        <SaidNote said={said && !said.ok ? said : null} />
      </div>
      <pre
        className="srv-log"
        ref={scroller}
        aria-label="Output"
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60
        }}
      >
        {log === undefined ? (off ? '' : 'Getting its output.') : log || 'Nothing printed yet.'}
      </pre>
    </div>
  )
}

// ---------- Git ----------

const LETTER_WORDS: Record<string, string> = { M: 'Changed', A: 'Added', D: 'Deleted', U: 'New', R: 'Renamed', C: 'Copied', T: 'Changed', '!': 'Conflict' }

function letterTone(l: string): string {
  return l === 'A' || l === 'U' ? 'add' : l === 'D' || l === '!' ? 'del' : l === 'R' || l === 'C' ? 'move' : 'mod'
}

function Letter({ l }: { l: string }): ReactNode {
  return (
    <span className={`git-letter is-${letterTone(l)}`} title={LETTER_WORDS[l] ?? 'Changed'} aria-label={LETTER_WORDS[l] ?? 'Changed'}>
      {l === 'U' ? '+' : l}
    </span>
  )
}

function FileRow({ f, href }: { f: { path: string; letter: string; lines?: { added: number; removed: number } | null }; href: string }): ReactNode {
  const dir = dirName(f.path)
  return (
    <a className="row is-file" href={href}>
      <Letter l={f.letter} />
      <span className="row-text">
        <span className="row-title">{baseName(f.path)}</span>
        {dir ? <span className="row-preview">{dir}</span> : null}
      </span>
      {f.lines && (f.lines.added || f.lines.removed) ? (
        <span className="git-lines">
          {f.lines.added ? <span className="is-add">+{f.lines.added}</span> : null}
          {f.lines.removed ? <span className="is-del">&minus;{f.lines.removed}</span> : null}
        </span>
      ) : null}
    </a>
  )
}

function syncWords(g: RemoteGit): string {
  if (!g.branch) return 'Not on a branch'
  if (!g.remote) return 'No remote: commits stay on your PC'
  if (!g.upstream) return g.hasCommits ? 'Not on the remote yet' : 'No commits yet'
  const parts = [g.ahead ? `${g.ahead} to push` : '', g.behind ? `${g.behind} to pull` : ''].filter(Boolean)
  return parts.length ? parts.join(', ') : `In step with ${g.upstream}`
}

function operationWords(op: GitOperation): string {
  const what = op.kind === 'merge' ? 'A merge' : op.kind === 'rebase' ? 'A rebase' : op.kind === 'cherry-pick' ? 'Copying a commit' : 'Undoing a commit'
  return `${what}${op.other ? ` of ${op.other}` : ''} stopped half way, on a conflict. Finish it or call it off in Loom on your PC, or ask Claude in a chat to sort the conflicts out.`
}

/** Commit messages being written, kept while the phone moves between screens */
const drafts = new Map<string, string>()

type Act = ReturnType<typeof useAct>

/** The commit box. What came of a commit is shown by the git screen, as the box goes once nothing is left. */
function CommitBox({ id, g, done, held }: { id: string; g: RemoteGit; done: Act; held: boolean }): ReactNode {
  const work = useApp((s) => s.work)
  const loadHistory = useApp((s) => s.loadHistory)
  const conn = useApp((s) => s.conn)
  const [message, setMessage] = useState(() => drafts.get(id) ?? '')
  const [writing, setWriting] = useState(false)
  const { busy, setSaid, act } = done
  const box = useRef<HTMLTextAreaElement>(null)
  const off = conn !== 'online'
  const staged = g.files.filter((f) => f.staged).length
  const change = (v: string): void => {
    setMessage(v)
    drafts.set(id, v)
  }
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`
  }, [message])

  const write = async (): Promise<void> => {
    setWriting(true)
    setSaid(null)
    try {
      const r = await work<'git-message'>((ref) => ({ t: 'git-write', ref, projectId: id }), 120_000)
      if (r.message) change(r.message)
      else setSaid({ ok: false, text: r.error ?? 'Claude could not write a message this time.' })
    } catch (e) {
      setSaid({ ok: false, text: (e as Error).message })
    } finally {
      setWriting(false)
    }
  }
  const commit = async (push: boolean): Promise<void> => {
    const d = await act(push ? 'push' : 'commit', (ref) => ({ t: 'git-commit', ref, projectId: id, message, push }), 120_000)
    if (d?.ok || d?.committed) change('')
    if (d) loadHistory(id)
  }
  const canPush = !!g.remote && !!g.branch
  const blocked = off || !!busy || writing || held || !!g.operation
  return (
    <div className="git-commit">
      <textarea
        ref={box}
        className="field git-message"
        rows={2}
        placeholder="What changed, in a line"
        aria-label="Commit message"
        value={message}
        disabled={writing}
        onChange={(e) => change(e.target.value)}
      />
      <div className="git-commit-row">
        <button className="btn small ghost" disabled={blocked} onClick={() => void write()}>
          <Sparkles /> {writing ? 'Claude is writing' : 'Write with Claude'}
        </button>
        <span className="grow" />
        {canPush ? (
          <button className="btn small" disabled={blocked || !message.trim()} onClick={() => void commit(true)}>
            {busy === 'push' ? 'Committing' : 'Commit and push'}
          </button>
        ) : null}
        <button className="btn small primary" disabled={blocked || !message.trim()} onClick={() => void commit(false)}>
          {busy === 'commit' ? 'Committing' : 'Commit'}
        </button>
      </div>
      {staged ? (
        <p className="hint">
          Only what is staged goes in ({staged === 1 ? '1 file' : `${staged} files`}), as on your PC. The rest stays as changes.
        </p>
      ) : null}
    </div>
  )
}

/** A project's git: where the branch stands, the changes to commit, and the history. */
export function GitTab({ id }: { id: string }): ReactNode {
  const g = useApp((s) => s.git[id])
  const history = useApp((s) => s.history[id])
  const conn = useApp((s) => s.conn)
  const refreshGit = useApp((s) => s.refreshGit)
  const loadHistory = useApp((s) => s.loadHistory)
  const { busy: syncing, said, act } = useAct()
  const committing = useAct()
  const busy = syncing ?? committing.busy
  const off = conn !== 'online'

  // Claude may be changing files on the PC: the list is looked at again while it is on show.
  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') refreshGit(id)
    }, 15_000)
    return () => clearInterval(t)
  }, [id, refreshGit])

  if (g === undefined) return <p className="empty">{off ? 'Git shows once this phone reaches your PC.' : 'Looking at the changes.'}</p>
  if (g === null) return <p className="empty">This project isn&apos;t a git repository. Start one from Loom on your PC: Source control.</p>

  const sync = async (what: 'fetch' | 'push' | 'pull' | 'merge' | 'rebase'): Promise<void> => {
    committing.setSaid(null)
    const d = await act(what, (ref) => ({ t: 'git-sync', ref, projectId: id, what }), 120_000)
    if (d?.ok && what !== 'fetch') loadHistory(id)
  }
  const canPush = !!g.remote && !!g.branch && g.hasCommits && (g.ahead > 0 || !g.upstream)
  const canPull = !!g.upstream && g.behind > 0
  return (
    <>
      <section className="group git-sync">
        <div className="git-branch">
          <GitBranch />
          <span className="git-branch-name">{g.branch ?? 'No branch'}</span>
        </div>
        <p className="git-sync-words">
          {syncWords(g)}
          {g.remote && g.fetchedAt ? <span className="when">, checked {timeAgo(g.fetchedAt)}</span> : null}
        </p>
        {g.remote ? (
          <div className="srv-actions">
            <button className="btn small" disabled={off || !!busy} onClick={() => void sync('fetch')}>
              <RefreshCw /> {busy === 'fetch' ? 'Checking' : 'Check the remote'}
            </button>
            {canPull ? (
              <button className="btn small" disabled={off || !!busy || !!g.operation} onClick={() => void sync('pull')}>
                <ArrowDown /> {busy === 'pull' ? 'Pulling' : 'Pull'}
              </button>
            ) : null}
            {canPush ? (
              <button className="btn small" disabled={off || !!busy || !!g.operation} onClick={() => void sync('push')}>
                <ArrowUp /> {busy === 'push' ? 'Pushing' : 'Push'}
              </button>
            ) : null}
          </div>
        ) : null}
        <SaidNote said={said}>
          {said?.diverged ? (
            <>
              <p className="hint">Both your PC and the remote have new commits. Bring them together one of two ways:</p>
              <div className="srv-actions">
                <button className="btn small" disabled={off || !!busy} onClick={() => void sync('merge')}>
                  Merge
                </button>
                <button className="btn small" disabled={off || !!busy} onClick={() => void sync('rebase')}>
                  Rebase
                </button>
              </div>
            </>
          ) : null}
        </SaidNote>
        {g.operation ? <div className="git-op">{operationWords(g.operation)}</div> : null}
      </section>

      <section className="group">
        <h2>
          Changes{g.files.length ? <span className="count">{g.files.length}</span> : null}
        </h2>
        {g.files.length ? (
          <>
            {g.files.map((f: RemoteGitFile) => (
              <FileRow key={f.path} f={f} href={hrefOf({ at: 'diff', id, path: f.path })} />
            ))}
            <CommitBox id={id} g={g} done={committing} held={!!busy} />
          </>
        ) : (
          <p className="hint">Nothing to commit. Everything is saved in git.</p>
        )}
        <SaidNote said={committing.said}>
          {committing.said?.diverged ? <p className="hint">Pull the remote&apos;s commits in first (above), then push again.</p> : null}
        </SaidNote>
        {g.stashes ? <p className="hint">{g.stashes === 1 ? '1 stash is' : `${g.stashes} stashes are`} put aside on your PC.</p> : null}
      </section>

      <section className="group">
        <h2>History</h2>
        {!history || (history.asking && !history.commits.length) ? (
          <p className="hint">Getting the commits.</p>
        ) : !history.commits.length ? (
          <p className="hint">No commits yet.</p>
        ) : (
          <>
            {history.commits.map((c) => (
              <a key={c.hash} className="row is-commit" href={hrefOf({ at: 'commit', id, hash: c.hash })}>
                <span className={`git-dot${c.unpushed ? ' is-unpushed' : ''}`} title={c.unpushed ? 'Not on the remote yet' : undefined} aria-hidden="true" />
                <span className="row-text">
                  <span className="row-title">{c.subject}</span>
                  <span className="row-preview">
                    {timeAgo(c.at)}, {c.author}
                    {c.unpushed ? ', not pushed' : ''}
                  </span>
                </span>
                {c.refs.length ? (
                  <span className="git-refs">
                    {c.refs.slice(0, 2).map((r) => (
                      <span key={r} className="git-ref">
                        {r.replace(/^HEAD -> /, '').replace(/^tag: /, '')}
                      </span>
                    ))}
                  </span>
                ) : null}
              </a>
            ))}
            {history.more ? (
              <button className="btn small earlier" disabled={off || history.asking} onClick={() => loadHistory(id, true)}>
                {history.asking ? 'Getting older commits' : 'Show older commits'}
              </button>
            ) : null}
          </>
        )}
      </section>
    </>
  )
}

/** One commit: its message and the files it touched. */
export function CommitScreen({ id, hash }: { id: string; hash: string }): ReactNode {
  const commit = useApp((s) => s.history[id]?.commits.find((c) => c.hash === hash))
  const work = useApp((s) => s.work)
  const conn = useApp((s) => s.conn)
  const project = useProject(id)
  const [files, setFiles] = useState<{ path: string; status: string }[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (conn !== 'online' || files) return
    let live = true
    work<'git-commit-files'>((ref) => ({ t: 'git-commit-files', ref, projectId: id, hash }))
      .then((r) => live && setFiles(r.files))
      .catch((e: Error) => live && setError(e.message))
    return () => {
      live = false
    }
  }, [conn, files, hash, id, work])
  return (
    <div className="screen">
      <Bar back={hrefOf({ at: 'project', id, tab: 'git' })} backLabel="Back to git" title={commit?.subject ?? hash.slice(0, 7)} sub={project?.name} />
      <main className="list">
        <section className="group">
          {commit ? (
            <>
              <p className="git-meta">
                {commit.author}, {new Date(commit.at).toLocaleString()}
                {commit.unpushed ? '. Not on the remote yet.' : ''}
              </p>
              {commit.body ? <p className="git-body">{commit.body}</p> : null}
            </>
          ) : null}
          <div className="srv-actions">
            <CopyButton text={hash} label={`Copy ${hash.slice(0, 7)}`} />
          </div>
        </section>
        <section className="group">
          <h2>Files{files?.length ? <span className="count">{files.length}</span> : null}</h2>
          {error ? (
            <p className="hint is-error">{error}</p>
          ) : !files ? (
            <p className="hint">Getting the files.</p>
          ) : !files.length ? (
            <p className="hint">This commit changed no files.</p>
          ) : (
            files.map((f) => <FileRow key={f.path} f={{ path: f.path, letter: f.status[0] ?? 'M' }} href={hrefOf({ at: 'diff', id, path: f.path, commit: hash })} />)
          )}
        </section>
      </main>
    </div>
  )
}

/** A unified diff, line by line: what was taken out and what was put in. */
function PatchView({ patch }: { patch: GitPatch }): ReactNode {
  if (patch.error) return <p className="hint is-error">{patch.error}</p>
  if (patch.binary) return <p className="hint">This file isn&apos;t text, so there are no lines to show.</p>
  const lines = patch.text.split('\n')
  const shown = lines.filter((l) => !/^(diff --git |index |--- |\+\+\+ |new file mode|deleted file mode|similarity index|rename from|rename to|old mode|new mode|\\ No newline)/.test(l))
  if (!shown.some((l) => l.trim())) return <p className="hint">No line changes: only the file&apos;s name or mode.</p>
  return (
    <>
      <div className="patch" role="region" aria-label="Changes" tabIndex={0}>
        {shown.map((l, i) => {
          const kind = l.startsWith('@@') ? 'hunk' : l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : 'ctx'
          return (
            <div key={i} className={`patch-line is-${kind}`}>
              {kind === 'hunk' ? l.replace(/^@@ [^@]* @@ ?/, '') || ' ' : l || ' '}
            </div>
          )
        })}
      </div>
      {patch.cut ? <p className="hint">The rest is too long to send to a phone. Open it in Loom on your PC.</p> : null}
    </>
  )
}

/** A changed file, or a file in a commit, as a diff */
export function DiffScreen({ id, path, commit }: { id: string; path: string; commit?: string }): ReactNode {
  const work = useApp((s) => s.work)
  const conn = useApp((s) => s.conn)
  const file = useApp((s) => (commit ? undefined : s.git[id]?.files.find((f) => f.path === path)))
  const [patch, setPatch] = useState<GitPatch | null>(null)
  useEffect(() => {
    if (conn !== 'online' || patch) return
    let live = true
    work<'git-patch'>((ref) => ({ t: 'git-patch', ref, projectId: id, path, ...(commit ? { commit } : {}) }))
      .then((r: Extract<Reply, { t: 'git-patch' }>) => live && setPatch(r.patch))
      .catch((e: Error) => live && setPatch({ text: '', error: e.message }))
    return () => {
      live = false
    }
  }, [commit, conn, id, patch, path, work])
  const dir = dirName(path)
  return (
    <div className="screen">
      <Bar
        back={commit ? hrefOf({ at: 'commit', id, hash: commit }) : hrefOf({ at: 'project', id, tab: 'git' })}
        backLabel={commit ? 'Back to the commit' : 'Back to git'}
        title={baseName(path)}
        sub={[dir, commit ? `in ${commit.slice(0, 7)}` : file?.from ? `was ${file.from}` : ''].filter(Boolean).join(', ') || undefined}
      />
      <main className="list is-patch">{patch ? <PatchView patch={patch} /> : <p className="empty">{conn === 'online' ? 'Getting the diff.' : 'The diff shows once the phone reaches your PC.'}</p>}</main>
    </div>
  )
}
