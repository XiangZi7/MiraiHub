<script setup lang="ts">
import { useI18n } from 'vue-i18n'

import { computed, reactive, toRefs, useTemplateRef, watch } from 'vue'
import { useStorage } from '@vueuse/core'
import ConnectionTagBadge from '@/components/connection/ConnectionTagBadge.vue'
import DatabaseConnectionIcon from '@/components/connection/DatabaseConnectionIcon.vue'
import AppContextMenu from '@/components/ui/AppContextMenu.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppCollapse from '@/components/ui/AppCollapse.vue'
import type {
  ConnectionGroupDropPosition,
  ConnectionGroupKind,
  ConnectionGroupView,
  SavedConnection,
} from '@/types/connection'
import type { ContextMenuItem } from '@/types/context-menu'
import { endpointOf, isDatabaseConnection } from '@/types/connection'
import {
  connectionTagColorCss,
  DATABASE_CONNECTION_ICONS,
  SERVER_CONNECTION_ICONS,
} from '@/constants/connection'
import { useConnectionGroupDrag } from '@/composables/useConnectionGroupDrag'
import { useConnectionGroupReorder } from '@/composables/useConnectionGroupReorder'
import { cn } from '@/utils/cn'
import { skinRuntime } from '@/utils/skin-state'
import SidebarGroupEditor from './SidebarGroupEditor.vue'
import ConnectionListTools from './ConnectionListTools.vue'
import {
  connectionList,
  CONNECTION_SORT_OPTIONS,
  type ConnectionSort,
} from '@/utils/connection-list'

const { t } = useI18n()

const props = withDefaults(
  defineProps<{
    label: string
    kind?: ConnectionGroupKind
    groups: readonly ConnectionGroupView[]
    loaded: boolean
    activeId?: string
    connectedIds: ReadonlySet<string>
    openIds: ReadonlySet<string>
    showAddress?: boolean
  }>(),
  { showAddress: true }
)

const emit = defineEmits<{
  open: [connection: SavedConnection]
  openDocker: [sshId: string]
  addConnection: [group?: string]
  createGroup: [name: string]
  renameGroup: [groupId: string, name: string]
  reorderGroup: [
    groupId: string,
    targetGroupId: string,
    position: ConnectionGroupDropPosition,
  ]
  removeGroup: [group: ConnectionGroupView]
  move: [connectionId: string, groupName: string]
  edit: [connection: SavedConnection]
  duplicate: [connection: SavedConnection]
  newDatabaseQuery: [connection: SavedConnection]
  exportDatabase: [connection: SavedConnection]
  importDatabase: [connection: SavedConnection]
  transferSsh: []
  remove: [connection: SavedConnection]
}>()

