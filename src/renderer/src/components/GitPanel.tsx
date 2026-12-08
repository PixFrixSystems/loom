import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  GitBranch,
  GitMerge,
  LoaderCircle,
  Minus,
  MoreHorizontal,
  PenLine,
  Plus,
  RotateCw,
  Undo2,
  X
} from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { GitChanges, GitCommit, GitCommitFile, GitFile, GitLines, GitResult, GitStash, Project } from '@shared/types'
import { relPath, timeAgo } from '../lib/paths'
import { useStore, type MenuItem } from '../store'

const LETTER_NAMES: Record<string, string> = {
  M: 'Changed',
  A: 'Added',
  D: 'Deleted',
  R: 'Renamed',
  C: 'Copied',
  U: 'New file, not tracked yet',
  T: 'Type changed',
  '!': 'Conflict: both sides changed it'
}

/** The commit message you were writing, per project, kept while you look elsewhere. */
const drafts = new Map<string, string>()

/** How often the panel asks the remote what is new, while it is open and Loom has focus. */
const FETCH_EVERY = 5 * 60_000

type Side = 'staged' | 'changes'
type Busy = null | 'commit' | 'push' | 'pull' | 'fetch' | 'write' | 'switch' | 'files' | 'stash' | 'operation' | 'history'
interface NoteAction {
  label: string
  primary?: boolean
  run: () => void
}
/** `actions`: what to do about it, such as Merge or Rebase after a refused pull. */
type Note = { tone: 'ok' | 'err'; text: string; detail?: string; actions?: NoteAction[] }

const keyOf = (side: Side, f: GitFile): string => `${side}:${f.path}`

function letterOf(f: GitFile, side: Side): string {
  if (f.conflicted) return '!'
  if (f.untracked) return 'U'
  return side === 'staged' ? f.index : f.work
}

/** Lines added and removed, small, in the colours of the status letters. */
function Lines({ lines }: { lines: GitLines | null | undefined }): ReactNode {
  if (lines === undefined) return null
  if (lines === null) return <span className="git-lines is-binary">binary</span>
  if (!lines.added && !lines.removed) return null
  return (
    <span className="git-lines" aria-label={`${lines.added} lines added, ${lines.removed} removed`}>
      {lines.added ? <span className="is-add">+{lines.added}</span> : null}
      {lines.removed ? <span className="is-del">&minus;{lines.removed}</span> : null}
    </span>
  )
}

function FileRow({
  f,
  side,
  project,
  selected,
  confirming,
  onClick,
  onOpen,
  onStage,
  onUnstage,
  onAskDiscard
}: {
  f: GitFile
  side: Side
  project: Project
  selected: boolean
  confirming: boolean
  onClick: (e: React.MouseEvent | React.KeyboardEvent) => void
  onOpen: () => void
  onStage: () => void
  onUnstage: () => void
  onAskDiscard: () => void
}): ReactNode {
  const letter = letterOf(f, side)
  const name = f.path.split('/').pop() ?? f.path
  const where = relPath(f.abs, project.path).split(/[\\/]/).slice(0, -1).join('/')
  return (
    <div
      className={`git-row${selected ? ' selected' : ''}${confirming ? ' confirming' : ''}`}
      role="option"
      aria-selected={selected}
      tabIndex={0}
      title={`${LETTER_NAMES[letter] ?? letter}: ${f.path}${f.from ? ` (was ${f.from})` : ''}\nDouble-click to see the changes. Ctrl+click or Shift+click to select more`}
      // Shift+click selects a range and a double-click opens; neither should select the row's text.
      onMouseDown={(e) => (e.shiftKey || e.detail > 1) && e.preventDefault()}
      onClick={onClick}
      onDoubleClick={onOpen}
      onKeyDown={(e) => {
        // Enter on a button inside the row (Stage, Throw away) is that button's.
        if (e.target !== e.currentTarget) return
        if (e.key === 'Enter') {
          e.preventDefault()
          onOpen()
        } else if (e.key === ' ') {
          e.preventDefault()
          onClick(e)
        }
      }}
    >
      <span className={`git-letter s-${letter === '!' ? 'x' : letter}`}>{letter}</span>
      <span className={`tree-name${letter === 'D' ? ' is-deleted' : ''}`}>{name}</span>
      <span className="tree-dir">{where}</span>
      <Lines lines={side === 'staged' ? f.stagedLines : f.workLines} />
      <span className="git-actions" onClick={(e) => e.stopPropagation()}>
        {side === 'changes' ? (
          <>
            {f.conflicted ? null : (
              <button className="icon-btn small" title="Throw away these changes" aria-label={`Throw away changes to ${name}`} onClick={onAskDiscard}>
                <Undo2 />
              </button>
            )}
            <button
              className="icon-btn small"
              title={f.conflicted ? 'Mark as resolved (stage it)' : 'Stage'}
              aria-label={f.conflicted ? `Mark ${name} as resolved` : `Stage ${name}`}
              onClick={onStage}
            >
              {f.conflicted ? <Check /> : <Plus />}
            </button>
          </>
        ) : (
          <button className="icon-btn small" title="Unstage" aria-label={`Unstage ${name}`} onClick={onUnstage}>
            <Minus />
          </button>
        )}
      </span>
    </div>
  )
}

const OPERATION_NAMES = { merge: 'Merging', rebase: 'Rebasing', 'cherry-pick': 'Copying a commit', revert: 'Reverting a commit' }

