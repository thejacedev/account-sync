import { expect, test } from 'claude-code/testing'

import { GREP_PATTERN, machine, posixShell, windowsShell, windowsShellWithoutRename, type Command } from './machine'

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const TOKEN = 'secret-token-cache'

const record = (fields: Record<string, unknown>) => JSON.stringify({ createdAt: 1, lastActivityAt: 1, ...fields })

// config.json as the desktop app writes it: one field to a line, indented with a tab.
const config = `{\n\t"oauth:tokenCache": "${TOKEN}",\n\t"lastKnownAccountUuid": "${A}",\n\t"locale": "en-US"\n}\n`

// A data folder where account A is signed in. `cliSessionId` is the session A's one record belongs to.
const dataFolder = (root: string, cliSessionId = 'cli-a') => ({
  [`${root}/config.json`]: config,
  [`${root}/claude-code-sessions/${A}/org-a/local_a1.json`]: record({
    sessionId: 'local_a1',
    cliSessionId,
    title: 'Active work',
    lastActivityAt: 100,
  }),
  [`${root}/claude-code-sessions/${B}/org-b/local_b1.json`]: record({
    sessionId: 'local_b1',
    cliSessionId: 'cli-b',
    title: 'B work',
    lastActivityAt: 50,
  }),
})

// /sync-accounts as the prompt box sends it.
const slash = (args = '') => ({
  command: 'sync-accounts',
  args,
  origin: { kind: 'composer' as const },
  presentation: { isFullscreen: false, columns: 80 },
})

const copyIn = (root: string) => `${root}/claude-code-sessions/${B}/org-b/local_a1.json`

// One line per command: the working folder, when there is one, then the words.
const shown = (commands: Command[]) => commands.map(({ argv, cwd }) => (cwd ? `${cwd}> ` : '') + argv.join(' '))

const HOME = '/home/jace'
const LINUX_ROOT = `${HOME}/.config/Claude`
const LINUX_STATE = `${HOME}/.claude/account-sync`
const LINUX_B = `${LINUX_ROOT}/claude-code-sessions/${B}/org-b`

const linux = (files: Record<string, string>) => ({ env: { HOME }, home: HOME, files, cliSessionId: 'cli-a', shell: posixShell })

const PROFILE = 'C:/Users/Jace Dev'
const STORE_ROOT = `${PROFILE}/AppData/Local/Packages/Claude_pzs8sxrjxfjjc/LocalCache/Roaming/Claude`
const CLASSIC_ROOT = `${PROFILE}/AppData/Roaming/Claude`
const MOVED_ROOT = `${PROFILE}/AppData/Local/Claude-Data/claude_pzs8sxrjxfjjc`
const WINDOWS_STATE = `${PROFILE}/.claude/account-sync`
const CMD = 'C:\\Windows\\System32\\cmd.exe /d /c'
const FINDSTR = 'C:\\Windows\\System32\\findstr.exe /c:lastKnownAccountUuid config.json'
const backslashed = (path: string) => path.replaceAll('/', '\\')

// Windows as Git Bash leaves it: HOME is set too, in a form no Windows program can use.
const WINDOWS_ENV = {
  OS: 'Windows_NT',
  HOME: '/c/Users/Jace Dev',
  USERPROFILE: backslashed(PROFILE),
  APPDATA: backslashed(`${PROFILE}/AppData/Roaming`),
  LOCALAPPDATA: backslashed(`${PROFILE}/AppData/Local`),
  SystemRoot: 'C:\\Windows',
}

const windows = (files: Record<string, string>) => ({
  env: WINDOWS_ENV,
  home: PROFILE,
  files: { [`${PROFILE}/.claude/settings.json`]: '{}', ...files },
  cliSessionId: 'cli-a',
  shell: windowsShell,
})

test('on Linux the sync runs the same commands it always has', async ($, on) => {
  const pc = machine(on, linux(dataFolder(LINUX_ROOT)))
  const { text } = await $.command.run(slash())

  expect(text).toContain('Account sync ran.')
  expect(pc.json(copyIn(LINUX_ROOT)).title).toBe('Active work')
  expect(shown(pc.commands)).toEqual([
    `mkdir -p ${LINUX_STATE}`,
    `mkdir ${LINUX_STATE}/lock`,
    `grep -o ${GREP_PATTERN} ${LINUX_ROOT}/config.json`,
    `mv -f ${LINUX_B}/.account-sync-local_a1.json.tmp ${LINUX_B}/local_a1.json`,
    `mv -f ${LINUX_STATE}/.account-sync-state.json.tmp ${LINUX_STATE}/state.json`,
    `rmdir ${LINUX_STATE}/lock`,
  ])
})

