// Git for the Changes panel: what changed, diffs, staging, commits, branches, push and pull.
// Commands run in the repository root with paths relative to it, because a project can be a
// folder inside a bigger repository (for example one site in a monorepo).

import { app, shell } from 'electron'
import { execFile, spawn } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type {
  GitBranch,
  GitBranches,
  GitChanges,
  GitCommit,
  GitCommitFile,
  GitDiffResult,
  GitFile,
  GitLines,
  GitLogPage,
  GitOperation,
  GitPatch,
  GitResult,
  GitStash
} from '@shared/types'

// Paths are passed as they are, never as patterns: a Next.js folder like app\[id] would otherwise
// also match folders named i and d, and discarding one file could throw away another.
const ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '1' } as Record<string, string>
delete ENV.ELECTRON_RUN_AS_NODE
const MAX_DIFF_BYTES = 2 * 1024 * 1024

/** Where Git for Windows puts git: for everyone on the PC, or for one person */
function gitFolders(): string[] {
  return [
    process.env.ProgramFiles && join(process.env.ProgramFiles, 'Git', 'cmd'),
    process.env['ProgramFiles(x86)'] && join(process.env['ProgramFiles(x86)'], 'Git', 'cmd'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'cmd')
  ].filter((d): d is string => !!d)
}

let gitFound = false

/**
 * Whether git can be run. A program started before Git was installed does not have it on its
 * path, so Loom would not find a Git installed while it is open: it is looked for where its
 * installer puts it, and put on the path of this Loom, for its own git, its terminals and
 * whatever it starts from then on.
 */
export async function ensureGit(): Promise<boolean> {
  if (gitFound) return true
  const runs = await new Promise<boolean>((resolve) => execFile('git', ['--version'], { windowsHide: true, timeout: 8000, env: ENV }, (err) => resolve(!err)))
  if (runs) return (gitFound = true)
  const dir = gitFolders().find((d) => existsSync(join(d, 'git.exe')))
  if (!dir) return false
  for (const env of [process.env as Record<string, string | undefined>, ENV]) {
    const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'Path'
    if (!(env[key] ?? '').toLowerCase().split(';').includes(dir.toLowerCase())) env[key] = `${dir};${env[key] ?? ''}`
  }
  return (gitFound = true)
}

function git(args: string[], cwd: string, timeout = 15000, extra?: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const env = extra ? { ...ENV, ...extra } : ENV
    execFile('git', ['-c', 'core.quotepath=false', ...args], { cwd, timeout, windowsHide: true, maxBuffer: 64 * 1024 * 1024, env }, (err, stdout, stderr) => {
      // Git says some failures (a merge's CONFLICT lines) on stdout: keep both.
      if (err) reject(new Error([String(stdout).trim(), String(stderr).trim()].filter(Boolean).join('\n') || err.message.trim()))
      else resolve(stdout)
    })
  })
}

/** A git command whose output is the point, success or not. */
async function attempt(args: string[], cwd: string, timeout = 120000, extra?: Record<string, string>): Promise<GitResult> {
  try {
    return { ok: true, output: (await git(args, cwd, timeout, extra)).trim() }
  } catch (e) {
    return { ok: false, output: (e as Error).message }
  }
}

const roots = new Map<string, { root: string | null; at: number }>()

/** The repository a folder belongs to, or null when it isn't in one. */
export async function repoRoot(dir: string): Promise<string | null> {
  const key = dir.toLowerCase()
  const known = roots.get(key)
  // A repository is remembered; "not a repository" only for a few seconds, so a folder that gets
  // a git init or a clone shows up without restarting Loom.
  if (known && (known.root || Date.now() - known.at < 5000)) return known.root
  let root: string | null = null
  try {
    root = (await git(['rev-parse', '--show-toplevel'], dir, 8000)).trim().replace(/\//g, '\\')
  } catch {
    root = null
  }
  roots.set(key, { root, at: Date.now() })
  return root
}

const toRel = (root: string, abs: string): string => relative(root, abs).replace(/\\/g, '/')
const toAbs = (root: string, rel: string): string => join(root, rel)

// ---------- What the repository is doing ----------

/** The repository's own folder (.git, or a worktree's) and the one its worktrees share. */
const gitDirs = new Map<string, { own: string; common: string }>()
async function gitDirsOf(root: string): Promise<{ own: string; common: string } | null> {
  const hit = gitDirs.get(root.toLowerCase())
  if (hit) return hit
  try {
    const [own, common] = (await git(['rev-parse', '--absolute-git-dir', '--git-common-dir'], root, 8000)).split(/\r?\n/).map((l) => l.trim())
    const dirs = { own, common: isAbsolute(common) ? common : resolve(root, common) }
    gitDirs.set(root.toLowerCase(), dirs)
    return dirs
  } catch {
    return null
  }
}

async function readText(path: string): Promise<string | null> {
  try {
    return await fs.readFile(path, 'utf8')
  } catch {
    return null
  }
}

/** A merge, rebase, cherry-pick or revert that stopped half way, from the files git leaves for it. */
async function operationOf(own: string): Promise<GitOperation | null> {
  const has = (f: string): boolean => existsSync(join(own, f))
  if (has('rebase-merge') || has('rebase-apply')) {
    const onto = (await readText(join(own, has('rebase-merge') ? 'rebase-merge' : 'rebase-apply', 'onto')))?.trim()
    return { kind: 'rebase', other: onto ? onto.slice(0, 7) : undefined }
  }
  if (has('MERGE_HEAD')) {
    const msg = (await readText(join(own, 'MERGE_MSG'))) ?? ''
    // A pull's merge is "Merge branch 'main' of <address>": the remote's copy of the branch.
    const pulled = msg.match(/^Merge branch '([^']+)' of /)?.[1]
    const other = pulled
      ? `the remote's ${pulled}`
      : (msg.match(/^Merge (?:remote-tracking )?branch '([^']+)'/)?.[1] ?? msg.match(/^Merge commit '([^']+)'/)?.[1])
    return { kind: 'merge', other }
  }
  if (has('CHERRY_PICK_HEAD')) return { kind: 'cherry-pick' }
  if (has('REVERT_HEAD')) return { kind: 'revert' }
  return null
}