const state = reactive({
  // 当前连接列表的搜索词
  keyword: '',
  selectedId: props.activeId ?? '',
  collapsed: {} as Record<string, boolean>,
  // 搜索期间的临时折叠选择，不覆盖用户原先的分类展开状态
  searchCollapsed: {} as Record<string, boolean>,
  creatingGroup: false,
  editingGroupId: '',
  menuOpen: false,
  menuX: 0,
  menuY: 0,
  menuConnection: null as SavedConnection | null,
  menuGroup: null as ConnectionGroupView | null,
})
const { keyword } = toRefs(state)
const sortPreferences = useStorage<Record<string, ConnectionSort>>(
  'miraihub:connection-list-sort',
  { ssh: 'name-asc', database: 'name-asc' }
)
const listKind = computed(() => props.kind ?? props.groups[0]?.kind ?? 'ssh')
const twilight = computed(() => skinRuntime.layout === 'twilight')
const dataRows = computed(() => twilight.value && listKind.value !== 'ssh')
const sort = computed<ConnectionSort>({
  get: () => {
    const value = sortPreferences.value?.[listKind.value]
    return CONNECTION_SORT_OPTIONS.some(option => option.value === value)
      ? value
      : 'name-asc'
  },
  set: value => {
    sortPreferences.value = {
      ...sortPreferences.value,
      [listKind.value]: value,
    }
  },
})
const visibleGroups = computed(() =>
  connectionList(props.groups, state.keyword, sort.value)
)
/** 搜索命中的连接总数，展示在搜索框右侧 */
const matchCount = computed(() =>
  visibleGroups.value.reduce((total, group) => total + group.items.length, 0)
)
/** 未分组桶直接平铺，没有折叠态，不参与"全部展开 / 折叠" */
const collapsibleGroups = computed(() =>
  (state.keyword.trim() ? visibleGroups.value : props.groups).filter(
    group => !group.loose
  )
)
const allExpanded = computed(
  () =>
    collapsibleGroups.value.length > 0 &&
    collapsibleGroups.value.every(group => isExpanded(group.id))
)
watch(listKind, () => {
  state.keyword = ''
  state.creatingGroup = false
  state.editingGroupId = ''
})
// 搜索词变化只重置临时折叠；清空搜索后自然恢复原分类状态。
watch(
  () => state.keyword,
  () => {
    state.searchCollapsed = {}
  }
)
// 搜索结果的全部展开/折叠仅作用于命中分类，普通列表继续使用原偏好。
function setAllExpanded(expanded: boolean): void {
  const collapsed = state.keyword.trim()
    ? state.searchCollapsed
    : state.collapsed
  for (const group of collapsibleGroups.value) collapsed[group.id] = !expanded
}
watch(
  () => props.activeId,
  id => {
    state.selectedId = id ?? ''
  }
)
let menuTrigger: HTMLElement | null = null

const contextItems = computed<ContextMenuItem[]>(() => {
  if (state.menuConnection) {
    const connection = state.menuConnection
    const database = isDatabaseConnection(connection)
    const connected = props.connectedIds.has(connection.id)

    return [
      ...(!database
        ? [
            {
              id: 'open',
              label: props.openIds.has(connection.id)
                ? t('切换到连接')
                : t('打开连接'),
              icon: serverIcon(connection),
            },
          ]
        : []),
      ...(connection.kind === 'ssh'
        ? [
            {
              id: 'open-docker',
              label: t('打开 Docker'),
              icon: 'lucide:container',
            },
          ]
        : []),
      ...(database
        ? [
            {
              id: 'new-database-query',
              label:
                connection.kind === 'redis' ? t('Redis 命令') : t('新建查询'),
              icon: 'lucide:square-terminal',
              iconTone: 'blue' as const,
            },
          ]
        : []),
      { id: 'edit', label: t('编辑连接'), icon: 'lucide:pencil' },
      // 克隆整条配置（含认证方式与启动命令），不是把连接信息拷到剪贴板。
      { id: 'duplicate', label: t('克隆连接'), icon: 'lucide:copy-plus' },
      // 拖拽之外的第二条路：不必瞄准列表空白也能把连接放回顶层。
      ...(connection.group.trim()
        ? [
            {
              id: 'ungroup',
              label: t('移出分组'),
              icon: 'lucide:folder-minus',
            } satisfies ContextMenuItem,
          ]
        : []),
      ...(database && connection.kind !== 'redis'
        ? [
            {
              id: 'database-transfer',
              label: t('导入 / 导出'),
              icon: 'lucide:arrow-left-right',
              separatorBefore: true,
              children: [
                {
                  id: 'export-database',
                  label: connected
                    ? t('导出为 SQL…')
                    : t('导出为 SQL（请先连接）'),
                  icon: 'lucide:database-backup',
                  disabled: !connected,
                },
                {
                  id: 'import-database',
                  label: connected
                    ? t('从 SQL 导入…')
                    : t('从 SQL 导入（请先连接）'),
                  icon: 'lucide:file-input',
                  disabled: !connected,
                },
              ],
            } satisfies ContextMenuItem,
          ]
        : []),
      {
        id: 'delete',
        label: t('删除连接'),
        icon: 'lucide:trash-2',
        danger: true,
        separatorBefore: true,
      },
    ]
  }

  const group = props.groups.find(group => group.id === state.menuGroup?.id)
  if (!group) return []

  const items: ContextMenuItem[] = [
    {
      id: 'add-connection',
      label: t(
        {
          database: '新建数据库连接',
          ssh: '新建 SSH 连接',
          docker: '新建 Docker 连接',
        }[group.kind]
      ),
      icon: {
        database: 'lucide:database',
        ssh: 'lucide:server',
        docker: 'lucide:container',
      }[group.kind],
    },
    { id: 'create-group', label: t('新建分组'), icon: 'lucide:folder-plus' },
    {
      id: 'toggle-group',
      label: isExpanded(group.id) ? t('收起分组') : t('展开分组'),
      icon: isExpanded(group.id)
        ? 'lucide:folder-closed'
        : 'lucide:folder-open',
      separatorBefore: true,
    },
  ]

  // 默认分组是未分组连接的归属桶，仅持久化分组支持重命名和删除。
  if (!group.virtual) {
    items.push(
      { id: 'rename-group', label: t('重命名分组'), icon: 'lucide:pencil' },
      {
        id: 'delete-group',
        label: t('删除分组'),
        icon: 'lucide:trash-2',
        danger: true,
        separatorBefore: true,
      }
    )
  }
  return items
})

