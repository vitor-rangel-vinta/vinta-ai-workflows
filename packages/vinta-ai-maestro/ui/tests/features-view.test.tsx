/**
 * The Features page (§10) and the two-section bar around it: what a feature's
 * row joins from the other lists, the links it offers, and where the runs,
 * plans, editor and logs went.
 */
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, test } from 'vitest'
import type { AuthoringIndex, AuthoringRecord, CreateSessionRequest, Reference } from '../../src/authoring/wire.ts'
import type { CanvasStatus, FeatureListResponse, PlanListResponse, PullRequest, RunSummary } from '../../src/daemon/schemas.ts'
import { App } from '../src/App.tsx'
import type { ArchitecturesClient } from '../src/architectures-client.ts'
import type { AuthoringClient } from '../src/authoring-client.ts'
import { createClient } from '../src/client.ts'
import { joinFeatures } from '../src/Features.tsx'
import { newArtifactRequest } from '../src/NewArtifact.tsx'
import { FeatureRefused, type FeaturesClient } from '../src/features-client.ts'
import type { PlansClient } from '../src/plans-client.ts'
import { canvasHref, onLoopback, type StackNode, stackPullRequests } from '../src/pull-requests.ts'
import { startStubDaemon, type StubDaemon } from './stub-daemon.ts'

// Radix's checkbox measures itself with ResizeObserver when it sits in a form, and jsdom has none.
globalThis.ResizeObserver ??= class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
} as unknown as typeof ResizeObserver

const ID = '2026-12-01-order-tags'

const FOLDERS: FeatureListResponse = {
  plansDir: 'ai-plans',
  features: [
    {
      id: ID,
      title: 'Order tags',
      path: `ai-plans/${ID}`,
      documents: [
        { name: '2026-12-01-ORDER_TAGS_SPEC.md', path: `ai-plans/${ID}/2026-12-01-ORDER_TAGS_SPEC.md`, kind: 'spec' },
        { name: '2026-12-01-ORDER_TAGS_PLAN.md', path: `ai-plans/${ID}/2026-12-01-ORDER_TAGS_PLAN.md`, kind: 'plan' },
      ],
      updatedAt: 1_764_000_000_000,
    },
    { id: '2026-11-20-exports', title: null, path: 'ai-plans/2026-11-20-exports', documents: [], updatedAt: null },
  ],
}

const PLAN: PlanListResponse['plans'][number] = {
  id: ID,
  title: 'Order tags plan',
  planRef: `ai-plans/${ID}/2026-12-01-ORDER_TAGS_PLAN.md`,
  phases: 3,
  valid: true,
  status: 'open',
  openComments: 0,
  unsentComments: 0,
}

const run = (overrides: Partial<RunSummary> = {}): RunSummary => ({
  runId: 'run-1',
  workflowId: ID,
  status: 'running',
  baseBranch: 'main',
  startedAt: 2,
  endedAt: null,
  ...overrides,
})

const session = (overrides: Partial<AuthoringRecord> = {}): AuthoringRecord => ({
  version: 1,
  id: 'plan-20261201-abcdef',
  skill: 'plan-feature',
  harness: 'claude-code',
  model: 'claude-opus-5-5',
  effort: null,
  permission: 'auto',
  status: 'awaiting_review',
  vendor_session: 'v1',
  interview_dir: '.vinta-ai-maestro/authoring/plan-20261201-abcdef/interview',
  prompt: '',
  inputs: { spec: `ai-plans/${ID}/2026-12-01-ORDER_TAGS_SPEC.md` },
  artifacts: [],
  origin: null,
  review: null,
  prototype: null,
  approved_at: null,
  delivered: 0,
  round: null,
  reason: null,
  claim_failures: 0,
  out_of_scope: [],
  created_at: '2026-12-01T10:00:00.000Z',
  updated_at: '2026-12-01T10:00:00.000Z',
  ...overrides,
})

