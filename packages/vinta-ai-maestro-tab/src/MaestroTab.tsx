/**
 * The Maestro tab (SPEC §22.4): the conversation with the agent building this
 * prototype, in the viewer's own side panel.
 *
 * A message carries references to what the person is looking at. The ones on
 * stage — the screen, the picked component and comment, the frame — come
 * along unless dismissed; **Add** pins them so a message can point at several
 * screens; `@` offers the screens, the anchors on this screen and the
 * comments. The agent's replies are markdown, and their `prototype:` links
 * move the viewer.
 *
 * While a turn runs, the conversation ends in what the agent has said and done
 * so far, and the panel stays at that end unless the person scrolled up.
 */
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { Markdown, type PanelTabProps, type PrototypeLabApi } from 'vinta-prototype-lab'

import { createClient, type MaestroClient, MaestroRefused } from './client.ts'
import type { TabConfig } from './config.ts'
import { followLink, linkFor, linkTextParts, missingTarget, parsePrototypeLink, unnestLinks } from './links.ts'
import {
  type ChatEntry,
  MAX_MESSAGE_CHARS,
  MAX_REFERENCES,
  PACKAGE_NAME,
  type PrototypeActivity,
  type PrototypeReference,
  type PrototypeView,
  type SessionStatus,
} from './protocol.ts'
import {
  describeReference,
  type Mention,
  matchMentions,
  mentionCandidates,
  mergeReferences,
  referenceKey,
  stageReferences,
} from './references.ts'

type Tone = 'active' | 'attention' | 'ok' | 'error' | 'idle'

const STATUS: Readonly<Record<SessionStatus, { readonly tone: Tone; readonly label: string }>> = {
  starting: { tone: 'active', label: 'Starting' },
  working: { tone: 'active', label: 'The agent is working' },
  awaiting_answers: { tone: 'attention', label: 'Waiting for interview answers in maestro' },
  awaiting_review: { tone: 'attention', label: 'In review' },
  awaiting_feedback: { tone: 'ok', label: 'Waiting for you' },
  interrupted: { tone: 'attention', label: 'Interrupted. Retry it from the session in maestro' },
  stalled: { tone: 'attention', label: 'Stalled. Retry it from the session in maestro' },
  done: { tone: 'ok', label: 'Approved. This session is done' },
  failed: { tone: 'error', label: 'Failed. See the session in maestro' },
  cancelled: { tone: 'idle', label: 'Discarded' },
}

const CLOSED: ReadonlySet<SessionStatus> = new Set(['done', 'failed', 'cancelled'])

const RUNNING: ReadonlySet<SessionStatus> = new Set(['starting', 'working'])

/**
 * Whether a turn is running or about to: a message the daemon accepted, or an
 * approval, starts one within the moment it takes the stream to say so.
 */
function isWorking(view: PrototypeView): boolean {
  if (RUNNING.has(view.status)) return true
  return view.status === 'awaiting_feedback' && (view.queued > 0 || view.approved_at !== null)
}

/** How far from the end still counts as reading the latest message. */
const NEAR_END_PX = 48

/** The element that scrolls the tab: prototype-lab's panel, which the tab does not own. */
function scrollerOf(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node !== null; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY
    if (overflow === 'auto' || overflow === 'scroll') return node
  }
  return null
}

/**
 * Keeps the panel at the conversation's end: when the tab opens, when a message
 * arrives and while a reply grows. Someone who scrolled up to read is left
 * where they are until they come back down, or send. Returns what a send calls.
 *
 * The end is the scroller's own: the composer sticks to the panel's bottom
 * edge, so scrolling a message into view would leave it underneath.
 */
