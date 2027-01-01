/**
 * Default `DSH_STAGED_MOUNT=0` inside Vitest workers.
 *
 * Production profile boots default to staged plugin mounting (main 0s, built-in
 * 5s, experimental 15s, third-party 30s, auxiliary 100s). Existing composition,
 * HMR, and Loader tests assert a fully mounted tree immediately after `boot()` or
 * `runProfile()` returns; running them with wall-clock delays would make every
 * such test sleep or race a timer. Staged mounting itself is exercised with
 * explicit `stagedMount` options (which take precedence over this env default)
 * and with short test-specific delays, or with `DSH_STAGED_MOUNT=1`.
 */

if (process.env['DSH_STAGED_MOUNT'] === undefined) {
  process.env['DSH_STAGED_MOUNT'] = '0'
}
