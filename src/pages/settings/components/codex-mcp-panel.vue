<script setup lang="ts">
import {
  computed,
  onMounted,
  reactive,
  shallowRef,
  useTemplateRef,
  watch,
} from 'vue'
import { useEventListener } from '@vueuse/core'
import { useI18n } from 'vue-i18n'
import * as mcp from '@/api/codex-mcp'
import { errorMessage } from '@/api/ssh'
import AppButton from '@/components/ui/AppButton.vue'
import AppCheckbox from '@/components/ui/AppCheckbox.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppInput from '@/components/ui/AppInput.vue'
import AppSegmentGroup from '@/components/ui/AppSegmentGroup.vue'
import AppSelect from '@/components/ui/AppSelect.vue'
import { useCodexPrompt } from '@/composables/useCodexPrompt'
import { toast } from '@/composables/useToast'
import { translateNativeMessage } from '@/i18n/native'
import { copyText } from '@/utils/clipboard'
import { skinRuntime } from '@/utils/skin-state'
import { formatDateTime } from '@/utils/time'
import { IS_TAURI } from '@/utils/window'

const { t } = useI18n()
const { copyPrompt } = useCodexPrompt()
const editor = useTemplateRef<HTMLElement>('editor')
const sessions = shallowRef<Pick<mcp.Status, 'ssh' | 'databases'>>()
const grants = shallowRef<mcp.Grant[]>([])
const pending = shallowRef('')
const busy = computed(() => Boolean(pending.value))
const kind = shallowRef<mcp.Target['kind']>('ssh')
const sessionId = shallowRef('')
const scope = shallowRef('all')
const root = shallowRef('')
const tableKey = shallowRef('')
const tableRefresh = shallowRef(0)
const tables = shallowRef<mcp.Table[]>([])
const tableState = shallowRef<'loading' | 'error' | 'ready'>('ready')
const editing = shallowRef<mcp.Grant>()
const denied = { read: false, create: false, update: false, delete: false }
const permissions = reactive<mcp.Permissions>({ ...denied })
const scopes = computed(() => [
  { value: 'all', label: t('全部路径') },
  { value: 'directory', label: t('仅指定目录') },
])
const kinds = computed(
  () =>
    [
      { value: 'ssh', label: t('SSH 文件'), icon: 'lucide:folder' },
      { value: 'database', label: t('数据库表'), icon: 'lucide:database' },
    ] as const
)
const operations = computed(
  () =>
    [
      { key: 'read', ssh: t('读取文件'), database: t('查询行') },
      { key: 'create', ssh: t('新建文件'), database: t('新增行') },
      { key: 'update', ssh: t('修改文件'), database: t('修改行') },
      { key: 'delete', ssh: t('删除文件'), database: t('删除行') },
    ] as const
)

/** 原生会话 ID 末尾是进程内递增序号。仅重名时前置序号，窄窗口也能区分。 */
function distinguishSessions(
  items: { value: string; label: string; description: string }[]
) {
  const counts = new Map<string, number>()
  for (const { label } of items) counts.set(label, (counts.get(label) ?? 0) + 1)
  return items.map(item => {
    if (counts.get(item.label) === 1) return item
    const sequence = item.value.split('-').at(-1)
    return { ...item, label: `#${sequence} · ${item.label}` }
  })
}

const options = computed(() => ({
  ssh: distinguishSessions(
    (sessions.value?.ssh ?? []).map(session => ({
      value: session.id,
      label: `${session.username}@${session.host}:${session.port}`,
      description: formatDateTime(session.connectedAt),
    }))
  ),
  database: distinguishSessions(
    (sessions.value?.databases ?? []).map(session => ({
      value: session.sessionId,
      label: `${session.endpoint} · ${session.database}`,
      description: [
        session.kind,
        session.environment === 'production' && t('生产环境'),
        session.readOnly && t('只读'),
      ]
        .filter(Boolean)
        .join(' · '),
    }))
  ),
}))
const database = computed(() =>
  kind.value === 'database'
    ? sessions.value?.databases.find(item => item.sessionId === sessionId.value)
    : undefined
)
const tableOptions = computed(() =>
  tables.value.map(({ schema, name }) => ({
    value: JSON.stringify([schema, name]),
    label: [schema, name].filter(Boolean).join('.'),
  }))
)
/** 等待加载或读取失败时不误报“数据库为空”。 */
const tableHint = computed(() => {
  if (tableState.value === 'loading') return t('读取中…')
  if (tableState.value === 'error') return t('对象列表加载失败，请刷新重试')
  return database.value && !tables.value.length
    ? t('当前数据库暂无数据表')
    : t('选择数据表')
})

