/**
 * The Features page's routes (§10): the folders under the plans directory and
 * the Markdown at their top, behind the token, with every name a request gives
 * checked against the names read from disk.
 */
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { startDaemon, type Daemon } from '../src/daemon/index.ts'
import { FeatureDocumentResponseSchema, FeatureListResponseSchema } from '../src/daemon/schemas.ts'
import { openJournal, type Journal } from '../src/journal/journal.ts'

const NEW = '2026-12-01-order-tags'
const OLD = '2026-11-20-exports'

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vinta-ai-maestro-features-'))
  const plans = join(dir, 'ai-plans')
  mkdirSync(join(plans, NEW), { recursive: true })
  mkdirSync(join(plans, OLD), { recursive: true })
  mkdirSync(join(plans, 'Not A Feature'), { recursive: true })
  writeFileSync(join(plans, NEW, '2026-12-01-ORDER_TAGS_SPEC.md'), '# Order tags\n\nTag orders.\n', 'utf8')
  writeFileSync(join(plans, NEW, '2026-12-01-ORDER_TAGS_PLAN.md'), '# Order tags plan\n', 'utf8')
  writeFileSync(join(plans, NEW, 'notes.md'), 'Loose notes.\n', 'utf8')
  writeFileSync(join(plans, NEW, `${NEW}.workflow.json`), '{}\n', 'utf8')
  writeFileSync(join(plans, OLD, '2026-11-20-EXPORTS_PLAN.md'), '# Exports\n', 'utf8')
  writeFileSync(join(dir, 'secret.md'), 'outside the plans directory\n', 'utf8')
  return dir
}

describe('feature routes', () => {
  const open: { daemon: Daemon; journal: Journal }[] = []
  afterEach(async () => {
    for (const { daemon, journal } of open.splice(0)) {
      await daemon.close()
      journal.close()
    }
  })

  async function serve(dir: string): Promise<Daemon> {
    const journal = openJournal(dir)
    const daemon = await startDaemon({ journal, pollMs: 5, warn: () => {} })
    open.push({ daemon, journal })
    return daemon
  }

  async function get(daemon: Daemon, path: string, token: string | null = daemon.token) {
    const response = await fetch(`${daemon.url}${path}`, {
      headers: token === null ? {} : { authorization: `Bearer ${token}` },
    })
    return { status: response.status, body: (await response.json()) as unknown }
  }

  it('lists the feature folders newest first, with their documents and titles, behind the token', async () => {
    const daemon = await serve(repo())
    expect((await get(daemon, '/api/features', null)).status).toBe(401)
    const list = FeatureListResponseSchema.parse((await get(daemon, '/api/features')).body)
    expect(list.plansDir).toBe('ai-plans')
    expect(list.features.map((feature) => feature.id)).toEqual([NEW, OLD])
    const [tags, exports] = list.features
    expect(tags?.title).toBe('Order tags')
    expect(tags?.documents.map((document) => [document.name, document.kind])).toEqual([
      ['2026-12-01-ORDER_TAGS_SPEC.md', 'spec'],
      ['2026-12-01-ORDER_TAGS_PLAN.md', 'plan'],
      ['notes.md', 'other'],
    ])
    expect(tags?.path).toBe(`ai-plans/${NEW}`)
    expect(tags?.updatedAt).toEqual(expect.any(Number))
    // No spec: the plan's heading names it.
    expect(exports?.title).toBe('Exports')
  })

  it('serves a document of a listed folder, and refuses any other name', async () => {
    const dir = repo()
    const daemon = await serve(dir)
    const document = FeatureDocumentResponseSchema.parse(
      (await get(daemon, `/api/features/${NEW}/documents/2026-12-01-ORDER_TAGS_SPEC.md`)).body,
    )
    expect(document).toMatchObject({ id: NEW, kind: 'spec', path: `ai-plans/${NEW}/2026-12-01-ORDER_TAGS_SPEC.md` })
    expect(document.text).toContain('Tag orders.')

    expect((await get(daemon, `/api/features/${NEW}/documents/2026-12-01-ORDER_TAGS_SPEC.md`, null)).status).toBe(401)
    expect(await get(daemon, '/api/features/nope/documents/notes.md')).toEqual({
      status: 404,
      body: { error: 'unknown_feature', issues: null },
    })
    for (const name of [`${NEW}.workflow.json`, '..%2Fsecret.md', '%2E%2E%2F..%2Fsecret.md', 'missing.md']) {
      const refused = await get(daemon, `/api/features/${NEW}/documents/${name}`)
      expect(refused.status).toBe(404)
    }
    // A symlink that leads out of the checkout is refused by the same containment a plan reference gets.
    const outside = mkdtempSync(join(tmpdir(), 'vinta-ai-maestro-outside-'))
    writeFileSync(join(outside, 'elsewhere.md'), 'not this checkout\n', 'utf8')
    symlinkSync(join(outside, 'elsewhere.md'), join(dir, 'ai-plans', NEW, 'away.md'))
    expect((await get(daemon, `/api/features/${NEW}/documents/away.md`)).body).toEqual({ error: 'unknown_document', issues: null })
  })
})
