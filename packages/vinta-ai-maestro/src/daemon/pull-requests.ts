/**
 * §26's half of the wire: every pull request maestro opened in this project,
 * and where the person's PR Review Canvas serves them.
 *
 * The list is read, never asked for. A run's PRs are its `node_pr` and
 * `run_pr` rows, and a stage's is its share record (§24.4); both were written
 * when the PR opened. The page joins the rows to its features by the run's
 * workflow and the stage's session, and draws the stack from `base` and
 * `head`, so this module answers only what the journal and the records hold.
 *
 * **Whether a PR is still open is the forge's to say**, and asking is one `gh`
 * call per PR. So the list never waits on it: it answers with what was last
 * heard and asks again behind the response, one PR at a time, for the ones
 * whose answer has aged. A merged PR is not asked about again.
 *
 * What leaves here is identifiers: branch names, ids, a forge URL and a
 * loopback address. `gh`'s words and the canvas server's output never do (§11).
 */
import type { Context, Hono } from 'hono'

import type { SharedPullRequest } from '../authoring/share.ts'
import { prNumberOf } from '../integration/pr.ts'
import { CANVAS_INSTALL, type CanvasRefusal, type ReviewCanvas } from '../integration/review-canvas.ts'
import type { Journal } from '../journal/journal.ts'
import type { Forge, PrState } from '../landing/land.ts'
import { nullLogger, type Logger } from '../log/index.ts'
import type { CanvasStatus, PullRequest, PullRequestListResponse } from './schemas.ts'

export interface PullRequestRoutesOptions {
  readonly journal: Journal
  /** A phase's display name in its run's frozen workflow, or null. */
  readonly nameOf: (runId: string, nodeId: string) => string | null
  /** §24's stage PRs. Absent on a process that hosts no authoring. */
  readonly shared?: () => readonly SharedPullRequest[]
  readonly forge: Forge
  /** Absent on a run's own job: the routes that start a server are then not routes. */
  readonly canvas?: ReviewCanvas
  /** The person at the page, not a coordinator, a device or a scoped token. */
  readonly isOperator: (c: Context) => boolean
  readonly logger?: Logger
  readonly now?: () => number
}

const CANVAS_STATUS: Record<CanvasRefusal, 409 | 502> = {
  cli_missing: 409,
  server_failed: 502,
  open_failed: 502,
}

/** How long an answer about a PR is reused. A merged PR's is kept: it does not reopen. */
const STATE_TTL_MS: Record<PrState | 'unknown', number> = {
  open: 60_000,
  unknown: 60_000,
  closed: 600_000,
  merged: Number.POSITIVE_INFINITY,
}

/** Only a forge URL reaches the page as a link: both sources are read off disk. */
const FORGE_URL = /^https:\/\//

interface Known {
  readonly state: PrState | 'unknown'
  readonly draft: boolean | null
  readonly at: number
}

/** What the forge last said about each PR, refreshed one at a time behind the list. */
class PullRequestStates {
  readonly #forge: Forge
  readonly #now: () => number
  readonly #known = new Map<string, Known>()
  readonly #queued = new Set<string>()
  #working = false

  constructor(forge: Forge, now: () => number) {
    this.#forge = forge
    this.#now = now
  }

  get(url: string): Known | undefined {
    return this.#known.get(url)
  }

  /** Asks again about every listed PR whose answer has aged, without waiting. */
  refresh(urls: readonly string[]): void {
    const now = this.#now()
    for (const url of urls) {
      const known = this.#known.get(url)
      if (known === undefined || now - known.at >= STATE_TTL_MS[known.state]) this.#queued.add(url)
    }
    if (!this.#working && this.#queued.size > 0) void this.#work()
  }

  async #work(): Promise<void> {
    this.#working = true
    try {
      for (;;) {
        const [url] = this.#queued
        if (url === undefined) return
        this.#queued.delete(url)
        // `ghForge` answers null rather than throwing; a fake that throws reads the same.
        const view = await this.#forge.view(url).catch(() => null)
        this.#known.set(url, { state: view?.state ?? 'unknown', draft: view?.draft ?? null, at: this.#now() })
      }
    } finally {
      this.#working = false
    }
  }
}