// 搜索时默认展示命中连接；非搜索时读取用户手动设置的分类折叠状态。
function isExpanded(groupId: string): boolean {
  if (state.keyword.trim()) return state.searchCollapsed[groupId] !== true
  // 数据库和 Docker 首次展示主机列表，后续尊重用户选择的展开状态。
  return state.collapsed[groupId] === undefined
    ? dataRows.value
    : !state.collapsed[groupId]
}

/** 橙色提示只标记已打开但尚未连上的会话，未打开的连接不推断主机是否离线。 */
function hasDisconnectedSession(group: ConnectionGroupView): boolean {
  return group.items.some(
    node => props.openIds.has(node.id) && !props.connectedIds.has(node.id)
  )
}

// 切换分类时写入当前模式对应的折叠状态，搜索操作不会污染普通列表。
function toggleGroup(groupId: string): void {
  if (groupReorder.consumeSuppressedClick(groupId)) return
  const collapsed = state.keyword.trim()
    ? state.searchCollapsed
    : state.collapsed
  collapsed[groupId] = isExpanded(groupId)
}

/** 按连接协议选择 Windows、终端或 SSH 服务器图标。 */
function serverIcon(connection: SavedConnection): string {
  const kind = connection.kind
  if (kind === 'docker') return 'lucide:container'
  return kind === 'rdp' || kind === 'local'
    ? SERVER_CONNECTION_ICONS[kind]
    : SERVER_CONNECTION_ICONS.ssh
}

/** 数据库地址前保留引擎名，隐藏地址时只显示类型。 */
function connectionSubtitle(node: SavedConnection): string {
  if (dataRows.value && isDatabaseConnection(node)) {
    const engine = DATABASE_CONNECTION_ICONS[node.kind].label
    const address =
      node.kind === 'sqlite' ? node.host || node.settings.database : node.host
    return props.showAddress && address ? `${engine} · ${address}` : engine
  }
  if (dataRows.value && !props.showAddress) return 'Docker'
  return node.kind === 'local' || node.kind === 'docker'
    ? endpointOf(node)
    : node.host
}

function renameGroup(groupId: string, name: string): void {
  state.editingGroupId = ''
  emit('renameGroup', groupId, name)
}

const groupDrag = useConnectionGroupDrag({
  groups: () => props.groups,
  onDrop(connectionId, group) {
    state.collapsed[group.id] = false
    emit('move', connectionId, group.loose ? '' : group.name)
  },
})
const groupList = useTemplateRef<HTMLElement>('groupList')
const groupReorder = useConnectionGroupReorder({
  container: () => groupList.value,
  onReorder(groupId, targetGroupId, position) {
    emit('reorderGroup', groupId, targetGroupId, position)
  },
})