/** The remotes of a repository and their addresses, kept for a minute. */
const remoteCache = new Map<string, { at: number; urls: Map<string, string> }>()
async function remotesOf(root: string): Promise<Map<string, string>> {
  const key = root.toLowerCase()
  const hit = remoteCache.get(key)
  if (hit && Date.now() - hit.at < 60_000) return hit.urls
  const urls = new Map<string, string>()
  try {
    for (const line of (await git(['config', '--get-regexp', '^remote\\..*\\.url$'], root, 5000)).split('\n')) {
      const m = line.trim().match(/^remote\.(.+)\.url (.+)$/)
      if (m) urls.set(m[1], m[2])
    }
  } catch {
    // no remotes: git exits with 1
  }
  remoteCache.set(key, { at: Date.now(), urls })
  return urls
}

/** Where a push goes: the upstream's remote, else origin, else the first remote. */
function pushRemote(urls: Map<string, string>, upstream: string | null): string | null {
  if (upstream) {
    // "origin/feature/x": the remote is the longest remote name the upstream starts with.
    const named = [...urls.keys()].filter((r) => upstream.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0]
    if (named) return named
  }
  return urls.has('origin') ? 'origin' : ([...urls.keys()][0] ?? null)
}

/** A remote's address as a page in the browser: GitHub, GitLab, Bitbucket and the like. */
function webOf(url: string | undefined): string | null {
  if (!url) return null
  const m = url.trim().match(/^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|[^@\s]+@)([^/:\s]+)[:/](.+?)(?:\.git)?\/?$/)
  if (!m) return null
  const host = m[1].replace(/:\d+$/, '')
  if (!/github|gitlab|bitbucket|codeberg|gitea/i.test(host)) return null
  return `https://${host}/${m[2].replace(/^\/+/, '')}`
}

/** Lines added and removed per file, from `git diff --numstat -z`. */
function parseNumstat(out: string): Map<string, GitLines | null> {
  const map = new Map<string, GitLines | null>()
  const parts = out.split('\0')
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i]
    if (!rec) continue
    const m = rec.match(/^(-|\d+)\t(-|\d+)\t(.*)$/)
    if (!m) continue
    let path = m[3]
    // A rename: the path is empty here, and the old and new names follow.
    if (!path) {
      i++
      path = parts[++i] ?? ''
    }
    map.set(path, m[1] === '-' ? null : { added: Number(m[1]), removed: Number(m[2]) })
  }
  return map
}

/** Lines in a new file, for its count; null when it is binary or too big to read. Kept until the file changes. */
const lineCache = new Map<string, { key: string; lines: GitLines | null }>()
async function linesOf(abs: string): Promise<GitLines | null> {
  try {
    const st = await fs.stat(abs)
    if (!st.isFile() || st.size > 1024 * 1024) return null
    const key = `${st.size}:${st.mtimeMs}`
    const hit = lineCache.get(abs)
    if (hit?.key === key) return hit.lines
    const text = await fs.readFile(abs, 'utf8')
    const lines = text.includes('\0') ? null : { added: text.length ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0, removed: 0 }
    if (lineCache.size > 2000) lineCache.clear()
    lineCache.set(abs, { key, lines })
    return lines
  } catch {
    return null
  }
}

/** Whether HEAD is on the remote already, kept by commit, as it only changes with a push or fetch. */
const pushedCache = new Map<string, boolean>()
async function headOnRemote(root: string): Promise<boolean> {
  try {
    const head = (await git(['rev-parse', 'HEAD'], root, 5000)).trim()
    const known = pushedCache.get(head)
    if (known) return true
    const on = (await git(['branch', '-r', '--contains', head], root, 8000)).trim().length > 0
    // "Not on the remote" can change with the next push, so only "on it" is kept.
    if (on) pushedCache.set(head, true)
    return on
  } catch {
    return false
  }
}

