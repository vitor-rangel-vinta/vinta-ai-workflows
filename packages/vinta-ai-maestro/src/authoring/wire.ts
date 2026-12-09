/**
 * The authoring wire (§21): the session record and the `ui`'s request and
 * response shapes. Zod only, so the browser bundle can import it — the
 * filesystem half is `record.ts`.
 */
import { z } from 'zod'

import { AGENT_PERMISSIONS } from '../harness/permissions.ts'
import { EFFORT_LEVELS, HARNESS_IDS } from '../types.ts'

/** The variable the skills read as "maestro hosts you" (`interview-ui`'s Hosted section). */
export const AUTHORING_SESSION_ENV = 'VINTA_AI_MAESTRO_AUTHORING_SESSION'

export const AUTHORING_SKILLS = ['create-spec', 'plan-architecture', 'plan-feature', 'build-prototype', 'vinta-bootstrap-ai-tools'] as const
export type AuthoringSkill = (typeof AUTHORING_SKILLS)[number]

export const AUTHORING_STATUSES = [
  'starting',
  'working',
  'awaiting_answers',
  'awaiting_review',
  'awaiting_feedback',
  'interrupted',
  'stalled',
  'done',
  'failed',
  'cancelled',
] as const
export type AuthoringStatus = (typeof AUTHORING_STATUSES)[number]

/** Statuses a turn is running in. Anything else has no live process. */
export const LIVE_STATUSES: ReadonlySet<AuthoringStatus> = new Set(['starting', 'working'])

/** Statuses that take no more turns. */
export const FINAL_STATUSES: ReadonlySet<AuthoringStatus> = new Set(['done', 'failed', 'cancelled'])

/**
 * `<skill short name>-<yyyymmdd>-<6 hex>`. One path segment by construction,
 * so it is safe as a directory name on every platform and in a URL.
 */
export const SESSION_ID = /^(spec|arch|plan|proto|boot)-\d{8}-[0-9a-f]{6}$/

export const AuthoringRecordSchema = z.strictObject({
  version: z.literal(1),
  id: z.string().regex(SESSION_ID),
  skill: z.enum(AUTHORING_SKILLS),
  harness: z.enum(HARNESS_IDS),
  model: z.string().min(1),
  effort: z.enum(EFFORT_LEVELS).nullable(),
  permission: z.enum(AGENT_PERMISSIONS),
  status: z.enum(AUTHORING_STATUSES),
  /** The vendor's session id, once the first turn reported one. */
  vendor_session: z.string().nullable(),
  /** Repo-relative, forward slashes. */
  interview_dir: z.string().min(1),
  /** The person's feature text. Never logged (§11). */
  prompt: z.string(),
  /**
   * What the session works from, repo-relative. A plan or architecture
   * session's spec; a plan session's agreed prototype folder (§22.7) and its
   * approved architecture (§23.4); an architecture session's prototype too.
   */
  inputs: z.strictObject({
    spec: z.string().optional(),
    prototype: z.string().optional(),
    architecture: z.string().optional(),
    /**
     * Reference material the person picked for the interview, or that a
     * feature card brought along: specs, plans and architectures inside the
     * plans directory, prototype folders inside the prototypes directory.
     * Read, never followed: none of them binds the session the way the three
     * above do.
     */
    references: z.array(z.string()).optional(),
  }),
  /** Repo-relative paths the last checked `DONE` listed. */
  artifacts: z.array(z.string()),
  /** The session this one was started from (a plan session's spec session). */
  origin: z.string().nullable(),
  /**
   * The document this session is the hosted reviewer of, repo-relative: a
   * `.workflow.json` (§21.4) or an `.architecture.json` (§23.3). Set by the
   * session's first checked `DONE`, or at start by **Host an agent here**.
   */
  review: z.string().nullable().default(null),
  /**
   * A prototype session's folder (§22.2), repo-relative: set by its first
   * checked `DONE`, after which the session takes feedback.
   */
  prototype: z.string().nullable().default(null),
  /** When the person approved the prototype (§22.5). */
  approved_at: z.string().nullable().default(null),
  /** How many of the person's prototype messages a turn has carried (§22.5). */
  delivered: z.number().int().nonnegative().default(0),
  /** The round an `AWAITING_ANSWERS` claim named, while it is open. */
  round: z.number().int().positive().nullable(),
  /**
   * Why the session is `stalled`, `failed` or `blocked`: a fixed token, or the
   * agent's one-line `BLOCKED` reason, or a claim failure by location. Never a
   * file's contents.
   */
  reason: z.string().nullable(),
  /** Claims that failed in a row. The second stops the session (§21.2). */
  claim_failures: z.number().int().nonnegative(),
  /** Files the last turn changed outside the write scope, repo-relative. */
  out_of_scope: z.array(z.string()),
  created_at: z.string(),
  updated_at: z.string(),
})
export type AuthoringRecord = z.infer<typeof AuthoringRecordSchema>


