/**
 * The main area while a project's page, its prototype viewer or a pull
 * request's review canvas is in front: a header with the project's name, its
 * pages and the project's actions, and under it the space Rust fills with the
 * page's own webview.
 *
 * This webview never draws the page; it measures where the page goes and tells
 * Rust, again whenever its layout changes. Rust keeps those margins and places
 * the page on every window resize by itself.
 */
import { Info, LoaderCircle, X } from 'lucide-react'
import { useEffect, useRef } from 'react'
import { cn } from 'vinta-design-system/lib/utils'
import { Button } from 'vinta-design-system/ui/button'

import type { Bridge, FrontPage, ProjectView } from './bridge.ts'

export function PageFrame({
  bridge,
  project,
  page,
  error,
  onPage,
  onClosePrototype,
  onCloseReview,
  onDetails,
}: {
  bridge: Bridge
  project: ProjectView
  page: FrontPage['page']
  error: string | null
  onPage: (page: FrontPage['page']) => void
  onClosePrototype: () => void
  onCloseReview: () => void
  onDetails: () => void
}) {
  const area = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const element = area.current
    if (element === null) return
    const report = () => {
      const rect = element.getBoundingClientRect()
      void bridge
        .setPageInsets({
          left: Math.max(0, rect.left),
          top: Math.max(0, rect.top),
          right: Math.max(0, window.innerWidth - rect.right),
          bottom: Math.max(0, window.innerHeight - rect.bottom),
          // Rust compares it with the window's size: on macOS the viewport starts under the title bar.
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
        })
        .catch(() => {})
    }
    report()
    window.addEventListener('resize', report)
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(report)
    observer?.observe(element)
    return () => {
      window.removeEventListener('resize', report)
      observer?.disconnect()
    }
  }, [bridge])

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-page={page}>
      {/* h-11: the header's height is the page's top margin, which Rust assumes until it is measured. */}
      <header className="flex h-11 shrink-0 items-center gap-3 border-b px-3" data-app-chrome>
        <h1 className="max-w-56 truncate text-sm font-semibold tracking-tight" title={project.path}>
          {project.name}
        </h1>
        <div role="tablist" aria-label="Pages" className="flex items-center gap-0.5 rounded-md bg-muted p-0.5">
          <PageTab current={page === 'project'} onClick={() => onPage('project')}>
            Maestro
          </PageTab>
          {project.prototype && (
            <span className="flex items-center">
              <PageTab current={page === 'prototype'} onClick={() => onPage('prototype')}>
                Prototype
              </PageTab>
              <Button variant="ghost" size="icon-xs" aria-label="Close the prototype" data-action="close-prototype" onClick={onClosePrototype}>
                <X />
              </Button>
            </span>
          )}
          {project.review && (
            <span className="flex items-center">
              <PageTab current={page === 'review'} onClick={() => onPage('review')}>
                Review
              </PageTab>
              <Button variant="ghost" size="icon-xs" aria-label="Close the review" data-action="close-review" onClick={onCloseReview}>
                <X />
              </Button>
            </span>
          )}
        </div>
        <span className="min-w-0 flex-1 truncate text-xs text-tone-error-foreground" role={error === null ? undefined : 'alert'} title={error ?? undefined}>
          {error}
        </span>
        <Button variant="ghost" size="sm" data-action="project-details" onClick={onDetails}>
          <Info />
          Details
        </Button>
      </header>
      <div ref={area} className="relative flex min-h-0 flex-1 items-center justify-center" data-page-area>
        {/* Seen only until the page's webview draws over it. */}
        <LoaderCircle className="size-5 animate-spin text-muted-foreground" aria-label="Loading the page" />
      </div>
    </div>
  )
}

function PageTab({ current, onClick, children }: { current: boolean; onClick: () => void; children: string }) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={current}
      onClick={onClick}
      className={cn(
        'h-7 rounded-sm px-2.5 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50',
        current && 'bg-background text-foreground shadow-xs',
      )}
    >
      {children}
    </button>
  )
}
