/**
 * Reference material for an authoring session (§21.1): what the Features
 * page's New Prototype, New Architecture Plan and New Development Plan can
 * point the agent at, and the check a create request's `references` passes.
 *
 * A reference is read, never followed. It is a spec, a plan's Markdown or an
 * architecture's JSON inside the plans directory, or a prototype's folder
 * inside the prototypes directory. Every name listed here comes from
 * `readdir`; a path a request names is resolved, symlinks followed, and must
 * land inside one of the two directories. What is listed carries a title at
 * most, never a file's text, and nothing here logs (§11).
 */
import { type Dirent, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

import { isWorkflowId } from '../daemon/workflows.ts'
import type { AuthoringRecord, Reference, ReferenceKind } from './wire.ts'

export interface ReferenceRoots {
  /** The checkout. */
  readonly repoDir: string
  /** Repo-relative, forward slashes. */
  readonly plansDir: string
  /** Repo-relative, forward slashes. */
  readonly prototypesDir: string
}

/** Largest file read for its title. A spec, not a dump. */
const MAX_TITLE_BYTES = 512 * 1024

/** What a file in the plans directory is, by its name; null for anything else. */
export function planFileKind(name: string): Exclude<ReferenceKind, 'prototype'> | null {
  if (name.endsWith('.architecture.json')) return 'architecture'
  if (!name.endsWith('.md')) return null
  const stem = name.slice(0, -'.md'.length).toUpperCase()
  if (stem.endsWith('_SPEC')) return 'spec'
  if (stem.endsWith('_PLAN')) return 'plan'
  return null
}

const ORDER: readonly ReferenceKind[] = ['spec', 'prototype', 'architecture', 'plan']

/**
 * Every artifact a session can take as a reference: feature folders newest
 * first, each folder's spec, prototype, architecture and plan in that order,
 * then flat legacy files, then the prototypes no feature claims. A
 * prototype's feature is the folder of the spec its session was built from.
 */
export function listReferences(roots: ReferenceRoots, sessions: readonly AuthoringRecord[]): Reference[] {
  const plans = join(roots.repoDir, ...roots.plansDir.split('/'))
  const found: Reference[] = []

  for (const entry of entries(plans)) {
    if (entry.isDirectory() && isWorkflowId(entry.name)) {
      for (const name of entries(join(plans, entry.name)).filter((file) => file.isFile()).map((file) => file.name)) {
        const kind = planFileKind(name)
        if (kind !== null) found.push(planReference(roots, kind, `${roots.plansDir}/${entry.name}/${name}`, entry.name))
      }
    } else if (entry.isFile()) {
      const kind = planFileKind(entry.name)
      if (kind !== null) found.push(planReference(roots, kind, `${roots.plansDir}/${entry.name}`, null))
    }
  }

  const featureOfPrototype = new Map<string, string>()
  for (const session of sessions) {
    if (session.skill !== 'build-prototype' || session.prototype === null || session.inputs.spec === undefined) continue
    const feature = folderOf(session.inputs.spec, roots.plansDir)
    if (feature !== null && !featureOfPrototype.has(session.prototype)) featureOfPrototype.set(session.prototype, feature)
  }
  const prototypes = join(roots.repoDir, ...roots.prototypesDir.split('/'))
  for (const entry of entries(prototypes)) {
    if (!entry.isDirectory()) continue
    const path = `${roots.prototypesDir}/${entry.name}`
    const doc = readSmall(join(prototypes, entry.name, 'prototype.md'))
    if (doc === null) continue
    const front = frontMatter(doc)
    found.push({
      kind: 'prototype',
      path,
      feature: featureOfPrototype.get(path) ?? null,
      title: front.title ?? heading(doc),
      agreed: /^agreed$/i.test(front.status ?? ''),
    })
  }

  const rank = (reference: Reference): string => reference.feature ?? ''
  return found.sort(
    (a, b) =>
      // Folders newest first (their names start with their date), loose ones last.
      (a.feature === null ? 1 : 0) - (b.feature === null ? 1 : 0) ||
      rank(b).localeCompare(rank(a)) ||
      ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) ||
      a.path.localeCompare(b.path),
  )
}

/**
 * A create request's references, checked: each resolves, after symlinks, to a
 * file inside the plans directory or a folder holding a `prototype.md` inside
 * the prototypes directory. Answers them deduplicated in the order given, or
 * null when one does not hold.
 */
export function checkReferences(roots: ReferenceRoots, paths: readonly string[]): string[] | null {
  const plans = realRoot(roots.repoDir, roots.plansDir)
  const prototypes = realRoot(roots.repoDir, roots.prototypesDir)
  const kept: string[] = []
  for (const path of paths) {
    let real: string
    try {
      real = realpathSync(resolve(roots.repoDir, path))
    } catch {
      return null
    }
    const inPlans = plans !== null && real.startsWith(plans + sep) && isFile(real)
    const inPrototypes = prototypes !== null && real.startsWith(prototypes + sep) && isFile(join(real, 'prototype.md'))
    if (!inPlans && !inPrototypes) return null
    if (!kept.includes(path)) kept.push(path)
  }
  return kept
}

/** The feature folder a repo-relative path sits in, if it sits in one. */
export function folderOf(path: string, plansDir: string): string | null {
  const prefix = `${plansDir.replace(/\/+$/, '')}/`
  if (!path.startsWith(prefix)) return null
  const rest = path.slice(prefix.length)
  const slash = rest.indexOf('/')
  return slash <= 0 ? null : rest.slice(0, slash)
}

function planReference(
  roots: ReferenceRoots,
  kind: Exclude<ReferenceKind, 'prototype'>,
  path: string,
  feature: string | null,
): Reference {
  const text = readSmall(join(roots.repoDir, ...path.split('/')))
  if (kind !== 'architecture') return { kind, path, feature, title: text === null ? null : heading(text), agreed: false }
  try {
    const doc = JSON.parse(text ?? 'null') as { title?: unknown; status?: unknown } | null
    return {
      kind,
      path,
      feature,
      title: typeof doc?.title === 'string' ? doc.title : null,
      agreed: doc?.status === 'agreed',
    }
  } catch {
    return { kind, path, feature, title: null, agreed: false }
  }
}

function heading(text: string): string | null {
  return /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? null
}

/** `title` and `status` from a Markdown file's YAML front matter, as plain strings. */
function frontMatter(text: string): { title?: string; status?: string } {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1]
  if (block === undefined) return {}
  const field = (name: string): string | undefined =>
    new RegExp(`^${name}:\\s*(.+)$`, 'm')
      .exec(block)?.[1]
      ?.trim()
      .replace(/^(['"])(.*)\1$/, '$2')
  const title = field('title')
  const status = field('status')
  return { ...(title === undefined ? {} : { title }), ...(status === undefined ? {} : { status }) }
}

function entries(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

function readSmall(path: string): string | null {
  try {
    if (statSync(path).size > MAX_TITLE_BYTES) return null
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

function realRoot(repoDir: string, dir: string): string | null {
  try {
    return realpathSync(join(repoDir, ...dir.split('/')))
  } catch {
    return null
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}
