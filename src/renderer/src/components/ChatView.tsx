import { ArrowDown, ChevronDown, ChevronUp, FolderOpen, LoaderCircle, SquareTerminal, Users } from 'lucide-react'
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { AgentTask, ChatItem, ChatTab } from '@shared/types'
import { normPath, relPath, shortPath } from '../lib/paths'
import { EMPTY_CHAT, modelName, POPOUT_TAB, teamRole, useLive, useStore } from '../store'
import { AgentsButton, AgentTasks } from './AgentTasks'
import { ChatItemView, ChatTabContext, folds, LiveThinking, PictureFold, rise, StepFold, timelineClass, TurnFold, useArrivals } from './ChatItems'
import { Composer, composers } from './Composer'
import { Markdown } from './Markdown'
import { PermissionCard } from './PermissionCard'
import { ProjectMark } from './ProjectMark'
import { RunControl } from './Servers'
import { MemberMark } from './TeamSettings'

interface Row {
  item: ChatItem
  time: string | null
}

/**
 * The quiet timeline: steps in a row become one line, then one for the pictures Claude looked at
 * among them, then the steps still running. A step on its own keeps its own line, which is just as
 * short and says more.
 */
function foldRows(rows: Row[]): (Row | Row[])[] {
  const out: (Row | Row[])[] = []
  let run: Row[] = []
  const flush = (): void => {
    const live = run.filter((r) => r.item.kind === 'tool' && r.item.status === 'running')
    const seen = run.filter((r) => hasPictures(r.item))
    let over = run.filter((r) => !live.includes(r) && !seen.includes(r))
    // Thoughts between two pictures say nothing by themselves.
    if (seen.length && over.every((r) => r.item.kind === 'thinking')) over = []
    if (over.length > 1) out.push(over)
    else out.push(...over)
    if (seen.length) out.push(seen)
    out.push(...live)
    run = []
  }
  for (const row of rows) {
    if (folds(row.item)) run.push(row)
    else {
      flush()
      out.push(row)
    }
  }
  flush()
  return out
}

/** A finished turn in the quiet timeline: one line for the work, and what stays in sight under it. */
interface Turn {
  done: Extract<ChatItem, { kind: 'done' }>
  /** Everything of the turn but the message that started it, in order: shown when the line is opened */
  all: Row[]
  /** Your messages, the replies to them, what went wrong, and the answer the turn ended with */
  kept: Row[]
}

/** The quiet timeline: turns that are over fold into one line each, and the steps of the one still running as they go. */
function quietLines(rows: Row[]): (Row | Row[] | Turn)[] {
  const out: (Row | Row[] | Turn)[] = []
  let turn: Row[] = []
  for (const row of rows) {
    if (row.item.kind !== 'done') {
      turn.push(row)
      continue
    }
    const first = turn.findIndex((r) => r.item.kind !== 'user')
    const all = first < 0 ? [] : turn.slice(first)
    const says = (r: Row | undefined): boolean => r?.item.kind === 'assistant' && !r.item.aside
    const last = all.findLastIndex(says)
    let asked = false
    const kept = all.filter((r, i) => {
      if (r.item.kind === 'user') {
        asked = true
        return true
      }
      if (r.item.kind === 'assistant' && r.item.aside) {
        asked = false
        return true
      }
      if (r.item.kind === 'note') return r.item.tone === 'error'
      if (!says(r)) return false
      const reply = asked
      asked = false
      // The answer can come in more than one part.
      return reply || all.slice(i, last + 1).every(says)
    })
    if (kept.length < all.length) {
      out.push(...turn.slice(0, first), { done: row.item, all, kept })
    } else out.push(...turn, row)
    turn = []
  }
  out.push(...foldRows(turn))
  return out
}

const hasPictures = (item: ChatItem): boolean => item.kind === 'tool' && !!item.images?.length

const PAGE = 200
/** The pinned band's height: a message of yours ending above this line is out of view, under the band. */
const PIN_COVER = 42
/** Within this of the conversation's end, the view counts as at the end: about two lines. */
const AT_END = 48
/** How long a push down with the wheel or a key goes on scrolling (the browser eases it), in ms. */
const PUSH_LASTS = 800

