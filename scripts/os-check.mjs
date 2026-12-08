// Runs the mod's file commands for real on the computer this runs on: mv, rm, mkdir, rmdir and grep on Linux and
// macOS, cmd.exe and findstr.exe on Windows. The tests under tests/ only stand those programs in, so this is the
// check that the real ones behave the way the mod counts on. It works in a temp folder and touches nothing else.
//
//   node scripts/os-check.mjs
//
// Needs Node 22.18 or newer, which loads the TypeScript module as it is.

import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const { findRoots, isWindows, makeFiles, statePaths } = await import('../hooks/platform.ts').catch(error => {
  console.error(`Could not load hooks/platform.ts. This needs Node 22.18 or newer.\n${error.message}`)
  process.exit(1)
})

const ACCOUNT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TOKEN = 'secret-token-cache'
const isWin = process.platform === 'win32'
const slashed = path => path.replaceAll('\\', '/')

const failures = []
const check = (label, isOk, detail = '') => {
  console.log(`${isOk ? ' ok ' : 'FAIL'}  ${label}${isOk || !detail ? '' : `\n        ${detail}`}`)
  if (!isOk) failures.push(label)
}
const failureOf = work => work.then(() => undefined, error => error.message)

// The same four calls the mod makes through the engine, made through Node instead. No shell on either side.
const outputs = []
const host = {
  run: async (argv, cwd) => {
    const done = spawnSync(argv[0], argv.slice(1), { cwd, encoding: 'utf8', windowsHide: true })
    if (done.error) throw done.error
    outputs.push(done.stdout, done.stderr)

    return { exitCode: done.status ?? 1, stdout: done.stdout, stderr: done.stderr }
  },
  write: async (path, text) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  },
  exists: async path => existsSync(path),
  list: async path => {
    try {
      return readdirSync(path).map(name => ({ name }))
    } catch {
      return undefined
    }
  },
}

// A home folder with a space and an & in its path: both must be harmless.
const base = mkdtempSync(join(tmpdir(), 'account-sync check & '))
const home = join(base, 'home')
mkdirSync(home)
const env = isWin
  ? {
      OS: process.env.OS,
      SystemRoot: process.env.SystemRoot,
      USERPROFILE: home,
      APPDATA: join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: join(home, 'AppData', 'Local'),
    }
  : { HOME: home }

const packages = `${slashed(home)}/AppData/Local/Packages`
const moved = `${slashed(home)}/AppData/Local/Claude-Data`
const roots = isWin
  ? [`${moved}/claude_test1234`, `${packages}/Claude_test1234/LocalCache/Roaming/Claude`, `${slashed(home)}/AppData/Roaming/Claude`]
  : [`${home}/${process.platform === 'darwin' ? 'Library/Application Support/Claude' : '.config/Claude'}`]
roots.forEach(root => mkdirSync(`${root}/claude-code-sessions/account/org`, { recursive: true }))
if (isWin) {
  mkdirSync(`${packages}/Claude_nodata/LocalCache/Roaming/Claude`, { recursive: true })
  mkdirSync(`${packages}/Microsoft.Other_abc`, { recursive: true })
  mkdirSync(`${moved}/claude_nodata`, { recursive: true })
  mkdirSync(`${moved}/other_abc/claude-code-sessions`, { recursive: true })
}

const files = makeFiles(host, env)
const root = roots[0]
const dir = `${root}/claude-code-sessions/account/org`
const target = `${dir}/local_a1.json`
const leftovers = () => readdirSync(dir).filter(name => name.endsWith('.tmp'))
const text = path => (existsSync(path) ? readFileSync(path, 'utf8') : undefined)

console.log(`${process.platform}, Node ${process.version}, working in ${base}\n`)

