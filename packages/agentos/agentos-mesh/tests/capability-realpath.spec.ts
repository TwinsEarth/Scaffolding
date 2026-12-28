import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { CapabilitySeam } from '../src/capability-seam.ts'

function makeWorkspace(): { root: string; outside: string; rootReal: string } {
  const base = mkdtempSync(join(tmpdir(), 'agentos-mesh-realpath-'))
  const root = join(base, 'root')
  const outside = join(base, 'outside')
  mkdirSync(root, { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(root, 'inside.txt'), 'inside')
  writeFileSync(join(outside, 'secret.txt'), 'secret')
  onTestFinished(() => {
    rmSync(base, { recursive: true, force: true })
  })
  return { root, outside, rootReal: realpathSync(root) }
}

function seamWithRoots(roots: readonly string[]): CapabilitySeam {
  const seam = new CapabilitySeam()
  seam.bind({
    providerId: 'fs-provider',
    kind: 'filesystem',
    nodeId: 'node-a',
    isolation: 'directory',
    allowedRoots: roots,
  })
  return seam
}

describe('CapabilitySeam realpath containment (v3.2.1 Step 04)', () => {
  it('accepts existing files and non-existing leaves under an existing allowed root', () => {
    const { root } = makeWorkspace()
    const seam = seamWithRoots([root])
    expect(seam.resolve({
      kind: 'filesystem',
      targetNodeId: 'node-a',
      path: join(root, 'inside.txt'),
    }).providerId).toBe('fs-provider')
    expect(seam.resolve({
      kind: 'filesystem',
      targetNodeId: 'node-a',
      path: join(root, 'new-dir', 'new-file.txt'),
    }).providerId).toBe('fs-provider')
  })

  it('rejects lexical parent escapes and relative paths', () => {
    const { root, outside } = makeWorkspace()
    const seam = seamWithRoots([root])
    expect(() => seam.resolve({
      kind: 'filesystem',
      targetNodeId: 'node-a',
      path: join(root, '..', 'outside', 'secret.txt'),
    })).toThrow(/能力路由拒绝/u)
    expect(() => seam.resolve({
      kind: 'filesystem',
      targetNodeId: 'node-a',
      path: 'inside.txt',
    })).toThrow(/能力路由拒绝/u)
    expect(() => seam.resolve({
      kind: 'filesystem',
      targetNodeId: 'node-a',
      path: join(outside, 'secret.txt'),
    })).toThrow(/能力路由拒绝/u)
  })

  it('rejects symlinked files and directories escaping the allowed root', () => {
    const { root, outside } = makeWorkspace()
    symlinkSync(join(outside, 'secret.txt'), join(root, 'outside-file-link'), 'file')
    symlinkSync(outside, join(root, 'outside-dir-link'), 'dir')
    const seam = seamWithRoots([root])
    expect(() => seam.resolve({
      kind: 'filesystem',
      targetNodeId: 'node-a',
      path: join(root, 'outside-file-link'),
    })).toThrow(/能力路由拒绝/u)
    expect(() => seam.resolve({
      kind: 'filesystem',
      targetNodeId: 'node-a',
      path: join(root, 'outside-dir-link', 'secret.txt'),
    })).toThrow(/能力路由拒绝/u)
  })

  it('rejects broken symlinks and accepts an allowed root that is itself a symlink', () => {
    const { root, outside } = makeWorkspace()
    symlinkSync(join(root, 'missing-target.txt'), join(root, 'broken-link'), 'file')
    const seam = seamWithRoots([root])
    expect(() => seam.resolve({
      kind: 'filesystem',
      targetNodeId: 'node-a',
      path: join(root, 'broken-link'),
    })).toThrow(/能力路由拒绝/u)

    const rootLink = join(outside, 'root-link')
    symlinkSync(root, rootLink, 'dir')
    const linkedSeam = seamWithRoots([rootLink])
    expect(linkedSeam.resolve({
      kind: 'filesystem',
      targetNodeId: 'node-a',
      path: join(root, 'inside.txt'),
    }).providerId).toBe('fs-provider')
    expect(() => linkedSeam.resolve({
      kind: 'filesystem',
      targetNodeId: 'node-a',
      path: join(outside, 'secret.txt'),
    })).toThrow(/能力路由拒绝/u)
  })
})
