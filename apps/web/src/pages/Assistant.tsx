import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { Link, useLocation, useSearchParams } from 'react-router'
import { AiPausedNotice } from '../components/AiPausedNotice.tsx'
import Markdown from '../components/Markdown.tsx'
import { AGENT_TRANSCRIPT_URL } from '../config.ts'
import { ApiError } from '../services/api.ts'
import { confirmAction, streamChat, type ChatStreamEvent, type ChatToolCall, type ChatTurn, type PendingAction } from '../services/agent.ts'
import { useAiPaused } from '../store/aiStatusStore.ts'
import { useApplicationsStore } from '../store/applicationsStore.ts'
import { useAuthStore } from '../store/authStore.ts'
import { loadConversation, saveConversation } from '../utils/assistantConversation.ts'
import { loginPath } from '../utils/auth.ts'
import styles from './Assistant.module.css'

const TOOL_LABELS: Record<string, string> = {
  search_jobs: 'Searched jobs',
  get_job: 'Read a posting',
  score_fit: 'Scored the fit',
  list_applications: 'Read your applications',
  get_my_profile: 'Read your profile',
  save_application: 'Asked to save an application'
}

// While the tool runs (#235)
const RUNNING_LABELS: Record<string, string> = {
  search_jobs: 'Searching jobs…',
  get_job: 'Reading a posting…',
  score_fit: 'Scoring the fit…',
  list_applications: 'Reading your applications…',
  get_my_profile: 'Reading your profile…',
  save_application: 'Preparing a save…'
}

const EXAMPLES = [
  'Find remote TypeScript jobs for a mid-level developer',
  'Which of my saved applications are still open?',
  'Compare how well the newest React jobs fit my profile'
]

// "technology: python, workplace: remote"
const describeArguments = (args: ChatToolCall['arguments']) =>
  typeof args === 'string'
    ? ''
    : Object.entries(args)
      .filter(([, value]) => value !== null && value !== '' && value !== undefined)
      .map(([key, value]) => `${key.replaceAll('_', ' ')}: ${Array.isArray(value) ? value.join(', ') : String(value)}`)
      .join(', ')

type Confirmation =
  | { status: 'idle' | 'saving' | 'done' }
  | { status: 'error', message: string }

interface AgentMessage {
  role: 'assistant'
  content: string
  toolCalls: ChatToolCall[]
  pending: PendingAction[]
  // The user pressed Stop: `content` is what had arrived by then
  stopped?: boolean
}

// A tool call as it streams in: running until its result comes
type LiveToolCall = ChatToolCall & { id: string, running: boolean }

// The answer on its way (#235): the tools so far and the text the model has written
interface LiveAnswer {
  message: string
  tools: LiveToolCall[]
  text: string
  // A wait for the model's per-minute limit, while one runs: when it began and ends (ms since the epoch)
  wait: { from: number, until: number } | null
}

function applyEvent (current: LiveAnswer, event: ChatStreamEvent): LiveAnswer {
  // Anything that comes after a wait means it is over
  const live = { ...current, wait: null }
  switch (event.type) {
    case 'wait': {
      const from = Date.now()
      return { ...live, wait: { from, until: from + event.seconds * 1000 } }
    }
    case 'tool':
      return { ...live, tools: [...live.tools, { id: event.id, name: event.name, arguments: event.arguments, ok: true, running: true }] }
    case 'tool_result':
      return { ...live, tools: live.tools.map((tool) => tool.id === event.id ? { ...tool, ok: event.ok, running: false } : tool) }
    case 'text':
      return { ...live, text: live.text + event.text }
    case 'text_reset':
      return { ...live, text: '' }
  }
}

type Message = { role: 'user', content: string } | AgentMessage

function ToolCalls ({ calls }: { calls: Array<ChatToolCall & { running?: boolean }> }) {
  if (calls.length === 0) return null
  return (
    <ul className={styles.tools} aria-label='What the agent looked up'>
      {calls.map((call, index) => {
        const details = describeArguments(call.arguments)
        const label = call.running
          ? RUNNING_LABELS[call.name] ?? `Running ${call.name}…`
          : TOOL_LABELS[call.name] ?? call.name
        return (
          <li key={index} className={call.ok ? undefined : styles.toolFailed}>
            {label}{details && <span className={styles.toolArgs}> ({details})</span>}
            {!call.ok && ' (failed)'}
          </li>
        )
      })}
    </ul>
  )
}


