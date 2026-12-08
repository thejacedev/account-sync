import { expect, test } from 'claude-code/testing'

import { syncAccounts, type DirEntry, type Io } from '../hooks/sync'

const ROOT = '/c'
const STATE = '/state.json'
const A = `${ROOT}/claude-code-sessions/aaaa/org-a`
const B = `${ROOT}/claude-code-sessions/bbbb/org-b`
const CROSS = `${ROOT}/claude-code-sessions/aaaa/org-b`
const PRESETS = `${ROOT}/ccd-session-presets.json`

const record = (fields: Record<string, unknown>) => JSON.stringify({ createdAt: 1, lastActivityAt: 1, ...fields })

const fixture = () => ({
  [`${A}/local_a1.json`]: record({
    sessionId: 'local_a1',
    cliSessionId: 'cli-a',
    title: 'Active work',
    envScopeId: 'env-a',
    startedFromEnvironmentId: 'env-a',
    bridgeSessionIds: ['bridge-a'],
    remoteMcpServersConfig: [{ name: 'a-mail' }],
    lastActivityAt: 100,
  }),
  [`${A}/local_a2.json`]: record({ sessionId: 'local_a2', title: 'Old work', isArchived: true, envScopeId: 'builtin_local' }),
  [`${A}/archived-sessions.idx`]: JSON.stringify({ v: 1, archived: ['local_a2'] }),
  [`${A}/backlog/tasks.json`]: JSON.stringify({ version: 1, items: [{ id: 'todo_1', title: 'Later' }] }),
  [`${CROSS}/scheduled-tasks.json`]: JSON.stringify({ scheduledTasks: [] }),
  [`${B}/local_b1.json`]: record({
    sessionId: 'local_b1',
    cliSessionId: 'cli-b',
    title: 'B work',
    envScopeId: 'env-b',
    remoteMcpServersConfig: [{ name: 'b-drive' }],
    lastActivityAt: 50,
  }),
  [`${B}/archived-sessions.idx`]: JSON.stringify({ v: 1, archived: [] }),
  [PRESETS]: JSON.stringify({
    byAccount: {
      aaaa: {
        presets: [
          { id: 'env-a', name: 'proj', target: { kind: 'local', cwd: '/p' } },
          { id: 'env-a2', name: 'only-a', target: { kind: 'local', cwd: '/q' } },
        ],
      },
      bbbb: { presets: [{ id: 'env-b', name: 'proj', target: { kind: 'local', cwd: '/p' } }] },
    },
  }),
})

const memoryIo = (files: Record<string, string>) => {
  let clock = 1
  const store = new Map(Object.entries(files).map(([path, text]) => [path, { text, mtimeMs: clock }]))
  const writes: string[] = []
  const io: Io = {
    list: async path => {
      const prefix = `${path}/`
      const entries = new Map<string, DirEntry>()
      store.forEach(({ mtimeMs }, file) => {
        if (!file.startsWith(prefix)) return
        const rest = file.slice(prefix.length)
        const slash = rest.indexOf('/')
        const name = slash < 0 ? rest : rest.slice(0, slash)
        entries.set(name, { name, kind: slash < 0 ? 'file' : 'dir', mtimeMs: slash < 0 ? mtimeMs : 0 })
      })

      return entries.size > 0 ? [...entries.values()] : undefined
    },
    read: async path => store.get(path)?.text,
    write: async (path, text) => {
      clock += 1
      store.set(path, { text, mtimeMs: clock })
      writes.push(path)
    },
    remove: async path => {
      store.delete(path)
      writes.push(`rm ${path}`)
    },
  }
  const json = (path: string) => JSON.parse(store.get(path)?.text ?? 'null')
  const edit = (path: string, fields: Record<string, unknown>) => {
    clock += 1
    store.set(path, { text: JSON.stringify({ ...json(path), ...fields }), mtimeMs: clock })
  }

  return { io, store, writes, json, edit }
}

const SIGNED_IN_BY_CLI: Record<string, string> = { 'cli-a': 'aaaa', 'cli-b': 'bbbb' }

const run = (io: Io, activeCliSessionId: string, isDryRun = false) =>
  syncAccounts(io, {
    root: ROOT,
    statePath: STATE,
    signedInAccount: SIGNED_IN_BY_CLI[activeCliSessionId],
    activeCliSessionId,
    isDryRun,
    now: 1,
  })

