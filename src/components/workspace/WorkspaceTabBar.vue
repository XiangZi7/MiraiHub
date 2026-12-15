<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { computed, reactive, shallowRef, watch } from 'vue'
import * as mcp from '@/api/codex-mcp'
import { errorMessage } from '@/api/ssh'
import { translateNativeMessage } from '@/i18n/native'
import SshMcpDialog from '@/components/workspace/SshMcpDialog.vue'
import TabBar, { type TabItem } from '@/components/ui/TabBar.vue'
import AppConfirmDialog from '@/components/ui/AppConfirmDialog.vue'
import type { ContextMenuItem } from '@/types/context-menu'
import { copyText } from '@/utils/clipboard'
import { openConnectionWindow } from '@/utils/window'
import { isConnectionFormKind } from '@/router/window-entry'
import { toast } from '@/composables/useToast'
import { isDatabaseConnection } from '@/types/connection'
import { skinRuntime } from '@/utils/skin-state'
import {
  DATABASE_CONNECTION_ICONS,
  SERVER_CONNECTION_ICONS,
} from '@/constants/connection'
import type { TabDragEvent } from '@/composables/useTabReorder'
import {
  type WorkspaceViewTab,
  useDatabaseWorkspaceTabs,
  databaseWorkspaceTabId,
} from '@/composables/useDatabaseWorkspaceTabs'

const { t } = useI18n()
defineOptions({ inheritAttrs: false })
const props = defineProps<{
  tabs: readonly WorkspaceViewTab[]
  active: string
  closeWarning: (ids: string[]) => string
}>()
const emit = defineEmits<{
  'update:active': [id: string]
  add: []
  closeMany: [ids: string[]]
  closeOverview: [id: string]
  reorder: [from: number, to: number]
  action: [id: string, action: string]
  tabDragMove: [drag: TabDragEvent]
  tabDrop: [drag: TabDragEvent]
  tabDragEnd: []
}>()
const state = reactive({ closingIds: [] as string[], warning: '' })
const databaseTabs = useDatabaseWorkspaceTabs()
const access = shallowRef<{
  sessionId: string
  grant?: mcp.Grant
  limited: boolean
}>()
const editor = shallowRef<{
  id: string
  sessionId: string
  grant?: mcp.Grant
  limited: boolean
}>()
let request = 0

/** 始终跟随右键选中的标签。重连、关闭或移动标签时丢弃旧会话的授权草稿。 */
const selected = computed(() => {
  const current = editor.value
  if (!current) return
  return props.tabs.find(
    tab =>
      tab.id === current.id &&
      tab.sessionId === current.sessionId &&
      tab.status === 'connected' &&
      tab.connection.kind === 'ssh'
  )
})
watch(selected, tab => {
  if (!tab) editor.value = undefined
})

/** 只在打开 SSH 菜单时读取授权，不从主机名猜测会话，也不轮询或读取令牌。 */
async function syncAccess(id: string, open = false): Promise<void> {
  const version = ++request
  const tab = props.tabs.find(item => item.id === id)
  if (
    !tab ||
    tab.connection.kind !== 'ssh' ||
    !tab.sessionId ||
    tab.status !== 'connected'
  )
    return
  const { sessionId } = tab
  if (access.value?.sessionId !== sessionId) access.value = undefined
  try {
    const { grants } = await mcp.status()
    if (
      version !== request ||
      !props.tabs.some(
        item =>
          item.id === id &&
          item.sessionId === sessionId &&
          item.status === 'connected'
      )
    )
      return
    const related = grants.filter(
      ({ target }) => target.kind === 'ssh' && target.sessionId === sessionId
    )
    const grant = related.find(
      ({ target }) => target.kind === 'ssh' && target.root === '/'
    )
    access.value = {
      sessionId,
      grant,
      limited: related.length > (grant ? 1 : 0),
    }
    if (open) editor.value = { id, ...access.value }
  } catch (error) {
    if (version !== request) return
    access.value = undefined
    if (open) toast.error(translateNativeMessage(errorMessage(error)))
  }
}

/** 快捷入口只代表当前会话的全路径授权，单独开放的目录在设置中管理。 */
function mcpItem(tab: WorkspaceViewTab): ContextMenuItem {
  const current =
    access.value?.sessionId === tab.sessionId ? access.value : undefined
  const offline = tab.status !== 'connected' || !tab.sessionId
  return {
    id: 'codex-mcp',
    label: 'Codex MCP',
    icon: 'lucide:shield-check',
    iconTone: current?.grant ? 'success' : 'violet',
    shortcut: offline
      ? t('未连接')
      : !current
        ? undefined
        : current.grant
          ? t('已开启')
          : current.limited
            ? t('仅部分目录')
            : t('未开启'),
    disabled: offline,
  }
}

