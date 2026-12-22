export type GcUnregister = () => void

/**
 * A registry for each owner, reachable through that owner alone. A registry holds its cleanups for good, so one for the whole
 * page would keep every connection that nobody ends, as a stopped worker leaves it, and all the functions sent over it.
 */
const registries = new WeakMap<WeakKey, FinalizationRegistry<() => void>>()

/**
 * Runs `cleanup` once `target` is garbage-collected, unless `owner`, the connection it belongs to, went first. Without an
 * `owner` that is the page itself. Returns what cancels it.
 *
 * `cleanup` may hold `owner`. It must not hold `target`, directly or through a scope they share, or `target` lives as long as
 * `owner` does: what leads back to `target` goes in a `WeakRef`.
 */
export const trackGc = (target: WeakKey, cleanup: () => void, owner: WeakKey = globalThis): GcUnregister => {
  const registry = registries.get(owner) ?? new FinalizationRegistry<() => void>(run => {
    try { run() } catch { /* no caller to surface to */ }
  })
  registries.set(owner, registry)
  const token = {}
  registry.register(target, cleanup, token)
  return () => registry.unregister(token)
}
