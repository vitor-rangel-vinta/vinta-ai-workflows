/**
 * Reference material for a hosted session (§21.1), and a plan or architecture
 * started with no spec (§21.3): what `GET /api/authoring/references` lists, how
 * the create request's `references` are checked, and what reaches the agent's
 * opening prompt.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { afterAll, describe, expect, it } from 'vitest'

import { firstBrief, prototypeBrief } from '../src/authoring/brief.ts'
import { AuthoringHost } from '../src/authoring/host.ts'
import { readRecord } from '../src/authoring/record.ts'
import { checkReferences, listReferences } from '../src/authoring/references.ts'
import { type AuthoringRecord, MAX_REFERENCES, ReferencesResponseSchema } from '../src/authoring/wire.ts'
import { registerAuthoringRoutes } from '../src/daemon/authoring.ts'
import type { AgentEvent, AgentTask, HarnessAdapter, SpawnOutcome } from '../src/harness/adapter.ts'

const temps: string[] = []
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
})

const TAGS = '2026-12-01-order-tags'
const EXPORTS = '2026-11-20-exports'
const SPEC = `ai-plans/${TAGS}/2026-12-01-ORDER_TAGS_SPEC.md`
const ARCHITECTURE = `ai-plans/${TAGS}/${TAGS}.architecture.json`
const EXPORTS_PLAN = `ai-plans/${EXPORTS}/2026-11-20-EXPORTS_PLAN.md`
const PROTOTYPE = 'prototypes/order-tags'
const FIXTURES = join(import.meta.dirname, '..', '..', '..', 'tests', 'schema-fixtures', 'architecture.v1', 'valid')

/** A project with the three skills, two features and a prototype, plus a file outside both directories. */
function project(): { readonly repo: string; readonly store: string; readonly outside: string } {
  const repo = mkdtempSync(join(tmpdir(), 'vinta-ai-maestro-references-'))
  const outside = mkdtempSync(join(tmpdir(), 'vinta-ai-maestro-outside-'))
  temps.push(repo, outside)
  for (const skill of ['create-spec', 'plan-feature', 'plan-architecture']) {
    mkdirSync(join(repo, 'ai-tools', 'skills', skill), { recursive: true })
    writeFileSync(join(repo, 'ai-tools', 'skills', skill, 'SKILL.md'), `---\nname: ${skill}\n---\n`)
  }
  mkdirSync(join(repo, 'ai-plans', TAGS), { recursive: true })
  mkdirSync(join(repo, 'ai-plans', EXPORTS), { recursive: true })
  writeFileSync(join(repo, SPEC), '# Order tags\n\nTag orders.')
  // A real one, because a plan session's \`architecture\` input must parse (§23.4).
  const architecture = JSON.parse(readFileSync(join(FIXTURES, 'order-tags.json'), 'utf8')) as Record<string, unknown>
  writeFileSync(join(repo, ARCHITECTURE), JSON.stringify({ ...architecture, status: 'agreed' }))
  writeFileSync(join(repo, EXPORTS_PLAN), '# Exports plan\n')
  writeFileSync(join(repo, 'ai-plans', TAGS, 'notes.md'), '# Not an artifact\n')
  writeFileSync(join(repo, 'ai-plans', 'OLD_PLAN.md'), '# Old plan\n')
  mkdirSync(join(repo, PROTOTYPE), { recursive: true })
  writeFileSync(join(repo, PROTOTYPE, 'prototype.md'), '---\ntitle: "Order tags"\nstatus: Agreed\n---\n# Order tags\n')
  mkdirSync(join(repo, 'prototypes', 'scratch'), { recursive: true })
  mkdirSync(join(repo, 'src'))
  writeFileSync(join(repo, 'src', 'app.ts'), 'export {}\n')
  writeFileSync(join(outside, 'secret.md'), '# Not yours\n')
  return { repo, store: join(repo, '.vinta-ai-maestro'), outside }
}

/** An adapter whose every turn ends blocked: the opening prompt is what is under test. */
function blocked(): { readonly adapter: HarnessAdapter; readonly tasks: AgentTask[] } {
  const tasks: AgentTask[] = []
  const adapter: HarnessAdapter = {
    id: 'claude-code',
    capabilities: {
      inject: false,
      interrupt: true,
      resume: true,
      pty: false,
      permissionControl: true,
      autoCompact: true,
      backgroundWork: false,
    },
    preflight: async () => ({ installed: true, authenticated: true }),
    spawn: async (task): Promise<SpawnOutcome> => {
      tasks.push(task)
      async function* events(): AsyncGenerator<AgentEvent> {
        yield { type: 'session_started', sessionId: 'vendor-1' }
        yield { type: 'assistant_text', text: 'status: BLOCKED\nreason: test' }
        yield { type: 'session_ended', result: 'ok' }
      }
      return {
        ok: true,
        session: { id: 'vendor-1', events: events(), send: async () => {}, interrupt: async () => {}, kill: async () => {} },
      }
    },
  }
  return { adapter, tasks }
}

