/**
 * Pre-defined stages: a fixture is what a passing run's setup, spec,
 * prototype, architecture and plan left behind, so a later run can start at
 * any of those stages instead of paying for the ones before it.
 *
 * `capture` reads a finished work directory. Each stage left commits in the
 * project (its documents, with their approvals in them), a maestro session
 * record under `.vinta-ai-maestro/authoring/<id>/`, and its interview's rounds
 * and answers under `.vinta-ai-workflows/interviews/<id>/`. The commits are
 * kept as `git format-patch` mailboxes, and the session records and
 * interviews as files, with this machine's paths replaced by placeholders.
 *
 * `restore` replays them into a freshly prepared project with `git am`, so
 * the history looks as the live stages would have left it, and puts the
 * session records back where maestro lists them: the next stage starts from
 * the restored session's page, as it would after a live one.
 */
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'

import type { Scenario } from './scenario.ts'
import { git } from './setup.ts'
import { type Log, run } from './shell.ts'
import type { StageName, State } from './state.ts'

/** The stages a fixture can stand in for, in order. */
export const FIXTURE_STAGES = ['bootstrap', 'spec', 'prototype', 'architecture', 'plan'] as const
export type FixtureStage = (typeof FIXTURE_STAGES)[number]

/** Where `--start` may begin: the stage after one a fixture covers. */
export const START_STAGES = ['spec', 'prototype', 'architecture', 'plan', 'run'] as const

export const FIXTURES = join(import.meta.dirname, '..', 'fixtures')
const MANIFEST = 'fixture.json'

/** Session files worth keeping: the record, what was said, and the prototype's chat. */
const SESSION_FILES = ['session.json', 'transcript.jsonl', 'prototype-chat.jsonl']

type StageState = {
  bootstrap: State['setup']
  spec: State['spec']
  prototype: State['prototype']
  architecture: State['architecture']
  plan: State['plan']
}

export interface FixtureStageRecord {
  stage: FixtureStage
  /** Mailbox of the stage's commits, fixture-relative; absent when it committed nothing. */
  patch?: string
  /** Maestro session ids whose records and interviews the stage left. */
  sessions: string[]
  /** What the stage put in `state.json`, so later stages and the report read it as usual. */
  state: StageState[FixtureStage]
}

export interface Fixture {
  schema: 1
  scenario: string
  capturedAt: string
  /** The run it came from was a Maestro Desktop run. */
  desktop: boolean
  stages: FixtureStageRecord[]
}

/** The commit subject each stage's `commitAll` writes, which is how capture finds its boundary. */
export function stageSubjects(title: string): Record<Exclude<FixtureStage, 'bootstrap'>, string> {
  return {
    spec: `docs: ${title} spec`,
    prototype: `docs: agreed prototype for ${title}`,
    architecture: `docs: architecture for ${title}`,
    plan: `docs: plan for ${title}`,
  }
}

/** Prepare's last commit; everything after it up to the spec is the setup's. */
export const PREPARED_SUBJECT =
  'chore: add vinta-ai-maestro, vinta-ai-maestro-tab and vinta-prototype-lab dev dependencies'

/**
 * Each stage's commit range on `main` as `[from, to]` hashes, `from`
 * excluded. `log` is `git log --reverse --format=%H%x09%s main`. A document
 * stage ends at the commit its `commitAll` wrote; the setup is everything
 * between prepare and the first document commit (or the tip, when no
 * document stage ran).
 */
export function stageRanges(
  log: string,
  title: string,
  stages: readonly FixtureStage[],
): Map<FixtureStage, [string, string]> {
  const commits = log
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [hash = '', ...subject] = line.split('\t')
      return { hash, subject: subject.join('\t') }
    })
  const index = (subject: string): number => commits.findIndex((c) => c.subject === subject)
  const prepared = index(PREPARED_SUBJECT)
  if (prepared < 0) throw new Error('the project has no prepare commit to start from')
  const subjects = stageSubjects(title)
  const ranges = new Map<FixtureStage, [string, string]>()
  const firstDocument = (['spec', 'prototype', 'architecture', 'plan'] as const)
    .map((stage) => index(subjects[stage]))
    .find((at) => at >= 0)
  const setupEnd = firstDocument === undefined ? commits.length - 1 : firstDocument - 1
  let from = prepared
  for (const stage of stages) {
    const to = stage === 'bootstrap' ? setupEnd : index(subjects[stage])
    if (to < 0)
      throw new Error(
        `the project has no "${subjects[stage as Exclude<FixtureStage, 'bootstrap'>]}" commit`,
      )
    if (to > from) ranges.set(stage, [commits[from]?.hash ?? '', commits[to]?.hash ?? ''])
    from = Math.max(from, to)
  }
  return ranges
}

