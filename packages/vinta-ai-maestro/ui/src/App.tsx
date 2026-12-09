/**
 * Ten views, so the route is the fragment and there is still no router.
 *
 * The fragment is also the only navigation that is safe to render: the token
 * lives in the page's query string, and a fragment link leaves it exactly
 * where the daemon put it — never copied into an `href`, never in a referrer.
 *
 * The `key` on both live views is deliberate. Switching runs must not carry
 * one run's cursor into another's stream, and switching nodes must not show
 * one node's transcript under another's name; remounting is the cheapest way
 * to be sure neither can happen.
 *
 * The chrome is the design system’s shell: one sticky bar — brand, the two
 * sections, the notification inbox, the theme — and one bounded column under it.
 * Nothing decorative; this is a tool, and the bar's whole job is to say where
 * you are and get out of the way.
 *
 * Two sections, because everything a feature has hangs off the Features page:
 * starting one, its plan under review and in the editor, its run. The runs,
 * plans and editor lists still have their routes, reached from there; the
 * daemon log is a tab of Project Settings. Inside Maestro Desktop the bar
 * leaves the brand out: the app's own projects sidebar wears it.
 *
 * A project that is not set up yet (no `create-spec` skill) has neither: its
 * features need the skills setup writes, and its settings file is what setup
 * writes. Both routes go to the setup page instead, and the bar shows it alone.
 */
import { LayoutListIcon, SettingsIcon, WrenchIcon } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import {
  AppBrand,
  AppMain,
  AppNav,
  AppNavLink,
  AppShell,
  AppTopbar,
  AppTopbarActions,
} from 'vinta-design-system/layout'
import { ArchitectureReviewView } from './ArchitectureReview.tsx'
import { pageArchitecturesClient, type ArchitecturesClient } from './architectures-client.ts'
import { AuthoringList, AuthoringView } from './Authoring.tsx'
import { pageAuthoringClient, type AuthoringClient } from './authoring-client.ts'
import { BrandMark } from './Brand.tsx'
import type { Client } from './client.ts'
import { DiffView } from './DiffView.tsx'
import { EditorList, EditorView } from './Editor.tsx'
import { FeatureDocumentView, Features } from './Features.tsx'
import { NewArtifact, type NewKind } from './NewArtifact.tsx'
import { pageFeaturesClient, type FeaturesClient } from './features-client.ts'
import { Logs } from './Logs.tsx'
import { Segmented } from './Segmented.tsx'
import { pageLogsClient, type LogsClient } from './logs-client.ts'
import { pageWorkflowClient, type WorkflowClient } from './editor-client.ts'
import { NodeView } from './Node.tsx'
import { PlanReviewView, PlansList } from './PlanReview.tsx'
import { pagePlansClient, type PlansClient } from './plans-client.ts'
import { Notifications } from './Notifications.tsx'
import { useAttention } from './notifications.ts'
import { AnalyticsView } from './Analytics.tsx'
import { Replay } from './Replay.tsx'
import { pageReplayClient, type ReplayClient } from './replay-client.ts'
import { Run } from './Run.tsx'
import { Runs } from './Runs.tsx'
import { SettingsView } from './Settings.tsx'
import { pageSettingsClient, type SettingsClient } from './settings-client.ts'
import { pageDevicesClient, type DevicesClient } from './devices-client.ts'
import { ThemeProvider, ThemeToggle } from './theme.tsx'
import { inDesktopApp } from './token.ts'

