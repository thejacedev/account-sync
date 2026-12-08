// Runs the whole mod in a real Claude Code session on the computer this runs on: /sync-accounts against a made-up
// data folder, in a made-up home folder under the temp folder. Nothing outside that folder is read or written, and
// no login is needed. On Windows it does this once for each place the desktop app may keep its data.
//
//   node scripts/e2e.mjs
//
// Needs `claude` on the PATH.

import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const TOKEN = 'secret-token-cache'
const RUN_TIMEOUT_MS = 120_000
const BUSY = 'another session is syncing'
const STORE = 'AppData/Local/Packages/Claude_pzs8sxrjxfjjc/LocalCache/Roaming/Claude'
const CLASSIC = 'AppData/Roaming/Claude'
const MOVED = 'AppData/Local/Claude-Data/claude_pzs8sxrjxfjjc'

// Where the data folder sits under the home folder. `stale` is an old one beside it that no session lives in.
// `markers` are places the app moved its data out of, leaving one marker file in each.
const SCENARIOS = {
  linux: [{ name: 'the data folder under ~/.config', live: '.config/Claude' }],
  darwin: [{ name: 'the data folder under ~/Library', live: 'Library/Application Support/Claude' }],
  win32: [
    { name: 'the Store app folder', live: STORE },
    { name: 'the classic folder under %APPDATA%', live: CLASSIC },
    { name: 'an old Store folder beside the live classic one', live: CLASSIC, stale: STORE },
    { name: 'the moved Claude-Data folder, with markers left in the old places', live: MOVED, markers: [STORE, CLASSIC] },
  ],
}

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const isWin = process.platform === 'win32'
const sleep = ms => new Promise(done => setTimeout(done, ms))

// config.json as the desktop app writes it: one field to a line, indented with a tab.
const CONFIG = `{\n\t"oauth:tokenCache": "${TOKEN}",\n\t"lastKnownAccountUuid": "${A}",\n\t"locale": "en-US"\n}\n`
const PRESETS = JSON.stringify({
  byAccount: { [A]: { presets: [{ id: 'env-a', name: 'proj', target: { kind: 'local', cwd: '/proj' } }] }, [B]: { presets: [] } },
})
const record = fields => JSON.stringify({ createdAt: 1, lastActivityAt: 1, ...fields })
const activeRecord = cliSessionId => record({ sessionId: 'local_a1', cliSessionId, title: 'Active work', lastActivityAt: 100 })

const put = (path, text) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}
const text = path => (existsSync(path) ? readFileSync(path, 'utf8') : undefined)
const json = path => JSON.parse(text(path) ?? 'null')

// Every file and folder under a folder, by path from it.
const tree = (dir, prefix = '') =>
  !existsSync(dir)
    ? []
    : readdirSync(dir, { withFileTypes: true })
        .sort((one, other) => (one.name < other.name ? -1 : 1))
        .flatMap(entry =>
          entry.isDirectory() ? [`${prefix}${entry.name}/`, ...tree(join(dir, entry.name), `${prefix}${entry.name}/`)] : [`${prefix}${entry.name}`],
        )

// The same with each file's content, as one text: equal before and after a run means nothing in it changed.
const snapshot = (dir, isCounted = () => true) =>
  JSON.stringify(
    tree(dir)
      .filter(isCounted)
      .map(path => (path.endsWith('/') ? [path] : [path, readFileSync(join(dir, path), 'utf8')])),
  )

// Two accounts that have both used the Code tab. A is signed in and holds the session this run is.
const writeDataFolder = (root, cliSessionId) => {
  const a = `${root}/claude-code-sessions/${A}/org-a`
  const b = `${root}/claude-code-sessions/${B}/org-b`
  put(`${root}/config.json`, CONFIG)
  put(`${root}/ccd-session-presets.json`, PRESETS)
  put(`${a}/local_a1.json`, activeRecord(cliSessionId))
  put(`${a}/local_a2.json`, record({ sessionId: 'local_a2', title: 'Old work', isArchived: true }))
  put(`${a}/archived-sessions.idx`, JSON.stringify({ v: 1, archived: ['local_a2'] }))
  put(`${a}/backlog/tasks.json`, JSON.stringify({ version: 1, items: [{ id: 'todo_1', title: 'Later' }] }))
  put(`${b}/local_b1.json`, record({ sessionId: 'local_b1', cliSessionId: 'cli-b', title: 'B work', lastActivityAt: 50 }))
  put(`${b}/archived-sessions.idx`, JSON.stringify({ v: 1, archived: [] }))
}