/** Claude names its per-project folders after the path, every other character a dash. */
const dashed = (path: string): string => path.replace(/[^A-Za-z0-9]/g, '-')

/** This machine's paths, most specific first, and the placeholder each becomes. */
function placeholders(project: string, workdir: string): [string, string][] {
  const home = homedir()
  return [
    [project, '{{project}}'],
    [dashed(project), '{{project-dashed}}'],
    [workdir, '{{workdir}}'],
    [dashed(workdir), '{{workdir-dashed}}'],
    [home, '{{home}}'],
    [dashed(home), '{{home-dashed}}'],
  ]
}

/** The account name, as a whole word: `ls -l` in a transcript prints it as the owner. */
const userWord = (user: string): RegExp =>
  new RegExp(`(?<![\\w.-])${user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.-])`, 'g')

export function scrub(
  text: string,
  project: string,
  workdir: string,
  user = userInfo().username,
): string {
  let out = text
  for (const [path, token] of placeholders(project, workdir)) out = out.split(path).join(token)
  return user === '' ? out : out.replace(userWord(user), '{{user}}')
}

export function unscrub(
  text: string,
  project: string,
  workdir: string,
  user = userInfo().username,
): string {
  let out = text
  for (const [path, token] of placeholders(project, workdir)) out = out.split(token).join(path)
  return out.split('{{user}}').join(user)
}

/**
 * A fixture is committed, so it must not carry the email of whoever ran the
 * capture. Agents find it (`build-prototype` writes it as a prototype's
 * `owner`) although the project's own git identity is the harness's. Only
 * these addresses are replaced: a skill's example address is content.
 */
export const ANONYMOUS_EMAIL = 'person@example.invalid'

export function anonymize(text: string, emails: readonly string[]): string {
  let out = text
  for (const email of emails) out = out.split(email).join(ANONYMOUS_EMAIL)
  return out
}

/**
 * The git emails configured where the capture runs: the source checkout's and
 * the global one. Read without `run`, which would copy them into the logs.
 */
