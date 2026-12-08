// What differs between Windows and everything else: where the desktop app keeps its data, and the commands that
// swap, delete and lock files. No engine call is made here, so scripts/os-check.mjs can run the same code under Node.

export type RunResult = { exitCode: number; stdout: string; stderr: string }

export type Host = {
  // Starts a program with no shell. `cwd` is the folder it starts in.
  run: (argv: string[], cwd?: string) => Promise<RunResult>
  write: (path: string, text: string) => Promise<void>
  exists: (path: string) => Promise<boolean>
  list: (path: string) => Promise<{ name: string }[] | undefined>
}

export type Env = {
  OS?: string
  HOME?: string
  USERPROFILE?: string
  APPDATA?: string
  LOCALAPPDATA?: string
  SystemRoot?: string
}

export type Files = {
  // Writes a temp file beside the target, then swaps it in whole.
  replace: (path: string, text: string) => Promise<void>
  remove: (path: string) => Promise<void>
  makeDirs: (path: string) => Promise<void>
  // Creates one folder and says whether this call made it, which is what makes it usable as a lock.
  takeDir: (path: string) => Promise<boolean>
  dropDir: (path: string) => Promise<void>
  // The account signed in to the desktop app, read without the rest of its config.json.
  readAccount: (root: string) => Promise<string | undefined>
}

const POSIX_DIRS = ['.config/Claude', 'Library/Application Support/Claude']
const SAFE_NAME = /^[A-Za-z0-9._-]+$/
const ACCOUNT_LINE = /^\s*"lastKnownAccountUuid":\s*"([0-9a-f-]{36})",?\s*$/

export const isWindows = (env: Env) => env.OS === 'Windows_NT'

// The sync logic joins paths with "/", which Windows accepts everywhere except in a program's working folder.
const slashed = (path: string) => path.replaceAll('\\', '/').replace(/\/+$/, '')
const backslashed = (path: string) => path.replaceAll('/', '\\')

const split = (path: string) => {
  const cut = path.lastIndexOf('/')

  return { dir: path.slice(0, cut), name: path.slice(cut + 1) }
}

const tempName = (name: string) => `.account-sync-${name}.tmp`

// HOME can be set on Windows too (Git Bash writes it as /c/Users/...), so Windows goes by USERPROFILE alone.
export const statePaths = (env: Env) => {
  const home = isWindows(env) ? env.USERPROFILE && slashed(env.USERPROFILE) : env.HOME
  if (!home) return undefined
  const stateDir = `${home}/.claude/account-sync`

  return { stateDir, statePath: `${stateDir}/state.json`, lockPath: `${stateDir}/lock` }
}

const candidateRoots = async (host: Host, env: Env) => {
  if (!isWindows(env)) return env.HOME ? POSIX_DIRS.map(dir => `${env.HOME}/${dir}`) : []
  const roots: string[] = []
  // Newer builds move the data out of the package folder to %LOCALAPPDATA%\Claude-Data\<package name> and leave only
  // a ".user-data-left" marker behind in the two older places. This one is the live folder, so it goes first.
  if (env.LOCALAPPDATA) {
    const moved = `${slashed(env.LOCALAPPDATA)}/Claude-Data`
    const names = ((await host.list(moved)) ?? []).map(entry => entry.name).filter(name => /^claude_/i.test(name))
    names.sort().forEach(name => roots.push(`${moved}/${name}`))
  }
  // The Store build of the app keeps its data inside its package folder, which Windows shows to the app as
  // %APPDATA%\Claude. An older install leaves the real %APPDATA%\Claude behind, so both can exist.
  if (env.LOCALAPPDATA) {
    const packages = `${slashed(env.LOCALAPPDATA)}/Packages`
    const names = ((await host.list(packages)) ?? []).map(entry => entry.name).filter(name => /^Claude_/i.test(name))
    names.sort().forEach(name => roots.push(`${packages}/${name}/LocalCache/Roaming/Claude`))
  }
  if (env.APPDATA) roots.push(`${slashed(env.APPDATA)}/Claude`)

  return roots
}

// Every data folder on this computer that holds Code tab sessions.
export const findRoots = async (host: Host, env: Env) => {
  const roots: string[] = []
  for (const root of await candidateRoots(host, env)) {
    if (await host.exists(`${root}/claude-code-sessions`)) roots.push(root)
  }

  return roots
}