/** Longest feature prompt the page accepts. A spec's worth of context, not a codebase. */
export const MAX_PROMPT_CHARS = 20_000

/** Most references one session takes. More is a search, not a reading list. */
export const MAX_REFERENCES = 24

/** The skills a reference list goes to: the three the Features page starts. */
export const REFERENCE_SKILLS: readonly AuthoringSkill[] = ['plan-feature', 'plan-architecture', 'build-prototype']

/**
 * A repo-relative path as the page sends one: forward slashes, no absolute
 * root, no `..`. The daemon still resolves it and checks where it lands.
 */
export const RepoRelativePath = z
  .string()
  .min(1)
  .max(1000)
  .refine(
    (path) =>
      !path.startsWith('/') &&
      !path.includes('\\') &&
      !/^[A-Za-z]:/.test(path) &&
      !path.split('/').some((segment) => segment === '..' || segment === ''),
    { message: 'A repo-relative path, with forward slashes and no ..' },
  )

/** Longest operator message. */
export const MAX_MESSAGE_CHARS = 8_000

const AgentChoice = {
  harness: z.enum(HARNESS_IDS),
  model: z.string().trim().min(1).max(200),
  effort: z.enum(EFFORT_LEVELS).nullable().default(null),
}

/**
 * §21.6: the `vinta-ai-workflows install --tool` values the page offers when
 * this `ui` can run the install itself (`setup.installer`).
 */
export const INSTALL_TOOLS = ['claude-code', 'codex', 'cursor', 'copilot', 'agents'] as const
export type InstallTool = (typeof INSTALL_TOOLS)[number]

/** `POST /api/authoring/setup/install`: the dry run, or the install the person confirmed after reading it. */
export const InstallRequestSchema = z.strictObject({
  tool: z.enum(INSTALL_TOOLS),
  apply: z.boolean(),
})
export type InstallRequest = z.infer<typeof InstallRequestSchema>

/** What the CLI did, or would do: whether it exited cleanly, and its own output. */
export const InstallResultSchema = z.strictObject({
  ok: z.boolean(),
  applied: z.boolean(),
  output: z.string(),
})
export type InstallResult = z.infer<typeof InstallResultSchema>

export const CreateSessionRequestSchema = z
  .strictObject({
    skill: z.enum(AUTHORING_SKILLS),
    ...AgentChoice,
    prompt: z.string().max(MAX_PROMPT_CHARS),
    spec: z.string().min(1).max(1000).optional(),
    /** A plan or architecture session's agreed prototype folder (§22.7), inside the prototypes directory. */
    prototype: z.string().min(1).max(1000).optional(),
    /** A plan session's approved `.architecture.json` (§23.4), inside the plans directory. */
    architecture: z.string().min(1).max(1000).optional(),
    /**
     * Reference material for the interview (§21.1): a plan, architecture or
     * prototype session's only. Repo-relative, inside the plans or the
     * prototypes directory.
     */
    references: z.array(RepoRelativePath).max(MAX_REFERENCES).optional(),
    origin: z.string().regex(SESSION_ID).optional(),
  })
  .superRefine((request, context) => {
    if (request.skill === 'create-spec' && request.prompt.trim() === '') {
      context.addIssue({ code: 'custom', path: ['prompt'], message: 'A spec session needs the feature prompt' })
    }
    // A plan, architecture or prototype works from a spec, or from the person's
    // words, the references they picked, or an agreed prototype or architecture
    // when there is none (§21.3).
    const grounded =
      request.spec !== undefined ||
      request.prototype !== undefined ||
      request.architecture !== undefined ||
      request.prompt.trim() !== '' ||
      (request.references?.length ?? 0) > 0
    if (REFERENCE_SKILLS.includes(request.skill) && !grounded) {
      context.addIssue({ code: 'custom', path: ['prompt'], message: 'Give a spec, a prompt or a reference to work from' })
    }
    if (request.references !== undefined && !REFERENCE_SKILLS.includes(request.skill)) {
      context.addIssue({ code: 'custom', path: ['references'], message: 'Only a plan, architecture or prototype session takes references' })
    }
    if (request.skill === 'vinta-bootstrap-ai-tools' && request.spec !== undefined) {
      context.addIssue({ code: 'custom', path: ['spec'], message: 'A bootstrap session works from no spec' })
    }
    if (request.prototype !== undefined && request.skill !== 'plan-feature' && request.skill !== 'plan-architecture') {
      context.addIssue({ code: 'custom', path: ['prototype'], message: 'Only a plan or architecture session takes a prototype' })
    }
    if (request.architecture !== undefined && request.skill !== 'plan-feature') {
      context.addIssue({ code: 'custom', path: ['architecture'], message: 'Only a plan session takes an architecture' })
    }
  })
