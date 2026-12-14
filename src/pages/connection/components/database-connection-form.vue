<script setup lang="ts">
import { useI18n } from 'vue-i18n'

import { computed, onMounted, reactive, shallowRef } from 'vue'
import AppButton from '@/components/ui/AppButton.vue'
import AppCheckbox from '@/components/ui/AppCheckbox.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppSegmentGroup from '@/components/ui/AppSegmentGroup.vue'
import AppSelect from '@/components/ui/AppSelect.vue'
import AppSwitch from '@/components/ui/AppSwitch.vue'
import AppTextField from '@/components/ui/AppTextField.vue'
import AppTextarea from '@/components/ui/AppTextarea.vue'
import * as connectionsStore from '@/api/connections'
import * as databaseApi from '@/api/database'
import * as redisApi from '@/api/redis'
import { useConnections } from '@/composables/useConnections'
import { settingNumber, useSettings } from '@/composables/useSettings'
import { toast } from '@/composables/useToast'
import type {
  DatabaseSshTunnelSettings,
  NewConnection,
} from '@/types/connection'
import {
  environmentTagColor,
  isDatabaseConnection,
  tunnelConfigOf,
} from '@/types/connection'
import type { SshAuthMethod } from '@/types/ssh'
import type {
  DatabaseConnectionConfig,
  DatabaseConnectionKind,
  DatabaseEnvironment,
  DatabaseSslMode,
  MysqlFlavor,
} from '@/types/database'
import ConnectionFilePathField from '@/pages/connection/components/connection-file-path-field.vue'
import ConnectionGroupSelect from '@/pages/connection/components/connection-group-select.vue'

const { t } = useI18n()

const { settings } = useSettings()

type SectionId = 'general' | 'ssl' | 'ssh'

const props = withDefaults(
  defineProps<{
    connectionId?: string
    /** 新建时预选的分组名，来自分组右键菜单；编辑已有连接时忽略。 */
    defaultGroup?: string
  }>(),
  {
    connectionId: '',
    defaultGroup: '',
  }
)

const kind = defineModel<DatabaseConnectionKind>('kind', { required: true })

const emit = defineEmits<{
  close: []
}>()

const { create, update, connections } = useConnections()

const activeSection = shallowRef<SectionId>('general')
const testing = shallowRef(false)
// 保存中，避免重复提交存出两条一样的连接
const saving = shallowRef(false)
const loadingConnection = shallowRef(Boolean(props.connectionId))
const savePassword = shallowRef<boolean>(settings.rememberPasswords)
// MariaDB / TiDB 复用 mysql 驱动和 SQL 方言，这里只区分默认端口与显示名
const mysqlFlavor = shallowRef<MysqlFlavor>('mysql')
const databaseKinds: Array<{
  id: DatabaseConnectionKind
  flavor?: MysqlFlavor
  label: string
  icon: string
}> = [
  { id: 'mysql', flavor: 'mysql', label: 'MySQL', icon: 'lucide:database' },
  { id: 'mysql', flavor: 'mariadb', label: 'MariaDB', icon: 'lucide:database' },
  { id: 'mysql', flavor: 'tidb', label: 'TiDB', icon: 'lucide:database' },
  { id: 'postgresql', label: 'PostgreSQL', icon: 'lucide:cylinder' },
  { id: 'sqlite', label: 'SQLite', icon: 'lucide:file-box' },
  { id: 'redis', label: 'Redis', icon: 'lucide:layers' },
]
const sslModeOptions = [
  { value: 'disable', label: 'Disable' },
  { value: 'prefer', label: 'Prefer' },
  { value: 'require', label: 'Require' },
  { value: 'verify-ca', label: 'Verify CA' },
  { value: 'verify-full', label: 'Verify Full' },
] as const
const certificateExtensions = ['pem', 'crt', 'cer'] as const
const privateKeyExtensions = ['pem', 'key'] as const
const portForKind = (
  value: DatabaseConnectionKind,
  flavor: MysqlFlavor = mysqlFlavor.value
): string =>
  value === 'redis'
    ? '6379'
    : value === 'mysql'
      ? flavor === 'tidb'
        ? '4000'
        : '3306'
      : value === 'sqlite'
        ? '0'
        : '5432'