test('on Windows the sync runs through cmd.exe, in the Store app folder', async ($, on) => {
  const pc = machine(on, windows(dataFolder(STORE_ROOT)))
  const { text } = await $.command.run(slash())
  const storeB = backslashed(`${STORE_ROOT}/claude-code-sessions/${B}/org-b`)
  const state = backslashed(WINDOWS_STATE)

  expect(text).toContain('Account sync ran.')
  expect(pc.json(copyIn(STORE_ROOT)).title).toBe('Active work')
  expect(shown(pc.commands)).toEqual([
    `${backslashed(PROFILE)}\\.claude> ${CMD} mkdir account-sync`,
    `${state}> ${CMD} mkdir lock`,
    `${backslashed(STORE_ROOT)}> ${FINDSTR}`,
    `${storeB}> ${CMD} move /y .account-sync-local_a1.json.tmp local_a1.json`,
    `${state}> ${CMD} move /y .account-sync-state.json.tmp state.json`,
    `${state}> ${CMD} rmdir lock`,
  ])
  expect(pc.disk.hasDir(`${WINDOWS_STATE}/lock`)).toBe(false)
  expect([...pc.disk.files.keys()].filter(path => path.endsWith('.tmp'))).toEqual([])
})

test('on Windows a full sync writes projects, archive state and backlog, and deletes a copy it made', async ($, on) => {
  const a = `${STORE_ROOT}/claude-code-sessions/${A}/org-a`
  const b = `${STORE_ROOT}/claude-code-sessions/${B}/org-b`
  const presets = `${STORE_ROOT}/ccd-session-presets.json`
  const project = { id: 'env-a', name: 'proj', target: { kind: 'local', cwd: 'C:\\Users\\Jace Dev\\proj' } }
  const presetsText = JSON.stringify({ byAccount: { [A]: { presets: [project] }, [B]: { presets: [] } } })
  const pc = machine(
    on,
    windows({
      ...dataFolder(STORE_ROOT),
      [`${a}/local_a2.json`]: record({ sessionId: 'local_a2', title: 'Old work', isArchived: true }),
      [`${a}/archived-sessions.idx`]: JSON.stringify({ v: 1, archived: ['local_a2'] }),
      [`${a}/backlog/tasks.json`]: JSON.stringify({ version: 1, items: [{ id: 'todo_1', title: 'Later' }] }),
      [`${b}/archived-sessions.idx`]: JSON.stringify({ v: 1, archived: [] }),
      [presets]: presetsText,
    }),
  )
  await $.command.run(slash())

  expect(pc.json(`${b}/local_a2.json`).title).toBe('Old work')
  expect(pc.json(`${b}/archived-sessions.idx`).archived).toEqual(['local_a2'])
  expect(pc.json(`${b}/backlog/tasks.json`).items).toHaveLength(1)
  expect(pc.json(presets).byAccount[B].presets).toHaveLength(1)
  expect(pc.text(`${presets}.account-sync.bak`)).toBe(presetsText)
  expect(pc.written.filter(path => path.startsWith(a))).toEqual([])

  pc.disk.files.delete(`${a}/local_a2.json`)
  await $.command.run(slash())

  expect(pc.disk.files.has(`${b}/local_a2.json`)).toBe(false)
  expect(shown(pc.commands)).toContain(`${backslashed(b)}> ${CMD} del /f /q local_a2.json`)
  expect(pc.json(`${b}/archived-sessions.idx`).archived).toEqual([])
  expect([...pc.disk.files.keys()].filter(path => path.endsWith('.tmp'))).toEqual([])
  // Every name that reached cmd.exe, so a new kind of file shows up here before it shows up on a Windows machine.
  const names = new Set(pc.commands.filter(({ argv }) => argv[3] === 'move').map(({ argv }) => argv[6]))
  expect([...names].sort()).toEqual([
    'archived-sessions.idx',
    'ccd-session-presets.json',
    'ccd-session-presets.json.account-sync.bak',
    'local_a1.json',
    'local_a2.json',
    'state.json',
    'tasks.json',
  ])
})

test('on Windows the classic installer folder under %APPDATA% works too', async ($, on) => {
  const pc = machine(on, windows(dataFolder(CLASSIC_ROOT)))
  const { text } = await $.command.run(slash())

  expect(text).toContain('Account sync ran.')
  expect(pc.json(copyIn(CLASSIC_ROOT)).title).toBe('Active work')
})

