import type { QueryClient, QueryKey } from "@tanstack/react-query"

/**
 * Changes a cached answer that has loaded. One that hasn't is never made up from the change alone: the
 * screens would take the piece for the whole (an inbox with no labels crashed that way, a list showed
 * only its newest row). If its request is on the way, the change is applied when it lands, in the order
 * the changes came; a request that hasn't started will already include it. So `change` must be safe to
 * apply to an answer that includes it.
 */
export function changeLoaded<T>(qc: QueryClient, queryKey: QueryKey, change: (old: T) => T): void {
  if (qc.getQueryData(queryKey) !== undefined) {
    qc.setQueryData<T>(queryKey, (old) => (old === undefined ? old : change(old)))
    return
  }
  qc.getQueryCache()
    .find({ queryKey, exact: true })
    ?.promise?.then(
      () => qc.setQueryData<T>(queryKey, (old) => (old === undefined ? old : change(old))),
      // It failed: the screen shows that, and its retry will bring the change.
      () => {},
    )
}
