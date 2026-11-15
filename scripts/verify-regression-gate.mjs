/**
 * G2 as a criterion that can actually fail, instead of a number in a document.
 *
 * WHY THIS EXISTS
 * ---------------
 * G2 used to read "pnpm test → never below 125". The suite is now 616 cases in
 * 56 files, so deleting 491 of them still passed the gate: the threshold had
 * been left behind by four rounds of growth, and a stale threshold is
 * indistinguishable from a passing run. That is the exact failure mode G10 was
 * written for ("a criterion must be able to be false for the right thing") —
 * arriving inside the gate table itself.
 *
 * What a per-file baseline buys that a global total does not: deleting an
 * entire spec file leaves the total unchanged if you simultaneously add cases
 * elsewhere, but it cannot leave that file's own count unchanged.
 *
 * WHAT THIS DOES NOT PROVE  (read before trusting a green line)
 * ------------------------------------------------------------
 * ① It does not prove the cases still assert anything. A spec file that keeps
 *    7 cases but has its assertions emptied still passes. Only mutation testing
 *    (inject a known regression, confirm the suite goes red) covers that, and
 *    it is not automatable here.
 * ② It does not cover files that were never in the baseline. A brand-new spec
 *    file is reported as unexpected and fails, so it cannot silently sign up
 *    at "0 tests".
 * ③ The baseline is DATA, and data can be regenerated to make a red gate green.
 *    `--write-baseline` exists for that — it is meant for "I added cases on
 *    purpose", and every use of it shows up in the diff of this JSON file.
 *
 * USAGE
 *   node scripts/verify-regression-gate.mjs                 # check (G2)
 *   node scripts/verify-regression-gate.mjs --write-baseline  # record current run
 *
 * Exit codes: 0 = at or above baseline everywhere, 1 = below / new / missing,
 * 2 = the test run itself failed or produced no report.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const baselinePath = join(root, 'tests', '.baseline-g2.json')
const writeBaseline = process.argv.includes('--write-baseline')

/** Run the suite with the JSON reporter and return { files, total }. */
function runSuite () {
  const dir = mkdtempSync(join(tmpdir(), 'g2-'))
  const out = join(dir, 'report.json')
  try {
    try {
      execFileSync(
        process.execPath,
        ['node_modules/vitest/vitest.mjs', 'run', '--reporter=json', `--outputFile=${out}`],
        { cwd: root, stdio: 'inherit' },
      )
    } catch {
      // A non-zero exit is handled below by looking at the report: vitest exits
      // non-zero both for "tests failed" and for "config failed to load", and
      // the two need different responses. Never infer from the exit code alone.
    }
    if (!existsSync(out)) {
      console.error('G2: vitest produced no JSON report.')
      console.error('  Either the run died before the first test (see stderr above), or the')
      console.error('  reporter was not accepted. This is NOT a regression verdict.')
      return null
    }
    const raw = readFileSync(out, 'utf8')
    let report
    try {
      report = JSON.parse(raw)
    } catch {
      console.error('G2: the JSON report is unparseable — treat as no evidence, not as a pass.')
      return null
    }
    const files = {}
    for (const r of report.testResults ?? []) {
      const rel = relative(root, r.name).split(sep).join('/')
      files[rel] = (r.assertionResults ?? []).length
    }
    const total = Object.values(files).reduce((a, b) => a + b, 0)
    if (report.success === false || (report.numFailedTests ?? 0) > 0) {
      console.error('G2: the suite itself FAILED — the baseline comparison below is not a verdict.')
      console.error(`  numFailedTests=${report.numFailedTests} numFailedTestSuites=${report.numFailedTestSuites}`)
      return { failed: true, files, total }
    }
    return { failed: false, files, total }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Compare two maps; returns the list of problems (empty means green). */
export function compare (baseline, current) {
  const problems = []
  for (const [file, want] of Object.entries(baseline.files ?? {})) {
    const got = current[file]
    if (got === undefined) {
      problems.push({ kind: 'file-missing', file, want })
      continue
    }
    if (got < want) problems.push({ kind: 'tests-lost', file, want, got })
  }
  for (const file of Object.keys(current)) {
    if (!(file in (baseline.files ?? {}))) {
      problems.push({ kind: 'file-unexpected', file, got: current[file] })
    }
  }
  return problems
}

const result = runSuite()
if (result === null) {
  process.exit(2)
}
if (result.failed) {
  process.exit(2)
}

if (writeBaseline) {
  const next = {
    _comment: 'G2 regression baseline: per spec file, the number of test cases. Only ever add. '
      + 'Regenerate with: node scripts/verify-regression-gate.mjs --write-baseline',
    files: Object.fromEntries(Object.keys(result.files).sort().map(k => [k, result.files[k]])),
    total: result.total,
  }
  // Write next to the target, then rename: a half-written baseline is worse than
  // no baseline, because every file it does not mention reads as "unexpected".
  const tmp = baselinePath + '.tmp'
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n')
  renameSync(tmp, baselinePath)
  console.log(`G2: baseline written — ${Object.keys(next.files).length} files, ${next.total} tests`)
  process.exit(0)
}

if (!existsSync(baselinePath)) {
  console.error(`G2: no baseline at ${relative(root, baselinePath)} — nothing to compare against.`)
  console.error('  Run with --write-baseline once, and commit the resulting file.')
  process.exit(2)
}

const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
const problems = compare(baseline, result.files)

if (problems.length === 0) {
  console.log(
    `G2: ok — ${result.total} tests in ${Object.keys(result.files).length} files`
    + ` (baseline ${baseline.total} in ${Object.keys(baseline.files ?? {}).length}; nothing lost)`,
  )
  process.exit(0)
}

console.error('G2: the suite SHRANK relative to the baseline:')
for (const p of problems) {
  if (p.kind === 'tests-lost') console.error(`  - ${p.file}: ${p.got} tests, baseline ${p.want}`)
  if (p.kind === 'file-missing') console.error(`  - ${p.file}: ABSENT (baseline ${p.want} tests)`)
  if (p.kind === 'file-unexpected') console.error(`  - ${p.file}: new file with ${p.got} tests — add it deliberately via --write-baseline`)
}
console.error('\nIf the loss is intentional, say so in the commit message and run:')
console.error('  node scripts/verify-regression-gate.mjs --write-baseline')
process.exit(1)