/** 路径或表切换时权限一律归零。已授权目标必须通过修改入口显式载入。 */
watch(
  [scope, root, tableKey, sessionId, kind],
  () => Object.assign(permissions, denied),
  { flush: 'sync' }
)
// 目标类型变化后必须手动重选会话。
watch(
  kind,
  () => {
    sessionId.value = ''
  },
  { flush: 'sync' }
)
// 切换连接时，不能沿用上一台机器的目录或表。
watch(
  sessionId,
  () => {
    scope.value = 'all'
    root.value = ''
    tableKey.value = ''
  },
  { flush: 'sync' }
)

// 后台同步只替换会话对象。同一会话且未切库时保留选表和勾选，手动刷新可重新拉表。
watch(
  [
    () => (editing.value ? undefined : database.value?.sessionId),
    () => (editing.value ? undefined : database.value?.database),
    () => tableRefresh.value,
  ],
  async ([id, db], _, onCleanup) => {
    tableKey.value = ''
    tables.value = []
    tableState.value = id && db ? 'loading' : 'ready'
    if (!id || !db) return
    let stale = false
    onCleanup(() => {
      stale = true
    })
    try {
      const result = await mcp.tables(id, db)
      if (stale) return
      tables.value = result
      tableState.value = 'ready'
    } catch (error) {
      if (stale) return
      tableState.value = 'error'
      toast.error(translateNativeMessage(errorMessage(error)))
    }
  }
)

/** 和原生端一样去掉尾部斜杠，防止同一目录被当成新目标覆盖原授权。 */
const validRoot = computed(() => {
  if (scope.value === 'all') return '/'
  const path = root.value.replace(/\/+$/, '')
  const parts = path.slice(1).split('/')
  if (!path.startsWith('/') || ['proc', 'sys', 'dev'].includes(parts[0])) return
  if (
    parts.some(
      part => !part || part === '.' || part === '..' || /[\\:]/.test(part)
    )
  )
    return
  return path
})
const target = computed<mcp.Target | undefined>(() => {
  if (editing.value) return editing.value.target
  if (!sessionId.value) return
  if (kind.value === 'ssh') {
    if (validRoot.value)
      return { kind: 'ssh', sessionId: sessionId.value, root: validRoot.value }
    return
  }
  const index = tableOptions.value.findIndex(
    option => option.value === tableKey.value
  )
  const table = tables.value[index]
  if (!database.value || !table) return
  return {
    kind: 'database',
    sessionId: sessionId.value,
    database: database.value.database,
    schema: table.schema,
    table: table.name,
  }
})

/** 仅比较完整范围，同名的跨库表和不同会话的同一路径互不影响。 */
const duplicate = computed(() => {
  const current = target.value
  if (!current || editing.value) return false
  return grants.value.some(
    ({ target: other }) =>
      other.sessionId === current.sessionId &&
      (current.kind === 'ssh'
        ? other.kind === 'ssh' && other.root === current.root
        : other.kind === 'database' &&
          other.database === current.database &&
          other.schema === current.schema &&
          other.table === current.table)
  )
})
const canSave = computed(
  () =>
    !busy.value &&
    target.value &&
    !duplicate.value &&
    (!database.value?.readOnly ||
      !(permissions.create || permissions.update || permissions.delete)) &&
    Object.values(permissions).some(Boolean) &&
    operations.value.some(
      ({ key }) => permissions[key] !== editing.value?.permissions[key]
    )
)

