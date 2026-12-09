import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  anonymize,
  capture,
  fixturePrototypeLab,
  loadFixture,
  PREPARED_SUBJECT,
  restore,
  retargetTarballs,
  scrub,
  stageRanges,
  stageSubjects,
  stagesBefore,
  unscrub,
} from '../src/fixture.ts'
import { loadScenario } from '../src/scenario.ts'
import { Log } from '../src/shell.ts'
import type { State } from '../src/state.ts'

const scenario = loadScenario('todos-lists-tags-due')
const subjects = stageSubjects(scenario.title)

describe('stageRanges', () => {
  const log = [
    'a\tchore: React Router template with Vitest',
    `b\t${PREPARED_SUBJECT}`,
    'c\tchore: files the setup left uncommitted',
    `d\t${subjects.spec}`,
    `e\t${subjects.prototype}`,
    `f\t${subjects.architecture}`,
    `g\t${subjects.plan}`,
    'h\tfeat: the run’s merge',
  ].join('\n')

  it('ends each stage at its own commit, and gives the setup what lies between prepare and the spec', () => {
    const ranges = stageRanges(log, scenario.title, [
      'bootstrap',
      'spec',
      'prototype',
      'architecture',
      'plan',
    ])
    expect(Object.fromEntries(ranges)).toEqual({
      bootstrap: ['b', 'c'],
      spec: ['c', 'd'],
      prototype: ['d', 'e'],
      architecture: ['e', 'f'],
      plan: ['f', 'g'],
    })
  })

  it('stops where it is asked to, and skips a stage the run did not have', () => {
    const noPrototype = log
      .split('\n')
      .filter((line) => !line.startsWith('e\t'))
      .join('\n')
    const ranges = stageRanges(noPrototype, scenario.title, ['bootstrap', 'spec', 'architecture'])
    expect(Object.fromEntries(ranges)).toEqual({
      bootstrap: ['b', 'c'],
      spec: ['c', 'd'],
      architecture: ['d', 'f'],
    })
  })

  it('refuses a project without prepare’s commit', () => {
    expect(() => stageRanges('a\tsomething else', scenario.title, ['bootstrap'])).toThrow(/prepare/)
  })
})

describe('paths', () => {
  it('swaps this machine’s paths for placeholders and back, the dashed forms included', () => {
    const workdir = join(homedir(), '.vinta-e2e', 'run-1')
    const project = join(workdir, 'todos-app')
    const dashed = project.replace(/[^A-Za-z0-9]/g, '-')
    const text = `cd ${project}/app && ls /private/tmp/claude-501/${dashed}/x and ${homedir()}/.claude`
    const scrubbed = scrub(text, project, workdir)
    expect(scrubbed).not.toContain(homedir())
    expect(scrubbed).toContain('{{project}}/app')
    expect(scrubbed).toContain('{{project-dashed}}/x')
    const elsewhere = join(homedir(), 'other', 'todos-app')
    expect(unscrub(scrubbed, elsewhere, join(homedir(), 'other'))).toContain(`cd ${elsewhere}/app`)
  })

  it('replaces only the given people’s emails', () => {
    const text = 'owner: sam@corp.test\nCo-Authored-By: Bot <noreply@example.com>'
    expect(anonymize(text, ['sam@corp.test'])).toBe(
      'owner: person@example.invalid\nCo-Authored-By: Bot <noreply@example.com>',
    )
  })

  it('swaps the account name only where it stands as a word', () => {
    const listing = 'drwxr-xr-x 11 sam 352 .\n-rw-r--r-- 1 sam 8960 samples.md sam.json'
    const scrubbed = scrub(listing, '/p', '/w', 'sam')
    expect(scrubbed).toBe(
      'drwxr-xr-x 11 {{user}} 352 .\n-rw-r--r-- 1 {{user}} 8960 samples.md sam.json',
    )
    expect(unscrub(scrubbed, '/p', '/w', 'ana')).toContain('11 ana 352')
  })

  it('points the setup’s tarball context at this run’s tarballs', () => {
    const patch = [
      ' "vinta-ai-maestro": "file:.vendor/vinta-ai-maestro-0.10.0-alpha001.tgz",',
      ' "vinta-ai-maestro-tab": "file:.vendor/vinta-ai-maestro-tab-0.10.0-alpha001.tgz",',
    ].join('\n')
    const out = retargetTarballs(patch, {
      maestro: '/w/vendor/vinta-ai-maestro-0.11.0.tgz',
      tab: '/w/vendor/vinta-ai-maestro-tab-0.11.0.tgz',
    })
    expect(out).toContain('.vendor/vinta-ai-maestro-0.11.0.tgz"')
    expect(out).toContain('.vendor/vinta-ai-maestro-tab-0.11.0.tgz"')
  })
})