const P = (name: string): string => `plan/${ID}/${name}`
const pull = (number: number, overrides: Partial<PullRequest> = {}): PullRequest => ({
  url: `https://github.com/acme/shop/pull/${String(number)}`,
  number,
  kind: 'phase',
  base: 'main',
  head: P(`phase-${String(number)}`),
  run: { runId: 'run-0', workflowId: ID, nodeId: `p${String(number)}`, name: `Phase ${String(number)}` },
  stage: null,
  state: 'open',
  draft: false,
  ...overrides,
})

/** A shared spec, then a run: two phases stacked, an integration branch beside them, and the plan PR. */
const PULLS: readonly PullRequest[] = [
  pull(11, { head: P('phase-p1') }),
  pull(12, { base: P('phase-p1'), head: P('phase-p2'), state: 'merged' }),
  pull(13, { kind: 'integration', head: P('integ-p3') }),
  pull(14, { kind: 'plan', head: P('wave-2'), run: { runId: 'run-0', workflowId: ID, nodeId: null, name: null }, draft: true }),
  pull(9, { kind: 'stage', base: 'main', head: `spec/${ID}`, run: null, stage: { session: 'spec-20261130-cccccc', stage: 'spec' } }),
]

const SERVER = { origin: 'http://localhost:3010', basePath: '/r/acme/shop/' }
const CANVAS: CanvasStatus = { installed: true, install: 'npm install -g @vintasoftware/pr-review-canvas', server: null }

describe('stackPullRequests', () => {
  const shape = (nodes: readonly StackNode[]): unknown[] =>
    nodes.map((node) => (node.children.length === 0 ? node.pr.number : [node.pr.number, shape(node.children)]))

  test('puts each PR under the one whose head is its base, and a run under its plan PR', () => {
    // The stage PR leads; the run's unstacked PRs hang from the plan PR that lands them.
    expect(shape(stackPullRequests(PULLS))).toEqual([9, [14, [[11, [12]], 13]]])
  })

  test('with no plan PR the run’s own stacks are the roots, and a re-run’s row replaces the first', () => {
    const again = pull(11, { head: P('phase-p1'), state: 'merged', run: { runId: 'run-1', workflowId: ID, nodeId: 'p11', name: 'Phase 11' } })
    const stack = stackPullRequests([...PULLS.filter((pr) => pr.kind !== 'plan'), again])
    expect(shape(stack)).toEqual([9, [11, [12]], 13])
    expect(stack[1]?.pr.state).toBe('merged')
  })

  test('two branches based on each other still show', () => {
    const loop = [pull(1, { base: 'b', head: 'a', run: null }), pull(2, { base: 'a', head: 'b', run: null })]
    const numbers = (nodes: readonly StackNode[]): number[] =>
      nodes.flatMap((node) => [node.pr.number as number, ...numbers(node.children)])
    expect(numbers(stackPullRequests(loop)).sort()).toEqual([1, 2])
  })

  test('only a page on the daemon’s own computer is offered canvases', () => {
    expect(['localhost', '127.0.0.1', '[::1]', 'maestro.localhost'].map((host) => onLoopback(host))).toEqual([true, true, true, true])
    expect(['192.168.1.4', 'maestro.example.com', 'localhost.example.com'].map((host) => onLoopback(host))).toEqual([false, false, false])
  })

  test('a canvas link carries the theme in the canvas’s own words', () => {
    expect(canvasHref(SERVER, 12, 'system')).toBe('http://localhost:3010/r/acme/shop/review/12?theme=auto')
    expect(canvasHref(SERVER, 12, 'dark')).toBe('http://localhost:3010/r/acme/shop/review/12?theme=dark')
  })
})

