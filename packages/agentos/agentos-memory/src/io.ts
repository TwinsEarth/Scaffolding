/**
 * Atomic text-file write helper shared by memory storage and index persistence.
 *
 * @module @deepseek-ai/dsh-agentos-memory/io
 */

import { renameSync, writeFileSync } from 'node:fs'

/**
 * Write UTF-8 text through a sibling temp file and atomic rename.
 * @param path - destination file path.
 * @param content - complete file content.
 */
export function writeTextAtomic(path: string, content: string): void {
  const tempPath = `${path}.${process.pid}.tmp`
  writeFileSync(tempPath, content, 'utf8')
  renameSync(tempPath, path)
}
