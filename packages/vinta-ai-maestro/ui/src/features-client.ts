/**
 * The Features page's half of the wire (§10).
 *
 * The same three rules as `plans-client.ts`: the daemon's zod schemas are the
 * contract in both directions, the token rides in a header, and a failure
 * carries a code, never the text that was refused.
 */
import type { z } from 'zod'
import {
  ErrorResponseSchema,
  FeatureDocumentResponseSchema,
  CanvasStatusSchema,
  FeatureListResponseSchema,
  PullRequestListResponseSchema,
  type CanvasStatus,
  type FeatureDocumentResponse,
  type FeatureListResponse,
  type PullRequestListResponse,
} from '../../src/daemon/schemas.ts'
import { currentToken } from './token.ts'

/** A refusal the daemon explained, by code. */
export class FeatureRefused extends Error {
  readonly code: string
  constructor(code: string) {
    super(`feature request refused: ${code}`)
    this.name = 'FeatureRefused'
    this.code = code
  }
}

export interface FeaturesClient {
  readonly list: () => Promise<FeatureListResponse>
  readonly document: (id: string, name: string) => Promise<FeatureDocumentResponse>
  /** §26: every pull request maestro opened, and where their review canvases are served. */
  readonly pullRequests: () => Promise<PullRequestListResponse>
  /** §26: adds the project to the person's pr-review server, starting one when none runs. */
  readonly startCanvas: () => Promise<CanvasStatus>
}

export function createFeaturesClient(origin: string, token: string): FeaturesClient {
  return {
    list: () => call('/api/features', FeatureListResponseSchema),
    document: (id, name) =>
      call(`/api/features/${encodeURIComponent(id)}/documents/${encodeURIComponent(name)}`, FeatureDocumentResponseSchema),
    pullRequests: () => call('/api/pull-requests', PullRequestListResponseSchema),
    startCanvas: () => call('/api/pr-review/start', CanvasStatusSchema, 'POST'),
  }

  async function call<T>(path: string, schema: z.ZodType<T>, method: 'GET' | 'POST' = 'GET'): Promise<T> {
    const response = await fetch(`${origin}${path}`, { method, headers: { authorization: `Bearer ${token}` } })
    if (!response.ok) throw await refusal(response)
    const parsed = schema.safeParse(await response.json())
    if (!parsed.success) throw new Error(`${path}: response did not match the daemon schema`)
    return parsed.data
  }
}

/** The page's own origin and the token the daemon put in the URL (§10). */
export function pageFeaturesClient(): FeaturesClient {
  return createFeaturesClient(location.origin, currentToken())
}

async function refusal(response: Response): Promise<FeatureRefused> {
  try {
    const parsed = ErrorResponseSchema.safeParse(await response.json())
    return new FeatureRefused(parsed.success ? parsed.data.error : `http_${response.status}`)
  } catch {
    return new FeatureRefused(`http_${response.status}`)
  }
}
