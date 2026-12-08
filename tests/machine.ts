// A computer in memory for the tests: a disk, a clock, an environment, and a stand-in for the few programs the mod
// starts. Each stand-in refuses any command it was not written for, so a command meant for another OS fails the test.

import type { On } from 'claude-code'
import { mock } from 'claude-code/testing'

export type Command = { argv: string[]; cwd?: string }
export type Outcome = { exitCode: number; stdout?: string; stderr?: string }

export type Disk = {
  files: Map<string, { text: string; mtimeMs: number }>
  dirs: Map<string, number>
  tick: () => number
  now: () => number
  hasDir: (path: string) => boolean
}

export type Shell = (disk: Disk, command: Command) => Outcome

type Setup = {
  env: Record<string, string>
  // The home folder every path of this machine starts with.
  home: string
  files: Record<string, string>
  cliSessionId: string
  shell: Shell
}

const OK: Outcome = { exitCode: 0 }
const SAFE_NAME = /^[A-Za-z0-9._-]+$/

export const GREP_PATTERN = '"lastKnownAccountUuid": *"[0-9a-f-]*"'

const makeDisk = (initial: Record<string, string>, now: () => number): Disk => {
  let time = 1_000
  const files = new Map(Object.entries(initial).map(([path, text]) => [path, { text, mtimeMs: time }]))
  const dirs = new Map<string, number>()
  const isUnder = (path: string) => (other: string) => other.startsWith(`${path}/`)

  return {
    files,
    dirs,
    tick: () => (time += 1),
    now,
    hasDir: path => dirs.has(path) || [...files.keys()].some(isUnder(path)) || [...dirs.keys()].some(isUnder(path)),
  }
}

const listDir = (disk: Disk, path: string) => {
  const entries = new Map<string, { name: string; kind: 'file' | 'dir'; size: number; mtimeMs: number; isLink: boolean }>()
  const add = (full: string, mtimeMs: number, isDir: boolean) => {
    if (!full.startsWith(`${path}/`)) return
    const rest = full.slice(path.length + 1)
    const slash = rest.indexOf('/')
    const name = slash < 0 ? rest : rest.slice(0, slash)
    const isFile = slash < 0 && !isDir
    if (!entries.has(name) || isFile) {
      entries.set(name, { name, kind: isFile ? 'file' : 'dir', size: 0, mtimeMs: isFile ? mtimeMs : 0, isLink: false })
    }
  }
  disk.files.forEach(({ mtimeMs }, full) => add(full, mtimeMs, false))
  disk.dirs.forEach((mtimeMs, full) => add(full, mtimeMs, true))

  return [...entries.values()]
}

const moveFile = (disk: Disk, from: string, to: string): Outcome => {
  const file = disk.files.get(from)
  if (!file) return { exitCode: 1, stderr: 'The system cannot find the file specified.' }
  disk.files.delete(from)
  disk.files.set(to, { text: file.text, mtimeMs: disk.tick() })

  return OK
}

const copyFile = (disk: Disk, from: string, to: string): Outcome => {
  const file = disk.files.get(from)
  if (!file) return { exitCode: 1, stderr: 'The system cannot find the file specified.' }
  disk.files.set(to, { text: file.text, mtimeMs: disk.tick() })

  return { exitCode: 0, stdout: '        1 file(s) copied.' }
}

const makeDir = (disk: Disk, path: string): Outcome => {
  if (disk.hasDir(path) || disk.files.has(path)) return { exitCode: 1, stderr: 'already exists' }
  disk.dirs.set(path, disk.now())

  return OK
}

const linesWith = (disk: Disk, path: string, find: (text: string) => string[]): Outcome => {
  const found = find(disk.files.get(path)?.text ?? '')

  return { exitCode: found.length > 0 ? 0 : 1, stdout: found.map(line => `${line}\n`).join('') }
}

// mv, rm, mkdir, rmdir and grep as Linux and macOS have them: whole paths, no working folder.
export const posixShell: Shell = (disk, { argv, cwd }) => {
  const [program = '', first = '', second = '', third = ''] = argv
  const refuse = () => new Error(`not a command this Linux machine expects: ${argv.join(' ')}`)
  if (cwd !== undefined) throw refuse()
  if (program === 'mv' && first === '-f' && argv.length === 4) return moveFile(disk, second, third)
  if (program === 'rm' && first === '-f' && argv.length === 3) {
    disk.files.delete(second)

    return OK
  }
  if (program === 'mkdir' && first === '-p' && argv.length === 3) return disk.hasDir(second) ? OK : makeDir(disk, second)
  if (program === 'mkdir' && argv.length === 2) return makeDir(disk, first)
  if (program === 'rmdir' && argv.length === 2) return disk.dirs.delete(first) ? OK : { exitCode: 1 }
  if (program === 'grep' && first === '-o' && second === GREP_PATTERN && argv.length === 4) {
    return linesWith(disk, third, text => text.match(/"lastKnownAccountUuid": *"[0-9a-f-]*"/g) ?? [])
  }
  throw refuse()
}