let suppressDoubleClick = false
function selectConnection(
  event: MouseEvent,
  connection: SavedConnection
): void {
  suppressDoubleClick = groupDrag.consumeSuppressedClick(connection.id)
  if (suppressDoubleClick) return
  state.selectedId = connection.id
  // Native button activation keeps Enter/Space and assistive technology usable.
  if (event.detail === 0 || connection.kind === 'local')
    emit('open', connection)
}
function openConnection(connection: SavedConnection): void {
  if (suppressDoubleClick || connection.kind === 'local') return
  emit('open', connection)
}

function eventPoint(event: MouseEvent | KeyboardEvent): {
  x: number
  y: number
} {
  if ('clientX' in event && (event.clientX || event.clientY))
    return { x: event.clientX, y: event.clientY }

  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  return { x: rect.left + 20, y: rect.top + rect.height / 2 }
}

function openConnectionMenu(
  event: MouseEvent,
  connection: SavedConnection
): void {
  const point = eventPoint(event)
  menuTrigger = event.currentTarget as HTMLElement
  state.menuConnection = connection
  state.menuGroup = null
  state.menuX = point.x
  state.menuY = point.y
  state.menuOpen = true
}

function openGroupMenu(
  event: MouseEvent | KeyboardEvent,
  group: ConnectionGroupView
): void {
  const point = eventPoint(event)
  menuTrigger = event.currentTarget as HTMLElement
  state.menuConnection = null
  state.menuGroup = group
  state.menuX = point.x
  state.menuY = point.y
  state.menuOpen = true
}

function handleGroupKeydown(
  event: KeyboardEvent,
  group: ConnectionGroupView
): void {
  if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))
    return
  event.preventDefault()
  event.stopPropagation()
  openGroupMenu(event, group)
}

function closeContextMenu(): void {
  state.menuOpen = false
  // 同步恢复焦点，让随后挂载的分组编辑框或确认框接管焦点。
  if (document.hasFocus()) menuTrigger?.focus()
  menuTrigger = null
}

function runContextAction(action: string): void {
  const connection = state.menuConnection
  if (connection) {
    if (action === 'open') emit('open', connection)
    else if (action === 'open-docker' && connection.kind === 'ssh')
      emit('openDocker', connection.id)
    else if (action === 'new-database-query')
      emit('newDatabaseQuery', connection)
    else if (action === 'edit') emit('edit', connection)
    else if (action === 'duplicate') emit('duplicate', connection)
    else if (action === 'ungroup') emit('move', connection.id, '')
    else if (action === 'export-database') emit('exportDatabase', connection)
    else if (action === 'import-database') emit('importDatabase', connection)
    else if (action === 'delete') emit('remove', connection)
    return
  }

  const group = props.groups.find(group => group.id === state.menuGroup?.id)
  if (!group) return

  // Ungrouped 是运行时兜底桶，不是真实分组名，新建时不预选。
  if (action === 'add-connection')
    emit('addConnection', group.virtual ? undefined : group.name)
  else if (action === 'create-group') state.creatingGroup = true
  else if (action === 'toggle-group') toggleGroup(group.id)
  else if (action === 'rename-group' && !group.virtual)
    state.editingGroupId = group.id
  else if (action === 'delete-group' && !group.virtual)
    emit('removeGroup', group)
}
</script>

