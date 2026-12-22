import { i18n } from '@/i18n'
import { isDockerConnection, isRdpConnection } from '@/types/connection'
import type { DockerConnectionSettings } from '@/types/docker'
import { dockerSettingsProblem } from '@/utils/docker-connection'
import { validRdpResolution } from '@/utils/rdp-display'
import type {
  ConnectionGroup,
  ConnectionTagDefinition,
  SavedConnection,
  SshConnectionSettings,
  UngroupedPositions,
} from '@/types/connection'
import type { SshAuthMethod } from '@/types/ssh'
export interface ConnectionBackup {
  format: 'miraihub-connections'
  version: 1
  createdAt: number
  includesCredentials: boolean
  connections: SavedConnection[]
  groups: ConnectionGroup[]
  tags: ConnectionTagDefinition[]
}
export interface ConnectionSnapshot {
  connections: SavedConnection[]
  groups: ConnectionGroup[]
  tags: ConnectionTagDefinition[]
}
export type RestoreMode = 'skip' | 'update' | 'copy'
/** 只有侧栏专用的原生导入导出命令负责转换本机 RDP 凭据。 */
type BackupScope = 'general' | 'servers'
export interface RestoreOptions {
  mode: RestoreMode
  credentials: boolean
  startupCommands: boolean
}
function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}
const COLORS = [
  'red',
  'orange',
  'amber',
  'green',
  'cyan',
  'blue',
  'violet',
  'gray',
] as const
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(i18n.global.t('备份中存在无效对象'))
  return value as Record<string, unknown>
}
function string(value: unknown, name: string, max = 4096): string {
  if (typeof value !== 'string' || value.length > max || value.includes('\0'))
    throw new Error(i18n.global.t('{value0} 无效或过长', { value0: name }))
  return value
}
function optional(value: unknown, name: string, max = 4096): string {
  return value === undefined ? '' : string(value, name, max)
}
function number(
  value: unknown,
  name: string,
  min = 0,
  max = Number.MAX_SAFE_INTEGER
): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  )
    throw new Error(i18n.global.t('{value0} 无效', { value0: name }))
  return value
}
function array(value: unknown, name: string, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max)
    throw new Error(i18n.global.t('{value0} 无效或数量过多', { value0: name }))
  return value
}
function choice<T extends string>(
  value: unknown,
  choices: readonly T[],
  name: string
): T {
  if (!choices.includes(value as T))
    throw new Error(i18n.global.t('{value0} 不受支持', { value0: name }))
  return value as T
}
/** 导入及导出只保留 Docker 公开配置；SSH 认证信息由关联的连接单独管理。 */
function dockerSettings(s: Record<string, unknown>): DockerConnectionSettings {
  const settings: DockerConnectionSettings = {
    protocol: choice(
      s.protocol,
      ['unix', 'npipe', 'http', 'https'],
      i18n.global.t('协议')
    ),
    transport: choice(s.transport, ['direct', 'ssh'], i18n.global.t('连接方式')),
    endpoint: string(s.endpoint, i18n.global.t('Docker 引擎地址')),
  }
  if (settings.transport === 'ssh')
    settings.sshConnectionId = string(
      s.sshConnectionId,
      i18n.global.t('SSH 隧道'),
      200
    )
  if (s.proxyUrl !== undefined)
    settings.proxyUrl = string(s.proxyUrl, i18n.global.t('HTTP(S) 代理地址'))
  if (s.environment !== undefined)
    settings.environment = choice(
      s.environment,
      ['development', 'testing', 'production'] as const,
      i18n.global.t('环境')
    )
  const problem = dockerSettingsProblem(settings)
  if (problem) throw new Error(i18n.global.t(problem))
  return settings
}
/** SSH 连接和数据库手动隧道共用同一套认证字段校验。 */
function sshAuth(value: unknown): SshAuthMethod {
  const a = object(value)
  const type = choice(
    a.type,
    ['password', 'privateKey', 'agent'],
    i18n.global.t('认证方式')
  )
  if (type === 'password')
    return { type, password: optional(a.password, i18n.global.t('密码'), 8192) }
  if (type === 'privateKey')
    return {
      type,
      path: string(a.path, i18n.global.t('密钥路径')),
      ...(a.passphrase === undefined
        ? {}
        : { passphrase: string(a.passphrase, i18n.global.t('私钥口令'), 8192) }),
    }
  return { type }
}

