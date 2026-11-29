/**
 * Pin guard: the profile's three `dsh-s2s` pins must name the commit whose
 * sources would produce the bundle we deploy.
 *
 * WHY THIS EXISTS
 * ---------------
 * Fixed once on 2026-11-15; found stale again on 2026-11-28 — the pin still read
 * `1183eee` while HEAD was `e6021fc`. Nothing was red. `pnpm install` would
 * simply have rebuilt the OLD bundle, and every downstream anchor (artifact
 * hash, the three-line mount table, the byte anchors) stays self-consistent with
 * a bundle that silently dropped a whole batch of fixes. A full-green tree whose
 * behaviour is a week behind is the worst kind of failure to read.
 *
 * The diagnosis was not "somebody forgot": it recurs because updating the pin has
 * no owner. So the pin gets a criterion that can go red, instead of a habit.
 * Run it before `pnpm install` in the profile, and after any commit that can
 * change the bundle.
 *
 * WHAT "CURRENT" MEANS HERE — the one place this guard can be wrong
 * ----------------------------------------------------------------
 * The pins are compared against the newest commit that touched BUNDLE_INPUTS,
 * NOT against HEAD. A pin behind HEAD is only a defect if the commits in between
 * could change the built bundle; a docs/ or tests/ commit cannot, and a guard
 * that is red most of the time is a guard people learn to ignore. The distance
 * to HEAD is reported anyway, so "green but behind" stays visible rather than
 * implied.
 *
 * BUNDLE_INPUTS is a DECLARED ASSUMPTION about how the bundle is assembled
 * (`tsc` over src/ → tsdown → build-history-surface → verify-bundle). Change the
 * build chain and you must change this list, or the guard keeps answering a
 * question nobody asked. That limit is stated rather than hidden: this set is
 * the guard's weakest term.
 *
 * WHAT THIS DOES NOT PROVE
 * ------------------------
 * ① Not that the pinned sha is installable — only that the spec names the
 *    intended commit. An unreachable sha still reads green here.
 * ② Not that the deployed artifact came from that commit. That is the byte-anchor
 *    comparison (G6), a different check with a different failure mode.
 * ③ Not that the pin set is still three sites. If a site appears or disappears
 *    the guard reports "no verdict" (exit 2) instead of silently checking less:
 *    a deployment contract that shrinks is a change, not a pass.
 *
 * USAGE
 *   node scripts/verify-pin.mjs                  # check the live profile
 *   node scripts/verify-pin.mjs --profile <dir>  # check another profile
 *   node scripts/verify-pin.mjs --json           # machine-readable record (P2-4)
 *   node scripts/verify-pin.mjs --selftest       # prove the criteria can fail
 *
 * Exit codes: 0 = the three pins agree and equal the bundle head,
 *             1 = pins disagree with each other, or they agree on a stale commit,
 *             2 = no verdict (git unavailable, pin files missing/unparseable,
 *                 site count changed, dirty build inputs, selftest control failed).
 *
 * A real defect (1) is never masked by "no verdict": a dirty tree cannot make a
 * stale pin any less stale, because the pin-vs-commit comparison does not involve
 * the working tree at all. Dirty only turns what would have been GREEN into 2.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

/** Declared: the files whose content can change lib/index.js + lib/client.js bytes. */
const BUNDLE_INPUTS = ['src', 'cordis.patch.yml', 'tsconfig.json', 'scripts/build-history-surface.mjs']

/** Declared: the profile carries exactly this many dsh-s2s pin sites. */
const PIN_SITES_EXPECTED = 3

