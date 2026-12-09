/**
 * §10's New Prototype, New Architecture Plan and New Development Plan: the
 * start form the Features page and each feature's card open (`#/new/<kind>`
 * and `#/new/<kind>/<feature>`).
 *
 * The session it starts is the one **Generate plan**, **Plan architecture**
 * and **Build prototype** start from a finished spec (§21.3, §22.1, §23.1):
 * the same create request, with `references` on top. The person picks the
 * agent, may pick a spec, may tick other features' artifacts as references,
 * and may just type. A spec is what the session works in; with none, a plan or
 * an architecture makes its own feature folder from the prompt (§21.3).
 *
 * From a card the feature's spec is the spec and its other artifacts are
 * ticked already, so the interview starts with them and nothing has to be
 * picked. The spec's own agreed architecture and agreed prototype go as the
 * session's inputs, as they do from a finished spec (§22.7, §23.4); everything
 * else ticked goes as reference material, which the agent reads and is not
 * bound by.
 */
import { useEffect, useMemo, useState } from 'react'
import {
  PageHeader,
  PageHeaderHeading,
  PageHeaderMeta,
  PageHeaderTitle,
} from 'vinta-design-system/layout'
import { Button } from 'vinta-design-system/ui/button'
import { Checkbox } from 'vinta-design-system/ui/checkbox'
import { Field, FieldDescription, FieldLabel } from 'vinta-design-system/ui/field'
import { Input } from 'vinta-design-system/ui/input'
import { NativeSelect, NativeSelectOption } from 'vinta-design-system/ui/native-select'
import { Textarea } from 'vinta-design-system/ui/textarea'
import {
  type AuthoringIndex,
  type AuthoringSkill,
  type CreateSessionRequest,
  MAX_REFERENCES,
  type Reference,
  type ReferenceKind,
} from '../../src/authoring/wire.ts'
import { AgentChoiceFields, type Choice, choiceReady, remember, rememberedChoice } from './agent-choice.tsx'
import type { AuthoringClient } from './authoring-client.ts'
import { refusalText } from './Authoring.tsx'
import { EmptyNote, ErrorNote, Panel } from './Panel.tsx'

export const NEW_KINDS = ['prototype', 'architecture', 'plan'] as const
export type NewKind = (typeof NEW_KINDS)[number]

export const NEW: Readonly<
  Record<
    NewKind,
    {
      readonly skill: Extract<AuthoringSkill, 'build-prototype' | 'plan-architecture' | 'plan-feature'>
      readonly title: string
      /** The card's shorter label. */
      readonly short: string
      readonly start: string
      readonly about: string
      readonly placeholder: string
    }
  >
> = {
  prototype: {
    skill: 'build-prototype',
    title: 'New Prototype',
    short: 'Prototype',
    start: 'Start prototype interview',
    about:
      'An agent runs vinta-prototype-lab’s build-prototype, asks what the spec, your words and the references leave open, and builds clickable screens you review in prototype-lab’s viewer.',
    placeholder: 'Phone first; show the empty and error states of the order list.',
  },
  architecture: {
    skill: 'plan-architecture',
    title: 'New Architecture Plan',
    short: 'Architecture',
    start: 'Start architecture interview',
    about:
      'An agent runs plan-architecture, interviews you on the structural decisions — boundaries, data, flows, the options worth weighing — and draws them as diagrams. You then review the architecture on its own page.',
    placeholder: 'Keep it inside the orders app if we can; search may lag.',
  },
  plan: {
    skill: 'plan-feature',
    title: 'New Development Plan',
    short: 'Plan',
    start: 'Start plan interview',
    about:
      'An agent runs plan-feature, interviews you on the decisions a plan adds — phases, flags, rollout, staffing — and then answers the plan’s review.',
    placeholder: 'Ship behind a flag; keep the migration separate.',
  },
}

export const newArtifactHref = (kind: NewKind, featureId?: string): string =>
  featureId === undefined ? `#/new/${kind}` : `#/new/${kind}/${encodeURIComponent(featureId)}`