function useLatestInView(root: HTMLElement | null, changed: string): () => void {
  const following = useRef(true)
  const toEnd = useCallback(() => {
    const scroller = root === null ? null : scrollerOf(root)
    if (scroller !== null) scroller.scrollTop = scroller.scrollHeight
  }, [root])

  useEffect(() => {
    const scroller = root === null ? null : scrollerOf(root)
    if (root === null || scroller === null) return
    const onScroll = (): void => {
      following.current =
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= NEAR_END_PX
    }
    scroller.addEventListener('scroll', onScroll, { passive: true })
    // Growth no render of this tab causes: a font arriving, the panel resized.
    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            if (following.current) toEnd()
          })
    observer?.observe(root)
    return () => {
      scroller.removeEventListener('scroll', onScroll)
      observer?.disconnect()
    }
  }, [root, toEnd])

  // biome-ignore lint/correctness/useExhaustiveDependencies: `changed` is the trigger, not an input.
  useLayoutEffect(() => {
    if (following.current) toEnd()
  }, [changed, toEnd])

  return useCallback(() => {
    following.current = true
    toEnd()
  }, [toEnd])
}

/** The tab prototype-lab mounts, for the configuration the project's tabs module read. */
export function maestroTab(config: TabConfig | null): (props: PanelTabProps) => ReactElement {
  return function MaestroTab({ api }: PanelTabProps) {
    if (config === null) return <Outside />
    return <ConnectedTab api={api} config={config} />
  }
}

function Outside() {
  return (
    <div className="mpl" data-maestro="outside">
      <p className="mpl-note">
        This viewer was not started by maestro, so there is no agent to talk to here. Start a
        prototype session from a finished spec in maestro's <strong>New feature</strong> page, then
        use its <strong>Open prototype</strong> link.
      </p>
    </div>
  )
}

export interface ConnectedTabProps {
  readonly api: PrototypeLabApi
  readonly config: TabConfig
  /** Injected for tests. */
  readonly client?: MaestroClient
}

export function ConnectedTab({ api, config, client: injected }: ConnectedTabProps) {
  const client = useMemo(() => injected ?? createClient(config), [injected, config])
  const [view, setView] = useState<PrototypeView | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [root, setRoot] = useState<HTMLDivElement | null>(null)
  const working = view !== null && isWorking(view)
  const activity = working ? (view.activity ?? []) : []
  const follow = useLatestInView(
    root,
    view === null ? '' : `${view.chat.length}:${activity.length}:${activity.at(-1)?.id ?? ''}:${working}`,
  )

  useEffect(
    () =>
      client.follow(
        (next) => {
          setView(next)
          setProblem(null)
        },
        (error) => setProblem(error instanceof MaestroRefused ? error.code : 'unreachable'),
      ),
    [client],
  )

  if (problem === 'protocol_mismatch') {
    return (
      <div className="mpl" data-maestro="mismatch">
        <p className="mpl-note" data-tone="error">
          This tab and the running maestro speak different versions. Update{' '}
          <code>{PACKAGE_NAME}</code> in this project’s devDependencies to the maestro release you run,
          then restart the prototype server from maestro.
        </p>
      </div>
    )
  }
  if (view === null) {
    return (
      <div className="mpl" data-maestro="loading">
        <p className="mpl-status">
          {problem === null
            ? 'Connecting to maestro…'
            : 'Cannot reach maestro. Is its ui still running?'}
        </p>
      </div>
    )
  }

  const closed = CLOSED.has(view.status) || view.approved_at !== null
  // A message just sent is already the agent's to answer, before the stream says `working`.
  const status = STATUS[working ? 'working' : view.status] ?? {
    tone: 'idle' as const,
    label: view.status,
  }
  return (
    <div ref={setRoot} className="mpl" data-maestro="connected" data-status={view.status}>
      <p className="mpl-status" data-field="status">
        <span className="mpl-dot" data-tone={status.tone} aria-hidden="true" />
        <span>
          {view.approved_at !== null && !CLOSED.has(view.status)
            ? 'Approved. The agent is closing the session'
            : status.label}
        </span>
        {/* Waiting for the person, a message is not queued behind anything: its turn is starting. */}
        {view.queued > 0 && view.status !== 'awaiting_feedback' && (
          <span data-field="queued">
            · {view.queued} message{view.queued === 1 ? '' : 's'} queued
          </span>
        )}
      </p>
      {problem !== null && (
        <p className="mpl-note" data-tone="error" data-field="problem">
          {problem === 'unreachable'
            ? 'Lost touch with maestro; retrying.'
            : `Maestro refused: ${problem}`}
        </p>
      )}
      <Conversation api={api} chat={view.chat} working={working} activity={activity} />
      {!closed && (
        <Composer
          api={api}
          client={client}
          onSent={(entry) => {
            follow()
            setView(appended(view, entry))
          }}
        />
      )}
      {!closed && view.status !== 'awaiting_answers' && (
        <Approve client={client} onProblem={setProblem} />
      )}
    </div>
  )
}