const CLOCK = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' })
const DAY = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
/** A step's exact time: seconds matter when a minute holds a dozen steps. Other days add the date. */
const STEP_TODAY = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' })
const STEP_DAY = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' })
const STEP_YEAR = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' })

/**
 * Text that changes many times a second, passed on at most every `ms`. A long reply being written
 * is drawn a few times a second instead of on every word.
 */
function useThrottled(value: string, ms: number): string {
  const [shown, setShown] = useState(value)
  const last = useRef(0)
  useEffect(() => {
    const wait = last.current + ms - Date.now()
    if (wait <= 0 || !value) {
      last.current = Date.now()
      setShown(value)
      return
    }
    const t = setTimeout(() => {
      last.current = Date.now()
      setShown(value)
    }, wait)
    return () => clearTimeout(t)
  }, [value, ms])
  return value ? shown : ''
}

function clock(ts?: string): string | null {
  if (!ts) return null
  const d = new Date(ts)
  return Number.isNaN(d.getTime()) ? null : CLOCK.format(d)
}

function stepClock(ts?: string): string | null {
  if (!ts) return null
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return null
  const now = new Date()
  if (d.toDateString() === now.toDateString()) return STEP_TODAY.format(d)
  return (d.getFullYear() === now.getFullYear() ? STEP_DAY : STEP_YEAR).format(d)
}

/** When a message was sent: the time today, the date and time before that. */
function sentAt(ts?: string): string | null {
  if (!ts) return null
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return null
  return (d.toDateString() === new Date().toDateString() ? CLOCK : DAY).format(d)
}

interface Pinned {
  id: string
  /** Its place among your messages on show, and how many there are */
  index: number
  count: number
}

/**
 * Your message for the part of the conversation on screen, pinned at the top once it has scrolled
 * away: you always see what you asked, even coming back to a chat days later at its bottom.
 * Clicking it goes back to the message; the arrows step to the one before or after.
 */