describe('joinFeatures', () => {
  test('joins a run’s PRs by its workflow and a stage’s by its session, finished or not', () => {
    const spec = session({ id: 'spec-20261130-cccccc', skill: 'create-spec', inputs: {}, status: 'done', artifacts: [`ai-plans/${ID}/2026-12-01-ORDER_TAGS_SPEC.md`] })
    const stray = pull(30, { run: { runId: 'x', workflowId: 'no-such-feature', nodeId: 'p', name: null } })
    const { rows } = joinFeatures({
      features: FOLDERS,
      plans: [PLAN],
      architectures: [],
      sessions: [spec],
      // The run that opened them has ended, and is no longer the row's run.
      runs: [run({ runId: 'run-0', status: 'done' })],
      pullRequests: [...PULLS, stray],
    })
    expect(rows[0]?.run).toBe(null)
    expect(rows[0]?.pullRequests.map((pr) => pr.number)).toEqual([11, 12, 13, 14, 9])
    expect(rows[1]?.pullRequests).toEqual([])
  })

  test('joins the plan, the live run and the open sessions to their folder', () => {
    const spec = session({ id: 'spec-20261202-aaaaaa', skill: 'create-spec', inputs: {}, status: 'awaiting_answers' })
    const { rows, pending } = joinFeatures({
      features: FOLDERS,
      plans: [PLAN],
      architectures: [],
      sessions: [session(), spec, session({ id: 'plan-20261130-bbbbbb', status: 'done' })],
      runs: [run({ runId: 'old', status: 'done', startedAt: 1 }), run()],
    })
    expect(rows.map((row) => row.id)).toEqual([ID, '2026-11-20-exports'])
    const [tags] = rows
    expect(tags?.plan?.id).toBe(ID)
    expect(tags?.run?.runId).toBe('run-1')
    expect(tags?.sessions.map((s) => s.id)).toEqual(['plan-20261201-abcdef'])
    // A spec interview that has not written its folder yet; a finished session is left out.
    expect(pending.map((s) => s.id)).toEqual(['spec-20261202-aaaaaa'])
  })

  test('a flat legacy plan is a feature of its own, and a finished run is no link', () => {
    const legacy = { ...PLAN, id: 'old-plan', planRef: 'ai-plans/OLD_PLAN.md' }
    const { rows } = joinFeatures({
      features: { plansDir: 'ai-plans', features: [] },
      plans: [legacy],
      architectures: [],
      sessions: [],
      runs: [run({ workflowId: 'old-plan', status: 'done' })],
    })
    expect(rows.map((row) => [row.id, row.plan?.id, row.run])).toEqual([['old-plan', 'old-plan', null]])
  })
})

let daemon: StubDaemon | null = null

afterEach(async () => {
  cleanup()
  await daemon?.close()
  daemon = null
  window.location.hash = ''
  delete (globalThis as { __VINTA_AI_MAESTRO__?: unknown }).__VINTA_AI_MAESTRO__
  pulls = []
  canvas = null
  starts = 0
})

const SPEC_PATH = `ai-plans/${ID}/2026-12-01-ORDER_TAGS_SPEC.md`
const ARCH_PATH = `ai-plans/${ID}/${ID}.architecture.json`
const PROTO_PATH = 'prototypes/order-tags'
const OTHER_PLAN = 'ai-plans/2026-11-20-exports/2026-11-20-EXPORTS_PLAN.md'

const REFERENCES: readonly Reference[] = [
  { kind: 'spec', path: SPEC_PATH, feature: ID, title: 'Order tags', agreed: false },
  { kind: 'prototype', path: PROTO_PATH, feature: ID, title: 'Order tags', agreed: true },
  { kind: 'architecture', path: ARCH_PATH, feature: ID, title: 'Order tags — architecture', agreed: true },
  { kind: 'plan', path: `ai-plans/${ID}/2026-12-01-ORDER_TAGS_PLAN.md`, feature: ID, title: 'Order tags plan', agreed: false },
  { kind: 'plan', path: OTHER_PLAN, feature: '2026-11-20-exports', title: 'Exports plan', agreed: false },
]