/** Everything that changed in the project folder, staged and not, and what the repository is doing. */
export async function gitChanges(dir: string): Promise<GitChanges | null> {
  const root = await repoRoot(dir)
  if (!root) return null
  let out: string
  try {
    out = await git(['status', '--porcelain=v1', '-b', '-z', '--untracked-files=all', '--', '.'], dir, 15000)
  } catch {
    return null
  }
  const parts = out.split('\0')
  let branch: string | null = null
  let upstream: string | null = null
  let ahead = 0
  let behind = 0
  let hasCommits = true
  const files: GitFile[] = []
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]
    if (!entry) continue
    if (entry.startsWith('## ')) {
      if (/^## (No commits yet on|Initial commit on) /.test(entry)) hasCommits = false
      const head = entry.slice(3).replace(/^(No commits yet on|Initial commit on) /, '')
      const extra = head.match(/\[(.*)\]$/)?.[1] ?? ''
      const names = head.replace(/\s*\[.*\]$/, '').split('...')
      branch = names[0].trim() || null
      if (branch?.startsWith('HEAD')) branch = null
      upstream = names[1]?.trim() || null
      ahead = Number(extra.match(/ahead (\d+)/)?.[1] ?? 0)
      behind = Number(extra.match(/behind (\d+)/)?.[1] ?? 0)
      continue
    }
    const x = entry[0]
    const y = entry[1]
    const path = entry.slice(3)
    let from: string | undefined
    // A rename or copy is followed by the old name.
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') from = parts[++i]
    const untracked = x === '?' && y === '?'
    const conflicted = x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')
    files.push({
      path,
      abs: toAbs(root, path),
      index: x,
      work: y,
      staged: !untracked && x !== ' ' && !conflicted,
      unstaged: untracked || conflicted || y !== ' ',
      untracked,
      conflicted,
      from
    })
  }
  const [staged, work, dirs, urls] = await Promise.all([
    files.some((f) => f.staged) ? git(['diff', '--cached', '--numstat', '-z', '--', '.'], dir).catch(() => '') : Promise.resolve(''),
    files.some((f) => f.unstaged && !f.untracked) ? git(['diff', '--numstat', '-z', '--', '.'], dir).catch(() => '') : Promise.resolve(''),
    gitDirsOf(root),
    remotesOf(root)
  ])
  const stagedLines = parseNumstat(staged)
  const workLines = parseNumstat(work)
  // New files are counted by reading them: the first couple of hundred, which is all a list shows usefully.
  let counted = 0
  for (const f of files) {
    if (f.staged && stagedLines.has(f.path)) f.stagedLines = stagedLines.get(f.path)
    if (f.untracked) f.workLines = counted++ < 200 ? await linesOf(f.abs) : undefined
    else if (f.unstaged && workLines.has(f.path)) f.workLines = workLines.get(f.path)
  }
  const remote = pushRemote(urls, upstream)
  let fetchedAt: number | null = null
  let stashes = 0
  let operation: GitOperation | null = null
  if (dirs) {
    for (const d of new Set([dirs.own, dirs.common])) {
      const st = await fs.stat(join(d, 'FETCH_HEAD')).catch(() => null)
      if (st) fetchedAt = Math.max(fetchedAt ?? 0, st.mtimeMs)
    }
    stashes = ((await readText(join(dirs.common, 'logs', 'refs', 'stash'))) ?? '').split('\n').filter((l) => l.trim()).length
    operation = await operationOf(dirs.own)
  }
  const headPushed = !hasCommits ? false : upstream ? ahead === 0 : await headOnRemote(root)
  return {
    root,
    branch,
    upstream,
    ahead,
    behind,
    files,
    remote,
    web: webOf(remote ? urls.get(remote) : undefined),
    fetchedAt,
    operation,
    stashes,
    hasCommits,
    headPushed
  }
}

async function showFile(root: string, spec: string): Promise<string | null> {
  try {
    return await git(['show', spec], root, 15000)
  } catch {
    return null
  }
}

/** A file before and after: since the last commit, or within one commit. */
export async function gitDiff(dir: string, abs: string, commit: string | null): Promise<GitDiffResult> {
  const root = await repoRoot(dir)
  if (!root) return { before: '', after: '', error: 'This folder is not in a git repository.' }
  const rel = toRel(root, abs)
  let before: string | null
  let after: string | null
  if (commit) {
    before = await showFile(root, `${commit}^:${rel}`)
    after = await showFile(root, `${commit}:${rel}`)
  } else {
    before = await showFile(root, `HEAD:${rel}`)
    try {
      const st = await fs.stat(abs)
      after = st.size > MAX_DIFF_BYTES ? null : await fs.readFile(abs, 'utf8')
      if (st.size > MAX_DIFF_BYTES) return { before: '', after: '', error: 'This file is too large to compare here.' }
    } catch {
      after = null
    }
  }
  const b = before ?? ''
  const a = after ?? ''
  if (b.includes('\0') || a.includes('\0')) return { before: '', after: '', binary: true }
  return { before: b, after: a }
}

