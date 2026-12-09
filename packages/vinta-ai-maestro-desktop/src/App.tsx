/**
 * The app's own webview: the project sidebar, "Waiting on you", a project's
 * details and the settings, in the app's one window.
 *
 * A project's maestro page, its prototype viewer and its review canvases show
 * in this window too, beside the sidebar, but not in this webview: Rust places
 * a webview of their own over the main area (`PageFrame` measures it). That webview holds the
 * project's operator token, so it is kept apart from this one, which holds no
 * token and is the only webview with access to the app's commands.
 *
 * The sidebar collapses to a rail of one button per project, so switching
 * projects is always a click away. It wears the app's brand either way, the
 * wordmark open and its V collapsed; the project pages leave theirs out.
 */
import { FolderPlus, House, LoaderCircle, Network, PanelLeftClose, PanelLeftOpen, Plus, Settings as SettingsIcon, Terminal, TriangleAlert } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { cn } from 'vinta-design-system/lib/utils'
import { Alert, AlertDescription, AlertTitle } from 'vinta-design-system/ui/alert'
import { Badge } from 'vinta-design-system/ui/badge'
import { Button } from 'vinta-design-system/ui/button'

import { BrandMark, BrandV } from './Brand.tsx'
import type { AppInfo, Bridge, FrontPage, ProjectView, ProjectWaiting } from './bridge.ts'
import { PageFrame } from './PageFrame.tsx'
import { projectLine, STATE } from './text.ts'
import { Home } from './views/Home.tsx'
import { ProjectDetails } from './views/ProjectDetails.tsx'
import { AddRemote } from './views/RemoteForm.tsx'
import { Settings } from './views/Settings.tsx'
import { AddWsl } from './views/WslForm.tsx'

export type View = { at: 'home' } | { at: 'settings' } | { at: 'add-remote' } | { at: 'add-wsl' } | { at: 'project'; id: string }

export interface Snapshot {
  info: AppInfo | null
  projects: ProjectView[]
  waiting: ProjectWaiting[]
  /** The page Rust shows over the main area, or null when this webview's own view shows. */
  front: FrontPage | null
}

/** Reads everything the window shows, again on every change the Rust side announces. */
export function useSnapshot(bridge: Bridge): Snapshot & { refresh: () => Promise<void> } {
  const [snapshot, setSnapshot] = useState<Snapshot>({ info: null, projects: [], waiting: [], front: null })
  const refresh = useCallback(
    () =>
      Promise.all([bridge.appInfo(), bridge.listProjects(), bridge.waiting(), bridge.frontPage()]).then(([info, projects, waiting, front]) =>
        setSnapshot({ info, projects, waiting, front }),
      ),
    [bridge],
  )
  useEffect(() => {
    void refresh()
    return bridge.subscribe(() => void refresh())
  }, [bridge, refresh])
  return { ...snapshot, refresh }
}