// A run id is one segment — `encodeURIComponent` guarantees it — so the node
// route cannot be swallowed by the run route.
const RUN_ROUTE = /^#\/runs\/([^/]+)$/
const NODE_ROUTE = /^#\/runs\/([^/]+)\/nodes\/(.+)$/
// A node id is one segment too (same guarantee), so `/changes` after it is
// this route and not part of the id. The optional `?file=` is which file to
// scroll to — a query inside the fragment, because the real query string is
// the token's and nothing else may be written into it.
const CHANGES_ROUTE = /^#\/runs\/([^/]+)\/nodes\/([^/]+)\/changes(?:\?file=(.*))?$/
const REPLAY_ROUTE = /^#\/runs\/([^/]+)\/replay$/
const ANALYTICS_ROUTE = /^#\/runs\/([^/]+)\/analytics$/
const EDITOR_ROUTE = /^#\/editor(?:\/([^/]+))?$/
const LOGS_ROUTE = /^#\/logs$/
const PLANS_ROUTE = /^#\/plans(?:\/([^/]+))?$/
const ARCHITECTURES_ROUTE = /^#\/architectures(?:\/([^/]+))?$/
const SETTINGS_ROUTE = /^#\/settings$/
const AUTHORING_ROUTE = /^#\/authoring(?:\/([^/]+))?$/
const RUNS_ROUTE = /^#\/runs$/
// A feature id and a document name are one segment each, so the two cannot run into each other.
const FEATURES_ROUTE = /^#\/features(?:\/([^/]+)\/([^/]+))?$/
// New Prototype, New Architecture Plan, New Development Plan: from the page, or from a feature's card.
const NEW_ROUTE = /^#\/new\/(prototype|architecture|plan)(?:\/([^/]+))?$/

type Route =
  // The Features page (`#/`, `#/features`) and one of a feature's documents.
  | { readonly kind: 'features'; readonly document: { readonly featureId: string; readonly name: string } | null }
  | { readonly kind: 'runs' }
  | { readonly kind: 'run'; readonly runId: string; readonly nodeId: string | null }
  // §13.2's replay is its own member rather than a flag on `run`: it reads a
  // different endpoint, holds a scrub position instead of a socket, and must
  // remount when the run changes. A boolean field would have made those three
  // facts conditional inside one view.
  | { readonly kind: 'replay'; readonly runId: string }
  // §13.3's analytics and §13.6's report, one page: where the time went,
  // live, and the post-mortem once there is one. Its own member for the
  // reasons replay is.
  | { readonly kind: 'analytics'; readonly runId: string }
  // §10's diff, full page. Its own member for the same reasons replay is: a
  // different read, a different layout, and a remount when the node changes.
  | {
      readonly kind: 'changes'
      readonly runId: string
      readonly nodeId: string
      readonly file: string | null
    }
  | { readonly kind: 'editor'; readonly workflowId: string | null }
  // §19: a plan under review. Its own member, not the editor's: it reads the
  // plan and its review rather than the bare workflow, and it writes comments
  // rather than the document.
  | { readonly kind: 'plans'; readonly workflowId: string | null }
  // §23.2: a feature's architecture under review. Listed on the plans page.
  | { readonly kind: 'architecture'; readonly architectureId: string }
  // Not addressed by a run, because the records worth reading most are the
  // ones with no run to address them by: a bind that failed, a start request
  // refused before a run id existed, a crash with three runs in flight.
  | { readonly kind: 'logs' }
  // §18.6: the project's `.vinta-ai-workflows.yaml`, not anything a run owns.
  | { readonly kind: 'settings' }
  // §21: a hosted spec or plan session, or the page that starts one.
  | { readonly kind: 'authoring'; readonly sessionId: string | null }
  // §10: the start form for a prototype, architecture or plan session, maybe from a feature's card.
  | { readonly kind: 'new'; readonly artifact: NewKind; readonly featureId: string | null }

/**
 * The editor talks to workflow endpoints the run client does not carry, so it
 * gets its own. It is built from the page's own origin and the token already
 * in the query string — the same read `main.tsx` does, and the reason this is
 * a prop with a default rather than a second argument to the entry point.
 */
