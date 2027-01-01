import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildSandboxImageArchive, buildTarBuffers, parseLddPaths } from '../scripts/layerfs-linux-bundle.mjs'

interface TarHeaderView {
  name: string
  type: string
  size: number
  data: Buffer
}

function parseTar(buf: Buffer): TarHeaderView[] {
  const out: TarHeaderView[] = []
  let offset = 0
  while (offset + 512 <= buf.length) {
    const block = buf.subarray(offset, offset + 512)
    if (block.every(byte => byte === 0)) break
    // Verify ustar checksum: bytes 148..156 count as spaces.
    const stored = Number.parseInt(block.subarray(148, 156).toString('ascii').replace(/\0.*$/u, '').trim(), 8)
    let sum = 0
    for (let i = 0; i < 512; i += 1) sum += i >= 148 && i < 156 ? 0x20 : block[i]!
    expect(sum).toBe(stored)
    const nul = block.subarray(0, 100).indexOf(0)
    const name = block.subarray(0, nul === -1 ? 100 : nul).toString('utf8')
    const size = Number.parseInt(block.subarray(124, 136).toString('ascii').replace(/\0.*$/u, '').trim(), 8)
    const type = String.fromCharCode(block[156]!)
    offset += 512
    const data = buf.subarray(offset, offset + size)
    out.push({ name, type, size, data })
    offset += Math.ceil(size / 512) * 512
  }
  return out
}

describe('layerfs-linux-bundle script', () => {
  it('parses ldd output into absolute ELF library and loader paths', () => {
    const sample = [
      '\tlinux-vdso.so.1 (0x00007ffd)',
      '\tlibssl.so.3 => /lib/x86_64-linux-gnu/libssl.so.3 (0x00007fe)',
      '\t/lib64/ld-linux-x86-64.so.2 (0x00007ff)',
      '\tlibmissing.so => not found',
    ].join('\n')
    expect(parseLddPaths(sample)).toEqual(['/lib/x86_64-linux-gnu/libssl.so.3', '/lib64/ld-linux-x86-64.so.2'])
  })

  it('encodes POSIX ustar headers with valid checksums and deterministic sizes', () => {
    const payload = Buffer.from('hello layerfs', 'utf8')
    const tar = buildTarBuffers([
      { name: 'bin', mode: 0o755, size: 0, type: '5' },
      { name: 'bin/hello.txt', mode: 0o644, size: payload.length, type: '0', data: payload },
    ])
    expect(tar.length % 512).toBe(0)
    const entries = parseTar(tar)
    expect(entries.map(e => [e.name, e.type, e.size])).toEqual([
      ['bin', '5', 0],
      ['bin/hello.txt', '0', payload.length],
    ])
    expect(entries[1]!.data.toString('utf8')).toBe('hello layerfs')
  })

  it.skipIf(process.platform !== 'linux')('builds a LayerFS docker-archive whose manifest, config sha256, diff_ids and ELF payloads agree', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lfs-image-test-'))
    try {
      const fakeBinary = join(dir, 'layerfs-daemon')
      writeFileSync(fakeBinary, readFileSync('/bin/sh'))
      chmodSync(fakeBinary, 0o755)
      const { imageDigest, archiveBytes } = buildSandboxImageArchive({
        layerfsBinary: fakeBinary,
        daemonBinary: fakeBinary,
        busyboxBinary: fakeBinary,
        copyrightText: 'license-placeholder',
      })
      const entries = parseTar(archiveBytes)
      const names = entries.map(e => e.name)
      for (const name of names) {
        expect(name.startsWith('/')).toBe(false)
        expect(name.split('/')).not.toContain('..')
      }
      const manifestEntry = entries.find(e => e.name === 'manifest.json')
      expect(manifestEntry).toBeDefined()
      const manifest = JSON.parse(manifestEntry!.data.toString('utf8')) as Array<{ Config: string; Layers: string[] }>
      expect(manifest).toHaveLength(1)
      const configEntry = entries.find(e => e.name === manifest[0]!.Config)
      expect(configEntry).toBeDefined()
      const configSha = createHash('sha256').update(configEntry!.data).digest('hex')
      expect(manifest[0]!.Config).toBe(`${configSha}.json`)
      expect(imageDigest).toBe(`sha256:${configSha}`)
      const config = JSON.parse(configEntry!.data.toString('utf8')) as { config: { Env: string[] }; rootfs: { diff_ids: string[] } }
      const layerEntry = entries.find(e => e.name === manifest[0]!.Layers[0])
      expect(layerEntry).toBeDefined()
      expect(config.rootfs.diff_ids[0]).toBe(`sha256:${createHash('sha256').update(layerEntry!.data).digest('hex')}`)
      expect(config.config.Env.join(':')).toContain('PATH=')
      const layerEntries = parseTar(layerEntry!.data)
      expect(layerEntries.some(e => e.name === 'bin/busybox' && e.type === '0')).toBe(true)
      expect(layerEntries.some(e => e.name === 'bin/sh' && e.type === '2')).toBe(true)
      expect(layerEntries.some(e => e.name === 'lib64/ld-linux-x86-64.so.2')).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
