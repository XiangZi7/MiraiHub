import { i18n } from '@/i18n'
/**
 * 连接配置的持久化。
 *
 * localStorage 保持离线可用。登录自托管账号后，云同步只通过
 * Tauri 加密上传指定的连接配置（含主动保存的凭据）。
 */

import type {
  ConnectionGroup,
  ConnectionGroupDropPosition,
  ConnectionGroupKind,
  ConnectionTagDefinition,
  NewConnection,
  SavedConnection,
  UngroupedPositions,
} from '@/types/connection'
import type { ConnectionTagColor } from '@/types/connection'
import type { ConnectionSnapshot } from '@/utils/connection-backup'
import { groupKindOf, isDockerConnection } from '@/types/connection'
import { DOCKER_UNIX_SOCKET } from '@/utils/docker-connection'

const STORAGE_KEY = 'miraihub.connections.v1'
const GROUP_STORAGE_KEY = 'miraihub.connection-groups.v1'
const UNGROUPED_POSITION_STORAGE_KEY = 'miraihub.ungrouped-positions.v1'
const TAG_STORAGE_KEY = 'miraihub.connection-tags.v1'
const GROUP_KINDS = ['ssh', 'database', 'docker'] as const

/** 通知同一页面内的其他订阅者数据变了 */
const CHANGE_EVENT = 'miraihub:connections-changed'

/**
 * 读全量。
 *
 * 解析失败时返回空数组而不是抛错：存储被手改坏、或换了版本格式，
 * 都不该让整个应用打不开 —— 大不了从空列表重新开始。
 */
function readAll(): SavedConnection[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []

    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []

    return parsed.map(connection => {
      const item = connection as Partial<SavedConnection>
      const tags = Array.isArray(item.tags)
        ? item.tags
            .filter((tag): tag is string => typeof tag === 'string')
            .map(tag => tag.trim())
            .filter(Boolean)
        : []
      const tagColor = isTagColor(item.tagColor) ? item.tagColor : 'green'

      return { ...item, tags, tagColor } as SavedConnection
    })
  } catch (err) {
    console.warn('读取连接配置失败，按空列表处理：', err)
    return []
  }
}

function isTagColor(value: unknown): value is ConnectionTagColor {
  return [
    'red',
    'orange',
    'amber',
    'green',
    'cyan',
    'blue',
    'violet',
    'gray',
  ].includes(String(value))
}

const WATCHED_KEYS = [
  STORAGE_KEY,
  GROUP_STORAGE_KEY,
  UNGROUPED_POSITION_STORAGE_KEY,
  TAG_STORAGE_KEY,
]
/** 各订阅者最近一次刷新时看到的原始字符串，focus 时据此判断内容是否真的变了。 */
const subscriberSnapshots = new Set<Map<string, string | null>>()

function storageSnapshot(): Map<string, string | null> {
  return new Map(WATCHED_KEYS.map(key => [key, localStorage.getItem(key)]))
}

/** 读取途中的规范化回写不派发事件；结果已随本次读取交给调用方，缓存同步跟上。 */
function writeNormalized(key: string, value: string): void {
  localStorage.setItem(key, value)
  for (const seen of subscriberSnapshots) seen.set(key, value)
}

function writeAll(connections: SavedConnection[]): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(connections))
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT))
}

function readGroups(): ConnectionGroup[] {
  try {
    const raw = localStorage.getItem(GROUP_STORAGE_KEY)
    if (!raw) return []

    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []

    return parsed.filter(
      (group): group is ConnectionGroup =>
        typeof group === 'object' &&
        group !== null &&
        typeof group.id === 'string' &&
        typeof group.name === 'string' &&
        GROUP_KINDS.some(kind => kind === group.kind) &&
        typeof group.createdAt === 'number'
    )
  } catch (error) {
    console.warn('读取连接分组失败，按空列表处理：', error)
    return []
  }
}

