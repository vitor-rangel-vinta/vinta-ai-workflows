/**
 * The Features page (§10) and the two-section bar around it: what a feature's
 * row joins from the other lists, the links it offers, and where the runs,
 * plans, editor and logs went.
 */
import { act, cleanup, render, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, test } from 'vitest'
import type { AuthoringRecord } from '../../src/authoring/wire.ts'
import type { FeatureListResponse, PlanListResponse, RunSummary } from '../../src/daemon/schemas.ts'
import { App } from '../src/App.tsx'
import type { ArchitecturesClient } from '../src/architectures-client.ts'
import type { AuthoringClient } from '../src/authoring-client.ts'
import { createClient } from '../src/client.ts'
import { joinFeatures } from '../src/Features.tsx'
import type { FeaturesClient } from '../src/features-client.ts'
import type { PlansClient } from '../src/plans-client.ts'
import { startStubDaemon, type StubDaemon } from './stub-daemon.ts'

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

describe('joinFeatures', () => {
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
})

function doubles(setUp = true) {
  const features: FeaturesClient = {
    list: async () => FOLDERS,
    document: async (id, name) => ({ id, name, path: `ai-plans/${id}/${name}`, kind: 'spec', text: '# Order tags\n\nTag orders.' }),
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
    }),
  } as unknown as AuthoringClient
  return { features, plans, architectures, authoring }
}

async function renderApp(hash: string, setUp = true) {
  daemon = await startStubDaemon({ runs: [run()], snapshots: {} })
  window.location.hash = hash
  return render(<App client={createClient(daemon.origin, daemon.token)} {...doubles(setUp)} />)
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
