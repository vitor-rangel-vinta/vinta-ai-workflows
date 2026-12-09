/**
 * PR Review Canvas (§26): where the person's own `pr-review` serves this
 * checkout's reviews, so a pull request's canvas opens from the Features page.
 *
 * **pr-review-canvas is the person's, not maestro's.** Nothing here imports
 * it and nothing installs it: a machine without the CLI answers `cli_missing`
 * and the page prints the install command, as it does for `gh` (§24.3). The
 * canvases, the review state and the server's own files stay where the tool
 * keeps them. Maestro asks the CLI one question, "where is this checkout
 * served", and builds a link from the answer.
 *
 * **One server serves every project.** `pr-review serve` is shared across the
 * person's projects, unlike §22.3's prototype server, which is one session's.
 * So a server that already runs is used as it is and never stopped, and only
 * the one this process had to start is stopped with it.
 *
 * **Nothing starts on its own.** The server is started, and the checkout added
 * to it, from the page's button and from nothing else: a `ui` restart, a
 * finished run or a listed pull request starts nothing.
 *
 * **The CLI's environment carries no maestro token.** `pr-review open` hands
 * the shell's environment to its server, which runs `gh` and the chat agent
 * under it. The `ui`'s own `VINTA_AI_MAESTRO_*` variables are left out.
 */
import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { killTree } from '../authoring/prototype-server.ts'
import { nullLogger, type Logger } from '../log/index.ts'

/** Printed when `pr-review` is not on PATH. Maestro never installs it. */
export const CANVAS_INSTALL = 'npm install -g @vintasoftware/pr-review-canvas'

export const CANVAS_LOG = 'pr-review.log'

/** The prefix every project path on the shared server starts with. */
const PROJECTS_PREFIX = '/r/'
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

const OPEN_TIMEOUT_MS = 40_000
const START_TIMEOUT_MS = 30_000
const START_POLL_MS = 500
const HEALTH_TIMEOUT_MS = 1_500
/** How long an answer about the CLI or the server is reused. */
const INSTALLED_TTL_MS = 30_000
const HEALTH_TTL_MS = 5_000

/** Where the checkout's reviews are served: `<origin><basePath>review/<number>`. */
export interface CanvasServer {
  /** `http://localhost:<port>`, loopback only. */
  readonly origin: string
  /** `/r/<owner>/<repo>/`, with its trailing slash. */
  readonly basePath: string
}

export type CanvasRefusal = 'cli_missing' | 'server_failed' | 'open_failed'

export type CanvasResult = { readonly ok: true; readonly server: CanvasServer } | { readonly ok: false; readonly code: CanvasRefusal }

/** One CLI call's outcome: `missing` when the binary is not on PATH. */
export interface CliOutcome {
  readonly code: number | 'missing'
  readonly stdout: string
}

/** Runs `pr-review <args>` to its end. Tests pass a fake. */
export type CanvasCli = (args: readonly string[], options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv }) => Promise<CliOutcome>

export interface CanvasServeHandle {
  /** True once the process has ended, whatever its exit code. */
  readonly exited: () => boolean
  stop(): Promise<void>
}

/** Starts `pr-review serve` and returns at once. Null when the binary is not on PATH. Tests pass a fake. */
export type CanvasServe = (options: {
  readonly repoDir: string
  readonly env: NodeJS.ProcessEnv
  readonly logFile: string
}) => CanvasServeHandle | null

/** Whether the server at `origin` still serves `basePath`. Tests pass a fake. */
export type CanvasProbe = (server: CanvasServer) => Promise<boolean>

export interface ReviewCanvasOptions {
  readonly repoDir: string
  /** Where the server this process starts writes its output: review data, never the daemon log's. */
  readonly logFile: string
  readonly cli?: CanvasCli
  readonly serve?: CanvasServe
  readonly probe?: CanvasProbe
  readonly env?: NodeJS.ProcessEnv
  readonly logger?: Logger
  readonly now?: () => number
  /** Between two looks for a server that is starting. Shortened in tests. */
  readonly pollMs?: number
  readonly startTimeoutMs?: number
}