// SQLite 是本地文件：主机字段存文件路径，端口 / 账号 / SSL 都不需要
const isSqlite = computed(() => kind.value === 'sqlite')
const defaultPort = computed(() => portForKind(kind.value))
const databaseLabel = computed(() =>
  kind.value === 'redis'
    ? 'Redis'
    : kind.value === 'mysql'
      ? { mysql: 'MySQL', mariadb: 'MariaDB', tidb: 'TiDB' }[mysqlFlavor.value]
      : kind.value === 'sqlite'
        ? 'SQLite'
        : 'PostgreSQL'
)
const availableSslModes = computed(() =>
  kind.value === 'redis'
    ? sslModeOptions.filter(
        option => option.value === 'disable' || option.value === 'verify-full'
      )
    : sslModeOptions
)

const environmentOptions = computed(() => [
  { value: 'development', label: t('开发环境'), icon: 'lucide:code-2' },
  { value: 'testing', label: t('测试环境'), icon: 'lucide:flask-conical' },
  { value: 'production', label: t('生产环境'), icon: 'lucide:rocket' },
])
const savedSshOptions = computed(() =>
  connections
    .filter(connection => connection.kind === 'ssh')
    .map(connection => ({
      value: connection.id,
      label: `${connection.name} (${connection.username}@${connection.host}:${connection.port})`,
    }))
)

const form = reactive({
  name: '',
  group: props.defaultGroup,
  host: '',
  port: defaultPort.value,
  database: '',
  username: '',
  password: '',
  description: '',
  sslMode: 'prefer' as DatabaseSslMode,
  caCertificate: '',
  clientCertificate: '',
  clientKey: '',
  environment: 'development' as DatabaseEnvironment,
  readOnly: false,
})

const tunnel = reactive({
  enabled: false,
  source: 'saved' as 'saved' | 'manual',
  connectionId: '',
  host: '',
  port: '22',
  username: '',
  authType: 'password' as 'password' | 'privateKey',
  password: '',
  keyPath: '',
  passphrase: '',
})

function tunnelSettings(): DatabaseSshTunnelSettings | undefined {
  if (!tunnel.enabled || isSqlite.value) return undefined
  const auth: SshAuthMethod =
    tunnel.authType === 'password'
      ? { type: 'password', password: tunnel.password }
      : {
          type: 'privateKey',
          path: tunnel.keyPath.trim(),
          ...(tunnel.passphrase ? { passphrase: tunnel.passphrase } : {}),
        }
  return tunnel.source === 'saved'
    ? {
        enabled: true,
        connectionId: tunnel.connectionId,
        host: '',
        port: 22,
        username: '',
        auth: { type: 'agent' },
      }
    : {
        enabled: true,
        host: tunnel.host.trim(),
        port: Number(tunnel.port),
        username: tunnel.username.trim(),
        auth,
      }
}

function loadTunnel(saved?: DatabaseSshTunnelSettings): void {
  if (!saved) return
  Object.assign(tunnel, {
    enabled: saved.enabled,
    source: saved.connectionId ? 'saved' : 'manual',
    connectionId: saved.connectionId ?? '',
    host: saved.host,
    port: String(saved.port),
    username: saved.username,
    authType: saved.auth.type === 'privateKey' ? 'privateKey' : 'password',
    password: saved.auth.type === 'password' ? saved.auth.password : '',
    keyPath: saved.auth.type === 'privateKey' ? saved.auth.path : '',
    passphrase:
      saved.auth.type === 'privateKey' ? (saved.auth.passphrase ?? '') : '',
  })
}

function validateTunnel(): string {
  if (!tunnel.enabled || isSqlite.value) return ''
  if (tunnel.source === 'saved')
    return tunnel.connectionId ? '' : t('请选择 SSH 连接')
  const port = Number(tunnel.port)
  if (!tunnel.host.trim() || !tunnel.username.trim())
    return t('请填写 SSH 主机和用户名')
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    return t('端口必须是 1–65535 之间的整数')
  if (tunnel.authType === 'privateKey' && !tunnel.keyPath.trim())
    return t('请选择 SSH 私钥文件')
  return ''
}