// findstr prints whole lines, where grep -o prints only the match. The app writes one field per line, so the account
// is taken only from a line that holds this field and nothing else. Any other line is dropped without a further look.
export const accountFromLines = (stdout: string) => {
  const accounts = stdout.split(/\r?\n/).flatMap(line => ACCOUNT_LINE.exec(line)?.[1] ?? [])

  return accounts.length === 1 ? accounts[0] : undefined
}

const posixFiles = (host: Host): Files => ({
  replace: async (path, text) => {
    const { dir, name } = split(path)
    const temp = `${dir}/${tempName(name)}`
    await host.write(temp, text)
    const moved = await host.run(['mv', '-f', temp, path])
    if (moved.exitCode !== 0) throw new Error(`could not replace ${path}: ${moved.stderr.trim()}`)
  },
  remove: async path => {
    await host.run(['rm', '-f', path])
  },
  makeDirs: async path => {
    await host.run(['mkdir', '-p', path])
  },
  takeDir: async path => (await host.run(['mkdir', path])).exitCode === 0,
  dropDir: async path => {
    await host.run(['rmdir', path])
  },
  readAccount: async root => {
    const found = await host.run(['grep', '-o', '"lastKnownAccountUuid": *"[0-9a-f-]*"', `${root}/config.json`])

    return /"([0-9a-f-]{36})"$/.exec(found.stdout.trim())?.[1]
  },
})

const windowsFiles = (host: Host, env: Env): Files => {
  // Full paths, so a cmd.exe or findstr.exe lying in the working folder is never the one that runs.
  const system = env.SystemRoot ? `${env.SystemRoot}\\System32\\` : ''

  // cmd.exe gives & | ^ % " a meaning of their own, and move, del, mkdir and rmdir exist only inside it. So it gets
  // plain file names and nothing else: the folder travels as the working folder, where a space needs no quoting.
  const cmd = async (words: string[], dir: string) => {
    const odd = words.find(word => !SAFE_NAME.test(word) && !/^\/[a-z]$/.test(word))
    if (odd !== undefined) throw new Error(`refusing a file name cmd.exe could misread: ${odd}`)
    // cmd.exe cannot start in a network folder and falls back to the Windows folder, where these would run instead.
    if (dir.startsWith('//')) throw new Error(`cannot work in a network folder: ${dir}`)

    return host.run([`${system}cmd.exe`, '/d', '/c', ...words], backslashed(dir))
  }

  const makeDirs = async (path: string): Promise<void> => {
    if (await host.exists(path)) return
    const { dir, name } = split(path)
    if (!dir) return
    await makeDirs(dir)
    await cmd(['mkdir', name], dir)
  }

  return {
    replace: async (path, text) => {
      const { dir, name } = split(path)
      const temp = tempName(name)
      if (!SAFE_NAME.test(name)) throw new Error(`refusing a file name cmd.exe could misread: ${name}`)
      await host.write(`${dir}/${temp}`, text)
      const moved = await cmd(['move', '/y', temp, name], dir)
      // The temp file still being there is a second sign of failure, for a move that failed with exit code 0.
      if (moved.exitCode === 0 && !(await host.exists(`${dir}/${temp}`))) return
      // Inside the desktop app's Claude-Data folder cmd.exe cannot rename at all: move and ren both end with "being
      // used by another process", however long they wait, while copy and del work. So the whole temp file is copied
      // over the target instead. That is not one step. A session file it replaces belongs to an account not in use;
      // the projects file, which every account shares, was backed up just before.
      const copied = await cmd(['copy', '/y', '/b', temp, name], dir)
      await cmd(['del', '/f', '/q', temp], dir)
      if (copied.exitCode === 0 && (await host.exists(path))) return
      throw new Error(`could not replace ${path}: ${(moved.stderr || moved.stdout).trim()}`)
    },
    remove: async path => {
      const { dir, name } = split(path)
      await cmd(['del', '/f', '/q', name], dir)
    },
    makeDirs,
    takeDir: async path => {
      const { dir, name } = split(path)

      return (await cmd(['mkdir', name], dir)).exitCode === 0
    },
    dropDir: async path => {
      const { dir, name } = split(path)
      await cmd(['rmdir', name], dir)
    },
    readAccount: async root => {
      const found = await host.run([`${system}findstr.exe`, '/c:lastKnownAccountUuid', 'config.json'], backslashed(root))

      return accountFromLines(found.stdout)
    },
  }
}

export const makeFiles = (host: Host, env: Env): Files => (isWindows(env) ? windowsFiles(host, env) : posixFiles(host))