/** The view with a message the daemon just accepted, before the stream says so. */
function appended(view: PrototypeView, entry: ChatEntry): PrototypeView {
  if (view.chat.some((existing) => existing.id === entry.id)) return view
  return { ...view, chat: [...view.chat, entry], queued: view.queued + 1 }
}

function Conversation({
  api,
  chat,
  working,
  activity,
}: {
  readonly api: PrototypeLabApi
  readonly chat: readonly ChatEntry[]
  readonly working: boolean
  readonly activity: readonly PrototypeActivity[]
}) {
  if (chat.length === 0 && !working) {
    return (
      <p className="mpl-hint">
        No messages yet. Point at something on the screen and tell the agent what to change.
      </p>
    )
  }
  return (
    <div className="mpl-chat" data-field="chat">
      {chat.map((entry) => (
        <div key={entry.id} className="mpl-entry" data-from={entry.from} data-entry={entry.id}>
          <div className="mpl-who">{entry.from === 'agent' ? 'Agent' : 'You'}</div>
          {entry.from === 'agent' ? (
            <Reply api={api} text={entry.text} />
          ) : (
            <>
              <div className="mpl-text">{entry.text}</div>
              {entry.references.length > 0 && (
                <div className="mpl-chips">
                  {entry.references.map((reference) => (
                    <button
                      key={referenceKey(reference)}
                      type="button"
                      className="mpl-chip"
                      data-reference={reference.type}
                      title="Show it"
                      onClick={() => follow(api, linkFor(reference))}
                    >
                      <span className="mpl-chip-label">{describeReference(reference)}</span>
                    </button>
                  ))}
                </div>
              )}
              {entry.problems.length > 0 && (
                <div className="mpl-hint">
                  Sent with {entry.problems.length} problem{entry.problems.length === 1 ? '' : 's'}{' '}
                  from the Problems tab
                </div>
              )}
            </>
          )}
        </div>
      ))}
      {working && <Working api={api} activity={activity} />}
    </div>
  )
}

/** The tool calls of one stretch that stay on show; the ones before them are counted. */
const SHOWN_TOOLS = 3

type Stretch =
  | { readonly type: 'text'; readonly id: string; readonly text: string }
  | {
      readonly type: 'tools'
      readonly id: string
      readonly tools: readonly Extract<PrototypeActivity, { type: 'tool' }>[]
    }

/** The turn's steps as a reader takes them: each thing said, and each run of tool calls between. */
function stretches(activity: readonly PrototypeActivity[]): Stretch[] {
  const out: Stretch[] = []
  for (const step of activity) {
    const last = out.at(-1)
    if (step.type === 'text') out.push(step)
    else if (last?.type === 'tools') out[out.length - 1] = { ...last, tools: [...last.tools, step] }
    else out.push({ type: 'tools', id: step.id, tools: [step] })
  }
  return out
}

