import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { removeDependencies } from '../src/cleanup.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function workdir(): string {
  const root = mkdtempSync(join(tmpdir(), 'vinta-e2e-cleanup-'))
  roots.push(root)
  return root
}

function file(path: string, text = 'x\n'): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
}

describe('removeDependencies', () => {
  it('removes every node_modules, the lanes’ included, and keeps what a comparison reads', () => {
    const root = workdir()
    file(join(root, 'todos-app', 'node_modules', 'react', 'index.js'))
    file(join(root, 'todos-app', 'node_modules', 'react', 'node_modules', 'nested', 'index.js'))
    file(join(root, 'todos-app', '.vinta-ai-maestro', 'lanes', 'crew-1', 'node_modules', 'a.js'))
    file(join(root, 'app', 'node_modules', 'b.js'))
    file(
      join(root, 'todos-app', '.vinta-ai-maestro', 'runs', 'r', 'nodes', 'p1', 'transcript.jsonl'),
    )
    file(join(root, 'report.md'))

    expect(removeDependencies(root)).toEqual([
      join('app', 'node_modules'),
      join('todos-app', '.vinta-ai-maestro', 'lanes', 'crew-1', 'node_modules'),
      join('todos-app', 'node_modules'),
    ])
    expect(existsSync(join(root, 'todos-app', 'node_modules'))).toBe(false)
    expect(
      existsSync(
        join(
          root,
          'todos-app',
          '.vinta-ai-maestro',
          'runs',
          'r',
          'nodes',
          'p1',
          'transcript.jsonl',
        ),
      ),
    ).toBe(true)
    expect(existsSync(join(root, 'report.md'))).toBe(true)
  })

  it('never follows a symlink out of the work directory', () => {
    const root = workdir()
    const outside = workdir()
    file(join(outside, 'node_modules', 'keep.js'))
    symlinkSync(outside, join(root, 'linked'), 'dir')

    expect(removeDependencies(root)).toEqual([])
    expect(existsSync(join(outside, 'node_modules', 'keep.js'))).toBe(true)
  })

  it('does not walk .git', () => {
    const root = workdir()
    file(join(root, '.git', 'node_modules', 'odd.js'))
    expect(removeDependencies(root)).toEqual([])
  })
})