/** What a project that cannot start `kind` is missing, in words; null when it can (or the index is unread). */
export function unavailable(index: AuthoringIndex | null, kind: NewKind): string | null {
  if (index === null) return null
  if (kind === 'plan') return index.skills['plan-feature'] ? null : 'This project has no plan-feature skill under ai-tools/skills/.'
  if (kind === 'architecture') {
    return index.skills['plan-architecture'] ? null : 'This project has no plan-architecture skill under ai-tools/skills/.'
  }
  if (!index.prototyping.enabled) {
    return 'Prototyping is off for this project: set integrations.prototype-lab: enabled in .vinta-ai-workflows.yaml.'
  }
  switch (index.prototyping.missing) {
    case null:
      return null
    case 'prototype_lab_missing':
      return 'vinta-prototype-lab 0.6.1 or later is not installed in this project.'
    case 'skill_missing':
      return 'prototype-lab’s build-prototype skill is not installed: npx prototype-lab install-skill --target ai-tools/skills.'
    case 'prototype_tab_missing':
      return 'The prototype-lab tabs module does not include the Maestro tab from vinta-ai-maestro-tab.'
  }
}

/**
 * The create request for what the form holds. The spec's own agreed
 * architecture (for a plan) and agreed prototype (for a plan or an
 * architecture) become the session's inputs, as a finished spec's do; every
 * other ticked artifact is a reference.
 */
export function newArtifactRequest(
  kind: NewKind,
  form: {
    readonly spec: Reference | null
    readonly references: readonly Reference[]
    readonly prompt: string
    readonly choice: Choice
  },
): CreateSessionRequest {
  const { spec, references, prompt, choice } = form
  const feature = spec?.feature ?? null
  const own = (wanted: ReferenceKind): Reference | undefined =>
    feature === null ? undefined : references.find((ref) => ref.kind === wanted && ref.agreed && ref.feature === feature)
  const architecture = kind === 'plan' ? own('architecture') : undefined
  const prototype = kind === 'prototype' ? undefined : own('prototype')
  const rest = references
    .filter((ref) => ref !== architecture && ref !== prototype && ref.path !== spec?.path)
    .map((ref) => ref.path)
  return {
    skill: NEW[kind].skill,
    harness: choice.harness,
    model: choice.model.trim(),
    effort: choice.effort,
    prompt,
    ...(spec === null ? {} : { spec: spec.path }),
    ...(prototype === undefined ? {} : { prototype: prototype.path }),
    ...(architecture === undefined ? {} : { architecture: architecture.path }),
    ...(rest.length === 0 ? {} : { references: rest }),
  }
}

const KIND_LABEL: Readonly<Record<ReferenceKind, string>> = {
  spec: 'Spec',
  prototype: 'Prototype',
  architecture: 'Architecture',
  plan: 'Plan',
}

const REFERENCES_NOTE: Readonly<Record<NewKind, string>> = {
  prototype: 'Ticked artifacts are reading for the agent’s interview.',
  architecture:
    'Ticked artifacts are reading for the agent’s interview. The spec’s own agreed prototype, when ticked, is the UI the architecture designs for.',
  plan: 'Ticked artifacts are reading for the agent’s interview. The spec’s own agreed architecture and prototype, when ticked, are what the plan builds.',
}

const fileName = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

/** Where an artifact is listed: its feature folder, or the loose ones' group. */
const groupOf = (ref: Reference): string => ref.feature ?? (ref.kind === 'prototype' ? 'Prototypes' : 'Not in a feature folder')

