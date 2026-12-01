/**
 * Process-wide registry of guarded pruner instances.
 *
 * Why this exists: the service lives inside an `isolate: { toolResultPruner: true }`
 * cordis group (docs/06-runtime-recon.md §3.4b), i.e. in a *descendant* realm of both
 * the root plugin and the agent context. Neither can reach it by walking up, and
 * `dsh-command-compact` gets away with it only because it is mounted in the same
 * group. Every instance is stateless apart from its budget and the token meter, and
 * `pruneSession` takes the session as an argument, so the command can safely use any
 * registered instance.
 */
import type { PrunerService } from './pruner.ts'

const instances = new Set<PrunerService>()

/**
 * Publish one pruner instance.
 * @param service - the instance provided as `ctx.toolResultPruner`.
 * @returns disposer that removes it again.
 */
export function registerPruner(service: PrunerService): () => void {
  instances.add(service)
  return () => {
    instances.delete(service)
  }
}

/** First registered instance, or `undefined` when none is mounted. */
export function firstPruner(): PrunerService | undefined {
  for (const service of instances) return service
  return undefined
}

/** How many instances are currently mounted (diagnostics + tests). */
export function registeredPrunerCount(): number {
  return instances.size
}
