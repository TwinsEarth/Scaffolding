#!/usr/bin/env node
/**
 * Build the offline Linux LayerFS sandbox bundle placed under
 * `resources/bundle/linux-<arch>/` inside the AppImage:
 *   - layerfs
 *   - layerfs-daemon
 *   - layerfs-sandbox-helper
 *   - sandbox-image.tar (classic Docker archive: manifest.json + <cfg_sha256>.json + 0/layer.tar)
 *
 * LayerFS resolves `layerfs-daemon` and `sandbox-image.tar` relative to the CLI's
 * sibling `../bundle/linux-<arch>` directory (`bundle_beside` in layerfs-machine),
 * and looks for `layerfs-sandbox-helper` beside `layerfs-daemon`.
 *
 * Zero external npm dependencies: uses `ldd` on the Linux build host to collect
 * the shared libraries and ELF interpreter needed by `layerfs-daemon` / `layerfs`,
 * plus a static busybox binary for `/bin/sh` inside the rootfs.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { copyFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

function octalField(value, length) {
  // POSIX ustar numeric field: zero-padded octal ASCII digits followed by NUL.
  const digits = Math.max(0, value).toString(8)
  if (digits.length > length - 1) throw new Error(`value ${value} does not fit octal field of length ${length}`)
  return Buffer.from(`${digits.padStart(length - 1, '0')}\0`, 'ascii')
}

function writeString(buffer, offset, maxLength, text) {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length > maxLength) throw new Error(`field text too long (${bytes.length} > ${maxLength}): ${text}`)
  bytes.copy(buffer, offset)
}

/** Encode one POSIX ustar 512-byte header (no pax headers, mtime/uid/gid zero). */
function ustarHeader({ name, mode, size, type, linkname = '' }) {
  const header = Buffer.alloc(512, 0)
  writeString(header, 0, 100, name)
  octalField(mode, 8).copy(header, 100)
  octalField(0, 8).copy(header, 108)
  octalField(0, 8).copy(header, 116)
  octalField(size, 12).copy(header, 124)
  octalField(0, 12).copy(header, 136)
  header.fill(0x20, 148, 156) // checksum field is treated as spaces while summing
  writeString(header, 156, 1, type)
  writeString(header, 157, 100, linkname)
  writeString(header, 257, 6, 'ustar\0')
  writeString(header, 263, 2, '00')
  writeString(header, 265, 32, 'root')
  writeString(header, 297, 32, 'root')
  let sum = 0
  for (const byte of header) sum += byte
  const sumText = `${sum.toString(8).padStart(6, '0')}\0 `
  writeString(header, 148, 8, sumText)
  return header
}

function ustarAppend(chunks, entry) {
  chunks.push(ustarHeader(entry))
  if (entry.data && entry.data.length > 0) {
    chunks.push(entry.data)
    const rem = entry.data.length % 512
    if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0))
  }
}

export function buildTarBuffers(entries) {
  const chunks = []
  for (const entry of entries) ustarAppend(chunks, entry)
  chunks.push(Buffer.alloc(1024, 0))
  return Buffer.concat(chunks)
}

function entryDir(name) {
  return { name: name.replace(/\/+$/u, ''), mode: 0o755, size: 0, type: '5' }
}

function entryFile(name, data, mode = 0o755) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8')
  return { name, mode, size: buf.length, type: '0', data: buf }
}

function entrySymlink(name, target) {
  return { name, mode: 0o777, size: 0, type: '2', linkname: target }
}

/** Parse `ldd` output into absolute library/interpreter paths. */
export function parseLddPaths(output) {
  const paths = []
  for (const raw of output.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('linux-vdso')) continue
    let candidate
    if (line.includes('=>')) {
      const rhs = line.split('=>')[1].trim()
      candidate = rhs.split(' (')[0].trim()
    } else if (line.startsWith('/')) {
      candidate = line.split(' (')[0].trim()
    }
    if (candidate && candidate.startsWith('/')) paths.push(candidate)
  }
  return paths
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * Build an uncompressed busybox-based rootfs Docker archive accepted by LayerFS.
 * @returns {{ imageDigest: string, archiveBytes: Buffer }}
 */