test('copies sessions, projects and backlog into the other account only', async () => {
  const disk = memoryIo(fixture())
  const report = await run(disk.io, 'cli-a')

  expect(report.activeAccount).toBe('aaaa')
  const copy = disk.json(`${B}/local_a1.json`)
  expect(copy.title).toBe('Active work')
  expect(copy.envScopeId).toBe('env-b')
  expect(copy.startedFromEnvironmentId).toBe('env-b')
  expect(copy.bridgeSessionIds).toBeUndefined()
  expect(copy.remoteMcpServersConfig).toEqual([{ name: 'b-drive' }])
  expect(disk.json(`${B}/archived-sessions.idx`).archived).toEqual(['local_a2'])
  expect(disk.json(`${B}/backlog/tasks.json`).items.map((item: { id: string }) => item.id)).toEqual(['todo_1'])
  const presets = disk.json(PRESETS).byAccount
  expect(presets.bbbb.presets.map((preset: { id: string }) => preset.id)).toEqual(['env-b', 'env-a2'])
  expect(presets.aaaa.presets).toHaveLength(2)
  expect(disk.writes.filter(path => path.startsWith(A) || path.startsWith(CROSS))).toEqual([])
  expect(disk.store.has(`${A}/local_b1.json`)).toBe(false)
})

test('a second run with nothing changed writes only its state', async () => {
  const disk = memoryIo(fixture())
  await run(disk.io, 'cli-a')
  disk.writes.length = 0
  const report = await run(disk.io, 'cli-a')

  expect(report.sessions).toEqual([])
  expect(report.projects).toEqual([])
  expect(disk.writes).toEqual([STATE])
})

test('a dry run writes nothing', async () => {
  const disk = memoryIo(fixture())
  const report = await run(disk.io, 'cli-a', true)

  expect(report.sessions[0]?.created).toEqual(['Active work', 'Old work'])
  expect(disk.writes).toEqual([])
})

test('a session deleted where it started removes only the copies this plugin made', async () => {
  const disk = memoryIo(fixture())
  await run(disk.io, 'cli-a')
  disk.store.delete(`${A}/local_a2.json`)
  const report = await run(disk.io, 'cli-a')

  expect(disk.store.has(`${B}/local_a2.json`)).toBe(false)
  expect(disk.json(`${B}/archived-sessions.idx`).archived).toEqual([])
  expect(report.sessions[0]?.removed).toEqual(['Old work'])
  expect(disk.store.has(`${B}/local_b1.json`)).toBe(true)
})

test('a copy used in the other account flows back with the first account fields kept', async () => {
  const disk = memoryIo(fixture())
  await run(disk.io, 'cli-a')
  disk.edit(`${B}/local_a1.json`, { title: 'Renamed in B', lastFocusedAt: 500, remoteMcpServersConfig: [{ name: 'b-new' }] })
  await run(disk.io, 'cli-b')

  const original = disk.json(`${A}/local_a1.json`)
  expect(original.title).toBe('Renamed in B')
  expect(original.remoteMcpServersConfig).toEqual([{ name: 'a-mail' }])
  expect(original.bridgeSessionIds).toEqual(['bridge-a'])
  expect(original.envScopeId).toBe('env-a')
  expect(disk.json(`${A}/local_b1.json`).envScopeId).toBe('env-a')
})

test('a copy of this session in another account never makes that account the active one', async () => {
  const disk = memoryIo(fixture())
  // The copy of local_b1 lands in A, which lists before B.
  await run(disk.io, 'cli-b')
  disk.writes.length = 0
  disk.edit(`${B}/local_b1.json`, { lastActivityAt: 200 })
  const report = await run(disk.io, 'cli-b')

  expect(report.activeAccount).toBe('bbbb')
  expect(disk.writes.filter(path => path.startsWith(B))).toEqual([])
  expect(disk.json(`${A}/local_b1.json`).lastActivityAt).toBe(200)
})

test('nothing is written when this session is in no account folder', async () => {
  const disk = memoryIo(fixture())
  const report = await run(disk.io, 'cli-terminal')

  expect(report.skipped).toBeDefined()
  expect(disk.writes).toEqual([STATE])
})
