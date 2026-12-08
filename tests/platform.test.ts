import { expect, test } from 'claude-code/testing'

import { accountFromLines, findRoots, makeFiles, statePaths, type Host, type RunResult } from '../hooks/platform'

type Run = { argv: string[]; cwd?: string }

const ACCOUNT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const WINDOWS = { OS: 'Windows_NT', SystemRoot: 'C:\\Windows' }
const CMD = ['C:\\Windows\\System32\\cmd.exe', '/d', '/c']
const DIR = 'C:/Users/Jace Dev/AppData/Roaming/Claude'
const DIR_CWD = 'C:\\Users\\Jace Dev\\AppData\\Roaming\\Claude'

// A host that keeps what it was asked and answers from the test: which paths exist, what a folder lists, how a
// command ends. A write makes its path exist and a cmd.exe move that worked takes its temp file away, as on a disk.
type Options = {
  present?: string[]
  listings?: Record<string, string[]>
  answer?: (run: Run) => Partial<RunResult>
  leavesTemp?: boolean
}

const fakeHost = (options: Options = {}) => {
  const runs: Run[] = []
  const written: string[] = []
  const present = new Set(options.present ?? [])
  const host: Host = {
    run: async (argv, cwd) => {
      const run = cwd === undefined ? { argv } : { argv, cwd }
      runs.push(run)
      const result = { exitCode: 0, stdout: '', stderr: '', ...options.answer?.(run) }
      const folder = cwd?.replaceAll('\\', '/')
      const isMoved = argv[3] === 'move' && result.exitCode === 0 && !options.leavesTemp
      if (isMoved) present.delete(`${folder}/${argv[5]}`)
      if (argv[3] === 'copy' && result.exitCode === 0) present.add(`${folder}/${argv[7]}`)
      if (argv[3] === 'del' && result.exitCode === 0) present.delete(`${folder}/${argv[6]}`)

      return result
    },
    write: async path => {
      written.push(path)
      present.add(path)
    },
    exists: async path => present.has(path),
    list: async path => options.listings?.[path]?.map(name => ({ name })),
  }

  return { host, runs, written, present }
}

const failure = async (work: Promise<unknown>) => work.then(() => 'did not fail', (error: Error) => error.message)

test('Linux and macOS get the same commands as before the Windows port', async () => {
  const { host, runs, written } = fakeHost({ answer: ({ argv }) => (argv[0] === 'grep' ? { stdout: `"lastKnownAccountUuid": "${ACCOUNT}"\n` } : {}) })
  const files = makeFiles(host, { HOME: '/home/jace' })
  await files.replace('/data/local_a1.json', '{}')
  await files.remove('/data/local_a1.json')
  await files.makeDirs('/home/jace/.claude/account-sync')
  expect(await files.takeDir('/home/jace/.claude/account-sync/lock')).toBe(true)
  await files.dropDir('/home/jace/.claude/account-sync/lock')
  expect(await files.readAccount('/home/jace/.config/Claude')).toBe(ACCOUNT)

  expect(written).toEqual(['/data/.account-sync-local_a1.json.tmp'])
  expect(runs).toEqual([
    { argv: ['mv', '-f', '/data/.account-sync-local_a1.json.tmp', '/data/local_a1.json'] },
    { argv: ['rm', '-f', '/data/local_a1.json'] },
    { argv: ['mkdir', '-p', '/home/jace/.claude/account-sync'] },
    { argv: ['mkdir', '/home/jace/.claude/account-sync/lock'] },
    { argv: ['rmdir', '/home/jace/.claude/account-sync/lock'] },
    { argv: ['grep', '-o', '"lastKnownAccountUuid": *"[0-9a-f-]*"', '/home/jace/.config/Claude/config.json'] },
  ])
})

test('Windows gets bare file names, with the folder as the working folder', async () => {
  const { host, runs, written } = fakeHost({
    present: [`${DIR}/state`],
    answer: ({ argv }) => (argv[0]?.endsWith('findstr.exe') ? { stdout: `\t"lastKnownAccountUuid": "${ACCOUNT}",\r\n` } : {}),
  })
  const files = makeFiles(host, WINDOWS)
  await files.replace(`${DIR}/local_a1.json`, '{}')
  await files.remove(`${DIR}/local_a1.json`)
  await files.makeDirs(`${DIR}/state`)
  expect(await files.takeDir(`${DIR}/state/lock`)).toBe(true)
  await files.dropDir(`${DIR}/state/lock`)
  expect(await files.readAccount(DIR)).toBe(ACCOUNT)

  expect(written).toEqual([`${DIR}/.account-sync-local_a1.json.tmp`])
  expect(runs).toEqual([
    { argv: [...CMD, 'move', '/y', '.account-sync-local_a1.json.tmp', 'local_a1.json'], cwd: DIR_CWD },
    { argv: [...CMD, 'del', '/f', '/q', 'local_a1.json'], cwd: DIR_CWD },
    { argv: [...CMD, 'mkdir', 'lock'], cwd: `${DIR_CWD}\\state` },
    { argv: [...CMD, 'rmdir', 'lock'], cwd: `${DIR_CWD}\\state` },
    { argv: ['C:\\Windows\\System32\\findstr.exe', '/c:lastKnownAccountUuid', 'config.json'], cwd: DIR_CWD },
  ])
})