// The child sees only the made-up home: its own Claude settings, logins and plugin folders are left out, so the
// mod loads once, from this repository, and can find no real data folder.
const childEnv = home => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(CLAUDE|ANTHROPIC)/i.test(name) || name === 'CLAUDE_CODE_GIT_BASH_PATH'),
  )
  env.HOME = home
  if (isWin) {
    env.USERPROFILE = home
    env.APPDATA = join(home, 'AppData', 'Roaming')
    env.LOCALAPPDATA = join(home, 'AppData', 'Local')
  }

  return env
}

// One headless session. The prompt goes in on standard input, so nothing about it needs quoting. A session id can
// be used once, so each run gets a new one and the signed-in account's record is rewritten to belong to it.
const runClaude = (scenario, args) => {
  const id = randomUUID()
  writeFileSync(scenario.activeRecord, activeRecord(id))
  const options = {
    cwd: scenario.project,
    env: scenario.env,
    input: `/sync-accounts ${args}`.trim(),
    encoding: 'utf8',
    timeout: RUN_TIMEOUT_MS,
    windowsHide: true,
  }
  // npm installs claude as a .cmd file on Windows, which only a shell can start.
  const done = isWin
    ? spawnSync(`claude -p --session-id ${id} --plugin-dir "${repo}"`, { ...options, shell: true })
    : spawnSync('claude', ['-p', '--session-id', id, '--plugin-dir', repo], options)

  return { args, exitCode: done.status, stdout: done.stdout ?? '', stderr: done.stderr ?? '', error: done.error?.message }
}

// The mod also syncs by itself a few seconds into a session, so a run can find the lock taken by its own session,
// and a session that ends mid-sync can leave the lock behind. Neither is what this checks: wait, clear, try again.
const sync = async (scenario, args = '') => {
  for (let attempt = 1; ; attempt += 1) {
    const run = runClaude(scenario, args)
    scenario.runs.push(run)
    if (existsSync(scenario.lock)) {
      console.log(`        note: a lock folder was left after the session ended, removing it`)
      rmSync(scenario.lock, { recursive: true, force: true })
    }
    if (!run.stdout.includes(BUSY) || attempt === 5) return run
    await sleep(3_000)
  }
}

const failures = []