async function paths(dir: string, abs: string[]): Promise<{ root: string; rels: string[] } | null> {
  const root = await repoRoot(dir)
  return root ? { root, rels: abs.map((p) => toRel(root, p)) } : null
}

export async function gitStage(dir: string, abs: string[]): Promise<GitResult> {
  const p = await paths(dir, abs)
  if (!p) return { ok: false, output: 'Not a git repository.' }
  return attempt(['add', '-A', '--', ...p.rels], p.root)
}

export async function gitUnstage(dir: string, abs: string[]): Promise<GitResult> {
  const p = await paths(dir, abs)
  if (!p) return { ok: false, output: 'Not a git repository.' }
  const r = await attempt(['restore', '--staged', '--', ...p.rels], p.root)
  if (r.ok) return r
  // A repository with no commits yet has nothing to restore from, so the files come out of the
  // index instead. Any other failure (an index.lock held by a chat running git, say) is reported:
  // taking the files out of the index then would make the next commit delete them.
  const hasCommits = await git(['rev-parse', '--verify', '-q', 'HEAD'], p.root).then(() => true, () => false)
  return hasCommits ? r : attempt(['rm', '--cached', '-r', '-q', '--', ...p.rels], p.root)
}

let pruned = false

/** Copies of discarded files are kept for 30 days. Checked once per run, in the background. */
async function pruneDiscarded(dir: string): Promise<void> {
  if (pruned) return
  pruned = true
  const cutoff = Date.now() - 30 * 24 * 60 * 60_000
  let names: string[]
  try {
    names = await fs.readdir(dir)
  } catch {
    return
  }
  for (const name of names) {
    try {
      const p = join(dir, name)
      if ((await fs.stat(p)).mtimeMs < cutoff) await fs.rm(p, { recursive: true, force: true })
    } catch {
      // in use or already gone: the next run tries again
    }
  }
}

/**
 * Throws away a file's changes. A copy of each file as it was goes to Loom's "discarded" folder
 * first, and new files go to the Recycle Bin, so nothing is lost for good by a misclick.
 */
export async function gitDiscard(dir: string, files: { abs: string; untracked: boolean; added: boolean }[]): Promise<GitResult> {
  const root = await repoRoot(dir)
  if (!root) return { ok: false, output: 'Not a git repository.' }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const kept = join(app.getPath('userData'), 'discarded')
  const backup = join(kept, stamp)
  void pruneDiscarded(kept)
  const notes: string[] = []
  for (const f of files) {
    const rel = toRel(root, f.abs)
    if (existsSync(f.abs)) {
      // No copy, no discard: the copy is what makes a misclick recoverable.
      try {
        const copy = join(backup, rel)
        await fs.mkdir(dirname(copy), { recursive: true })
        await fs.copyFile(f.abs, copy)
      } catch (e) {
        notes.push(`${rel}: not discarded, because Loom could not keep a copy of it first (${(e as Error).message})`)
        continue
      }
    }
    if (f.untracked || f.added) {
      if (f.added) await attempt(['rm', '--cached', '-q', '--', rel], root)
      if (existsSync(f.abs)) await shell.trashItem(f.abs).catch((e) => notes.push(`${rel}: ${(e as Error).message}`))
    } else {
      const r = await attempt(['restore', '--source=HEAD', '--staged', '--worktree', '--', rel], root)
      if (!r.ok) notes.push(r.output)
    }
  }
  return { ok: notes.length === 0, output: notes.join('\n'), backup: existsSync(backup) ? backup : undefined }
}

/**
 * What is staged outside the project folder, when the project is one folder of a bigger repository
 * (the panel lists only the project, but a plain commit takes the whole index). Both names of a
 * rename count: moving a file in from elsewhere also deletes it there. Null when git can't say.
 */
async function stagedOutside(root: string, dir: string): Promise<string[] | null> {
  if (!toRel(root, dir)) return []
  try {
    const list = (out: string): string[] => out.split('\0').filter(Boolean)
    const all = list(await git(['diff', '--cached', '--name-only', '--no-renames', '-z'], root))
    if (!all.length) return []
    // Git itself says which of them are in the project folder, whatever the case or form of its path.
    const inside = new Set(list(await git(['diff', '--cached', '--name-only', '--no-renames', '-z', '--', '.'], dir)))
    return all.filter((p) => !inside.has(p))
  } catch {
    return null
  }
}

/** The last commit is on the remote already: changing it would rewrite history others may have. */
async function headShared(root: string): Promise<boolean> {
  try {
    return Number((await git(['rev-list', '--count', '@{u}..HEAD'], root, 8000)).trim()) === 0
  } catch {
    // No upstream: on the remote if any remote branch has it.
    return headOnRemote(root)
  }
}

const SHARED =
  'The last commit is on the remote already, so changing it would rewrite history others may have pulled. Make a new commit instead.'

