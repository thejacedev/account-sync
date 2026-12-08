import type { EngineInterface, Register } from 'claude-code'

import { describeReport, readLastReport, summarizeReport, syncAccounts, type Io, type SyncReport } from './sync'

const START_DELAY_MS = 5_000
const TURN_DELAY_MS = 1_000
const MIN_AUTO_GAP_MS = 60_000
const STALE_LOCK_MS = 120_000
const DESKTOP_DIRS = ['.config/Claude', 'Library/Application Support/Claude']

// Writes land in a dot-named temp file first, then mv swaps it in whole.
const makeIo = ($: EngineInterface): Io => ({
  list: path =>
    $.fs.list(path).then(
      entries => entries.map(({ name, kind, mtimeMs }) => ({ name, kind, mtimeMs })),
      () => undefined,
    ),
  read: path => $.fs.read(path).then(text => String(text), () => undefined),
  write: async (path, text) => {
    const cut = path.lastIndexOf('/')
    const temp = `${path.slice(0, cut)}/.account-sync-${path.slice(cut + 1)}.tmp`
    await $.fs.write(temp, text)
    const moved = await $.process.run(['mv', '-f', temp, path])
    if (moved.exitCode !== 0) throw new Error(`could not replace ${path}: ${moved.stderr.trim()}`)
  },
  remove: async path => {
    await $.process.run(['rm', '-f', path])
  },
})

const findPaths = async ($: EngineInterface) => {
  const home = await $.env.get('HOME')
  if (!home) return undefined
  for (const dir of DESKTOP_DIRS) {
    const root = `${home}/${dir}`
    if (await $.fs.exists(`${root}/claude-code-sessions`)) {
      return { root, statePath: `${home}/.claude/account-sync/state.json`, lockPath: `${home}/.claude/account-sync/lock` }
    }
  }

  return undefined
}

// grep prints only this one field, so the app's token cache in config.json never enters the plugin.
const readSignedInAccount = async ($: EngineInterface, root: string) => {
  const found = await $.process.run(['grep', '-o', '"lastKnownAccountUuid": *"[0-9a-f-]*"', `${root}/config.json`])

  return /"([0-9a-f-]{36})"$/.exec(found.stdout.trim())?.[1]
}

// mkdir is atomic, so only one session on the machine syncs at a time.
const takeLock = async ($: EngineInterface, lockPath: string) => {
  if ((await $.process.run(['mkdir', lockPath])).exitCode === 0) return true
  const lock = await $.fs.stat(lockPath).catch(() => undefined)
  if (lock && (await $.clock.now()) - lock.mtimeMs < STALE_LOCK_MS) return false
  await $.process.run(['rmdir', lockPath])

  return (await $.process.run(['mkdir', lockPath])).exitCode === 0
}

const runSync = async ($: EngineInterface, isDryRun: boolean): Promise<SyncReport | string> => {
  const paths = await findPaths($)
  if (!paths) return 'the Claude desktop app keeps no Code tab sessions on this computer'
  await $.process.run(['mkdir', '-p', paths.lockPath.slice(0, paths.lockPath.lastIndexOf('/'))])
  if (!(await takeLock($, paths.lockPath))) return 'another session is syncing right now, try again in a minute'
  try {
    return await syncAccounts(makeIo($), {
      root: paths.root,
      statePath: paths.statePath,
      signedInAccount: await readSignedInAccount($, paths.root),
      activeCliSessionId: await $.session.id(),
      isDryRun,
      now: await $.clock.now(),
    })
  } finally {
    await $.process.run(['rmdir', paths.lockPath])
  }
}

const describeStatus = async ($: EngineInterface) => {
  const paths = await findPaths($)
  const report = paths ? await readLastReport(makeIo($), paths.statePath) : undefined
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
