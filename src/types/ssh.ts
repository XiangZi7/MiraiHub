/**
 * SSH 相关类型。
 *
 * 与 Rust 侧 `src-tauri/src/ssh/models.rs` 逐字段对应 —— Rust 那边统一 camelCase 序列化，
 * 所以两边字段名可以直接对齐。改动任意一侧都要同步另一侧。
 */

/** 认证方式。tag 化联合，与 Rust 的 `#[serde(tag = "type")]` 对应 */
export type SshAuthMethod =
  | { type: 'password'; password: string }
  | { type: 'privateKey'; path: string; passphrase?: string }
  | { type: 'agent' }

/** 代理类型。只支持能承载任意 TCP 的两种；不走代理用 `proxy: undefined` 表达 */
export type SshProxyKind = 'socks5' | 'http'

/** 代理服务器配置 */
export interface SshProxyConfig {
  kind: SshProxyKind
  host: string
  port: number
  /** 空串表示免认证 */
  username: string
  password: string
}

/** 建立连接的入参 */
export interface SshConfig {
  /** 已保存的跳板连接 ID，连接前解析成不含嵌套路由的配置。 */
  jumpHostIds?: string[]
  jumpHosts?: SshConfig[]
  host: string
  port: number
  username: string
  auth: SshAuthMethod
  /** 连接超时秒数，缺省 20 */
  timeoutSecs?: number
  /** keepalive 间隔秒数，0 表示不发，缺省 30 */
  keepaliveSecs?: number
  /** 使用 ~/.ssh/known_hosts 验证主机密钥；首次连接采用 TOFU 记录 */
  verifyHostKey?: boolean
  /** 走代理连目标机。省略表示直连 */
  proxy?: SshProxyConfig
}

/** 打开交互式 shell 的终端参数 */
export interface PtyOptions {
  /** 终端类型，缺省 xterm-256color */
  term?: string
  cols: number
  rows: number
}

/** 会话状态 */
export type SshSessionStatus = 'connecting' | 'connected' | 'disconnected'

/** 会话摘要 */
export interface SshSessionInfo {
  id: string
  host: string
  port: number
  username: string
  status: SshSessionStatus
  /** 建立时间，Unix 毫秒 */
  connectedAt: number
}

/** 远端命令执行结果 */
export interface SshCommandOutput {
  stdout: string
  stderr: string
  /** 被信号杀死等拿不到退出码时为 null */
  exitCode: number | null
}

/** SSH 密钥算法 */
export type SshKeyKind = 'ed25519' | 'rsa' | 'ecdsa'

/** 本地扫描到的密钥。只含公开信息，私钥内容不会过 IPC */
export interface SshKeyInfo {
  /** 私钥文件绝对路径，同时是唯一标识 */
  id: string
  label: string
  kind: SshKeyKind
  bits: number
  fingerprint: string
  publicKey: string
  comment: string
  encrypted: boolean
  /** 私钥文件修改时间，Unix 毫秒 */
  modifiedAt: number
}

/** 生成密钥的入参 */
export interface GenerateKeyRequest {
  /** 私钥文件名，不允许含路径分隔符 */
  label: string
  kind: SshKeyKind
  /** 仅 rsa 生效，缺省 4096 */
  bits?: number
  /** 缺省 user@hostname */
  comment?: string
  /** 空表示不加密 */
  passphrase?: string
}

/** 错误分类。与 Rust 的 ErrorKind 对应 */
export type AppErrorKind =
  | 'invalidInput'
  | 'network'
  | 'auth'
  | 'notFound'
  | 'io'
  | 'internal'
  | 'confirmRequired'
  /** 远端文件在编辑期间已被修改 */
  | 'conflict'

/** 跨 IPC 边界的错误载荷 */
export interface AppError {
  kind: AppErrorKind
  message: string
  /** `confirmRequired` 时用户需要输入的确认文本（当前库名） */
  confirm?: string
}

/** 会话状态变更事件负载 */
export interface SshStatusEvent {
  sessionId: string
  status: SshSessionStatus
  exitCode: number | null
  reason: string | null
}