const items = computed<TabItem[]>(() =>
  props.tabs.map(tab => ({
    id: tab.id,
    label: tab.label ?? tab.connection.name,
    ...(skinRuntime.layout === 'twilight'
      ? {
          icon: isDatabaseConnection(tab.connection)
            ? (tab.icon ?? 'lucide:table-2')
            : 'lucide:square-terminal',
          iconSize: 14,
          iconClass: isDatabaseConnection(tab.connection)
            ? 'text-accent'
            : 'text-success',
        }
      : isDatabaseConnection(tab.connection)
        ? {
            icon:
              tab.icon ?? DATABASE_CONNECTION_ICONS[tab.connection.kind].name,
            iconSize: tab.contentId ? 13 : 18,
          }
        : {
            icon:
              tab.connection.kind === 'rdp' || tab.connection.kind === 'local'
                ? SERVER_CONNECTION_ICONS[tab.connection.kind]
                : SERVER_CONNECTION_ICONS.ssh,
            iconSize: 14,
            iconClass: props.active === tab.id ? 'text-accent' : 'text-txt-3',
          }),
    tooltip: tab.tooltip ?? [
      { label: t('连接'), value: tab.connection.name },
      { label: 'Host', value: `${tab.connection.host}:${tab.connection.port}` },
      ...(isDatabaseConnection(tab.connection)
        ? [{ label: 'Db', value: tab.connection.settings.database || '—' }]
        : [{ label: t('用户名'), value: tab.connection.username || '—' }]),
      { label: t('备注'), value: tab.connection.description || '—' },
    ],
    closable: true,
  }))
)
const contentTargets = computed(() => {
  const targets = new Map<string, { connectionId: string; tabId: string }>()
  for (const tab of props.tabs)
    if (tab.contentId)
      targets.set(tab.id, {
        connectionId: tab.connection.id,
        tabId: tab.contentId,
      })
  return targets
})

// 主标签栏的查询和表入口切换所属连接中的内容，不重建连接或后台 Agent。
function activate(id: string): void {
  const target = contentTargets.value.get(id)
  if (target) {
    databaseTabs?.get(target.connectionId)?.select(target.tabId)
    emit('update:active', id)
  } else {
    databaseTabs?.get(id)?.select('')
    emit('update:active', id)
  }
}

// 数据库分组的加号直接新建查询，其他分组沿用新增连接入口。
function add(): void {
  const owner = props.tabs.find(tab => tab.id === props.active)?.connection.id
  const current = owner ? databaseTabs?.get(owner) : undefined
  if (current) current.add()
  else emit('add')
}

// 查询操作菜单保留复制、保存等现有动作，连接菜单继续管理连接。
/** 生成标签菜单，按连接类型提供文件入口和终端操作。 */
function contextItems(id: string): ContextMenuItem[] {
  const content = contentTargets.value.get(id)
  if (content)
    return (
      databaseTabs?.get(content.connectionId)?.contextItems(content.tabId) ?? []
    )
  const tab = props.tabs.find(tab => tab.id === id)
  if (!tab) return []
  const local = tab.connection.kind === 'local'
  return [
    {
      id: 'reconnect',
      label:
        tab.status === 'connected'
          ? local
            ? t('重启本地终端')
            : t('重新连接')
          : local
            ? t('启动本地终端')
            : t('连接'),
      icon: 'lucide:refresh-cw',
      disabled: tab.status === 'connecting',
    },
    {
      id: 'disconnect',
      label: local ? t('停止本地终端') : t('断开连接'),
      icon: 'lucide:unplug',
      disabled: tab.status !== 'connected',
    },
    ...(tab.connection.kind === 'ssh'
      ? [
          {
            id: 'split',
            label: t('新建分屏终端'),
            icon: 'lucide:columns-2',
          },
          { id: 'files', label: t('打开远端文件'), icon: 'lucide:folder-open' },
          mcpItem(tab),
        ]
      : local
        ? [
            {
              id: 'files',
              label: t('打开文件面板'),
              icon: 'lucide:folder-open',
            },
          ]
        : []),
    {
      id: 'edit',
      label: t('编辑连接配置'),
      icon: 'lucide:settings-2',
      separatorBefore: true,
    },
    {
      id: 'copy-connection',
      label: t('复制连接信息'),
      icon: 'lucide:clipboard',
    },
  ]
}
// 内容标签交给数据库工作区处理，连接标签沿用连接配置和会话操作。
async function action(id: string, action: string): Promise<void> {
  const content = contentTargets.value.get(id)
  if (content) {
    emit('update:active', id)
    await databaseTabs?.get(content.connectionId)?.action(content.tabId, action)
    return
  }
  const tab = props.tabs.find(tab => tab.id === id)
  if (
    !tab ||
    !contextItems(id).some(item => item.id === action && !item.disabled)
  )
    return
  if (action === 'codex-mcp') {
    await syncAccess(id, true)
    return
  }
  if (action === 'edit') {
    openConnectionWindow(
      isConnectionFormKind(tab.connection.kind)
        ? tab.connection.kind
        : 'database',
      id
    )
    return
  }
  if (action === 'copy-connection') {
    const c = tab.connection
    const text =
      c.kind === 'local' && 'shell' in c.settings
        ? `${c.name}\n${c.settings.shell}\n${c.settings.workingDirectory || t('默认工作目录')}`
        : `${c.name}\n${c.kind.toUpperCase()} ${c.username}@${c.host}:${c.port}`
    try {
      await copyText(text)
      toast.success(t('连接信息已复制（不含密码和密钥）'))
    } catch {
      toast.error(t('复制失败，请检查剪贴板权限'))
    }
    return
  }
  emit('action', id, action)
}
/** 判断关闭总览后是否还有未选中的内容标签，跨分屏也保留这些表和查询。 */
function keepsDatabaseContents(id: string, closingIds: string[]): boolean {
  return (
    databaseTabs
      ?.get(id)
      ?.tabs()
      .some(tab => !closingIds.includes(databaseWorkspaceTabId(id, tab.id))) ??
    false
  )
}