// What the assistant is doing while no answer text has come yet
function LiveStatus ({ live }: { live: LiveAnswer | null }) {
  const [now, setNow] = useState(() => Date.now())
  const wait = live?.wait ?? null
  useEffect(() => {
    if (wait === null) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [wait])

  // `now` is from the last tick, which may be older than the wait itself
  const seconds = wait === null ? 0 : Math.ceil((wait.until - Math.max(now, wait.from)) / 1000)
  let status = 'Working on it… this can take a few seconds.'
  // Groq's free plan allows a few thousand tokens a minute: a long chat can wait half a minute
  if (seconds > 0) status = `The free AI model is busy: waiting ${seconds} s…`
  else if (live !== null && live.tools.length > 0 && live.tools.every((tool) => !tool.running)) status = 'Reading the results…'
  return <p className={styles.thinking}>{status}</p>
}

// A write the agent proposed: nothing is saved until the user clicks Confirm here. Once confirmed it
// stays confirmed, also after going to another page and back (the id is kept with the conversation).
function PendingCard ({ action, confirmed, onConfirmed }: { action: PendingAction, confirmed: boolean, onConfirmed: (id: string) => void }) {
  const [confirmation, setConfirmation] = useState<Confirmation>({ status: confirmed ? 'done' : 'idle' })
  const loadApplications = useApplicationsStore((state) => state.load)

  const confirm = async () => {
    setConfirmation({ status: 'saving' })
    try {
      await confirmAction(action.id)
      setConfirmation({ status: 'done' })
      onConfirmed(action.id)
      // The job pages and the applications list show the new entry
      loadApplications()
    } catch (error) {
      setConfirmation({ status: 'error', message: error instanceof ApiError ? error.message : "Couldn't reach CodeHired. Try again." })
    }
  }

  return (
    <div className={styles.pending}>
      <p><strong>{action.summary}</strong></p>
      {confirmation.status === 'done'
        ? <p className={styles.saved}>Saved. See it in <Link to='/applications'>your applications</Link>.</p>
        : (
          <p className={styles.pendingActions}>
            <button type='button' className='button button-primary' onClick={confirm} disabled={confirmation.status === 'saving'}>
              {confirmation.status === 'saving' ? 'Saving…' : 'Confirm'}
            </button>
            <span className={styles.muted}>Nothing is saved until you confirm.</span>
          </p>
          )}
      {confirmation.status === 'error' && <p role='alert' className={styles.error}>{confirmation.message}</p>}
    </div>
  )
}

// A draft from the page that linked here: "Ask the assistant about this job" (`?job=<id>`) or an
// empty search (`?q=<terms>`). It only fills the message box: each message counts against the daily
// limit, so nothing is sent until the user does.
function draftFromLink (params: URLSearchParams) {
  const job = params.get('job')?.trim()
  if (job) return `Is this job a good fit for me, and what should I highlight? (job ${job})`
  const terms = params.get('q')?.trim()
  if (terms) return `Find jobs for "${terms.slice(0, 200)}", or similar ones if there are none`
  return ''
}

// The saved conversation of this tab. A question still waiting for its answer when the user left
// the page lost that answer: it comes back as the draft, to send again.
function restore (userId: number) {
  const { messages, confirmed } = loadConversation<Message>(userId)
  const last = messages.at(-1)
  if (last?.role === 'user') return { messages: messages.slice(0, -1), confirmed, unanswered: last.content }
  return { messages, confirmed, unanswered: '' }
}

function Chat ({ userId }: { userId: number }) {
  const [searchParams] = useSearchParams()
  const [initial] = useState(() => restore(userId))
  const [messages, setMessages] = useState<Message[]>(initial.messages)
  const [confirmed, setConfirmed] = useState<string[]>(initial.confirmed)
  const [draft, setDraft] = useState(() => draftFromLink(searchParams) || initial.unanswered)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<{ message: string, limit: boolean } | null>(null)
  const [chatsLeft, setChatsLeft] = useState<number | null>(null)
  const [live, setLive] = useState<LiveAnswer | null>(null)
  // The same answer, for Stop to read without waiting for a render
  const liveRef = useRef<LiveAnswer | null>(null)
  const controller = useRef<AbortController | null>(null)
  const endRef = useRef<HTMLDivElement>(null)
  const inputId = useId()

  useEffect(() => () => controller.current?.abort(), [])
  // Keep the newest message in view; an empty chat leaves the page at the top
  useEffect(() => {
    if (messages.length > 0) endRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [messages, sending, live])
  useEffect(() => {
    saveConversation(userId, { messages, confirmed })
  }, [userId, messages, confirmed])

  const send = async (text: string) => {
    const message = text.trim()
    if (!message || sending) return
    const history: ChatTurn[] = messages.map((m) => ({ role: m.role, content: m.content }))
    controller.current?.abort()
    const current = new AbortController()
    controller.current = current
    setMessages((list) => [...list, { role: 'user', content: message }])
    setDraft('')
    setError(null)
    setSending(true)
    const showLive = (answer: LiveAnswer | null) => {
      liveRef.current = answer
      setLive(answer)
    }
    showLive({ message, tools: [], text: '', wait: null })

    try {
      // The tools and the answer's text show as they come (#235); the reply then takes their place
      const reply = await streamChat(message, history, {
        signal: current.signal,
        onEvent: (event) => {
          if (!current.signal.aborted && liveRef.current) showLive(applyEvent(liveRef.current, event))
        }
      })
      showLive(null)
      setMessages((list) => [
        ...list,
        { role: 'assistant', content: reply.answer, toolCalls: reply.tool_calls, pending: reply.pending_actions }
      ])
      setChatsLeft(reply.chats_left_today)
    } catch (caught) {
      if (current.signal.aborted) return
      showLive(null)
      // The message wasn't answered: give it back to edit or resend
      setMessages((list) => list.slice(0, -1))
      setDraft(message)
      setError(caught instanceof ApiError
        ? { message: caught.message, limit: caught.status === 429 }
        : { message: "Couldn't reach CodeHired. Check your connection and try again.", limit: false })
    } finally {
      if (!current.signal.aborted) setSending(false)
    }
  }

  // The answer stops where it is: the server stops the run too. What had arrived stays, marked as
  // stopped; with nothing yet, the question goes back to the message box.
  const stop = () => {
    const partial = liveRef.current
    controller.current?.abort()
    liveRef.current = null
    setLive(null)
    setSending(false)
    if (partial === null) return
    if (partial.text.trim()) {
      const toolCalls = partial.tools.filter((tool) => !tool.running).map(({ name, arguments: args, ok }) => ({ name, arguments: args, ok }))
      setMessages((list) => [...list, { role: 'assistant', content: partial.text, toolCalls, pending: [], stopped: true }])
    } else {
      setMessages((list) => list.slice(0, -1))
      setDraft(partial.message)
    }
  }

  const startOver = () => {
    controller.current?.abort()
    liveRef.current = null
    setLive(null)
    setMessages([])
    setConfirmed([])
    setError(null)
    setSending(false)
  }

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    send(draft)
  }

  // Enter sends, Shift+Enter starts a new line
  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      send(draft)
    }
  }

  return (
    <div className={styles.chat}>
      {messages.length === 0
        ? (
          <div className={styles.examples}>
            <p className={styles.muted}>Try one of these:</p>
            {EXAMPLES.map((example) => (
              <button key={example} type='button' className={styles.example} onClick={() => send(example)} disabled={sending}>
                {example}
              </button>
            ))}
          </div>
          )
        : (
          <div className={styles.toolbar}>
            <p className={styles.muted}>Kept in this tab until you close it or sign out.</p>
            <button type='button' className='button button-secondary' onClick={startOver}>New conversation</button>
          </div>
          )}

      <ol className={styles.messages} aria-live='polite' aria-busy={sending}>
        {messages.map((message, index) => (
          <li key={index} className={message.role === 'user' ? styles.user : styles.agent}>
            <span className='visually-hidden'>{message.role === 'user' ? 'You:' : 'Assistant:'}</span>
            {message.role === 'assistant' && <ToolCalls calls={message.toolCalls} />}
            {/* The user's words stay as typed; answers come in Markdown, shown as a safe subset (#193) */}
            {message.role === 'user'
              ? <p className={styles.text}>{message.content}</p>
              : <Markdown text={message.content} />}
            {message.role === 'assistant' && message.stopped && <p className={styles.muted}>Stopped.</p>}
            {message.role === 'assistant' && message.pending.map((action) => (
              <PendingCard
                key={action.id}
                action={action}
                confirmed={confirmed.includes(action.id)}
                onConfirmed={(id) => setConfirmed((list) => [...list, id])}
              />
            ))}
          </li>
        ))}
        {sending && (
          <li className={styles.agent}>
            <span className='visually-hidden'>Assistant:</span>
            <ToolCalls calls={live?.tools ?? []} />
            {live?.text
              ? <Markdown text={live.text} />
              : <LiveStatus live={live} />}
          </li>
        )}
      </ol>
      <div ref={endRef} />

      {error && (
        <p role='alert' className={styles.error}>
          {error.message}
          {error.limit && <> <a href={AGENT_TRANSCRIPT_URL} target='_blank' rel='noreferrer'>See a recorded conversation ↗</a></>}
        </p>
      )}

      <form className={styles.form} onSubmit={handleSubmit}>
        <label htmlFor={inputId} className='visually-hidden'>Message to the assistant</label>
        <textarea
          id={inputId}
          className={`input ${styles.input}`}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder='For example: remote Python jobs that fit my profile'
          rows={2}
          maxLength={2000}
          disabled={sending}
        />
        {sending
          ? <button type='button' className='button button-secondary' onClick={stop}>Stop</button>
          : <button type='submit' className='button button-primary' disabled={!draft.trim()}>Send</button>}
      </form>
      {chatsLeft !== null && (
        <p className={styles.muted}>{chatsLeft === 1 ? '1 message' : `${chatsLeft} messages`} left today.</p>
      )}
    </div>
  )
}