/** 校验备份中的通用字段与各协议配置，SQLite 文件连接允许保存零端口。 */
function connection(value: unknown, scope: BackupScope | 'cloud'): SavedConnection {
  const v = object(value),
    s = object(v.settings)
  const kind = choice(
    v.kind,
    ['ssh', 'mysql', 'postgresql', 'sqlite', 'redis', 'local', 'rdp', 'docker'],
    i18n.global.t('连接类型')
  )
  const common = {
    id: string(v.id, i18n.global.t('连接 ID'), 200),
    name: string(v.name, i18n.global.t('连接名'), 200),
    kind,
    host: string(v.host, i18n.global.t('主机'), kind === 'sqlite' ? 4096 : 253),
    port: number(
      v.port,
      i18n.global.t('端口'),
      kind === 'local' || kind === 'docker' || kind === 'sqlite' ? 0 : 1,
      65535
    ),
    username: string(v.username, i18n.global.t('用户名'), 256),
    group: string(v.group, i18n.global.t('分组'), 200),
    description: optional(v.description, i18n.global.t('备注')),
    tags: array(v.tags ?? [], i18n.global.t('标签'), 50).map(t =>
      string(t, i18n.global.t('标签名'), 100)
    ),
    tagColor: choice(v.tagColor ?? 'green', COLORS, i18n.global.t('标签颜色')),
    createdAt: number(v.createdAt, i18n.global.t('创建时间')),
    lastUsedAt: 0,
  }
  const needsHost = kind !== 'local' && kind !== 'docker'
  if (!common.id || !common.name || (needsHost && !common.host))
    throw new Error(i18n.global.t('连接 ID、名称和主机不能为空'))
  if (kind === 'docker')
    return { ...common, host: '', port: 0, username: '', settings: dockerSettings(s) }
  if (kind === 'rdp') {
    const settings: import('@/types/connection').RdpConnectionSettings = {}
    // 仅接受原生端已为当前设备重新保护的密文，普通文件中的同名字段不可信。
    if (scope === 'servers' && s.rdpCredential !== undefined)
      settings.rdpCredential = string(s.rdpCredential, 'rdpCredential', 100_000)
    if (s.resolution !== undefined) {
      const size = object(s.resolution)
      const resolution = {
        width: number(size.width, i18n.global.t('宽度（像素）')),
        height: number(size.height, i18n.global.t('高度（像素）')),
      }
      if (!validRdpResolution(resolution))
        throw new Error(i18n.global.t('远程桌面的分辨率超出支持范围'))
      settings.resolution = resolution
    }
    if (s.scale !== undefined)
      settings.scale = choice(s.scale, ['fit', 'actual'] as const, i18n.global.t('画面缩放'))
    return { ...common, kind, settings }
  }
  if (kind === 'ssh') {
    const settings: SshConnectionSettings = {
      auth: sshAuth(s.auth),
      timeoutSecs: number(
        s.timeoutSecs ?? 30,
        i18n.global.t('SSH 超时'),
        1,
        3600
      ),
      keepaliveSecs: number(
        s.keepaliveSecs ?? 30,
        i18n.global.t('心跳间隔'),
        0,
        86400
      ),
      terminalType:
        optional(s.terminalType, i18n.global.t('终端类型'), 100) ||
        'xterm-256color',
      startupCommand: optional(
        s.startupCommand,
        i18n.global.t('启动命令'),
        8192
      ),
    }
    if (scope !== 'general') {
      if (s.jumpHostIds !== undefined)
        settings.jumpHostIds = array(s.jumpHostIds, 'jumpHostIds', 100).map(
          id => string(id, 'jumpHostId', 200)
        )
      if (s.proxy !== undefined) {
        const proxy = object(s.proxy)
        settings.proxy = {
          kind: choice(proxy.kind, ['socks5', 'http'], 'proxy.kind'),
          host: string(proxy.host, 'proxy.host'),
          port: number(proxy.port, 'proxy.port', 1, 65535),
          username: string(proxy.username, 'proxy.username'),
          password: string(proxy.password, 'proxy.password', 8192),
        }
      }
    }
    return { ...common, kind, settings }
  }
  if (kind === 'local')
    return {
      ...common,
      settings: {
        shell: choice(
          s.shell,
          ['powershell', 'cmd', 'git-bash', 'system', 'bash', 'zsh'],
          i18n.global.t('本地终端')
        ),
        workingDirectory: optional(
          s.workingDirectory,
          i18n.global.t('工作目录')
        ),
        startupCommand: optional(
          s.startupCommand,
          i18n.global.t('启动命令'),
          8192
        ),
      },
    }
  return {
    ...common,
    settings: {
      database: optional(s.database, i18n.global.t('数据库名称'), 256),
      password: optional(s.password, i18n.global.t('密码'), 8192),
      ssl: s.ssl === true,
      ...(s.sslMode !== undefined
        ? {
            sslMode: choice(
              s.sslMode,
              [
                'disable',
                'prefer',
                'require',
                'verify-ca',
                'verify-full',
              ] as const,
              i18n.global.t('SSL 策略')
            ),
          }
        : {}),
      caCertificate: optional(s.caCertificate, i18n.global.t('CA 证书路径')),
      clientCertificate: optional(
        s.clientCertificate,
        i18n.global.t('客户端证书路径')
      ),
      clientKey: optional(s.clientKey, i18n.global.t('客户端密钥路径')),
    },
  }
}