<template>
  <section :class="{ 'data-connections': dataRows }">
    <ConnectionListTools
      :key="listKind"
      v-model:keyword="keyword"
      v-model:sort="sort"
      v-model:creating-group="state.creatingGroup"
      :label="label"
      :expanded="allExpanded"
      :transferable="listKind === 'ssh'"
      :match-count="matchCount"
      @create-group="emit('createGroup', $event)"
      @toggle-all="setAllExpanded(!allExpanded)"
      @transfer="emit('transferSsh')"
    />

    <div
      ref="groupList"
      :class="[
        'sidebar-group-list space-y-0.5',
        groupDrag.rootActive.value && 'sidebar-group-list-drop',
      ]"
      :data-connection-root-drop="listKind"
    >
      <div
        v-for="group in visibleGroups"
        :key="group.id"
        :data-connection-group-id="group.id"
        :class="[
          'sidebar-group',
          !group.loose &&
            groupDrag.targetGroupId.value === group.id &&
            'sidebar-group-drop',
          groupReorder.draggedGroupId.value === group.id &&
            'sidebar-group-dragging',
          groupReorder.targetGroupId.value === group.id &&
            `sidebar-group-drop-${groupReorder.targetPosition.value}`,
        ]"
      >
        <!-- 未分组不画文件夹：里面的连接直接平铺在顶层 -->
        <p
          v-if="twilight && group.loose && listKind === 'ssh'"
          class="group-label"
        >
          {{ t('未分组') }}
        </p>
        <template v-if="!group.loose">
          <SidebarGroupEditor
            v-if="state.editingGroupId === group.id"
            :initial-value="group.name"
            @submit="renameGroup(group.id, $event)"
            @cancel="state.editingGroupId = ''"
          />

          <button
            v-else
            type="button"
            class="nav-item sidebar-group-draggable w-full"
            :data-reorderable-connection-group-id="group.id"
            :data-connection-group-kind="group.kind"
            :aria-expanded="isExpanded(group.id)"
            aria-haspopup="menu"
            aria-keyshortcuts="Shift+F10"
            @click="toggleGroup(group.id)"
            @contextmenu.prevent.stop="openGroupMenu($event, group)"
            @keydown="handleGroupKeydown($event, group)"
            @pointerdown="groupReorder.start($event, group)"
          >
            <AppIcon
              name="lucide:chevron-right"
              :size="13"
              :class="
                cn(
                  'text-txt-4 transition-transform duration-150 motion-reduce:transition-none',
                  isExpanded(group.id) && 'rotate-90'
                )
              "
            />
            <AppIcon
              name="lucide:folder"
              :size="13"
              class="text-txt-3"
            />
            <span class="flex-1 truncate text-left">{{ group.name }}</span>
            <span
              v-if="twilight && hasDisconnectedSession(group)"
              class="twilight-status"
              :title="t('未连接')"
            />
            <span class="sidebar-count text-txt-4 shrink-0 text-[10px]">{{
              group.items.length
            }}</span>
          </button>
        </template>

        <AppCollapse
          :open="group.loose || isExpanded(group.id)"
          :unmount-on-hide="twilight && !group.loose"
        >
          <div :class="{ 'space-y-0.5': !twilight || group.loose || dataRows }">
            <button
              v-for="node in group.items"
              :key="node.id"
              type="button"
              :aria-current="props.activeId === node.id ? 'true' : undefined"
              :data-kind="node.kind"
              :class="
                cn(
                  'connection-node w-full',
                  (group.loose || dataRows) && 'is-loose',
                  dataRows && !connectedIds.has(node.id) && 'is-inactive',
                  group.loose ? 'pl-2.5' : 'pl-7',
                  'connection-node-draggable',
                  groupDrag.draggedConnectionId.value === node.id &&
                    'connection-node-dragging',
                  state.selectedId === node.id && 'nav-item-active'
                )
              "
              :title="
                node.kind === 'local'
                  ? endpointOf(node)
                  : t('{value0} · 双击连接', {
                      value0: showAddress ? endpointOf(node) : node.name,
                    })
              "
              @click="selectConnection($event, node)"
              @dblclick="openConnection(node)"
              @contextmenu.prevent.stop="openConnectionMenu($event, node)"
              @pointerdown="groupDrag.start($event, node, group)"
            >
              <span
                v-if="twilight && !group.loose && !dataRows"
                class="twilight-status"
                :class="{ 'is-connected': connectedIds.has(node.id) }"
                aria-hidden="true"
              />
              <span
                v-else-if="twilight"
                class="twilight-tile"
              >
                <AppIcon
                  :name="
                    isDatabaseConnection(node)
                      ? 'lucide:database'
                      : node.kind === 'local'
                        ? 'lucide:hard-drive'
                        : serverIcon(node)
                  "
                  :size="15"
                />
              </span>
              <DatabaseConnectionIcon
                v-else-if="isDatabaseConnection(node)"
                :kind="node.kind"
              />
              <AppIcon
                v-else
                :name="serverIcon(node)"
                :style="
                  node.kind === 'docker'
                    ? { color: connectionTagColorCss(node.tagColor) }
                    : undefined
                "
                :size="14"
                class="shrink-0"
                :class="
                  props.activeId === node.id ? 'text-accent' : 'text-txt-3'
                "
              />
              <span class="connection-info min-w-0 flex-1 text-left">
                <span class="text-txt block truncate text-[11.5px]">{{
                  node.name
                }}</span>
                <span
                  v-if="node.kind === 'local' || showAddress || dataRows"
                  class="text-txt-4 mt-0.5 block truncate font-mono text-[9.5px]"
                >
                  {{ connectionSubtitle(node) }}
                </span>
              </span>
              <span
                v-if="dataRows || (twilight && group.loose && openIds.has(node.id))"
                class="twilight-status"
                :class="{ 'is-connected': connectedIds.has(node.id) }"
              />
              <span
                v-if="node.tags.length && (!twilight || group.loose)"
                class="connection-tags-preview"
              >
                <ConnectionTagBadge
                  :label="node.tags[0]"
                  :color="connectionTagColorCss(node.tagColor)"
                  compact
                />
                <span
                  v-if="node.tags.length > 1"
                  class="connection-tags-more"
                >
                  +{{ node.tags.length - 1 }}
                </span>
              </span>
            </button>
          </div>
        </AppCollapse>
      </div>

      <p
        v-if="loaded && groups.length && !visibleGroups.length"
        class="text-txt-4 px-3 py-5 text-center text-[11px]"
        role="status"
      >
        {{ t('没有匹配的连接') }}
      </p>
      <button
        v-if="loaded && !groups.length"
        type="button"
        class="sidebar-create border-line text-txt-4 hover:border-line-strong hover:text-txt-3 w-full rounded-lg border border-dashed px-3 py-4 text-center text-[11px] transition-colors"
        @click="emit('addConnection')"
      >
        <AppIcon
          v-if="twilight"
          name="lucide:circle-plus"
          :size="15"
        />
        {{ t('还没有连接，点这里新建') }}
      </button>
    </div>

    <AppContextMenu
      :open="state.menuOpen"
      :x="state.menuX"
      :y="state.menuY"
      :items="contextItems"
      :label="
        state.menuConnection
          ? t('{value0} 操作', { value0: state.menuConnection.name })
          : t('{value0} 分组操作', { value0: state.menuGroup?.name ?? '' })
      "
      @select="runContextAction"
      @close="closeContextMenu"
    />

    <Teleport to="body">
      <div
        v-if="groupDrag.dragging.value"
        class="connection-drag-ghost"
        :style="groupDrag.dragStyle.value"
      >
        <AppIcon
          name="lucide:server"
          :size="13"
        />
        <span>{{ groupDrag.draggedLabel.value }}</span>
      </div>
      <div
        v-if="groupReorder.dragging.value"
        class="connection-drag-ghost"
        :style="groupReorder.dragStyle.value"
      >
        <AppIcon
          name="lucide:folder"
          :size="13"
        />
        <span>{{ groupReorder.draggedLabel.value }}</span>
      </div>
    </Teleport>
  </section>
