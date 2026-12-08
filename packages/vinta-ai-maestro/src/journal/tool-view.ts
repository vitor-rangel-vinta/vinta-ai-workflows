/**
 * A tool call, read for a reader: which kind it is across the harnesses'
 * vocabularies, the verb that names it and the one argument worth a line.
 *
 * Shared by the page's transcript rows (`ui/src/transcript.ts`) and the
 * prototype conversation's live activity (§22.5), so both name a call the
 * same way. Pure and browser-safe: no `node:` import.
 */

/**
 * What a tool call *is*, across the harnesses' vocabularies.
 *
 * claude-code says `Read`, `Edit`, `Bash`; opencode says `read`, `edit`,
 * `bash`; codex says `command_execution` and `file_change`, and an MCP tool
 * says whatever its server named it. Rendering the vendor's name was honest
 * and unreadable — a row reading `Tool · str_replace_based_edit_tool` tells
 * the operator less than the one word "Edit" does. So the name is sorted into
 * a kind, the kind picks a verb and an icon, and the *arguments* are read by
 * the names every harness uses for them (`file_path` / `filePath` / `path`),
 * so the row can say what was read, edited or run.
 *
 * `other` is the honest fallback: the vendor's name on the label and the
 * argument that says most on the row, exactly as before.
 */
export type ToolKind =
  | 'read'
  | 'edit'
  | 'write'
  | 'shell'
  | 'search'
  | 'glob'
  | 'list'
  | 'fetch'
  | 'web'
  | 'agent'
  | 'todo'
  | 'other'

export interface ToolView {
  readonly id: string
  /** The harness's own name for the tool. */
  readonly name: string
  readonly kind: ToolKind
  /** What the row leads with: `Read`, `Edit`, `Shell` … or `Tool · <name>`. */
  readonly verb: string
  /** The one argument worth the collapsed row: a path, a command, a pattern, a URL. */
  readonly target: string | null
  /** The file the call is about, where there is one — what the open row highlights as. */
  readonly path: string | null
  readonly command: string | null
  /** An edit's two sides, for the open row's diff. */
  readonly edit: { readonly before: string; readonly after: string } | null
  /** A write's whole content. */
  readonly content: string | null
  /** The remaining scalar arguments, for the open row. */
  readonly args: readonly (readonly [string, string])[]
}

const VERBS: Readonly<Record<Exclude<ToolKind, 'other'>, string>> = {
  read: 'Read',
  edit: 'Edit',
  write: 'Write',
  shell: 'Shell',
  search: 'Grep',
  glob: 'Glob',
  list: 'List',
  fetch: 'Fetch',
  web: 'Web search',
  agent: 'Agent',
  todo: 'Todo',
}

/**
 * The vendors' tool names, lower-cased, by kind. An MCP prefix
 * (`mcp__server__tool`) is stripped before the lookup, so a server that names
 * its tool `read_file` reads as a read.
 */
const TOOL_NAMES: Readonly<Record<string, ToolKind>> = {
  read: 'read',
  read_file: 'read',
  view: 'read',
  cat: 'read',
  notebookread: 'read',
  edit: 'edit',
  multiedit: 'edit',
  notebookedit: 'edit',
  str_replace_editor: 'edit',
  str_replace_based_edit_tool: 'edit',
  apply_patch: 'edit',
  file_change: 'edit',
  patch: 'edit',
  write: 'write',
  write_file: 'write',
  create_file: 'write',
  bash: 'shell',
  shell: 'shell',
  command_execution: 'shell',
  execute_command: 'shell',
  run_command: 'shell',
  terminal: 'shell',
  grep: 'search',
  search: 'search',
  rg: 'search',
  ripgrep: 'search',
  search_files: 'search',
  glob: 'glob',
  find: 'glob',
  find_files: 'glob',
  list: 'list',
  ls: 'list',
  list_dir: 'list',
  list_directory: 'list',
  webfetch: 'fetch',
  web_fetch: 'fetch',
  fetch: 'fetch',
  websearch: 'web',
  web_search: 'web',
  task: 'agent',
  agent: 'agent',
  subagent: 'agent',
  dispatch_agent: 'agent',
  todowrite: 'todo',
  todoread: 'todo',
  todo: 'todo',
  update_todo: 'todo',
}

/** The argument names each harness uses, in the order worth trying. */
const PATH_KEYS = ['file_path', 'filePath', 'path', 'notebook_path', 'target_file', 'filename'] as const
const COMMAND_KEYS = ['command', 'cmd'] as const
const PATTERN_KEYS = ['pattern', 'query', 'regex'] as const
const BEFORE_KEYS = ['old_string', 'oldString', 'old_str', 'old_text'] as const
const AFTER_KEYS = ['new_string', 'newString', 'new_str', 'new_text'] as const
const CONTENT_KEYS = ['content', 'contents', 'file_text', 'text'] as const

