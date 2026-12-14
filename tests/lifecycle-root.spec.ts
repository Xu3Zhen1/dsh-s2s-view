import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { resolveRootContext } from '../src/lifecycle.ts'

/**
 * `resolveRootContext` exists because the two cordis generations that this
 * plugin has to run under expose the root context differently:
 *
 *   4.0.x — `ctx.root` (a property behind cordis's proxy)
 *   4.2.0 — `ctx[Context.root]`, and `ctx.root` is `undefined`
 *
 * The host upgraded to 4.2.0 while this package still builds against 4.0.1, so
 * the break is invisible to `tsc` and only shows up at run time — which is
 * precisely how `s2sLifecycle` failed to register (`configured=true`,
 * `boundAtApply=false`, `current=absent`) with nothing louder than a missing
 * service.
 *
 * These cases drive the resolver with plain objects, since a real 4.2.0 context
 * cannot be constructed from the 4.0.1 dependency. The symbol branch is reached
 * by installing the symbol on `Context` for the duration of the case and
 * restoring it in `finally` — mutating the imported class is the only way to
 * exercise the modern shape from here, and leaving it patched would silently
 * turn every later case into a symbol case.
 */

const symbolDescriptor = Object.getOwnPropertyDescriptor(Context, 'root')

function patchSymbol(value: symbol | undefined): void {
  Object.defineProperty(Context, 'root', { value, configurable: true, writable: true })
}

afterEach(() => {
  // Restore the package's own state exactly, including "the property was never
  // there". Leaving an invented symbol behind would make the legacy and the
  // error cases pass for the wrong reason.
  if (symbolDescriptor === undefined) delete (Context as unknown as Record<string, unknown>).root
  else Object.defineProperty(Context, 'root', symbolDescriptor)
})

function rootAs(value: unknown): Context {
  return value as Context
}

describe('resolveRootContext', () => {
  it('resolves the root through the cordis 4.2.0 symbol', () => {
    const key = Symbol('cordis.root.test')
    patchSymbol(key)
    const root = rootAs({ name: 'root-via-symbol' })
    const ctx = rootAs({ [key]: root, root: undefined })

    expect(resolveRootContext(ctx)).toBe(root)
  })

  it('prefers the symbol when a host exposes both faces', () => {
    const key = Symbol('cordis.root.test')
    patchSymbol(key)
    const viaSymbol = rootAs({ name: 'symbol' })
    const legacy = rootAs({ name: 'legacy' })

    expect(resolveRootContext(rootAs({ [key]: viaSymbol, root: legacy }))).toBe(viaSymbol)
  })

  it('falls back to the cordis 4.0.x `ctx.root` property', () => {
    patchSymbol(undefined)
    const legacy = rootAs({ name: 'legacy' })

    expect(resolveRootContext(rootAs({ root: legacy }))).toBe(legacy)
  })

  it('throws a named error when neither face is reachable', () => {
    patchSymbol(undefined)

    // The failure must be ours and name the cause: a bare TypeError here is what
    // the previous code produced, and it reads as "something in the constructor
    // is broken" rather than "this cordis cannot provide a root context".
    expect(() => resolveRootContext(rootAs({}))).toThrowError(/no root context is reachable/)
    try {
      resolveRootContext(rootAs({}))
    } catch (error) {
      expect((error as { code?: string }).code).toBe('S2S_LIFECYCLE')
    }
  })
})