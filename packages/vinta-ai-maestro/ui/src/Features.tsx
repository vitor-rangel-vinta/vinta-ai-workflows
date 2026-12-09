/**
 * The Features page (§10): every feature in the project, what has been written
 * for it, and where each piece is worked on.
 *
 * A feature is a folder under the plans directory (§21.3). Its row joins what
 * the other lists say about that folder: the spec and the other Markdown in it,
 * its architecture under review (§23.2), its plan under review (§19) and in the
 * editor, the authoring sessions working on it (§21), and its run while one is
 * going, and the pull requests its stages and runs opened, as the stack they
 * form (§26). A plan or an architecture written before folders existed, flat in the
 * plans directory, is a feature of its own. A session that has not written its
 * folder yet (a spec interview under way) is listed above them all.
 *
 * The page starts work as well as listing it. **New feature** (a spec
 * interview) is the header's one-click action; its menu holds **New
 * Prototype**, **New Architecture Plan** and **New Development Plan**, which
 * open their start form (`NewArtifact.tsx`). Each card offers the last three
 * for its own feature, whose artifacts the form then takes as references. An
 * action the project cannot start yet is shown disabled, with what it is
 * missing.
 *
 * Every link is a fragment, so the token stays where the daemon put it (§10).
 * The lists have no stream, so the page re-reads them on a timer, as the runs
 * list does.
 */
import { ChevronRightIcon, PlusIcon } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import {
  PageHeader,
  PageHeaderActions,
  PageHeaderHeading,
  PageHeaderMeta,
  PageHeaderTitle,
} from 'vinta-design-system/layout'
import { Button } from 'vinta-design-system/ui/button'
import { Card } from 'vinta-design-system/ui/card'
import { SplitButton, SplitButtonAction, SplitButtonItem, SplitButtonMenu } from 'vinta-design-system/ui/split-button'
import type { AuthoringIndex, AuthoringRecord, AuthoringStatus } from '../../src/authoring/wire.ts'
import type {
  ArchitectureListResponse,
  CanvasServer,
  FeatureDocumentResponse,
  FeatureListResponse,
  PlanListResponse,
  PullRequest,
  PullRequestListResponse,
  RunSummary,
} from '../../src/daemon/schemas.ts'
import type { ArchitecturesClient } from './architectures-client.ts'
import type { AuthoringClient } from './authoring-client.ts'
import { StatusChip, titleOf } from './Authoring.tsx'
import { Chip } from './Chip.tsx'
import type { Client } from './client.ts'
import { FeatureRefused, type FeaturesClient } from './features-client.ts'
import { Prose } from './Markdown.tsx'
import { NEW, NEW_KINDS, type NewKind, newArtifactHref, unavailable } from './NewArtifact.tsx'
import { EmptyNote, ErrorNote } from './Panel.tsx'
import type { PlansClient } from './plans-client.ts'
import { onLoopback } from './pull-requests.ts'
import { CanvasBar, PullRequestStack } from './PullRequests.tsx'
import { runTone } from './status.ts'

const REFRESH_MS = 4000

type Plan = PlanListResponse['plans'][number]
type Architecture = ArchitectureListResponse['architectures'][number]
type FeatureDocument = FeatureListResponse['features'][number]['documents'][number]

/** A session that is over asks nothing more of the feature page. */
const FINISHED: ReadonlySet<AuthoringStatus> = new Set(['done', 'failed', 'cancelled'])

/** A run that has not ended: going, or held by the operator, or cut off and resumable. */
const LIVE_RUN: ReadonlySet<RunSummary['status']> = new Set(['running', 'paused', 'interrupted'])

/** One row of the page, joined from every list. */
export interface FeatureRow {
  readonly id: string
  readonly title: string | null
  readonly documents: readonly FeatureDocument[]
  readonly updatedAt: number | null
  readonly plan: Plan | null
  readonly architecture: Architecture | null
  readonly sessions: readonly AuthoringRecord[]
  /** The newest run of the feature's workflow that has not ended. */
  readonly run: RunSummary | null
  /** Every pull request its stages and its runs opened (§26), ended runs included. */
  readonly pullRequests: readonly PullRequest[]
}