/** The environment the CLI and its server run under: the `ui`'s, less maestro's own variables. */
export function canvasEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !/^(VITE_)?VINTA_AI_MAESTRO_/.test(name)))
}

/**
 * The server and base path in the URL `pr-review open --json` printed, or null
 * for anything that is not a project's start page on a loopback server.
 */
export function serverOf(url: unknown): CanvasServer | null {
  if (typeof url !== 'string') return null
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' || !LOOPBACK.has(parsed.hostname)) return null
  const { pathname } = parsed
  if (!pathname.startsWith(PROJECTS_PREFIX) || !pathname.endsWith('/start')) return null
  const basePath = pathname.slice(0, -'start'.length)
  if (basePath.length <= PROJECTS_PREFIX.length) return null
  return { origin: parsed.origin, basePath }
}

/** A pull request's review page on the server. */
export function reviewUrl(server: CanvasServer, number: number): string {
  return `${server.origin}${server.basePath}review/${String(number)}`
}

/** The last line of a command's output that is a JSON object, or null. */
function lastJson(stdout: string): Record<string, unknown> | null {
  for (const line of stdout.trim().split('\n').reverse()) {
    try {
      const value: unknown = JSON.parse(line)
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>
    } catch {
      // Not this line.
    }
  }
  return null
}

const runCli =
  (binary: string): CanvasCli =>
  (args, options) =>
    new Promise((done) => {
      execFile(binary, [...args], { cwd: options.cwd, env: options.env, timeout: OPEN_TIMEOUT_MS }, (error, stdout) => {
        if (error === null) return done({ code: 0, stdout })
        const code = (error as NodeJS.ErrnoException).code
        done({ code: code === 'ENOENT' ? 'missing' : typeof code === 'number' ? code : 1, stdout })
      })
    })

const serveCli =
  (binary: string): CanvasServe =>
  (options) => {
    mkdirSync(dirname(options.logFile), { recursive: true })
    writeFileSync(options.logFile, '', { mode: 0o600 })
    let child: ChildProcess
    try {
      child = spawn(binary, ['serve', '--no-open', '--repo', options.repoDir], {
        cwd: options.repoDir,
        detached: process.platform !== 'win32',
        shell: process.platform === 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...options.env, NO_COLOR: '1', FORCE_COLOR: '0' },
      })
    } catch {
      return null
    }
    let ended = false
    // Best-effort, as for the prototype server: a throw in a stream handler would be uncaught.
    const log = (chunk: Buffer): void => {
      try {
        appendFileSync(options.logFile, chunk)
      } catch {}
    }
    child.stdout?.on('data', log)
    child.stderr?.on('data', log)
    child.on('error', () => {
      ended = true
    })
    child.on('close', () => {
      ended = true
    })
    return {
      exited: () => ended,
      stop: () =>
        new Promise((stopped) => {
          if (ended) return stopped()
          child.once('close', () => stopped())
          killTree(child)
        }),
    }
  }

/** `GET /api/health` on the address the server binds, which lists the checkouts it serves. */
const probeHealth: CanvasProbe = async (server) => {
  try {
    const port = new URL(server.origin).port
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) })
    if (!response.ok) return false
    const body = (await response.json()) as { projects?: unknown }
    if (!Array.isArray(body.projects)) return false
    return body.projects.some((project: unknown) => {
      const slug = typeof project === 'object' && project !== null ? (project as { slug?: unknown }).slug : null
      return typeof slug === 'string' && `${PROJECTS_PREFIX}${slug.split('/').map(encodeURIComponent).join('/')}/` === server.basePath
    })
  } catch {
    return false
  }
}

/** This checkout on the person's pr-review server. One per `ui`. */
export class ReviewCanvas {
  readonly #options: ReviewCanvasOptions
  readonly #cli: CanvasCli
  readonly #serve: CanvasServe
  readonly #probe: CanvasProbe
  readonly #env: NodeJS.ProcessEnv
  readonly #log: Logger
  #server: CanvasServer | null = null
  /** The server this process started, if it had to. */
  #child: CanvasServeHandle | null = null
  #installed: { at: number; value: boolean } | null = null
  #healthy: { at: number; value: boolean } | null = null
  #starting: Promise<CanvasResult> | null = null

