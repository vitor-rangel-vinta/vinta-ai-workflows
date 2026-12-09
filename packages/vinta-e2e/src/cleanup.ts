/**
 * Frees a finished run's disk. Nearly all of a work directory is installed
 * dependencies: the project's, one copy per maestro lane, and the verified
 * app's — about 2 GB a run, against a few MB of transcripts, reports and
 * video worth keeping. So a run that ends without failing removes every
 * `node_modules` under its work directory (unless `--keep-deps`), and a
 * resume reinstalls the project's before it goes on. A failed run keeps
 * them: it is the one most likely to be resumed or poked at by hand.
 */
import { type Dirent, readdirSync, rmSync } from 'node:fs'
import { join, relative } from 'node:path'

/**
 * Removes every `node_modules` directory under `root` and returns their
 * paths relative to it. Symlinks are never followed or removed, and `.git`
 * is not walked: nothing under it is a dependency tree.
 */
export function removeDependencies(root: string): string[] {
  const removed: string[] = []
  const walk = (dir: string): void => {
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === '.git') continue
      const path = join(dir, entry.name)
      if (entry.name === 'node_modules') {
        rmSync(path, { recursive: true, force: true })
        removed.push(relative(root, path))
      } else {
        walk(path)
      }
    }
  }
  walk(root)
  return removed.sort()
}