/** The turn that is running: what the agent has said and done so far, and that it is still at it. */
function Working({
  api,
  activity,
}: {
  readonly api: PrototypeLabApi
  readonly activity: readonly PrototypeActivity[]
}) {
  return (
    <div className="mpl-entry" data-from="agent" data-field="working">
      <div className="mpl-who">Agent</div>
      {stretches(activity).map((stretch) => {
        if (stretch.type === 'text') return <Reply key={stretch.id} api={api} text={stretch.text} />
        const earlier = stretch.tools.length - SHOWN_TOOLS
        return (
          <div key={stretch.id} className="mpl-steps" data-field="steps">
            {earlier > 0 && (
              <div className="mpl-step">
                {earlier} earlier step{earlier === 1 ? '' : 's'}
              </div>
            )}
            {stretch.tools.slice(-SHOWN_TOOLS).map((tool) => (
              <div key={tool.id} className="mpl-step" title={tool.target ?? undefined}>
                <span className="mpl-step-verb">{tool.verb}</span>
                {tool.target !== null && <span className="mpl-step-target">{tool.target}</span>}
              </div>
            ))}
          </div>
        )
      })}
      <div className="mpl-working" role="status">
        <span className="mpl-dots" aria-hidden="true">
          <span />
          <span />
          <span />
        </span>
        <span>Working…</span>
      </div>
    </div>
  )
}

function follow(api: PrototypeLabApi, link: ReturnType<typeof linkFor>): void {
  if (!followLink(api, link))
    api.showToast(`Not in the prototype: ${missingTarget(api, link) ?? 'unknown target'}`)
}

/**
 * Renders the emphasis in a link's text, which `Markdown` leaves as markers.
 *
 * Done on the DOM because `Markdown` is prototype-lab's and gives a link's
 * text as one string. That is also what makes it safe beside React: a host
 * element with a string child is updated by setting its `textContent`, which
 * replaces what this put there, and the effect runs again after every render.
 */
function emphasize(anchor: HTMLAnchorElement): void {
  if (anchor.childElementCount > 0) return
  const parts = linkTextParts(anchor.textContent ?? '')
  if (parts.every((part) => part.kind === 'text')) return
  anchor.replaceChildren(
    ...parts.map((part) => {
      if (part.kind === 'text') return document.createTextNode(part.text)
      const element = document.createElement(part.kind)
      element.textContent = part.text
      return element
    }),
  )
}

/** An agent's reply: prototype-lab's own markdown, with `prototype:` links that move the viewer. */
function Reply({ api, text }: { readonly api: PrototypeLabApi; readonly text: string }) {
  const box = useRef<HTMLDivElement>(null)

  useEffect(() => {
    for (const anchor of box.current?.querySelectorAll<HTMLAnchorElement>('a[href]') ?? []) {
      emphasize(anchor)
      const href = anchor.getAttribute('href') ?? ''
      const link = parsePrototypeLink(href)
      if (link === null) {
        if (/^https?:/.test(href)) {
          anchor.target = '_blank'
          anchor.rel = 'noreferrer noopener'
        }
        continue
      }
      const missing = missingTarget(api, link)
      if (missing === null) {
        anchor.removeAttribute('data-missing')
        anchor.title = 'Show it'
      } else {
        anchor.setAttribute('data-missing', '')
        anchor.title = `Not in the prototype: ${missing}`
      }
    }
  })

  const onClick = (event: MouseEvent<HTMLDivElement>): void => {
    const anchor = (event.target as Element).closest?.('a[href]')
    const href = anchor?.getAttribute('href') ?? ''
    if (/^https?:/.test(href)) return
    // Anything else is either ours or something that should not navigate the viewer away.
    event.preventDefault()
    const link = parsePrototypeLink(href)
    if (link !== null) follow(api, link)
  }

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: the links inside are the controls; this only routes their clicks.
    <div ref={box} className="mpl-reply" onClick={onClick}>
      <Markdown source={unnestLinks(text)} />
    </div>
  )
}