describe('fixturePrototypeLab', () => {
  /**
   * The bootstrap patch's context names the prototype-lab version the fixture
   * was captured with. Installing the newest one instead broke every restore
   * once 0.6.3 was published.
   */
  it('reads the version the committed fixture was captured with', () => {
    const dir = join(import.meta.dirname, '..', 'fixtures', 'todos-lists-tags-due')
    expect(fixturePrototypeLab(dir, loadFixture(dir))).toMatch(/^\d+\.\d+\.\d+$/)
  })

  it('is null when the fixture has no bootstrap patch', () => {
    const dir = join(import.meta.dirname, '..', 'fixtures', 'todos-lists-tags-due')
    const fixture = loadFixture(dir)
    expect(
      fixturePrototypeLab(dir, {
        ...fixture,
        stages: fixture.stages.filter((s) => s.stage !== 'bootstrap'),
      }),
    ).toBeNull()
  })
})

describe('stagesBefore', () => {
  it('restores what lies before the start, minus what the scenario skips', () => {
    expect(stagesBefore('prototype', scenario)).toEqual(['bootstrap', 'spec'])
    expect(stagesBefore('run', scenario)).toEqual([
      'bootstrap',
      'spec',
      'prototype',
      'architecture',
      'plan',
    ])
    expect(stagesBefore('plan', { ...scenario, prototype: null })).toEqual([
      'bootstrap',
      'spec',
      'architecture',
    ])
  })
})