export interface FeatureLists {
  readonly features: FeatureListResponse
  readonly plans: readonly Plan[]
  readonly architectures: readonly Architecture[]
  readonly sessions: readonly AuthoringRecord[]
  readonly runs: readonly RunSummary[]
  /** Absent when the list could not be read: the rows then show none. */
  readonly pullRequests?: readonly PullRequest[]
}

/** The rows, newest folder first, then the flat legacy plans; and the sessions no folder holds yet. */
export function joinFeatures(lists: FeatureLists): { rows: FeatureRow[]; pending: AuthoringRecord[] } {
  const { plansDir } = lists.features
  const rows = new Map<string, FeatureRow>()
  const upsert = (id: string, change: (row: FeatureRow) => FeatureRow): void => {
    const row = rows.get(id) ?? {
      id,
      title: null,
      documents: [],
      updatedAt: null,
      plan: null,
      architecture: null,
      sessions: [],
      run: null,
      pullRequests: [],
    }
    rows.set(id, change(row))
  }

  for (const feature of lists.features.features) {
    upsert(feature.id, (row) => ({ ...row, title: feature.title, documents: feature.documents, updatedAt: feature.updatedAt }))
  }
  for (const plan of lists.plans) {
    const id = rows.has(plan.id) ? plan.id : (folderOf(plan.planRef, plansDir) ?? plan.id)
    upsert(id, (row) => ({ ...row, plan, title: row.title ?? plan.title }))
  }
  for (const architecture of lists.architectures) {
    const id = folderOf(architecture.path, plansDir) ?? architecture.id
    upsert(id, (row) => ({ ...row, architecture, title: row.title ?? architecture.title }))
  }

  const pending: AuthoringRecord[] = []
  for (const session of lists.sessions) {
    if (FINISHED.has(session.status)) continue
    const id = sessionPaths(session)
      .map((path) => folderOf(path, plansDir))
      .find((folder) => folder !== null && rows.has(folder))
    if (id === undefined || id === null) pending.push(session)
    else upsert(id, (row) => ({ ...row, sessions: [...row.sessions, session] }))
  }

  for (const run of [...lists.runs].sort((a, b) => b.startedAt - a.startedAt)) {
    const row = rows.get(run.workflowId) ?? [...rows.values()].find((candidate) => candidate.plan?.id === run.workflowId)
    if (row !== undefined && row.run === null && LIVE_RUN.has(run.status)) upsert(row.id, (current) => ({ ...current, run }))
  }

  // §26: a run's PRs go with its workflow's feature, a stage's with its session's folder.
  // A finished session still has its PR, so every session is looked through here.
  const folderOfSession = new Map<string, string>()
  for (const session of lists.sessions) {
    const id = sessionPaths(session)
      .map((path) => folderOf(path, plansDir))
      .find((folder) => folder !== null && rows.has(folder))
    if (id !== undefined && id !== null) folderOfSession.set(session.id, id)
  }
  for (const pr of lists.pullRequests ?? []) {
    const id =
      pr.run !== null
        ? (rows.get(pr.run.workflowId) ?? [...rows.values()].find((candidate) => candidate.plan?.id === pr.run?.workflowId))?.id
        : pr.stage !== null
          ? folderOfSession.get(pr.stage.session)
          : undefined
    if (id !== undefined) upsert(id, (row) => ({ ...row, pullRequests: [...row.pullRequests, pr] }))
  }

  // Folder names start with their date, so the reverse of their order is newest first.
  return { rows: [...rows.values()].sort((a, b) => b.id.localeCompare(a.id)), pending }
}

/** The feature folder a repo-relative path sits in, if it sits in one. */
function folderOf(path: string | null | undefined, plansDir: string): string | null {
  if (path === null || path === undefined) return null
  const prefix = `${plansDir.replace(/\/+$/, '')}/`
  if (!path.startsWith(prefix)) return null
  const rest = path.slice(prefix.length)
  const slash = rest.indexOf('/')
  return slash <= 0 ? null : rest.slice(0, slash)
}