export function buildSandboxImageArchive({ layerfsBinary, daemonBinary, busyboxBinary, copyrightText }) {
  const libPaths = new Set()
  for (const binary of [layerfsBinary, daemonBinary]) {
    const lddOut = execFileSync('ldd', [binary], { encoding: 'utf8' })
    for (const p of parseLddPaths(lddOut)) {
      if (/^\/(usr\/)?lib(64)?\//u.test(p)) libPaths.add(p)
    }
  }

  const dirs = new Set([
    'bin', 'sbin', 'usr', 'usr/bin', 'usr/sbin', 'usr/lib', 'lib', 'lib64',
    'lib/x86_64-linux-gnu', 'usr/lib/x86_64-linux-gnu',
    'etc', 'proc', 'sys', 'dev', 'tmp', 'root', 'var', 'var/tmp',
    'usr/share', 'usr/share/doc', 'usr/share/doc/busybox-static',
  ])
  const libFiles = new Map()
  for (const abs of libPaths) {
    const rel = abs.replace(/^\/+/, '')
    if (dirname(rel) !== '.') dirs.add(dirname(rel))
    libFiles.set(rel, readFileSync(abs))
  }

  const layerEntries = [...dirs].sort().map(entryDir)
  layerEntries.push(entryFile('bin/busybox', readFileSync(busyboxBinary), 0o755))
  for (const app of [
    'sh', 'ash', 'cat', 'echo', 'ls', 'cp', 'mv', 'rm', 'mkdir', 'rmdir',
    'pwd', 'env', 'id', 'whoami', 'uname', 'true', 'false', 'sleep', 'date',
    'chmod', 'ln', 'grep', 'head', 'tail', 'wc', 'sort', 'cut', 'tr', 'touch',
  ]) {
    layerEntries.push(entrySymlink(`bin/${app}`, 'busybox'))
  }
  layerEntries.push(entryFile('etc/passwd', 'root:x:0:0:root:/root:/bin/sh\nnobody:x:65534:65534:nobody:/:/bin/sh\n', 0o644))
  layerEntries.push(entryFile('etc/group', 'root:x:0:\nnobody:x:65534:\n', 0o644))
  for (const [rel, data] of [...libFiles.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    layerEntries.push(entryFile(rel, data, 0o755))
  }
  if (copyrightText !== undefined) {
    layerEntries.push(entryFile('usr/share/doc/busybox-static/copyright', copyrightText, 0o644))
  }
  const layerTar = buildTarBuffers(layerEntries)
  const layerSha = sha256Hex(layerTar)

  const configJson = JSON.stringify({
    architecture: 'amd64',
    config: {
      Cmd: ['/bin/sh'],
      Env: ['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'HOME=/root'],
      WorkingDir: '/',
    },
    created: '2027-01-01T00:00:00Z',
    os: 'linux',
    rootfs: { type: 'layers', diff_ids: [`sha256:${layerSha}`] },
  })
  const configBuffer = Buffer.from(configJson, 'utf8')
  const configSha = sha256Hex(configBuffer)
  const configName = `${configSha}.json`
  const manifest = Buffer.from(JSON.stringify([{
    Config: configName,
    Layers: ['0/layer.tar'],
    RepoTags: ['layerfs-sandbox:busybox'],
  }]), 'utf8')

  const archiveBytes = buildTarBuffers([
    entryDir('0'),
    entryFile('0/layer.tar', layerTar, 0o644),
    entryFile(configName, configBuffer, 0o644),
    entryFile('manifest.json', manifest, 0o644),
  ])
  return { imageDigest: `sha256:${configSha}`, archiveBytes }
}

/** Stage all four files into `outDir`, returning their absolute paths and image digest. */
export function stageLinuxLayerFsBundle({ binDir, helperPath, busyboxPath, copyrightPath, outDir }) {
  const bin = resolve(binDir)
  const out = resolve(outDir)
  mkdirSync(out, { recursive: true })
  for (const name of ['layerfs', 'layerfs-daemon']) {
    const src = join(bin, name)
    if (!existsSync(src)) throw new Error(`layerfs-linux-bundle: missing ${name} in ${bin}`)
    copyFileSync(src, join(out, name))
  }
  if (!existsSync(helperPath)) throw new Error(`layerfs-linux-bundle: missing layerfs-sandbox-helper at ${helperPath}`)
  if (!existsSync(busyboxPath)) throw new Error(`layerfs-linux-bundle: missing static busybox at ${busyboxPath}`)
  copyFileSync(helperPath, join(out, 'layerfs-sandbox-helper'))
  const { imageDigest, archiveBytes } = buildSandboxImageArchive({
    layerfsBinary: join(out, 'layerfs'),
    daemonBinary: join(out, 'layerfs-daemon'),
    busyboxBinary: resolve(busyboxPath),
    copyrightText: copyrightPath && existsSync(copyrightPath) ? readFileSync(copyrightPath, 'utf8') : undefined,
  })
  writeFileSync(join(out, 'sandbox-image.tar'), archiveBytes)
  return { outDir: out, imageDigest, files: ['layerfs', 'layerfs-daemon', 'layerfs-sandbox-helper', 'sandbox-image.tar'] }
}

export function parseLinuxLayerFsBundleArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'bin-dir': { type: 'string' },
      helper: { type: 'string' },
      busybox: { type: 'string' },
      copyright: { type: 'string' },
      'out-dir': { type: 'string' },
    },
  })
  if (!values['bin-dir'] || !values.helper || !values.busybox || !values['out-dir']) {
    throw new Error('usage: layerfs-linux-bundle.mjs --bin-dir <dir> --helper <path> --busybox <path> [--copyright <path>] --out-dir <dir>')
  }
  return {
    binDir: values['bin-dir'],
    helperPath: values.helper,
    busyboxPath: values.busybox,
    ...(values.copyright ? { copyrightPath: values.copyright } : {}),
    outDir: values['out-dir'],
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = stageLinuxLayerFsBundle(parseLinuxLayerFsBundleArgs(process.argv.slice(2)))
  console.log(JSON.stringify(result))
}