function app() {
  const { repo, store, outside } = project()
  const { adapter, tasks } = blocked()
  const host = new AuthoringHost({
    repoDir: repo,
    storeRoot: store,
    permission: 'auto',
    adapterFor: () => adapter,
    snapshot: async () => null,
  })
  const api = new Hono()
  registerAuthoringRoutes(api, { repoDir: repo, host, token: 'tok', isOperator: () => true })
  const call = async (method: string, path: string, body?: unknown) =>
    await api.request(path, {
      method,
      headers: { authorization: 'Bearer tok', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  const start = async (body: Record<string, unknown>) =>
    await call('POST', '/api/authoring', { harness: 'claude-code', model: 'opus', prompt: '', ...body })
  return { repo, store, outside, host, tasks, call, start }
}

describe('GET /api/authoring/references', () => {
  it('lists every spec, prototype, architecture and plan, by feature, with titles and agreement', async () => {
    const { call } = app()
    const response = await call('GET', '/api/authoring/references')
    expect(response.status).toBe(200)
    const { references } = ReferencesResponseSchema.parse(await response.json())
    expect(references).toEqual([
      { kind: 'spec', path: SPEC, feature: TAGS, title: 'Order tags', agreed: false },
      { kind: 'architecture', path: ARCHITECTURE, feature: TAGS, title: 'Order tags — architecture', agreed: true },
      { kind: 'plan', path: EXPORTS_PLAN, feature: EXPORTS, title: 'Exports plan', agreed: false },
      // A prototype no session ties to a feature, and a flat legacy plan. A folder with no prototype.md is none.
      { kind: 'prototype', path: PROTOTYPE, feature: null, title: 'Order tags', agreed: true },
      { kind: 'plan', path: 'ai-plans/OLD_PLAN.md', feature: null, title: 'Old plan', agreed: false },
    ])
  })

  it('files a prototype under the feature of the spec its session was built from', () => {
    const { repo } = project()
    const session = { skill: 'build-prototype', prototype: PROTOTYPE, inputs: { spec: SPEC } } as unknown as AuthoringRecord
    const listed = listReferences({ repoDir: repo, plansDir: 'ai-plans', prototypesDir: 'prototypes' }, [session])
    expect(listed.filter((ref) => ref.feature === TAGS).map((ref) => [ref.kind, ref.path])).toEqual([
      ['spec', SPEC],
      ['prototype', PROTOTYPE],
      ['architecture', ARCHITECTURE],
    ])
  })
})

describe('a session with references', () => {
  it('records them, minus what the session already works from, and names them in the opening prompt', async () => {
    const { start, host, store, tasks } = app()
    const created = await start({
      skill: 'plan-feature',
      spec: SPEC,
      architecture: ARCHITECTURE,
      references: [SPEC, PROTOTYPE, EXPORTS_PLAN, PROTOTYPE, ARCHITECTURE],
    })
    expect(created.status).toBe(201)
    const { session } = (await created.json()) as { session: AuthoringRecord }
    expect(session.inputs).toEqual({ spec: SPEC, architecture: ARCHITECTURE, references: [PROTOTYPE, EXPORTS_PLAN] })
    await host.idle()
    expect(readRecord(store, session.id)?.inputs.references).toEqual([PROTOTYPE, EXPORTS_PLAN])

    const prompt = (tasks[0] as AgentTask).prompt
    expect(prompt).toContain('**Reference material for your interview.**')
    expect(prompt).toContain(`- \`${PROTOTYPE}\``)
    expect(prompt).toContain(`- \`${EXPORTS_PLAN}\``)
    expect(prompt).toContain(`The spec this plan is built from: \`${SPEC}\``)
    expect(prompt).not.toContain('There is no spec')
  })

  it('starts an architecture from the prompt alone, in a feature folder of its own', async () => {
    const { start, host, tasks } = app()
    const created = await start({ skill: 'plan-architecture', prompt: 'Bulk-export orders as CSV.', references: [EXPORTS_PLAN] })
    expect(created.status).toBe(201)
    await host.idle()
    const prompt = (tasks[0] as AgentTask).prompt
    expect(prompt).toContain('**There is no spec.** The person started this architecture from their own words below and the references above.')
    expect(prompt).toContain('"Hosted without a spec"')
    expect(prompt).toContain('`ai-plans/<yyyy-mm-dd>-<feature-kebab>/`')
    expect(prompt).toContain('Bulk-export orders as CSV.')
  })

  it('starts a plan from references alone, or from an approved architecture with no spec', async () => {
    const { start, host, tasks } = app()
    expect((await start({ skill: 'plan-feature', references: [EXPORTS_PLAN] })).status).toBe(201)
    expect((await start({ skill: 'plan-feature', architecture: ARCHITECTURE })).status).toBe(201)
    await host.idle()
    expect((tasks[1] as AgentTask).prompt).toContain('**There is no spec.** The person started this plan from the inputs above.')
  })
})

describe('the references a create request names', () => {
  const cases: readonly (readonly [string, Record<string, unknown>, number, string])[] = [
    ['nothing to work from', { skill: 'plan-feature' }, 400, 'invalid_request'],
    ['references on a spec session', { skill: 'create-spec', prompt: 'Tags.', references: [SPEC] }, 400, 'invalid_request'],
    ['a parent segment', { skill: 'plan-feature', references: [`ai-plans/${TAGS}/../../src/app.ts`] }, 400, 'invalid_request'],
    ['an absolute path', { skill: 'plan-feature', references: ['/etc/hosts'] }, 400, 'invalid_request'],
    ['a backslash', { skill: 'plan-feature', references: ['ai-plans\\OLD_PLAN.md'] }, 400, 'invalid_request'],
    ['too many', { skill: 'plan-feature', references: Array.from({ length: MAX_REFERENCES + 1 }, () => SPEC) }, 400, 'invalid_request'],
    ['a file outside both directories', { skill: 'plan-feature', references: ['src/app.ts'] }, 404, 'reference_missing'],
    ['a file that is not there', { skill: 'plan-feature', references: ['ai-plans/NOPE_SPEC.md'] }, 404, 'reference_missing'],
    ['a prototype folder with no prototype.md', { skill: 'plan-feature', references: ['prototypes/scratch'] }, 404, 'reference_missing'],
    ['the plans directory itself', { skill: 'plan-feature', references: ['ai-plans'] }, 404, 'reference_missing'],
  ]
  for (const [name, body, status, code] of cases) {
    it(`refuses ${name}`, async () => {
      const { start } = app()
      const response = await start(body)
      expect(response.status).toBe(status)
      expect(await response.json()).toMatchObject({ error: code })
    })
  }

  it('refuses a symlink that leads out of the plans directory', async () => {
    const { start, repo, outside } = app()
    symlinkSync(join(outside, 'secret.md'), join(repo, 'ai-plans', 'LINKED_SPEC.md'))
    const response = await start({ skill: 'plan-feature', references: ['ai-plans/LINKED_SPEC.md'] })
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ error: 'reference_missing' })
  })

  it('answers them deduplicated, in the order given', () => {
    const { repo } = project()
    const roots = { repoDir: repo, plansDir: 'ai-plans', prototypesDir: 'prototypes' }
    expect(checkReferences(roots, [PROTOTYPE, SPEC, PROTOTYPE])).toEqual([PROTOTYPE, SPEC])
    expect(checkReferences(roots, ['src/app.ts'])).toBeNull()
  })
})

describe('the opening prompt of a prototype with no spec', () => {
  it('works from the notes and the references', () => {
    const record = {
      id: 'proto-20261201-abcdef',
      skill: 'build-prototype',
      interview_dir: '.vinta-ai-workflows/interviews/proto-20261201-abcdef',
      prompt: 'A settings screen for tags.',
      inputs: { references: [SPEC] },
      prototype: null,
      review: null,
    } as unknown as AuthoringRecord
    const prompt = prototypeBrief(record, { plansDir: 'ai-plans', prototypesDir: 'prototypes' })
    expect(prompt).toContain('There is no spec: the person’s notes and the references below say what to show.')
    expect(prompt).toContain('with only what they leave open')
    expect(prompt).toContain(`- \`${SPEC}\``)
    expect(prompt).toContain('A settings screen for tags.')
    expect(firstBrief(record, { plansDir: 'ai-plans', prototypesDir: 'prototypes' })).toBe(prompt)
  })
})