</template>

<style scoped>
/* 数据库与 Docker 在分组内也使用双行主机项。 */
:root[data-skin-layout='twilight'] .data-connections .connection-node.is-loose {
  padding-inline: 8px;
  height: 42px;
  &.is-inactive:not(:hover, :focus-visible, .nav-item-active) {
    opacity: 0.6;
  }

  &:is([aria-current='true'], .nav-item-active) {
    background: var(--fill-2);
    box-shadow: inset 0 0 0 0.5px var(--sep);
  }

  &[aria-current='true']::before {
    content: none;
  }

  .connection-info > :nth-child(2) {
    color: var(--label-3);
  }
}

.data-connections .sidebar-group-list {
  min-height: 0;
}

@media (hover: hover) {
  .data-connections .connection-list-tools:not(:hover, :focus-within) :deep(.icon-btn) {
    opacity: 0;
  }
}

/* 列表底部留一段空白，拖连接"出分组"时总有地方可以落下 */
.sidebar-group-list {
  position: relative;
  min-height: 72px;
  border: 1px dashed transparent;
  border-radius: 8px;
  transition:
    border-color 120ms ease,
    background-color 120ms ease;
}

.sidebar-group-list-drop {
  border-color: color-mix(in oklch, var(--color-violet) 52%, transparent);
  background: color-mix(in oklch, var(--color-violet) 7%, transparent);
}