const isReady = computed<boolean>(
  () =>
    form.name.trim().length > 0 &&
    form.host.trim().length > 0 &&
    (kind.value === 'redis' ||
      kind.value === 'sqlite' ||
      form.username.trim().length > 0)
)

onMounted(loadConnection)

async function loadConnection(): Promise<void> {
  if (!props.connectionId) return

  try {
    const connection = await connectionsStore.get(props.connectionId)
    if (!connection || !isDatabaseConnection(connection)) {
      toast.error(t('找不到要编辑的数据库连接'))
      return
    }

    const settings = connection.settings
    kind.value = connection.kind
    mysqlFlavor.value = settings.mysqlFlavor ?? 'mysql'
    Object.assign(form, {
      name: connection.name,
      group: connection.group,
      host: connection.host,
      port: String(connection.port),
      database: settings.database,
      username: connection.username,
      password: settings.password,
      description: connection.description,
      sslMode: settings.sslMode ?? (settings.ssl ? 'prefer' : 'disable'),
      caCertificate: settings.caCertificate ?? '',
      clientCertificate: settings.clientCertificate ?? '',
      clientKey: settings.clientKey ?? '',
      environment: settings.environment ?? 'development',
      readOnly: settings.readOnly ?? false,
    })
    loadTunnel(settings.sshTunnel)
    savePassword.value = Boolean(settings.password)
  } catch (error) {
    toast.error({
      title: t('读取连接失败'),
      description: databaseApi.errorMessage(error),
    })
  } finally {
    loadingConnection.value = false
  }
}

/** 判断类型选项是否选中；MySQL 系列还要比较具体产品。 */
function isKindActive(option: {
  id: DatabaseConnectionKind
  flavor?: MysqlFlavor
}): boolean {
  return (
    kind.value === option.id &&
    (!option.flavor || option.flavor === mysqlFlavor.value)
  )
}

/** 切换数据库协议；端口仍是旧协议默认值时一并换成新默认值。 */
function selectKind(
  nextKind: DatabaseConnectionKind,
  nextFlavor: MysqlFlavor = 'mysql'
): void {
  if (nextKind === kind.value && nextFlavor === mysqlFlavor.value) return

  const previousDefaultPort = defaultPort.value
  const wasRedis = kind.value === 'redis'
  kind.value = nextKind
  mysqlFlavor.value = nextFlavor

  if (nextKind === 'redis' || wasRedis) {
    form.database = nextKind === 'redis' ? '0' : ''
    form.sslMode = nextKind === 'redis' ? 'disable' : 'prefer'
  }

  if (!form.port.trim() || form.port === previousDefaultPort)
    form.port = portForKind(nextKind)
  if (nextKind === 'sqlite') {
    form.sslMode = 'disable'
    activeSection.value = 'general'
  }
}

function selectedFileName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path
}

function handleSslFileSelected(label: string, path: string): void {
  toast.success({
    title: t('已选择{value0}', { value0: label }),
    description: selectedFileName(path),
  })
}

function handleSslFileError(message: string): void {
  toast.error({ title: t('选择 SSL 文件失败'), description: message })
}

/** 校验必填项，不通过则跳回 General 并提示 */
function validate(): boolean {
  if (!isReady.value) {
    activeSection.value = 'general'
    toast.warning(
      kind.value === 'sqlite'
        ? t('请填写连接名称并选择数据库文件')
        : kind.value === 'redis'
          ? t('请填写连接名称和主机')
          : t('请填写连接名称、主机和用户名')
    )
    return false
  }

  if (isSqlite.value) return true

  const tunnelProblem = validateTunnel()
  if (tunnelProblem) {
    activeSection.value = 'ssh'
    toast.warning(tunnelProblem)
    return false
  }

  const port = Number(form.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    activeSection.value = 'general'
    toast.warning(t('端口必须是 1–65535 之间的整数'))
    return false
  }

  if (
    kind.value === 'redis' &&
    form.database.trim() &&
    !/^\d{1,10}$/.test(form.database.trim())
  ) {
    activeSection.value = 'general'
    toast.warning(t('Redis 数据库索引必须是非负整数'))
    return false
  }

  if (
    form.sslMode !== 'disable' &&
    Boolean(form.clientCertificate.trim()) !== Boolean(form.clientKey.trim())
  ) {
    activeSection.value = 'ssl'
    toast.warning(t('客户端证书和客户端私钥需要同时选择'))
    return false
  }

  return true
}