function readUngroupedPositions(): UngroupedPositions {
  try {
    const raw = localStorage.getItem(UNGROUPED_POSITION_STORAGE_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return {}

    const positions: UngroupedPositions = {}
    for (const kind of GROUP_KINDS) {
      const position = (parsed as Record<string, unknown>)[kind]
      if (
        typeof position === 'number' &&
        Number.isSafeInteger(position) &&
        position >= 0
      )
        positions[kind] = position
    }
    return positions
  } catch (error) {
    console.warn('读取未分组位置失败，按默认顺序处理：', error)
    return {}
  }
}

function writeGroups(
  groups: ConnectionGroup[],
  ungroupedPositions?: UngroupedPositions
): void {
  const previousPositions = ungroupedPositions
    ? localStorage.getItem(UNGROUPED_POSITION_STORAGE_KEY)
    : null
  if (ungroupedPositions)
    localStorage.setItem(
      UNGROUPED_POSITION_STORAGE_KEY,
      JSON.stringify(ungroupedPositions)
    )
  try {
    localStorage.setItem(GROUP_STORAGE_KEY, JSON.stringify(groups))
  } catch (error) {
    // 两项排序信息一同生效，写入失败时不能只留下新的未分组位置。
    if (ungroupedPositions) {
      if (previousPositions === null)
        localStorage.removeItem(UNGROUPED_POSITION_STORAGE_KEY)
      else
        localStorage.setItem(UNGROUPED_POSITION_STORAGE_KEY, previousPositions)
    }
    throw error
  }
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT))
}

function readTags(): ConnectionTagDefinition[] {
  try {
    const raw = localStorage.getItem(TAG_STORAGE_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : []
    const tags = Array.isArray(parsed)
      ? parsed.filter(
          (tag): tag is ConnectionTagDefinition =>
            typeof tag === 'object' &&
            tag !== null &&
            typeof tag.name === 'string' &&
            isTagColor(tag.color) &&
            typeof tag.createdAt === 'number'
        )
      : []

    // 首次升级时把旧连接上的自由文本标签收进共享目录，已有数据无需重建。
    const known = new Set(tags.map(tag => normalizedName(tag.name)))
    let changed = false
    for (const connection of readAll()) {
      for (const name of connection.tags) {
        const key = normalizedName(name)
        if (!key || known.has(key)) continue
        tags.push({
          name: name.trim(),
          color: connection.tagColor,
          createdAt: connection.createdAt,
        })
        known.add(key)
        changed = true
      }
    }

    if (changed) writeNormalized(TAG_STORAGE_KEY, JSON.stringify(tags))

    return tags
  } catch (error) {
    console.warn('读取共享标签失败，按空列表处理：', error)
    return []
  }
}

function writeTags(tags: ConnectionTagDefinition[]): void {
  localStorage.setItem(TAG_STORAGE_KEY, JSON.stringify(tags))
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT))
}

function ensureTags(names: readonly string[], color: ConnectionTagColor): void {
  const tags = readTags()
  const known = new Set(tags.map(tag => normalizedName(tag.name)))
  const additions: ConnectionTagDefinition[] = []

  for (const rawName of names) {
    const name = rawName.trim()
    const key = normalizedName(name)
    if (!key || known.has(key)) continue
    additions.push({ name, color, createdAt: Date.now() })
    known.add(key)
  }

  if (additions.length) writeTags([...tags, ...additions])
}

function normalizedName(name: string): string {
  return name.trim().toLocaleLowerCase()
}

