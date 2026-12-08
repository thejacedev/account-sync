// Copies the desktop app's per-account Code tab data (sessions, archive index,
// projects, backlog) into every other account's folder. All file access goes
// through Io, so tests run it in memory and register.ts runs it on `$`.

export type DirEntry = { name: string; kind: 'file' | 'dir' | 'other'; mtimeMs: number }

export type Io = {
  list: (path: string) => Promise<DirEntry[] | undefined>
  read: (path: string) => Promise<string | undefined>
  write: (path: string, text: string) => Promise<void>
  remove: (path: string) => Promise<void>
}

export type SyncOptions = {
  root: string
  statePath: string
  signedInAccount: string | undefined
  activeCliSessionId: string
  isDryRun: boolean
  now: number
}

export type FolderReport = { account: string; created: string[]; updated: string[]; removed: string[] }

export type SyncReport = {
  ranAt: number
  isDryRun: boolean
  skipped?: string
  activeAccount?: string
  sessions: FolderReport[]
  projects: { account: string; added: string[] }[]
  backlog: { account: string; added: number }[]
}

type Json = Record<string, any>

type RecordInfo = {
  mtimeMs: number
  stamp: number
  hash: string
  cliIds: string[]
  isArchived: boolean
  title: string
}

type SessionFile = { fileName: string; path: string; mtimeMs: number; info?: RecordInfo }

type Folder = {
  account: string
  key: string
  path: string
  files: Map<string, SessionFile>
  tombstones: Set<string>
}

type Holder = { folder: Folder; file: SessionFile; info: RecordInfo }

type SyncState = {
  version: 1
  files: Record<string, RecordInfo>
  seen: Record<string, string[]>
  made: Record<string, string[]>
  deleted: { sessions: string[]; presets: string[]; backlog: string[] }
  lastReport?: SyncReport
}

const SESSIONS_DIR = 'claude-code-sessions'
const PRESETS_FILE = 'ccd-session-presets.json'
const ARCHIVE_INDEX = 'archived-sessions.idx'
const BACKLOG_FILE = 'backlog/tasks.json'
const RECORD_NAME = /^local_[0-9a-f-]+\.json$/
const TOMBSTONE_NAME = /^deleted_([0-9a-f-]+)$/
const LOCAL_ENVIRONMENT = 'builtin_local'
// Fields that point at one account's own connectors, environments, bridges or tasks.
const ACCOUNT_FIELDS = [
  'remoteMcpServersConfig',
  'bridgeSessionIds',
  'scheduledTaskId',
  'envScopeId',
  'startedFromEnvironmentId',
]
// A folder that loses more than half its sessions at once reads as unreadable, not deleted.
const MAX_VANISHED_SHARE = 0.5
const MIN_VANISHED_FOR_GUARD = 5

const parseJson = (text: string | undefined): any => {
  if (text === undefined) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const hashText = (text: string) => {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }

  return (hash >>> 0).toString(16)
}

const numberOrZero = (value: unknown) => (typeof value === 'number' ? value : 0)

const withoutAccountFields = (record: Json) => {
  const copy: Json = { ...record }
  ACCOUNT_FIELDS.forEach(field => delete copy[field])

  return copy
}

const keepAccountFields = (source: Json, existing: Json) => {
  const record = withoutAccountFields(source)
  ACCOUNT_FIELDS.forEach(field => {
    if (field in existing) record[field] = existing[field]
  })

  return record
}

const describeRecord = (record: Json, mtimeMs: number): RecordInfo => {
  const priorIds = Array.isArray(record.priorCliSessionIds) ? record.priorCliSessionIds : []

  return {
    mtimeMs,
    stamp: Math.max(
      numberOrZero(record.createdAt),
      numberOrZero(record.lastActivityAt),
      numberOrZero(record.lastFocusedAt),
    ),
    hash: hashText(JSON.stringify(withoutAccountFields(record))),
    cliIds: [record.cliSessionId, ...priorIds].filter((id): id is string => typeof id === 'string'),
    isArchived: record.isArchived === true,
    title: String(record.title ?? record.sessionId ?? 'untitled'),
  }
}

const isNewerThan = (holder: Holder, current: SessionFile & { info: RecordInfo }) =>
  holder.info.stamp > current.info.stamp ||
  (holder.info.stamp === current.info.stamp &&
    holder.info.hash !== current.info.hash &&
    holder.file.mtimeMs > current.mtimeMs)

const presetKey = (preset: Json) => JSON.stringify(preset?.target ?? preset?.id ?? null)