function Composer({
  api,
  client,
  onSent,
}: {
  readonly api: PrototypeLabApi
  readonly client: MaestroClient
  readonly onSent: (entry: ChatEntry) => void
}) {
  const [text, setText] = useState('')
  const [pinned, setPinned] = useState<PrototypeReference[]>([])
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set())
  const [sending, setSending] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [mention, setMention] = useState<{ readonly query: string; readonly at: number } | null>(
    null,
  )
  const [highlight, setHighlight] = useState(0)
  const box = useRef<HTMLTextAreaElement>(null)
  // Where the caret sat after the space a picked mention left, until the next edit.
  const spaced = useRef<number | null>(null)

  const pinnedKeys = useMemo(() => new Set(pinned.map(referenceKey)), [pinned])
  const stage = stageReferences(api).filter(
    (reference) =>
      !dismissed.has(referenceKey(reference)) && !pinnedKeys.has(referenceKey(reference)),
  )
  const references = mergeReferences(pinned, stage).slice(0, MAX_REFERENCES)
  const matches = useMemo(
    () => (mention === null ? [] : matchMentions(mentionCandidates(api), mention.query)),
    [api, mention],
  )

  const readMention = (value: string, caret: number): void => {
    const found = /(^|\s)@([\w.~/-]*)$/.exec(value.slice(0, caret))
    setMention(
      found === null ? null : { query: found[2] ?? '', at: caret - (found[2]?.length ?? 0) - 1 },
    )
    setHighlight(0)
  }

  const choose = (picked: Mention): void => {
    if (mention === null) return
    // Replace exactly the `@query` that was matched, wherever the caret is now,
    // and leave one space after it: the one already there, or a new one.
    const end = mention.at + 1 + mention.query.length
    const rest = text.slice(end)
    const next = `${text.slice(0, mention.at)}@${picked.token}${/^\s/.test(rest) ? '' : ' '}${rest}`
    const at = mention.at + picked.token.length + 2
    setText(next)
    setPinned((current) => mergeReferences(current, [picked.reference]))
    setMention(null)
    spaced.current = at
    requestAnimationFrame(() => place(at))
  }

  const place = (at: number): void => {
    box.current?.focus()
    box.current?.setSelectionRange(at, at)
  }

  const onChange = (value: string, caret: number): void => {
    const after = spaced.current
    spaced.current = null
    // A space typed (or pasted) straight after a picked mention is the one it
    // already has: whatever went in at that spot loses one leading space.
    const head = text.slice(0, after ?? 0)
    const tail = text.slice(after ?? 0)
    const inserted =
      after !== null && value.length > text.length && value.startsWith(head) && value.endsWith(tail)
        ? value.slice(after, value.length - tail.length)
        : ''
    if (after !== null && inserted.startsWith(' ')) {
      const next = `${head}${inserted.slice(1)}${tail}`
      const at = caret - 1
      setText(next)
      readMention(next, at)
      requestAnimationFrame(() => place(at))
      return
    }
    setText(value)
    readMention(value, caret)
  }

  const send = useCallback(async (): Promise<void> => {
    const body = text.trim()
    if (body === '' || sending) return
    setSending(true)
    setFailure(null)
    try {
      const entry = await client.send({
        text: body,
        references,
        problems: api.prototype.issues.slice(0, 50),
      })
      onSent(entry)
      setText('')
      setPinned([])
      setDismissed(new Set())
    } catch (error) {
      setFailure(error instanceof MaestroRefused ? error.code : 'unreachable')
    } finally {
      setSending(false)
    }
  }, [api, client, onSent, references, sending, text])

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (matches.length > 0) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const step = event.key === 'ArrowDown' ? 1 : -1
        setHighlight((current) => (current + step + matches.length) % matches.length)
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        const picked = matches[highlight]
        if (picked !== undefined) choose(picked)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setMention(null)
        return
      }
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      void send()
    }
    // The viewer's own single-key shortcuts must not fire while typing here.
    event.stopPropagation()
  }

  return (
    <form
      className="mpl-composer"
      data-field="composer"
      onSubmit={(event) => {
        event.preventDefault()
        void send()
      }}
    >
      {references.length > 0 && (
        <div className="mpl-chips" data-field="references">
          {references.map((reference) => {
            const key = referenceKey(reference)
            const onStage = !pinnedKeys.has(key)
            return (
              <span
                key={key}
                className="mpl-chip"
                data-reference={reference.type}
                {...(onStage ? { 'data-stage': '' } : {})}
              >
                <span className="mpl-chip-label" title={onStage ? 'On stage now' : 'Added'}>
                  {describeReference(reference)}
                </span>
                <button
                  type="button"
                  className="mpl-chip-remove"
                  aria-label={`Leave out ${describeReference(reference)}`}
                  onClick={() => {
                    if (onStage) setDismissed((current) => new Set([...current, key]))
                    else
                      setPinned((current) =>
                        current.filter((candidate) => referenceKey(candidate) !== key),
                      )
                  }}
                >
                  ×
                </button>
              </span>
            )
          })}
        </div>
      )}
      {matches.length > 0 && (
        <div className="mpl-mentions" role="listbox" aria-label="Mention" data-field="mentions">
          {matches.map((candidate, index) => (
            <button
              key={`${candidate.kind}:${candidate.token}`}
              type="button"
              role="option"
              aria-selected={index === highlight}
              className="mpl-mention"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(candidate)}
            >
              <span className="mpl-mention-kind">{candidate.kind}</span>
              <span>{candidate.label}</span>
            </button>
          ))}
        </div>
      )}
      <textarea
        ref={box}
        className="mpl-textarea"
        data-field="message"
        aria-label="Message to the agent"
        placeholder="What should change? Type @ to point at a screen, an element or a comment."
        value={text}
        maxLength={MAX_MESSAGE_CHARS}
        onChange={(event) => onChange(event.target.value, event.target.selectionStart)}
        onKeyDown={onKeyDown}
      />
      {failure !== null && (
        <p className="mpl-note" data-tone="error">
          Not sent: {failure === 'unreachable' ? 'maestro did not answer' : failure}
        </p>
      )}
      <div className="mpl-row">
        <button
          type="button"
          className="mpl-button"
          data-action="add-reference"
          title="Keep what is on stage in this message, then go and pick something else"
          disabled={stage.length === 0}
          onClick={() => setPinned((current) => mergeReferences(current, stage))}
        >
          Add
        </button>
        <span className="mpl-spacer" />
        <span className="mpl-hint">⌘/Ctrl + Enter</span>
        <button
          type="submit"
          className="mpl-button"
          data-variant="primary"
          data-action="send"
          disabled={sending || text.trim() === ''}
        >
          Send
        </button>
      </div>
    </form>
  )
}

function Approve({
  client,
  onProblem,
}: {
  readonly client: MaestroClient
  readonly onProblem: (code: string) => void
}) {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  if (!confirming) {
    return (
      <div className="mpl-row">
        <button
          type="button"
          className="mpl-button"
          data-action="approve"
          onClick={() => setConfirming(true)}
        >
          Approve prototype
        </button>
      </div>
    )
  }
  return (
    <div className="mpl-note" data-field="confirm-approve">
      <p>
        The agent marks the prototype agreed and the session ends. Further changes then start a new
        session.
      </p>
      <div className="mpl-row">
        <button
          type="button"
          className="mpl-button"
          data-variant="primary"
          data-action="confirm-approve"
          disabled={busy}
          onClick={async () => {
            setBusy(true)
            try {
              await client.approve()
            } catch (error) {
              onProblem(error instanceof MaestroRefused ? error.code : 'unreachable')
            } finally {
              setBusy(false)
              setConfirming(false)
            }
          }}
        >
          Approve
        </button>
        <button type="button" className="mpl-button" onClick={() => setConfirming(false)}>
          Cancel
        </button>
      </div>
    </div>
  )
}