try {
  check('the OS variable tells Windows from everything else', isWindows(process.env) === isWin, `OS=${process.env.OS}`)
  if (isWin) {
    const system = `${process.env.SystemRoot}\\System32`
    check('cmd.exe and findstr.exe are in %SystemRoot%\\System32', existsSync(`${system}\\cmd.exe`) && existsSync(`${system}\\findstr.exe`), system)
  }

  const found = await findRoots(host, env)
  check('finds the data folders that hold sessions, and only those', JSON.stringify(found) === JSON.stringify(roots), JSON.stringify(found))

  const paths = statePaths(env)
  await files.makeDirs(paths.stateDir)
  check('makes the state folder, and the missing folder above it', existsSync(paths.stateDir))
  check('making it again is not an error', (await failureOf(files.makeDirs(paths.stateDir))) === undefined)

  check('takes the lock when it is free', (await files.takeDir(paths.lockPath)) === true && existsSync(paths.lockPath))
  check('does not take a lock that is held', (await files.takeDir(paths.lockPath)) === false)
  await files.dropDir(paths.lockPath)
  check('drops the lock', !existsSync(paths.lockPath))
  check('takes the lock again once it was dropped', (await files.takeDir(paths.lockPath)) === true)
  await files.dropDir(paths.lockPath)

  await files.replace(target, '{"title":"first"}')
  check('writes a new file', text(target) === '{"title":"first"}')
  await files.replace(target, '{"title":"second"}')
  check('replaces a file that is there', text(target) === '{"title":"second"}')
  const large = JSON.stringify({ title: 'large', filler: 'x'.repeat(300_000) })
  await files.replace(target, large)
  check('replaces it with a large one, whole', text(target) === large)
  await files.replace(paths.statePath, '{}')
  check('writes its own state file', text(paths.statePath) === '{}')
  check('leaves no temp file behind', leftovers().length === 0, leftovers().join(', '))

  if (isWin) {
    // Inside the desktop app's Claude-Data folder Windows refuses every rename, which this machine cannot be made
    // to do. So move is refused here by hand, and the real copy and del that take over are what gets checked.
    const noMove = { exitCode: 1, stdout: '', stderr: 'refused for this check' }
    const withoutRename = { ...host, run: async (argv, cwd) => (argv.includes('move') ? noMove : host.run(argv, cwd)) }
    const copying = makeFiles(withoutRename, env)
    await copying.replace(target, '{"title":"copied"}')
    check('where a rename is refused, copies the temp file over the old file', text(target) === '{"title":"copied"}')
    await copying.replace(target, large)
    check('copies a large one, whole', text(target) === large)
    const added = `${dir}/local_b2.json`
    await copying.replace(added, '{"title":"added"}')
    check('copies to a file that was not there', text(added) === '{"title":"added"}')
    check('and leaves no temp file behind', leftovers().length === 0, leftovers().join(', '))
    rmSync(added)

    chmodSync(target, 0o444)
    const refused = await failureOf(files.replace(target, '{"title":"third"}'))
    chmodSync(target, 0o666)
    check('a replace that Windows refuses is reported as a failure', refused?.startsWith('could not replace') === true, String(refused))
    check('and leaves the old file and no temp file', text(target) === large && leftovers().length === 0, leftovers().join(', '))
  }

  await files.remove(target)
  check('deletes a file', !existsSync(target))
  check('deleting a file that is gone is not an error', (await failureOf(files.remove(target))) === undefined)

  // config.json as the desktop app writes it: one field to a line, indented with a tab.
  writeFileSync(`${root}/config.json`, `{\n\t"oauth:tokenCache": "${TOKEN}",\n\t"lastKnownAccountUuid": "${ACCOUNT}",\n\t"locale": "en-US"\n}\n`)
  outputs.length = 0
  check('reads the signed-in account from config.json', (await files.readAccount(root)) === ACCOUNT, outputs.join(''))
  check('without the token cache beside it ever being printed', !outputs.join('').includes(TOKEN))

  writeFileSync(`${root}/config.json`, `{\n\t"locale": "en-US"\n}\n`)
  check('finds no account when the field is missing', (await files.readAccount(root)) === undefined)
  rmSync(`${root}/config.json`)
  const fromMissing = await files.readAccount(root).catch(error => error)
  check('finds no account when config.json is missing', fromMissing === undefined, String(fromMissing))

  // On one line the whole file is the matching line. grep -o still prints the field alone; findstr cannot, so on
  // Windows the mod must take nothing from it.
  writeFileSync(`${root}/config.json`, `{"oauth:tokenCache":"${TOKEN}","lastKnownAccountUuid": "${ACCOUNT}"}\n`)
  outputs.length = 0
  const fromOneLine = await files.readAccount(root)
  if (isWin) check('takes nothing from a config.json written on one line', fromOneLine === undefined, String(fromOneLine))
  else check('reads a config.json written on one line, still without the token cache', fromOneLine === ACCOUNT && !outputs.join('').includes(TOKEN))
} catch (error) {
  check('ran to the end', false, error.stack)
} finally {
  rmSync(base, { recursive: true, force: true })
}

console.log(failures.length === 0 ? '\nAll file commands behave as the mod expects.' : `\n${failures.length} failed.`)
process.exit(failures.length === 0 ? 0 : 1)