export function App({ bridge }: { bridge: Bridge }) {
  const { info, projects, waiting, front: frontPage, refresh } = useSnapshot(bridge)
  const [view, setViewState] = useState<View>({ at: 'home' })
  const [error, setError] = useState<string | null>(null)
  const [sidebarOpen, setSidebarOpen] = useSidebar()
  // A page whose project left the list has nothing to show.
  const front = frontPage !== null && projects.some((project) => project.id === frontPage.id) ? frontPage : null

  const attempt = useCallback(
    async (action: () => Promise<unknown>) => {
      setError(null)
      try {
        await action()
      } catch (thrown) {
        setError(typeof thrown === 'string' ? thrown : thrown instanceof Error ? thrown.message : 'That did not work')
      }
      await refresh().catch(() => {})
    },
    [refresh],
  )

  /** Set while this webview hides the page itself, so the page going is not taken for its project closing. */
  const hiding = useRef(false)

  /** Goes to one of this webview's own views, hiding the page in front if one is. */
  const setView = useCallback(
    (next: View) => {
      setViewState(next)
      if (front === null) return
      hiding.current = true
      void bridge.hidePages().catch(() => {
        hiding.current = false
      })
    },
    [bridge, front],
  )

  /** A project's sidebar entry: its page when it is open, its details otherwise. */
  const goToProject = (project: ProjectView) =>
    project.state === 'ready' ? attempt(() => bridge.showProject(project.id)) : setView({ at: 'project', id: project.id })

  // A page that goes away by itself (its project closed or its `ui` stopped) leaves that project's
  // details. One this webview hid, to show Settings or "Waiting on you", leaves the view it chose.
  const lastFront = useRef<FrontPage | null>(null)
  useEffect(() => {
    if (front === null && lastFront.current !== null && !hiding.current) setViewState({ at: 'project', id: lastFront.current.id })
    if (front === null) hiding.current = false
    lastFront.current = front
  }, [front])

  // A project that just opened shows its page, unless the person has moved on elsewhere meanwhile.
  const viewRef = useRef(view)
  viewRef.current = view
  const frontRef = useRef(front)
  frontRef.current = front
  useEffect(
    () =>
      bridge.onPageRequested((id) => {
        const at = viewRef.current
        const here = at.at === 'home' || at.at === 'add-remote' || at.at === 'add-wsl' || (at.at === 'project' && at.id === id)
        if (here && frontRef.current === null) void bridge.showProject(id).catch(() => {})
      }),
    [bridge],
  )

  const addProject = () =>
    attempt(async () => {
      const path = await bridge.pickFolder()
      if (path === null) return
      const id = await bridge.addProject(path)
      // The list must hold it before its details show, or they find nothing and go home.
      await refresh()
      setView({ at: 'project', id })
    })

  const current = view.at === 'project' ? projects.find((project) => project.id === view.id) : undefined
  // A removed project's details have nothing to show.
  useEffect(() => {
    if (view.at === 'project' && current === undefined && projects.length > 0) setViewState({ at: 'home' })
  }, [view, current, projects.length])
  const frontProject = front === null ? undefined : projects.find((project) => project.id === front.id)
  /** The project the sidebar marks as current: the page's, or the details'. */
  const selected = frontProject?.id ?? (view.at === 'project' ? view.id : null)

  const total = waiting.reduce((sum, project) => sum + project.items.length, 0)

  return (
    <div className="flex h-full w-full bg-background font-sans text-foreground antialiased">
      {sidebarOpen ? (
        <nav aria-label="Projects" className="flex w-60 shrink-0 flex-col border-r bg-muted/40" data-app-chrome data-sidebar="open">
          <div className="flex h-12 shrink-0 items-center gap-2 pr-2 pl-4 text-sm font-semibold tracking-tight">
            <BrandMark />
            <span className="flex-1">AI Maestro</span>
            <Button variant="ghost" size="icon-xs" aria-label="Collapse the sidebar" data-action="collapse-sidebar" onClick={() => setSidebarOpen(false)}>
              <PanelLeftClose />
            </Button>
          </div>
          <div className="px-2">
            <SidebarButton current={front === null && view.at === 'home'} onClick={() => setView({ at: 'home' })}>
              <House className="size-4 shrink-0 text-muted-foreground" />
              <span className="flex-1 truncate text-left">Waiting on you</span>
              {total > 0 && <Badge variant="attention">{total}</Badge>}
            </SidebarButton>
          </div>
          <div className="mt-4 flex items-center justify-between pr-2 pl-4">
            <h2 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">Projects</h2>
            <Button variant="ghost" size="icon-xs" aria-label="Add project" onClick={addProject}>
              <Plus />
            </Button>
          </div>
          <ul className="mt-1 flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2">
            {projects.map((project) => (
              <li key={project.id}>
                <SidebarButton current={selected === project.id} onClick={() => goToProject(project)} className="h-12">
                  <StateDot project={project} />
                  <span className="flex min-w-0 flex-1 flex-col text-left">
                    <span className={cn('truncate', project.state === 'closed' && 'text-muted-foreground')}>{project.name}</span>
                    <span className="truncate text-xs font-normal text-muted-foreground">{projectLine(project)}</span>
                  </span>
                  {project.state === 'starting' && <LoaderCircle className="size-3.5 shrink-0 animate-spin text-muted-foreground" />}
                  {project.state === 'failed' && <TriangleAlert className="size-3.5 shrink-0 text-tone-error-foreground" />}
                  {project.state === 'ready' && project.waiting > 0 && <Badge variant="attention">{project.waiting}</Badge>}
                </SidebarButton>
              </li>
            ))}
          </ul>
          <div className="flex flex-col gap-2 border-t p-2">
            <Button variant="outline" size="sm" className="justify-start" data-action="add-project" onClick={addProject}>
              <FolderPlus />
              Add project
            </Button>
            <Button variant="ghost" size="sm" className="justify-start" data-action="add-remote" onClick={() => setView({ at: 'add-remote' })}>
              <Network />
              Add remote project
            </Button>
            {info?.wsl === true && (
              <Button variant="ghost" size="sm" className="justify-start" data-action="add-wsl" onClick={() => setView({ at: 'add-wsl' })}>
                <Terminal />
                Add WSL project
              </Button>
            )}
            <SidebarButton current={front === null && view.at === 'settings'} onClick={() => setView({ at: 'settings' })}>
              <SettingsIcon className="size-4 shrink-0 text-muted-foreground" />
              <span className="flex-1 text-left">Settings</span>
              {info !== null && <span className="text-xs font-normal text-muted-foreground">{info.version}</span>}
            </SidebarButton>
          </div>
        </nav>
      ) : (
        // Collapsed: a rail that still switches projects, one button per project with its state.
        <nav aria-label="Projects" className="flex w-12 shrink-0 flex-col items-center gap-1 border-r bg-muted/40 py-2" data-app-chrome data-sidebar="collapsed">
          <div className="grid h-8 place-items-center" data-brand>
            <BrandV />
          </div>
          <Button variant="ghost" size="icon-sm" aria-label="Expand the sidebar" data-action="expand-sidebar" onClick={() => setSidebarOpen(true)}>
            <PanelLeftOpen />
          </Button>
          <RailButton label={total > 0 ? `Waiting on you, ${total}` : 'Waiting on you'} current={front === null && view.at === 'home'} onClick={() => setView({ at: 'home' })}>
            <House className="size-4" />
            {total > 0 && <span className="absolute top-1 right-1 size-2 rounded-full bg-tone-attention" />}
          </RailButton>
          <ul className="mt-2 flex min-h-0 w-full flex-1 flex-col items-center gap-1 overflow-y-auto border-t pt-2">
            {projects.map((project) => (
              <li key={project.id}>
                <RailButton label={`${project.name}, ${STATE[project.state].label}`} current={selected === project.id} onClick={() => goToProject(project)}>
                  <span className={cn('text-sm font-semibold uppercase', project.state === 'closed' && 'text-muted-foreground')}>{project.name.slice(0, 1)}</span>
                  <span className="absolute right-1 bottom-1">
                    <StateDot project={project} />
                  </span>
                  {project.state === 'ready' && project.waiting > 0 && <span className="absolute top-1 right-1 size-2 rounded-full bg-tone-attention" />}
                </RailButton>
              </li>
            ))}
          </ul>
          <RailButton label="Add project" current={false} onClick={addProject}>
            <FolderPlus className="size-4" />
          </RailButton>
          <RailButton label="Settings" current={front === null && view.at === 'settings'} onClick={() => setView({ at: 'settings' })}>
            <SettingsIcon className="size-4" />
          </RailButton>
        </nav>
      )}
      {front !== null && frontProject !== undefined ? (
        <PageFrame
          key={frontProject.id}
          bridge={bridge}
          project={frontProject}
          page={front.page}
          error={error}
          onPage={(page) =>
            attempt(() =>
              page === 'project'
                ? bridge.showProject(frontProject.id)
                : page === 'prototype'
                  ? bridge.showPrototype(frontProject.id)
                  : bridge.showReview(frontProject.id),
            )
          }
          onClosePrototype={() => attempt(() => bridge.closePrototype(frontProject.id))}
          onCloseReview={() => attempt(() => bridge.closeReview(frontProject.id))}
          onDetails={() => setView({ at: 'project', id: frontProject.id })}
        />
      ) : (
      <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
        {error !== null && (
          <div className="mx-auto w-full max-w-4xl px-8 pt-6">
            <Alert variant="destructive">
              <AlertTitle>That did not work</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          </div>
        )}
        {info?.runtimeError != null && (
          <div className="mx-auto w-full max-w-4xl px-8 pt-6">
            <Alert variant="destructive">
              <AlertTitle>This build carries no maestro</AlertTitle>
              <AlertDescription>{info.runtimeError}</AlertDescription>
            </Alert>
          </div>
        )}
        {view.at === 'home' && (
          <Home
            projects={projects}
            waiting={waiting}
            onAdd={addProject}
            onGo={(id, route) => attempt(() => bridge.showProject(id, route))}
            onOpen={(id) =>
              // A remote project connects from a pasted address, on its details.
              projects.find((project) => project.id === id)?.kind === 'remote'
                ? setView({ at: 'project', id })
                : attempt(() => bridge.openProject(id))
            }
            onSelect={(id) => setView({ at: 'project', id })}
          />
        )}
        {view.at === 'add-remote' && (
          <AddRemote
            onCancel={() => setView({ at: 'home' })}
            onAdd={(address, name) =>
              attempt(async () => {
                const id = await bridge.addRemoteProject(address, name)
                await refresh()
                setView({ at: 'project', id })
              })
            }
          />
        )}
        {view.at === 'add-wsl' && (
          <AddWsl
            bridge={bridge}
            onCancel={() => setView({ at: 'home' })}
            onAdd={(distro, linuxPath) =>
              attempt(async () => {
                const id = await bridge.addWslProject(distro, linuxPath)
                await refresh()
                setView({ at: 'project', id })
              })
            }
          />
        )}
        {view.at === 'project' && current !== undefined && (
          <ProjectDetails
            key={current.id}
            project={current}
            bridge={bridge}
            onOpen={() => attempt(() => bridge.openProject(current.id))}
            onConnect={(address) => attempt(() => bridge.connectRemote(current.id, address))}
            onShow={() => attempt(() => bridge.showProject(current.id))}
            onBrowser={() => attempt(() => bridge.openInBrowser(current.id))}
            onClose={() => attempt(() => bridge.closeProject(current.id))}
            onRemove={() =>
              attempt(async () => {
                await bridge.removeProject(current.id)
                setView({ at: 'home' })
              })
            }
          />
        )}
        {view.at === 'settings' && info !== null && (
          <Settings
            info={info}
            bridge={bridge}
            onDetail={(detail) => attempt(() => bridge.setNotificationDetail(detail))}
            onNotifications={(on) => attempt(() => bridge.setNotifications(on))}
          />
        )}
      </main>
      )}
    </div>
  )
}