// cmd.exe and findstr.exe as Windows has them: a working folder with backslashes, and bare file names in it.
export const windowsShell: Shell = (disk, { argv, cwd }) => {
  const refuse = (why: string) => new Error(`${why}: ${argv.join(' ')} (in ${cwd})`)
  if (cwd === undefined || cwd.includes('/') || cwd.startsWith('\\\\')) throw refuse('a Windows command needs a local working folder')
  const dir = cwd.replaceAll('\\', '/')
  if (!disk.hasDir(dir)) throw refuse('the working folder does not exist')
  const at = (name: string | undefined) => {
    if (name === undefined || !SAFE_NAME.test(name)) throw refuse('cmd.exe would misread a file name')

    return `${dir}/${name}`
  }
  const [program, ...rest] = argv
  if (program === 'C:\\Windows\\System32\\findstr.exe' && rest.length === 2 && rest[0]?.startsWith('/c:')) {
    const needle = rest[0].slice(3)

    return linesWith(disk, at(rest[1]), text => text.split('\n').filter(line => line.includes(needle)))
  }
  if (program !== 'C:\\Windows\\System32\\cmd.exe' || rest[0] !== '/d' || rest[1] !== '/c') throw refuse('not cmd.exe /d /c')
  const [, , verb, ...args] = rest
  if (verb === 'move' && args.length === 3 && args[0] === '/y') return moveFile(disk, at(args[1]), at(args[2]))
  if (verb === 'copy' && args.length === 4 && args[0] === '/y' && args[1] === '/b') return copyFile(disk, at(args[2]), at(args[3]))
  if (verb === 'del' && args.length === 3 && args[0] === '/f' && args[1] === '/q') {
    // del says nothing and exits 0 whether or not the file was there.
    disk.files.delete(at(args[2]))

    return OK
  }
  if (verb === 'mkdir' && args.length === 1) return makeDir(disk, at(args[0]))
  if (verb === 'rmdir' && args.length === 1) return disk.dirs.delete(at(args[0])) ? OK : { exitCode: 2 }
  throw refuse('not a command this Windows machine expects')
}

// Windows as one user found it inside the desktop app's Claude-Data folder: move ends with "being used by another
// process" for every file there, while copy and del work as usual.
export const windowsShellWithoutRename = (under: string): Shell => (disk, command) => {
  const isRefused = command.argv[3] === 'move' && command.cwd?.replaceAll('\\', '/').startsWith(under)
  if (!isRefused) return windowsShell(disk, command)

  return {
    exitCode: 1,
    stdout: '        0 file(s) moved.',
    stderr: 'The process cannot access the file because it is being used by another process.',
  }
}

// Stands the machine in beneath the mod: every file, process, clock and environment call lands here.
export const machine = (on: On, setup: Setup) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 })
  const disk = makeDisk(setup.files, clock.now)
  const commands: Command[] = []
  const outputs: string[] = []
  const written: string[] = []
  const reads: string[] = []
  mock.env(on, setup.env)
  const missing = (path: string) => new Error(`ENOENT: no such file or directory, ${path}`)

  // The engine resolves a path against its own working folder before a hook sees it, and by its own OS's rules:
  // on Linux "C:/Users/..." counts as relative. Cutting back to the home folder gives every OS the same path.
  const anchored = (path: string) => {
    const slashed = path.replaceAll('\\', '/')
    const at = slashed.indexOf(setup.home)

    return at > 0 ? slashed.slice(at) : slashed
  }

  on('session.id', () => ({ value: setup.cliSessionId }))
  on('fs.exists', (_, e) => ({ value: disk.files.has(anchored(e.path)) || disk.hasDir(anchored(e.path)) }))
  on('fs.read', (_, e) => {
    const path = anchored(e.path)
    reads.push(path)
    const file = disk.files.get(path)
    if (!file) throw missing(path)

    return { value: file.text }
  })
  on('fs.write', (_, e) => {
    const path = anchored(e.path)
    disk.files.set(path, { text: e.text, mtimeMs: disk.tick() })
    written.push(path)

    return { value: undefined }
  })
  on('fs.list', (_, e) => {
    const path = anchored(e.path)
    if (!disk.hasDir(path)) throw missing(path)

    return { value: listDir(disk, path) }
  })
  on('fs.stat', (_, e) => {
    const path = anchored(e.path)
    const mtimeMs = disk.dirs.get(path)
    if (mtimeMs === undefined) throw missing(path)

    return { value: { kind: 'dir' as const, size: 0, mtimeMs, isLink: false } }
  })
  on('process.run', (_, e) => {
    const command = { argv: [...e.argv], cwd: e.init?.cwd }
    commands.push(command)
    const { exitCode, stdout = '', stderr = '' } = setup.shell(disk, command)
    outputs.push(stdout, stderr)

    return { value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false } }
  })

  return {
    disk,
    commands,
    outputs,
    written,
    reads,
    clock,
    text: (path: string) => disk.files.get(path)?.text,
    json: (path: string) => JSON.parse(disk.files.get(path)?.text ?? 'null'),
  }
}
