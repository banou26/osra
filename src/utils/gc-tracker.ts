import { FinalizationRegistry } from '@banou/ponyfill/finalization-registry'

export type GcUnregister = () => void

/**
 * A registry for each owner, reachable through that owner alone. A registry holds a cleanup until its target is collected, and a
 * cleanup leads through its connection to the functions of the app, which often lead back to the target. So one registry for the
 * whole page would keep every connection that nobody ends, as a stopped worker leaves it.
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
