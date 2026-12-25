/* oxlint-disable typescript/ban-ts-comment -- legacy @ts-nocheck module kept for v3.2.4 gate cleanup. */
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call -- legacy @ts-nocheck module. */
/* oxlint-disable typescript/no-unsafe-member-access -- legacy @ts-nocheck module. */
// @ts-nocheck
// SPDX-License-Identifier: AGPL-3.0-or-later
// v2.4.7 fault-injection matrix. These are simulations of the failure classes;
// none of them is evidence of a real hardware power loss.

export const FAULT_SCENARIOS = ['vm-power-loss', 'force-kill', 'torn-write', 'journal-corrupt']

export const FAULT_EXPECTATIONS = Object.freeze({
  'vm-power-loss': { expect: 'wal-adopted-on-boot', finalPhase: 'standard' },
  'force-kill': { expect: 'watchdog-or-journal-recovery', finalPhase: 'standard' },
  'torn-write': { expect: 'wal-adopted', finalPhase: 'standard' },
  'journal-corrupt': { expect: 'degraded-with-evidence', finalPhase: 'degraded' },
})

export async function simulateFault(fault, handlers = {}) {
  const expectation = FAULT_EXPECTATIONS[fault]
  if (!expectation) return { ok: false, code: 'unknown-fault', simulated: true }
  const handler = handlers[fault]
  if (typeof handler !== 'function') return { ok: false, code: 'no-handler', simulated: true, fault }
  try {
    const outcome = await handler()
    const finalPhase = outcome?.phase ?? 'unknown'
    const matched = finalPhase === expectation.finalPhase
    return {
      ok: matched,
      simulated: true,
      fault,
      expected: expectation,
      outcome,
      code: matched ? null : 'unexpected-outcome',
      evidence: { fault, simulatedAt: new Date().toISOString(), expectation },
    }
  } catch (error) {
    return { ok: false, simulated: true, fault, code: 'handler-threw', detail: String(error?.message ?? error) }
  }
}

export function describeFaultMatrix(results) {
  return FAULT_SCENARIOS.map((fault) => {
    const result = results?.find(item => item.fault === fault)
    let label = 'NOT_RUN'
    if (result) label = result.ok ? '符合预期' : '不符合预期'
    return `${fault}: ${label}（模拟，非真实断电）`
  }).join('\n')
}
