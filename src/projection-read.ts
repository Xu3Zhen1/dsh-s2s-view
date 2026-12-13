import type { Context } from '@deepseek-ai/cordis'

type View = { values?: { title?: unknown } }
interface Projections {
  getProjectionsFromCache?(header: unknown, keys: string[], options?: { acceptLowerFormatVersion: true }): View | undefined
}
interface Legacy {
  cachedSnapshot?(header: unknown, keys: string[]): View | undefined
  cachedPredecessorTitle?(header: unknown): View | undefined
}
interface Data {
  getStatesFromCache?(header: unknown, keys: string[]): { states?: { titleSnapshot?: { updatedAt?: unknown } } } | undefined
}

// Module lifetime, not session totals. Hits count usable answers, not service presence.
const counts = { fromCache: 0, cachedSnapshot: 0, predecessor: 0, fallbackL3: 0, titleMiss: 0,
  stateTime: 0, legacyTime: 0, timeMiss: 0, errors: 0,
  noStateReader: 0, noStateResult: 0, noTitleSnapshot: 0, invalidTitleTime: 0, stateReadError: 0 }
let lastPath = 'none'
function record(path: keyof typeof counts) {
  counts[path]++
  lastPath = path
}
export function noteTitleRead() { record('fallbackL3') }
export function projectionStatus() {
  return `projection-cache: ${Object.entries(counts).map(([key, n]) => `${key}=${n}`).join(' ')} (lastPath=${lastPath})`
}

/** Optional Cordis lookups can themselves throw; a failed face must not block another. */
function attempt<T>(read: () => T): T | undefined {
  try { return read() } catch { record('errors'); return undefined }
}

export function readProjectionTitle(ctx: Context, header: unknown) {
  if (header === undefined) return undefined
  const current = attempt(() => ctx.get('sessionProjections') as Projections | undefined)
  const view = attempt(() => current?.getProjectionsFromCache?.(header, ['title']))
    ?? attempt(() => current?.getProjectionsFromCache?.(header, ['title'], { acceptLowerFormatVersion: true }))
  if (view !== undefined) return decode(view, 'fromCache')
  const old = attempt(() => ctx.get('sessionProjectionCache') as Legacy | undefined)
  const snapshot = attempt(() => old?.cachedSnapshot?.(header, ['title']))
  if (snapshot !== undefined) return decode(snapshot, 'cachedSnapshot')
  const predecessor = attempt(() => old?.cachedPredecessorTitle?.(header))
  if (predecessor !== undefined) return decode(predecessor, 'predecessor')
  record('titleMiss')
  return undefined
}

function decode(view: View, path: 'fromCache' | 'cachedSnapshot' | 'predecessor') {
  record(path)
  const value = view.values?.title
  const title = typeof value === 'object' && value !== null && 'title' in value ? value.title : value
  return { title: typeof title === 'string' && title.length > 0 ? title : undefined }
}

/** 0.3's title view is string|null. Only the host-only state has updatedAt. */
export function readProjectionUpdatedAt(ctx: Context, header: unknown): number | undefined {
  // One primary outcome per lookup, independent of the eventual legacy fallback.
  try {
    const data = ctx.get('sessionData') as Data | undefined
    if (typeof data?.getStatesFromCache !== 'function') record('noStateReader')
    else {
      const result = data.getStatesFromCache(header, ['titleSnapshot'])
      const snapshot = result?.states?.titleSnapshot
      const time = snapshot?.updatedAt
      if (result == null) record('noStateResult')
      else if (snapshot == null) record('noTitleSnapshot')
      else if (typeof time !== 'number' || !Number.isFinite(time)) record('invalidTitleTime')
      else {
        record('stateTime')
        return time
      }
    }
  } catch {
    record('errors')
    record('stateReadError')
  }
  const legacy = attempt(() => {
    const value = (ctx.get('sessionProjectionCache') as Legacy | undefined)?.cachedSnapshot?.(header, ['title'])?.values?.title
    return typeof value === 'object' && value !== null && 'updatedAt' in value ? value.updatedAt : undefined
  })
  if (typeof legacy === 'number' && Number.isFinite(legacy)) {
    record('legacyTime')
    return legacy
  }
  record('timeMiss')
  return undefined
}
