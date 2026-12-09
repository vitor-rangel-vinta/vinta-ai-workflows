/**
 * §26: the pull requests maestro opened, as the Features page reads them, and
 * the bridge to the person's PR Review Canvas.
 *
 * The list is driven through the daemon with a journal written the way a run
 * writes it and a forge that answers from a table. The bridge is driven with a
 * fake `pr-review`: what is asserted is what a person relies on, that nothing
 * starts before the button, that a server already running is used and never
 * stopped, and that only a loopback address is ever handed to the page.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { startDaemon, type Daemon } from '../src/daemon/index.ts'
import { CanvasStatusSchema, PullRequestListResponseSchema, type PullRequestListResponse } from '../src/daemon/schemas.ts'
import {
  CANVAS_INSTALL,
  type CanvasCli,
  canvasEnv,
  type CanvasServe,
  ReviewCanvas,
  reviewUrl,
  serverOf,
} from '../src/integration/review-canvas.ts'
import { openJournal, type Journal } from '../src/journal/journal.ts'
import type { Forge } from '../src/landing/land.ts'
import { WorkflowSchema } from '../src/types.ts'

const temps: string[] = []
const open: { daemon: Daemon; journal: Journal }[] = []
afterEach(async () => {
  for (const { daemon, journal } of open.splice(0)) {
    await daemon.close()
    journal.close()
  }
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vinta-ai-maestro-prs-'))
  temps.push(dir)
  return dir
}

const WORKFLOW_ID = '2026-12-01-order-tags'
const P = (name: string): string => `plan/${WORKFLOW_ID}/${name}`
const pull = (n: number): string => `https://github.com/acme/shop/pull/${String(n)}`

function workflow() {
  return WorkflowSchema.parse({
    schema_version: 1,
    id: WORKFLOW_ID,
    base_branch: 'main',
    defaults: { harness: 'claude-code', model: 'opus' },
    resources: { lane: { capacity: 2, kind: 'worktree' } },
    gates: { unit: { cmd: 'true' } },
    nodes: [
      { id: 'p1', name: 'Tag model', prompt_ref: 'plan.md#1', gates: ['unit'] },
      { id: 'p2', name: 'Tag picker', prompt_ref: 'plan.md#2', gates: ['unit'] },
    ],
  })
}

/** A run as it journals its PRs: a retried phase, a PR that never opened, an integration branch, the plan. */
function journalled(dir: string): Journal {
  const journal = openJournal(dir)
  journal.createRun('r1', workflow())
  const phase = (nodeId: string, base: string, url?: string): void => {
    journal.append({
      runId: 'r1',
      nodeId,
      type: 'node_pr',
      payload: { kind: 'phase', opened: url !== undefined, base, head: P(`phase-${nodeId}`), ...(url === undefined ? { reason: 'failed' } : { url }) },
    })
  }
  phase('p1', P('base'), pull(1))
  // A second attempt answers with the PR the head already has.
  phase('p1', P('base'), pull(1))
  phase('p2', P('phase-p1'))
  phase('p2', P('phase-p1'), pull(2))
  journal.append({
    runId: 'r1',
    nodeId: 'p2',
    type: 'node_pr',
    payload: { kind: 'integration', opened: true, base: P('base'), head: P('integ-p2'), url: pull(3) },
  })
  journal.append({ runId: 'r1', type: 'run_pr', payload: { opened: true, base: 'main', head: P('wave-2'), url: pull(4) } })
  // Read off disk, so only a forge URL is ever a link.
  journal.append({ runId: 'r1', type: 'run_pr', payload: { opened: true, base: 'main', head: 'x', url: 'javascript:alert(1)' } })
  return journal
}

async function request(daemon: Daemon, path: string, init: { method?: string; token?: string | null } = {}) {
  const token = init.token === undefined ? daemon.token : init.token
  const response = await fetch(`${daemon.url}${path}`, {
    method: init.method ?? 'GET',
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
  })
  return { status: response.status, body: (await response.json()) as unknown }
}

async function listed(daemon: Daemon): Promise<PullRequestListResponse> {
  return PullRequestListResponseSchema.parse((await request(daemon, '/api/pull-requests')).body)
}