const DEP_SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
const SHA = /(?:#|\/tar\.gz\/)([0-9a-f]{40})\b/

function git (cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function tryGit (cwd, args) {
  try {
    return { ok: true, out: git(cwd, args) }
  } catch (e) {
    return { ok: false, out: '', err: (e.stderr || e.message || '').toString().trim() }
  }
}

/**
 * Collect every dsh-s2s pin site in a profile directory.
 * Returns { sites, problems } — problems are structural (unparseable), not verdicts.
 */
export function collectPins (profileDir) {
  const sites = []
  const problems = []

  const pkgPath = join(profileDir, 'package.json')
  if (!existsSync(pkgPath)) {
    problems.push(`missing ${pkgPath}`)
  } else {
    const raw = readFileSync(pkgPath, 'utf8')
    const lines = raw.split(/\r?\n/)
    let pkg
    try {
      pkg = JSON.parse(raw)
    } catch {
      problems.push(`unparseable ${pkgPath}`)
      pkg = null
    }
    for (const section of DEP_SECTIONS) {
      for (const [key, spec] of Object.entries(pkg?.[section] ?? {})) {
        if (key !== 'dsh-s2s' && !key.startsWith('dsh-s2s/')) continue
        if (typeof spec !== 'string') continue
        const m = SHA.exec(spec)
        const lineNo = lines.findIndex(l => l.includes(`"${key}"`) && (!m || l.includes(m[1]))) + 1
        sites.push({
          file: 'package.json',
          abs: pkgPath,
          line: lineNo || null,
          where: `${section}.${key}`,
          sha: m ? m[1] : null,
          raw: spec,
        })
      }
    }
  }

  const wsPath = join(profileDir, 'pnpm-workspace.yaml')
  if (!existsSync(wsPath)) {
    problems.push(`missing ${wsPath}`)
  } else {
    const lines = readFileSync(wsPath, 'utf8').split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (!line.includes('dsh-s2s@')) continue
      const m = SHA.exec(line)
      sites.push({
        file: 'pnpm-workspace.yaml',
        abs: wsPath,
        line: i + 1,
        where: 'allowBuilds key',
        sha: m ? m[1] : null,
        raw: line.trim(),
      })
    }
  }

  return { sites, problems }
}

/**
 * The verdict. Pure: takes directories, returns { code, findings, facts }.
 * findings carry a `level` so a caller can print everything and still exit on
 * the worst one.
 */
export function check ({ repo = root, profile }) {
  const findings = []
  const facts = {}

  // 1. git must answer, or there is no "current commit" to compare against.
  const isRepo = tryGit(repo, ['rev-parse', '--git-dir'])
  if (!isRepo.ok) {
    findings.push({ level: 2, msg: `not a git repository: ${repo}`, err: isRepo.err })
    return { code: 2, findings, facts }
  }
  const head = tryGit(repo, ['rev-parse', 'HEAD'])
  if (!head.ok || !/^[0-9a-f]{40}$/.test(head.out)) {
    findings.push({ level: 2, msg: `cannot resolve HEAD in ${repo}` })
    return { code: 2, findings, facts }
  }
  facts.head = head.out

  const bundleHead = tryGit(repo, ['log', '-1', '--format=%H', '--', ...BUNDLE_INPUTS])
  if (!bundleHead.ok || !/^[0-9a-f]{40}$/.test(bundleHead.out)) {
    findings.push({
      level: 2,
      msg: `no commit touches the declared bundle inputs (${BUNDLE_INPUTS.join(', ')})`,
      hint: 'either the pathspec is wrong or BUNDLE_INPUTS needs updating',
    })
    return { code: 2, findings, facts }
  }
  facts.bundleHead = bundleHead.out

  const behind = tryGit(repo, ['rev-list', '--count', `${bundleHead.out}..HEAD`])
  facts.commitsAfterBundleHead = behind.ok ? Number(behind.out) : null

  // 2. structural checks on the pin set.
  const { sites, problems } = collectPins(profile)
  facts.profile = profile
  facts.sites = sites.map(s => ({ file: s.file, line: s.line, where: s.where, sha: s.sha, sha16: s.sha?.slice(0, 8) ?? null }))

  for (const p of problems) findings.push({ level: 2, msg: p })

  if (sites.some(s => s.sha === null)) {
    for (const s of sites.filter(s => s.sha === null)) {
      findings.push({ level: 2, msg: `${s.file}:${s.line ?? '?'} names dsh-s2s but carries no 40-hex sha`, raw: s.raw })
    }
  }

  if (sites.length !== PIN_SITES_EXPECTED) {
    findings.push({
      level: 2,
      msg: `expected ${PIN_SITES_EXPECTED} pin sites, found ${sites.length}`,
      hint: 'a deployment contract that changed shape is a change, not a pass — re-check what pnpm install will read',
    })
  }

  // 3. source tree must be clean on the inputs, or "what install would build"
  //    is not any commit at all. This check comes after 2 so the site list is
  //    printed regardless of the tree state.
  const dirty = tryGit(repo, ['status', '--porcelain', '-uall', '--', ...BUNDLE_INPUTS])
  const dirtyFiles = dirty.ok ? dirty.out.split(/\r?\n/).filter(Boolean) : []
  if (dirtyFiles.length) {
    findings.push({
      level: 2,
      msg: `build inputs are dirty (${dirtyFiles.length} path(s)) — the tree builds something no commit describes`,
      files: dirtyFiles,
    })
  }

  // 4. the verdict itself. Red is decided from commits alone, so a dirty tree
  //    cannot hide a real defect; it can only stop a green from being asserted.
  const known = sites.filter(s => s.sha)
  const distinct = [...new Set(known.map(s => s.sha))]
  let red = false

  if (distinct.length > 1) {
    red = true
    findings.push({
      level: 1,
      msg: `the ${known.length} pin sites DISAGREE — a partial update is the worst case: which commit installs depends on which file pnpm reads first`,
    })
  }

  if (distinct.length === 1 && distinct[0] !== facts.bundleHead) {
    red = true
    findings.push({
      level: 1,
      msg: `pin is stale: sites name ${distinct[0].slice(0, 8)}, bundle head is ${facts.bundleHead.slice(0, 8)}`,
      hint: `bump all ${PIN_SITES_EXPECTED} sites to ${facts.bundleHead}`,
    })
  }

  if (red) return { code: 1, findings, facts }
  if (findings.some(f => f.level === 2)) return { code: 2, findings, facts }

  if (facts.commitsAfterBundleHead > 0) {
    findings.push({
      level: 0,
      msg: `HEAD is ${facts.commitsAfterBundleHead} commit(s) past the bundle head — they touch no bundle input, so no re-pin is needed (this is checked, not assumed)`,
    })
  }
  return { code: 0, findings, facts }
}

function render (result) {
  const { code, findings, facts } = result
  const label = code === 0 ? 'ok' : code === 1 ? 'STALE PIN' : 'NO VERDICT'
  console.log(`pin: ${label}`)
  if (facts.head) {
    console.log(`  HEAD        = ${facts.head.slice(0, 8)}  (${facts.head})`)
    console.log(`  bundle head = ${facts.bundleHead?.slice(0, 8) ?? '?'}  (${facts.bundleHead ?? '?'})`)
    console.log(`  profile     = ${facts.profile}`)
  }
  for (const s of facts.sites ?? []) {
    console.log(`  ${code === 0 ? '✓' : '·'} ${s.file}:${s.line ?? '?'}  ${s.sha16 ?? '(no sha)'}  ${s.where}`)
  }
  for (const f of findings) {
    const prefix = f.level === 0 ? '  note: ' : f.level === 1 ? '  ✗ ' : '  ! '
    console.error(`${prefix}${f.msg}`)
    if (f.hint) console.error(`      → ${f.hint}`)
    for (const file of f.files ?? []) console.error(`      ${file}`)
    if (f.err) console.error(`      ${f.err}`)
  }
}

function main () {
  const argv = process.argv.slice(2)
  if (argv.includes('--selftest')) return selftest()

  const idx = argv.indexOf('--profile')
  const profile = idx >= 0
    ? resolve(argv[idx + 1])
    : resolve(process.env.DSH_PROFILE_DIR
      ?? join(homedir(), '.dsh', 'profiles', process.env.DSH_PROFILE_NAME ?? 'desktop'))
  const idxRepo = argv.indexOf('--repo')
  const repo = idxRepo >= 0 ? resolve(argv[idxRepo + 1]) : root

  const result = check({ repo, profile })
  if (argv.includes('--json')) {
    console.log(JSON.stringify({
      verdict: result.code,
      checkedAt: new Date().toISOString(),
      expectedSites: PIN_SITES_EXPECTED,
      bundleInputs: BUNDLE_INPUTS,
      ...result,
    }, null, 2))
  } else {
    render(result)
  }
  process.exit(result.code)
}

/**
 * Negative controls, executed rather than described.
 * Each fixture asserts the exit code the criteria are supposed to produce; the
 * suite passes only when every control produced its expected code, so "all
 * green" here cannot mean "nothing was exercised".
 *
 * Limit: this exercises check(), not argv parsing. The CLI path is covered by
 * the normal run (which prints the same verdict).
 */
function selftest () {
  const dir = mkdtempSync(join(tmpdir(), 'pin-'))
  const mk = (name) => { const p = join(dir, name); mkdirSync(p, { recursive: true }); return p }
  const stage = (repoDir, files = {}) => {
    for (const [rel, body] of Object.entries(files)) {
      const p = join(repoDir, rel)
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, body)
    }
    git(repoDir, ['add', '-A'])
  }
  const commit = (repoDir, msg = 'fixture') => {
    git(repoDir, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', msg])
    return git(repoDir, ['rev-parse', 'HEAD'])
  }
  const commitIn = (repoDir, files) => {
    git(repoDir, ['init', '-q'])
    stage(repoDir, files)
    return commit(repoDir)
  }
  const profileAt = (name, shas) => {
    const p = mk(name)
    writeFileSync(join(p, 'package.json'), JSON.stringify({
      dependencies: {
        'dsh-s2s': `github:Xu3Zhen1/dsh-s2s-view#${shas[0]}`,
        // a decoy: must NOT be counted as a pin site
        'other-pkg': `github:x/y#${'0'.repeat(40)}`,
      },
    }, null, 2))
    writeFileSync(join(p, 'pnpm-workspace.yaml'), [
      'allowBuilds:',
      ...shas.slice(1).map(s => `  "dsh-s2s@git+ssh://git@github.com/Xu3Zhen1/dsh-s2s-view.git#${s}": true`),
      '',
    ].join('\n'))
    return p
  }
  const OTHER = '1'.repeat(40)

  try {
    const repoOk = mk('repo-ok')
    const good = commitIn(repoOk, { 'src/probe.ts': 'export const probe = 1\n' })
    // Its own commit sha, not `good`: two freshly initialised repos produce
    // different commits, and reusing `good` here would make the "dirty" control
    // fail for the wrong reason (stale pin) — the control has to isolate one cause.
    const repoDirty = mk('repo-dirty')
    const dirtyGood = commitIn(repoDirty, { 'src/probe.ts': 'export const probe = 1\n' })
    writeFileSync(join(repoDirty, 'src', 'probe.ts'), 'export const probe = 2\n')

    // HEAD moves past the bundle head with a commit that cannot change the
    // bundle. This control exists to keep the "compare to bundle head, not HEAD"
    // decision from being an untested belief: if the pathspec leaked, this case
    // would read red and the guard would be red most of the time.
    const repoAhead = mk('repo-ahead')
    const aheadGood = commitIn(repoAhead, { 'src/probe.ts': 'export const probe = 1\n' })
    stage(repoAhead, { 'tests/probe.spec.ts': '// no bundle impact\n' })
    commit(repoAhead, 'tests only')

    const controls = [
      ['all three agree with bundle head', 0, () => check({ repo: repoOk, profile: profileAt('p-ok', [good, good, good]) })],
      ['sites disagree with each other', 1, () => check({ repo: repoOk, profile: profileAt('p-split', [good, good, OTHER]) })],
      ['sites agree but on a stale commit', 1, () => check({ repo: repoOk, profile: profileAt('p-stale', [OTHER, OTHER, OTHER]) })],
      ['site count changed (2 instead of 3)', 2, () => check({ repo: repoOk, profile: profileAt('p-two', [good, good]) })],
      ['build inputs dirty', 2, () => check({ repo: repoDirty, profile: profileAt('p-dirty', [dirtyGood, dirtyGood, dirtyGood]) })],
      ['HEAD past bundle head, non-bundle commit only', 0, () => check({ repo: repoAhead, profile: profileAt('p-ahead', [aheadGood, aheadGood, aheadGood]) })],
      ['not a git repository', 2, () => check({ repo: mk('not-a-repo'), profile: profileAt('p-nogit', [good, good, good]) })],
    ]

    let failed = 0
    console.log('pin selftest — every control must produce its expected code\n')
    for (const [name, want, run] of controls) {
      let got
      try {
        got = run().code
      } catch (e) {
        got = `THREW: ${e.message}`
      }
      const ok = got === want
      if (!ok) failed++
      console.log(`  ${ok ? 'PASS' : 'FAIL'}  want=${want} got=${got}  ${name}`)
    }
    console.log('')
    if (failed) {
      console.error(`pin selftest: ${failed} of ${controls.length} control(s) misbehaved — the criteria above cannot be trusted`)
      process.exit(2)
    }
    console.log(`pin selftest: ok — ${controls.length} controls, each produced its expected code`)
    process.exit(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) main()