export function App({
  client,
  workflows,
  replay,
  logs,
  plans,
  architectures,
  settings,
  authoring,
  devices,
  features,
}: {
  readonly client: Client
  /** The Features page's folders, for the same reason `workflows` is a prop. */
  readonly features?: FeaturesClient
  readonly workflows?: WorkflowClient
  /** §13.2's log reader, for the same reason `workflows` is a prop. */
  readonly replay?: ReplayClient
  /** The daemon's own log, for the same reason again. */
  readonly logs?: LogsClient
  /** §19's plan review, for the same reason again. */
  readonly plans?: PlansClient
  /** §23.2's architecture review, for the same reason again. */
  readonly architectures?: ArchitecturesClient
  /** §18.6's configuration editor, for the same reason again. */
  readonly settings?: SettingsClient
  /** §25's paired devices, on the Settings page, for the same reason again. */
  readonly devices?: DevicesClient
  /** §21's hosted authoring, for the same reason again. */
  readonly authoring?: AuthoringClient
}) {
  const [route, setRoute] = useState<Route | null>(() => routeOf(location.hash))
  const workflowClient = useMemo(() => workflows ?? pageWorkflowClient(), [workflows])
  const replayClient = useMemo(() => replay ?? pageReplayClient(), [replay])
  const logsClient = useMemo(() => logs ?? pageLogsClient(), [logs])
  const plansClient = useMemo(() => plans ?? pagePlansClient(), [plans])
  const architecturesClient = useMemo(() => architectures ?? pageArchitecturesClient(), [architectures])
  const settingsClient = useMemo(() => settings ?? pageSettingsClient(), [settings])
  const devicesClient = useMemo(() => devices ?? pageDevicesClient(), [devices])
  const authoringClient = useMemo(() => authoring ?? pageAuthoringClient(), [authoring])
  const featuresClient = useMemo(() => features ?? pageFeaturesClient(), [features])
  // §9.1: what is waiting is announced whatever is on screen, not only on its run.
  useAttention(client.attention)

  useEffect(() => {
    const onHashChange = (): void => setRoute(routeOf(location.hash))
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  // Asked on every route change, and every few seconds while the answer is
  // no: setup finishes in a session on another page, and the bar should offer
  // Features as soon as it has. `null` until it answers.
  const [setUp, setSetUp] = useState<boolean | null>(null)
  const gate = gated(route)
  useEffect(() => {
    let live = true
    const check = (): void => {
      authoringClient.index().then(
        (index) => {
          if (live) setSetUp(index.skills['create-spec'])
        },
        // The index failing says nothing about setup; the page is shown, and
        // reports its own failure, rather than locked behind a check that broke.
        () => {
          if (live) setSetUp((known) => known ?? true)
        },
      )
    }
    check()
    const timer = setUp === false ? setInterval(check, SETUP_RECHECK_MS) : undefined
    return () => {
      live = false
      if (timer !== undefined) clearInterval(timer)
    }
  }, [route, setUp, authoringClient])
  useEffect(() => {
    if (!gate || setUp !== false) return
    // Replaced, not pushed: Back must not land on the page it was turned away from.
    history.replaceState(history.state, '', SETUP_HASH)
    setRoute(routeOf(SETUP_HASH))
  }, [gate, setUp])

  const section = route?.kind === 'settings' || route?.kind === 'logs' ? 'settings' : 'features'

  return (
    <ThemeProvider>
      <AppShell className="app">
        <AppTopbar className="app-head">
          {!inDesktopApp() && (
            <AppBrand href="#/" data-brand>
              <BrandMark />
              {/* The name wraps onto two lines on a phone and pushes the inbox off
                  the edge; the mark alone is the brand there. */}
              <span className="hidden sm:inline">AI Maestro</span>
            </AppBrand>
          )}
          <AppNav className="min-w-0 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {setUp === false ? (
              <AppNavLink href={SETUP_HASH} current={route?.kind === 'authoring'} data-nav="setup">
                <WrenchIcon />
                Project setup
              </AppNavLink>
            ) : (
              <>
                <AppNavLink href="#/" current={section === 'features'}>
                  <LayoutListIcon />
                  Features
                </AppNavLink>
                <AppNavLink href="#/settings" current={section === 'settings'}>
                  <SettingsIcon />
                  Project Settings
                </AppNavLink>
              </>
            )}
          </AppNav>
          {/* One row on a phone too: the inbox and the theme never wrap under each other. */}
          <AppTopbarActions className="shrink-0 flex-nowrap">
            {/* §9.1's browser channel: the inbox, the opt-in and the reminders. */}
            <Notifications />
            <ThemeToggle />
          </AppTopbarActions>
        </AppTopbar>
        <AppMain>{view()}</AppMain>
      </AppShell>
    </ThemeProvider>
  )

  function view() {
    // Nothing until the setup check answers, so a project that is not set up
    // never shows its Features page on the way to setup.
    if (gate && setUp !== true) return null
    if (route === null || route.kind === 'features') {
      return route?.document == null ? (
        <Features
          client={client}
          features={featuresClient}
          plans={plansClient}
          architectures={architecturesClient}
          authoring={authoringClient}
        />
      ) : (
        <FeatureDocumentView
          key={`${route.document.featureId}/${route.document.name}`}
          features={featuresClient}
          featureId={route.document.featureId}
          name={route.document.name}
        />
      )
    }
    if (route.kind === 'runs') return <Runs client={client} />
    if (route.kind === 'new') {
      return (
        <NewArtifact
          key={`${route.artifact}/${route.featureId ?? ''}`}
          authoring={authoringClient}
          kind={route.artifact}
          featureId={route.featureId}
        />
      )
    }
    if (route.kind === 'logs' || route.kind === 'settings') {
      return (
        <div className="flex flex-col gap-5">
          <Segmented
            label="Project Settings"
            size="sm"
            className="w-fit"
            options={[
              { value: 'settings', label: 'Configuration' },
              { value: 'logs', label: 'Logs' },
            ]}
            value={route.kind}
            onChange={(next) => {
              location.hash = next === 'logs' ? '#/logs' : '#/settings'
            }}
          />
          {route.kind === 'logs' ? <Logs logs={logsClient} /> : <SettingsView settings={settingsClient} devices={devicesClient} />}
        </div>
      )
    }
    if (route.kind === 'authoring') {
      return route.sessionId === null ? (
        <AuthoringList authoring={authoringClient} />
      ) : (
        <AuthoringView key={route.sessionId} authoring={authoringClient} sessionId={route.sessionId} />
      )
    }
    if (route.kind === 'architecture') {
      return (
        <ArchitectureReviewView
          key={route.architectureId}
          architectures={architecturesClient}
          architectureId={route.architectureId}
          authoring={authoringClient}
        />
      )
    }
    if (route.kind === 'plans') {
      return route.workflowId === null ? (
        <PlansList plans={plansClient} architectures={architecturesClient} />
      ) : (
        <PlanReviewView
          key={route.workflowId}
          plans={plansClient}
          planId={route.workflowId}
          authoring={authoringClient}
          workflows={workflowClient}
        />
      )
    }
    if (route.kind === 'editor') {
      return route.workflowId === null ? (
        <EditorList workflows={workflowClient} />
      ) : (
        <EditorView
          key={route.workflowId}
          workflows={workflowClient}
          workflowId={route.workflowId}
        />
      )
    }
    if (route.kind === 'analytics') {
      return <AnalyticsView key={route.runId} client={client} runId={route.runId} />
    }
    if (route.kind === 'replay') {
      return (
        <Replay key={route.runId} client={client} replay={replayClient} runId={route.runId} />
      )
    }
    if (route.kind === 'changes') {
      return (
        <DiffView
          key={`${route.runId}/${route.nodeId}`}
          client={client}
          runId={route.runId}
          nodeId={route.nodeId}
          file={route.file}
        />
      )
    }
    if (route.nodeId === null) {
      return <Run key={route.runId} client={client} runId={route.runId} />
    }
    return (
      <NodeView
        key={`${route.runId}/${route.nodeId}`}
        client={client}
        workflows={workflowClient}
        runId={route.runId}
        nodeId={route.nodeId}
      />
    )
  }
}