test('on Windows the moved Claude-Data folder is synced by copying, where cmd.exe cannot rename', async ($, on) => {
  // Newer builds keep the data here and leave only a marker file in the two older places.
  const markers = { [`${STORE_ROOT}/.user-data-left`]: '', [`${CLASSIC_ROOT}/.user-data-left`]: '' }
  const pc = machine(on, { ...windows({ ...dataFolder(MOVED_ROOT), ...markers }), shell: windowsShellWithoutRename(MOVED_ROOT) })
  const { text } = await $.command.run(slash())
  const movedB = backslashed(`${MOVED_ROOT}/claude-code-sessions/${B}/org-b`)
  const state = backslashed(WINDOWS_STATE)

  expect(text).toContain('Account sync ran.')
  expect(pc.json(copyIn(MOVED_ROOT)).title).toBe('Active work')
  expect(shown(pc.commands)).toEqual([
    `${backslashed(PROFILE)}\\.claude> ${CMD} mkdir account-sync`,
    `${state}> ${CMD} mkdir lock`,
    `${backslashed(MOVED_ROOT)}> ${FINDSTR}`,
    `${movedB}> ${CMD} move /y .account-sync-local_a1.json.tmp local_a1.json`,
    `${movedB}> ${CMD} copy /y /b .account-sync-local_a1.json.tmp local_a1.json`,
    `${movedB}> ${CMD} del /f /q .account-sync-local_a1.json.tmp`,
    `${state}> ${CMD} move /y .account-sync-state.json.tmp state.json`,
    `${state}> ${CMD} rmdir lock`,
  ])
  expect([...pc.disk.files.keys()].filter(path => path.endsWith('.tmp'))).toEqual([])
  expect(pc.written.filter(path => path.startsWith(STORE_ROOT) || path.startsWith(CLASSIC_ROOT))).toEqual([])
})

test('on Windows an old data folder is left alone when this session lives in the other one', async ($, on) => {
  const pc = machine(on, windows({ ...dataFolder(STORE_ROOT, 'cli-long-gone'), ...dataFolder(CLASSIC_ROOT) }))
  const { text } = await $.command.run(slash())

  expect(text).toContain('Account sync ran.')
  expect(pc.json(copyIn(CLASSIC_ROOT)).title).toBe('Active work')
  expect(pc.written.filter(path => path.startsWith(STORE_ROOT))).toEqual([])
  expect(pc.disk.files.has(copyIn(STORE_ROOT))).toBe(false)
  const inOldFolder = pc.commands.filter(({ cwd }) => cwd?.startsWith(backslashed(STORE_ROOT)))
  expect(shown(inOldFolder)).toEqual([`${backslashed(STORE_ROOT)}> ${FINDSTR}`])
})

test('on Windows a dry run changes no file', async ($, on) => {
  const pc = machine(on, windows(dataFolder(STORE_ROOT)))
  const before = [...pc.disk.files.keys()]
  const { text } = await $.command.run(slash('dry'))

  expect(text).toContain('Dry run, nothing was written.')
  expect(text).toContain('1 new')
  expect(pc.written).toEqual([])
  expect([...pc.disk.files.keys()]).toEqual(before)
  expect(shown(pc.commands).filter(line => / (move|del) /.test(line))).toEqual([])
})

test('on Windows the state folder is made when .claude is missing', async ($, on) => {
  const pc = machine(on, { ...windows({}), files: dataFolder(STORE_ROOT) })
  await $.command.run(slash())

  expect(shown(pc.commands).slice(0, 2)).toEqual([
    `${backslashed(PROFILE)}> ${CMD} mkdir .claude`,
    `${backslashed(PROFILE)}\\.claude> ${CMD} mkdir account-sync`,
  ])
  expect(pc.json(`${WINDOWS_STATE}/state.json`).lastReport.activeAccount).toBe(A)
})

test('the token cache in config.json never leaves the one program that reads it', async ($, on) => {
  const pc = machine(on, windows(dataFolder(STORE_ROOT)))
  await $.command.run(slash())

  expect(pc.reads.filter(path => path.endsWith('config.json'))).toEqual([])
  expect(pc.outputs.join('')).not.toContain(TOKEN)
  expect(pc.outputs.join('')).toContain(A)
})

test('a second session waits while the lock is fresh, and takes over a stale one', async ($, on) => {
  const pc = machine(on, windows(dataFolder(STORE_ROOT)))
  pc.disk.dirs.set(WINDOWS_STATE, pc.clock.now())
  pc.disk.dirs.set(`${WINDOWS_STATE}/lock`, pc.clock.now())
  const waiting = await $.command.run(slash())

  expect(waiting.text).toBe('Nothing synced: another session is syncing right now, try again in a minute.')
  expect(pc.disk.files.has(copyIn(STORE_ROOT))).toBe(false)
  expect(pc.disk.hasDir(`${WINDOWS_STATE}/lock`)).toBe(true)

  await pc.clock.advance(121_000)
  const taken = await $.command.run(slash())

  expect(taken.text).toContain('Account sync ran.')
  expect(pc.disk.files.has(copyIn(STORE_ROOT))).toBe(true)
  expect(pc.disk.hasDir(`${WINDOWS_STATE}/lock`)).toBe(false)
})

test('status reports the last run, and a computer without the desktop app says so', async ($, on) => {
  const pc = machine(on, windows(dataFolder(STORE_ROOT)))
  await $.command.run(slash())
  const status = await $.command.run(slash('status'))

  expect(status.text).toContain('Last run ')
  expect(status.text).toContain('Account sync ran.')

  pc.disk.files.clear()
  const gone = await $.command.run(slash())

  expect(gone.text).toBe('Nothing synced: the Claude desktop app keeps no Code tab sessions on this computer.')
})