/** A merge or rebase that stopped half way: what it is, what is left, and the ways out. */
function OperationBanner({
  changes,
  busy,
  onContinue,
  onAbort,
  onAsk
}: {
  changes: GitChanges
  busy: Busy
  onContinue: () => void
  onAbort: () => void
  onAsk: () => void
}): ReactNode {
  const op = changes.operation!
  const left = changes.files.filter((f) => f.conflicted).length
  const what =
    op.kind === 'merge'
      ? `Merging ${op.other ?? 'another branch'}${changes.branch ? ` into ${changes.branch}` : ''}`
      : op.kind === 'rebase'
        ? `Rebasing your commits${op.other ? ` onto ${op.other}` : ''}`
        : OPERATION_NAMES[op.kind]
  return (
    <div className="git-op" role="status">
      <div className="git-op-text">
        <span className="git-op-title">
          <GitMerge /> {what}
        </span>
        <span className="git-op-hint">
          {left
            ? `${left === 1 ? '1 file has' : `${left} files have`} a conflict. Fix ${left === 1 ? 'it' : 'each one'}, mark ${left === 1 ? 'it' : 'them'} resolved, then continue.`
            : 'No conflicts left. Continue to finish it.'}
        </span>
      </div>
      <div className="git-op-actions">
        <button className="btn primary" disabled={!!busy || left > 0} onClick={onContinue}>
          {busy === 'operation' ? <LoaderCircle className="spin" /> : null}
          Continue
        </button>
        {left ? (
          <button className="btn" disabled={!!busy} onClick={onAsk}>
            Ask Claude to resolve
          </button>
        ) : null}
        <button className="btn ghost" disabled={!!busy} onClick={onAbort}>
          Call it off
        </button>
      </div>
    </div>
  )
}

/** A commit in the history: its subject, and opened, its whole message, files and what can be done with it. */
function CommitRow({
  c,
  open,
  files,
  isHead,
  headPushed,
  web,
  project,
  onToggle,
  onRevert,
  onUndo
}: {
  c: GitCommit
  open: boolean
  files: GitCommitFile[] | null
  isHead: boolean
  headPushed: boolean
  web: string | null
  project: Project
  onToggle: () => void
  onRevert: () => void
  onUndo: () => void
}): ReactNode {
  const s = useStore.getState()
  // Branches and tags, without the HEAD arrow: the branch it points to is shown on its own.
  const refs = c.refs.map((r) => r.replace(/^HEAD -> /, '')).filter((r) => r !== 'HEAD')
  return (
    <div className={`git-commit-item${open ? ' open' : ''}`}>
      <button className="git-commit-row" aria-expanded={open} title={`${c.subject}\n${c.short} by ${c.author}`} onClick={onToggle}>
        <span className={`git-commit-dot${c.unpushed ? ' is-local' : ''}${c.merge ? ' is-merge' : ''}`} aria-hidden="true" />
        <span className="git-commit-subject">{c.subject}</span>
        {refs.slice(0, 2).map((r) => (
          <span key={r} className={`git-ref${r.startsWith('tag: ') ? ' is-tag' : r.includes('/') ? ' is-remote' : ''}`}>
            {r.replace(/^tag: /, '')}
          </span>
        ))}
        <span className="git-commit-when">{timeAgo(c.at)}</span>
      </button>
      {open ? (
        <div className="git-commit-detail">
          {c.body ? <p className="git-commit-body selectable">{c.body}</p> : null}
          <p className="git-commit-meta">
            {c.author}, {new Date(c.at).toLocaleString()}
            {c.unpushed ? '. Not pushed yet' : ''}
          </p>
          <div className="git-commit-tools">
            <button className="btn small-btn" title={c.hash} onClick={() => void navigator.clipboard.writeText(c.hash).then(() => s.showToast(`Copied ${c.short}.`))}>
              <Copy /> {c.short}
            </button>
            {isHead && c.unpushed && !headPushed ? (
              <button className="btn small-btn" title="Take this commit back: its changes stay, staged, and its message goes back in the box" onClick={onUndo}>
                <Undo2 /> Undo commit
              </button>
            ) : (
              <button className="btn small-btn" title="Make a new commit that undoes this one" onClick={onRevert}>
                <Undo2 /> Revert
              </button>
            )}
            {web && !c.unpushed ? (
              <button className="btn small-btn" title="See this commit on the web" onClick={() => void window.loom.openExternal(`${web}/commit/${c.hash}`)}>
                <ExternalLink /> Open
              </button>
            ) : null}
          </div>
          <div className="git-commit-files">
            {files === null ? (
              <p className="pane-note">
                <LoaderCircle className="spin" /> Reading the files
              </p>
            ) : files.length === 0 ? (
              <p className="pane-note">No files in this folder changed.</p>
            ) : (
              files.map((f) => (
                <button key={f.path} className="git-row" title={f.path} onClick={() => s.openDiff(project.id, f.abs, c.hash, c.short)}>
                  <span className={`git-letter s-${f.status}`}>{f.status}</span>
                  <span className="tree-name">{f.path.split('/').pop()}</span>
                  <span className="tree-dir">{relPath(f.abs, project.path).split(/[\\/]/).slice(0, -1).join('/')}</span>
                </button>
              ))
            )}
          </div>
        </div>
      ) : null}
    </div>
  )
}