const emptyState = (): SyncState => ({
  version: 1,
  files: {},
  seen: {},
  made: {},
  deleted: { sessions: [], presets: [], backlog: [] },
})

const loadState = (text: string | undefined): SyncState => {
  const parsed = parseJson(text)
  if (parsed?.version !== 1) return emptyState()
  const empty = emptyState()

  return { ...empty, ...parsed, deleted: { ...empty.deleted, ...parsed.deleted } }
}

class AccountSync {
  private readonly report: SyncReport
  private readonly nextFiles: Record<string, RecordInfo> = {}
  private readonly folderReports = new Map<string, FolderReport>()
  private readonly archiveChanges = new Map<string, Map<string, boolean>>()
  private readonly connectorCache = new Map<string, unknown>()
  private readonly presetIdByKey = new Map<string, Map<string, string>>()
  private readonly presetKeyById = new Map<string, Map<string, string>>()
  private folders: Folder[] = []
  private targets: Folder[] = []

  constructor(
    private readonly io: Io,
    private readonly options: SyncOptions,
    private readonly state: SyncState,
  ) {
    this.report = { ranAt: options.now, isDryRun: options.isDryRun, sessions: [], projects: [], backlog: [] }
  }

  async run() {
    this.folders = await this.loadFolders()
    // Copies carry this session's cli id too, so the app's signed-in account decides and the record only confirms it.
    const { signedInAccount, activeCliSessionId } = this.options
    const active = this.folders.find(
      folder =>
        folder.account === signedInAccount &&
        [...folder.files.values()].some(file => file.info?.cliIds.includes(activeCliSessionId)),
    )
    if (!active) return this.finish(`this session is not in the signed-in account's folder`)
    this.report.activeAccount = active.account
    this.targets = this.folders.filter(folder => folder.account !== active.account)
    if (this.targets.length === 0) return this.finish('no other account has used the Code tab on this computer yet')
    await this.syncProjects()
    await this.syncSessions()
    await this.syncBacklog()

    return this.finish()
  }

  private async finish(skipped?: string) {
    if (skipped) this.report.skipped = skipped
    if (!this.options.isDryRun) {
      this.state.files = this.nextFiles
      this.state.lastReport = this.report
      await this.io.write(this.options.statePath, JSON.stringify(this.state))
    }

    return this.report
  }

  private async loadFolders() {
    const folders: Folder[] = []
    const sessionsRoot = `${this.options.root}/${SESSIONS_DIR}`
    for (const account of (await this.io.list(sessionsRoot)) ?? []) {
      if (account.kind !== 'dir') continue
      for (const org of (await this.io.list(`${sessionsRoot}/${account.name}`)) ?? []) {
        if (org.kind !== 'dir') continue
        const folder = await this.loadFolder(account.name, `${account.name}/${org.name}`)
        if (folder) folders.push(folder)
      }
    }

    return folders
  }

  // Only a folder holding sessions or an archive index is one the app lists.
  private async loadFolder(account: string, key: string): Promise<Folder | undefined> {
    const path = `${this.options.root}/${SESSIONS_DIR}/${key}`
    const entries = (await this.io.list(path)) ?? []
    const isPopulated = entries.some(entry => entry.name === ARCHIVE_INDEX || RECORD_NAME.test(entry.name))
    if (!isPopulated) return undefined
    const files = new Map<string, SessionFile>()
    const tombstones = new Set<string>()
    for (const entry of entries) {
      const tombstone = TOMBSTONE_NAME.exec(entry.name)
      if (tombstone) tombstones.add(`local_${tombstone[1]}`)
      if (entry.kind !== 'file' || !RECORD_NAME.test(entry.name)) continue
      const filePath = `${path}/${entry.name}`
      const info = await this.readInfo(`${key}/${entry.name}`, filePath, entry.mtimeMs)
      files.set(entry.name.slice(0, -'.json'.length), { fileName: entry.name, path: filePath, mtimeMs: entry.mtimeMs, info })
    }

    return { account, key, path, files, tombstones }
  }

  private async readInfo(cacheKey: string, path: string, mtimeMs: number) {
    const cached = this.state.files[cacheKey]
    if (cached && cached.mtimeMs === mtimeMs) {
      this.nextFiles[cacheKey] = cached

      return cached
    }
    const record = parseJson(await this.io.read(path))
    if (!record) return undefined
    const info = describeRecord(record, mtimeMs)
    this.nextFiles[cacheKey] = info

    return info
  }