describe('the pull requests a project has', () => {
  it('lists each run PR once, with its stack and its run, behind the token', async () => {
    const journal = journalled(project())
    const asked: string[] = []
    const forge: Forge = {
      view: async (url) => {
        asked.push(url)
        return url === pull(1) ? { state: 'merged', head: '', base: '' } : { state: 'open', head: '', base: '', draft: url === pull(4) }
      },
      close: async () => true,
    }
    const daemon = await startDaemon({ journal, pollMs: 5, warn: () => {}, forge })
    open.push({ daemon, journal })

    expect((await request(daemon, '/api/pull-requests', { token: null })).status).toBe(401)
    const first = await listed(daemon)
    // A process with no bridge says so rather than claiming the CLI is missing.
    expect(first.canvas).toBeNull()
    expect(first.pullRequests.map((pr) => [pr.kind, pr.number, pr.base, pr.head, pr.run?.nodeId ?? null, pr.run?.name ?? null])).toEqual([
      ['phase', 1, P('base'), P('phase-p1'), 'p1', 'Tag model'],
      ['phase', 2, P('phase-p1'), P('phase-p2'), 'p2', 'Tag picker'],
      ['integration', 3, P('base'), P('integ-p2'), 'p2', 'Tag picker'],
      ['plan', 4, 'main', P('wave-2'), null, null],
    ])
    expect(first.pullRequests.every((pr) => pr.run?.workflowId === WORKFLOW_ID && pr.stage === null)).toBe(true)

    // The list never waits on the forge: its answers arrive behind the response.
    await expect.poll(async () => (await listed(daemon)).pullRequests.map((pr) => pr.state)).toEqual(['merged', 'open', 'open', 'open'])
    expect((await listed(daemon)).pullRequests.map((pr) => pr.draft)).toEqual([false, false, false, true])
    // Each PR was asked about once: an answer is reused while it is fresh, and a merged one for good.
    expect([...asked].sort()).toEqual([pull(1), pull(2), pull(3), pull(4)])
  })

  it('reads a PR the forge cannot answer for as unknown, and has no start route without a bridge', async () => {
    const journal = journalled(project())
    const daemon = await startDaemon({ journal, pollMs: 5, warn: () => {}, forge: { view: async () => null, close: async () => false } })
    open.push({ daemon, journal })
    expect((await listed(daemon)).pullRequests.every((pr) => pr.state === 'unknown')).toBe(true)
    expect((await request(daemon, '/api/pr-review/start', { method: 'POST' })).status).toBe(404)
    expect((await request(daemon, '/api/pr-review')).status).toBe(404)
  })
})

const START = 'http://localhost:3010/r/acme/shop/start'
const SERVER = { origin: 'http://localhost:3010', basePath: '/r/acme/shop/' }
const notRunning = { code: 1, stdout: `${JSON.stringify({ error: { code: 'SERVER_NOT_RUNNING', message: 'no pr-review server is running' } })}\n` }
const opened = { code: 0, stdout: `${JSON.stringify({ url: START, project: 'acme/shop', dataDir: '/x/.pr-review' })}\n` }

/** A `pr-review` whose `open` finds a server only while `up()` says one runs. */
function fakeCli(up: () => boolean): { cli: CanvasCli; calls: string[][]; envs: NodeJS.ProcessEnv[] } {
  const calls: string[][] = []
  const envs: NodeJS.ProcessEnv[] = []
  return {
    calls,
    envs,
    cli: async (args, options) => {
      calls.push([...args])
      envs.push(options.env)
      if (args[0] !== 'open') return { code: 0, stdout: '0.11.1\n' }
      return up() ? opened : notRunning
    },
  }
}