/** What the start forms sent, so a test can read the request back. */
let created: CreateSessionRequest[] = []

/** What `/api/pull-requests` answers in these tests, and how often the review server was asked for. */
let pulls: readonly PullRequest[] = []
let canvas: CanvasStatus | null = null
let starts = 0

function doubles(setUp = true, index: Partial<AuthoringIndex> = {}) {
  const features: FeaturesClient = {
    list: async () => FOLDERS,
    document: async (id, name) => ({ id, name, path: `ai-plans/${id}/${name}`, kind: 'spec', text: '# Order tags\n\nTag orders.' }),
    pullRequests: async () => ({ pullRequests: [...pulls], canvas }),
    startCanvas: async () => {
      starts += 1
      if (canvas === null || !canvas.installed) throw new FeatureRefused('cli_missing')
      canvas = { ...canvas, server: SERVER }
      return canvas
    },
  }
  const plans = { list: async () => [PLAN] } as unknown as PlansClient
  const architectures = { list: async () => [] } as unknown as ArchitecturesClient
  const authoring = {
    index: async () => ({
      sessions: [session()],
      plansDir: 'ai-plans',
      skills: { 'create-spec': setUp, 'plan-architecture': setUp, 'plan-feature': setUp, 'build-prototype': false },
      bootstrap: 'npx vinta-ai-workflows install',
      setup: { skill: null, install: 'npx vinta-ai-workflows install', installer: false, scope: ['AGENTS.md', 'ai-tools'] },
      permission: 'auto',
      prototyping: { enabled: false, missing: null, prototypesDir: 'prototypes' },
      ...index,
    }),
    references: async () => REFERENCES,
    create: async (request: CreateSessionRequest) => {
      created.push(request)
      return session({ id: 'plan-20261209-cccccc', status: 'starting' })
    },
    // The form hands over to the new session's page, which this double does not serve.
    interview: () => ({}),
    detail: async () => {
      throw new Error('not served here')
    },
  } as unknown as AuthoringClient
  return { features, plans, architectures, authoring }
}

async function renderApp(hash: string, setUp = true, index: Partial<AuthoringIndex> = {}) {
  daemon = await startStubDaemon({ runs: [run()], snapshots: {} })
  window.location.hash = hash
  created = []
  return render(<App client={createClient(daemon.origin, daemon.token)} {...doubles(setUp, index)} />)
}

test('the bar has two sections, and Features is the home page', async () => {
  const page = await renderApp('')
  await waitFor(() => expect(page.container.querySelector(`[data-feature="${ID}"]`)).not.toBe(null))
  const nav = within(page.container.querySelector('nav') as HTMLElement)
  expect(nav.getAllByRole('link').map((link) => link.textContent)).toEqual(['Features', 'Project Settings'])
  expect(nav.getByRole('link', { name: 'Features' }).getAttribute('aria-current')).toBe('page')

  const element = page.container.querySelector(`[data-feature="${ID}"]`) as HTMLElement
  const card = within(element)
  const href = (link: string) => element.querySelector(`[data-feature-link="${link}"]`)?.getAttribute('href')
  expect(href('spec')).toBe(`#/features/${ID}/2026-12-01-ORDER_TAGS_SPEC.md`)
  expect(href('editor')).toBe(`#/editor/${ID}`)
  expect(href('plan')).toBe(`#/plans/${ID}`)
  await waitFor(() => expect(href('run')).toBe('#/runs/run-1'))
  expect(card.getByRole('link', { name: /plan-feature/ }).getAttribute('href')).toBe('#/authoring/plan-20261201-abcdef')
  // New feature is the page's action now, and the runs list is a link from it.
  expect(within(page.container).getByRole('link', { name: 'New feature' }).getAttribute('href')).toBe('#/authoring')
  expect(within(page.container).getByRole('link', { name: 'All runs' }).getAttribute('href')).toBe('#/runs')
})