export type CreateSessionRequest = z.input<typeof CreateSessionRequestSchema>

/**
 * **Host an agent here** (§21.4): a reviewer for a plan, or an architecture
 * (§23.3), written elsewhere. Exactly one of the two ids.
 */
export const HostReviewRequestSchema = z
  .strictObject({
    /** The workflow id: kebab-case, so it names no path. */
    workflow: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).max(200).optional(),
    /** The architecture id, the same rule. */
    architecture: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).max(200).optional(),
    ...AgentChoice,
  })
  .refine((request) => (request.workflow === undefined) !== (request.architecture === undefined), {
    message: 'Name a workflow or an architecture',
  })
export type HostReviewRequest = z.input<typeof HostReviewRequestSchema>

export const MessageRequestSchema = z.strictObject({
  text: z.string().trim().min(1).max(MAX_MESSAGE_CHARS),
})

/** What a project is missing to host a prototype session (§22.6), in the order it is checked. */
export const PROTOTYPE_SETUP_REFUSALS = ['prototype_lab_missing', 'skill_missing', 'prototype_tab_missing'] as const

export const AuthoringIndexSchema = z.strictObject({
  sessions: z.array(AuthoringRecordSchema),
  /** Repo-relative. */
  plansDir: z.string(),
  /** Which skills the project has: under `ai-tools/skills/`, or for `build-prototype` where §22.2 looks. */
  skills: z.strictObject({
    'create-spec': z.boolean(),
    'plan-architecture': z.boolean(),
    'plan-feature': z.boolean(),
    'build-prototype': z.boolean(),
  }),
  /** The command a project without them runs. */
  bootstrap: z.string(),
  /**
   * §21.6: the hosted bootstrap. `skill` is where the bootstrap skill was found
   * (null when `npx vinta-ai-workflows install` has not put it in any vendor's
   * skills directory); `scope` is the session's write corridor, repo-relative,
   * which the page shows before it starts.
   */
  setup: z.strictObject({
    skill: z.string().nullable(),
    install: z.string(),
    /**
     * Whether this `ui` can run the install itself (Maestro Desktop gives it
     * the CLI). When false the page prints `install` for the person to run.
     */
    installer: z.boolean(),
    scope: z.array(z.string()),
  }),
  /** The `ui`'s `--permission`, which every session runs under. */
  permission: z.enum(AGENT_PERMISSIONS),
  /**
   * §22.6: whether the project opted in (`integrations.prototype-lab: enabled`),
   * whether **Build prototype** can start, and where prototypes go.
   */
  prototyping: z.strictObject({
    enabled: z.boolean(),
    missing: z.enum(PROTOTYPE_SETUP_REFUSALS).nullable(),
    prototypesDir: z.string(),
  }),
})
export type AuthoringIndex = z.infer<typeof AuthoringIndexSchema>

export const AuthoringDetailSchema = z.strictObject({
  session: AuthoringRecordSchema,
  transcript: z.array(z.unknown()),
})
export type AuthoringDetail = z.infer<typeof AuthoringDetailSchema>

export const SessionResponseSchema = z.strictObject({ session: AuthoringRecordSchema })

/** What a reference can be (§10's New Prototype, New Architecture Plan and New Development Plan). */
export const REFERENCE_KINDS = ['spec', 'prototype', 'architecture', 'plan'] as const
export type ReferenceKind = (typeof REFERENCE_KINDS)[number]

/**
 * One artifact a session can take as a reference, as `GET
 * /api/authoring/references` lists it. Titles come from the file's first
 * heading (an architecture's `title`, a prototype's front matter), so the
 * picker can name them; nothing else of the file is sent.
 */
export const ReferenceSchema = z.strictObject({
  kind: z.enum(REFERENCE_KINDS),
  /** Repo-relative: a file under the plans directory, or a prototype's folder. */
  path: z.string(),
  /** The feature folder it belongs to, or null (a flat legacy file, a prototype from no spec). */
  feature: z.string().nullable(),
  title: z.string().nullable(),
  /** An architecture whose document says `agreed`; a prototype whose `prototype.md` says `Agreed`. */
  agreed: z.boolean(),
})
export type Reference = z.infer<typeof ReferenceSchema>

export const ReferencesResponseSchema = z.strictObject({ references: z.array(ReferenceSchema) })
export type ReferencesResponse = z.infer<typeof ReferencesResponseSchema>