const runScenario = async ({ name, live, stale, markers = [] }) => {
  const base = mkdtempSync(join(tmpdir(), 'account-sync-e2e-'))
  // A space in the home folder, as in "C:\Users\First Last".
  const home = join(base, 'home dir')
  const root = `${home.replaceAll('\\', '/')}/${live}`
  const staleRoot = stale && `${home.replaceAll('\\', '/')}/${stale}`
  const stateDir = join(home, '.claude', 'account-sync')
  const a = `${root}/claude-code-sessions/${A}/org-a`
  const b = `${root}/claude-code-sessions/${B}/org-b`
  const scenario = {
    project: join(base, 'project'),
    env: childEnv(home),
    activeRecord: `${a}/local_a1.json`,
    lock: join(stateDir, 'lock'),
    runs: [],
  }
  const failed = []
  const check = (label, isOk, detail = '') => {
    console.log(`${isOk ? ' ok ' : 'FAIL'}  ${label}${isOk || !detail ? '' : `\n        ${detail}`}`)
    if (!isOk) failed.push(label)
  }
  const leftovers = () => tree(home).filter(path => path.includes('.account-sync-') && path.endsWith('.tmp'))
  // Everything needed to tell from one CI log what went wrong.
  const report = () => {
    console.log(`\n--- ${name}: what each session said ---`)
    scenario.runs.forEach(run => {
      console.log(`/sync-accounts ${run.args} (exit ${run.exitCode}${run.error ? `, ${run.error}` : ''})`)
      console.log(`${run.stdout.trim()}${run.stderr.trim() ? `\nstderr: ${run.stderr.trim()}` : ''}\n`)
    })
    console.log(`--- last report in state.json ---\n${JSON.stringify(json(join(stateDir, 'state.json'))?.lastReport, null, 2)}`)
    console.log(`--- files under the made-up home ---\n${tree(home).filter(path => !path.includes('/projects/')).slice(0, 150).join('\n')}`)
  }

  console.log(`\n${name}`)
  mkdirSync(scenario.project, { recursive: true })
  // Windows always has both of these, whichever one the app keeps its data in.
  if (isWin) [scenario.env.APPDATA, scenario.env.LOCALAPPDATA].forEach(dir => mkdirSync(dir, { recursive: true }))
  writeDataFolder(root, 'not-yet')
  if (staleRoot) writeDataFolder(staleRoot, 'cli-long-gone')
  markers.forEach(place => put(`${home.replaceAll('\\', '/')}/${place}/.user-data-left`, ''))
  const staleBefore = staleRoot && snapshot(staleRoot)
  // This script rewrites the record of the session in use before each run and deletes one session further down,
  // so the signed-in account's folder is compared without those two files.
  const untouchedByThisScript = path => path !== 'local_a1.json' && path !== 'local_a2.json'
  const aBefore = snapshot(a, untouchedByThisScript)

  try {
    const first = await sync(scenario)
    const said = first.stdout.trim().split('\n')[0] ?? ''
    // The mod's answer starts a line with its name. The bare name proves nothing: it is in this folder's path too.
    const isAnswered = /^account-sync: /m.test(first.stdout)
    check('Claude Code ran the /sync-accounts command', isAnswered, first.error ?? `exit ${first.exitCode}: ${said}`)
    if (!isAnswered) return
    const isSynced = first.stdout.includes('Account sync ran.')
    check('the sync ran, with the signed-in account found', isSynced && first.stdout.includes('Active account: aaaaaaaa'), said)
    // Without a sync the mod's own message above is the finding, and the checks below would only repeat it.
    if (!isSynced) return
    if (!existsSync(join(stateDir, 'state.json'))) {
      // It synced, yet kept no state under the made-up home: it worked somewhere else. Nothing more is run.
      check('the mod stayed inside the made-up home folder', false, said)
      report()
      process.exit(2)
    }
    check('the session was copied to the other account', json(`${b}/local_a1.json`)?.title === 'Active work')
    check('an archived session was copied, and is archived there too', json(`${b}/local_a2.json`)?.title === 'Old work' && json(`${b}/archived-sessions.idx`)?.archived?.includes('local_a2') === true)
    check('the backlog item was added', json(`${b}/backlog/tasks.json`)?.items?.[0]?.id === 'todo_1')
    check('the project was added, after a backup of the projects file', json(`${root}/ccd-session-presets.json`)?.byAccount?.[B]?.presets?.length === 1 && text(`${root}/ccd-session-presets.json.account-sync.bak`) === PRESETS)
    check('config.json was not changed', text(`${root}/config.json`) === CONFIG)
    check('no temp file was left behind', leftovers().length === 0, leftovers().join(', '))

    // Deleting a session in the account it started in takes the copy away.
    rmSync(`${a}/local_a2.json`)
    const second = await sync(scenario)
    check('a second sync ran', second.stdout.includes('Account sync ran.'), second.stdout.trim().split('\n')[0])
    check('the copy of a deleted session was removed', !existsSync(`${b}/local_a2.json`) && json(`${b}/archived-sessions.idx`)?.archived?.includes('local_a2') === false)
    check('the other copy and the other account\'s own session are still there', existsSync(`${b}/local_a1.json`) && existsSync(`${b}/local_b1.json`))
    check('no temp file was left behind', leftovers().length === 0, leftovers().join(', '))

    check('the signed-in account\'s folder was never written', snapshot(a, untouchedByThisScript) === aBefore, tree(a).join(', '))
    if (staleRoot) check('the old data folder was left exactly as it was', snapshot(staleRoot) === staleBefore)

    const status = await sync(scenario, 'status')
    check('status reports the last run', status.stdout.includes('Last run '), status.stdout.trim().split('\n')[0])
    const dry = await sync(scenario, 'dry')
    check('a dry run says it wrote nothing', dry.stdout.includes('Dry run, nothing was written.'), dry.stdout.trim().split('\n')[0])
  } catch (error) {
    check('ran to the end', false, error.stack)
  } finally {
    if (failed.length > 0) report()
    failures.push(...failed.map(label => `${name}: ${label}`))
    rmSync(base, { recursive: true, force: true })
  }
}

const version = spawnSync('claude --version', { shell: true, encoding: 'utf8' })
console.log(`${process.platform}, Node ${process.version}, Claude Code ${version.stdout?.trim() || `not found (${version.stderr?.trim()})`}`)
if (version.status !== 0) process.exit(1)

for (const scenario of SCENARIOS[process.platform] ?? SCENARIOS.linux) await runScenario(scenario)

console.log(failures.length === 0 ? '\nThe mod works end to end here.' : `\n${failures.length} failed:\n${failures.map(line => `  ${line}`).join('\n')}`)
process.exit(failures.length === 0 ? 0 : 1)