export function registerPullRequestRoutes(app: Hono, options: PullRequestRoutesOptions): void {
  const { journal, canvas } = options
  const log = options.logger ?? nullLogger()
  const now = options.now ?? Date.now
  const states = new PullRequestStates(options.forge, now)

  const canvasStatus = async (): Promise<CanvasStatus | null> =>
    canvas === undefined ? null : { installed: await canvas.installed(), install: CANVAS_INSTALL, server: await canvas.server() }

  app.get('/api/pull-requests', async (c) => {
    const listed = [...runPullRequests(journal, options.nameOf), ...stagePullRequests(options.shared?.() ?? [])]
    states.refresh(listed.map((pr) => pr.url))
    const pullRequests = listed.map((pr): PullRequest => {
      const known = states.get(pr.url)
      return { ...pr, state: known?.state ?? 'unknown', draft: known?.draft ?? pr.draft }
    })
    return c.json({ pullRequests, canvas: await canvasStatus() } satisfies PullRequestListResponse)
  })

  if (canvas === undefined) return

  /** Maestro Desktop asks this to tell a canvas link from any other (§26.3). */
  app.get('/api/pr-review', async (c) => c.json((await canvasStatus()) as CanvasStatus))

  /**
   * The page's **Start review server**: adds the checkout to the running
   * pr-review server, starting one when none runs. The one route here that
   * runs anything, and so the operator's alone.
   */
  app.post('/api/pr-review/start', async (c) => {
    if (!options.isOperator(c)) return c.json({ error: 'operator_only', issues: null }, 403)
    const started = await canvas.start()
    log.info('review_canvas.start', { ok: started.ok, ...(started.ok ? {} : { code: started.code }) })
    if (!started.ok) return c.json({ error: started.code, issues: null }, CANVAS_STATUS[started.code])
    return c.json((await canvasStatus()) as CanvasStatus)
  })
}

type Listed = Omit<PullRequest, 'state'>

/**
 * Each run's PRs, one per phase, integration branch and plan. A retried phase
 * journals its PR again, so the newest row with a URL stands for it.
 */
function runPullRequests(journal: Journal, nameOf: PullRequestRoutesOptions['nameOf']): Listed[] {
  const workflowOf = new Map(journal.runs().map((run) => [run.id, run.workflow_id]))
  const found = new Map<string, Listed>()
  for (const event of journal.pullRequests()) {
    if (event.type !== 'node_pr' && event.type !== 'run_pr') continue
    const { url, base, head } = event.payload
    const workflowId = workflowOf.get(event.runId)
    if (url === undefined || !FORGE_URL.test(url) || workflowId === undefined) continue
    const nodeId = event.type === 'node_pr' ? event.nodeId : null
    const kind = event.type === 'run_pr' ? 'plan' : (event.payload.kind ?? 'phase')
    found.set(`${event.runId}\n${kind}\n${nodeId ?? ''}`, {
      url,
      number: prNumberOf(url) ?? null,
      kind,
      base,
      head,
      run: { runId: event.runId, workflowId, nodeId, name: nodeId === null ? null : nameOf(event.runId, nodeId) },
      stage: null,
      // A run's rows do not say; the forge's answer does, once it is in.
      draft: false,
    })
  }
  return [...found.values()]
}

function stagePullRequests(shared: readonly SharedPullRequest[]): Listed[] {
  return shared
    .filter((share) => FORGE_URL.test(share.url))
    .map((share) => ({
      url: share.url,
      number: share.number ?? prNumberOf(share.url) ?? null,
      kind: 'stage' as const,
      base: share.base,
      head: share.branch,
      run: null,
      stage: { session: share.session, stage: share.stage },
      draft: share.draft,
    }))
}