/** A result that stopped on a conflict says so, in words, and is marked for the panel to show what to do. */
function conflicted(r: GitResult, what: string): GitResult {
  if (r.ok || !/CONFLICT|conflict|could not apply/i.test(r.output)) return r
  return { ...r, conflict: true, output: `${what} stopped on a conflict: some files were changed on both sides. Resolve them, stage them, then Continue.\n\n${r.output}` }
}

/**
 * Commits what is staged; with `stageAll`, everything changed in the project folder first; with
 * `only`, just those files as they are now, leaving anything else that was staged staged. With
 * `amend`, the last commit is replaced (its message, and whatever goes in with it) instead, as
 * long as it isn't on the remote yet.
 */
export async function gitCommit(dir: string, message: string, stageAll: boolean, only: string[] = [], amend = false): Promise<GitResult> {
  const root = await repoRoot(dir)
  if (!root) return { ok: false, output: 'Not a git repository.' }
  if (amend && (await headShared(root))) return { ok: false, output: SHARED }
  let args = ['commit', '-F', '-', ...(amend ? ['--amend'] : [])]
  if (only.length) {
    const rels = only.map((p) => toRel(root, p))
    // New files must be known to git before a commit can name them. Only files on disk are added:
    // a staged deletion or a rename's old name is in neither the folder nor the index, and git add
    // fails on it. The commit takes those as they are.
    const present = only.filter((p) => existsSync(p)).map((p) => toRel(root, p))
    if (present.length) {
      const r = await attempt(['add', '-A', '--', ...present], root)
      if (!r.ok) return r
    }
    args = [...args, '--only', '--', ...rels]
  } else {
    const outside = await stagedOutside(root, dir)
    if (outside === null) return { ok: false, output: 'Could not check what is staged in this repository.' }
    if (outside.length) {
      const names = outside.length > 5 ? `${outside.slice(0, 5).join(', ')} and ${outside.length - 5} more` : outside.join(', ')
      const one = outside.length === 1
      return {
        ok: false,
        output:
          `Not committed: ${names} ${one ? 'is' : 'are'} staged outside this project and would go into the commit too.\n` +
          `Unstage ${one ? 'it' : 'them'} or commit ${one ? 'it' : 'them'} from ${one ? 'its' : 'their'} own project first, or select the files to commit here.`
      }
    }
    if (stageAll) {
      const r = await attempt(['add', '-A', '--', '.'], dir)
      if (!r.ok) return r
    }
  }
  // The message goes in on stdin so new lines and quotes survive as typed.
  return new Promise((resolve) => {
    const p = spawn('git', args, { cwd: root, env: ENV, windowsHide: true })
    let out = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (out += d))
    p.on('error', (e) => resolve({ ok: false, output: e.message }))
    p.on('close', (code) => resolve({ ok: code === 0, output: out.trim() }))
    p.stdin.end(message)
  })
}

/** Takes the last commit back: its changes stay, staged, and its message comes back for the box. */
export async function gitUndoCommit(dir: string): Promise<GitResult> {
  const root = await repoRoot(dir)
  if (!root) return { ok: false, output: 'Not a git repository.' }
  if (await headShared(root)) return { ok: false, output: SHARED }
  let message: string
  try {
    message = (await git(['log', '-1', '--format=%B'], root)).trim()
  } catch {
    return { ok: false, output: 'There is no commit to undo.' }
  }
  const hasParent = await git(['rev-parse', '--verify', '-q', 'HEAD^'], root).then(
    () => true,
    () => false
  )
  // The very first commit has nothing before it: the branch goes back to having no commits.
  const r = hasParent ? await attempt(['reset', '--soft', 'HEAD~1'], root) : await attempt(['update-ref', '-d', 'HEAD'], root)
  return r.ok ? { ...r, message } : r
}

const HASH = /^[0-9a-f]{7,40}$/i

/** A new commit that undoes one, for a commit that is shared already. */
export async function gitRevert(dir: string, hash: string): Promise<GitResult> {
  const root = await repoRoot(dir)
  if (!root) return { ok: false, output: 'Not a git repository.' }
  if (!HASH.test(hash)) return { ok: false, output: 'That is not a commit.' }
  const parents = (await git(['rev-list', '--parents', '-n1', hash], root).catch(() => '')).trim().split(/\s+/).length - 1
  // A merge is undone against the branch it was merged into.
  return conflicted(await attempt(['revert', '--no-edit', ...(parents > 1 ? ['-m', '1'] : []), hash], root), 'Reverting')
}

/** Gets what is new on the remote without changing any of your files. `quiet`: never ask for a sign-in. */
export async function gitFetch(dir: string, quiet = false): Promise<GitResult> {
  const root = await repoRoot(dir)
  if (!root) return { ok: false, output: 'Not a git repository.' }
  if (!(await remotesOf(root)).size) return { ok: false, output: 'This repository has no remote to fetch from.' }
  // In the background a sign-in window popping up out of nowhere would be worse than a stale count.
  return attempt(['fetch', '--prune'], root, 120000, quiet ? { GCM_INTERACTIVE: 'never' } : undefined)
}

