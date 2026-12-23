/** The upstream DSH platform contract this Desktop build carries. */

/**
 * Platform version plugins declare in `engines.dsh` and the Host uses for
 * compatibility and official-bundle install targets. It follows the bundled
 * upstream runtime, not this product's release number: rebranding the Desktop
 * client to 2.x must not make every 0.2.x plugin look incompatible.
 */
export const DSH_PLATFORM_VERSION = '0.3.0-rc.5'