.sidebar-group {
  position: relative;
  border-radius: 6px;
  transition:
    background-color 120ms ease,
    box-shadow 120ms ease;
}

.sidebar-group-draggable {
  touch-action: pan-y;
}

.sidebar-group-dragging {
  background: var(--color-hover);
  opacity: 0.45;
}

.sidebar-group-drop-before::before,
.sidebar-group-drop-after::after {
  position: absolute;
  z-index: 2;
  right: 8px;
  left: 8px;
  height: 2px;
  border-radius: 999px;
  background: var(--color-violet);
  box-shadow: 0 0 8px color-mix(in oklch, var(--color-violet) 60%, transparent);
  content: '';
}

.sidebar-group-drop-before::before {
  top: -2px;
}

.sidebar-group-drop-after::after {
  bottom: -2px;
}

.sidebar-group-drop {
  background: color-mix(in oklch, var(--color-violet) 11%, transparent);
  box-shadow: inset 0 0 0 1px
    color-mix(in oklch, var(--color-violet) 50%, transparent);
}

.connection-node {
  display: flex;
  min-height: 42px;
  cursor: pointer;
  align-items: center;
  gap: 8px;
  border-radius: 6px;
  padding-top: 5px;
  padding-right: 8px;
  padding-bottom: 5px;
  color: var(--color-txt-2);
  outline: none;
  transition:
    color 120ms ease,
    background-color 120ms ease;
}

.connection-node-draggable {
  cursor: default;
  touch-action: pan-y;
}

.connection-node-draggable:active {
  cursor: default;
}

.connection-node-dragging {
  background: var(--color-hover);
  opacity: 0.45;
}

.connection-drag-ghost {
  position: fixed;
  z-index: 200;
  display: flex;
  max-width: 240px;
  pointer-events: none;
  align-items: center;
  gap: 7px;
  border: 1px solid
    color-mix(in oklch, var(--color-violet) 48%, var(--color-line));
  border-radius: 7px;
  background: var(--color-panel);
  /* 浮层玻璃与其余 popover 统一：模糊 + 提饱和透出背景 */
  -webkit-backdrop-filter: blur(24px) saturate(165%);
  backdrop-filter: blur(24px) saturate(165%);
  box-shadow: 0 10px 28px rgb(0 0 0 / 28%);
  padding: 7px 10px;
  color: var(--color-txt);
  font-size: 11.5px;
  line-height: 1;
  transform: translateY(-50%);
  white-space: nowrap;
}

.connection-node:hover,
.connection-node:focus-visible {
  background: var(--color-hover);
  color: var(--color-txt);
}

.connection-tags-preview {
  display: flex;
  min-width: 0;
  max-width: 92px;
  flex: 0 1 auto;
  align-items: center;
  gap: 3px;
}

.connection-tags-preview > :first-child {
  min-width: 0;
}

.connection-tags-more {
  flex: 0 0 auto;
  color: var(--color-txt-4);
  font-size: 8px;
  line-height: 17px;
}

@media (prefers-reduced-motion: reduce) {
  .sidebar-group,
  .sidebar-group-list {
    transition: none;
  }
}
</style>