describe('a feature’s pull requests', () => {
  const card = (page: { container: HTMLElement }) => page.container.querySelector(`[data-feature="${ID}"]`) as HTMLElement

  test('show as a stack with each one’s state, and no canvas link until a server is known', async () => {
    pulls = PULLS.filter((pr) => pr.stage === null)
    canvas = CANVAS
    const page = await renderApp('')
    await waitFor(() => expect(card(page).querySelector('[data-pull-requests="4"]')).not.toBe(null))
    const stack = card(page).querySelector('[data-pull-requests]') as HTMLElement
    expect(stack.querySelector('summary')?.textContent).toBe('4 pull requests · 3 open')
    // The plan PR is the root, and the second phase sits under the first.
    const plan = stack.querySelector('[data-pr-kind="plan"]') as HTMLElement
    expect(plan.parentElement?.parentElement).toBe(stack)
    expect(plan.querySelector('[data-pr="11"] [data-pr="12"]')).not.toBe(null)
    expect(within(plan.querySelector('[data-pr="12"]') as HTMLElement).getByText('merged')).not.toBe(null)
    // A draft says so in place of "open".
    expect(plan.querySelector(':scope > div .chip')?.textContent).toBe('draft')
    const link = plan.querySelector('[data-pr="11"] [data-action="open-pr"]') as HTMLAnchorElement
    expect([link.getAttribute('href'), link.target, link.rel]).toEqual(['https://github.com/acme/shop/pull/11', '_blank', 'noreferrer'])
    expect(page.container.querySelector('[data-action="open-canvas"]')).toBe(null)

    // Nothing was started by listing; the button starts it, and the links appear.
    expect(starts).toBe(0)
    fireEvent.click(page.container.querySelector('[data-action="canvas-start"]') as Element)
    await waitFor(() => expect(page.container.querySelector('[data-action="open-canvas"]')).not.toBe(null))
    expect(starts).toBe(1)
    const open = plan.querySelector('[data-pr="11"] [data-action="open-canvas"]') as HTMLAnchorElement
    expect(open.getAttribute('href')).toMatch(/^http:\/\/localhost:3010\/r\/acme\/shop\/review\/11\?theme=(auto|light|dark)$/)
    expect(open.target).toBe('_blank')
    expect(page.container.querySelector('[data-canvas]')).toBe(null)
  })

  test('without the CLI the page prints the install command and offers no start', async () => {
    pulls = PULLS
    canvas = { ...CANVAS, installed: false }
    const page = await renderApp('')
    await waitFor(() => expect(page.container.querySelector('[data-canvas="missing"]')).not.toBe(null))
    expect(page.container.querySelector('[data-canvas="missing"]')?.textContent).toContain('npm install -g @vintasoftware/pr-review-canvas')
    expect(page.container.querySelector('[data-action="canvas-start"]')).toBe(null)
  })

  test('a project with no pull requests says nothing about canvases', async () => {
    canvas = CANVAS
    const page = await renderApp('')
    await waitFor(() => expect(card(page)).not.toBe(null))
    expect(page.container.querySelector('[data-canvas], [data-pull-requests]')).toBe(null)
  })
})

test("a feature's document opens on its own page", async () => {
  const page = await renderApp(`#/features/${ID}/2026-12-01-ORDER_TAGS_SPEC.md`)
  await waitFor(() => expect(page.container.querySelector('[data-view="feature-document"] h1, [data-view="feature-document"] .markdown h1')).not.toBe(null))
  expect(page.container.textContent).toContain('Tag orders.')
  expect(page.container.textContent).toContain(`ai-plans/${ID}/2026-12-01-ORDER_TAGS_SPEC.md`)
})

