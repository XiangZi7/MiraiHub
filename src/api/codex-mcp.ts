import { invoke } from '@tauri-apps/api/core'
import type { DatabaseObject, DatabaseSession } from '@/types/database'
import type { SshSessionInfo } from '@/types/ssh'

export type Target =
  | { kind: 'ssh'; sessionId: string; root: string }
  | {
      kind: 'database'
      sessionId: string
      database: string
      schema: string
      table: string
    }
export interface Permissions {
  read: boolean
  create: boolean
  update: boolean
  delete: boolean
}
export interface Grant {
  id: string
  target: Target
  permissions: Permissions
}
export interface Status {
  ssh: SshSessionInfo[]
  databases: DatabaseSession[]
  grants: Grant[]
}
export type Table = Pick<DatabaseObject, 'schema' | 'name'>

export interface Prompt {
  grant: Grant
  address: string
  command: string
  shell: 'powershell' | 'sh'
  minutes: number
}

/** 从当前连接取真实地址、权限与本机调用示例，不向页面返回认证请求头。 */
export function prompt(id: string) {
  return invoke<Prompt>('codex_mcp_prompt', { id })
}

/** 获取可用会话和已开放的访问范围，列表不包含访问令牌。 */
export function status() {
  return invoke<Status>('codex_mcp_status')
}

/** 只列出所选数据库会话内可授权的表。 */
export function tables(sessionId: string, database: string) {
  return invoke<Table[]>('codex_mcp_tables', { sessionId, database })
}

/** 修改时校验原授权 ID，避免重新开通已在其他窗口撤销的授权。 */
export function grant(
  target: Target,
  permissions: Permissions,
  expectedId?: string
) {
  return invoke<Grant>('codex_mcp_grant', {
    target,
    permissions,
    ...(expectedId !== undefined && { expectedId }),
  })
}

/** 用户主动复制时才请求包含该授权令牌的 Codex TOML 配置。 */
export function config(id: string) {
  return invoke<string>('codex_mcp_config', { id })
}

/** 撤销单个目标的访问权，不影响其他目标。 */
export function revoke(id: string) {
  return invoke<void>('codex_mcp_revoke', { id })
}

/** 停用本次应用运行中开放给 Codex 的所有授权。 */
export function stop() {
  return invoke<void>('codex_mcp_stop')
}