describe('capture and restore', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
  const temp = (prefix: string): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
    dirs.push(dir)
    return dir
  }
  const sh = (cwd: string, ...args: string[]): string =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  const put = (root: string, path: string, text: string): void => {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), text)
  }

  /** A project as prepare leaves it: the template's commit and the dependencies'. */
  const prepared = (project: string): void => {
    mkdirSync(project, { recursive: true })
    sh(project, 'init', '-q', '-b', 'main')
    sh(project, 'config', 'user.name', 'vinta-e2e')
    sh(project, 'config', 'user.email', 'e2e@example.invalid')
    sh(project, 'config', 'commit.gpgsign', 'false')
    put(project, 'README.md', 'sample\n')
    sh(project, 'add', '-A')
    sh(project, 'commit', '-q', '-m', 'chore: React Router template with Vitest')
    put(project, '.vendor/deps.txt', 'maestro\n')
    sh(project, 'add', '-A')
    sh(project, 'commit', '-q', '-m', PREPARED_SUBJECT)
  }

  const session = (project: string, id: string, extra: Record<string, unknown> = {}): void => {
    put(
      project,
      `.vinta-ai-maestro/authoring/${id}/session.json`,
      JSON.stringify({ id, status: 'done', ...extra }),
    )
    put(
      project,
      `.vinta-ai-maestro/authoring/${id}/transcript.jsonl`,
      `${JSON.stringify({ text: `read ${project}/ai-plans/spec.md` })}\n`,
    )
    put(project, `.vinta-ai-maestro/authoring/${id}/${'project'}.settings.json`, '{}')
    put(project, `.vinta-ai-workflows/interviews/${id}/rounds/round-01.json`, '{"round":1}')
    put(project, `.vinta-ai-workflows/interviews/${id}/answers/round-01.json`, '{"answers":[]}')
  }

  it('replays the stages’ commits, session records and interviews into a fresh project', async () => {
    const workdir = temp('vinta-e2e-captured-')
    const project = join(workdir, 'todos-app')
    prepared(project)
    put(project, '.gitignore', '.vinta-ai-maestro/\n.vinta-ai-workflows/\n')
    put(project, 'AGENTS.md', 'agents\n')
    sh(project, 'add', '-A')
    sh(project, 'commit', '-q', '-m', 'chore: files the setup left uncommitted')
    put(project, 'ai-plans/spec.md', 'the spec\n')
    sh(project, 'add', '-A')
    sh(project, 'commit', '-q', '-m', subjects.spec)
    put(project, 'ai-plans/plan.workflow.json', '{}\n')
    sh(project, 'add', '-A')
    sh(project, 'commit', '-q', '-m', subjects.plan)
    session(project, 'spec-20261208-aaaaaa')
    session(project, 'plan-20261208-bbbbbb', { origin: 'spec-20261208-aaaaaa' })

    const done = { status: 'done' as const, startedAt: '', seconds: 1 }
    const state: State = {
      scenario: scenario.name,
      source: '',
      project,
      stages: {
        bootstrap: done,
        spec: done,
        prototype: { ...done, status: 'skipped' },
        architecture: { ...done, status: 'skipped' },
        plan: done,
      },
      spec: { session: 'spec-20261208-aaaaaa', rounds: 3, path: 'ai-plans/spec.md' },
      plan: { session: 'plan-20261208-bbbbbb', rounds: 2, workflow: 'ai-plans/plan.workflow.json' },
      notes: [],
    }
    const out = join(temp('vinta-e2e-fixture-'), 'todos')
    const log = new Log(workdir)
    await capture(workdir, state, scenario, out, log)

    const fixture = loadFixture(out)
    expect(fixture.stages.map((entry) => entry.stage)).toEqual(['bootstrap', 'spec', 'plan'])
    const transcript = readFileSync(
      join(out, 'store', 'authoring', 'spec-20261208-aaaaaa', 'transcript.jsonl'),
      'utf8',
    )
    expect(transcript).not.toContain(project)
    expect(transcript).toContain('{{project}}/ai-plans/spec.md')
    expect(
      existsSync(join(out, 'store', 'authoring', 'spec-20261208-aaaaaa', 'project.settings.json')),
    ).toBe(false)

    const target = temp('vinta-e2e-restored-')
    const fresh = join(target, 'todos-app')
    prepared(fresh)
    const next: State = {
      scenario: scenario.name,
      source: '',
      project: fresh,
      stages: {},
      notes: [],
    }
    await restore(out, fixture, ['bootstrap', 'spec', 'plan'], next, target, new Log(target))

    expect(sh(fresh, 'log', '--format=%s')).toBe(
      [
        subjects.plan,
        subjects.spec,
        'chore: files the setup left uncommitted',
        PREPARED_SUBJECT,
        'chore: React Router template with Vitest',
      ].join('\n'),
    )
    expect(readFileSync(join(fresh, 'ai-plans', 'plan.workflow.json'), 'utf8')).toBe('{}\n')
    expect(sh(fresh, 'status', '--porcelain')).toBe('')
    const restored = readFileSync(
      join(fresh, '.vinta-ai-maestro', 'authoring', 'spec-20261208-aaaaaa', 'transcript.jsonl'),
      'utf8',
    )
    expect(restored).toContain(`${fresh}/ai-plans/spec.md`)
    expect(
      existsSync(
        join(
          fresh,
          '.vinta-ai-workflows',
          'interviews',
          'plan-20261208-bbbbbb',
          'answers',
          'round-01.json',
        ),
      ),
    ).toBe(true)
    expect(next.plan).toEqual(state.plan)
    expect(next.stages.spec).toMatchObject({ status: 'done', restored: true })
    expect(next.setup).toBeUndefined()
  })

  it('leaves the project as it was when a stage’s commits do not apply', async () => {
    const workdir = temp('vinta-e2e-captured-')
    const project = join(workdir, 'todos-app')
    prepared(project)
    put(project, 'AGENTS.md', 'one\n')
    sh(project, 'add', '-A')
    sh(project, 'commit', '-q', '-m', 'chore: files the setup left uncommitted')
    put(project, 'AGENTS.md', 'two\n')
    sh(project, 'add', '-A')
    sh(project, 'commit', '-q', '-m', subjects.spec)
    const state: State = {
      scenario: scenario.name,
      source: '',
      project,
      stages: {
        bootstrap: { status: 'done', startedAt: '', seconds: 1 },
        spec: { status: 'done', startedAt: '', seconds: 1 },
      },
      spec: { session: 'spec-20261208-cccccc', rounds: 1, path: 'AGENTS.md' },
      notes: [],
    }
    const out = join(temp('vinta-e2e-fixture-'), 'todos')
    await capture(workdir, state, scenario, out, new Log(workdir), 'spec')

    const target = temp('vinta-e2e-restored-')
    const fresh = join(target, 'todos-app')
    prepared(fresh)
    put(fresh, 'AGENTS.md', 'something else\n')
    sh(fresh, 'add', '-A')
    sh(fresh, 'commit', '-q', '-m', 'local')
    const next: State = {
      scenario: scenario.name,
      source: '',
      project: fresh,
      stages: {},
      notes: [],
    }
    await expect(
      restore(out, loadFixture(out), ['bootstrap'], next, target, new Log(target)),
    ).rejects.toThrow(/bootstrap commits do not apply/)
    expect(sh(fresh, 'log', '-1', '--format=%s')).toBe('local')
    expect(existsSync(join(fresh, '.git', 'rebase-apply'))).toBe(false)
  })
})
