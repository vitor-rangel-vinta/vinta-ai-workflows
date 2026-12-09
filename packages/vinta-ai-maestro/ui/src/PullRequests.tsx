/**
 * A feature's pull requests on the Features page (§26): the stack they form,
 * each one's state as the forge last gave it, a link to it on the forge, and a
 * link to its review canvas when the person's pr-review server is known.
 *
 * Both links leave the page. A canvas is served by another program on its own
 * origin, which refuses to be framed, so it opens beside the page as the
 * prototype viewer does (§22.3): a new tab in a browser, the project's review
 * page in Maestro Desktop.
 */
import { ChevronRightIcon } from 'lucide-react'
import { useState } from 'react'
import { Button } from 'vinta-design-system/ui/button'
import type { ThemePreference } from 'vinta-design-system/lib/theme'
import type { CanvasServer, CanvasStatus, PullRequest } from '../../src/daemon/schemas.ts'
import { Chip } from './Chip.tsx'
import { FeatureRefused } from './features-client.ts'
import { ErrorNote, Hint } from './Panel.tsx'
import { canvasHref, describePullRequest, openCount, type StackNode, stackPullRequests } from './pull-requests.ts'
import type { Tone } from './status.ts'
import { useThemePreference } from './theme.tsx'

/** A stack longer than this starts closed, so one finished run does not bury the page. */
const OPEN_UP_TO = 8

const STATE: Readonly<Record<Exclude<PullRequest['state'], 'unknown'>, { readonly tone: Tone; readonly word: string }>> = {
  open: { tone: 'active', word: 'open' },
  merged: { tone: 'ok', word: 'merged' },
  closed: { tone: 'idle', word: 'closed' },
}

export function PullRequestStack({
  pullRequests,
  server,
}: {
  readonly pullRequests: readonly PullRequest[]
  readonly server: CanvasServer | null
}) {
  const theme = useThemePreference()
  const stack = stackPullRequests(pullRequests)
  const total = new Set(pullRequests.map((pr) => pr.url)).size
  const [open, setOpen] = useState(total <= OPEN_UP_TO)
  if (stack.length === 0) return null
  const stillOpen = openCount(pullRequests)
  return (
    <details
      className="group border-t pt-3"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      data-pull-requests={total}
    >
      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
        <ChevronRightIcon className="size-4 transition-transform group-open:rotate-90" />
        <span>
          {total === 1 ? '1 pull request' : `${String(total)} pull requests`}
          {stillOpen > 0 && ` · ${String(stillOpen)} open`}
        </span>
      </summary>
      <Branch nodes={stack} server={server} theme={theme} root />
    </details>
  )
}

function Branch({
  nodes,
  server,
  theme,
  root = false,
}: {
  readonly nodes: readonly StackNode[]
  readonly server: CanvasServer | null
  readonly theme: ThemePreference
  readonly root?: boolean
}) {
  return (
    <ul className={root ? 'mt-2 flex flex-col gap-1' : 'ml-2 mt-1 flex flex-col gap-1 border-l pl-3'}>
      {nodes.map(({ pr, children }) => (
        <li key={pr.url} data-pr={pr.number ?? ''} data-pr-kind={pr.kind}>
          <Row pr={pr} server={server} theme={theme} />
          {children.length > 0 && <Branch nodes={children} server={server} theme={theme} />}
        </li>
      ))}
    </ul>
  )
}

function Row({
  pr,
  server,
  theme,
}: {
  readonly pr: PullRequest
  readonly server: CanvasServer | null
  readonly theme: ThemePreference
}) {
  const { label, note } = describePullRequest(pr)
  const state = pr.state === 'unknown' ? null : pr.state === 'open' && pr.draft ? { tone: 'idle' as const, word: 'draft' } : STATE[pr.state]
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
      <a href={pr.url} target="_blank" rel="noreferrer" className="font-medium hover:underline" data-action="open-pr">
        {label}
        {pr.number !== null && <span className="ml-1 font-mono text-xs text-muted-foreground">#{pr.number}</span>}
      </a>
      <span className="text-xs text-muted-foreground">{note}</span>
      {state !== null && <Chip tone={state.tone}>{state.word}</Chip>}
      <span className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={`${pr.head} into ${pr.base}`}>
        into {pr.base}
      </span>
      {server !== null && pr.number !== null && (
        <a
          href={canvasHref(server, pr.number, theme)}
          target="_blank"
          rel="noreferrer"
          className="ml-auto text-xs font-medium text-primary hover:underline"
          data-action="open-canvas"
        >
          Review canvas
        </a>
      )}
    </div>
  )
}

const REFUSED: Readonly<Record<string, string>> = {
  cli_missing: 'pr-review is not installed on this machine.',
  server_failed: 'The review server did not start. Its output is in .vinta-ai-maestro/pr-review.log.',
  open_failed: 'pr-review could not add this project. Run `pr-review doctor` in the project to see why.',
  operator_only: 'Only the person at this page can start the review server.',
}

/**
 * The page's line about PR Review Canvas, shown while the canvas links are
 * not: the install command when the CLI is missing, **Start review server**
 * when no server is known. Starting is the one thing here that runs anything,
 * and it runs only on the click.
 */
export function CanvasBar({
  canvas,
  start,
  onStarted,
}: {
  readonly canvas: CanvasStatus
  readonly start: () => Promise<CanvasStatus>
  readonly onStarted: (canvas: CanvasStatus) => void
}) {
  const [busy, setBusy] = useState(false)
  const [refused, setRefused] = useState<string | null>(null)
  if (canvas.server !== null) return null
  if (!canvas.installed) {
    return (
      <Hint data-canvas="missing">
        Each pull request can open as a review canvas here once{' '}
        <a href="https://github.com/vintasoftware/pr-review-canvas" target="_blank" rel="noreferrer" className="underline">
          PR Review Canvas
        </a>{' '}
        is installed: <code className="font-mono">{canvas.install}</code>
      </Hint>
    )
  }
  const run = async (): Promise<void> => {
    setBusy(true)
    setRefused(null)
    try {
      onStarted(await start())
    } catch (error) {
      const code = error instanceof FeatureRefused ? error.code : ''
      setRefused(REFUSED[code] ?? 'The review server could not be started.')
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-3" data-canvas="stopped">
      <Button variant="outline" size="sm" disabled={busy} onClick={() => void run()} data-action="canvas-start">
        {busy ? 'Starting…' : 'Start review server'}
      </Button>
      <Hint>Adds this project to your pr-review server, so each pull request opens as a review canvas.</Hint>
      {refused !== null && <ErrorNote className="basis-full">{refused}</ErrorNote>}
    </div>
  )
}
