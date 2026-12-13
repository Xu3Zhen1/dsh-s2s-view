#!/usr/bin/env node
/**
 * Deterministic deploy of the built plugin into a profile.
 *
 * Why this exists (2026-12-06): `pnpm install` on this machine stalls for
 * minutes downloading the `github:` tarball (codeload is reachable — HEAD 200 —
 * but the pnpm download crawls, and the SOCKS proxy does not affect undici). A
 * full install also reconciles the whole tree whenever the profile's lock and
 * package.json disagree. So deploys are done by copying the built artifacts.
 *
 * ★ The trap that made this a script rather than three `Copy-Item` lines:
 *
 * pnpm links `node_modules/<pkg>` files to its content-addressed store by
 * **hardlink**. `Copy-Item` onto an existing hardlinked file opens it in place
 * and WRITES THROUGH — so the store entry keeps its name (which is the hash of
 * the ORIGINAL bytes) while holding the new bytes. The store is silently
 * corrupted: a later `--offline` install for the old sha would materialise the
 * WRONG code under a trusted name.
 *
 * Measured 2026-12-06: the deployed `lib/index.js` had two hardlinks
 * (node_modules + store) and the store copy had already become the new build
 * (B4B3ED05) while still named for the old content.
 *
 * So this script **unlinks first** (`rm` then `cp`), which leaves the store
 * entry alone and gives the profile its own independent file.
 *
 * It also updates the pin in the two declaration sites, because a pin that lags
 * the artifacts is how a later install silently rolls the profile back.
 *
 * Usage:
 *   node scripts/deploy-lib.mjs [--profile <dir>] [--dry-run]
 */

import { copyFileSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'

const REPO = resolve(import.meta.dirname, '..')

/** Build inputs: the bundle head is the last commit touching any of these. */
const BUNDLE_INPUTS = ['src', 'cordis.patch.yml', 'tsconfig.json', 'scripts/build-history-surface.mjs']

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const profileArg = args.indexOf('--profile')
const PROFILE = profileArg >= 0
  ? resolve(args[profileArg + 1])
  : join(homedir(), '.dsh', 'profiles', 'desktop')

/** The three product anchors, with the path each lands at inside the profile. */
const ARTIFACTS = [
  { name: 'lib/index.js', from: join(REPO, 'lib', 'index.js'), to: 'node_modules/dsh-s2s/lib/index.js' },
  { name: 'lib/client.js', from: join(REPO, 'lib', 'client.js'), to: 'node_modules/dsh-s2s/lib/client.js' },
  { name: 's2s-history-host.mjs', from: join(REPO, 'lib', 's2s-history-host.mjs'), to: 's2s-history-host.mjs' },
]

/**
 * Declarations that decide whether the deployed code may LOAD AT ALL.
 *
 * `package.json` is not a build artifact, but the host's version gate reads the
 * deployed copy's `peerDependencies` — not the repository's, and not the pin. A
 * deploy that ships the code but leaves an older manifest behind therefore looks
 * complete and is still refused at load with `incompatible-version`.
 *
 * Measured 2026-12-14: `lib/index.js` had been updated to the 0.3-compatible
 * build while the deployed manifest still declared `^0.1.0-rc.6 || ^0.2.0-rc.1`,
 * so the gate kept rejecting a plugin that had in fact been fixed.
 */
const DECLARATIONS = [
  { name: 'package.json', from: join(REPO, 'package.json'), to: 'node_modules/dsh-s2s/package.json' },
]

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')

function bundleHead() {
  const out = execFileSync('git', ['-C', REPO, 'log', '-1', '--format=%H', '--', ...BUNDLE_INPUTS], { encoding: 'utf8' })
  return out.trim()
}

function fail(message) {
  console.error('deploy-lib: ' + message)
  process.exit(1)
}

if (!existsSync(PROFILE)) fail('profile not found: ' + PROFILE)

const head = bundleHead()
console.log('repo     = ' + REPO)
console.log('profile  = ' + PROFILE)
console.log('bundle   = ' + head.slice(0, 8) + (dryRun ? '   (dry run)' : ''))
console.log('')

let changed = 0
for (const artifact of [...ARTIFACTS, ...DECLARATIONS]) {
  if (!existsSync(artifact.from)) fail('missing source file: ' + artifact.from)
  const target = join(PROFILE, artifact.to)
  if (!existsSync(target)) fail('missing deploy target: ' + target)
  const want = sha256(artifact.from)
  const have = sha256(target)
  const short = (hash) => hash.slice(0, 8).toUpperCase()
  if (want === have) {
    console.log(`  unchanged  ${artifact.name.padEnd(24)} ${short(want)} / ${statSync(target).size} B`)
    continue
  }
  console.log(`  update     ${artifact.name.padEnd(24)} ${short(have)} -> ${short(want)} / ${statSync(artifact.from).size} B`)
  if (!dryRun) {
    // ★ Unlink first. `copyFileSync` alone would write THROUGH the hardlink and
    // corrupt the pnpm store entry (see the header).
    rmSync(target, { force: true })
    copyFileSync(artifact.from, target)
    if (sha256(target) !== want) fail('copy verification failed for ' + artifact.name)
  }
  changed += 1
}

// Pin: both declaration sites must name the same sha as the artifacts.
function rewritePin(file, pattern) {
  const path = join(PROFILE, file)
  if (!existsSync(path)) return false
  const before = readFileSync(path, 'utf8')
  const after = before.replace(pattern, (_m, _prefix, sha) => sha === head ? _m : _m.replace(sha, head))
  if (before === after) return false
  if (!dryRun) writeFileSync(path, after)
  return true
}

const pinSites = [
  ['package.json', /("dsh-s2s":\s*"github:Xu3Zhen1\/dsh-s2s-view#)([0-9a-f]{40})/g],
  ['pnpm-workspace.yaml', /("dsh-s2s@https:\/\/codeload\.github\.com\/Xu3Zhen1\/dsh-s2s-view\/tar\.gz\/)([0-9a-f]{40})/g],
  ['pnpm-workspace.yaml', /("dsh-s2s@git\+ssh:\/\/git@github\.com\/Xu3Zhen1\/dsh-s2s-view\.git#)([0-9a-f]{40})/g],
]
let repinned = 0
for (const [file, pattern] of pinSites) {
  if (rewritePin(file, pattern)) {
    repinned += 1
    console.log(`  re-pin     ${file} -> ${head.slice(0, 8)}`)
  }
}

console.log('')
console.log(`artifacts changed: ${changed} | pin sites rewritten: ${repinned}`)
if (!dryRun) {
  try {
    execFileSync(process.execPath, [join(REPO, 'scripts', 'verify-pin.mjs')], { stdio: 'inherit' })
  } catch {
    fail('verify-pin failed — the profile pin does not match the bundle head')
  }
}