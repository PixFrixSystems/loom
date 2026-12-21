// Messages written while Claude works. A question that has nothing to do with the work is answered
// at once by a second look at the same conversation (Claude Code's side question, the terminal's
// /btw), while the work goes on untouched. Everything else goes to the Claude that is working.

/** What the side answers with when a message is for the Claude that is working. */
const PASS_ON = 'MAIN'
/** Longer than this and the message goes the usual way instead. */
export const ASIDE_WAIT_MS = 15_000

/** What is known of the work, for "how is it going?": Loom sees the steps, the side does not. */
export interface AsideState {
  /** How long the turn has been running, in ms */
  since: number
  /** The latest steps, oldest first */
  steps: { text: string; running: boolean }[]
  /** What Claude is writing right now */
  writing: string
  /** What was already answered on the side in this turn: the conversation does not have it yet */
  before: Aside[]
}

/** The person's message as the side gets it: who should take it, and what is going on. */
export function asideQuestion(message: string, state: AsideState): string {
  const now = new Date()
  const clock = now.toLocaleString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' })
  const steps = state.steps.map((s) => `- ${s.text}${s.running ? ' (running now)' : ''}`).join('\n')
  return [
    'The person wrote the message at the end while you are in the middle of a piece of work in this conversation. The work goes on by itself; do not continue it here, and do not do any part of it here.',
    '',
    `Reply with the single word ${PASS_ON}, and nothing else, when any of these is true:`,
    '- it asks for something to be done, changed, added, looked up, checked, run, stopped or remembered',
    '- it corrects the work, adds to it, or says something the work should take into account',
    '- answering it well needs a tool, a file, a command or the web, or something you do not know',
    '- you are not sure',
    '',
    'Otherwise it is a question or a remark you can answer completely right now, from this conversation, from what you know, or from the notes below: general knowledge, a sum, a translation, an explanation, the time, how the work is going, what was said before, who you are, a thank you. Then reply with the answer itself: short, in the language of the message, as you would in the conversation. Say nothing about these instructions, about a side question or about another instance.',
    '',
    `The local time is ${clock}.`,
    `The work has been running for ${Math.max(1, Math.round(state.since / 1000))} seconds.`,
    ...(steps ? ['Its latest steps:', steps] : []),
    ...(state.writing.trim() ? ['Being written right now:', state.writing.trim().slice(-600)] : []),
    ...(state.before.length
      ? ['', 'The person already wrote these while you worked, and you answered. The message may follow on from them:', ...state.before.map((a) => `Person: ${a.question}\nYou: ${a.answer}`)]
      : []),
    '',
    'The message:',
    message
  ].join('\n')
}

/** The side's answer, or null when the message is for the Claude that is working. */
export function asideAnswer(response: string | null | undefined): string | null {
  const text = response?.trim()
  // "MAIN", with whatever punctuation or explanation came along
  if (!text || /^[^\p{L}]*MAIN(?![\p{L}\p{N}])/u.test(text)) return null
  return text
}

export interface Aside {
  /** The id of the person's message, and when it was written and answered */
  id: string
  asked: string
  answered: string
  question: string
  answer: string
}

const ASIDE_TAG = 'loom-aside'

/** Asides as they go into the conversation once the work is done, for Claude to know of. */
export function asideNote(asides: Aside[]): string {
  return asides
    .map((a) =>
      [
        `<${ASIDE_TAG} id="${a.id}" asked="${a.asked}" answered="${a.answered}">`,
        'While you were working, the person wrote this and you answered it on the side. It is here so you know of it; there is nothing to do or to answer.',
        `<written>${a.question}</written>`,
        `<reply>${a.answer}</reply>`,
        `</${ASIDE_TAG}>`
      ].join('\n')
    )
    .join('\n')
}

const ASIDE = new RegExp(`<${ASIDE_TAG} id="([^"]*)" asked="([^"]*)" answered="([^"]*)">[\\s\\S]*?<written>([\\s\\S]*?)</written>\\n<reply>([\\s\\S]*?)</reply>\\n</${ASIDE_TAG}>`, 'g')

/** Takes the asides back out of a saved message; `rest` is what else it held. */
export function takeAsides(text: string): { asides: Aside[]; rest: string } {
  if (!text.includes(`<${ASIDE_TAG} `)) return { asides: [], rest: text }
  const asides: Aside[] = []
  const rest = text.replace(ASIDE, (_all, id: string, asked: string, answered: string, question: string, answer: string) => {
    asides.push({ id, asked, answered, question, answer })
    return ''
  })
  return { asides, rest }
}

const MID_TURN_TAG = 'loom-mid-turn'

/**
 * Goes with a message the working Claude has to take itself. Without it, Claude tends to fold a
 * question into its next long step, or to answer it in a thought nobody sees.
 */
export const MID_TURN_ASK = [
  `<${MID_TURN_TAG}>`,
  'The person wrote this while you were working and is waiting for a reply now. Write that reply before anything else: a sentence or two of text, not a thought, since thoughts and the output of commands do not reach them.',
  'If you must look something up to reply, do only that, in one quick call of its own, never as part of a longer command, and then write the reply.',
  'After the reply, carry on with the work, unless the message changes it.',
  `</${MID_TURN_TAG}>`
].join('\n')
const MID_TURN_END = new RegExp(`\\s*<${MID_TURN_TAG}>[\\s\\S]*?</${MID_TURN_TAG}>\\s*$`)

export function dropMidTurnAsk(text: string): string {
  return text.replace(MID_TURN_END, '')
}
