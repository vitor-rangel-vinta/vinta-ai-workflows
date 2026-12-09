/**
 * §26's model: the stack a feature's pull requests form, and the address of
 * one's review canvas. Pure, so the page and its tests read the same rules.
 */
import type { ThemePreference } from 'vinta-design-system/lib/theme'
import { SHARE_STAGES } from '../../src/authoring/share-wire.ts'
import type { CanvasServer, PullRequest } from '../../src/daemon/schemas.ts'

export interface StackNode {
  readonly pr: PullRequest
  readonly children: readonly StackNode[]
}

/**
 * The pull requests as a stack: each one under the PR whose head is its base.
 *
 * A run's PR with no such parent goes under its run's plan PR, the one that
 * lands them all (§8), so a run reads as one tree whatever its phases were
 * based on. Stage PRs (§24) lead, in the order the stages are written.
 *
 * A re-run opens no second PR for a head that has one, so two runs' rows can
 * name the same URL: the later row stands for it.
 */
export function stackPullRequests(pullRequests: readonly PullRequest[]): StackNode[] {
  const byUrl = new Map<string, PullRequest>()
  for (const pr of pullRequests) byUrl.set(pr.url, pr)
  const all = [...byUrl.values()]

  const byHead = new Map<string, PullRequest>()
  const planOf = new Map<string, PullRequest>()
  for (const pr of all) {
    byHead.set(pr.head, pr)
    if (pr.kind === 'plan' && pr.run !== null) planOf.set(pr.run.runId, pr)
  }

  const parents = new Map<PullRequest, PullRequest>()
  for (const pr of all) {
    const below = byHead.get(pr.base)
    const parent = below !== undefined && below !== pr ? below : pr.kind !== 'plan' && pr.run !== null ? planOf.get(pr.run.runId) : undefined
    if (parent !== undefined && parent !== pr) parents.set(pr, parent)
  }
  // Two branches based on each other would hang from each other and from no root.
  for (const pr of all) {
    const seen = new Set<PullRequest>([pr])
    for (let up = parents.get(pr); up !== undefined; up = parents.get(up)) {
      if (seen.has(up)) {
        parents.delete(pr)
        break
      }
      seen.add(up)
    }
  }

  const children = new Map<PullRequest, PullRequest[]>()
  for (const [pr, parent] of parents) children.set(parent, [...(children.get(parent) ?? []), pr])
  const node = (pr: PullRequest): StackNode => ({ pr, children: (children.get(pr) ?? []).sort(inOrder).map(node) })
  return all
    .filter((pr) => !parents.has(pr))
    .sort(inOrder)
    .map(node)
}

/** Stage PRs in the order their stages are written, then by number, which is the order they opened in. */
function inOrder(a: PullRequest, b: PullRequest): number {
  const rank = (pr: PullRequest): number => (pr.stage === null ? SHARE_STAGES.length : SHARE_STAGES.indexOf(pr.stage.stage))
  return rank(a) - rank(b) || (a.number ?? Number.MAX_SAFE_INTEGER) - (b.number ?? Number.MAX_SAFE_INTEGER)
}

/** How many of the stack's pull requests are still open. */
export function openCount(pullRequests: readonly PullRequest[]): number {
  return new Set(pullRequests.filter((pr) => pr.state === 'open').map((pr) => pr.url)).size
}

const STAGE_LABEL: Readonly<Record<(typeof SHARE_STAGES)[number], string>> = {
  spec: 'Spec',
  prototype: 'Prototype',
  architecture: 'Architecture',
  plan: 'Plan',
}

/** What a pull request is, and the quieter words after it. */
export function describePullRequest(pr: PullRequest): { readonly label: string; readonly note: string } {
  if (pr.stage !== null) return { label: STAGE_LABEL[pr.stage.stage], note: 'shared for review' }
  const phase = pr.run?.name ?? pr.run?.nodeId ?? 'Phase'
  if (pr.kind === 'plan') return { label: 'Whole plan', note: 'lands every phase' }
  if (pr.kind === 'integration') return { label: phase, note: 'integration branch' }
  return { label: phase, note: 'phase' }
}

/**
 * A pull request's review canvas on the person's pr-review server, in the
 * operator's theme: the canvas runs on its own origin and cannot read this
 * page's, so it is told, as the prototype viewer is (§22.3). Its word for
 * following the system is `auto`.
 */
export function canvasHref(server: CanvasServer, number: number, theme: ThemePreference): string {
  const url = new URL(`${server.origin}${server.basePath}review/${String(number)}`)
  url.searchParams.set('theme', theme === 'system' ? 'auto' : theme)
  return url.href
}

/** Whether this page was loaded from the computer its daemon runs on, as far as its address says. */
export function onLoopback(hostname: string = window.location.hostname): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname.endsWith('.localhost')
}