test('Windows makes each missing folder from the one above it', async () => {
  const { host, runs } = fakeHost({ present: ['C:/Users/Jace Dev'] })
  await makeFiles(host, WINDOWS).makeDirs('C:/Users/Jace Dev/.claude/account-sync')

  expect(runs).toEqual([
    { argv: [...CMD, 'mkdir', '.claude'], cwd: 'C:\\Users\\Jace Dev' },
    { argv: [...CMD, 'mkdir', 'account-sync'], cwd: 'C:\\Users\\Jace Dev\\.claude' },
  ])
})

test('Windows refuses a file name cmd.exe could misread, before writing anything', async () => {
  const { host, runs, written } = fakeHost()
  const files = makeFiles(host, WINDOWS)
  for (const name of ['local_a&calc.json', 'local a.json', '%TEMP%.json', 'a"b.json', 'a^b.json', 'a|b.json', '']) {
    expect(await failure(files.replace(`${DIR}/${name}`, '{}'))).toContain('refusing a file name')
    expect(await failure(files.remove(`${DIR}/${name}`))).toContain('refusing a file name')
    expect(await failure(files.takeDir(`${DIR}/${name}`))).toContain('refusing a file name')
  }

  expect(written).toEqual([])
  expect(runs).toEqual([])
})

test('Windows refuses to work in a network folder', async () => {
  const { host, runs } = fakeHost()
  const files = makeFiles(host, WINDOWS)

  expect(await failure(files.remove('//server/share/Claude/local_a1.json'))).toContain('network folder')
  expect(await failure(files.takeDir('//server/share/.claude/account-sync/lock'))).toContain('network folder')
  expect(runs).toEqual([])
})

test('a failed move and a failed copy on Windows remove the temp file and say why the move failed', async () => {
  const refused = ({ argv }: Run) => (argv.includes('move') || argv.includes('copy') ? { exitCode: 1, stderr: 'Access is denied.\r\n' } : {})
  const { host, runs, present } = fakeHost({ answer: refused })
  const message = await failure(makeFiles(host, WINDOWS).replace(`${DIR}/local_a1.json`, '{}'))

  expect(message).toBe(`could not replace ${DIR}/local_a1.json: Access is denied.`)
  expect(runs[1]).toEqual({ argv: [...CMD, 'copy', '/y', '/b', '.account-sync-local_a1.json.tmp', 'local_a1.json'], cwd: DIR_CWD })
  expect(runs[2]).toEqual({ argv: [...CMD, 'del', '/f', '/q', '.account-sync-local_a1.json.tmp'], cwd: DIR_CWD })
  expect([...present]).toEqual([])
})

test('where cmd.exe cannot rename, as in the Claude-Data folder, the temp file is copied over the target', async () => {
  const locked = 'The process cannot access the file because it is being used by another process.\r\n'
  const { host, runs, present } = fakeHost({
    leavesTemp: true,
    answer: ({ argv }) => (argv.includes('move') ? { exitCode: 1, stdout: '        0 file(s) moved.\r\n', stderr: locked } : {}),
  })
  await makeFiles(host, WINDOWS).replace(`${DIR}/local_a1.json`, '{}')

  expect(runs.map(run => run.argv[3])).toEqual(['move', 'copy', 'del'])
  expect([...present]).toEqual([`${DIR}/local_a1.json`])
})

test('a move on Windows that exits 0 but leaves the temp file behind counts as failed', async () => {
  const answer = ({ argv }: Run) => (argv.includes('copy') ? { exitCode: 1 } : { stdout: '        0 file(s) moved.\r\n' })
  const { host, runs } = fakeHost({ leavesTemp: true, answer })
  const message = await failure(makeFiles(host, WINDOWS).replace(`${DIR}/local_a1.json`, '{}'))

  expect(message).toBe(`could not replace ${DIR}/local_a1.json: 0 file(s) moved.`)
  expect(runs.map(run => run.argv[3])).toEqual(['move', 'copy', 'del'])
})

test('without SystemRoot, Windows falls back to the program names alone', async () => {
  const { host, runs } = fakeHost()
  await makeFiles(host, { OS: 'Windows_NT' }).dropDir(`${DIR}/lock`)

  expect(runs).toEqual([{ argv: ['cmd.exe', '/d', '/c', 'rmdir', 'lock'], cwd: DIR_CWD }])
})

