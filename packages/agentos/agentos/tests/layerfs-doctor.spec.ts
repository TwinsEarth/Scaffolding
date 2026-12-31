import { describe, expect, it } from 'vitest'
import { LayerFsService, normalizeLayerFsDoctor, type LayerFsResult, type LayerFsRunner, type LayerFsRunnerInput } from '../src/layerfs/index.ts'

function okResult(data: Record<string, unknown> = {}): LayerFsResult {
  return { ok: true, exitCode: 0, durationMs: 1, data }
}

function scripted(handler: (input: LayerFsRunnerInput) => LayerFsResult | undefined): LayerFsRunner {
  return async input => handler(input) ?? {
    ok: false, exitCode: 2, durationMs: 1, error: { code: 'LAYERFS_TEST_FAILURE', message: `unexpected call: ${input.args.join(' ')}` },
  }
}

describe('normalizeLayerFsDoctor (P0-4)', () => {
  it('reports ok=true, degraded status and a single Docker provider warning when only Docker is unavailable', () => {
    const normalized = normalizeLayerFsDoctor({
      id: 'home',
      ok: false,
      checks: [{ name: 'home', status: 'ok', message: 'home state ready' }],
      machines: [
        { name: 'docker', provider: 'docker', ok: false, status: 'error', message: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock' },
      ],
    }, { homeReady: true })

    expect(normalized.ok).toBe(true)
    expect(normalized.status).toBe('degraded')
    expect(normalized.degraded).toBe(true)
    expect(normalized.core).toMatchObject({ ok: true, status: 'ok' })
    expect(normalized.errors).toEqual([])
    expect(normalized.warnings).toHaveLength(1)
    expect(normalized.warnings[0]).toMatchObject({ provider: 'docker', code: 'docker-provider-unavailable' })
    expect(normalized.warnings[0]!.message).toContain('/var/run/docker.sock')
    expect(normalized.providers.host).toEqual({ available: true, mode: 'local' })
    expect(normalized.providers.docker).toMatchObject({ available: false, required: false, status: 'warning' })
    expect(normalized.message).toContain('host 模式可用，容器/瓮城不可用')
    // Raw fields are preserved for existing diagnostics consumers.
    expect(normalized['id']).toBe('home')
    expect(normalized['machines']).toHaveLength(1)
  })

  it('keeps core home/health failures as errors (fail-closed) even when Docker is also down', () => {
    const normalized = normalizeLayerFsDoctor({
      id: 'home',
      ok: false,
      checks: [{ name: 'home', ok: false, status: 'error', message: 'home metadata corrupted' }],
      machines: [{ name: 'docker', status: 'error', message: 'docker daemon unavailable' }],
    }, { homeReady: false })
    expect(normalized.ok).toBe(false)
    expect(normalized.status).toBe('error')
    expect(normalized.degraded).toBe(false)
    expect(normalized.core.ok).toBe(false)
    expect(normalized.errors.length).toBeGreaterThanOrEqual(1)
    expect(normalized.errors.some(item => item.message.includes('home metadata corrupted'))).toBe(true)
    expect(normalized.providers.docker.available).toBe(false)
  })

  it('reports fully ok when core and optional providers are healthy', () => {
    const normalized = normalizeLayerFsDoctor({
      id: 'home',
      ok: true,
      checks: [{ name: 'home', ok: true, status: 'ok' }],
      machines: [{ name: 'docker', provider: 'docker', ok: true, status: 'ok' }],
    }, { homeReady: true })
    expect(normalized.ok).toBe(true)
    expect(normalized.status).toBe('ok')
    expect(normalized.degraded).toBe(false)
    expect(normalized.warnings).toEqual([])
    expect(normalized.errors).toEqual([])
    expect(normalized.providers.docker).toMatchObject({ available: true, status: 'ok' })
  })

  it('treats a non-zero `home doctor` exit with structured Docker warning as degraded, not error (service.status)', async () => {
    const runner = scripted((input) => {
      const command = input.args.filter(arg => arg !== '--json' && arg !== '--full').join(' ')
      if (command === '--version') return okResult({ version: '2.0.0' })
      if (command === 'home get') return okResult({ home: '/tmp/root/home', state: 'ready' })
      if (command === 'home doctor') {
        return {
          ok: false,
          exitCode: 1,
          durationMs: 1,
          error: { code: 'LAYERFS_COMMAND_FAILED', message: 'docker provider unavailable' },
          data: {
            id: 'home',
            checks: [{ name: 'home', ok: true, status: 'ok' }],
            machines: [{ name: 'docker', status: 'error', message: 'docker socket /var/run/docker.sock not responding' }],
          },
        }
      }
      return undefined
    })
    const service = new LayerFsService({
      platform: 'linux', enabled: true, rootDir: '/tmp/root', runner, binary: { path: '/fake/layerfs', source: 'test' },
    })
    const status = await service.status({ doctor: true }, 'sess-p04')
    expect(status.ok).toBe(true)
    const doctor = status.data?.['doctor'] as Record<string, unknown>
    expect(doctor['ok']).toBe(true)
    expect(doctor['status']).toBe('degraded')
    expect(doctor['warnings']).toHaveLength(1)
    expect(doctor['errors']).toEqual([])
    expect(String(doctor['message'])).toContain('host 模式可用，容器/瓮城不可用')
  })
})