describe('the PR Review Canvas bridge', () => {
  it('reads only a project start page on a loopback server as an address', () => {
    expect(serverOf(START)).toEqual(SERVER)
    expect(serverOf('http://127.0.0.1:3011/r/acme/shop~wt/start')).toEqual({ origin: 'http://127.0.0.1:3011', basePath: '/r/acme/shop~wt/' })
    for (const url of [
      'https://localhost:3010/r/acme/shop/start',
      'http://evil.example/r/acme/shop/start',
      'http://localhost:3010/r/start',
      'http://localhost:3010/elsewhere/start',
      'http://localhost:3010/r/acme/shop/review/4',
      'not a url',
      null,
    ]) {
      expect(serverOf(url)).toBeNull()
    }
    expect(reviewUrl(SERVER, 42)).toBe('http://localhost:3010/r/acme/shop/review/42')
  })

  it('keeps maestro’s own variables out of the environment it hands the CLI', () => {
    expect(
      canvasEnv({ PATH: '/bin', GH_TOKEN: 'gh', VINTA_AI_MAESTRO_TOKEN: 'secret', VITE_VINTA_AI_MAESTRO_TOKEN: 'tab', VINTA_AI_MAESTRO_URL: 'u' }),
    ).toEqual({ PATH: '/bin', GH_TOKEN: 'gh' })
  })

  it('uses a server that already runs, and never stops it', async () => {
    const { cli, calls, envs } = fakeCli(() => true)
    let served = 0
    const canvas = new ReviewCanvas({
      repoDir: '/repo',
      logFile: '/unused',
      cli,
      serve: () => {
        served += 1
        return null
      },
      probe: async () => true,
      env: { PATH: '/bin', VINTA_AI_MAESTRO_TOKEN: 'secret' },
    })
    // Nothing is asked of the CLI but its presence until the button.
    expect(await canvas.installed()).toBe(true)
    expect(await canvas.server()).toBeNull()
    expect(calls).toEqual([['--help']])

    expect(await canvas.start()).toEqual({ ok: true, server: SERVER })
    expect(calls.at(-1)).toEqual(['open', '--no-open', '--json', '--repo', '/repo'])
    expect(envs.every((env) => env['VINTA_AI_MAESTRO_TOKEN'] === undefined)).toBe(true)
    expect(await canvas.server()).toEqual(SERVER)
    await canvas.stop()
    expect(served).toBe(0)
  })

  it('starts a server when none runs, once for two requests, and stops only its own', async () => {
    let running = false
    let stopped = 0
    const serve: CanvasServe = () => {
      running = true
      return {
        exited: () => !running,
        stop: async () => {
          running = false
          stopped += 1
        },
      }
    }
    const { cli } = fakeCli(() => running)
    let serves = 0
    const canvas = new ReviewCanvas({
      repoDir: '/repo',
      logFile: '/unused',
      cli,
      serve: (options) => {
        serves += 1
        return serve(options)
      },
      probe: async () => running,
      pollMs: 1,
    })
    const [a, b] = await Promise.all([canvas.start(), canvas.start()])
    expect(a).toEqual({ ok: true, server: SERVER })
    expect(b).toEqual(a)
    expect(serves).toBe(1)
    await canvas.stop()
    expect(stopped).toBe(1)
    expect(await canvas.server()).toBeNull()
  })

  it('forgets a server that stopped answering, and refuses without the CLI or a server that comes up', async () => {
    let alive = true
    const found = new ReviewCanvas({ repoDir: '/repo', logFile: '/unused', cli: fakeCli(() => true).cli, probe: async () => alive, now: (() => {
      let t = 0
      return () => (t += 10_000)
    })() })
    expect((await found.start()).ok).toBe(true)
    expect(await found.server()).toEqual(SERVER)
    alive = false
    expect(await found.server()).toBeNull()

    const missing = new ReviewCanvas({ repoDir: '/repo', logFile: '/unused', cli: async () => ({ code: 'missing', stdout: '' }) })
    expect(await missing.installed()).toBe(false)
    expect(await missing.start()).toEqual({ ok: false, code: 'cli_missing' })

    const never = new ReviewCanvas({
      repoDir: '/repo',
      logFile: '/unused',
      cli: fakeCli(() => false).cli,
      serve: () => ({ exited: () => false, stop: async () => {} }),
      pollMs: 1,
      startTimeoutMs: 20,
    })
    expect(await never.start()).toEqual({ ok: false, code: 'server_failed' })

    // An address that is not a loopback project page is refused, not handed on.
    const odd = new ReviewCanvas({
      repoDir: '/repo',
      logFile: '/unused',
      cli: async () => ({ code: 0, stdout: `${JSON.stringify({ url: 'http://evil.example/r/acme/shop/start' })}\n` }),
    })
    expect(await odd.start()).toEqual({ ok: false, code: 'open_failed' })
  })

  it('serves its state with the list, and starts only for the operator', async () => {
    const journal = journalled(project())
    let installed = false
    const cli: CanvasCli = async (args) => {
      if (!installed) return { code: 'missing', stdout: '' }
      return args[0] === 'open' ? opened : { code: 0, stdout: '0.11.1\n' }
    }
    let clock = 0
    const reviewCanvas = new ReviewCanvas({ repoDir: '/repo', logFile: '/unused', cli, probe: async () => true, now: () => (clock += 60_000) })
    const daemon = await startDaemon({ journal, pollMs: 5, warn: () => {}, forge: { view: async () => null, close: async () => false }, reviewCanvas })
    open.push({ daemon, journal })

    expect((await listed(daemon)).canvas).toEqual({ installed: false, install: CANVAS_INSTALL, server: null })
    const refused = await request(daemon, '/api/pr-review/start', { method: 'POST' })
    expect([refused.status, refused.body]).toEqual([409, { error: 'cli_missing', issues: null }])

    installed = true
    expect((await request(daemon, '/api/pr-review/start', { method: 'POST', token: null })).status).toBe(401)
    const started = await request(daemon, '/api/pr-review/start', { method: 'POST' })
    expect(started.status).toBe(200)
    expect(CanvasStatusSchema.parse(started.body)).toEqual({ installed: true, install: CANVAS_INSTALL, server: SERVER })
    expect(CanvasStatusSchema.parse((await request(daemon, '/api/pr-review')).body).server).toEqual(SERVER)
    expect((await listed(daemon)).canvas?.server).toEqual(SERVER)
  })
})
