/** Input entry encoded into a POSIX ustar archive by `buildTarBuffers`. */
export interface LayerFsTarEntry {
  readonly name: string
  readonly mode: number
  readonly size: number
  readonly type: string
  readonly data?: Buffer
  readonly linkname?: string
}

/** Encode POSIX ustar archive buffers from explicit entries. */
export function buildTarBuffers(entries: readonly LayerFsTarEntry[]): Buffer

/** Parse `ldd` output into absolute library and ELF interpreter paths. */
export function parseLddPaths(output: string): string[]

/** Build the uncompressed busybox-based rootfs Docker archive accepted by LayerFS. */
export function buildSandboxImageArchive(input: {
  readonly layerfsBinary: string
  readonly daemonBinary: string
  readonly busyboxBinary: string
  readonly copyrightText?: string
}): { readonly imageDigest: string; readonly archiveBytes: Buffer }

/** Stage layerfs, layerfs-daemon, layerfs-sandbox-helper and sandbox-image.tar into outDir. */
export function stageLinuxLayerFsBundle(input: {
  readonly binDir: string
  readonly helperPath: string
  readonly busyboxPath: string
  readonly copyrightPath?: string
  readonly outDir: string
}): { readonly outDir: string; readonly imageDigest: string; readonly files: readonly string[] }

/** Parse CLI arguments for the Linux LayerFS bundle staging script. */
export function parseLinuxLayerFsBundleArgs(argv: readonly string[]): {
  readonly binDir: string
  readonly helperPath: string
  readonly busyboxPath: string
  readonly copyrightPath?: string
  readonly outDir: string
}