function ensureGroup(
  kind: ConnectionGroupKind,
  name: string
): ConnectionGroup | undefined {
  const trimmed = name.trim()
  if (!trimmed) return undefined

  const groups = readGroups()
  const existing = groups.find(
    group =>
      group.kind === kind &&
      normalizedName(group.name) === normalizedName(trimmed)
  )
  if (existing) return existing

  const group: ConnectionGroup = {
    id: `group-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: trimmed,
    kind,
    createdAt: Date.now(),
  }
  writeGroups([...groups, group])
  return group
}

/** 生成连接 id。时间戳前缀让列表天然按创建顺序有序 */
function newId(): string {
  return `conn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * 按持久化顺序列出全部连接。
 *
 * 最近使用时间只用于 Recent 视图；不能在这里排序，否则每次打开连接都会让
 * 侧栏项目跳到分组首位，破坏稳定的位置记忆和手动整理后的顺序。
 */
export async function list(): Promise<SavedConnection[]> {
  return readAll()
}

export async function listGroups(): Promise<ConnectionGroup[]> {
  const groups = readGroups()
  let changed = false

  // 旧版连接只有 group 字符串，没有独立分组记录；首次读取时自动补齐，
  // 这样旧分组也能重命名、删除，并且连接移走后仍然保留空分组。
  for (const connection of readAll()) {
    const name = connection.group.trim()
    if (!name) continue

    const kind = groupKindOf(connection.kind)
    const exists = groups.some(
      group =>
        group.kind === kind &&
        normalizedName(group.name) === normalizedName(name)
    )
    if (exists) continue

    groups.push({
      id: `group-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      kind,
      createdAt: connection.createdAt,
    })
    changed = true
  }

  if (changed) writeNormalized(GROUP_STORAGE_KEY, JSON.stringify(groups))

  return groups
}

export async function listUngroupedPositions(): Promise<UngroupedPositions> {
  return readUngroupedPositions()
}

export async function listTags(): Promise<ConnectionTagDefinition[]> {
  return readTags().sort((a, b) => a.createdAt - b.createdAt)
}

/** 按 id 取单条 */
export async function get(id: string): Promise<SavedConnection | undefined> {
  return readAll().find(item => item.id === id)
}

/** 新增一条，返回补全了 id 与时间戳的记录 */
export async function create(input: NewConnection): Promise<SavedConnection> {
  ensureGroup(groupKindOf(input.kind), input.group)
  ensureTags(input.tags, input.tagColor)

  const connection: SavedConnection = {
    ...input,
    id: newId(),
    createdAt: Date.now(),
    lastUsedAt: 0,
  }

  writeAll([...readAll(), connection])

  return connection
}

/** 打开 SSH 对应的 Docker，优先复用默认套接字，其次复用已配置的其他端点。 */
export async function dockerForSsh(sshId: string): Promise<SavedConnection> {
  async function findOrCreate(): Promise<SavedConnection> {
    const items = readAll()
    const ssh = items.find(item => item.id === sshId && item.kind === 'ssh')
    if (!ssh) throw new Error(i18n.global.t('SSH 连接已不存在'))
    const linked = items.filter(isDockerConnection).filter(item =>
      item.settings.transport === 'ssh' && item.settings.sshConnectionId === sshId
    )
    const existing = linked.find(item =>
      item.settings.protocol === 'unix' && item.settings.endpoint === DOCKER_UNIX_SOCKET
    ) ?? linked[0]
    if (existing) return existing
    return create({
      name: ssh.name,
      kind: 'docker',
      host: '',
      port: 0,
      username: '',
      group: '',
      description: '',
      tags: [],
      tagColor: ssh.tagColor,
      settings: {
        protocol: 'unix',
        endpoint: DOCKER_UNIX_SOCKET,
        transport: 'ssh',
        sshConnectionId: sshId,
      },
    })
  }
  // 多个工作区窗口同时使用快捷入口时，只保存一份关联配置。
  return globalThis.navigator?.locks
    ? navigator.locks.request('miraihub:docker-for-ssh', findOrCreate)
    : findOrCreate()
}

/** 更新部分字段。id 不存在时静默忽略 —— 并发下另一端可能刚删掉它 */
export async function update(
  id: string,
  patch: Partial<Omit<SavedConnection, 'id'>>
): Promise<void> {
  const existing = readAll().find(item => item.id === id)
  if (existing) {
    const nextKind = patch.kind ?? existing.kind
    const nextGroup = patch.group ?? existing.group
    ensureGroup(groupKindOf(nextKind), nextGroup)
    ensureTags(patch.tags ?? existing.tags, patch.tagColor ?? existing.tagColor)
  }

  writeAll(
    readAll().map(item => (item.id === id ? { ...item, ...patch } : item))
  )
}

/** 删除一条 */
export async function remove(id: string): Promise<void> {
  writeAll(readAll().filter(item => item.id !== id))
}

/** 记一次使用。连接成功时调用，驱动"最近"排序与最近会话列表 */
export async function touch(id: string): Promise<void> {
  await update(id, { lastUsedAt: Date.now() })
}

export async function createGroup(
  kind: ConnectionGroupKind,
  name: string
): Promise<ConnectionGroup | undefined> {
  return ensureGroup(kind, name)
}

export async function renameGroup(id: string, name: string): Promise<void> {
  const trimmed = name.trim()
  if (!trimmed) return

  const groups = readGroups()
  const target = groups.find(group => group.id === id)
  if (!target) return

  const duplicate = groups.some(
    group =>
      group.id !== id &&
      group.kind === target.kind &&
      normalizedName(group.name) === normalizedName(trimmed)
  )
  if (duplicate) return

  const connections = readAll().map(connection =>
    groupKindOf(connection.kind) === target.kind &&
    normalizedName(connection.group) === normalizedName(target.name)
      ? { ...connection, group: trimmed }
      : connection
  )

  writeAll(connections)
  writeGroups(
    groups.map(group => (group.id === id ? { ...group, name: trimmed } : group))
  )
}

/** 同类分组一起排序；未分组只保存位置，不创建可编辑的实体分组。 */
export async function reorderGroup(
  id: string,
  targetId: string,
  position: ConnectionGroupDropPosition
): Promise<void> {
  if (id === targetId) return

  const groups = readGroups()
  const kind =
    groups.find(group => group.id === id)?.kind ??
    GROUP_KINDS.find(kind => id === `ungrouped-${kind}`)
  if (!kind) return

  const positions = readUngroupedPositions()
  const siblings = groups.filter(group => group.kind === kind)
  const nextGroup = siblings[positions[kind] ?? siblings.length]
  const lastGroup = siblings.at(-1)
  const ungroupedId = `ungrouped-${kind}`
  const sortable = [...groups]
  sortable.splice(
    nextGroup
      ? groups.indexOf(nextGroup)
      : lastGroup
        ? groups.indexOf(lastGroup) + 1
        : groups.length,
    0,
    { id: ungroupedId, name: 'Ungrouped', kind, createdAt: 0 }
  )

  const source = sortable.find(group => group.id === id)
  const target = sortable.find(group => group.id === targetId)
  if (!source || !target || source.kind !== target.kind) return

  const reordered = sortable.filter(group => group.id !== id)
  const targetIndex = reordered.findIndex(group => group.id === targetId)
  if (targetIndex === -1) return

  reordered.splice(targetIndex + (position === 'after' ? 1 : 0), 0, source)
  if (reordered.every((group, index) => group.id === sortable[index]?.id))
    return

  positions[kind] = reordered
    .filter(group => group.kind === kind)
    .findIndex(group => group.id === ungroupedId)
  writeGroups(
    reordered.filter(group => group.id !== ungroupedId),
    positions
  )
}

/** 删除分组时保留连接，并统一移回 Ungrouped。 */
export async function removeGroup(id: string): Promise<void> {
  const groups = readGroups()
  const target = groups.find(group => group.id === id)
  if (!target) return

  const positions = readUngroupedPositions()
  const position = positions[target.kind]
  if (position !== undefined) {
    const siblings = groups.filter(group => group.kind === target.kind)
    const index = Math.min(position, siblings.length)
    // 删除前面的实体分组时，未分组继续留在原来的相邻分组之间。
    positions[target.kind] = index - (siblings.indexOf(target) < index ? 1 : 0)
  }

  writeAll(
    readAll().map(connection =>
      groupKindOf(connection.kind) === target.kind &&
      normalizedName(connection.group) === normalizedName(target.name)
        ? { ...connection, group: '' }
        : connection
    )
  )
  writeGroups(
    groups.filter(group => group.id !== id),
    positions
  )
}

/**
 * 订阅变更，返回取消订阅函数。
 *
 * 监听三个来源：
 * - `storage`：其他窗口（连接配置窗口是独立 window）的改动
 * - 自定义事件：本窗口自己的改动 —— storage 事件按规范不会派发给发起改动的那个窗口
 * - `focus`：兜底。跨 WebView 窗口的 storage 事件在各平台的 webview 实现上不完全可靠，
 *   而"配置窗口关掉、主窗重新拿到焦点"恰好就是需要刷新的那一刻
 */
export function subscribe(handler: () => void): () => void {
  // 本窗口的写入都会派发 CHANGE_EVENT，经 notify 同步更新缓存，focus 时不会重复刷新。
  const seen = storageSnapshot()
  subscriberSnapshots.add(seen)
  const notify = (): void => {
    for (const key of WATCHED_KEYS) seen.set(key, localStorage.getItem(key))
    handler()
  }
  const onStorage = (event: StorageEvent): void => {
    if (event.key === null || WATCHED_KEYS.includes(event.key)) notify()
  }
  // focus 只是兜底：内容与上次一致时跳过，避免整份解析并替换 store。
  const onFocus = (): void => {
    if (WATCHED_KEYS.some(key => localStorage.getItem(key) !== seen.get(key)))
      notify()
  }

  window.addEventListener('storage', onStorage)
  window.addEventListener(CHANGE_EVENT, notify)
  window.addEventListener('focus', onFocus)

  return () => {
    subscriberSnapshots.delete(seen)
    window.removeEventListener('storage', onStorage)
    window.removeEventListener(CHANGE_EVENT, notify)
    window.removeEventListener('focus', onFocus)
  }
}

/** 连接备份只包含连接、分组、标签；AI 密钥与查询记录不在此范围。 */
export async function backupSnapshot(): Promise<ConnectionSnapshot> {
  return {
    connections: readAll(),
    groups: await listGroups(),
    tags: readTags(),
  }
}

/** 云端全量替换前校验本机存储，防止把损坏或不认识的记录当作删除上传。 */
export function snapshotForSync(): ConnectionSnapshot & {
  ungroupedPositions: UngroupedPositions
  missingConnections: boolean
} {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    const items = JSON.parse(raw ?? '[]')
    const groups = JSON.parse(localStorage.getItem(GROUP_STORAGE_KEY) ?? '[]')
    const tags = JSON.parse(localStorage.getItem(TAG_STORAGE_KEY) ?? '[]')
    const ungroupedPositions = JSON.parse(
      localStorage.getItem(UNGROUPED_POSITION_STORAGE_KEY) ?? '{}'
    )
    const connections = readAll()
    // 保留原始分组、标签、排序，交给快照解析器严格校验。不能使用界面容错过滤后的列表。
    if (
      !Array.isArray(items) ||
      items.length !== connections.length ||
      !Array.isArray(groups) ||
      !Array.isArray(tags) ||
      !ungroupedPositions ||
      typeof ungroupedPositions !== 'object' ||
      Array.isArray(ungroupedPositions) ||
      Object.keys(ungroupedPositions).some(
        kind => !GROUP_KINDS.includes(kind as ConnectionGroupKind)
      )
    )
      throw new Error()
    return {
      connections,
      groups,
      tags,
      ungroupedPositions,
      missingConnections: raw === null,
    }
  } catch {
    throw new Error(i18n.global.t('本机连接配置损坏，请检查后重试'))
  }
}

/** 预览后再次检查当前配置；云同步另含未分组的排序，写入失败时一起回滚。 */
export function applyBackupSnapshot(
  expected: ConnectionSnapshot & { ungroupedPositions?: UngroupedPositions },
  next: ConnectionSnapshot & { ungroupedPositions?: UngroupedPositions }
): void {
  const current = expected.ungroupedPositions
    ? snapshotForSync()
    : {
        connections: readAll(),
        groups: readGroups(),
        tags: readTags(),
      }
  if (JSON.stringify(current) !== JSON.stringify(expected))
    throw new Error(
      i18n.global.t('预览后连接配置发生变化，请重新读取备份并预览')
    )
  const keys = [STORAGE_KEY, GROUP_STORAGE_KEY, TAG_STORAGE_KEY]
  if (next.ungroupedPositions) keys.push(UNGROUPED_POSITION_STORAGE_KEY)
  const before = keys.map(key => localStorage.getItem(key))
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next.connections))
    localStorage.setItem(GROUP_STORAGE_KEY, JSON.stringify(next.groups))
    localStorage.setItem(TAG_STORAGE_KEY, JSON.stringify(next.tags))
    if (next.ungroupedPositions)
      localStorage.setItem(
        UNGROUPED_POSITION_STORAGE_KEY,
        JSON.stringify(next.ungroupedPositions)
      )
  } catch (error) {
    keys.forEach((key, index) => {
      const value = before[index]
      if (value === null || value === undefined) localStorage.removeItem(key)
      else localStorage.setItem(key, value)
    })
    throw error
  }
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT))
}