export async function gitPush(dir: string): Promise<GitResult> {
  const c = await gitChanges(dir)
  if (!c) return { ok: false, output: 'Not a git repository.' }
  if (!c.branch) return { ok: false, output: "You aren't on a branch right now (in the middle of a rebase, or looking at an old commit), so there is nothing to push." }
  if (!c.remote) return { ok: false, output: 'This repository has no remote to push to yet. Ask Claude in a chat to publish it to GitHub.' }
  const r = c.upstream ? await attempt(['push'], c.root) : await attempt(['push', '-u', c.remote, 'HEAD'], c.root)
  if (!r.ok && /rejected|non-fast-forward|fetch first/i.test(r.output)) {
    return { ...r, diverged: true, output: `The remote has commits you don't have yet, so it turned the push down. Pull them in first, then push.\n\n${r.output}` }
  }
  return r
}

/**
 * Gets new commits from the remote. `ff` only fast-forwards and says when the two sides have both
 * moved on; then `merge` joins them with a merge commit, and `rebase` puts your commits on top.
 * Uncommitted changes are put aside for it and brought back after.
 */
export async function gitPull(dir: string, how: 'ff' | 'merge' | 'rebase' = 'ff'): Promise<GitResult> {
  const root = await repoRoot(dir)
  if (!root) return { ok: false, output: 'Not a git repository.' }
  if (how === 'ff') {
    // --no-rebase: with pull.rebase set, git refuses to pull at all while files have uncommitted
    // changes; a fast-forward needs no rebase and leaves those changes alone.
    const r = await attempt(['pull', '--ff-only', '--no-rebase'], root)
    if (!r.ok && /not possible to fast-forward|diverging|divergent/i.test(r.output)) {
      return { ok: false, diverged: true, output: "Your branch and the remote have both moved on. Merge the two, or put your commits on top of the remote's (rebase)." }
    }
    return r
  }
  const args = how === 'merge' ? ['pull', '--no-rebase', '--no-edit', '--autostash'] : ['pull', '--rebase', '--autostash']
  return conflicted(await attempt(args, root, 180000), how === 'merge' ? 'The merge' : 'The rebase')
}

/** Finishes or calls off a merge, rebase, cherry-pick or revert that stopped half way. */
export async function gitOperation(dir: string, what: 'continue' | 'abort'): Promise<GitResult> {
  const root = await repoRoot(dir)
  if (!root) return { ok: false, output: 'Not a git repository.' }
  const dirs = await gitDirsOf(root)
  const op = dirs ? await operationOf(dirs.own) : null
  if (!op) return { ok: true, output: '' }
  if (what === 'abort') return attempt([op.kind, '--abort'], root)
  const left = (await git(['diff', '--name-only', '--diff-filter=U'], root).catch(() => ''))
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  if (left.length) {
    const names = left.length > 4 ? `${left.slice(0, 4).join(', ')} and ${left.length - 4} more` : left.join(', ')
    return { ok: false, conflict: true, output: `Still in conflict: ${names}. Resolve ${left.length === 1 ? 'it' : 'them'} and stage ${left.length === 1 ? 'it' : 'them'} first.` }
  }
  // Git's own message for each step, with no editor to open for it.
  if (op.kind === 'merge') return attempt(['commit', '--no-edit'], root)
  return conflicted(await attempt([op.kind, '--continue'], root, 120000, { GIT_EDITOR: 'true' }), op.kind === 'rebase' ? 'The rebase' : 'It')
}

// ---------- Stashes ----------

export async function gitStashes(dir: string): Promise<GitStash[]> {
  const root = await repoRoot(dir)
  if (!root) return []
  try {
    const out = await git(['stash', 'list', '--format=%gd%x1f%gs%x1f%ct'], root)
    return out
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const [ref, subject, at] = l.split('\x1f')
        const m = subject.match(/^(?:WIP on|On) ([^:]+): (.*)$/)
        // "WIP on main: 1a2b3c4 Last commit's subject" is git's own name for an unnamed stash.
        const own = !!m && subject.startsWith('On ')
        return { ref, message: m ? (own ? m[2] : `Changes on ${m[1]}`) : subject, at: Number(at) * 1000, branch: m?.[1] }
      })
  } catch {
    return []
  }
}

/** Puts the project folder's changes aside, new files too, and leaves the folder as it was at the last commit. */
export async function gitStash(dir: string, message?: string): Promise<GitResult> {
  const root = await repoRoot(dir)
  if (!root) return { ok: false, output: 'Not a git repository.' }
  const name = message?.trim().slice(0, 200)
  return attempt(['stash', 'push', '--include-untracked', ...(name ? ['-m', name] : []), '--', '.'], dir)
}