test('the account is taken only from a line that holds that one field', () => {
  const line = `\t"lastKnownAccountUuid": "${ACCOUNT}",`

  expect(accountFromLines(`${line}\r\n`)).toBe(ACCOUNT)
  expect(accountFromLines(`  "lastKnownAccountUuid":"${ACCOUNT}"\n`)).toBe(ACCOUNT)
  expect(accountFromLines(`\t"note": "lastKnownAccountUuid is below",\r\n${line}\r\n`)).toBe(ACCOUNT)
  expect(accountFromLines('')).toBeUndefined()
  expect(accountFromLines(`${line}\r\n${line.replace('aaaa', 'bbbb')}\r\n`)).toBeUndefined()
  expect(accountFromLines('\t"lastKnownAccountUuid": "not-an-account",\r\n')).toBeUndefined()
  // A config.json written on one line would bring the token cache along: nothing is taken from it.
  expect(accountFromLines(`{"oauth:tokenCache":"secret","lastKnownAccountUuid":"${ACCOUNT}"}\r\n`)).toBeUndefined()
})

test('Windows data folders: the Store package first, then %APPDATA%, and only those with sessions', async () => {
  const local = 'C:/Users/Jace Dev/AppData/Local'
  const store = `${local}/Packages/Claude_pzs8sxrjxfjjc/LocalCache/Roaming/Claude`
  const env = { ...WINDOWS, USERPROFILE: 'C:\\Users\\Jace Dev', APPDATA: 'C:\\Users\\Jace Dev\\AppData\\Roaming\\', LOCALAPPDATA: 'C:\\Users\\Jace Dev\\AppData\\Local' }
  const listings = { [`${local}/Packages`]: ['Microsoft.WindowsTerminal_8wekyb3d8bbwe', 'Claude_pzs8sxrjxfjjc', 'ClaudeOther_abc', 'Claude_empty'] }

  const both = fakeHost({ listings, present: [`${store}/claude-code-sessions`, `${DIR}/claude-code-sessions`] })
  expect(await findRoots(both.host, env)).toEqual([store, DIR])

  const classic = fakeHost({ listings, present: [`${DIR}/claude-code-sessions`] })
  expect(await findRoots(classic.host, env)).toEqual([DIR])

  expect(await findRoots(fakeHost().host, env)).toEqual([])
  expect(await findRoots(fakeHost().host, WINDOWS)).toEqual([])
})

test('Windows data folders: a moved Claude-Data folder comes before the places it left', async () => {
  const local = 'C:/Users/Jace Dev/AppData/Local'
  const moved = `${local}/Claude-Data/claude_pzs8sxrjxfjjc`
  const store = `${local}/Packages/Claude_pzs8sxrjxfjjc/LocalCache/Roaming/Claude`
  const env = { ...WINDOWS, USERPROFILE: 'C:\\Users\\Jace Dev', APPDATA: 'C:\\Users\\Jace Dev\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\Jace Dev\\AppData\\Local' }
  const listings = {
    [`${local}/Claude-Data`]: ['README.txt', 'claude_pzs8sxrjxfjjc'],
    [`${local}/Packages`]: ['Claude_pzs8sxrjxfjjc'],
  }

  // The usual case: the old places hold only a marker file, so the moved folder is the one root.
  const movedOnly = fakeHost({ listings, present: [`${moved}/claude-code-sessions`] })
  expect(await findRoots(movedOnly.host, env)).toEqual([moved])

  const all = fakeHost({ listings, present: [`${moved}/claude-code-sessions`, `${store}/claude-code-sessions`, `${DIR}/claude-code-sessions`] })
  expect(await findRoots(all.host, env)).toEqual([moved, store, DIR])
})

test('Linux and macOS data folders are where they were', async () => {
  const linux = fakeHost({ present: ['/home/jace/.config/Claude/claude-code-sessions'] })
  expect(await findRoots(linux.host, { HOME: '/home/jace' })).toEqual(['/home/jace/.config/Claude'])

  const mac = fakeHost({ present: ['/Users/jace/Library/Application Support/Claude/claude-code-sessions'] })
  expect(await findRoots(mac.host, { HOME: '/Users/jace' })).toEqual(['/Users/jace/Library/Application Support/Claude'])

  expect(await findRoots(linux.host, {})).toEqual([])
})

test('the mod keeps its own state under the home folder, which on Windows is USERPROFILE', () => {
  expect(statePaths({ HOME: '/home/jace' })).toEqual({
    stateDir: '/home/jace/.claude/account-sync',
    statePath: '/home/jace/.claude/account-sync/state.json',
    lockPath: '/home/jace/.claude/account-sync/lock',
  })
  expect(statePaths({ ...WINDOWS, HOME: '/c/Users/Jace Dev', USERPROFILE: 'C:\\Users\\Jace Dev' })?.statePath).toBe(
    'C:/Users/Jace Dev/.claude/account-sync/state.json',
  )
  expect(statePaths({ ...WINDOWS, HOME: '/c/Users/Jace Dev' })).toBeUndefined()
  expect(statePaths({})).toBeUndefined()
})