/** 文件备份和加密同步共用连接、分组、标签的字段校验与数量限制。 */
function parseSnapshot(
  root: Record<string, unknown>,
  scope: BackupScope | 'cloud'
): ConnectionSnapshot {
  const connections = array(root.connections, i18n.global.t('连接'), 5000).map(
    value => connection(value, scope)
  )
  if (new Set(connections.map(c => c.id)).size !== connections.length)
    throw new Error(i18n.global.t('备份中存在重复连接 ID'))
  const groups = array(root.groups, i18n.global.t('分组'), 1000).map(v => {
    const g = object(v)
    return {
      id: string(g.id, i18n.global.t('分组 ID'), 200),
      name: string(g.name, i18n.global.t('分组名'), 200),
      kind: choice(
        g.kind,
        ['ssh', 'database', 'docker'],
        i18n.global.t('分组类型')
      ),
      createdAt: number(g.createdAt, i18n.global.t('分组时间')),
    }
  })
  const tags = array(root.tags, i18n.global.t('标签目录'), 1000).map(v => {
    const t = object(v)
    return {
      name: string(t.name, i18n.global.t('标签名'), 100),
      color: choice(t.color, COLORS, i18n.global.t('标签颜色')),
      createdAt: number(t.createdAt, i18n.global.t('标签时间')),
    }
  })
  return { connections, groups, tags }
}

/** 读取离线备份的格式与元数据，不接受云同步格式。 */
export function parseConnectionBackup(
  value: unknown,
  scope: BackupScope = 'general'
): ConnectionBackup {
  const root = object(value)
  if (root.format !== 'miraihub-connections' || root.version !== 1)
    throw new Error(i18n.global.t('不支持的连接备份格式或版本'))
  return {
    format: 'miraihub-connections',
    version: 1,
    createdAt: number(root.createdAt, i18n.global.t('备份时间')),
    includesCredentials: root.includesCredentials === true,
    ...parseSnapshot(root, scope),
  }
}

export interface CloudSnapshot extends ConnectionSnapshot {
  format: 'miraihub-cloud'
  version: 1
  ungroupedPositions: UngroupedPositions
}

