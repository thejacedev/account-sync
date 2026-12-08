import type { EngineInterface, Register } from 'claude-code'

import { findRoots, makeFiles, statePaths, type Env, type Files, type Host } from './platform'
import { describeReport, readLastReport, summarizeReport, syncAccounts, type Io, type SyncReport } from './sync'

const START_DELAY_MS = 5_000
const TURN_DELAY_MS = 1_000
const MIN_AUTO_GAP_MS = 60_000
const STALE_LOCK_MS = 120_000

// Windows names itself in OS and keeps its folders in variables of its own. Everywhere else HOME is enough.
const readEnv = async ($: EngineInterface): Promise<Env> => {
  const os = await $.env.get('OS')
  if (os !== 'Windows_NT') return { HOME: await $.env.get('HOME') }

  return {
    OS: os,
    USERPROFILE: await $.env.get('USERPROFILE'),
    APPDATA: await $.env.get('APPDATA'),
    LOCALAPPDATA: await $.env.get('LOCALAPPDATA'),
    SystemRoot: await $.env.get('SystemRoot'),
  }
}

const makeHost = ($: EngineInterface): Host => ({
  run: (argv, cwd) => (cwd === undefined ? $.process.run(argv) : $.process.run(argv, { cwd })),
  write: (path, text) => $.fs.write(path, text),
  exists: path => $.fs.exists(path).catch(() => false),
  list: path => $.fs.list(path).catch(() => undefined),
})

const makeIo = ($: EngineInterface, files: Files): Io => ({
  list: path =>
    $.fs.list(path).then(
      entries => entries.map(({ name, kind, mtimeMs }) => ({ name, kind, mtimeMs })),
      () => undefined,
    ),
  read: path => $.fs.read(path).then(text => String(text), () => undefined),
  write: files.replace,
  remove: files.remove,
})

// Making a folder is atomic, so only one session on the machine syncs at a time.
const takeLock = async ($: EngineInterface, files: Files, lockPath: string) => {
  if (await files.takeDir(lockPath)) return true
  const lock = await $.fs.stat(lockPath).catch(() => undefined)
  if (lock && (await $.clock.now()) - lock.mtimeMs < STALE_LOCK_MS) return false
  await files.dropDir(lockPath)

  return files.takeDir(lockPath)
}

// Windows can hold an old data folder beside the one the app uses now. A dry run writes nothing, so each folder can
// be asked whether this session is in it. With one folder there is nothing to ask.
const pickRoot = async (first: string, others: string[], probe: (root: string) => Promise<SyncReport>) => {
  if (others.length === 0) return first
  for (const root of [first, ...others]) {
    if ((await probe(root)).activeAccount) return root
  }

  return first
}

const runSync = async ($: EngineInterface, isDryRun: boolean): Promise<SyncReport | string> => {
  const env = await readEnv($)
  const host = makeHost($)
  const paths = statePaths(env)
  const [firstRoot, ...otherRoots] = await findRoots(host, env)
  if (!paths || firstRoot === undefined) return 'the Claude desktop app keeps no Code tab sessions on this computer'
  const files = makeFiles(host, env)
  await files.makeDirs(paths.stateDir)
  if (!(await takeLock($, files, paths.lockPath))) return 'another session is syncing right now, try again in a minute'
  try {
    const io = makeIo($, files)
    const session = { statePath: paths.statePath, activeCliSessionId: await $.session.id(), now: await $.clock.now() }
    const sync = async (root: string, isDry: boolean) =>
      syncAccounts(io, { ...session, root, signedInAccount: await files.readAccount(root), isDryRun: isDry })
    const root = await pickRoot(firstRoot, otherRoots, candidate => sync(candidate, true))

    return await sync(root, isDryRun)
  } finally {
    await files.dropDir(paths.lockPath)
  }
}

const describeStatus = async ($: EngineInterface) => {
  const env = await readEnv($)
  const paths = statePaths(env)
  const report = paths ? await readLastReport(makeIo($, makeFiles(makeHost($), env)), paths.statePath) : undefined
  if (!report) return 'account-sync has not run yet.'

  return `Last run ${new Date(report.ranAt).toLocaleString()}.\n${describeReport(report)}`
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

let lastAutoSyncAt = 0

const autoSync = async ($: EngineInterface) => {
  const now = await $.clock.now()
  if (now - lastAutoSyncAt < MIN_AUTO_GAP_MS) return
  lastAutoSyncAt = now
  try {
    const result = await runSync($, false)
    const summary = typeof result === 'string' ? undefined : summarizeReport(result)
    if (summary) $.ui.toast(summary)
  } catch (error) {
    $.ui.toast(`account-sync failed: ${errorText(error)}`)
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({
      name: 'sync-accounts',
      description: 'Copy Code tab sessions and projects to your other Claude accounts now',
      argumentHint: '[dry | status]',
    })
    $.clock.after(START_DELAY_MS, () => void autoSync($))

    return started
  })

  on('turn.complete', async ($, e, next) => {
    const completed = await next(e)
    $.clock.after(TURN_DELAY_MS, () => void autoSync($))

    return completed
  })

  on('command.run', { command: 'sync-accounts' }, async ($, e) => {
    const mode = e.args.trim().toLowerCase()
    if (mode === 'status') return { text: await describeStatus($) }
    try {
      const result = await runSync($, mode === 'dry')

      return { text: typeof result === 'string' ? `Nothing synced: ${result}.` : describeReport(result) }
    } catch (error) {
      return { text: `account-sync failed: ${errorText(error)}` }
    }
  })
}
