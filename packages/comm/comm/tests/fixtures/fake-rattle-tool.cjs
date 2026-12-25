// Deterministic fake Rattle / AnTT / x86-run toolchain for integration tests.
// Invoked as: node fake-rattle-tool.cjs <rattle|antt|x86> <args...>
const fs = require('node:fs')

const tool = process.argv[2]
const args = process.argv.slice(3)

function readIfFile(target) {
  try {
    if (fs.existsSync(target) && fs.statSync(target).isFile()) return fs.readFileSync(target, 'utf8')
  } catch (_unreadablePath) {
    // ignore unreadable paths
  }
  return ''
}

function firstFile() {
  for (const arg of args) {
    if (readIfFile(arg).length > 0) return arg
  }
  return ''
}

const logFile = process.env.FAKE_RATTLE_LOG
if (logFile) {
  try {
    fs.appendFileSync(logFile, `${JSON.stringify({ tool, args })}\n`)
  } catch (_logWriteFailed) {
    // logging is best-effort
  }
}

if (tool === 'rattle') {
  const source = readIfFile(firstFile())
  if (source.includes('FAIL_COMPILE')) {
    console.error('fake-rattle: compile error')
    process.exit(2)
  }
  if (args.includes('--unproved')) {
    console.log('fake-rattle: unproved build ok')
    process.exit(0)
  }
  if (source.includes('UNPROVED')) {
    console.error('fake-rattle: proof obligation not discharged')
    process.exit(3)
  }
  console.log('fake-rattle: proved')
  process.exit(0)
}

if (tool === 'antt') {
  if (args[0] !== 'check') {
    console.error('fake-antt: expected subcommand check')
    process.exit(9)
  }
  if (readIfFile(args[1] || '').includes('FAIL_ANTT')) {
    console.error('fake-antt: obligation failed')
    process.exit(1)
  }
  console.log('fake-antt: proved')
  process.exit(0)
}

if (tool === 'x86') {
  if (readIfFile(args[0] || '').includes('FAIL_X86')) {
    console.error('fake-x86: semantic mismatch')
    process.exit(1)
  }
  console.log('fake-x86: verified')
  process.exit(0)
}

console.error(`fake-toolchain: unknown tool ${String(tool)}`)
process.exit(9)