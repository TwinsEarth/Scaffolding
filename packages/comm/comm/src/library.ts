/**
 * Pure library surface for the communication layer.
 *
 * This module contains the protocol, audit, proof-gate and Rattle helpers without
 * mounting the Cordis service entry. Same-package tests and sibling workspace
 * packages import it through the `@deepseek-ai/dsh-comm/library` subpath.
 *
 * @module @deepseek-ai/dsh-comm/library
 */

export * from './types.ts'
export * from './errors.ts'
export * from './audit.ts'
export * from './protocol.ts'
export * from './hub.ts'
export * from './external.ts'
export * from './proof-gate.ts'
export * from './rattle.ts'
export * from './rattle-gate.ts'
export * from './rattle-tools.ts'
