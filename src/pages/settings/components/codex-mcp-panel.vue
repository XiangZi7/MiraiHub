<script setup lang="ts">
import {
  computed,
  onMounted,
  reactive,
  shallowRef,
  useTemplateRef,
  watch,
} from 'vue'
import { useI18n } from 'vue-i18n'
import * as mcp from '@/api/codex-mcp'
import { errorMessage } from '@/api/ssh'
import AppButton from '@/components/ui/AppButton.vue'
import AppCheckbox from '@/components/ui/AppCheckbox.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppInput from '@/components/ui/AppInput.vue'
import AppSegmentGroup from '@/components/ui/AppSegmentGroup.vue'
import AppSelect from '@/components/ui/AppSelect.vue'
import { toast } from '@/composables/useToast'
import { translateNativeMessage } from '@/i18n/native'
import { copyText } from '@/utils/clipboard'
import { skinRuntime } from '@/utils/skin-state'
import { formatDateTime } from '@/utils/time'
import { IS_TAURI } from '@/utils/window'

const { t } = useI18n()
const editor = useTemplateRef<HTMLElement>('editor')
const sessions = shallowRef<Pick<mcp.Status, 'ssh' | 'databases'>>()
const grants = shallowRef<mcp.Grant[]>([])
const pending = shallowRef('')
const busy = computed(() => Boolean(pending.value))
const kind = shallowRef<mcp.Target['kind']>('ssh')
const sessionId = shallowRef('')
const root = shallowRef('')
const tableKey = shallowRef('')
const tables = shallowRef<mcp.Table[]>([])
const tableState = shallowRef<'loading' | 'error' | 'ready'>('ready')
const editing = shallowRef<mcp.Grant>()
const denied = { read: false, create: false, update: false, delete: false }
const permissions = reactive<mcp.Permissions>({ ...denied })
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

/** 同一地址可有多个连接，选项补充连接时间或会话标识以便区分。 */
const options = computed(() => ({
  ssh: (sessions.value?.ssh ?? []).map(session => ({
    value: session.id,
    label: `${session.username}@${session.host}:${session.port}`,
    description: `${formatDateTime(session.connectedAt)} · ${session.id.slice(0, 8)}`,
  })),
  database: (sessions.value?.databases ?? []).map(session => ({
    value: session.sessionId,
    label: `${session.endpoint} · ${session.database}`,
    description: [
      session.kind,
      session.environment === 'production' && t('生产环境'),
      session.readOnly && t('只读'),
      session.sessionId.slice(0, 8),
    ]
      .filter(Boolean)
      .join(' · '),
  })),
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
  [root, tableKey, sessionId, kind],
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
    root.value = ''
    tableKey.value = ''
  },
  { flush: 'sync' }
)

// 只接受当前会话返回的表，快速切换、刷新或离开设置时丢弃过期响应。
watch(
  () => (editing.value ? undefined : database.value),
  async (session, _, onCleanup) => {
    tableKey.value = ''
    tables.value = []
    tableState.value = session ? 'loading' : 'ready'
    if (!session) return
    let stale = false
    onCleanup(() => {
      stale = true
    })
    try {
      const result = await mcp.tables(session.sessionId, session.database)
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
  const scope =
    item.kind === 'ssh'
      ? item.root
      : [item.schema, item.table].filter(Boolean).join('.')
  const repeated = options.value[item.kind].some(
    option => option.value !== item.sessionId && option.label === session?.label
  )
  const name = session?.label ?? t('已断开')
  return [name, repeated && item.sessionId.slice(0, 8), scope]
    .filter(Boolean)
    .join(' · ')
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
  Object.assign(permissions, item?.permissions ?? denied)
  if (item) editor.value?.scrollIntoView({ block: 'nearest' })
}

/** 按钮操作串行执行，只有用户点击复制时才从原生端取得配置并直接写入剪贴板。 */
async function run(
  action: 'refresh' | 'save' | 'copy' | 'revoke' | 'stop',
  id = ''
): Promise<void> {
  if (!IS_TAURI || busy.value || (action === 'save' && !canSave.value)) return
  pending.value = action + id
  try {
    if (action === 'refresh') {
      const result = await mcp.status()
      sessions.value = { ssh: result.ssh, databases: result.databases }
      grants.value = result.grants
      if (
        editing.value &&
        !result.grants.some(item => item.id === editing.value?.id)
      )
        edit()
      if (
        !options.value[kind.value].some(
          option => option.value === sessionId.value
        )
      )
        sessionId.value = ''
    } else if (action === 'save' && target.value) {
      const saved = await mcp.grant(target.value, { ...permissions })
      grants.value = [
        saved,
        ...grants.value.filter(item => item.id !== saved.id),
      ]
      toast.success(editing.value ? t('权限已更新') : t('已开通授权'))
      edit()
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
          t(
            '仅授权所选目录或表。断开连接或重启 MiraiHub 后，需要重新授权并复制新配置。'
          )
        }}
      </p>
      <!-- 目标选择：每次只向当前会话的一个目录或一张表开放所选操作。 -->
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
            <label
              v-if="kind === 'ssh'"
              class="text-txt-2 grid min-w-0 gap-1.5 text-[11px] font-medium"
            >
              {{ t('远端目录') }}
              <!-- SSH 范围：手动指定绝对路径，默认不预填任何目录。 -->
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
          </div>
        </template>
        <template v-if="options[kind].length">
          <p class="text-txt-2 text-[11px] leading-relaxed">
            <template v-if="kind === 'ssh'">{{
              root && !validRoot
                ? t('请输入绝对路径，不能授权根目录、/proc、/sys 或 /dev。')
                : t(
                    '远端需为 Linux 并安装 Python 3。仅支持不超过 256 KiB 的 UTF-8 文本文件，不支持符号链接和硬链接。'
                  )
            }}</template>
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
      <!-- 当前授权：仅显示目标与权限，敏感配置仅通过复制按钮取用。 -->
      <section
        v-if="grants.length"
        class="grid gap-2"
      >
        <h3 class="settings-group-title font-semibold">
          {{ t('已授权目标') }}
        </h3>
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
              <!-- 目标操作：只复制该项的独立配置。 -->
              <AppButton
                size="sm"
                :disabled="busy"
                @click="run('copy', grant.id)"
              >
                <!-- 配置复制：提示正在读取。 -->
                <AppIcon
                  :name="
                    pending === 'copy' + grant.id
                      ? 'lucide:loader-circle'
                      : 'lucide:copy'
                  "
                  :size="12"
                  :class="
                    pending === 'copy' + grant.id && 'motion-safe:animate-spin'
                  "
                />
                {{ t('复制配置') }}
              </AppButton>
              <!-- 目标操作：在上方原位编辑权限。 -->
              <AppButton
                size="sm"
                variant="ghost"
                :disabled="busy"
                @click="edit(grant)"
                >{{ t('修改权限') }}</AppButton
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
        <p class="text-txt-2 text-[11px] leading-relaxed wrap-anywhere">
          {{
            t(
              '将每个目标的 TOML 配置添加到 ~/.codex/config.toml。配置含访问令牌，请勿粘贴到聊天中。'
            )
          }}
        </p>
        <p class="text-txt-2 text-[11px] leading-relaxed">
          {{
            t(
              '权限更改立即生效。撤销或停用只阻止新操作，已发出的请求不会回滚。'
            )
          }}
        </p>
      </section>
    </template>
  </section>
</template>