export function NewArtifact({
  authoring,
  kind,
  featureId,
}: {
  readonly authoring: AuthoringClient
  readonly kind: NewKind
  /** The card the form was opened from, if any. */
  readonly featureId: string | null
}) {
  const [index, setIndex] = useState<AuthoringIndex | null>(null)
  const [catalog, setCatalog] = useState<readonly Reference[] | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [specPath, setSpecPath] = useState<string | null>(null)
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set())
  const [filter, setFilter] = useState('')
  const [prompt, setPrompt] = useState('')
  const [choice, setChoice] = useState<Choice>(rememberedChoice)
  const [starting, setStarting] = useState(false)
  const [refused, setRefused] = useState<string | null>(null)
  const next = NEW[kind]

  useEffect(() => {
    let stopped = false
    Promise.all([authoring.index().catch(() => null), authoring.references()]).then(
      ([nextIndex, references]) => {
        if (stopped) return
        setIndex(nextIndex)
        setCatalog(references)
        if (featureId !== null) {
          // From a card: the feature's spec is the spec, and the rest of it comes along.
          const own = references.filter((ref) => ref.feature === featureId)
          const spec = own.find((ref) => ref.kind === 'spec') ?? null
          setSpecPath(spec?.path ?? null)
          setTicked(new Set(own.filter((ref) => ref !== spec).map((ref) => ref.path)))
        }
      },
      (error: unknown) => !stopped && setFailed(refusalText(error)),
    )
    return () => {
      stopped = true
    }
  }, [authoring, featureId])

  const spec = catalog?.find((ref) => ref.path === specPath) ?? null
  const picked = useMemo(
    () => (catalog ?? []).filter((ref) => ticked.has(ref.path) && ref.path !== specPath),
    [catalog, ticked, specPath],
  )
  const groups = useMemo(() => {
    const needle = filter.trim().toLowerCase()
    const shown = new Map<string, Reference[]>()
    for (const ref of catalog ?? []) {
      if (ref.path === specPath) continue
      const text = `${ref.path} ${ref.title ?? ''} ${ref.kind}`.toLowerCase()
      if (needle !== '' && !text.includes(needle) && !ticked.has(ref.path)) continue
      const group = groupOf(ref)
      shown.set(group, [...(shown.get(group) ?? []), ref])
    }
    // The card's own feature first, then the order the daemon listed.
    return [...shown.entries()].sort(([a], [b]) => (a === featureId ? -1 : b === featureId ? 1 : 0))
  }, [catalog, filter, specPath, ticked, featureId])

  const blocked = unavailable(index, kind)
  const grounded = spec !== null || prompt.trim() !== '' || picked.length > 0
  const tooMany = picked.length > MAX_REFERENCES
  const ready = catalog !== null && blocked === null && grounded && !tooMany && choiceReady(choice) && !starting
  const feature = featureId === null ? null : (catalog?.find((ref) => ref.feature === featureId && ref.title !== null)?.title ?? featureId)
  const specs = (catalog ?? []).filter((ref) => ref.kind === 'spec')
  const writes = kind === 'prototype' ? (index?.prototyping.prototypesDir ?? 'prototypes') : (index?.plansDir ?? 'ai-plans')

  const pickSpec = (path: string | null): void => {
    setSpecPath(path)
    // A spec brings its feature's other artifacts, as a card does.
    const chosen = catalog?.find((ref) => ref.path === path)
    if (chosen?.feature !== null && chosen?.feature !== undefined) {
      const own = (catalog ?? []).filter((ref) => ref.feature === chosen.feature && ref.path !== path)
      setTicked((before) => new Set([...before, ...own.map((ref) => ref.path)]))
    }
  }

  const toggle = (path: string, on: boolean): void =>
    setTicked((before) => {
      const after = new Set(before)
      if (on) after.add(path)
      else after.delete(path)
      return after
    })

  const start = async (): Promise<void> => {
    setStarting(true)
    setRefused(null)
    try {
      remember(choice)
      const session = await authoring.create(newArtifactRequest(kind, { spec, references: picked, prompt, choice }))
      location.hash = `#/authoring/${encodeURIComponent(session.id)}`
    } catch (error) {
      setRefused(refusalText(error))
      setStarting(false)
    }
  }

  return (
    <section className="flex flex-col gap-5" data-view="new-artifact" data-kind={kind}>
      <a href="#/" className="-mb-3 w-fit text-[13px] text-muted-foreground hover:text-foreground">
        ← Features
      </a>
      <PageHeader>
        <PageHeaderHeading>
          <PageHeaderTitle>{next.title}</PageHeaderTitle>
          <PageHeaderMeta>
            {feature === null ? next.about : <span data-new-artifact="feature">For {feature}. {next.about}</span>}
          </PageHeaderMeta>
        </PageHeaderHeading>
      </PageHeader>

      {blocked !== null && (
        <ErrorNote data-new-artifact="unavailable">
          {next.title} is not available here. {blocked}
        </ErrorNote>
      )}
      {failed !== null && <ErrorNote>{failed}</ErrorNote>}
      {failed === null && catalog === null && <EmptyNote>Reading the plans and prototypes directories…</EmptyNote>}

      {catalog !== null && (
        <form
          className="flex flex-col gap-5"
          onSubmit={(event) => {
            event.preventDefault()
            if (ready) void start()
          }}
        >
          <Panel title="Works from" data-new-artifact="inputs">
            <div className="flex flex-col gap-4">
              {featureId === null ? (
                <Field>
                  <FieldLabel htmlFor="new-artifact-spec">Spec</FieldLabel>
                  <NativeSelect
                    id="new-artifact-spec"
                    data-field="spec"
                    value={specPath ?? ''}
                    onChange={(event) => pickSpec(event.target.value === '' ? null : event.target.value)}
                  >
                    <NativeSelectOption value="">
                      {kind === 'prototype' ? 'No spec: start from the prompt' : 'No spec: start a new feature from the prompt'}
                    </NativeSelectOption>
                    {specs.map((ref) => (
                      <NativeSelectOption key={ref.path} value={ref.path}>
                        {ref.title ?? fileName(ref.path)} ({ref.feature ?? fileName(ref.path)})
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <FieldDescription>
                    {spec === null
                      ? kind === 'prototype'
                        ? 'Without a spec the agent works from your words and the references.'
                        : 'Without a spec the agent makes a new feature folder from your words and asks what a spec would have settled.'
                      : 'The session works in this spec’s feature folder.'}
                  </FieldDescription>
                </Field>
              ) : (
                <p className="text-sm" data-new-artifact="spec">
                  {spec === null ? (
                    'This feature has no spec, so the agent works from its other artifacts and your words.'
                  ) : (
                    <>
                      Works in this feature, from its spec <code className="font-mono">{spec.path}</code>.
                    </>
                  )}
                </p>
              )}

              <Field>
                <FieldLabel htmlFor="new-artifact-filter">References</FieldLabel>
                <FieldDescription>{REFERENCES_NOTE[kind]}</FieldDescription>
                <Input
                  id="new-artifact-filter"
                  data-field="reference-filter"
                  placeholder="Filter by name, title or kind"
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                />
              </Field>
              {groups.length === 0 ? (
                <EmptyNote>{catalog.length === 0 ? 'Nothing in this project to refer to yet.' : 'Nothing matches the filter.'}</EmptyNote>
              ) : (
                <div className="flex max-h-96 flex-col gap-3 overflow-y-auto" data-new-artifact="references">
                  {groups.map(([group, refs]) => (
                    <fieldset key={group} className="flex flex-col gap-1.5" data-reference-group={group}>
                      <legend className="mb-1 font-mono text-xs text-muted-foreground">{group}</legend>
                      {refs.map((ref) => {
                        const id = `new-artifact-ref-${ref.path}`
                        return (
                          <Field key={ref.path} orientation="horizontal">
                            <Checkbox
                              id={id}
                              data-field="reference"
                              data-reference={ref.path}
                              checked={ticked.has(ref.path)}
                              onCheckedChange={(on) => toggle(ref.path, on === true)}
                            />
                            <FieldLabel htmlFor={id} className="flex min-w-0 flex-col items-start gap-0 font-normal">
                              <span className="truncate">
                                {KIND_LABEL[ref.kind]}: {ref.title ?? fileName(ref.path)}
                                {ref.agreed ? ' · agreed' : ''}
                              </span>
                              <code className="truncate font-mono text-xs text-muted-foreground">{ref.path}</code>
                            </FieldLabel>
                          </Field>
                        )
                      })}
                    </fieldset>
                  ))}
                </div>
              )}
              {tooMany && (
                <ErrorNote>
                  {picked.length} references ticked; a session takes {MAX_REFERENCES} at most.
                </ErrorNote>
              )}
            </div>
          </Panel>

          <Panel title="Prompt and agent" data-new-artifact="form">
            <div className="flex flex-col gap-4">
              <Field>
                <FieldLabel htmlFor="new-artifact-prompt">
                  {spec === null && picked.length === 0 ? 'What should it do?' : 'Notes for the agent (optional)'}
                </FieldLabel>
                <Textarea
                  id="new-artifact-prompt"
                  data-field="prompt"
                  className="min-h-28"
                  placeholder={next.placeholder}
                  value={prompt}
                  onChange={(event) => setPrompt(event.target.value)}
                />
                <FieldDescription>
                  Your words go to the agent verbatim and are kept in this project’s .vinta-ai-maestro/ store, nowhere else.
                </FieldDescription>
              </Field>
              <AgentChoiceFields choice={choice} onChange={setChoice} idPrefix="new-artifact" />
              {index !== null && (
                <p className="text-sm text-muted-foreground">
                  Runs in this checkout under the ui’s <code className="font-mono">--permission {index.permission}</code>,
                  writing only under <code className="font-mono">{writes}/</code> and its interview directory.
                </p>
              )}
              {!grounded && <p className="text-sm text-muted-foreground">Pick a spec, tick a reference or write a prompt.</p>}
              {refused !== null && <ErrorNote>{refused}</ErrorNote>}
              <div className="flex gap-2">
                <Button type="submit" data-action="start-new-artifact" disabled={!ready}>
                  {starting ? 'Starting…' : next.start}
                </Button>
                <Button asChild variant="ghost">
                  <a href="#/">Cancel</a>
                </Button>
              </div>
            </div>
          </Panel>
        </form>
      )}
    </section>
  )
}
