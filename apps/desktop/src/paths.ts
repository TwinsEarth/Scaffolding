/** Filesystem ownership for the Electron-managed desktop installation. */

import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Directory this product keeps its own user data in, under the OS home.
 *
 * It deliberately differs from the upstream `.dsh` home so an official DeepSeek
 * Harness client and this Scaffold build can never read, migrate, or delete each
 * other's profiles, sessions, plugins, or credentials.
 */
export const SCAFFOLD_HOME_DIR_NAME = '.Scaffold'

/**
 * Electron userData directory name; equals the Windows install identity.
 *
 * The official client writes `userData` under its own product name, so sharing
 * Electron's default (`DeepSeek Harness`) would let both clients overwrite each
 * other's settings, caches, update state, and single-instance lock.
 */
export const SCAFFOLD_USER_DATA_DIR_NAME = 'TwinsEarth Harness'

/** Stable desktop installation paths under the Scaffold-owned home. */
export interface DesktopPaths {
  /** Scaffold-owned Harness home, passed to the Host as `DSH_HOME`. */
  readonly home: string
  readonly profile: string
  readonly lock: string
}

/**
 * Resolve every Electron-owned path under this product's own home.
 * @param dshHome - explicit Harness home; defaults to `~/.Scaffold` on every platform.
 * @returns immutable desktop path set.
 */
export function resolveDesktopPaths(dshHome: string = join(homedir(), SCAFFOLD_HOME_DIR_NAME)): DesktopPaths {
  return {
    home: dshHome,
    profile: join(dshHome, 'profiles', 'desktop'),
    lock: join(dshHome, 'profiles', 'desktop', 'lock'),
  }
}