  // Projects first, so copied sessions can point at the target's project ids.
  private async syncProjects() {
    const path = `${this.options.root}/${PRESETS_FILE}`
    const text = await this.io.read(path)
    const file = parseJson(text)
    const byAccount: Json | undefined = file?.byAccount
    if (text === undefined || !byAccount || typeof byAccount !== 'object') return
    const deleted = new Set(this.state.deleted.presets)
    const newestByKey = new Map<string, Json>()
    for (const [account, entry] of Object.entries<Json>(byAccount)) {
      const presets: Json[] = Array.isArray(entry?.presets) ? entry.presets : []
      const keys = new Set(presets.map(presetKey))
      // A project this plugin added can vanish when the app rewrites the file, so only originals count as deleted.
      const made = new Set(this.state.made[`presets:${account}`] ?? [])
      const seen = this.state.seen[`presets:${account}`] ?? []
      seen.filter(key => !keys.has(key) && !made.has(key)).forEach(key => deleted.add(key))
      presets.forEach(preset => {
        const newest = newestByKey.get(presetKey(preset))
        if (!newest || numberOrZero(preset.lastUsedAt) > numberOrZero(newest.lastUsedAt)) {
          newestByKey.set(presetKey(preset), preset)
        }
      })
    }
    let isChanged = false
    for (const account of new Set(this.targets.map(folder => folder.account))) {
      const presets = byAccount[account]?.presets
      if (!Array.isArray(presets)) continue
      const keys = new Set(presets.map(presetKey))
      const ids = new Set(presets.map(preset => preset?.id))
      const missing = [...newestByKey.entries()].filter(
        ([key, preset]) => !keys.has(key) && !deleted.has(key) && !ids.has(preset.id),
      )
      if (missing.length === 0) continue
      missing.forEach(([key, preset]) => {
        presets.push({ ...preset })
        this.remember('made', `presets:${account}`, key)
      })
      this.report.projects.push({ account, added: missing.map(([key, preset]) => String(preset.name ?? key)) })
      isChanged = true
    }
    for (const [account, entry] of Object.entries<Json>(byAccount)) {
      const presets: Json[] = Array.isArray(entry?.presets) ? entry.presets : []
      this.state.seen[`presets:${account}`] = presets.map(presetKey)
      this.presetIdByKey.set(account, new Map(presets.map(preset => [presetKey(preset), preset.id])))
      this.presetKeyById.set(account, new Map(presets.map(preset => [preset.id, presetKey(preset)])))
    }
    this.state.deleted.presets = [...deleted]
    if (!isChanged || this.options.isDryRun) return
    await this.io.write(`${path}.account-sync.bak`, text)
    await this.io.write(path, JSON.stringify(file, null, '\t'))
  }

  private async syncSessions() {
    const deleted = this.detectDeletedSessions()
    const ids = new Set<string>()
    this.folders.forEach(folder => folder.files.forEach((_, id) => ids.add(id)))
    for (const id of ids) {
      if (deleted.has(id)) {
        await this.removeCopies(id)
        continue
      }
      const holder = this.newestHolder(id)
      if (!holder) continue
      for (const target of this.targets) await this.pushSession(id, holder, target)
    }
    for (const target of this.targets) await this.writeArchiveIndex(target)
    this.folders.forEach(folder => {
      this.state.seen[`sessions:${folder.key}`] = [...folder.files.keys()]
    })
    this.state.deleted.sessions = [...deleted]
    this.report.sessions = [...this.folderReports.values()].filter(
      report => report.created.length + report.updated.length + report.removed.length > 0,
    )
  }

  private detectDeletedSessions() {
    const deleted = new Set(this.state.deleted.sessions)
    for (const folder of this.folders) {
      folder.tombstones.forEach(id => deleted.add(id))
      const seen = this.state.seen[`sessions:${folder.key}`] ?? []
      const vanished = seen.filter(id => !folder.files.has(id))
      const isSuspicious =
        vanished.length >= MIN_VANISHED_FOR_GUARD && vanished.length > seen.length * MAX_VANISHED_SHARE
      if (!isSuspicious) vanished.forEach(id => deleted.add(id))
    }

    return deleted
  }

  private newestHolder(id: string) {
    let newest: Holder | undefined
    for (const folder of this.folders) {
      const file = folder.files.get(id)
      if (!file?.info) continue
      const isNewer =
        !newest ||
        file.info.stamp > newest.info.stamp ||
        (file.info.stamp === newest.info.stamp && file.mtimeMs > newest.file.mtimeMs)
      if (isNewer) newest = { folder, file, info: file.info }
    }

    return newest
  }