test('the logs are a tab of Project Settings', async () => {
  const page = await renderApp('#/logs')
  const nav = within(page.container.querySelector('nav') as HTMLElement)
  await waitFor(() => expect(nav.getByRole('link', { name: 'Project Settings' }).getAttribute('aria-current')).toBe('page'))
  const tabs = within(page.container).getByRole('tablist', { name: 'Project Settings' })
  expect(within(tabs).getByRole('tab', { name: 'Logs' }).getAttribute('aria-selected')).toBe('true')
  act(() => within(tabs).getByRole('tab', { name: 'Configuration' }).click())
  await waitFor(() => expect(window.location.hash).toBe('#/settings'))
})

/**
 * A project with no `create-spec` skill is not set up: its Features page has
 * nothing to start a feature with, and its settings file is what setup writes.
 * Opening either lands on the setup page, and the bar offers that alone.
 */
describe('a project that is not set up', () => {
  for (const hash of ['', '#/features', '#/settings']) {
    test(`goes to the setup page from ${hash === '' ? 'the home page' : hash}`, async () => {
      const page = await renderApp(hash, false)
      await waitFor(() => expect(window.location.hash).toBe('#/authoring'))
      await waitFor(() => expect(page.container.querySelector('[data-view="authoring"]')).not.toBe(null))
      expect(page.container.querySelector('[data-view="features"], [data-view="settings"]')).toBe(null)
      const nav = within(page.container.querySelector('nav') as HTMLElement)
      expect(nav.getAllByRole('link').map((link) => link.textContent)).toEqual(['Project setup'])
      expect(nav.getByRole('link', { name: 'Project setup' }).getAttribute('aria-current')).toBe('page')
    })
  }

  test('never shows its Features page on the way', async () => {
    const page = await renderApp('', false)
    // Before the setup check answers, the gated page renders nothing at all.
    expect(page.container.querySelector(`[data-feature="${ID}"]`)).toBe(null)
    await waitFor(() => expect(window.location.hash).toBe('#/authoring'))
    expect(page.container.querySelector(`[data-feature="${ID}"]`)).toBe(null)
  })

  test('keeps its run pages, which a link may still name', async () => {
    const page = await renderApp('#/runs', false)
    await waitFor(() => expect(within(page.container.querySelector('nav') as HTMLElement).getByRole('link', { name: 'Project setup' })).not.toBe(null))
    expect(window.location.hash).toBe('#/runs')
  })
})

test('the bar wears the brand in a browser, and leaves it to Maestro Desktop inside the app', async () => {
  const browser = await renderApp('')
  expect(browser.container.querySelector('[data-brand]')).not.toBe(null)
  cleanup()
  await daemon?.close()
  ;(globalThis as { __VINTA_AI_MAESTRO__?: unknown }).__VINTA_AI_MAESTRO__ = { token: 'from-app' }
  const app = await renderApp('')
  expect(app.container.querySelector('[data-brand]')).toBe(null)
})

/**
 * New Prototype, New Architecture Plan and New Development Plan (§10): from
 * the page with any references picked, or from a card with the feature's own.
 */
