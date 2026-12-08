import { isSshConnection, type SavedConnection } from '@/types/connection'
import type { SshSessionInfo } from '@/types/ssh'

export interface TransferEndpoint {
  profileId: string
  identity: string
}

export type TransferRecovery =
  | {
      direction: 'upload' | 'download'
      endpoint: TransferEndpoint
      localPath: string
      remotePath: string
      intoDirectory?: boolean
      preserveMtime: boolean
    }
  | {
      direction: 'remote-copy'
      endpoint: TransferEndpoint
      sourceEndpoint: TransferEndpoint
      source: string
      remotePath: string
    }

export interface TransferRecoveryRecord {
  taskId: string
  createdAt: number
  connectionName: string
  recovery: TransferRecovery
}

export const TRANSFER_RECOVERY_KEY = 'miraihub:file-transfer-recovery-v1'

/** 只记录 SSH 配置的公开目标与路由，排除密码、密钥和原生会话 ID。 */
export function publicTransferEndpoint(
  connection: SavedConnection
): TransferEndpoint | undefined {
  if (!isSshConnection(connection) || !connection.id) return
  const { proxy, jumpHostIds } = connection.settings
  return {
    profileId: connection.id,
    identity: JSON.stringify([
      connection.host.trim().toLowerCase(),
      connection.port,
      connection.username,
      jumpHostIds ?? [],
      proxy
        ? [
            proxy.kind,
            proxy.host.trim().toLowerCase(),
            proxy.port,
            proxy.username,
          ]
        : null,
    ]),
  }
}

/** 已连接的标签可能保留旧会话，在提交续传前用原生连接摘要复核实际目的地。 */
export function matchesTransferSession(
  connection: SavedConnection,
  session: SshSessionInfo
): boolean {
  return (
    session.status === 'connected' &&
    session.host.trim().toLowerCase() ===
      connection.host.trim().toLowerCase() &&
    session.port === connection.port &&
    session.username === connection.username
  )
}

/** 判断磁盘内容是否确实是对象，防止损坏的条目影响其它续传任务。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** 复用原任务 ID 必须匹配已保存的公开连接标识。 */
function isEndpoint(value: unknown): value is TransferEndpoint {
  return (
    isRecord(value) &&
    typeof value.profileId === 'string' &&
    Boolean(value.profileId) &&
    typeof value.identity === 'string' &&
    Boolean(value.identity)
  )
}

/** 可持久化的传输必须有明确的文件路径，临时目录下载保留现有的进程内重试。 */
function isPath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0')
}

/** 只恢复上传、下载和可安全重放的复制请求。 */
function isRecovery(value: unknown): value is TransferRecovery {
  if (
    !isRecord(value) ||
    !isEndpoint(value.endpoint) ||
    !isPath(value.remotePath)
  )
    return false
  if (value.direction === 'remote-copy')
    return isEndpoint(value.sourceEndpoint) && isPath(value.source)
  return (
    (value.direction === 'upload' || value.direction === 'download') &&
    isPath(value.localPath) &&
    typeof value.preserveMtime === 'boolean' &&
    (value.intoDirectory === undefined ||
      typeof value.intoDirectory === 'boolean')
  )
}

/** 读取已登记的恢复任务，忽略不兼容版本或缺失字段。 */
export function readTransferRecovery(): TransferRecoveryRecord[] {
  if (typeof localStorage === 'undefined') return []
  try {
    const parsed: unknown = JSON.parse(
      localStorage.getItem(TRANSFER_RECOVERY_KEY) ?? '[]'
    )
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (value): value is TransferRecoveryRecord =>
        isRecord(value) &&
        typeof value.taskId === 'string' &&
        /^transfer-[\da-z-]+$/i.test(value.taskId) &&
        typeof value.createdAt === 'number' &&
        Number.isFinite(value.createdAt) &&
        typeof value.connectionName === 'string' &&
        isRecovery(value.recovery)
    )
  } catch {
    return []
  }
}

/** 写入批量更新后的恢复记录，存储禁用时保留本次会话的任务。 */
export function saveTransferRecovery(records: TransferRecoveryRecord[]): void {
  if (typeof localStorage === 'undefined') return
  try {
    if (records.length)
      localStorage.setItem(TRANSFER_RECOVERY_KEY, JSON.stringify(records))
    else localStorage.removeItem(TRANSFER_RECOVERY_KEY)
  } catch {
    // WebView 存储不可用时，当前进程的续传仍可使用。
  }
}