function buildConfig(): DatabaseConnectionConfig {
  return {
    kind: kind.value,
    host: form.host.trim(),
    port: Number(form.port),
    username: form.username.trim(),
    password: form.password,
    database: form.database.trim(),
    sslMode: form.sslMode,
    caCertificate: form.caCertificate.trim(),
    clientCertificate: form.clientCertificate.trim(),
    clientKey: form.clientKey.trim(),
    timeoutSecs: settingNumber('databaseTimeout', 30),
    maxConnections: settingNumber('maxDatabaseConnections', 10),
    environment: form.environment,
    readOnly: form.readOnly,
    ...tunnelConfigOf(tunnelSettings()),
  }
}

/** 真正建立驱动连接并立即释放，用于验证网络、TLS 与认证配置。 */
async function testConnection(): Promise<void> {
  if (!validate() || testing.value) return

  testing.value = true
  try {
    const config = buildConfig()
    if (config.kind === 'redis') await redisApi.testConnection(config)
    else await databaseApi.testConnection({ ...config, kind: config.kind })
    toast.success(t('数据库连接成功'))
  } catch (error) {
    toast.error({
      title: t('数据库连接失败'),
      description: databaseApi.errorMessage(error),
    })
  } finally {
    testing.value = false
  }
}

/**
 * 保存连接。
 *
 * 存下来之后侧栏的 Databases 分组就能看到它、点开成标签页；
 * Redis 与 SQL 数据库共用连接存储，各自建立原生驱动会话。
 */