export async function gitStashAct(dir: string, ref: string, act: 'apply' | 'pop' | 'drop'): Promise<GitResult> {
  const root = await repoRoot(dir)
  if (!root) return { ok: false, output: 'Not a git repository.' }
  if (!/^stash@\{\d+\}$/.test(ref)) return { ok: false, output: 'That is not a stash.' }
  return conflicted(await attempt(['stash', act, ref], root), 'Bringing the changes back')
}

// ---------- Branches ----------

export async function gitBranches(dir: string): Promise<GitBranches> {
  const root = await repoRoot(dir)
  const none: GitBranches = { current: null, local: [], remote: [] }
  if (!root) return none
  try {
    const [refs, current] = await Promise.all([
      git(['for-each-ref', '--format=%(refname)%1f%(upstream:short)%1f%(upstream:track)%1f%(committerdate:unix)', 'refs/heads', 'refs/remotes'], root),
      git(['branch', '--show-current'], root)
    ])
    const local: GitBranch[] = []
    const remote: GitBranch[] = []
    for (const line of refs.split('\n')) {
      const [ref, upstream, track, at] = line.trim().split('\x1f')
      if (!ref) continue
      if (ref.startsWith('refs/heads/')) {
        local.push({
          name: ref.slice(11),
          upstream: upstream || null,
          ahead: Number(track?.match(/ahead (\d+)/)?.[1] ?? 0),
          behind: Number(track?.match(/behind (\d+)/)?.[1] ?? 0),
          at: Number(at) * 1000
        })
      } else if (ref.startsWith('refs/remotes/') && !ref.endsWith('/HEAD')) {
        remote.push({ name: ref.slice(13), at: Number(at) * 1000 })
      }
    }
    const followed = new Set(local.map((b) => b.upstream).filter(Boolean))
    const names = new Set(local.map((b) => b.name))
    const cur = current.trim() || null
    return {
      current: cur,
      local: local.sort((a, b) => Number(b.name === cur) - Number(a.name === cur) || b.at - a.at),
      // A remote branch shows only when there is no local branch for it yet.
      remote: remote.filter((b) => !followed.has(b.name) && !names.has(b.name.slice(b.name.indexOf('/') + 1))).sort((a, b) => b.at - a.at)
    }
  } catch {
    return none
  }
}

/** Whether git takes a name as a new branch's: no spaces, no "..", and the like. */
export async function gitBranchNameOk(dir: string, name: string): Promise<boolean> {
  return git(['check-ref-format', '--branch', name], dir, 5000).then(
    () => true,
    () => false
  )
}

/**
 * Switches branch. `create` starts a new one from where you are; a remote branch ("origin/x")
 * becomes a local one that follows it. Uncommitted changes come along when git can carry them.
 */
export async function gitSwitch(dir: string, branch: string, create: boolean, track = false): Promise<GitResult> {
  const root = await repoRoot(dir)
  if (!root) return { ok: false, output: 'Not a git repository.' }
  if (branch.startsWith('-')) return { ok: false, output: 'That is not a branch name.' }
  const r = await attempt(create ? ['switch', '-c', branch] : track ? ['switch', '--track', branch] : ['switch', branch], root, 30000)
  if (!r.ok && /would be overwritten/i.test(r.output)) {
    return { ...r, output: `Your uncommitted changes would be overwritten by that branch's version of the same files. Commit them, or stash them, then switch.\n\n${r.output}` }
  }
  return r
}

export async function gitDeleteBranch(dir: string, name: string, force: boolean): Promise<GitResult> {
  const root = await repoRoot(dir)
  if (!root) return { ok: false, output: 'Not a git repository.' }
  if (name.startsWith('-')) return { ok: false, output: 'That is not a branch name.' }
  return attempt(['branch', force ? '-D' : '-d', '--', name], root)
}

/** Brings another branch's commits into the current one. */
export async function gitMerge(dir: string, branch: string): Promise<GitResult> {
  const root = await repoRoot(dir)
  if (!root) return { ok: false, output: 'Not a git repository.' }
  if (branch.startsWith('-')) return { ok: false, output: 'That is not a branch name.' }
  return conflicted(await attempt(['merge', '--no-edit', branch], root, 180000), 'The merge')
}

// ---------- History ----------

/** Commits that touched the project folder, newest first, a page at a time. */
export async function gitLog(dir: string, skip = 0, count = 40): Promise<GitLogPage> {
  const root = await repoRoot(dir)
  if (!root) return { commits: [], more: false }
  let out: string
  try {
    out = await git(['log', `--skip=${Math.max(0, Math.floor(skip))}`, `-n${count + 1}`, '--format=%H%x1f%h%x1f%s%x1f%an%x1f%at%x1f%D%x1f%P%x1f%b%x1e', '--', '.'], dir)
  } catch {
    return { commits: [], more: false }
  }
  // What isn't on the remote yet: since the upstream, or (with none) on no remote branch at all.
  const unpushed = new Set(
    (await git(['rev-list', '-n500', '@{u}..HEAD'], root).catch(() => git(['rev-list', '-n500', 'HEAD', '--not', '--remotes'], root).catch(() => '')))
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
  )
  const rows = out
    .split('\x1e')
    .map((r) => r.replace(/^\s+/, ''))
    .filter(Boolean)
  const commits = rows.slice(0, count).map((r) => {
    const [hash, short, subject, author, at, refs, parents, body] = r.split('\x1f')
    return {
      hash,
      short,
      subject,
      body: (body ?? '').trim(),
      author,
      at: Number(at) * 1000,
      refs: (refs ?? '').split(',').map((x) => x.trim()).filter(Boolean),
      merge: (parents ?? '').trim().split(/\s+/).length > 1,
      unpushed: unpushed.has(hash)
    }
  })
  return { commits, more: rows.length > count }
}