function personalEmails(source: string): string[] {
  const found = new Set<string>()
  for (const args of [
    ['config', 'user.email'],
    ['config', '--global', 'user.email'],
  ]) {
    let email = ''
    try {
      email = execFileSync('git', args, {
        cwd: source === '' || !existsSync(source) ? homedir() : source,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
    } catch {
      // Unset: git exits 1.
    }
    if (email !== '' && !email.endsWith('.invalid')) found.add(email)
  }
  return [...found]
}

/**
 * The tarballs prepare installed are named after maestro's version, and the
 * setup's `package.json` change has them as context. A fixture outlives a
 * version bump, so the names are pointed at this run's tarballs.
 */
/**
 * The prototype-lab version the fixture's project had, read from its
 * bootstrap patch: `package.json` is in that patch, and the dependency line
 * is in its context. `prepare` installs this exact version, so the patch
 * applies. It used to install the newest `^0.6.2`, and once 0.6.3 was out
 * every restore failed on that one context line. `null` when the patch does
 * not say, and `prepare` installs its own default.
 */
export function fixturePrototypeLab(dir: string, fixture: Fixture): string | null {
  const record = fixture.stages.find((entry) => entry.stage === 'bootstrap')
  if (record?.patch === undefined) return null
  const match = /"vinta-prototype-lab": "\^?(\d+\.\d+\.\d+)"/.exec(
    readFileSync(join(dir, record.patch), 'utf8'),
  )
  return match?.[1] ?? null
}

export function retargetTarballs(
  patch: string,
  tarballs: { maestro: string; tab: string },
): string {
  return patch
    .replace(/vinta-ai-maestro-tab-\d[^"'\s/]*?\.tgz/g, basename(tarballs.tab))
    .replace(/vinta-ai-maestro-(?!tab-)\d[^"'\s/]*?\.tgz/g, basename(tarballs.maestro))
}

function copyTree(
  from: string,
  to: string,
  transform: (text: string) => string,
  keep: (name: string) => boolean = () => true,
): void {
  mkdirSync(to, { recursive: true })
  for (const name of readdirSync(from)) {
    if (!keep(name)) continue
    const source = join(from, name)
    const target = join(to, name)
    if (statSync(source).isDirectory()) copyTree(source, target, transform)
    else writeFileSync(target, transform(readFileSync(source, 'utf8')), { mode: 0o600 })
  }
}

function sessionsOf(stage: FixtureStage, state: State): string[] {
  const id = stage === 'bootstrap' ? state.setup?.session : state[stage]?.session
  return id === undefined ? [] : [id]
}

function stageState(stage: FixtureStage, state: State): StageState[FixtureStage] {
  return stage === 'bootstrap' ? state.setup : state[stage]
}

/**
 * Writes `out` from the finished stages of the run in `workdir`: every
 * stage up to `last` that the run did, which must have passed.
 */
export async function capture(
  workdir: string,
  state: State,
  scenario: Scenario,
  out: string,
  log: Log,
  last: FixtureStage = 'plan',
): Promise<Fixture> {
  const wanted = FIXTURE_STAGES.slice(0, FIXTURE_STAGES.indexOf(last) + 1)
  const stages = wanted.filter((stage) => state.stages[stage]?.status !== 'skipped')
  for (const stage of stages) {
    if (state.stages[stage]?.status !== 'done')
      throw new Error(`the run's ${stage} stage did not pass, so it cannot be captured`)
  }
  const project = state.project
  const ranges = stageRanges(
    await git(project, ['log', '--reverse', '--format=%H%x09%s', 'main'], log),
    scenario.title,
    stages,
  )
  if (existsSync(out)) rmSync(out, { recursive: true })
  mkdirSync(join(out, 'patches'), { recursive: true })
  const store = (...parts: string[]): string => join(out, 'store', ...parts)
  const people = personalEmails(state.source)
  const transform = (text: string): string => anonymize(scrub(text, project, workdir), people)

  const records: FixtureStageRecord[] = []
  for (const stage of stages) {
    const record: FixtureStageRecord = {
      stage,
      sessions: sessionsOf(stage, state),
      state: stageState(stage, state),
    }
    const range = ranges.get(stage)
    if (range !== undefined) {
      const mbox = await git(
        project,
        ['format-patch', '--stdout', '--binary', '--no-signature', `${range[0]}..${range[1]}`],
        log,
      )
      if (mbox !== '') {
        record.patch = `patches/${stage}.mbox`
        writeFileSync(join(out, record.patch), `${anonymize(mbox, people)}\n`)
      }
    }
    for (const id of record.sessions) {
      const session = join(project, '.vinta-ai-maestro', 'authoring', id)
      if (existsSync(session))
        copyTree(session, store('authoring', id), transform, (name) => SESSION_FILES.includes(name))
      const interview = join(project, '.vinta-ai-workflows', 'interviews', id)
      if (existsSync(interview)) copyTree(interview, store('interviews', id), transform)
    }
    records.push(record)
  }
  const fixture: Fixture = {
    schema: 1,
    scenario: state.scenario,
    capturedAt: new Date().toISOString(),
    desktop: state.desktop !== undefined,
    stages: records,
  }
  writeFileSync(join(out, MANIFEST), `${JSON.stringify(fixture, null, 2)}\n`)
  return fixture
}

export function loadFixture(dir: string): Fixture {
  const path = join(dir, MANIFEST)
  if (!existsSync(path))
    throw new Error(`${dir} has no ${MANIFEST}; capture one with \`e2e capture\``)
  const fixture = JSON.parse(readFileSync(path, 'utf8')) as Fixture
  if (fixture.schema !== 1) throw new Error(`${path} is schema ${String(fixture.schema)}, not 1`)
  return fixture
}

/** The fixture stages a run starting at `start` restores, given what its scenario has. */
export function stagesBefore(start: StageName, scenario: Scenario): FixtureStage[] {
  const end =
    start === 'run' ? FIXTURE_STAGES.length : FIXTURE_STAGES.indexOf(start as FixtureStage)
  return FIXTURE_STAGES.slice(0, Math.max(0, end)).filter(
    (stage) =>
      !(stage === 'prototype' && scenario.prototype === null) &&
      !(stage === 'architecture' && scenario.architecture === null),
  )
}

/**
 * Replays `stages` of the fixture in `dir` into the prepared project, and
 * records them in `state` as done and restored.
 */
export async function restore(
  dir: string,
  fixture: Fixture,
  stages: readonly FixtureStage[],
  state: State,
  workdir: string,
  log: Log,
): Promise<void> {
  const project = state.project
  const tarballs =
    state.maestroTarball === undefined || state.tabTarball === undefined
      ? null
      : { maestro: state.maestroTarball, tab: state.tabTarball }
  for (const stage of stages) {
    const record = fixture.stages.find((entry) => entry.stage === stage)
    if (record === undefined)
      throw new Error(`the fixture has no ${stage} stage; capture it from a run that passed it`)
    const started = Date.now()
    if (record.patch !== undefined) {
      const raw = readFileSync(join(dir, record.patch), 'utf8')
      const patch = tarballs === null ? raw : retargetTarballs(raw, tarballs)
      const result = await run('git', ['am', '--3way', '--keep-cr'], {
        cwd: project,
        logFile: log.file('git.log'),
        input: patch,
        allowFail: true,
      })
      if (result.code !== 0) {
        await run('git', ['am', '--abort'], {
          cwd: project,
          logFile: log.file('git.log'),
          allowFail: true,
        })
        throw new Error(
          `the fixture's ${stage} commits do not apply to this project (see logs/git.log); capture a new fixture`,
        )
      }
    }
    for (const id of record.sessions) {
      const transform = (text: string): string => unscrub(text, project, workdir)
      for (const kind of ['authoring', 'interviews'] as const) {
        const from = join(dir, 'store', kind, id)
        if (!existsSync(from)) continue
        const to =
          kind === 'authoring'
            ? join(project, '.vinta-ai-maestro', 'authoring', id)
            : join(project, '.vinta-ai-workflows', 'interviews', id)
        copyTree(from, to, transform)
      }
    }
    if (stage === 'bootstrap') {
      // The setup adds dependencies of its own (`yaml`, for the ai-tools script).
      const patch = record.patch === undefined ? '' : readFileSync(join(dir, record.patch), 'utf8')
      if (patch.includes('diff --git a/package.json b/package.json'))
        await run('npm', ['install'], {
          cwd: project,
          logFile: log.file('prepare.log'),
          timeoutMs: 10 * 60_000,
        })
      // The desktop run's setup session; a browser run has none, and needs none.
      if (record.state !== undefined && state.desktop !== undefined)
        state.setup = record.state as NonNullable<State['setup']>
    } else {
      ;(state as unknown as Record<string, unknown>)[stage] = record.state
    }
    state.stages[stage] = {
      status: 'done',
      restored: true,
      startedAt: new Date(started).toISOString(),
      seconds: Math.round((Date.now() - started) / 1000),
    }
    log.info(`${stage}: restored from the fixture`)
  }
}

/** `fixtures/<scenario>` for a bare name, or the directory given. */
export function fixtureDir(nameOrPath: string, base = FIXTURES): string {
  return nameOrPath.includes('/') ? nameOrPath : join(base, nameOrPath)
}

/** For messages: the fixture directory relative to the package when it is one of ours. */
export function describeFixture(dir: string): string {
  const rel = relative(dirname(FIXTURES), dir)
  return rel.startsWith('..') ? dir : rel
}