  constructor(options: ReviewCanvasOptions) {
    this.#options = options
    this.#cli = options.cli ?? runCli('pr-review')
    this.#serve = options.serve ?? serveCli('pr-review')
    this.#probe = options.probe ?? probeHealth
    this.#env = canvasEnv(options.env ?? process.env)
    this.#log = options.logger ?? nullLogger()
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now()
  }

  /** Whether `pr-review` is on PATH. */
  async installed(): Promise<boolean> {
    const now = this.#now()
    if (this.#installed !== null && now - this.#installed.at < INSTALLED_TTL_MS) return this.#installed.value
    // `--help` is the one invocation every version answers without a server or a repository.
    const { code } = await this.#cli(['--help'], { cwd: this.#options.repoDir, env: this.#env })
    this.#installed = { at: now, value: code !== 'missing' }
    return this.#installed.value
  }

  /**
   * Where the checkout is served, if a start found it and the server still
   * lists it. A server that stopped, or a checkout taken off its list, reads
   * as none, and the page offers the start again.
   */
  async server(): Promise<CanvasServer | null> {
    const known = this.#server
    if (known === null) return null
    const now = this.#now()
    if (this.#healthy === null || now - this.#healthy.at >= HEALTH_TTL_MS) {
      this.#healthy = { at: now, value: await this.#probe(known) }
    }
    if (this.#healthy.value) return known
    if (this.#server === known) this.#server = null
    return null
  }

  /** Adds the checkout to the running server, starting one when none runs. Two requests start one. */
  start(): Promise<CanvasResult> {
    this.#starting ??= this.#start().finally(() => {
      this.#starting = null
    })
    return this.#starting
  }

  async #start(): Promise<CanvasResult> {
    const first = await this.#open()
    if (first !== 'not_running') return this.#settle(first)

    const child = this.#serve({ repoDir: this.#options.repoDir, env: this.#env, logFile: this.#options.logFile })
    if (child === null) return this.#settle('cli_missing')
    await this.#child?.stop()
    this.#child = child
    this.#log.info('review_canvas.server_starting', {})
    const deadline = this.#now() + (this.#options.startTimeoutMs ?? START_TIMEOUT_MS)
    while (this.#now() < deadline) {
      await new Promise((wait) => setTimeout(wait, this.#options.pollMs ?? START_POLL_MS))
      const next = await this.#open()
      if (next !== 'not_running') return this.#settle(next)
      // `serve` ends at once when another server took the port first; the next look finds that one.
    }
    await child.stop()
    if (this.#child === child) this.#child = null
    return this.#settle('server_failed')
  }

  #settle(outcome: CanvasServer | CanvasRefusal): CanvasResult {
    if (typeof outcome === 'string') {
      if (outcome === 'cli_missing') this.#installed = { at: this.#now(), value: false }
      this.#log.warn('review_canvas.start_refused', { code: outcome })
      return { ok: false, code: outcome }
    }
    this.#server = outcome
    this.#healthy = { at: this.#now(), value: true }
    this.#installed = { at: this.#now(), value: true }
    this.#log.info('review_canvas.started', { port: new URL(outcome.origin).port, own: this.#child !== null })
    return { ok: true, server: outcome }
  }

  /** `pr-review open --no-open --json`: the checkout's place on the running server. */
  async #open(): Promise<CanvasServer | 'not_running' | 'cli_missing' | 'open_failed'> {
    const { repoDir } = this.#options
    const { code, stdout } = await this.#cli(['open', '--no-open', '--json', '--repo', repoDir], { cwd: repoDir, env: this.#env })
    if (code === 'missing') return 'cli_missing'
    const answer = lastJson(stdout)
    if (code === 0) return serverOf(answer?.['url']) ?? 'open_failed'
    const error = answer?.['error']
    const refused = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : null
    return refused === 'SERVER_NOT_RUNNING' ? 'not_running' : 'open_failed'
  }

  /** Stops the server this process started. One the person started stays up. */
  async stop(): Promise<void> {
    const child = this.#child
    this.#child = null
    this.#server = null
    if (child === null) return
    await child.stop()
    this.#log.info('review_canvas.server_stopped', {})
  }
}