/** CPU 指标 */
export interface SshCpuStats {
  /** 使用率百分比 */
  usage: number
  cores: number
  model: string
  /** 1 / 5 / 15 分钟平均负载 */
  load: [number, number, number]
}

/** 内存指标，单位 KB */
export interface SshMemoryStats {
  totalKb: number
  usedKb: number
  swapTotalKb: number
  swapUsedKb: number
}

/** 根分区磁盘指标，单位 KB */
export interface SshDiskStats {
  totalKb: number
  usedKb: number
}

/** 网络速率，单位字节每秒 */
export interface SshNetworkStats {
  rxBytesPerSec: number
  txBytesPerSec: number
}

/** 一次采集到的远端系统快照 */
export interface SshSystemStats {
  hostname: string
  os: string
  kernel: string
  arch: string
  /** 开机时长秒数 */
  uptimeSecs: number
  cpu: SshCpuStats
  memory: SshMemoryStats
  disk: SshDiskStats
  network: SshNetworkStats
  onlineUsers: number
}

/** 远端目录项类型 */
export type SshFileKind = 'directory' | 'file' | 'symlink' | 'other'

/** 远端目录项 */
export interface SshRemoteFile {
  /** 绝对路径，同时作为列表 key */
  path: string
  name: string
  kind: SshFileKind
  size: number
  /** 修改时间 Unix 毫秒，短日期格式解析不出时为 0 */
  modifiedAt: number
  /** 权限位，如 rwxr-xr-x */
  permissions: string
  owner: string
  group: string
  /** 软链目标，仅 kind = symlink 时有值 */
  linkTarget: string | null
}

/** 一次列目录的结果 */
export interface SshDirectoryListing {
  /** 规范化后的绝对路径 */
  path: string
  entries: SshRemoteFile[]
}

/** 保存在远端回收站中的原始路径、类型和删除时间。 */
export interface RemoteTrashEntry {
  id: string
  name: string
  originalPath: string
  kind: SshFileKind
  trashedAt: number
}

export type SshTransferStatus =
  'queued' | 'running' | 'paused' | 'completed' | 'error' | 'cancelled'

/** Rust 侧通过 ssh://transfer 推送的增量状态。null 表示本次事件不更新该字段。 */
export interface SshTransferEvent {
  taskId: string
  status: SshTransferStatus
  transferredBytes: number | null
  totalBytes: number | null
  localPath: string | null
  error: string | null
  /** 数据库 SQL 导出的累计行数，普通文件传输不发送。 */
  processedRows?: number | null
}

export type ShellSuggestionKind = 'command' | 'directory' | 'file'

export interface ShellSuggestion {
  /** 替换当前 token 的完整文本 */
  value: string
  label: string
  kind: ShellSuggestionKind
  description: string
}

export interface SshRouteProgress {
  requestId: string
  hop: number
  total: number
  endpoint: string
  status: 'connecting' | 'connected' | 'failed'
}

/** ssh://host-key-prompt：主机密钥未知或已变化，等待用户确认 */
export interface SshHostKeyPrompt {
  requestId: string
  host: string
  port: number
  algorithm: string
  /** SHA256:... 形式的指纹 */
  fingerprint: string
  /** unknown 首次见到；changed 与 known_hosts 记录不符（可能被劫持） */
  status: 'unknown' | 'changed'
  /** changed 时 known_hosts 里旧密钥的指纹 */
  oldFingerprint?: string
}

/** 键盘交互认证中的一个输入项；echo=false 表示密码 / 验证码类输入 */
export interface SshAuthPromptField {
  prompt: string
  echo: boolean
}

/** ssh://auth-prompt：键盘交互 / 二次验证，等待用户逐项填写 */
export interface SshAuthPrompt {
  requestId: string
  host: string
  port: number
  username: string
  name: string
  instructions: string
  prompts: SshAuthPromptField[]
}

/**
 * 隧道类型，与 Rust `ssh::tunnels::TunnelKind` 对应。
 * local = -L 本地转发，remote = -R 远程转发，dynamic = -D 动态 SOCKS5；旧数据缺省按 local。
 */
export type SshTunnelKind = 'local' | 'remote' | 'dynamic'