/** The setup page: the New feature page, which offers setup while the project has no `create-spec`. */
const SETUP_HASH = '#/authoring'
const SETUP_RECHECK_MS = 10_000

/** The pages a project that is not set up has no use for: Features (the landing page), its start forms and Project Settings. */
function gated(route: Route | null): boolean {
  return route === null || route.kind === 'features' || route.kind === 'new' || route.kind === 'settings'
}

function routeOf(hash: string): Route | null {
  const features = FEATURES_ROUTE.exec(hash)
  if (features !== null) {
    const [, featureId, name] = features
    return {
      kind: 'features',
      document:
        featureId === undefined || name === undefined
          ? null
          : { featureId: decodeURIComponent(featureId), name: decodeURIComponent(name) },
    }
  }
  const fresh = NEW_ROUTE.exec(hash)
  if (fresh !== null) {
    const [, artifact, featureId] = fresh
    return {
      kind: 'new',
      artifact: artifact as NewKind,
      featureId: featureId === undefined ? null : decodeURIComponent(featureId),
    }
  }
  if (RUNS_ROUTE.test(hash)) return { kind: 'runs' }
  if (LOGS_ROUTE.test(hash)) return { kind: 'logs' }
  if (SETTINGS_ROUTE.test(hash)) return { kind: 'settings' }
  const authoring = AUTHORING_ROUTE.exec(hash)
  if (authoring !== null) {
    const id = authoring[1]
    return { kind: 'authoring', sessionId: id === undefined ? null : decodeURIComponent(id) }
  }
  const architecture = ARCHITECTURES_ROUTE.exec(hash)
  if (architecture !== null) {
    const id = architecture[1]
    return id === undefined ? { kind: 'plans', workflowId: null } : { kind: 'architecture', architectureId: decodeURIComponent(id) }
  }
  const plans = PLANS_ROUTE.exec(hash)
  if (plans !== null) {
    const id = plans[1]
    return { kind: 'plans', workflowId: id === undefined ? null : decodeURIComponent(id) }
  }
  const editor = EDITOR_ROUTE.exec(hash)
  if (editor !== null) {
    const id = editor[1]
    return { kind: 'editor', workflowId: id === undefined ? null : decodeURIComponent(id) }
  }
  const analytics = ANALYTICS_ROUTE.exec(hash)
  if (analytics?.[1] !== undefined) {
    return { kind: 'analytics', runId: decodeURIComponent(analytics[1]) }
  }
  const replay = REPLAY_ROUTE.exec(hash)
  if (replay?.[1] !== undefined) {
    return { kind: 'replay', runId: decodeURIComponent(replay[1]) }
  }
  const changes = CHANGES_ROUTE.exec(hash)
  if (changes?.[1] !== undefined && changes[2] !== undefined) {
    return {
      kind: 'changes',
      runId: decodeURIComponent(changes[1]),
      nodeId: decodeURIComponent(changes[2]),
      file: changes[3] === undefined || changes[3] === '' ? null : decodeURIComponent(changes[3]),
    }
  }
  const node = NODE_ROUTE.exec(hash)
  if (node?.[1] !== undefined && node[2] !== undefined) {
    return {
      kind: 'run',
      runId: decodeURIComponent(node[1]),
      nodeId: decodeURIComponent(node[2]),
    }
  }
  const run = RUN_ROUTE.exec(hash)
  return run?.[1] === undefined
    ? null
    : { kind: 'run', runId: decodeURIComponent(run[1]), nodeId: null }
}