/** An argument shown as `key=value` is clipped to this; the payload has the rest. */
const ARG_LIMIT = 120

export function toolView(id: string, name: string, input: unknown): ToolView {
  const kind = kindOf(name)
  const fields: Record<string, unknown> =
    typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {}
  const path = pick(fields, PATH_KEYS)
  const command = pick(fields, COMMAND_KEYS)
  const before = pick(fields, BEFORE_KEYS)
  const after = pick(fields, AFTER_KEYS)
  const content = pick(fields, CONTENT_KEYS)
  const pattern = pick(fields, PATTERN_KEYS)
  const taken = new Set<string>()
  const take = (keys: readonly string[]): void => {
    for (const key of keys) if (typeof fields[key] === 'string') taken.add(key)
  }

  let target: string | null
  switch (kind) {
    case 'read':
    case 'edit':
    case 'write':
      take(PATH_KEYS)
      // codex's `file_change` names its files in a list rather than a field.
      target = path ?? codexPaths(fields)
      break
    case 'shell':
      take(COMMAND_KEYS)
      target = command === null ? null : firstLine(command)
      break
    case 'search':
      take(PATTERN_KEYS)
      take(PATH_KEYS)
      target = pattern === null ? null : path === null ? pattern : `${pattern} in ${path}`
      break
    case 'glob':
      take(PATTERN_KEYS)
      take(PATH_KEYS)
      target = pattern ?? path
      break
    case 'list':
      take(PATH_KEYS)
      target = path
      break
    case 'fetch':
      take(['url'])
      target = pick(fields, ['url'])
      break
    case 'web':
      take(PATTERN_KEYS)
      target = pattern
      break
    case 'agent': {
      take(['description', 'prompt'])
      const description = pick(fields, ['description'])
      const prompt = pick(fields, ['prompt'])
      target = description ?? (prompt === null ? null : firstLine(prompt))
      break
    }
    case 'todo': {
      const todos = fields['todos']
      target = Array.isArray(todos) ? `${todos.length} ${todos.length === 1 ? 'item' : 'items'}` : null
      break
    }
    case 'other':
      target = null
  }
  // An edit's two sides and a write's body are the open row's, never a `key=value`.
  take(BEFORE_KEYS)
  take(AFTER_KEYS)
  if (kind === 'write') take(CONTENT_KEYS)

  const args: (readonly [string, string])[] = []
  for (const [key, value] of Object.entries(fields)) {
    if (taken.has(key)) continue
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      const text = String(value)
      args.push([key, text.length > ARG_LIMIT ? `${text.slice(0, ARG_LIMIT)}…` : firstLine(text)])
    }
  }

  return {
    id,
    name,
    kind,
    verb: kind === 'other' ? `Tool · ${name}` : VERBS[kind],
    target,
    path: kind === 'search' ? null : path,
    command,
    edit: before !== null && after !== null ? { before, after } : null,
    content: kind === 'write' ? content : null,
    args,
  }
}

function kindOf(name: string): ToolKind {
  const bare = name.toLowerCase().replace(/^mcp__.*?__/, '')
  return TOOL_NAMES[bare] ?? TOOL_NAMES[bare.split('.').at(-1) ?? ''] ?? 'other'
}

function pick(fields: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = fields[key]
    if (typeof value === 'string' && value !== '') return value
  }
  return null
}

/** codex's `file_change`: `changes: [{ path, kind }]`. The first path, and how many more. */
function codexPaths(fields: Record<string, unknown>): string | null {
  const changes = fields['changes']
  if (!Array.isArray(changes) || changes.length === 0) return null
  const paths = changes
    .map((change: unknown) =>
      typeof change === 'object' && change !== null ? (change as Record<string, unknown>)['path'] : undefined,
    )
    .filter((path): path is string => typeof path === 'string')
  if (paths.length === 0) return null
  return paths.length === 1 ? (paths[0] ?? null) : `${paths[0]} and ${paths.length - 1} more`
}

/** A headline is one line and fits on one line. */
const HEADLINE_LIMIT = 140

export function firstLine(text: string): string {
  const trimmed = text.trim()
  const end = trimmed.indexOf('\n')
  const first = end === -1 ? trimmed : trimmed.slice(0, end)
  return first.length <= HEADLINE_LIMIT ? first : `${first.slice(0, HEADLINE_LIMIT)}…`
}
