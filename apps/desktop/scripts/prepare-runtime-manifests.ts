/** Apply electron-builder's dependency metadata cleanup before sealing runtime bytes. */
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { DSH_PLATFORM_VERSION } from '../src/platform-version.ts'

// electron-builder omits declarations for its internal manifest transformer.
const { createTransformer } = createRequire(import.meta.url)('app-builder-lib/out/fileTransformer.js') as {
  createTransformer: (root: string, config: object, extraMetadata: undefined) =>
  (path: string) => Promise<string | undefined> | null
}

const DSH_PACKAGE = '@deepseek-ai/dsh'

/**
 * Materialize the same manifest bytes electron-builder will put in the archive.
 *
 * The transformer drops fields it considers packaging-only, including `dsh`.
 * The Host still reads `dsh.bundle` from installation-owned packages to list
 * and enable their bundles, so that field is restored after the rewrite.
 * The bundled `@deepseek-ai/dsh` manifest keeps the upstream platform version
 * plugins declare in `engines.dsh`, not the Harness product release version.
 * @param root Prepared application dependency tree.
 * @returns Resolves after dependency manifests are ready for integrity inventory.
 */
export async function prepareRuntimeManifests(root: string): Promise<void> {
  const transform = createTransformer(root, {}, undefined)
  const modules = join(root, 'node_modules')
  for (const entry of await readdir(modules, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || entry.name !== 'package.json') continue
    const path = join(entry.parentPath, entry.name)
    const original = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    const transformed = await transform(path)
    if (transformed == null && original.name !== DSH_PACKAGE) continue
    const next = transformed == null ? { ...original } : JSON.parse(transformed) as Record<string, unknown>
    if (original.dsh !== undefined) next.dsh = original.dsh
    if (original.name === DSH_PACKAGE) next.version = DSH_PLATFORM_VERSION
    await writeFile(path, `${JSON.stringify(next, undefined, 2)}\n`)
  }
}