/** Every path a session names: what it wrote, what it works from, what it reviews. */
function sessionPaths(session: AuthoringRecord): string[] {
  return [
    ...session.artifacts,
    session.review,
    session.prototype,
    session.inputs.spec,
    session.inputs.architecture,
  ].filter((path): path is string => typeof path === 'string')
}

const featureHref = (id: string, name: string): string => `#/features/${encodeURIComponent(id)}/${encodeURIComponent(name)}`

// ---------------------------------------------------------------------------
// #/ and #/features
// ---------------------------------------------------------------------------

export function Features({
  client,
  features,
  plans,
  architectures,
  authoring,
}: {
  readonly client: Client
  readonly features: FeaturesClient
  readonly plans: PlansClient
  readonly architectures: ArchitecturesClient
  readonly authoring: AuthoringClient
}) {
  const [lists, setLists] = useState<FeatureLists | null>(null)
  const [index, setIndex] = useState<AuthoringIndex | null>(null)
  const [canvas, setCanvas] = useState<PullRequestListResponse['canvas']>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let stopped = false
    const load = async (): Promise<void> => {
      try {
        // Each list but the folders' is a join partner: one that fails leaves its column empty.
        const [folders, planList, architectureList, index, runs, prs] = await Promise.all([
          features.list(),
          plans.list().catch(() => []),
          architectures.list().catch(() => []),
          authoring.index().catch(() => null),
          client.runs().catch(() => []),
          features.pullRequests().catch(() => null),
        ])
        if (stopped) return
        setLists({
          features: folders,
          plans: planList,
          architectures: architectureList,
          sessions: index?.sessions ?? [],
          runs,
          pullRequests: prs?.pullRequests ?? [],
        })
        setIndex(index)
        // The review server is on the daemon's loopback: a page read from another machine cannot reach it (§26.2).
        setCanvas(onLoopback() ? (prs?.canvas ?? null) : null)
        setFailed(false)
      } catch {
        if (!stopped) setFailed(true)
      }
    }
    void load()
    const timer = setInterval(() => void load(), REFRESH_MS)
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, [client, features, plans, architectures, authoring])

  const joined = lists === null ? null : joinFeatures(lists)
  const anyPullRequest = joined !== null && joined.rows.some((row) => row.pullRequests.length > 0)

  return (
    <section className="flex flex-col gap-5" data-view="features">
      <PageHeader>
        <PageHeaderHeading>
          <PageHeaderTitle>Features</PageHeaderTitle>
          <PageHeaderMeta>
            {lists === null ? (
              <span>Reading the plans directory…</span>
            ) : (
              <span>
                Each folder under <code className="font-mono">{lists.features.plansDir}/</code>, with its spec, architecture, plan
                and run
              </span>
            )}
          </PageHeaderMeta>
        </PageHeaderHeading>
        <PageHeaderActions>
          <Button asChild variant="ghost" size="sm">
            <a href="#/runs" data-action="all-runs">
              All runs
            </a>
          </Button>
          <SplitButton size="sm" data-features="new">
            <SplitButtonAction asChild>
              <a href="#/authoring" data-action="new-feature">
                <PlusIcon />
                New feature
              </a>
            </SplitButtonAction>
            <SplitButtonMenu label="Start something else" data-action="new-menu">
              {NEW_KINDS.map((kind) => {
                const reason = unavailable(index, kind)
                return reason === null ? (
                  <SplitButtonItem key={kind} href={newArtifactHref(kind)} data-action={`new-${kind}`}>
                    <PlusIcon />
                    {NEW[kind].title}
                  </SplitButtonItem>
                ) : (
                  <SplitButtonItem
                    key={kind}
                    disabled
                    description={reason}
                    data-action={`new-${kind}`}
                    data-unavailable={kind}
                  >
                    <PlusIcon />
                    {NEW[kind].title}
                  </SplitButtonItem>
                )
              })}
            </SplitButtonMenu>
          </SplitButton>
        </PageHeaderActions>
      </PageHeader>

      {failed && <ErrorNote>The features could not be listed.</ErrorNote>}
      {canvas !== null && anyPullRequest && (
        <CanvasBar canvas={canvas} start={() => features.startCanvas()} onStarted={setCanvas} />
      )}
      {!failed && joined === null && <EmptyNote>Loading features…</EmptyNote>}

      {joined !== null && joined.pending.length > 0 && (
        <Card className="gap-0 divide-y overflow-hidden py-0" data-features-pending>
          {joined.pending.map((session) => (
            <a
              key={session.id}
              href={`#/authoring/${encodeURIComponent(session.id)}`}
              className="flex items-center gap-3 px-4 py-3 hover:bg-muted/50"
              data-session={session.id}
            >
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-medium">{titleOf(session)}</span>
                <span className="text-xs text-muted-foreground">{session.skill} · not in a folder yet</span>
              </span>
              <StatusChip status={session.status} />
              <ChevronRightIcon className="size-4 text-muted-foreground" />
            </a>
          ))}
        </Card>
      )}

      {joined !== null && joined.rows.length === 0 && joined.pending.length === 0 && (
        <EmptyNote>
          No features yet. <a href="#/authoring">Start one</a>: an agent interviews you here and writes its spec.
        </EmptyNote>
      )}

      {joined !== null && joined.rows.length > 0 && (
        <ul className="flex flex-col gap-3">
          {joined.rows.map((row) => (
            <li key={row.id}>
              <FeatureCard row={row} index={index} canvas={canvas?.server ?? null} />
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

/**
 * A start-form link, or the same button disabled with what the project is
 * missing, so an action is never silently absent.
 */
function NewAction({
  kind,
  reason,
  action,
  featureId,
  variant = 'outline',
  children,
}: {
  readonly kind: NewKind
  readonly reason: string | null
  readonly action: string
  readonly featureId?: string
  readonly variant?: 'outline' | 'ghost'
  readonly children: ReactNode
}) {
  if (reason !== null) {
    return (
      <Button variant={variant} size="sm" disabled title={reason} data-action={action} data-unavailable={kind}>
        <PlusIcon />
        {children}
      </Button>
    )
  }
  return (
    <Button asChild variant={variant} size="sm">
      <a href={newArtifactHref(kind, featureId)} data-action={action}>
        <PlusIcon />
        {children}
      </a>
    </Button>
  )
}

function FeatureCard({
  row,
  index,
  canvas,
}: {
  readonly row: FeatureRow
  readonly index: AuthoringIndex | null
  /** Where the project's review canvases are served, once known (§26). */
  readonly canvas: CanvasServer | null
}) {
  const spec = row.documents.find((document) => document.kind === 'spec')
  const architectureDoc = row.documents.find((document) => document.kind === 'architecture')
  const planDoc = row.documents.find((document) => document.kind === 'plan')
  const others = row.documents.filter((document) => document.kind === 'other')
  return (
    <Card className="gap-3 px-4 py-4" data-feature={row.id}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <div className="flex min-w-0 flex-col">
          <h2 className="truncate font-medium">{row.title ?? row.id}</h2>
          <span className="truncate font-mono text-xs text-muted-foreground">{row.id}</span>
        </div>
        {row.updatedAt !== null && (
          <span className="text-xs text-muted-foreground">Updated {new Date(row.updatedAt).toLocaleString()}</span>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {spec !== undefined && <Step href={featureHref(row.id, spec.name)} data="spec">Spec</Step>}
        {row.architecture !== null ? (
          <Step href={`#/architectures/${encodeURIComponent(row.architecture.id)}`} data="architecture">
            Architecture
            <Chip tone={row.architecture.status === 'approved' ? 'ok' : 'idle'}>
              {row.architecture.status === 'approved' ? 'approved' : 'in review'}
            </Chip>
          </Step>
        ) : (
          architectureDoc !== undefined && (
            <Step href={featureHref(row.id, architectureDoc.name)} data="architecture">
              Architecture
            </Step>
          )
        )}
        {row.plan !== null ? (
          <>
            <Step href={`#/plans/${encodeURIComponent(row.plan.id)}`} data="plan">
              Plan
              <Chip tone={!row.plan.valid ? 'error' : row.plan.status === 'approved' ? 'ok' : 'idle'}>
                {!row.plan.valid ? 'issues' : row.plan.status === 'approved' ? 'approved' : 'in review'}
              </Chip>
            </Step>
            <Step href={`#/editor/${encodeURIComponent(row.plan.id)}`} data="editor">
              Plan editor
            </Step>
          </>
        ) : (
          planDoc !== undefined && (
            <Step href={featureHref(row.id, planDoc.name)} data="plan">
              Plan
            </Step>
          )
        )}
        {row.run !== null && (
          <Step href={`#/runs/${encodeURIComponent(row.run.runId)}`} data="run">
            Run
            <Chip tone={runTone(row.run.status)}>{row.run.status}</Chip>
          </Step>
        )}
        {others.map((document) => (
          <Step key={document.name} href={featureHref(row.id, document.name)} data="document" quiet>
            {document.name}
          </Step>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-1" data-feature-actions>
        {NEW_KINDS.map((kind) => (
          <NewAction
            key={kind}
            kind={kind}
            reason={unavailable(index, kind)}
            action={`feature-new-${kind}`}
            featureId={row.id}
            variant="ghost"
          >
            {NEW[kind].short}
          </NewAction>
        ))}
      </div>
      {row.sessions.length > 0 && (
        <ul className="flex flex-col gap-1 border-t pt-3">
          {row.sessions.map((session) => (
            <li key={session.id}>
              <a
                href={`#/authoring/${encodeURIComponent(session.id)}`}
                className="flex items-center gap-2 text-sm hover:underline"
                data-session={session.id}
              >
                <span className="min-w-0 flex-1 truncate">
                  {session.skill} <span className="text-muted-foreground">· {session.harness}</span>
                </span>
                <StatusChip status={session.status} />
              </a>
            </li>
          ))}
        </ul>
      )}
      <PullRequestStack pullRequests={row.pullRequests} server={canvas} />
    </Card>
  )
}

function Step({
  href,
  data,
  quiet = false,
  children,
}: {
  readonly href: string
  readonly data: string
  readonly quiet?: boolean
  readonly children: ReactNode
}) {
  return (
    <Button asChild variant={quiet ? 'ghost' : 'outline'} size="sm">
      <a href={href} data-feature-link={data}>
        {children}
      </a>
    </Button>
  )
}

// ---------------------------------------------------------------------------
// #/features/<id>/<document>
// ---------------------------------------------------------------------------

export function FeatureDocumentView({
  features,
  featureId,
  name,
}: {
  readonly features: FeaturesClient
  readonly featureId: string
  readonly name: string
}) {
  const [document, setDocument] = useState<FeatureDocumentResponse | null>(null)
  const [failed, setFailed] = useState<string | null>(null)

  useEffect(() => {
    let stopped = false
    features.document(featureId, name).then(
      (next) => {
        if (!stopped) setDocument(next)
      },
      (error: unknown) => {
        if (stopped) return
        setFailed(
          error instanceof FeatureRefused && (error.code === 'unknown_feature' || error.code === 'unknown_document')
            ? `There is no ${name} in this feature's folder.`
            : 'The document could not be loaded.',
        )
      },
    )
    return () => {
      stopped = true
    }
  }, [features, featureId, name])

  return (
    <section className="flex flex-col gap-5" data-view="feature-document">
      <a href="#/" className="-mb-3 w-fit text-[13px] text-muted-foreground hover:text-foreground">
        ← Features
      </a>
      <PageHeader>
        <PageHeaderHeading>
          <PageHeaderTitle>{name}</PageHeaderTitle>
          <PageHeaderMeta>
            <span className="font-mono">{document?.path ?? featureId}</span>
          </PageHeaderMeta>
        </PageHeaderHeading>
      </PageHeader>
      {failed !== null && <ErrorNote>{failed}</ErrorNote>}
      {failed === null && document === null && <EmptyNote>Loading…</EmptyNote>}
      {document !== null && (
        <Card className="px-6 py-5">
          <Prose text={document.text} />
        </Card>
      )}
    </section>
  )
}