/** Uncommitted work in a project, the commit box, branches, stashes and history. */
export function GitPanel({ project }: { project: Project }): ReactNode {
  const changes = useStore((s) => s.gitChanges[project.id])
  const [message, setMessage] = useState(() => drafts.get(project.id) ?? '')
  const [busy, setBusy] = useState<Busy>(null)
  const [note, setNote] = useState<Note | null>(null)
  const [showDetail, setShowDetail] = useState(false)
  const [confirm, setConfirm] = useState<string | null>(null)
  const [amend, setAmend] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [log, setLog] = useState<GitCommit[] | null>(null)
  const [logMore, setLogMore] = useState(false)
  const [openCommit, setOpenCommit] = useState<string | null>(null)
  const [commitFiles, setCommitFiles] = useState<GitCommitFile[] | null>(null)
  const [stashOpen, setStashOpen] = useState(false)
  const [stashes, setStashes] = useState<GitStash[] | null>(null)
  // Files picked with Ctrl+click and Shift+click, and where a Shift+click range starts.
  const [picked, setPicked] = useState<Set<string>>(new Set())
  // By file, not by row number: the list refreshes every few seconds and rows move.
  const [anchor, setAnchor] = useState<{ side: Side; key: string } | null>(null)
  const dir = project.path
  const s = useStore.getState()
  const refresh = (): void => void useStore.getState().refreshChanges(project.id)
  const fetching = useRef(false)

  useEffect(() => {
    refresh()
    const t = setInterval(() => {
      if (document.hasFocus()) refresh()
    }, 4000)
    return () => clearInterval(t)
  }, [project.id])

  // What is new on the remote, quietly, so the pull count is real: when the panel opens with an old
  // fetch behind it, then every few minutes while Loom has focus. Never asks for a sign-in.
  const fetchQuietly = async (): Promise<void> => {
    if (fetching.current) return
    fetching.current = true
    await window.loom.gitFetch(dir, true).catch(() => undefined)
    fetching.current = false
    refresh()
  }
  const hasRemote = !!changes?.remote
  useEffect(() => {
    if (!hasRemote) return
    const last = useStore.getState().gitChanges[project.id]?.fetchedAt ?? 0
    if (Date.now() - last > 3 * 60_000) void fetchQuietly()
    const t = setInterval(() => {
      if (document.hasFocus()) void fetchQuietly()
    }, FETCH_EVERY)
    return () => clearInterval(t)
  }, [project.id, hasRemote])

  const loadLog = async (): Promise<void> => {
    const page = await window.loom.gitLog(dir)
    setLog(page.commits)
    setLogMore(page.more)
  }
  useEffect(() => {
    if (historyOpen) void loadLog()
  }, [historyOpen, changes?.ahead, changes?.behind, changes?.branch, changes?.hasCommits])

  const stashCount = changes?.stashes ?? 0
  useEffect(() => {
    if (stashOpen || stashCount) void window.loom.gitStashes(dir).then(setStashes)
    else setStashes([])
  }, [stashOpen, stashCount])

  // Files committed or dropped since leave the selection, so they aren't picked again if they come
  // back later; a question about throwing a file away goes when that file has.
  useEffect(() => {
    if (!changes) return
    const present = new Set(changes.files.flatMap((f) => [f.staged ? keyOf('staged', f) : '', f.unstaged ? keyOf('changes', f) : '']).filter(Boolean))
    setPicked((p) => {
      const next = new Set([...p].filter((k) => present.has(k)))
      return next.size === p.size ? p : next
    })
    setConfirm((c) => (c === '*' ? (changes.files.length ? c : null) : c && c !== 'picked' && !changes.files.some((f) => f.abs === c) ? null : c))
    // Amending needs a last commit that is yours alone.
    if (changes.headPushed || !changes.hasCommits) setAmend(false)
  }, [changes])

  const setDraft = (v: string): void => {
    setMessage(v)
    drafts.set(project.id, v)
  }

  const run = async (kind: Busy, fn: () => Promise<GitResult>, done?: string): Promise<GitResult> => {
    // Doing something else answers an open "Throw away?" question with no.
    setConfirm(null)
    setBusy(kind)
    setNote(null)
    setShowDetail(false)
    const r = await fn().catch((e: Error) => ({ ok: false, output: e.message }) as GitResult)
    // The panel shows the result before it takes the next click: a menu opened right after a
    // commit must know there is a commit to amend.
    await useStore.getState().refreshChanges(project.id)
    setBusy(null)
    // A commit, pull or branch switch changes the history too.
    if (historyOpen) void loadLog()
    if (stashOpen || stashCount) void window.loom.gitStashes(dir).then(setStashes)
    // A conflict is shown by the banner on top, with what to do about it.
    if (!r.ok && r.conflict && useStore.getState().gitChanges[project.id]?.operation) return r
    if (!r.ok) setNote({ tone: 'err', text: r.output.split('\n').find((l) => l.trim()) ?? 'That did not work.', detail: r.output, actions: followUps(r) })
    else if (done) setNote({ tone: 'ok', text: done, detail: r.output || undefined })
    return r
  }

  /** What to offer after a refusal: a choice of merge or rebase, a pull before a push. */
  const followUps = (r: GitResult): NoteAction[] | undefined => {
    if (!r.diverged) return undefined
    if (/turned the push down/.test(r.output)) return [{ label: 'Pull', primary: true, run: () => void pull('ff') }]
    return [
      { label: 'Merge', primary: true, run: () => void pull('merge') },
      { label: 'Rebase', run: () => void pull('rebase') }
    ]
  }

  const pull = (how: 'ff' | 'merge' | 'rebase'): Promise<GitResult> =>
    run('pull', () => window.loom.gitPull(dir, how), how === 'ff' ? 'Up to date with the remote.' : how === 'merge' ? 'Merged the remote in.' : 'Your commits are on top of the remote now.')

  const askClaude = (text: string): void => {
    s.newChat(project.id)
    const id = useStore.getState().activeTabId
    if (id) useStore.getState().setDraft(id, text)
  }

  if (changes === undefined) {
    return (
      <div className="git-panel">
        <p className="pane-note pad">
          <LoaderCircle className="spin" /> Looking at the repository
        </p>
      </div>
    )
  }
  if (changes === null) {
    return (
      <div className="git-panel">
        <p className="pane-note pad">This folder is not a git repository. Ask Claude in a chat to set one up, or to connect it to GitHub.</p>
      </div>
    )
  }

  const staged = changes.files.filter((f) => f.staged)
  const unstaged = changes.files.filter((f) => f.unstaged)
  const conflicts = changes.files.filter((f) => f.conflicted)
  const nothing = changes.files.length === 0
  const stageAll = staged.length === 0
  const canAmend = changes.hasCommits && !changes.headPushed && !changes.operation

  // The selection as files still there: a refresh may have committed or dropped some.
  const pickedStaged = staged.filter((f) => picked.has(keyOf('staged', f)))
  const pickedChanges = unstaged.filter((f) => picked.has(keyOf('changes', f)))
  const pickedFiles = [...new Map([...pickedStaged, ...pickedChanges].map((f) => [f.path, f])).values()]
  // A renamed file's old name goes along, or its removal would stay behind uncommitted.
  const pickedPaths = pickedFiles.flatMap((f) => (f.from ? [f.abs, `${changes.root}\\${f.from.replace(/\//g, '\\')}`] : [f.abs]))
  // Amending may only change the message, so it needs no changes.
  const canCommit = !!message.trim() && (!nothing || amend) && !busy && !changes.operation

  const clearPicked = (): void => {
    setPicked(new Set())
    setConfirm((c) => (c === 'picked' ? null : c))
  }

  const rowClick = (e: React.MouseEvent | React.KeyboardEvent, side: Side, list: GitFile[], index: number): void => {
    const f = list[index]
    const at = anchor?.side === side ? list.findIndex((x) => keyOf(side, x) === anchor.key) : -1
    if (e.shiftKey && at >= 0) {
      const [from, to] = at < index ? [at, index] : [index, at]
      const next = new Set(e.ctrlKey || e.metaKey ? picked : [])
      for (let i = from; i <= to; i++) next.add(keyOf(side, list[i]))
      setPicked(next)
    } else if (e.ctrlKey || e.metaKey || e.type === 'keydown') {
      const next = new Set(picked)
      const k = keyOf(side, f)
      if (next.has(k)) next.delete(k)
      else next.add(k)
      setPicked(next)
      setAnchor({ side, key: k })
    } else {
      // A click selects just this file; a double-click opens it.
      setPicked(new Set([keyOf(side, f)]))
      setConfirm((c) => (c === 'picked' ? null : c))
      setAnchor({ side, key: keyOf(side, f) })
    }
  }

  const openRow = (f: GitFile): void => useStore.getState().openDiff(project.id, f.abs)

  const commit = async (thenPush = false): Promise<void> => {
    if (!canCommit) return
    const only = pickedFiles.length ? pickedPaths : []
    const count = pickedFiles.length || (stageAll ? unstaged.length : staged.length)
    const what = amend ? 'Amended the last commit.' : `Committed ${count === 1 ? '1 file' : `${count} files`}.`
    const r = await run('commit', () => window.loom.gitCommit(dir, message.trim(), stageAll && !only.length && !amend, only, amend), what)
    if (!r.ok) return
    setDraft('')
    setAmend(false)
    clearPicked()
    if (thenPush) await run('push', () => window.loom.gitPush(dir), `${what.replace(/\.$/, '')} and pushed.`)
  }

  /** Amending starts from the last commit's message, unless one is already being written. */
  const startAmend = async (): Promise<void> => {
    setAmend(true)
    if (message.trim()) return
    const page = await window.loom.gitLog(dir)
    const last = page.commits[0]
    if (last && !drafts.get(project.id)?.trim()) setDraft(last.body ? `${last.subject}\n\n${last.body}` : last.subject)
  }

  const undoCommit = async (): Promise<void> => {
    const r = await run('commit', () => window.loom.gitUndoCommit(dir), 'Took the last commit back. Its changes are staged again.')
    if (r.ok && r.message && !message.trim()) setDraft(r.message)
  }

  const discard = async (files: GitFile[]): Promise<void> => {
    setConfirm(null)
    const r = await run('files', () =>
      window.loom.gitDiscard(
        dir,
        files.map((f) => ({ abs: f.abs, untracked: f.untracked, added: f.index === 'A' }))
      )
    )
    if (r.ok) {
      clearPicked()
      setNote({ tone: 'ok', text: 'Thrown away. A copy of each file is kept in case you need it.', detail: r.backup })
    }
  }

  const stash = async (): Promise<void> => {
    const name = await s.askText({
      title: 'Put these changes aside?',
      body: 'Stashing takes every change in this project out of the folder, new files too, and keeps it to bring back later. Give it a name to find it by.',
      value: changes.branch ? `Work on ${changes.branch}` : '',
      placeholder: 'What these changes are',
      confirm: 'Stash'
    })
    if (name === null) return
    const r = await run('stash', () => window.loom.gitStash(dir, name), 'Put aside. Bring the changes back from Stashes.')
    if (r.ok) setStashOpen(true)
  }

  const newBranch = async (): Promise<void> => {
    const name = (
      await s.askText({ title: 'New branch', body: 'Starts from where you are now. Your uncommitted changes come along.', value: '', placeholder: 'feature/name', confirm: 'Create' })
    )
      ?.trim()
      .replace(/\s+/g, '-')
    if (!name) return
    if (!(await window.loom.gitBranchNameOk(dir, name))) {
      setNote({ tone: 'err', text: `Git can't use "${name}" as a branch name. Use letters, numbers, dashes and slashes.` })
      return
    }
    void run('switch', () => window.loom.gitSwitch(dir, name, true), `Started ${name}.`)
  }

  const deleteBranch = async (name: string): Promise<void> => {
    const pick = await s.ask({
      title: `Delete the branch ${name}?`,
      body: 'Only the branch on this PC. Its commits stay wherever else they are, and the remote is not touched.',
      choices: [
        { id: 'delete', label: 'Delete', kind: 'danger' },
        { id: 'cancel', label: 'Cancel', kind: 'ghost' }
      ],
      cancel: 'cancel'
    })
    if (pick !== 'delete') return
    const r = await run('switch', () => window.loom.gitDeleteBranch(dir, name, false), `Deleted ${name}.`)
    if (r.ok || !/not fully merged/i.test(r.output)) return
    const force = await s.ask({
      title: `${name} has commits no other branch has`,
      body: 'Deleting it anyway loses those commits, unless they are on the remote.',
      choices: [
        { id: 'force', label: 'Delete anyway', kind: 'danger' },
        { id: 'cancel', label: 'Keep it', kind: 'ghost' }
      ],
      cancel: 'cancel'
    })
    if (force === 'force') void run('switch', () => window.loom.gitDeleteBranch(dir, name, true), `Deleted ${name}.`)
  }

  const branchMenu = async (e: React.MouseEvent): Promise<void> => {
    const at = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const { current, local, remote } = await window.loom.gitBranches(dir)
    const others = local.filter((b) => b.name !== current)
    const items: MenuItem[] = [
      { label: 'Branches', heading: true },
      ...local.map((b) => ({
        label: b.ahead || b.behind ? `${b.name}  (${[b.ahead ? `${b.ahead} to push` : '', b.behind ? `${b.behind} to pull` : ''].filter(Boolean).join(', ')})` : b.name,
        checked: b.name === current,
        onSelect: () => {
          if (b.name !== current) void run('switch', () => window.loom.gitSwitch(dir, b.name, false), `Switched to ${b.name}.`)
        }
      }))
    ]
    if (remote.length) {
      items.push(
        { separator: true, label: '' },
        {
          label: 'On the remote only',
          submenu: remote.slice(0, 40).map((b) => ({
            label: b.name,
            onSelect: () => void run('switch', () => window.loom.gitSwitch(dir, b.name, false, true), `Switched to ${b.name.slice(b.name.indexOf('/') + 1)}, following ${b.name}.`)
          }))
        }
      )
    }
    items.push({ separator: true, label: '' }, { label: 'New branch…', onSelect: () => void newBranch() })
    if (others.length && current) {
      items.push({
        label: `Merge into ${current}`,
        disabled: !!changes.operation,
        submenu: others.map((b) => ({ label: b.name, onSelect: () => void run('switch', () => window.loom.gitMerge(dir, b.name), `Merged ${b.name} into ${current}.`) }))
      })
      items.push({ label: 'Delete a branch', submenu: others.map((b) => ({ label: b.name, danger: true, onSelect: () => void deleteBranch(b.name) })) })
    }
    if (changes.web && changes.branch && changes.upstream) {
      items.push({ separator: true, label: '' }, { label: 'Open a pull request', onSelect: () => void window.loom.openExternal(`${changes.web}/compare/${encodeURIComponent(changes.branch!)}?expand=1`) })
    }
    s.showMenu({ clientX: at.left, clientY: at.bottom + 4 }, items)
  }

  const moreMenu = (e: React.MouseEvent): void => {
    const at = (e.currentTarget as HTMLElement).getBoundingClientRect()
    s.showMenu({ clientX: at.right - 220, clientY: at.bottom + 4 }, [
      { label: 'Fetch now', disabled: !changes.remote || !!busy, onSelect: () => void run('fetch', () => window.loom.gitFetch(dir), 'Fetched. The counts are up to date.') },
      { label: 'Stash changes…', disabled: nothing || !!busy || !!changes.operation, onSelect: () => void stash() },
      { label: 'Undo last commit', disabled: !canAmend || !!busy, onSelect: () => void undoCommit() },
      ...(changes.web ? [{ separator: true, label: '' }, { label: 'Open on the web', onSelect: () => void window.loom.openExternal(changes.web!) }] : [])
    ])
  }

  const commitMenu = (e: React.MouseEvent): void => {
    const at = (e.currentTarget as HTMLElement).getBoundingClientRect()
    s.showMenu({ clientX: at.right - 230, clientY: at.bottom + 4 }, [
      { label: amend ? 'Amend and push' : 'Commit and push', disabled: !canCommit || !changes.remote, onSelect: () => void commit(true) },
      amend
        ? { label: 'Make a new commit instead', onSelect: () => setAmend(false) }
        : {
            label: canAmend ? 'Amend the last commit' : changes.headPushed ? 'Amend the last commit (it is pushed already)' : 'Amend the last commit',
            disabled: !canAmend,
            onSelect: () => void startAmend()
          }
    ])
  }

  const toggleCommit = async (hash: string): Promise<void> => {
    if (openCommit === hash) return setOpenCommit(null)
    setOpenCommit(hash)
    setCommitFiles(null)
    setCommitFiles(await window.loom.gitCommitFiles(dir, hash))
  }

  const revert = async (c: GitCommit): Promise<void> => {
    const pick = await s.ask({
      title: `Revert "${c.subject}"?`,
      body: 'Makes a new commit that undoes its changes. The original commit stays in the history.',
      choices: [
        { id: 'revert', label: 'Revert', kind: 'primary' },
        { id: 'cancel', label: 'Cancel', kind: 'ghost' }
      ],
      cancel: 'cancel'
    })
    if (pick === 'revert') void run('commit', () => window.loom.gitRevert(dir, c.hash), `Reverted ${c.short}.`)
  }

  const moreLog = async (): Promise<void> => {
    setBusy('history')
    const page = await window.loom.gitLog(dir, log?.length ?? 0)
    setBusy(null)
    setLog((cur) => [...(cur ?? []), ...page.commits.filter((c) => !cur?.some((x) => x.hash === c.hash))])
    setLogMore(page.more)
  }

  const confirmStrip = (key: string, files: GitFile[], what: string): ReactNode =>
    confirm === key ? (
      <div className="git-confirm" role="alertdialog" aria-label="Throw away changes">
        <span>Throw away {what}? A copy is kept.</span>
        <span className="git-confirm-actions">
          <button className="btn danger-btn" onClick={() => void discard(files)}>
            Throw away
          </button>
          <button className="btn ghost" onClick={() => setConfirm(null)}>
            Keep
          </button>
        </span>
      </div>
    ) : null

  const commitLabel = amend ? 'Amend' : pickedFiles.length ? `Commit ${pickedFiles.length} selected` : stageAll ? 'Commit all' : 'Commit'
  const commitTitle = amend
    ? 'Replaces the last commit with this message, and whatever is staged'
    : pickedFiles.length
      ? 'Commits only the selected files. Anything else you staged stays staged'
      : stageAll
        ? 'Nothing is staged, so this stages every change first'
        : 'Commit the staged files'

  // Where the branch stands against the remote, in one quiet line.
  const sync = !changes.branch
    ? null
    : !changes.remote
      ? 'Only on this PC: the repository has no remote.'
      : !changes.upstream
        ? `Not published yet. Push sends it to ${changes.remote}.`
        : `Follows ${changes.upstream}${changes.fetchedAt ? `, checked ${timeAgo(changes.fetchedAt)}` : ''}.`

  return (
    <div
      className="git-panel"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && picked.size) {
          e.stopPropagation()
          clearPicked()
        }
      }}
    >
      <div className="git-head">
        <button className="git-branch" title="Switch, start, merge or delete branches" onClick={(e) => void branchMenu(e)} disabled={!!busy}>
          <GitBranch />
          <span className="git-branch-name">{changes.branch ?? (changes.operation ? 'no branch (mid-rebase)' : 'no branch')}</span>
          <ChevronDown className="git-branch-caret" />
        </button>
        <span className="git-head-actions">
          <button
            className={`git-sync${changes.behind ? ' is-due' : ''}`}
            title={changes.behind ? `Pull ${changes.behind} new commit${changes.behind === 1 ? '' : 's'}` : 'Pull: get new commits from the remote'}
            disabled={!!busy || !changes.upstream || !!changes.operation}
            onClick={() => void pull('ff')}
          >
            {busy === 'pull' || busy === 'fetch' ? <LoaderCircle className="spin" /> : <ArrowDown />}
            {changes.behind ? changes.behind : null}
          </button>
          <button
            className={`git-sync${changes.ahead || (!changes.upstream && changes.remote && changes.hasCommits) ? ' is-due' : ''}`}
            title={changes.upstream ? (changes.ahead ? `Push ${changes.ahead} commit${changes.ahead === 1 ? '' : 's'}` : 'Push: nothing waiting') : `Publish this branch to ${changes.remote ?? 'a remote'}`}
            disabled={!!busy || !changes.remote || !changes.hasCommits || (!!changes.upstream && !changes.ahead) || !!changes.operation}
            onClick={() => void run('push', () => window.loom.gitPush(dir), changes.upstream ? 'Pushed.' : 'Published.')}
          >
            {busy === 'push' ? <LoaderCircle className="spin" /> : <ArrowUp />}
            {changes.ahead ? changes.ahead : null}
          </button>
          <button className="icon-btn small" title="More: fetch, stash, undo the last commit" aria-label="More Git actions" onClick={moreMenu}>
            <MoreHorizontal />
          </button>
        </span>
      </div>
      {sync ? <p className="git-sync-line">{sync}</p> : null}

      {changes.operation ? (
        <OperationBanner
          changes={changes}
          busy={busy}
          onContinue={() => void run('operation', () => window.loom.gitOperation(dir, 'continue'), 'Finished.')}
          onAbort={async () => {
            const pick = await s.ask({
              title: 'Call it off?',
              body: 'Everything goes back to how it was before it started. Conflicts you already fixed are lost.',
              choices: [
                { id: 'abort', label: 'Call it off', kind: 'danger' },
                { id: 'cancel', label: 'Keep going', kind: 'ghost' }
              ],
              cancel: 'cancel'
            })
            if (pick === 'abort') void run('operation', () => window.loom.gitOperation(dir, 'abort'), 'Called off. Everything is as it was before.')
          }}
          onAsk={() =>
            askClaude(
              `A git ${changes.operation!.kind} in this project stopped on conflicts in: ${conflicts.map((f) => f.path).join(', ')}. ` +
                'Look at each conflict, resolve it keeping the intent of both sides, stage the files, and tell me what you chose. Don\'t continue or commit the ' +
                `${changes.operation!.kind} yourself; I will.`
            )
          }
        />
      ) : null}

      <div className="git-commit">
        {amend ? (
          <p className="git-amend-line">
            Amending the last commit.{' '}
            <button className="note-toggle" onClick={() => setAmend(false)}>
              Make a new one instead
            </button>
          </p>
        ) : null}
        <textarea
          className="git-input git-message selectable"
          rows={3}
          placeholder={changes.operation ? 'Finish or call off the merge first' : nothing && !amend ? 'Nothing to commit' : 'Commit message (Ctrl+Enter to commit)'}
          value={message}
          disabled={(nothing && !message && !amend) || !!changes.operation}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && e.ctrlKey) {
              e.preventDefault()
              void commit()
            }
          }}
        />
        <div className="git-commit-actions">
          <button
            className="btn"
            disabled={nothing || !!busy || !!changes.operation}
            title={
              pickedFiles.length
                ? 'Claude reads the selected files and writes the message, following your commit rules'
                : 'Claude reads the changes and writes the message, following your commit rules'
            }
            onClick={async () => {
              const before = message
              setBusy('write')
              setNote(null)
              const r = await window.loom.gitWriteMessage(dir, pickedFiles.length ? pickedPaths : undefined)
              setBusy(null)
              if (!r.message) return setNote({ tone: 'err', text: r.error ?? 'Claude did not write a message.' })
              const now = drafts.get(project.id) ?? ''
              if (now !== before) {
                // You typed while Claude wrote: your text stays, Claude's is one click away.
                setNote({ tone: 'ok', text: "Claude's message is ready. Yours is kept.", actions: [{ label: "Use Claude's", run: () => setDraft(r.message!) }] })
              } else {
                setDraft(r.message)
                if (before.trim()) setNote({ tone: 'ok', text: 'Claude wrote the message.', actions: [{ label: 'Undo', run: () => setDraft(before) }] })
              }
            }}
          >
            {busy === 'write' ? <LoaderCircle className="spin" /> : <PenLine />}
            {busy === 'write' ? 'Writing' : 'Write with Claude'}
          </button>
          <span className="git-split">
            <button className="btn primary" disabled={!canCommit} title={commitTitle} onClick={() => void commit()}>
              {busy === 'commit' ? <LoaderCircle className="spin" /> : null}
              {commitLabel}
            </button>
            <button className="btn primary git-split-caret" aria-label="More ways to commit" title="Commit and push, or amend the last commit" disabled={!!busy || !!changes.operation} onClick={commitMenu}>
              <ChevronDown />
            </button>
          </span>
        </div>
      </div>

      {note ? (
        <div className={`git-note tone-${note.tone}`} role="status">
          <span>{note.text}</span>
          {note.actions?.map((a) => (
            <button
              key={a.label}
              className="note-toggle"
              onClick={() => {
                setNote(null)
                a.run()
              }}
            >
              {a.label}
            </button>
          ))}
          {note.detail && note.detail !== note.text ? (
            <button className="note-toggle" onClick={() => setShowDetail((v) => !v)}>
              {showDetail ? 'Hide' : 'Details'}
            </button>
          ) : null}
          {showDetail && note.detail ? <pre className="note-detail selectable">{note.detail}</pre> : null}
        </div>
      ) : null}

      <div
        className="git-lists"
        role="listbox"
        aria-multiselectable="true"
        aria-label="Changed files"
        onClick={(e) => {
          if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains('git-section')) clearPicked()
        }}
      >
        {nothing ? <p className="pane-note pad">Nothing to commit. Changes you or Claude make in this folder show up here.</p> : null}

        {staged.length ? (
          <section className="git-section">
            <div className="git-section-head">
              <span>Staged</span>
              <span className="git-count">{staged.length}</span>
              <span className="git-section-actions">
                <button className="icon-btn small" title="Unstage all" onClick={() => void run('files', () => window.loom.gitUnstage(dir, staged.map((f) => f.abs)))}>
                  <Minus />
                </button>
              </span>
            </div>
            {staged.map((f, i) => (
              <FileRow
                key={`s:${f.path}`}
                f={f}
                side="staged"
                project={project}
                selected={picked.has(keyOf('staged', f))}
                confirming={false}
                onClick={(e) => rowClick(e, 'staged', staged, i)}
                onOpen={() => openRow(f)}
                onStage={() => undefined}
                onUnstage={() => void run('files', () => window.loom.gitUnstage(dir, [f.abs]))}
                onAskDiscard={() => undefined}
              />
            ))}
          </section>
        ) : null}

        {unstaged.length ? (
          <section className="git-section">
            <div className="git-section-head">
              <span>{conflicts.length && conflicts.length === unstaged.length ? 'Conflicts' : 'Changes'}</span>
              <span className="git-count">{unstaged.length}</span>
              <span className="git-section-actions">
                <button className="icon-btn small" title="Put all changes aside (stash)" disabled={!!changes.operation} onClick={() => void stash()}>
                  <ArrowDown />
                </button>
                <button className="icon-btn small" title="Throw away all changes" onClick={() => setConfirm('*')}>
                  <Undo2 />
                </button>
                <button className="icon-btn small" title="Stage all" onClick={() => void run('files', () => window.loom.gitStage(dir, unstaged.map((f) => f.abs)))}>
                  <Plus />
                </button>
              </span>
            </div>
            {confirmStrip('*', unstaged, `all ${unstaged.length} changes`)}
            {unstaged.map((f, i) => (
              <div key={`u:${f.path}`}>
                <FileRow
                  f={f}
                  side="changes"
                  project={project}
                  selected={picked.has(keyOf('changes', f))}
                  confirming={confirm === f.abs}
                  onClick={(e) => rowClick(e, 'changes', unstaged, i)}
                  onOpen={() => openRow(f)}
                  onStage={() => void run('files', () => window.loom.gitStage(dir, [f.abs]))}
                  onUnstage={() => undefined}
                  onAskDiscard={() => setConfirm(f.abs)}
                />
                {confirmStrip(f.abs, [f], `your changes to ${f.path.split('/').pop()}`)}
              </div>
            ))}
          </section>
        ) : null}

        {stashCount ? (
          <section className="git-section">
            <button className="git-section-head git-history-toggle" aria-expanded={stashOpen} onClick={() => setStashOpen((v) => !v)}>
              <ChevronRight className={`tree-chev${stashOpen ? ' open' : ''}`} />
              <span>Stashes</span>
              <span className="git-count">{stashCount}</span>
            </button>
            {stashOpen
              ? (stashes ?? []).map((x) => (
                  <div key={x.ref} className="git-row git-stash-row" tabIndex={-1}>
                    <span className="tree-name" title={x.message}>
                      {x.message}
                    </span>
                    <span className="tree-dir">{timeAgo(x.at)}</span>
                    <span className="git-actions">
                      <button
                        className="icon-btn small"
                        title="Bring these changes back, and take them off the list"
                        aria-label={`Bring back ${x.message}`}
                        onClick={() => void run('stash', () => window.loom.gitStashAct(dir, x.ref, 'pop'), 'Brought back.')}
                      >
                        <ArrowUp />
                      </button>
                      <button
                        className="icon-btn small"
                        title="Delete this stash"
                        aria-label={`Delete ${x.message}`}
                        onClick={async () => {
                          const pick = await s.ask({
                            title: 'Delete this stash?',
                            body: `"${x.message}" is gone for good after this.`,
                            choices: [
                              { id: 'drop', label: 'Delete', kind: 'danger' },
                              { id: 'cancel', label: 'Keep it', kind: 'ghost' }
                            ],
                            cancel: 'cancel'
                          })
                          if (pick === 'drop') void run('stash', () => window.loom.gitStashAct(dir, x.ref, 'drop'), 'Deleted the stash.')
                        }}
                      >
                        <X />
                      </button>
                    </span>
                  </div>
                ))
              : null}
          </section>
        ) : null}

        <section className="git-section">
          <button className="git-section-head git-history-toggle" aria-expanded={historyOpen} onClick={() => setHistoryOpen((v) => !v)}>
            <ChevronRight className={`tree-chev${historyOpen ? ' open' : ''}`} />
            <span>History</span>
          </button>
          {historyOpen ? (
            log === null ? (
              <p className="pane-note pad">
                <LoaderCircle className="spin" /> Reading history
              </p>
            ) : log.length === 0 ? (
              <p className="pane-note pad">No commits yet.</p>
            ) : (
              <>
                {log.map((c, i) => (
                  <CommitRow
                    key={c.hash}
                    c={c}
                    open={openCommit === c.hash}
                    files={openCommit === c.hash ? commitFiles : null}
                    isHead={i === 0 && c.refs.some((r) => r.startsWith('HEAD'))}
                    headPushed={changes.headPushed}
                    web={changes.web}
                    project={project}
                    onToggle={() => void toggleCommit(c.hash)}
                    onRevert={() => void revert(c)}
                    onUndo={() => void undoCommit()}
                  />
                ))}
                {logMore ? (
                  <button className="git-more" disabled={busy === 'history'} onClick={() => void moreLog()}>
                    {busy === 'history' ? <LoaderCircle className="spin" /> : null} Show older commits
                  </button>
                ) : null}
              </>
            )
          ) : null}
        </section>
      </div>

      {pickedFiles.length ? (
        <div className="git-picked" role="toolbar" aria-label="Selected files">
          <span className="git-picked-count">{pickedFiles.length === 1 ? '1 file selected' : `${pickedFiles.length} files selected`}</span>
          {pickedChanges.length ? (
            <>
              <button className="icon-btn small" title="Throw away the selected changes" onClick={() => setConfirm('picked')}>
                <Undo2 />
              </button>
              <button
                className="icon-btn small"
                title="Stage the selected files"
                onClick={() => void run('files', () => window.loom.gitStage(dir, pickedChanges.map((f) => f.abs))).then(clearPicked)}
              >
                <Plus />
              </button>
            </>
          ) : null}
          {pickedStaged.length ? (
            <button
              className="icon-btn small"
              title="Unstage the selected files"
              onClick={() => void run('files', () => window.loom.gitUnstage(dir, pickedStaged.map((f) => f.abs))).then(clearPicked)}
            >
              <Minus />
            </button>
          ) : null}
          <button className="icon-btn small" title="Clear the selection (Esc)" onClick={clearPicked}>
            <X />
          </button>
        </div>
      ) : null}
      {confirmStrip('picked', pickedChanges, pickedChanges.length === 1 ? 'the selected change' : `${pickedChanges.length} selected changes`)}
    </div>
  )
}