describe('starting a prototype, an architecture or a plan', () => {
  const PROTOTYPING = { prototyping: { enabled: true, missing: null, prototypesDir: 'prototypes' } } as const

  // The header's menu renders in a portal, outside the page's container, and
  // only once opened; Radix opens it from the keyboard as well as the pointer.
  const openNewMenu = (page: { container: HTMLElement }) => {
    const trigger = page.container.querySelector('[data-features="new"] [data-action="new-menu"]') as Element
    fireEvent.keyDown(trigger, { key: 'Enter' })
  }

  test('New feature is one click; the menu beside it and every card offer the three', async () => {
    const page = await renderApp('', true, PROTOTYPING)
    await waitFor(() => expect(page.container.querySelector(`[data-feature="${ID}"]`)).not.toBe(null))
    const href = (selector: string) => document.querySelector(selector)?.getAttribute('href')
    expect(href('[data-features="new"] [data-action="new-feature"]')).toBe('#/authoring')
    expect(document.querySelector('[data-action="new-plan"]')).toBe(null)
    openNewMenu(page)
    await waitFor(() => expect(href('[data-action="new-prototype"]')).toBe('#/new/prototype'))
    expect(href('[data-action="new-architecture"]')).toBe('#/new/architecture')
    expect(href('[data-action="new-plan"]')).toBe('#/new/plan')
    expect(document.querySelector('[data-unavailable]')).toBe(null)
    const card = `[data-feature="${ID}"]`
    expect(href(`${card} [data-action="feature-new-prototype"]`)).toBe(`#/new/prototype/${ID}`)
    expect(href(`${card} [data-action="feature-new-architecture"]`)).toBe(`#/new/architecture/${ID}`)
    expect(href(`${card} [data-action="feature-new-plan"]`)).toBe(`#/new/plan/${ID}`)
  })

  test('an action the project cannot start is shown disabled, with what it is missing', async () => {
    const page = await renderApp('')
    await waitFor(() => expect(page.container.querySelector(`[data-feature="${ID}"]`)).not.toBe(null))
    const onCard = page.container.querySelector(`[data-feature="${ID}"] [data-action="feature-new-prototype"]`) as HTMLButtonElement
    expect(onCard.disabled).toBe(true)
    expect(onCard.title).toContain('integrations.prototype-lab: enabled')
    openNewMenu(page)
    await waitFor(() => expect(document.querySelector('[data-action="new-prototype"]')).not.toBe(null))
    const item = document.querySelector('[data-action="new-prototype"]') as HTMLElement
    expect(item.tagName).not.toBe('A')
    expect(item.getAttribute('data-unavailable')).toBe('prototype')
    expect(item.hasAttribute('data-disabled')).toBe(true)
    expect(item.textContent).toContain('New Prototype')
    expect(item.textContent).toContain('Prototyping is off')
    expect(document.querySelector('[data-action="new-plan"]')?.getAttribute('href')).toBe('#/new/plan')
  })

  test('the start form says why it cannot start, and offers no start', async () => {
    const page = await renderApp('#/new/prototype')
    await waitFor(() => expect(page.container.querySelector('[data-new-artifact="unavailable"]')).not.toBe(null))
    fireEvent.change(page.container.querySelector('[data-field="prompt"]') as Element, { target: { value: 'Tags.' } })
    fireEvent.change(page.container.querySelector('[data-field="model"]') as Element, { target: { value: 'opus' } })
    expect((page.container.querySelector('[data-action="start-new-artifact"]') as HTMLButtonElement).disabled).toBe(true)
  })

  test("from a card, the feature's artifacts come along with nothing picked", async () => {
    const page = await renderApp(`#/new/architecture/${ID}`)
    await waitFor(() => expect(page.container.querySelector('[data-new-artifact="spec"]')?.textContent).toContain(SPEC_PATH))
    const ticked = [...page.container.querySelectorAll('[data-field="reference"][data-state="checked"]')].map((box) =>
      box.getAttribute('data-reference'),
    )
    expect(ticked).toEqual([PROTO_PATH, ARCH_PATH, `ai-plans/${ID}/2026-12-01-ORDER_TAGS_PLAN.md`])
    fireEvent.change(page.container.querySelector('[data-field="model"]') as Element, { target: { value: 'opus' } })
    const start = page.container.querySelector('[data-action="start-new-artifact"]') as HTMLButtonElement
    await waitFor(() => expect(start.disabled).toBe(false))
    fireEvent.click(start)
    await waitFor(() => expect(created).toHaveLength(1))
    // The spec's agreed prototype is the architecture's input; the rest is reading.
    expect(created[0]).toEqual({
      skill: 'plan-architecture',
      harness: 'claude-code',
      model: 'opus',
      effort: null,
      prompt: '',
      spec: SPEC_PATH,
      prototype: PROTO_PATH,
      references: [ARCH_PATH, `ai-plans/${ID}/2026-12-01-ORDER_TAGS_PLAN.md`],
    })
    await waitFor(() => expect(window.location.hash).toBe('#/authoring/plan-20261209-cccccc'))
  })

  test('from the page, a picked spec brings its feature, and another feature can be added', async () => {
    const page = await renderApp('#/new/plan')
    await waitFor(() => expect(page.container.querySelector('[data-field="spec"]')).not.toBe(null))
    fireEvent.change(page.container.querySelector('[data-field="spec"]') as Element, { target: { value: SPEC_PATH } })
    fireEvent.click(page.container.querySelector(`[data-reference="${OTHER_PLAN}"]`) as Element)
    // Untick the feature's own plan: what is ticked is what goes.
    fireEvent.click(page.container.querySelector(`[data-reference="ai-plans/${ID}/2026-12-01-ORDER_TAGS_PLAN.md"]`) as Element)
    fireEvent.change(page.container.querySelector('[data-field="prompt"]') as Element, { target: { value: 'Ship behind a flag.' } })
    fireEvent.change(page.container.querySelector('[data-field="model"]') as Element, { target: { value: 'opus' } })
    fireEvent.click(page.container.querySelector('[data-action="start-new-artifact"]') as Element)
    await waitFor(() => expect(created).toHaveLength(1))
    expect(created[0]).toMatchObject({
      skill: 'plan-feature',
      prompt: 'Ship behind a flag.',
      spec: SPEC_PATH,
      prototype: PROTO_PATH,
      architecture: ARCH_PATH,
      references: [OTHER_PLAN],
    })
  })

  test('from the page, a prompt alone starts a plan with no spec', async () => {
    const page = await renderApp('#/new/plan')
    await waitFor(() => expect(page.container.querySelector('[data-field="spec"]')).not.toBe(null))
    const start = page.container.querySelector('[data-action="start-new-artifact"]') as HTMLButtonElement
    fireEvent.change(page.container.querySelector('[data-field="model"]') as Element, { target: { value: 'opus' } })
    expect(start.disabled).toBe(true)
    fireEvent.change(page.container.querySelector('[data-field="prompt"]') as Element, { target: { value: 'Bulk export.' } })
    fireEvent.click(start)
    await waitFor(() => expect(created).toHaveLength(1))
    expect(created[0]).toEqual({ skill: 'plan-feature', harness: 'claude-code', model: 'opus', effort: null, prompt: 'Bulk export.' })
  })

  test('a project that is not set up goes to setup from a start form too', async () => {
    await renderApp('#/new/plan', false)
    await waitFor(() => expect(window.location.hash).toBe('#/authoring'))
  })
})