// Signed out (a recruiter looking at the demo, say): what the assistant does and how to try it, with
// no message box and no call to the agent. Signing in comes back here, with the same draft link.
// While the AI features are paused (#220): the notice and the recorded conversation, for everyone
function Paused () {
  return (
    <>
      <AiPausedNotice />
      <p className={styles.previewActions}>
        <a href={AGENT_TRANSCRIPT_URL} target='_blank' rel='noreferrer'>See a recorded conversation ↗</a>
      </p>
    </>
  )
}

function Preview () {
  const location = useLocation()
  return (
    <div className={styles.chat}>
      <p className={styles.muted}>Questions you could ask:</p>
      <ul className={styles.previewExamples}>
        {EXAMPLES.map((example) => <li key={example}>{example}</li>)}
      </ul>
      <p className={styles.previewActions}>
        <Link to={loginPath(location)} className='button button-primary'>Sign in to try it</Link>
        <a href={AGENT_TRANSCRIPT_URL} target='_blank' rel='noreferrer'>See a recorded conversation ↗</a>
      </p>
      <p className={styles.muted}>
        No account yet? <Link to={loginPath(location, '/register')}>Create one</Link>: it's free.
      </p>
    </div>
  )
}

// The job-search assistant (#127): a chat with the agent, which searches jobs, reads postings and
// compares them with the user's profile through its tools, shown under each answer. A save it
// proposes waits for the user's click. Public since #184: signed out it shows a preview; the hosted
// demo limits each account to a few messages a day and shares a daily model budget.
export default function AssistantPage () {
  const user = useAuthStore((state) => state.user)
  const status = useAuthStore((state) => state.status)
  const paused = useAiPaused()

  return (
    <section className={`container ${styles.page}`}>
      <title>Job search assistant · CodeHired</title>

      <header className={styles.header}>
        <h1>Job search assistant</h1>
        <p className={styles.subtitle}>
          Ask in your own words. The assistant searches CodeHired's jobs, reads postings and compares them with
          your <Link to='/profile'>profile</Link>, and shows each tool it used. It can offer to save a job to your
          applications, but only you can confirm it.
        </p>
        <p className={styles.limits}>
          A free demo: each account can send 5 messages a day, within a model budget everyone shares. Answers come
          from an AI model (gpt-oss-120b on Groq) and can be wrong.
        </p>
      </header>

      {/* Nothing until GET /auth/me answers, so a signed-in user never sees the preview flash */}
      {status === 'loading'
        ? <div className={styles.chat} aria-busy='true' />
        : paused
          ? <Paused />
          : user
            ? <Chat key={user.id} userId={user.id} />
            : <Preview />}
    </section>
  )
}