/** Where the sidebar's state is kept between launches: this webview's own storage. */
const SIDEBAR_KEY = 'vinta-ai-maestro-desktop.sidebar'

/** Whether the projects sidebar is open, remembered across launches. */
function useSidebar(): [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(SIDEBAR_KEY) !== 'collapsed'
    } catch {
      return true
    }
  })
  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_KEY, open ? 'open' : 'collapsed')
    } catch {
      // Storage refused: the sidebar opens again next launch.
    }
  }, [open])
  return [open, setOpen]
}

const DOT = { ok: 'bg-tone-ok', active: 'bg-tone-active', idle: 'bg-tone-idle', error: 'bg-tone-error', wait: 'bg-tone-wait' } as const

function StateDot({ project }: { project: ProjectView }) {
  const tone = STATE[project.state].tone
  return (
    <span className="relative inline-flex size-2 shrink-0" aria-label={STATE[project.state].label}>
      {project.state === 'starting' && <span className={cn('absolute inset-0 animate-ping rounded-full opacity-60', DOT[tone])} />}
      <span className={cn('relative size-2 rounded-full', DOT[tone])} />
    </span>
  )
}

/** One of the collapsed sidebar's square buttons. Its label is its name and its tooltip. */
function RailButton({ label, current, onClick, children }: { label: string; current: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-current={current ? 'page' : undefined}
      onClick={onClick}
      className={cn(
        'relative grid size-9 place-items-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50',
        current && 'bg-accent text-accent-foreground',
      )}
    >
      {children}
    </button>
  )
}

function SidebarButton({
  current,
  onClick,
  className,
  children,
}: {
  current: boolean
  onClick: () => void
  className?: string
  children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-current={current ? 'page' : undefined}
      onClick={onClick}
      className={cn(
        'flex h-9 w-full items-center gap-2.5 rounded-md px-2 text-sm font-medium outline-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50',
        current && 'bg-accent text-accent-foreground',
        className,
      )}
    >
      {children}
    </button>
  )
}

/** The main area's content column: a heading, an optional lead, then the content. */
export function Page({ title, lead, actions, children }: { title: ReactNode; lead?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-8 py-8">
      <header className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="flex min-w-0 flex-col gap-1">
          <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
          {lead !== undefined && <p className="max-w-prose text-sm text-muted-foreground">{lead}</p>}
        </div>
        {actions !== undefined && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </header>
      {children}
    </div>
  )
}