function PinnedPrompt({ text, images, ts, pinned, onReveal, onStep }: { text: string; images: number; ts?: string; pinned: Pinned; onReveal: () => void; onStep: (dir: -1 | 1) => void }): ReactNode {
  const words = text.replace(/\s+/g, ' ').trim() || (images === 1 ? 'An image' : `${images} images`)
  const when = sentAt(ts)
  return (
    <div className="pinned-slot">
      <div className="pinned-prompt">
        <div className="pinned-row">
          <button className="pinned-text" title={text.length > 600 ? `${text.slice(0, 600)}…` : text || 'Show this message'} onClick={onReveal}>
            <span>{words}</span>
          </button>
          {/* Last in the row, at the column's edge: the arrows stay put whatever the message's length. */}
          <div className="pinned-nav">
            {when ? <span className="pinned-when">{when}</span> : null}
            <button className="icon-btn small" title="Your message before this one" aria-label="Your message before this one" disabled={pinned.index === 0} onClick={() => onStep(-1)}>
              <ChevronUp />
            </button>
            <button className="icon-btn small" title="Your next message" aria-label="Your next message" disabled={pinned.index >= pinned.count - 1} onClick={() => onStep(1)}>
              <ChevronDown />
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

/** When a step happened, shown after the pointer has rested on it for a moment. */
function HoverTime({ ts }: { ts?: string }): ReactNode {
  const label = stepClock(ts)
  return label ? (
    <time className="step-clock" dateTime={ts}>
      {label}
    </time>
  ) : null
}

/** Claude is working: the row's dot on the timeline pulses violet, as it does while Claude thinks. */
function Working({ since, what = 'Claude is working' }: { since?: number; what?: string }): ReactNode {
  const [, tick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [])
  const secs = since ? Math.max(0, Math.floor((Date.now() - since) / 1000)) : 0
  const label = secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${secs % 60}s`
  return (
    <div className="working" role="status">
      <span>{what}</span>
      <span className="working-time">{label}</span>
    </div>
  )
}

/**
 * In place of the message box, in a chat a teammate writes in: who that is, and the two ways to
 * carry on from it. Continue here asks them to pass the chat on, so Claude works on this PC.
 */
function FollowBar({ tabId, sessionId, writer, online }: { tabId: string; sessionId: string | null; writer: string; online: boolean }): ReactNode {
  const s = useStore.getState()
  // What they have typed and not sent yet, as their message box has it.
  const typing = useStore((st) => (sessionId && online ? st.teamTyping[sessionId] : undefined))
  const draft = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    // A long message keeps its newest lines in view.
    if (draft.current) draft.current.scrollTop = draft.current.scrollHeight
  }, [typing])
  return (
    <div className="follow">
      {typing ? (
        <div className="follow-draft">
          <span className="follow-draft-who">
            <MemberMark name={writer} online /> {writer} is typing
          </span>
          <p ref={draft} className="follow-draft-text selectable">
            {typing}
          </p>
        </div>
      ) : null}
      <div className="follow-bar" role="status">
        <MemberMark name={writer} online={online} />
        <div className="follow-text">
          <span className="follow-who">{online ? `${writer} is writing in this chat` : `${writer} is offline`}</span>
          <span className="follow-note">
            {online ? 'You see it as it happens. Continue here to have Claude work in it on this PC.' : 'This is the copy on this PC. Take a copy to carry on from it yourself.'}
          </span>
        </div>
        <button className="btn" onClick={() => void s.copyTeamChat(tabId)}>
          Take a copy
        </button>
        <button className="btn primary" disabled={!online} title={online ? undefined : `${writer} has to be online to pass the chat on`} onClick={() => void s.takeOverChat(tabId)}>
          Continue here
        </button>
      </div>
    </div>
  )
}

export function ChatView({ tab, active, visible: shown = active }: { tab: ChatTab; active: boolean; visible?: boolean }): ReactNode {
  const s = useStore.getState()
  const team = useStore((st) => st.team)
  const teamKey = useStore((st) => (tab.projectId ? st.teamKeys[tab.projectId] : null))
  // A chat of a team: this PC writes in it, or follows the teammate who does.
  const role = teamRole(team, tab.sessionId)
  const following = !!role && !role.mine
  // Mine, in a project a team shares, and not kept private: teammates can open it.
  const sharedWith = !following && tab.sessionId && teamKey && !team?.private.includes(tab.sessionId) ? team?.teams.find((t) => t.projects.includes(teamKey)) : undefined
  const chat = useStore((st) => st.chats[tab.id]) ?? EMPTY_CHAT
  const project = useStore((st) => st.projects.find((p) => p.id === tab.projectId))
  const knownModels = useStore((st) => st.knownModels)
  const homeDir = useStore((st) => st.info?.homeDir)
  const quiet = useStore((st) => st.settings.timeline === 'quiet')
  const rawPartial = useLive((l) => l.partial[tab.id] ?? '')
  const thinking = useLive((l) => l.thinking[tab.id] ?? null)
  const partial = useThrottled(rawPartial, rawPartial.length < 3000 ? 50 : rawPartial.length < 15000 ? 150 : 300)
  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const [atBottom, setAtBottom] = useState(true)
  const [limit, setLimit] = useState(PAGE)
  const [focusKey, setFocusKey] = useState(0)
  /** The scroll height before "Show earlier messages", to keep your place after they're added above. */
  const grownFrom = useRef<number | null>(null)
  /** When you last pushed the view down yourself: with the wheel, the keys, or by dragging (`dragging`) */
  const pushedDown = useRef(0)
  const dragging = useRef(false)
  const root = useRef<HTMLDivElement>(null)
  const [dragFiles, setDragFiles] = useState(false)
  const [pinned, setPinned] = useState<Pinned | null>(null)
  const pinFrame = useRef(0)

  // Which of your messages the part on screen belongs to: the last one starting above the top. It
  // is pinned while it is out of view, and not while you can see it.
  const findPinned = (): void => {
    cancelAnimationFrame(pinFrame.current)
    pinFrame.current = requestAnimationFrame(() => {
      const el = scroller.current
      if (!el) return
      const line = el.getBoundingClientRect().top + PIN_COVER
      const prompts = el.querySelectorAll<HTMLElement>('[data-prompt]')
      let index = -1
      for (let i = 0; i < prompts.length && prompts[i].getBoundingClientRect().top < line; i++) index = i
      const away = index >= 0 && prompts[index].getBoundingClientRect().bottom <= line
      const next = away ? { id: prompts[index].dataset.prompt!, index, count: prompts.length } : null
      setPinned((p) => (p?.id === next?.id && p?.index === next?.index && p?.count === next?.count ? p : next))
    })
  }
  useEffect(() => () => cancelAnimationFrame(pinFrame.current), [])

  // Typing anywhere in the chat you're working in writes in its message box, and Esc stops
  // Claude, wherever the keyboard is in it: after a click in the conversation, say.
  useEffect(() => {
    if (!active) return
    let downInside = false
    const onDown = (e: PointerEvent): void => {
      downInside = !!root.current?.contains(e.target as Node)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.isComposing) return
      const el = document.activeElement as HTMLElement | null
      const loose = !el || el === document.body
      if (!(loose ? downInside : root.current?.contains(el))) return
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return
      if (document.querySelector('.confirm-backdrop, .menu, [role="dialog"]')) return
      if (e.key === 'Escape') {
        const status = useStore.getState().chat(tab.id).status
        if (status === 'running' || status === 'starting') {
          e.preventDefault()
          useStore.getState().interrupt(tab.id)
        }
        return
      }
      // The keys that scroll the conversation say which way you are taking it.
      if (['PageUp', 'ArrowUp', 'Home'].includes(e.key)) {
        stick.current = false
        pushedDown.current = 0
      } else if (['PageDown', 'ArrowDown', 'End', ' '].includes(e.key)) {
        pushedDown.current = Date.now()
        const sc = scroller.current
        if (sc && sc.scrollHeight - sc.scrollTop - sc.clientHeight < AT_END) stick.current = true
      }
      // A character (AltGr ones too), not a shortcut. Space keeps scrolling the conversation.
      const typed = e.key.length === 1 && e.key !== ' ' && ((!e.ctrlKey && !e.metaKey && !e.altKey) || e.getModifierState('AltGraph'))
      // Focusing the box before the key lands sends the character there.
      if (typed) composers.get(tab.id)?.focus()
    }
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [active, tab.id])

  useEffect(() => {
    if (shown && tab.sessionId && chat.historyState === 'none') void s.loadHistory(tab.id)
  }, [shown, tab.sessionId])

  // Focus the message box when this chat becomes the one you're working in, unless a click inside it did that.
  useEffect(() => {
    if (active && !useStore.getState().pointerFocus) setFocusKey((k) => k + 1)
  }, [active])

  const busy = chat.status === 'running' || chat.status === 'starting'
  const visible = useMemo(() => (chat.items.length > limit ? chat.items.slice(-limit) : chat.items), [chat.items, limit])
  const hidden = chat.items.length - visible.length
  const arrived = useArrivals(visible, shown)
  // The time sits over each of your messages, and over Claude's text when the minute has moved on.
  const rows = useMemo(() => {
    let last: string | null = null
    return visible.map((item) => {
      let time: string | null = null
      if (item.kind === 'user' || item.kind === 'assistant') {
        const t = clock(item.ts)
        if (t && (item.kind === 'user' || t !== last)) time = t
        if (t) last = t
      }
      return { item, time }
    })
  }, [visible])

  // Messages you sent while Claude was mid-thought or mid-reply show under what is being written:
  // above it they would be out of sight behind a long thought until it ended.
  const lateIds = (thinking || partial) && chat.late?.length ? chat.late : null
  const lateRows = lateIds ? rows.filter((r) => lateIds.includes(r.item.id)) : []
  const mainRows = lateRows.length ? rows.filter((r) => !lateRows.includes(r)) : rows
  const lines = useMemo(() => (quiet ? quietLines(mainRows) : mainRows), [quiet, mainRows])
  // A turn that ends while you are reading further up stays open: folding it would pull the text
  // from under your eyes.
  const lastDone = chat.items.findLast((i) => i.kind === 'done')?.id
  const seenDone = useRef(lastDone)
  const leftOpen = useRef(new Set<string>())
  if (lastDone !== seenDone.current) {
    seenDone.current = lastDone
    if (lastDone && !stick.current) leftOpen.current.add(lastDone)
  }
  /** The folded runs you opened, by their first step, and the turns, by how they ended */
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => new Set())
  const toggleFold = (id: string): void =>
    setUnfolded((was) => {
      const next = new Set(was)
      if (!next.delete(id)) next.add(id)
      return next
    })

  // Agents and background tasks sit in the timeline where they started, after the step that was
  // the latest then, and scroll away with it like any other step. The header's Agents button and
  // the status bar keep saying they run. '' holds the ones that started before the steps on show.
  const agentsAfter = useMemo(() => {
    const at = new Map<string, AgentTask[]>()
    for (const task of chat.tasks) {
      let anchor = ''
      for (const { item } of rows) {
        // A second's grace: the step that started it can be stamped a moment after the task itself.
        if (item.ts && Date.parse(item.ts) <= task.startedAt + 1000) anchor = item.id
      }
      at.set(anchor, [...(at.get(anchor) ?? []), task])
    }
    return at
  }, [chat.tasks, rows])
  const agentsRow = (tasks: AgentTask[] | undefined): ReactNode =>
    tasks?.length ? (
      <div ref={rise} className="tl tl-run tl-agents">
        <AgentTasks tabId={tab.id} tasks={tasks} />
      </div>
    ) : null

  const stepLine = ({ item, time }: Row): ReactNode => (
    <Fragment key={item.id}>
      {item.kind === 'user' ? (
        <div ref={arrived.has(item.id) ? rise : undefined} className="turn-user" data-prompt={item.id}>
          {time ? <div className="turn-time">{time}</div> : null}
          <ChatItemView item={item} cwd={tab.cwd} />
        </div>
      ) : item.kind === 'done' ? (
        <div ref={arrived.has(item.id) ? rise : undefined} className="turn-end">
          <ChatItemView item={item} cwd={tab.cwd} />
          <HoverTime ts={item.ts} />
        </div>
      ) : (
        <div ref={arrived.has(item.id) ? rise : undefined} className={`tl ${timelineClass(item)}${time ? ' has-time' : ''}`}>
          {time ? <div className="turn-time">{time}</div> : null}
          <ChatItemView item={item} cwd={tab.cwd} />
          <HoverTime ts={item.ts} />
        </div>
      )}
      {agentsRow(agentsAfter.get(item.id))}
    </Fragment>
  )
  const foldLine = (run: Row[]): ReactNode => {
    const id = run[0].item.id
    if (hasPictures(run[0].item)) {
      return (
        <Fragment key={id}>
          <div className="tl tl-tool tl-fold">
            <PictureFold items={run.map((r) => r.item)} />
            <HoverTime ts={run[run.length - 1].item.ts} />
          </div>
          {agentsRow(run.flatMap((r) => agentsAfter.get(r.item.id) ?? []))}
        </Fragment>
      )
    }
    const open = unfolded.has(id)
    return (
      <Fragment key={id}>
        <div className="tl tl-tool tl-fold">
          <StepFold
            items={run.map((r) => r.item)}
            open={open}
            onToggle={() => toggleFold(id)}
          />
          <HoverTime ts={run[run.length - 1].item.ts} />
        </div>
        {open ? run.map(stepLine) : agentsRow(run.flatMap((r) => agentsAfter.get(r.item.id) ?? []))}
      </Fragment>
    )
  }

  const turnLine = ({ done, all, kept }: Turn): ReactNode => {
    const open = unfolded.has(done.id) !== leftOpen.current.has(done.id)
    return (
      <Fragment key={done.id}>
        <div className="tl tl-tool tl-fold tl-turn">
          <TurnFold done={done} open={open} onToggle={() => toggleFold(done.id)} />
          <HoverTime ts={done.ts} />
        </div>
        {open ? (
          foldRows(all).map((line) => (Array.isArray(line) ? foldLine(line) : stepLine(line)))
        ) : (
          <>
            {/* Agents still running from a folded step */}
            {agentsRow(all.filter((r) => !kept.includes(r)).flatMap((r) => agentsAfter.get(r.item.id) ?? []))}
            {kept.map(stepLine)}
          </>
        )}
        {agentsRow(agentsAfter.get(done.id))}
      </Fragment>
    )
  }

  // Your own message just went in: show it and what comes next, wherever you had scrolled to.
  const lastItem = chat.items[chat.items.length - 1]
  useLayoutEffect(() => {
    if (lastItem?.kind === 'user') stick.current = true
  }, [lastItem?.id])

  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    if (grownFrom.current !== null) {
      // Earlier messages went in above: stay on what you were reading.
      el.scrollTop += el.scrollHeight - grownFrom.current
      grownFrom.current = null
      return
    }
    if (stick.current) el.scrollTop = el.scrollHeight
  }, [chat.items, partial, thinking, chat.permissions.length, chat.tasks.length, busy, chat.activity, shown, limit])

  // What is on screen changes with the content as well as with scrolling.
  useEffect(() => {
    if (shown) findPinned()
  }, [chat.items, shown, limit, partial])

  // Scrolling up lets go of the bottom at once, before the next words pull the view back down.
  // It also ends a push down made a moment before: the first steps up are still near the end.
  const letGo = (): void => {
    stick.current = false
    pushedDown.current = 0
  }
  /** How far the view is from the end of the conversation */
  const below = (): number => {
    const el = scroller.current
    return el ? el.scrollHeight - el.scrollTop - el.clientHeight : 0
  }
  /**
   * You pushed the view down: with the wheel, a key, or the scrollbar. Reaching the end that way
   * follows new output again. Already at the end, a push scrolls nothing and so no scroll is
   * heard: it counts all the same.
   */
  const pushDown = (): void => {
    pushedDown.current = Date.now()
    if (below() < AT_END) stick.current = true
  }
  /** A press in the conversation that may drag it: the scrollbar, or a selection pulled past the edge. */
  const startDrag = (): void => {
    dragging.current = true
    const end = (e: PointerEvent): void => {
      // The release of a scrollbar is not always reported: a move with no button down says the same.
      if (e.type === 'pointermove' && e.buttons !== 0) return
      dragging.current = false
      window.removeEventListener('pointerup', end, true)
      window.removeEventListener('pointercancel', end, true)
      window.removeEventListener('pointermove', end, true)
    }
    window.addEventListener('pointerup', end, true)
    window.addEventListener('pointercancel', end, true)
    window.addEventListener('pointermove', end, true)
  }
  const onScroll = (): void => {
    const el = scroller.current
    if (!el) return
    const left = el.scrollHeight - el.scrollTop - el.clientHeight
    // Reaching the end yourself follows new output again. Ending up there because the chat got
    // shorter (a finished reply taking the place of the one being written) is not you scrolling
    // down, so it is what you did that counts, not where the view is. While the scrollbar is
    // held, the view follows for as long as it is at the end, and lets go when dragged off it.
    if (dragging.current) stick.current = left < AT_END
    else if (left < AT_END && Date.now() - pushedDown.current < PUSH_LASTS) stick.current = true
    const near = left < 80
    if (near !== atBottom) setAtBottom(near)
    findPinned()
  }

  const promptEl = (index: number): HTMLElement | undefined => scroller.current?.querySelectorAll<HTMLElement>('[data-prompt]')[index]
  /** Back to the pinned message itself, lit for a moment so the eye finds it. */
  const revealPrompt = (): void => {
    const el = scroller.current
    const target = pinned ? promptEl(pinned.index) : undefined
    if (!el || !target) return
    letGo()
    el.scrollTo({ top: el.scrollTop + target.getBoundingClientRect().top - el.getBoundingClientRect().top - 12, behavior: 'smooth' })
    const bubble = target.querySelector('.bubble')
    bubble?.classList.remove('flash')
    void (bubble as HTMLElement | null)?.offsetWidth
    bubble?.classList.add('flash')
  }
  /**
   * To the message before or after: scrolled to just past it, so what Claude did next starts below
   * the band and the message itself is the one pinned. The arrows can be pressed again and again.
   */
  const stepPrompt = (dir: -1 | 1): void => {
    const el = scroller.current
    const target = pinned ? promptEl(pinned.index + dir) : undefined
    if (!el || !target) return
    letGo()
    // The message ends right under the band's lower edge, hidden by it, and the answer follows.
    const top = el.getBoundingClientRect().top
    const band = el.querySelector('.pinned-prompt')?.getBoundingClientRect().bottom ?? top + PIN_COVER
    el.scrollTo({ top: el.scrollTop + target.getBoundingClientRect().bottom - band + 1, behavior: 'smooth' })
  }
  const pinnedItem = pinned ? chat.items.find((i) => i.id === pinned.id) : undefined

  const where = project
    ? normPath(tab.cwd) === normPath(project.path)
      ? ''
      : relPath(tab.cwd, project.path)
    : shortPath(tab.cwd, homeDir)
  const empty = !chat.items.length && !busy && chat.historyState !== 'loading'

  return (
    <div
      ref={root}
      className={`chat${dragFiles ? ' drag-files' : ''}${quiet ? ' is-quiet' : ''}`}
      // Files dropped on the message box go into the message: images attach, others are mentioned.
      // Dropped anywhere else on the chat, images still attach (a screenshot is for Claude) and
      // other files open in tabs, as they do everywhere in Loom.
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files') || chat.moving) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        if (!dragFiles) setDragFiles(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragFiles(false)
      }}
      onDrop={(e) => {
        setDragFiles(false)
        if (!e.dataTransfer.files.length || chat.moving) return
        e.preventDefault()
        // Handled here: the window's own drop handling leaves it alone.
        e.stopPropagation()
        useStore.setState({ fileDrag: false })
        const files = [...e.dataTransfer.files]
        const onBox = !!(e.target as HTMLElement).closest('.chat-foot')
        const forMessage = onBox ? files : files.filter((f) => f.type.startsWith('image/'))
        const toOpen = onBox ? [] : files.filter((f) => !f.type.startsWith('image/'))
        if (forMessage.length) composers.get(tab.id)?.addFiles(forMessage)
        if (toOpen.length) void useStore.getState().openPaths(toOpen.map((f) => window.loom.pathForFile(f)), { x: e.clientX, y: e.clientY })
      }}
    >
      <div className="chat-head thread" data-color={project?.color}>
        <ProjectMark project={project} />
        <span className="chat-head-project" title={tab.cwd}>
          {project?.name ?? 'No project'}
        </span>
        <span className="chat-head-title" title={tab.title}>
          {tab.title}
        </span>
        {where ? <span className="chat-head-path">{where}</span> : null}
        {following ? (
          <span className="chat-head-team" title={`A chat of ${role.team.name}. ${role.writerName} writes in it.`}>
            <Users /> {role.writerName}
          </span>
        ) : sharedWith ? (
          <span className="chat-head-team" title={`${sharedWith.name} can open this chat. To keep it to yourself, right-click it in the sidebar and choose Keep private from the team.`}>
            <Users /> {sharedWith.name}
          </span>
        ) : null}
        <span className="chat-head-spacer" />
        {chat.activeModel ? <span className="chat-head-meta">{modelName(chat.activeModel, knownModels)}</span> : null}
        <AgentsButton tabId={tab.id} tasks={chat.tasks} />
        <RunControl projectId={tab.projectId} />
        <button className="icon-btn chat-head-tool" title="Open a terminal here" onClick={() => s.newTerminal(tab.projectId)}>
          <SquareTerminal />
        </button>
        {/* A chat in a window of its own has no side panel to show files in. */}
        {!POPOUT_TAB ? (
          <button className="icon-btn chat-head-tool" title="Show files" onClick={() => s.set({ rightPanelOpen: true, rightPanelView: 'files' })}>
            <FolderOpen />
          </button>
        ) : null}
      </div>

      <div
        className="chat-scroll"
        ref={scroller}
        onScroll={onScroll}
        onWheel={(e) => (e.deltaY < 0 ? letGo() : e.deltaY > 0 ? pushDown() : undefined)}
        onPointerDown={(e) => {
          startDrag()
          if (e.target === e.currentTarget) letGo()
        }}
        // A finger on a touch screen: the view goes on gliding for a moment after it lifts.
        onTouchMove={() => (pushedDown.current = Date.now())}
        onTouchEnd={() => (pushedDown.current = Date.now())}
      >
        {pinned && pinnedItem?.kind === 'user' ? (
          <PinnedPrompt text={pinnedItem.text} images={pinnedItem.images ?? 0} ts={pinnedItem.ts} pinned={pinned} onReveal={revealPrompt} onStep={stepPrompt} />
        ) : null}
        <ChatTabContext.Provider value={tab.id}>
          <div className="chat-column">
            {chat.historyState === 'loading' ? (
              <div className="history-loading">
                <LoaderCircle className="spin" /> Loading the conversation
              </div>
            ) : null}
            {chat.historyState === 'error' ? <div className="note tone-error"><div className="note-line">This conversation could not be loaded. {chat.error}</div></div> : null}
            {chat.historyState === 'loaded' && chat.historyTotal > chat.items.length && hidden === 0 ? (
              <p className="history-cut">
                This chat is long: it shows its last {chat.items.length.toLocaleString()} of {chat.historyTotal.toLocaleString()} steps. The rest stays in its history file.
              </p>
            ) : null}
            {hidden > 0 ? (
              <button
                className="load-earlier"
                onClick={() => {
                  grownFrom.current = scroller.current?.scrollHeight ?? null
                  setLimit((l) => l + PAGE)
                }}
              >
                Show earlier messages ({hidden.toLocaleString()})
              </button>
            ) : null}
            {empty ? (
              <div className="chat-empty">
                <h2>{project ? `New chat in ${project.name}` : 'New chat'}</h2>
                <p className="chat-empty-path">{tab.cwd}</p>
                <p>
                  Ask for anything in this folder: fix a bug, explain some code, start the dev server, or commit and push your work. Claude
                  asks before it changes files, unless you pick another mode below.
                </p>
              </div>
            ) : null}
            {agentsRow(agentsAfter.get(''))}
            {lines.map((line) => (Array.isArray(line) ? foldLine(line) : 'done' in line ? turnLine(line) : stepLine(line)))}
            {/* The live rows rise in as they appear; the finished step that replaces one does not. */}
            {thinking ? (
              <div ref={rise} className="tl tl-think tl-live">
                <LiveThinking text={thinking.text} since={thinking.since} />
              </div>
            ) : null}
            {partial ? (
              <div ref={rise} className="tl tl-text">
                <div className="msg-assistant streaming">
                  <Markdown text={partial} cwd={tab.cwd} streaming />
                </div>
              </div>
            ) : null}
            {lateRows.map(stepLine)}
            {(busy || chat.activity === 'compacting') && !partial && !thinking && !chat.permissions.length ? (
              <div ref={rise} className="tl tl-live tl-working">
                <Working since={chat.startedAt} what={chat.activity === 'compacting' ? 'Compacting the conversation' : undefined} />
              </div>
            ) : null}
            {chat.status === 'error' && chat.error && !chat.items.some((i) => i.kind === 'note' && i.tone === 'error') ? (
              <div className="note tone-error">
                <div className="note-line selectable">{chat.error}</div>
              </div>
            ) : null}
            {chat.permissions.map((p) => (
              <div key={p.requestId} ref={rise} className="tl tl-wait">
                <PermissionCard tabId={tab.id} req={p} cwd={tab.cwd} />
              </div>
            ))}
          </div>
        </ChatTabContext.Provider>
      </div>

      <div className="chat-foot">
        {!atBottom ? (
          <button
            className="jump-latest"
            onClick={() => {
              stick.current = true
              scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' })
            }}
          >
            <ArrowDown /> Latest
          </button>
        ) : null}
        {following ? <FollowBar tabId={tab.id} sessionId={tab.sessionId} writer={role.writerName} online={role.online} /> : <Composer tab={tab} focusKey={focusKey} />}
      </div>
    </div>
  )
}