async function saveConnection(): Promise<void> {
  if (!validate() || saving.value) return

  saving.value = true

  try {
    const input: NewConnection = {
      name: form.name.trim(),
      kind: kind.value,
      host: form.host.trim(),
      port: Number(form.port) || Number(defaultPort.value),
      username: form.username.trim(),
      group: form.group.trim(),
      description: form.description.trim(),
      tags: [],
      tagColor: environmentTagColor(form.environment),
      settings: {
        database: form.database.trim(),
        // 没勾"保存密码"就不写进存储，下次连接时再问
        password: savePassword.value ? form.password : '',
        ssl: form.sslMode !== 'disable',
        sslMode: form.sslMode,
        caCertificate: form.caCertificate.trim(),
        clientCertificate: form.clientCertificate.trim(),
        clientKey: form.clientKey.trim(),
        environment: form.environment,
        readOnly: form.readOnly,
        sshTunnel: tunnelSettings(),
        ...(kind.value === 'mysql' ? { mysqlFlavor: mysqlFlavor.value } : {}),
      },
    }

    if (props.connectionId) await update(props.connectionId, input)
    else await create(input)

    toast.success(
      props.connectionId ? t('数据库连接已更新') : t('数据库连接已保存')
    )
    emit('close')
  } catch (err) {
    toast.error({
      title: t('保存数据库连接失败'),
      description: databaseApi.errorMessage(err),
    })
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <form
    class="flex min-h-0 flex-1 flex-col"
    @submit.prevent="saveConnection"
  >
    <!-- 数据库连接分段栏，按数据库类型展示可配置的区域。 -->
    <AppSegmentGroup
      class="connection-tabs"
      role="tablist"
      :aria-label="`${databaseLabel} connection settings`"
    >
      <AppButton
        v-for="section in isSqlite
          ? ([{ id: 'general', label: t('General') }] as const)
          : ([
              { id: 'general', label: t('General') },
              { id: 'ssl', label: 'SSL' },
              { id: 'ssh', label: 'SSH 隧道' },
            ] as const)"
        :key="section.id"
        variant="bare"
        role="tab"
        :aria-selected="activeSection === section.id"
        :class="[
          'connection-tab',
          activeSection === section.id && 'connection-tab-active',
        ]"
        @click="activeSection = section.id"
      >
        {{ t(section.label) }}
      </AppButton>
    </AppSegmentGroup>

    <div class="scroll-thin min-h-0 flex-1 overflow-y-auto px-5 py-4">
      <div
        v-if="activeSection === 'general'"
        class="database-fields grid gap-3.5"
      >
        <fieldset class="space-y-1.5">
          <legend class="connection-label">{{ t('Connection Type') }}</legend>
          <div
            class="database-kinds"
            role="radiogroup"
            :aria-label="t('Database type')"
          >
            <AppButton
              v-for="option in databaseKinds"
              :key="option.flavor ?? option.id"
              variant="bare"
              role="radio"
              :aria-checked="isKindActive(option)"
              :class="[
                'database-kind',
                isKindActive(option) && 'database-kind-active',
              ]"
              @click="selectKind(option.id, option.flavor)"
            >
              <AppIcon
                :name="option.icon"
                :size="13"
              />
              <span>{{ option.label }}</span>
            </AppButton>
          </div>
        </fieldset>

        <div
          class="connection-identity grid grid-cols-[minmax(0,1fr)_160px] gap-3"
        >
          <AppTextField
            v-model="form.name"
            :label="t('Connection Name')"
            :placeholder="`e.g. ${databaseLabel} Database`"
            required
            autofocus
          />
          <ConnectionGroupSelect
            v-model="form.group"
            kind="database"
          />
        </div>

        <ConnectionFilePathField
          v-if="isSqlite"
          v-model="form.host"
          :label="t('数据库文件')"
          :placeholder="
            t('选择或输入 .db / .sqlite 文件路径（不存在时自动创建）')
          "
          :dialog-title="t('选择 SQLite 数据库文件')"
          filter-name="SQLite"
          :extensions="['db', 'sqlite', 'sqlite3', 'db3']"
          @error="handleSslFileError"
        />

        <div
          v-if="!isSqlite"
          class="connection-endpoint grid grid-cols-[minmax(0,1fr)_112px] gap-3"
        >
          <AppTextField
            v-model="form.host"
            :label="t('Host')"
            :placeholder="t('localhost or db.example.com')"
            inputmode="url"
            required
          />
          <AppTextField
            v-model="form.port"
            :label="t('Port')"
            :placeholder="defaultPort"
            inputmode="numeric"
            required
          />
        </div>

        <AppTextField
          v-if="!isSqlite"
          v-model="form.database"
          :label="
            kind === 'redis'
              ? t('Redis 数据库索引（默认 0）')
              : t('Database Name (Optional)')
          "
          :placeholder="kind === 'redis' ? '0' : t('e.g. production')"
          :inputmode="kind === 'redis' ? 'numeric' : 'text'"
        />

        <AppTextField
          v-if="!isSqlite"
          v-model="form.username"
          :label="kind === 'redis' ? t('ACL 用户名（可选）') : t('Username')"
          :placeholder="
            kind === 'redis'
              ? 'default'
              : kind === 'mysql'
                ? 'e.g. root'
                : 'e.g. postgres'
          "
          autocomplete="username"
          :required="kind !== 'redis'"
        />

        <div
          v-if="!isSqlite"
          class="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-3"
        >
          <AppTextField
            v-model="form.password"
            :label="t('Password')"
            type="password"
            :placeholder="t('Enter password')"
            autocomplete="current-password"
          />
          <AppCheckbox
            v-model="savePassword"
            :label="t('Save password')"
            :disabled="!settings.rememberPasswords"
            class="mb-2"
          />
        </div>

        <template v-if="kind !== 'redis'">
          <!-- 环境选择：在当前值和候选项中显示图标。 -->
          <AppSelect
            icon="lucide:layers"
            v-model="form.environment"
            :label="t('环境')"
            :options="environmentOptions"
          />
          <AppSwitch
            v-model="form.readOnly"
            :label="t('只读连接')"
            :description="t('拒绝所有写入语句，并在数据库会话层启用只读')"
          />
        </template>

        <AppTextarea
          v-model="form.description"
          :label="t('Description (Optional)')"
          :rows="2"
          class="resize-none"
          :placeholder="t('Add a description for this connection…')"
        />
      </div>

      <div
        v-else-if="activeSection === 'ssh'"
        class="grid gap-3.5"
      >
        <AppSwitch
          v-model="tunnel.enabled"
          :label="t('通过 SSH 隧道连接')"
          :description="t('连接断开后自动重连，关闭数据库会话时释放隧道')"
        />
        <template v-if="tunnel.enabled">
          <!-- SSH 服务器选择：在当前值和候选项中显示图标。 -->
          <AppSelect
            icon="lucide:server"
            v-model="tunnel.source"
            :label="t('SSH 服务器')"
            :options="[
              { value: 'saved', label: t('使用已保存的 SSH 连接') },
              { value: 'manual', label: t('手动填写') },
            ]"
          />
          <!-- SSH 连接选择：在当前值和候选项中显示图标。 -->
          <AppSelect
            icon="lucide:server"
            v-if="tunnel.source === 'saved'"
            v-model="tunnel.connectionId"
            :label="t('SSH 连接')"
            :options="savedSshOptions"
          />
          <template v-else>
            <div
              class="connection-endpoint grid grid-cols-[minmax(0,1fr)_112px] gap-3"
            >
              <AppTextField
                v-model="tunnel.host"
                :label="t('SSH 主机')"
                required
              />
              <AppTextField
                v-model="tunnel.port"
                :label="t('Port')"
                inputmode="numeric"
                required
              />
            </div>
            <AppTextField
              v-model="tunnel.username"
              :label="t('SSH 用户名')"
              required
            />
            <!-- 认证方式选择：在当前值和候选项中显示图标。 -->
            <AppSelect
              icon="lucide:key-round"
              v-model="tunnel.authType"
              :label="t('认证方式')"
              :options="[
                { value: 'password', label: t('密码'), icon: 'lucide:lock-keyhole' },
                { value: 'privateKey', label: t('私钥'), icon: 'lucide:key-round' },
              ]"
            />
            <AppTextField
              v-if="tunnel.authType === 'password'"
              v-model="tunnel.password"
              :label="t('SSH 密码')"
              type="password"
            />
            <template v-else>
              <ConnectionFilePathField
                v-model="tunnel.keyPath"
                :label="t('SSH 私钥文件')"
                :placeholder="t('选择或输入私钥文件路径')"
                :dialog-title="t('选择 SSH 私钥文件')"
                :filter-name="t('SSH 私钥文件')"
                :extensions="['*']"
                @error="handleSslFileError"
              />
              <AppTextField
                v-model="tunnel.passphrase"
                :label="t('私钥口令（可选）')"
                type="password"
              />
            </template>
          </template>
        </template>
      </div>

      <div
        v-else
        class="grid gap-3.5"
      >
        <div class="connection-section-copy">
          {{ t('connection.sslHelp', { type: databaseLabel }) }}
        </div>

        <!-- SSL 模式选择：在当前值和候选项中显示图标。 -->
        <AppSelect
          icon="lucide:shield-check"
          v-model="form.sslMode"
          :label="t('SSL Mode')"
          :options="
            availableSslModes.map(option => ({
              ...option,
              label: t(option.label),
            }))
          "
        />

        <template v-if="form.sslMode !== 'disable'">
          <ConnectionFilePathField
            v-model="form.caCertificate"
            :label="t('CA Certificate')"
            :placeholder="t('选择或输入 CA 证书路径')"
            :dialog-title="t('选择 CA 证书')"
            :filter-name="t('CA 证书')"
            :extensions="certificateExtensions"
            @selected="handleSslFileSelected(t('CA 证书'), $event)"
            @error="handleSslFileError"
          />
          <ConnectionFilePathField
            v-model="form.clientCertificate"
            :label="t('Client Certificate')"
            :placeholder="t('可选：选择客户端证书')"
            :dialog-title="t('选择客户端证书')"
            :filter-name="t('客户端证书')"
            :extensions="certificateExtensions"
            @selected="handleSslFileSelected(t('客户端证书'), $event)"
            @error="handleSslFileError"
          />
          <ConnectionFilePathField
            v-model="form.clientKey"
            :label="t('Client Key')"
            :placeholder="t('可选：选择客户端私钥')"
            :dialog-title="t('选择客户端私钥')"
            :filter-name="t('客户端私钥')"
            :extensions="privateKeyExtensions"
            @selected="handleSslFileSelected(t('客户端私钥'), $event)"
            @error="handleSslFileError"
          />
        </template>
      </div>
    </div>

    <footer class="connection-footer">
      <AppButton
        :disabled="testing || loadingConnection"
        @click="testConnection"
      >
        {{ testing ? t('Testing…') : t('Test Connection') }}
      </AppButton>
      <div class="flex-1" />
      <AppButton @click="emit('close')"> {{ t('Cancel') }} </AppButton>
      <AppButton
        type="submit"
        variant="primary"
        :disabled="saving || loadingConnection"
      >
        {{ saving ? t('Saving…') : t('Save') }}
      </AppButton>
    </footer>
  </form>
