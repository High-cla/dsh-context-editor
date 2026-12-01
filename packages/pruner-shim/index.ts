// Drop-in stand-in for the built-in tool-result pruner entry.
// Installed by name into a profile so bare-specifier resolution lands here instead
// of the shipped package; the implementation lives in the main package.
//
// The loader unwraps an ESM module to its `default` export before reading
// `plugin.inject` (cordis-plugin-loader/lib/index.js:812 `unwrapExports`), so a
// module-level `inject` never reaches `Inject.resolve()`. The built-in pruner is a
// Service class, whose `static inject` survives that unwrap and merely reports
// `pending (waiting for service: tokenMeter)`; a bare re-exported `apply` instead
// runs immediately and throws `cannot get property "tokenMeter" without inject`.
// So carry the dependency on the default export, which is what the loader reads.
import { apply, inject, name } from '../../src/pruner.ts'

export { apply, inject, name }
export { createPruner, PRUNE_MARKER, resolvePruneConfig } from '../../src/pruner.ts'

/** Plugin object the loader sees; `inject` must ride on it to defer activation. */
export default { name, inject, apply }