/** 加密同步保留代理、跳板、隧道和只读策略。普通文件导入仍使用原先的字段白名单。 */
export function parseCloudSnapshot(value: unknown): CloudSnapshot {
  const root = object(value)
  const invalid = new Error(i18n.global.t('无法读取云端连接配置'))
  if (root.format !== 'miraihub-cloud' || root.version !== 1) throw invalid
  const { connections, groups, tags } = parseSnapshot(root, 'cloud')
  const sources = root.connections as unknown[]
  for (const [index, item] of connections.entries()) {
    const s = object(object(sources[index]).settings)
    const settings = item.settings
    if (item.kind === 'local' || item.kind === 'rdp') throw invalid
    if ('database' in settings) {
      if (s.mysqlFlavor !== undefined)
        settings.mysqlFlavor = choice(
          s.mysqlFlavor,
          ['mysql', 'mariadb', 'tidb'] as const,
          'mysqlFlavor'
        )
      if (s.environment !== undefined)
        settings.environment = choice(
          s.environment,
          ['development', 'testing', 'production'] as const,
          'environment'
        )
      if (s.readOnly !== undefined) {
        if (typeof s.readOnly !== 'boolean') throw invalid
        settings.readOnly = s.readOnly
      }
      if (s.sshTunnel !== undefined) {
        const tunnel = object(s.sshTunnel)
        if (typeof tunnel.enabled !== 'boolean') throw invalid
        settings.sshTunnel = {
          enabled: tunnel.enabled,
          ...(tunnel.connectionId !== undefined
            ? { connectionId: string(tunnel.connectionId, 'connectionId', 200) }
            : {}),
          host: string(tunnel.host, 'sshTunnel.host'),
          port: number(tunnel.port, 'sshTunnel.port', 1, 65535),
          username: string(tunnel.username, 'sshTunnel.username'),
          auth: sshAuth(tunnel.auth),
        }
      }
    }
  }
  const ungroupedPositions: UngroupedPositions = {}
  const positions = object(root.ungroupedPositions)
  for (const kind of ['ssh', 'database', 'docker'] as const)
    if (positions[kind] !== undefined)
      ungroupedPositions[kind] = number(positions[kind], kind)
  return {
    format: 'miraihub-cloud',
    version: 1,
    connections,
    groups,
    tags,
    ungroupedPositions,
  }
}