  private async pushSession(id: string, holder: Holder, target: Folder) {
    if (target.key === holder.folder.key || target.tombstones.has(id)) return
    const current = target.files.get(id)
    if (current && !current.info) return
    if (current?.info && !isNewerThan(holder, { ...current, info: current.info })) return
    const source = parseJson(await this.io.read(holder.file.path))
    if (!source) return
    const existing = current ? parseJson(await this.io.read(current.path)) : undefined
    if (current && !existing) return
    const record = existing
      ? keepAccountFields(source, existing)
      : await this.adoptRecord(source, holder.folder.account, target)
    const path = `${target.path}/${holder.file.fileName}`
    if (!this.options.isDryRun) await this.io.write(path, JSON.stringify(record))
    target.files.set(id, { fileName: holder.file.fileName, path, mtimeMs: -1, info: { ...holder.info, mtimeMs: -1 } })
    if (!current) this.remember('made', `sessions:${target.key}`, id)
    this.folderReport(target)[current ? 'updated' : 'created'].push(holder.info.title)
    if (current?.info?.isArchived !== holder.info.isArchived) this.archiveChange(target, id, holder.info.isArchived)
  }

  // A first copy takes the target account's own connectors and project ids.
  private async adoptRecord(source: Json, sourceAccount: string, target: Folder) {
    const record = withoutAccountFields(source)
    record.remoteMcpServersConfig = (await this.connectorsOf(target)) ?? source.remoteMcpServersConfig ?? []
    if (typeof source.envScopeId === 'string') {
      record.envScopeId = this.mapEnvironment(source.envScopeId, sourceAccount, target.account) ?? LOCAL_ENVIRONMENT
    }
    if ('startedFromEnvironmentId' in source) {
      const started = source.startedFromEnvironmentId
      record.startedFromEnvironmentId =
        typeof started === 'string' ? (this.mapEnvironment(started, sourceAccount, target.account) ?? null) : started
    }

    return record
  }

  private mapEnvironment(id: string, fromAccount: string, toAccount: string) {
    if (id === LOCAL_ENVIRONMENT) return id
    const key = this.presetKeyById.get(fromAccount)?.get(id)

    return key === undefined ? undefined : this.presetIdByKey.get(toAccount)?.get(key)
  }

  private async connectorsOf(target: Folder) {
    if (this.connectorCache.has(target.key)) return this.connectorCache.get(target.key)
    const made = new Set(this.state.made[`sessions:${target.key}`] ?? [])
    let newest: SessionFile | undefined
    for (const [id, file] of target.files) {
      if (!file.info || made.has(id) || file.mtimeMs < 0) continue
      if (!newest?.info || file.info.stamp > newest.info.stamp) newest = file
    }
    const connectors = newest ? parseJson(await this.io.read(newest.path))?.remoteMcpServersConfig : undefined
    this.connectorCache.set(target.key, connectors)

    return connectors
  }

  // A deleted session leaves only the copies this plugin made; natives stay.
  private async removeCopies(id: string) {
    for (const target of this.targets) {
      const file = target.files.get(id)
      const made = this.state.made[`sessions:${target.key}`] ?? []
      if (!file || !made.includes(id)) continue
      if (!this.options.isDryRun) await this.io.remove(file.path)
      target.files.delete(id)
      this.state.made[`sessions:${target.key}`] = made.filter(madeId => madeId !== id)
      this.folderReport(target).removed.push(file.info?.title ?? id)
      this.archiveChange(target, id, false)
    }
  }

  private async writeArchiveIndex(target: Folder) {
    const changes = this.archiveChanges.get(target.key)
    if (!changes?.size) return
    const path = `${target.path}/${ARCHIVE_INDEX}`
    const index: Json = parseJson(await this.io.read(path)) ?? { v: 1, archived: [] }
    const before: string[] = Array.isArray(index.archived) ? index.archived : []
    const archived = new Set(before)
    changes.forEach((isArchived, id) => (isArchived ? archived.add(id) : archived.delete(id)))
    const after = [...archived].sort()
    if (JSON.stringify(after) === JSON.stringify([...before].sort())) return
    if (!this.options.isDryRun) await this.io.write(path, JSON.stringify({ ...index, archived: after }))
  }

