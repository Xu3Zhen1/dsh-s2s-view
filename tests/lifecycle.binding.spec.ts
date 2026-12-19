/**
 * issue #3 — `current=unbound` was a false reading, not a broken binding.
 *
 * Measured here (2026-12-19): cordis hands `ctx.get('s2sLifecycle')` back through
 * a PROXY, so `current === instance` is false even when the service is this very
 * object. The old code turned that into `unbound` and read as "lifecycle is not
 * attached", which is why four restarts were spent doubting a working host.
 *
 * The contract below keeps the three readings distinct and never manufactures a
 * certainty: `bound` needs the marker, `absent` needs an empty lookup, and
 * everything else is `unknown`.
 */
import { describe, expect, it } from 'vitest'
import { LIFECYCLE_INSTANCE_MARK, lifecycleBindingVisibility } from '../src/lifecycle.ts'

const MARK = LIFECYCLE_INSTANCE_MARK

describe('lifecycle binding visibility (issue #3)', () => {
  it('reports bound through a proxy that only shares the marker', () => {
    const self = { [MARK]: Symbol('mine') }
    // What cordis actually returns: a different object carrying the same marker.
    const proxied = { [MARK]: self[MARK] }
    expect(proxied).not.toBe(self)
    expect(lifecycleBindingVisibility(proxied, self)).toBe('bound')
  })

  it('reports absent only for an empty lookup', () => {
    expect(lifecycleBindingVisibility(undefined, { [MARK]: Symbol('x') })).toBe('absent')
    expect(lifecycleBindingVisibility(null, { [MARK]: Symbol('x') })).toBe('absent')
  })

  it('reports unknown — never unbound — when the identity cannot be proven', () => {
    const self = { [MARK]: Symbol('mine') }
    // A different registration: not our instance.
    expect(lifecycleBindingVisibility({ [MARK]: Symbol('other') }, self)).toBe('unknown')
    // No marker readable at all.
    expect(lifecycleBindingVisibility({}, self)).toBe('unknown')
    // A lookup without a lifecycle of our own proves nothing.
    expect(lifecycleBindingVisibility({}, undefined)).toBe('unknown')
  })

  it('does not throw when the marker read itself is refused', () => {
    const hostile = Object.defineProperty({}, MARK, {
      get() { throw new Error('cannot read through this proxy') },
    })
    expect(lifecycleBindingVisibility(hostile, { [MARK]: Symbol('mine') })).toBe('unknown')
  })
})