// 仅在整条连接确实被关闭时提示连接级草稿；单独关闭总览不影响现有内容。
function requestClose(ids: string[]): void {
  const current = ids.filter(id => items.value.some(tab => tab.id === id))
  if (!current.length) return
  const warning = props.closeWarning(
    current.filter(
      id => !contentTargets.value.has(id) && !keepsDatabaseContents(id, current)
    )
  )
  if (warning) {
    state.closingIds = current
    state.warning = warning
  } else closeItems(current)
}
// 总览与内容独立关闭；只有本次选中了全部内容时才整体释放连接。
function closeItems(ids: string[]): void {
  const connections = ids.filter(id => !contentTargets.value.has(id))
  const retained = connections.filter(id => keepsDatabaseContents(id, ids))
  const closing = connections.filter(id => !retained.includes(id))
  for (const connectionId of new Set(
    props.tabs.map(tab => tab.connection.id)
  )) {
    if (closing.includes(connectionId)) continue
    const contentIds = ids.flatMap(id => {
      const target = contentTargets.value.get(id)
      return target?.connectionId === connectionId ? [target.tabId] : []
    })
    if (contentIds.length) databaseTabs?.get(connectionId)?.close(contentIds)
  }
  for (const id of retained) emit('closeOverview', id)
  if (closing.length) emit('closeMany', closing)
}
function cancelClose(): void {
  state.closingIds = []
  state.warning = ''
}
// 连接级确认完成后，按原始标签集合执行关闭。
function confirmClose(): void {
  const ids = [...state.closingIds]
  cancelClose()
  closeItems(ids)
}
</script>
<template>
  <TabBar
    v-bind="$attrs"
    :tabs="items"
    :active="active"
    :context-items="contextItems"
    addable
    split-draggable
    @update:active="activate"
    @add="add"
    @close="requestClose([$event])"
    @close-many="requestClose"
    @reorder="(from, to) => emit('reorder', from, to)"
    @context-action="action"
    @context-open="syncAccess"
    @tab-drag-move="emit('tabDragMove', $event)"
    @tab-drop="emit('tabDrop', $event)"
    @tab-drag-end="emit('tabDragEnd')"
  />
  <SshMcpDialog
    v-if="editor && selected"
    :key="editor.sessionId"
    :session-id="editor.sessionId"
    :name="selected.connection.name"
    :address="`${selected.connection.username}@${selected.connection.host}:${selected.connection.port}`"
    :initial="editor.grant"
    :limited="editor.limited"
    @changed="
      access = {
        sessionId: editor.sessionId,
        grant: $event,
        limited: editor.limited,
      }
    "
    @close="editor = undefined"
  />
  <AppConfirmDialog
    :open="!!state.closingIds.length"
    :title="t('关闭含建表草稿的连接？')"
    :description="state.warning"
    :confirm-label="t('放弃草稿并关闭')"
    danger
    @close="cancelClose"
    @confirm="confirmClose"
  />
</template>