/** 授权列表与修改面板使用同一条目标摘要，不包含配置或令牌。 */
function targetLabel(item: mcp.Target): string {
  const session = options.value[item.kind].find(
    option => option.value === item.sessionId
  )
  const name = session?.label ?? t('已断开')
  if (item.kind === 'ssh')
    return `${name} · ${item.root === '/' ? t('全部路径') : item.root}`
  // MySQL 和 SQLite 的 schema 已出现在会话名称中，只需追加表名。
  if (session && item.schema === item.database) return `${name}.${item.table}`
  return `${name} · ${[item.schema, item.table].filter(Boolean).join('.')}`
}

/** 只列出服务端已确认的权限，不使用表单中尚未提交的勾选。 */
function permissionLabel(grant: mcp.Grant): string {
  return operations.value
    .filter(op => grant.permissions[op.key])
    .map(op => op[grant.target.kind])
    .join(' · ')
}

/** 进入修改时锁定范围，撤销或完成后清空勾选，避免沿用上一份授权。 */
function edit(item?: mcp.Grant): void {
  editing.value = item
  tableKey.value = ''
  root.value = ''
  kind.value = item?.target.kind ?? kind.value
  sessionId.value = item?.target.sessionId ?? ''
  scope.value =
    item?.target.kind === 'ssh' && item.target.root !== '/'
      ? 'directory'
      : 'all'
  Object.assign(permissions, item?.permissions ?? denied)
  if (item) editor.value?.scrollIntoView({ block: 'nearest' })
}

/** 同步其他窗口的变更。仅在编辑的授权已失效、权限已变或目标断开时清理过期表单。 */
function applyStatus(result: mcp.Status): void {
  sessions.value = { ssh: result.ssh, databases: result.databases }
  grants.value = result.grants
  const draft = editing.value
  if (draft) {
    const active = result.grants.find(item => item.id === draft.id)
    if (
      !active ||
      operations.value.some(
        ({ key }) => active.permissions[key] !== draft.permissions[key]
      )
    )
      edit()
  }
  if (
    sessionId.value &&
    !options.value[kind.value].some(option => option.value === sessionId.value)
  )
    edit()
  if (duplicate.value) Object.assign(permissions, denied)
}

// 从主窗口返回时静默同步，不打断正在输入的目录，不让旧快照覆盖较新的操作。
let statusVersion = 0
useEventListener('focus', async () => {
  if (!IS_TAURI || busy.value) return
  const version = ++statusVersion
  const result = await mcp.status().catch(() => undefined)
  if (result && version === statusVersion) applyStatus(result)
})

/** 提示词和可选配置分开请求，避免并发复制覆盖剪贴板。 */
async function run(
  action: 'refresh' | 'save' | 'prompt' | 'copy' | 'revoke' | 'stop',
  id = ''
): Promise<void> {
  if (!IS_TAURI || busy.value || (action === 'save' && !canSave.value)) return
  statusVersion++
  pending.value = action + id
  try {
    if (action === 'refresh') {
      applyStatus(await mcp.status())
      tableRefresh.value++
    } else if (action === 'save' && target.value) {
      const saved = await mcp.grant(
        target.value,
        { ...permissions },
        editing.value?.id
      )
      grants.value = [
        saved,
        ...grants.value.filter(item => item.id !== saved.id),
      ]
      toast.success(editing.value ? t('权限已更新') : t('已开通授权'))
      edit()
    } else if (action === 'prompt') {
      await copyPrompt(id)
    } else if (action === 'copy') {
      await copyText(await mcp.config(id))
      toast.success(t('Codex 配置已复制'))
    } else if (action === 'revoke') {
      await mcp.revoke(id)
      grants.value = grants.value.filter(item => item.id !== id)
      if (editing.value?.id === id) edit()
      toast.success(t('授权已撤销'))
    } else if (action === 'stop') {
      await mcp.stop()
      grants.value = []
      edit()
      toast.success(t('已停用 Codex MCP'))
    }
  } catch (error) {
    toast.error(
      action === 'copy'
        ? t('复制失败')
        : translateNativeMessage(errorMessage(error))
    )
  } finally {
    pending.value = ''
  }
}

