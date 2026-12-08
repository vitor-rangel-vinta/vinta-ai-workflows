/**
 * The Features page's half of the wire (§10): every feature folder under the
 * plans directory (§21.3), and the Markdown documents at its top.
 *
 * The page joins these rows with the plan, architecture, authoring and run
 * lists it already reads, by the folder's name, so this module answers only
 * what the folder alone knows: which documents it holds and what the feature
 * is called.
 *
 * Folder and file names come from `readdir`, never from a request: a request
 * names a folder and a file, and both must be among the names read here. A
 * document is read through `readContained`, so a symlink that leads out of the
 * checkout is refused like a reference would be. Nothing here logs, and a
 * refusal answers with a code (§11).
 */
import type { Hono } from 'hono'
import { type Dirent, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { readContained } from '../review/references.ts'
import { repoRelative } from '../review/store.ts'
import { fail } from './plans.ts'
import {
  FEATURE_DOCUMENT_KINDS,
  type FeatureDocumentResponse,
  type FeatureListResponse,
  type FeatureSummary,
} from './schemas.ts'
import { isWorkflowId } from './workflows.ts'

export interface FeatureRoutesOptions {
  /** The checkout: what paths are relative to. */
  readonly repoDir: string
  /** The plans directory the workflow store reads. */
  readonly plansDir: string
}

type DocumentKind = (typeof FEATURE_DOCUMENT_KINDS)[number]

/** A document's name: one segment, no `#` or `?` a reference reader would cut at. */
const DOCUMENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/

/** The order a title is looked for in. */
const TITLE_FROM: readonly DocumentKind[] = ['spec', 'plan', 'architecture']

export function registerFeatureRoutes(app: Hono, options: FeatureRoutesOptions): void {
  const { repoDir, plansDir } = options

  app.get('/api/features', (c) => {
    const features = featureFolders(plansDir).map((id) => summarize(repoDir, plansDir, id))
    return c.json({ plansDir: repoRelative(repoDir, plansDir), features } satisfies FeatureListResponse)
  })

  app.get('/api/features/:id/documents/:name', (c) => {
    const id = c.req.param('id')
    const name = c.req.param('name')
    if (!featureFolders(plansDir).includes(id)) return fail(c, 404, 'unknown_feature')
    const found = documentsOf(plansDir, id).find((document) => document.name === name)
    if (found === undefined) return fail(c, 404, 'unknown_document')
    const path = repoRelative(repoDir, join(plansDir, id, name))
    const text = readContained(repoDir, path)
    if (text === null) return fail(c, 404, 'unknown_document')
    return c.json({ id, name, path, kind: found.kind, text } satisfies FeatureDocumentResponse)
  })
}

/** Every folder whose name is a workflow id, newest first: the names start with their date. */
function featureFolders(plansDir: string): string[] {
  let entries: Dirent[]
  try {
    entries = readdirSync(plansDir, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter((entry) => entry.isDirectory() && isWorkflowId(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse()
}

function summarize(repoDir: string, plansDir: string, id: string): FeatureSummary {
  const folder = join(plansDir, id)
  const documents = documentsOf(plansDir, id).map((document) => ({
    ...document,
    path: repoRelative(repoDir, join(folder, document.name)),
  }))
  let title: string | null = null
  for (const kind of TITLE_FROM) {
    const document = documents.find((candidate) => candidate.kind === kind)
    const text = document === undefined ? null : readContained(repoDir, document.path)
    title = text === null ? null : (/^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? null)
    if (title !== null) break
  }
  return { id, title, path: repoRelative(repoDir, folder), documents, updatedAt: newest(folder) }
}

/** The Markdown files at the top of a feature's folder, spec first, then architecture, then plan. */
function documentsOf(plansDir: string, id: string): { readonly name: string; readonly kind: DocumentKind }[] {
  let names: string[]
  try {
    names = readdirSync(join(plansDir, id))
  } catch {
    return []
  }
  const order = (kind: DocumentKind): number => FEATURE_DOCUMENT_KINDS.indexOf(kind)
  return names
    .filter((name) => DOCUMENT_NAME.test(name) && isFile(join(plansDir, id, name)))
    .map((name) => ({ name, kind: kindOf(name) }))
    .sort((a, b) => order(a.kind) - order(b.kind) || a.name.localeCompare(b.name))
}

function kindOf(name: string): DocumentKind {
  const stem = name.slice(0, -'.md'.length).toUpperCase()
  if (stem.endsWith('_SPEC')) return 'spec'
  if (stem.endsWith('_ARCHITECTURE')) return 'architecture'
  if (stem.endsWith('_PLAN')) return 'plan'
  return 'other'
}

function newest(folder: string): number | null {
  let names: string[]
  try {
    names = readdirSync(folder)
  } catch {
    return null
  }
  let latest: number | null = null
  for (const name of names) {
    try {
      const info = statSync(join(folder, name))
      if (info.isFile() && (latest === null || info.mtimeMs > latest)) latest = Math.floor(info.mtimeMs)
    } catch {
      // Gone between the listing and the stat.
    }
  }
  return latest
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}