</template>

<style scoped>
.connection-tabs {
  display: flex;
  height: 40px;
  flex-shrink: 0;
  align-items: stretch;
  gap: 2px;
  border-bottom: 1px solid var(--color-line-soft);
  padding: 0 18px;
}

.connection-tab {
  position: relative;
  min-width: 74px;
  justify-content: center;
  cursor: pointer;
  padding: 0 12px;
  color: var(--color-txt-3);
  font-size: 11.5px;
  transition: color 150ms ease;
}

.connection-tab:hover,
.connection-tab:focus-visible {
  color: var(--color-txt-2);
  outline: none;
}

.connection-tab-active {
  color: var(--color-txt);
}

.connection-tab-active::after {
  position: absolute;
  right: 10px;
  bottom: -1px;
  left: 10px;
  height: 2px;
  border-radius: 2px 2px 0 0;
  background: var(--color-violet);
  content: '';
  box-shadow: 0 0 10px color-mix(in oklch, var(--color-violet) 45%, transparent);
}

.connection-label {
  display: block;
  color: var(--color-txt-2);
  font-size: 11px;
  font-weight: 500;
}

.database-kinds {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}

.database-kind {
  display: inline-flex;
  height: 32px;
  cursor: pointer;
  align-items: center;
  justify-content: center;
  gap: 7px;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: color-mix(in oklch, var(--color-panel) 88%, transparent);
  color: var(--color-txt-3);
  font-size: 11.5px;
  transition:
    border-color 150ms ease,
    background-color 150ms ease,
    color 150ms ease,
    box-shadow 150ms ease;
}

.database-kind:hover,
.database-kind:focus-visible {
  border-color: var(--color-line-strong);
  color: var(--color-txt-2);
  outline: none;
}

.database-kind-active {
  border-color: color-mix(in oklch, var(--color-violet) 65%, transparent);
  background: color-mix(in oklch, var(--color-violet) 14%, var(--color-card));
  color: var(--color-txt);
  box-shadow: 0 0 0 1px
    color-mix(in oklch, var(--color-violet) 12%, transparent);
}

.connection-section-copy {
  border: 1px solid var(--color-line-soft);
  border-radius: 8px;
  background: color-mix(in oklch, var(--color-card) 62%, transparent);
  padding: 10px 12px;
  color: var(--color-txt-3);
  font-size: 11.5px;
}

.connection-footer {
  display: flex;
  height: 58px;
  flex-shrink: 0;
  align-items: center;
  gap: 9px;
  border-top: 1px solid var(--color-line-soft);
  background: color-mix(in oklch, var(--color-panel) 34%, transparent);
  padding: 0 18px;
}

@media (prefers-reduced-motion: reduce) {
  .database-kind {
    transition: none;
  }
}
</style>