// 进入面板时只查询状态，不启动服务、不生成配置。
onMounted(() => void run('refresh'))
</script>

<template>
  <section
    class="settings-page scroll-thin text-txt flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5.5 text-xs"
    aria-label="Codex MCP"
  >
    <!-- 授权概览：展示真实开放状态与刷新、停用入口。 -->
    <header class="flex flex-wrap items-center gap-2">
      <h2 class="text-sm font-semibold">
        {{ skinRuntime.layout === 'twilight' ? t('会话授权') : 'Codex MCP' }}
      </h2>
      <span
        v-if="sessions"
        role="status"
        class="flex items-center gap-1.5 text-[11px]"
        :class="grants.length ? 'text-success' : 'text-txt-2'"
      >
        <span class="size-1.5 rounded-full bg-current" />
        {{
          grants.length
            ? t('已授权 {count} 个目标', { count: grants.length })
            : t('已停用')
        }}
      </span>
      <span class="flex-1" />
      <!-- 授权概览：刷新已连接的会话与授权。 -->
      <AppButton
        size="sm"
        :disabled="!IS_TAURI || busy"
        @click="run('refresh')"
      >
        <!-- 刷新按钮：请求期间显示旋转图标。 -->
        <AppIcon
          name="lucide:refresh-cw"
          :size="13"
          :class="pending === 'refresh' && 'motion-safe:animate-spin'"
        />
        {{ t('刷新') }}
      </AppButton>
      <!-- 授权概览：立即撤销全部访问。 -->
      <AppButton
        v-if="grants.length"
        size="sm"
        variant="danger"
        :disabled="busy"
        @click="run('stop')"
      >
        {{ t('全部停用') }}
      </AppButton>
    </header>
    <p
      v-if="!IS_TAURI"
      class="text-txt-2"
    >
      {{ t('请在 MiraiHub 桌面应用中管理 Codex 授权。') }}
    </p>
    <p
      v-else-if="!sessions"
      role="status"
      class="text-txt-2 flex flex-1 items-center justify-center gap-2"
    >
      <!-- 首次加载：在内容区居中显示进度。 -->
      <AppIcon
        v-if="busy"
        name="lucide:loader-circle"
        class="motion-safe:animate-spin"
      />
      {{ busy ? t('读取中…') : t('无法读取会话和授权') }}
    </p>
    <template v-else>
      <p class="text-txt-2 -mt-2 text-[11px] leading-relaxed">
        {{
          t('仅开放勾选的操作。请保持连接，断开或重启 MiraiHub 后需重新授权。')
        }}
      </p>
      <!-- 目标选择：默认覆盖所选机器上的普通文件，也可缩小到单个目录。 -->
      <div
        ref="editor"
        class="settings-rows border-line rounded-card grid gap-3 border p-4"
      >
        <div v-if="editing">
          <h3 class="mb-1 font-semibold">{{ t('修改权限') }}</h3>
          <p class="text-txt-2 font-mono text-[11px] wrap-anywhere">
            {{ targetLabel(editing.target) }}
          </p>
        </div>
        <template v-else>
          <!-- 类型切换：分段按钮区分远端文件与数据库表。 -->
          <AppSegmentGroup
            role="group"
            :aria-label="t('授权类型')"
            class="settings-segments bg-card flex rounded-lg p-0.5"
          >
            <button
              v-for="option in kinds"
              :key="option.value"
              type="button"
              :disabled="busy"
              class="text-txt-2 aria-pressed:bg-raised aria-pressed:text-txt flex h-7 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md text-xs"
              :aria-pressed="kind === option.value"
              @click="kind = option.value"
            >
              <!-- 分段按钮：区分目标类型。 -->
              <AppIcon
                :name="option.icon"
                :size="13"
              />
              {{ option.label }}
            </button>
          </AppSegmentGroup>
          <p
            v-if="!options[kind].length"
            class="text-txt-2 py-5 text-center leading-5"
          >
            {{
              kind === 'ssh'
                ? t('请先在主窗口连接 SSH 服务器，然后刷新。')
                : t('请先在主窗口连接并打开数据库，然后刷新。')
            }}
          </p>
          <div
            v-else
            class="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,190px),1fr))] items-end gap-3"
          >
            <!-- 会话选择：只列出当前在线且可用的连接。 -->
            <AppSelect
              v-model="sessionId"
              :label="kind === 'ssh' ? t('SSH 会话') : t('数据库会话')"
              :options="options[kind]"
              :disabled="busy"
              :placeholder="t('选择在线会话')"
              class="min-w-0"
            />
            <!-- 文件范围：默认无需输入目录，收窄范围后再指定路径。 -->
            <AppSelect
              v-if="kind === 'ssh'"
              v-model="scope"
              :label="t('文件范围')"
              :options="scopes"
              :disabled="busy || !sessionId"
              class="min-w-0"
            />
            <!-- 表选择：显示表所属的 schema，支持筛选。 -->
            <AppSelect
              v-else
              v-model="tableKey"
              :label="t('数据库表')"
              :options="tableOptions"
              :disabled="busy || !tables.length"
              searchable
              :placeholder="tableHint"
              class="min-w-0"
            />
            <label
              v-if="kind === 'ssh' && scope === 'directory'"
              class="text-txt-2 col-span-full grid min-w-0 gap-1.5 text-[11px] font-medium"
            >
              {{ t('远端目录') }}
              <!-- 限制到目录时必须明确提供绝对路径，留空不会退回全部路径。 -->
              <AppInput
                v-model="root"
                :disabled="busy || !sessionId"
                monospace
                class="h-8.5"
                placeholder="/srv/project"
                :spellcheck="false"
                autocomplete="off"
              />
            </label>
          </div>
        </template>
        <template v-if="options[kind].length">
          <p class="text-txt-2 text-[11px] leading-relaxed">
            <template v-if="kind === 'ssh'">
              <span
                v-if="scope === 'all'"
                class="text-txt block"
                >{{
                  t(
                    '覆盖此 SSH 账号可访问的普通文件，可能包含敏感配置。/proc、/sys 和 /dev 除外。'
                  )
                }}</span
              >
              {{
                root && !validRoot
                  ? t(
                      '请输入子目录的绝对路径，不能位于 /proc、/sys 或 /dev 下。'
                    )
                  : t(
                      '需 Linux 和 Python 3.7+。仅支持 256 KiB 以内的 UTF-8 文本，不支持符号链接和硬链接。'
                    )
              }}
            </template>
            <template v-else>{{
              database?.readOnly
                ? t('此连接为只读，只能授权查询。')
                : t('修改和删除数据行需要表有主键。')
            }}</template>
          </p>
          <!-- 操作授权：未选定目标时禁用全部权限，只读连接禁止写入。 -->
          <p
            v-if="duplicate"
            class="text-amber"
          >
            {{ t('此目标已授权，请在下方修改权限。') }}
          </p>
          <fieldset
            v-else
            class="border-line-soft min-w-0 border-t pt-3"
          >
            <legend class="sr-only">{{ t('允许的操作') }}</legend>
            <div class="flex flex-wrap items-center justify-between gap-2">
              <!-- 权限复选框：逐项授权，不联动放开其他操作。 -->
              <AppCheckbox
                v-for="operation in operations"
                :key="operation.key"
                v-model="permissions[operation.key]"
                :label="operation[kind]"
                :disabled="
                  busy ||
                  !target ||
                  (database?.readOnly && operation.key !== 'read')
                "
                class="py-1"
              />
            </div>
            <div class="mt-3 flex justify-end gap-2">
              <!-- 修改权限：取消时恢复空白表单。 -->
              <AppButton
                v-if="editing"
                :disabled="busy"
                @click="edit()"
                >{{ t('取消') }}</AppButton
              >
              <!-- 提交授权：显式点击后立即生效。 -->
              <AppButton
                variant="primary"
                :disabled="!canSave"
                @click="run('save')"
              >
                <!-- 提交反馈：等待期间保持按钮宽度。 -->
                <AppIcon
                  :name="
                    pending === 'save'
                      ? 'lucide:loader-circle'
                      : 'lucide:shield-check'
                  "
                  :class="pending === 'save' && 'motion-safe:animate-spin'"
                  :size="14"
                />
                {{ editing ? t('保存权限') : t('开通授权') }}
              </AppButton>
            </div>
          </fieldset>
        </template>
      </div>
      <!-- 复制提示词是默认操作，可选的本地配置保留单独入口。 -->
      <section
        v-if="grants.length"
        class="grid gap-2"
      >
        <h3 class="settings-group-title font-semibold">
          {{ t('已授权目标') }}
        </h3>
        <p class="text-txt-2 text-[11px] leading-relaxed">
          {{ t('提示词包含目标地址和权限。粘贴到本机 Codex，补充任务即可。') }}
        </p>
        <ul class="settings-rows border-line rounded-card border">
          <li
            v-for="grant in grants"
            :key="grant.id"
            class="settings-row border-line-soft flex flex-wrap items-center gap-3 border-b p-3 last:border-0"
          >
            <!-- 授权列表：用图标区分已开放的目录和表。 -->
            <AppIcon
              :name="
                grant.target.kind === 'ssh'
                  ? 'lucide:folder-lock'
                  : 'lucide:table-2'
              "
              class="text-accent"
              :size="17"
            />
            <div class="min-w-0 flex-[1_1_180px]">
              <p class="font-medium wrap-anywhere">
                {{ targetLabel(grant.target) }}
              </p>
              <p class="text-txt-2 mt-1 text-[11px]">
                {{ permissionLabel(grant) }}
              </p>
            </div>
            <div class="ml-auto flex flex-wrap items-center gap-1">
              <!-- 使用已保存的目标生成聊天指令，不读取配置。 -->
              <AppButton
                size="sm"
                variant="primary"
                :disabled="busy"
                @click="run('prompt', grant.id)"
              >
                <AppIcon
                  :name="
                    pending === 'prompt' + grant.id
                      ? 'lucide:loader-circle'
                      : 'lucide:copy'
                  "
                  :size="12"
                  :class="
                    pending === 'prompt' + grant.id &&
                    'motion-safe:animate-spin'
                  "
                />
                {{ t('复制提示词') }}
              </AppButton>
              <!-- 目标操作：在上方原位编辑权限。 -->
              <AppButton
                size="sm"
                variant="ghost"
                :disabled="busy"
                @click="edit(grant)"
                >{{ t('修改权限') }}</AppButton
              >
              <!-- 仅供手动接入的客户端使用，避免与聊天提示词混淆。 -->
              <AppButton
                size="sm"
                variant="ghost"
                :disabled="busy"
                :title="t('配置含访问令牌，仅用于本机配置文件')"
                @click="run('copy', grant.id)"
                >{{ t('复制配置（可选）') }}</AppButton
              >
              <!-- 目标操作：撤销单个授权。 -->
              <AppButton
                size="sm"
                variant="ghost"
                class="text-danger hover:text-danger"
                :disabled="busy"
                @click="run('revoke', grant.id)"
                >{{ t('撤销授权') }}</AppButton
              >
            </div>
          </li>
        </ul>
        <p class="text-txt-2 text-[11px] leading-relaxed">
          {{ t('可选配置含令牌，请勿粘贴到聊天中。') }}
        </p>
        <p class="text-txt-2 text-[11px] leading-relaxed">
          {{
            t(
              '修改权限立即生效。撤销或停用只阻止新操作，已发出的请求不会回滚。'
            )
          }}
        </p>
      </section>
    </template>
  </section>
</template>
