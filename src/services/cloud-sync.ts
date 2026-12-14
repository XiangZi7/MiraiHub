import * as cloud from '@/api/cloud'
import { applyBackupSnapshot, snapshotForSync } from '@/api/connections'
import { settingsSnapshot } from '@/composables/useSettings'
import { i18n } from '@/i18n'
import type { SavedConnection } from '@/types/connection'
import type { SshAuthMethod } from '@/types/ssh'
import {
  parseCloudSnapshot,
  type CloudSnapshot,
} from '@/utils/connection-backup'

export const SYNC_KEY = 'miraihub.cloud-sync.v1'

interface Checkpoint {
  server: string
  userId: string
  hadConnections: boolean
  etag: string | null
  digest: string
  lastSyncedAt: number
}

export interface SyncConflict {
  localCount: number
  remoteCount: number
  otherAccount: boolean
  startupCommands: { name: string; command: string }[]
  digest: string
  etag: string | null
  server: string
  userId: string
}

/** 本机连接只有一份，因此也只记最后一次归属；换账号时不能套用更早的同步记录。 */
export function checkpoint(): Checkpoint | null {
  const raw = localStorage.getItem(SYNC_KEY)
  if (!raw) return null
  try {
    const value = JSON.parse(raw)
    if (
      typeof value.server === 'string' &&
      typeof value.userId === 'string' &&
      typeof value.digest === 'string' &&
      typeof value.lastSyncedAt === 'number' &&
      (value.etag === null || typeof value.etag === 'string')
    )
      return value
  } catch {
    // 归属信息损坏时禁止自动覆盖任何一端。
  }
  throw new Error(i18n.global.t('本机连接配置损坏，请检查后重试'))
}

/** 首次绑定本机数据时先记下归属，避免首次同步中断后改用其他账号误上传。 */
export function bindAccount(account: cloud.CloudSession): void {
  if (!checkpoint()) {
    const initial: Checkpoint = {
      server: account.server,
      userId: account.user.id,
      hadConnections: false,
      digest: '',
      etag: null,
      lastSyncedAt: 0,
    }
    localStorage.setItem(SYNC_KEY, JSON.stringify(initial))
  }
}

/** 本地终端和 RDP 属于单机配置，不复制其启动脚本或设备绑定的凭据。 */
function localOnly(item: SavedConnection): boolean {
  return item.kind === 'local' || item.kind === 'rdp'
}

/** 生成不含最近使用时间的稳定摘要，打开连接不会触发全量重传。 */
async function digest(content: string): Promise<string> {
  const bytes = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(content)
  )
  return Array.from(new Uint8Array(bytes), byte =>
    byte.toString(16).padStart(2, '0')
  ).join('')
}

/** 云端带来新命令时给用户预览，避免静默改变下一次 SSH 登录时的执行内容。 */
function changedCommands(local: CloudSnapshot, remote: CloudSnapshot) {
  const previous = new Map(local.connections.map(item => [item.id, item]))
  return remote.connections.flatMap(item => {
    const command =
      'startupCommand' in item.settings && item.settings.startupCommand
    if (!command) return []
    const before = previous.get(item.id)
    if (
      before &&
      before.host === item.host &&
      before.port === item.port &&
      before.username === item.username &&
      'startupCommand' in before.settings &&
      before.settings.startupCommand === command
    )
      return []
    return [{ name: item.name, command }]
  })
}

/** 检查 SSH、代理、数据库和手动隧道中是否含有需要持久化的密码或私钥口令。 */
function containsCredentials({ settings }: SavedConnection): boolean {
  let auth: SshAuthMethod | undefined
  if ('auth' in settings) {
    if (settings.proxy?.password) return true
    auth = settings.auth
  } else if ('database' in settings) {
    if (settings.password) return true
    auth = settings.sshTunnel?.auth
  }
  return !!(auth?.type === 'password'
    ? auth.password
    : auth?.type === 'privateKey' && auth.passphrase)
}