/** 导出或应用恢复计划前按选项清除敏感字段，不改动原始连接。 */
function sanitized(
  source: SavedConnection,
  options: Pick<RestoreOptions, 'credentials' | 'startupCommands'>
): SavedConnection {
  const c = clone(source)
  if (c.kind === 'docker')
    return { ...c, host: '', port: 0, username: '', settings: dockerSettings(object(c.settings)) }
  if (isRdpConnection(c)) {
    if (!options.credentials) delete c.settings.rdpCredential
    return c
  }
  if ('auth' in c.settings) {
    if (!options.credentials) {
      if (c.settings.proxy) c.settings.proxy.password = ''
      if (c.settings.auth.type === 'password') c.settings.auth.password = ''
      if (c.settings.auth.type === 'privateKey') {
        c.settings.auth.path = ''
        c.settings.auth.passphrase = ''
      }
    }
  }
  if ('startupCommand' in c.settings && !options.startupCommands)
    c.settings.startupCommand = ''
  if ('password' in c.settings && !options.credentials) c.settings.password = ''
  return c
}
/** 创建交给原生端的备份数据，通用备份始终排除设备绑定的凭据。 */
export function createConnectionBackup(
  snapshot: ConnectionSnapshot,
  includeCredentials: boolean,
  scope: BackupScope = 'general'
): ConnectionBackup {
  return {
    format: 'miraihub-connections',
    version: 1,
    createdAt: Date.now(),
    includesCredentials: includeCredentials,
    connections: snapshot.connections.map(c =>
      sanitized(c, {
        credentials: includeCredentials && (scope === 'servers' || !isRdpConnection(c)),
        startupCommands: includeCredentials,
      })
    ),
    groups: clone(snapshot.groups),
    tags: clone(snapshot.tags),
  }
}
export function restorePlan(
  current: ConnectionSnapshot,
  backup: ConnectionBackup,
  options: RestoreOptions,
  newId: () => string
) {
  const next: ConnectionSnapshot = clone(current)
  const copiedSshIds = new Map<string, string>()
  const copiedTunnelSettings: DockerConnectionSettings[] = []
  // 跳过冲突时保留本机 SSH。若同一 ID 已指向另一台服务器，关联的 Docker 也须跳过。
  const conflictingSshIds = new Set<string>()
  if (options.mode === 'skip') {
    const currentById = new Map(current.connections.map(c => [c.id, c]))
    for (const source of backup.connections) {
      if (source.kind !== 'ssh') continue
      const existing = currentById.get(source.id)
      if (
        existing &&
        (existing.kind !== 'ssh' ||
          existing.host !== source.host ||
          existing.port !== source.port ||
          existing.username !== source.username)
      ) conflictingSshIds.add(source.id)
    }
  }
  const changes: {
    name: string
    host: string
    kind: string
    action: 'add' | 'update' | 'skip'
  }[] = []
  for (const source of backup.connections) {
    const c = sanitized(source, options)
    const index = next.connections.findIndex(item => item.id === c.id)
    const tunnelConflict =
      isDockerConnection(c) &&
      c.settings.transport === 'ssh' &&
      conflictingSshIds.has(c.settings.sshConnectionId!)
    let action: 'add' | 'update' | 'skip' = 'skip'
    if (!tunnelConflict) {
      if (index < 0 || options.mode === 'copy') action = 'add'
      else if (options.mode === 'update') action = 'update'
    }
    changes.push({
      name: c.name,
      host: isDockerConnection(c) ? c.settings.endpoint : `${c.host}:${c.port}`,
      kind: c.kind,
      action,
    })
    if (action === 'skip') continue
    if (action === 'update') {
      // An archive with stripped secrets must not silently erase current credentials.
      const existing = next.connections[index]!
      const sameEndpoint =
        existing.kind === c.kind &&
        existing.host === c.host &&
        existing.port === c.port &&
        existing.username === c.username &&
        (c.kind !== 'local' ||
          ('shell' in existing.settings &&
            'shell' in c.settings &&
            existing.settings.shell === c.settings.shell &&
            existing.settings.workingDirectory === c.settings.workingDirectory))
      if (!options.credentials && sameEndpoint) {
        if ('password' in existing.settings && 'password' in c.settings)
          c.settings.password = existing.settings.password
        if (
          'auth' in existing.settings &&
          'auth' in c.settings &&
          existing.settings.auth.type === c.settings.auth.type
        ) {
          if (
            existing.settings.auth.type === 'password' &&
            c.settings.auth.type === 'password'
          )
            c.settings.auth.password = existing.settings.auth.password
          if (
            existing.settings.auth.type === 'privateKey' &&
            c.settings.auth.type === 'privateKey' &&
            existing.settings.auth.path === c.settings.auth.path
          )
            c.settings.auth.passphrase = existing.settings.auth.passphrase
        }
      }
      if (sameEndpoint && isRdpConnection(existing) && isRdpConnection(c))
        c.settings.rdpCredential = existing.settings.rdpCredential
      if (
        !options.startupCommands &&
        sameEndpoint &&
        'startupCommand' in existing.settings &&
        'startupCommand' in c.settings
      )
        c.settings.startupCommand = existing.settings.startupCommand
      next.connections[index] = c
    } else {
      if (
        options.mode === 'copy' ||
        next.connections.some(item => item.id === c.id)
      ) {
        c.id = newId()
        if (next.connections.some(item => item.id === c.id))
          throw new Error(i18n.global.t('无法生成唯一连接 ID'))
        if (c.kind === 'ssh') copiedSshIds.set(source.id, c.id)
      }
      if (isDockerConnection(c) && c.settings.transport === 'ssh')
        copiedTunnelSettings.push(c.settings)
      next.connections.push(c)
    }
  }
  // 备份中的 Docker 配置可先于 SSH 连接出现，全部分配新 ID 后再绑定副本。
  for (const settings of copiedTunnelSettings) {
    const newSshId = copiedSshIds.get(settings.sshConnectionId!)
    if (newSshId) settings.sshConnectionId = newSshId
  }
  for (const g of backup.groups)
    if (
      !next.groups.some(
        item =>
          item.kind === g.kind &&
          item.name.toLocaleLowerCase() === g.name.toLocaleLowerCase()
      )
    )
      next.groups.push({
        ...g,
        id: next.groups.some(item => item.id === g.id) ? newId() : g.id,
      })
  for (const t of backup.tags)
    if (
      !next.tags.some(
        item => item.name.toLocaleLowerCase() === t.name.toLocaleLowerCase()
      )
    )
      next.tags.push(t)
  return { next, changes }
}