describe('newArtifactRequest', () => {
  const choice = { harness: 'codex', model: 'gpt', effort: 'high' } as const
  const [spec, prototype, architecture, plan, other] = REFERENCES as [Reference, Reference, Reference, Reference, Reference]

  test("binds only the spec's own agreed artifacts, and only where the skill takes them", () => {
    const all = [prototype, architecture, plan, other]
    expect(newArtifactRequest('prototype', { spec, references: all, prompt: '', choice })).toMatchObject({
      skill: 'build-prototype',
      spec: spec.path,
      references: [PROTO_PATH, ARCH_PATH, plan.path, OTHER_PLAN],
    })
    const draft = { ...architecture, agreed: false }
    const request = newArtifactRequest('plan', { spec, references: [draft, prototype], prompt: '', choice })
    expect(request).toMatchObject({ prototype: PROTO_PATH, references: [ARCH_PATH] })
    expect(request).not.toHaveProperty('architecture')
  })

  test('with no spec, nothing is bound and every pick is a reference', () => {
    const request = newArtifactRequest('plan', { spec: null, references: [architecture, prototype], prompt: 'x', choice })
    expect(request).toEqual({ skill: 'plan-feature', harness: 'codex', model: 'gpt', effort: 'high', prompt: 'x', references: [ARCH_PATH, PROTO_PATH] })
  })
})