/** 用云端替换可同步的条目，保留本地类型、最近使用时间和设备绑定凭据。 */
function restore(
  current: ReturnType<typeof snapshotForSync>,
  remote: CloudSnapshot
): void {
  if (
    !settingsSnapshot().rememberPasswords &&
    remote.connections.some(containsCredentials)
  )
    throw new Error(
      i18n.global.t('请先在安全设置中允许保存密码，再同步包含凭据的连接')
    )
  const previous = new Map(current.connections.map(item => [item.id, item]))
  const connections = remote.connections.map(item => {
    const before = previous.get(item.id)
    if (before && localOnly(before))
      throw new Error(i18n.global.t('无法读取云端连接配置'))
    return { ...item, lastUsedAt: before?.lastUsedAt ?? 0 }
  })
  for (const [index, item] of current.connections.entries())
    if (localOnly(item)) connections.splice(index, 0, item)
  applyBackupSnapshot(current, {
    connections,
    groups: remote.groups,
    tags: remote.tags,
    ungroupedPositions: remote.ungroupedPositions,
  })
}

/** 错误消息不附带解析失败的 JSON 片段，以免在提示或日志中泄露凭据。 */
async function readRemote(
  userId: string,
  etag: string | null
): Promise<CloudSnapshot> {
  if (!etag)
    return {
      format: 'miraihub-cloud',
      version: 1,
      connections: [],
      groups: [],
      tags: [],
      ungroupedPositions: {},
    }
  const raw = await cloud.download(userId, etag)
  try {
    return parseCloudSnapshot(JSON.parse(raw))
  } catch {
    throw new Error(i18n.global.t('无法读取云端连接配置'))
  }
}

/** 检查两端相对于上次成功版本的变化。只有单向改动自动同步，用户选择只对预览过的版本生效。 */
export async function syncConnections(
  account: cloud.CloudSession,
  choice?: { prefer: 'local' | 'remote'; preview: SyncConflict }
): Promise<SyncConflict | null> {
  const server = account.server
  const userId = account.user.id
  const last = checkpoint()
  const otherAccount =
    !!last && (last.server !== server || last.userId !== userId)
  const known = !otherAccount && last?.digest ? last : null
  const current = snapshotForSync()
  const local = parseCloudSnapshot({
    ...current,
    format: 'miraihub-cloud',
    version: 1,
    connections: current.connections.filter(item => !localOnly(item)),
  })
  const content = JSON.stringify(local)
  let hadConnections = local.connections.length > 0
  let hash = await digest(content)
  let etag = await cloud.head(userId)
  const preview = choice?.preview
  if (
    preview &&
    (preview.server !== server ||
      preview.userId !== userId ||
      preview.etag !== etag ||
      preview.digest !== hash)
  )
    throw new Error(i18n.global.t('连接已更改，请重新检查同步'))

  const hasLocal = !!(
    local.connections.length ||
    local.groups.length ||
    local.tags.length
  )
  const localChanged = known ? hash !== known.digest : hasLocal
  // 正常删除最后一条连接会写入 []。整个键消失时必须核对云端，不能误推空列表。
  const missing = known?.hadConnections && current.missingConnections
  const compareRemote = etag !== null && (etag !== known?.etag || missing)
  if (compareRemote || (otherAccount && hasLocal)) {
    const remote = await readRemote(userId, etag)
    const remoteContent = JSON.stringify(remote)
    if (content !== remoteContent) {
      const startupCommands = changedCommands(local, remote)
      if (!choice && (localChanged || startupCommands.length)) {
        return {
          localCount: local.connections.length,
          remoteCount: remote.connections.length,
          startupCommands,
          otherAccount,
          server,
          userId,
          digest: hash,
          etag,
        }
      }
      if (choice?.prefer === 'local') {
        etag = await cloud.upload(userId, etag, content)
      } else {
        hash = await digest(remoteContent)
        hadConnections = remote.connections.length > 0
        restore(current, remote)
      }
    }
  } else if (localChanged || (!etag && hasLocal)) {
    etag = await cloud.upload(userId, etag, content)
  }

  const next: Checkpoint = {
    server,
    userId,
    hadConnections,
    etag,
    digest: hash,
    lastSyncedAt: Date.now(),
  }
  localStorage.setItem(SYNC_KEY, JSON.stringify(next))
  return null
}