export async function gitCommitFiles(dir: string, hash: string): Promise<GitCommitFile[]> {
  const root = await repoRoot(dir)
  if (!root || !HASH.test(hash)) return []
  try {
    // A merge's files are what it brought into the branch: its change against the first parent.
    const parts = (await git(['show', '--diff-merges=first-parent', '--name-status', '-z', '--format=', hash, '--', '.'], dir)).split('\0').filter(Boolean)
    const files: GitCommitFile[] = []
    for (let i = 0; i < parts.length; i++) {
      const status = parts[i]
      if (/^[RC]/.test(status)) {
        i++ // old name
      }
      const path = parts[++i]
      if (path) files.push({ path, abs: toAbs(root, path), status: status[0] })
    }
    return files
  } catch {
    return []
  }
}

/** The longest patch sent to a phone */
const MAX_PATCH = 60_000

/**
 * One file's changes as a unified diff: uncommitted ones, or one commit's. For a phone, which has
 * no room to show two versions side by side. `abs` must be a file the caller has checked belongs.
 */
export async function gitPatch(dir: string, abs: string, commit?: string): Promise<GitPatch> {
  const root = await repoRoot(dir)
  if (!root) return { text: '', error: 'Not a git repository.' }
  if (commit && !HASH.test(commit)) return { text: '', error: 'That is not a commit.' }
  const rel = toRel(root, abs)
  let text: string
  try {
    text = commit
      ? await git(['show', '--diff-merges=first-parent', '--format=', '--no-color', commit, '--', rel], root)
      : await git(['diff', 'HEAD', '--no-color', '--', rel], root).catch(() => git(['diff', '--cached', '--no-color', '--', rel], root))
  } catch (e) {
    return { text: '', error: (e as Error).message }
  }
  if (!text.trim() && !commit) {
    // A new file git doesn't know yet: all of it is new.
    const st = await fs.stat(abs).catch(() => null)
    if (!st?.isFile()) return { text: '', error: 'There are no changes to show.' }
    if (st.size > 4 * MAX_PATCH) return { text: '', cut: true, error: 'This new file is too large to show here.' }
    const body = await fs.readFile(abs, 'utf8')
    if (body.includes('\0')) return { text: '', binary: true }
    const lines = body.replace(/\n$/, '').split('\n')
    text = `@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}`
  }
  if (/^Binary files .* differ$/m.test(text)) return { text: '', binary: true }
  // The header lines say nothing a phone needs: start at the first change.
  const at = text.indexOf('\n@@')
  if (at >= 0 && !text.startsWith('@@')) text = text.slice(at + 1)
  return text.length > MAX_PATCH ? { text: text.slice(0, MAX_PATCH), cut: true } : { text }
}

/**
 * What a commit message has to describe: the chosen files, else the staged diff, else everything
 * that changed.
 */
export async function diffForMessage(dir: string, only: string[] = []): Promise<{ text: string; files: string } | null> {
  const root = await repoRoot(dir)
  if (!root) return null
  if (only.length) {
    const rels = only.map((p) => toRel(root, p))
    const status = await git(['status', '--short', '--untracked-files=all', '--', ...rels], root).catch(() => '')
    const stat = await git(['diff', 'HEAD', '--stat', '--', ...rels], root).catch(() => '')
    const diff = await git(['diff', 'HEAD', '--', ...rels], root).catch(() => '')
    return { text: diff.length > 60000 ? `${diff.slice(0, 60000)}\n(diff cut short)` : diff, files: `${status}\n${stat}`.trim() }
  }
  const staged = await git(['diff', '--cached', '--stat', '--', '.'], dir).catch(() => '')
  const useStaged = staged.trim().length > 0
  const stat = useStaged ? staged : await git(['diff', 'HEAD', '--stat', '--', '.'], dir).catch(() => '')
  const diff = await git(useStaged ? ['diff', '--cached', '--', '.'] : ['diff', 'HEAD', '--', '.'], dir).catch(() => '')
  const status = await git(['status', '--short', '--untracked-files=all', '--', '.'], dir).catch(() => '')
  const text = diff.length > 60000 ? `${diff.slice(0, 60000)}\n(diff cut short)` : diff
  return { text, files: `${status}\n${stat}`.trim() }
}