  private async syncBacklog() {
    const deleted = new Set(this.state.deleted.backlog)
    const fileByFolder = new Map<string, Json>()
    const itemById = new Map<string, Json>()
    for (const folder of this.folders) {
      const file = parseJson(await this.io.read(`${folder.path}/${BACKLOG_FILE}`))
      if (!Array.isArray(file?.items)) continue
      fileByFolder.set(folder.key, file)
      const ids = new Set(file.items.map((item: Json) => item?.id))
      const seen = this.state.seen[`backlog:${folder.key}`] ?? []
      seen.filter(id => !ids.has(id)).forEach(id => deleted.add(id))
      file.items.forEach((item: Json) => {
        if (typeof item?.id === 'string' && !itemById.has(item.id)) itemById.set(item.id, item)
      })
    }
    for (const target of this.targets) {
      const file = fileByFolder.get(target.key) ?? { version: 1, items: [] }
      const ids = new Set(file.items.map((item: Json) => item?.id))
      const missing = [...itemById.values()].filter(item => !ids.has(item.id) && !deleted.has(item.id))
      if (missing.length === 0) continue
      file.items.push(...missing.map(item => ({ ...item })))
      fileByFolder.set(target.key, file)
      this.report.backlog.push({ account: target.account, added: missing.length })
      if (!this.options.isDryRun) await this.io.write(`${target.path}/${BACKLOG_FILE}`, JSON.stringify(file))
    }
    this.folders.forEach(folder => {
      const items = fileByFolder.get(folder.key)?.items ?? []
      this.state.seen[`backlog:${folder.key}`] = items.map((item: Json) => item?.id)
    })
    this.state.deleted.backlog = [...deleted]
  }

  private remember(kind: 'made', key: string, value: string) {
    const values = this.state[kind][key] ?? []
    if (!values.includes(value)) values.push(value)
    this.state[kind][key] = values
  }

  private folderReport(target: Folder) {
    const existing = this.folderReports.get(target.key)
    if (existing) return existing
    const report: FolderReport = { account: target.account, created: [], updated: [], removed: [] }
    this.folderReports.set(target.key, report)

    return report
  }

  private archiveChange(target: Folder, id: string, isArchived: boolean) {
    const changes = this.archiveChanges.get(target.key) ?? new Map<string, boolean>()
    changes.set(id, isArchived)
    this.archiveChanges.set(target.key, changes)
  }
}

export const syncAccounts = async (io: Io, options: SyncOptions) =>
  new AccountSync(io, options, loadState(await io.read(options.statePath))).run()

export const readLastReport = async (io: Io, statePath: string) => loadState(await io.read(statePath)).lastReport

const shortAccount = (account: string) => account.slice(0, 8)

const titlesPreview = (titles: string[]) => {
  const shown = titles.slice(0, 3).map(title => `"${title}"`).join(', ')

  return titles.length > 3 ? `${shown} and ${titles.length - 3} more` : shown
}

export const countChanges = (report: SyncReport) => ({
  sessions: report.sessions.reduce((sum, folder) => sum + folder.created.length + folder.updated.length, 0),
  projects: report.projects.reduce((sum, account) => sum + account.added.length, 0),
  backlog: report.backlog.reduce((sum, account) => sum + account.added, 0),
})

export const summarizeReport = (report: SyncReport) => {
  const { sessions, projects } = countChanges(report)
  if (sessions === 0 && projects === 0) return undefined
  const parts = [sessions > 0 && `${sessions} sessions`, projects > 0 && `${projects} projects`].filter(Boolean)

  return `Synced ${parts.join(' and ')} to your other accounts`
}

export const describeReport = (report: SyncReport) => {
  const heading = report.isDryRun ? 'Dry run, nothing was written.' : 'Account sync ran.'
  if (report.skipped) return `${heading} Nothing synced: ${report.skipped}.`
  const lines = [heading, `Active account: ${shortAccount(report.activeAccount ?? '?')} (never written while you use it).`]
  report.sessions.forEach(folder => {
    const counts = `${folder.created.length} new, ${folder.updated.length} updated, ${folder.removed.length} removed`
    const titles = titlesPreview([...folder.created, ...folder.updated])
    lines.push(`- ${shortAccount(folder.account)} sessions: ${counts}${titles ? ` (${titles})` : ''}`)
  })
  report.projects.forEach(account => {
    lines.push(`- ${shortAccount(account.account)} projects added: ${account.added.join(', ')}`)
  })
  report.backlog.forEach(account => {
    lines.push(`- ${shortAccount(account.account)} backlog items added: ${account.added}`)
  })
  if (lines.length === 2) lines.push('Everything was already in sync.')

  return lines.join('\n')
}
