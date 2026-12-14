<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { skinRuntime } from '@/utils/skin-state'

import {
  computed,
  markRaw,
  onBeforeUnmount,
  reactive,
  shallowRef,
  toRef,
  toRefs,
  watch,
  useTemplateRef,
  provide,
} from 'vue'
import {
  createReusableTemplate,
  useDebounceFn,
  useEventListener,
  useStorage,
} from '@vueuse/core'
import * as database from '@/api/database'
import { parseExplainPlan, type PlanNode } from '@/utils/explain-plan'
import {
  addQueryHistory,
  clearQueryHistory,
  listQueryHistory,
  updateQueryHistory,
} from '@/api/database-history'
import { EXPLAIN_AGENT_TARGET } from '@/utils/explain-plan'
import AppButton from '@/components/ui/AppButton.vue'
import AppConfirmDialog from '@/components/ui/AppConfirmDialog.vue'
import AppContextMenu from '@/components/ui/AppContextMenu.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppSelect from '@/components/ui/AppSelect.vue'
import type { TabItem } from '@/components/ui/TabBar.vue'
import IconButton from '@/components/ui/IconButton.vue'
import {
  databaseObjectKey,
  useDatabaseSession,
} from '@/composables/useDatabaseSession'
import { useDatabaseTabActions } from '@/composables/useDatabaseTabActions'
import { useDatabaseCompletions } from '@/composables/useDatabaseCompletions'
import { useSqlParamsPrompt } from '@/composables/useSqlParamsPrompt'
import DatabaseQueryParamsDialog from '@/components/workspace/database/DatabaseQueryParamsDialog.vue'
import { useDatabaseSidebarWidth } from '@/composables/useDatabaseSidebarWidth'
import { activeAfterTabClose } from '@/utils/tab-actions'
import { useSavedDatabaseQueries } from '@/composables/useSavedDatabaseQueries'
import { toast } from '@/composables/useToast'
import type { SavedConnection } from '@/types/connection'
import { isSqlConnection } from '@/types/connection'
import type { ContextMenuItem } from '@/types/context-menu'
import type {
  DatabaseHistoryEntry,
  DatabaseExecution,
  DatabaseKind,
  DatabaseObject,
  RowFilter,
  DatabaseObjectKind,
} from '@/types/database'
import type {
  PersistedDatabaseQueryTab,
  SavedDatabaseQuery,
} from '@/types/database-query'
import {
  pushQueryResult,
  type QueryResultEntry,
} from '@/utils/query-result-history'
import type { SshSessionStatus } from '@/types/ssh'
import { copyText } from '@/utils/clipboard'
import { openConnectionWindow } from '@/utils/window'
import DatabaseConnectionState from '@/components/workspace/database/DatabaseConnectionState.vue'
import DatabaseObjectNameDialog from '@/components/workspace/database/DatabaseObjectNameDialog.vue'
import DatabaseObjectTree from '@/components/workspace/database/DatabaseObjectTree.vue'
import DatabaseQueryPane from '@/components/workspace/database/DatabaseQueryPane.vue'
import DatabaseTabWorkspace from '@/components/workspace/database/DatabaseTabWorkspace.vue'
import DatabaseRoutineView from '@/components/workspace/database/DatabaseRoutineView.vue'
import DatabaseTableDesigner from '@/components/workspace/database/DatabaseTableDesigner.vue'
import DatabaseTableOverview from '@/components/workspace/database/DatabaseTableOverview.vue'
import DatabaseTableView from '@/components/workspace/database/DatabaseTableView.vue'
import ErDiagramView from '@/components/workspace/database/ErDiagramView.vue'
import { registerDatabaseCommandSource } from '@/composables/useDatabaseCommandSource'
import DatabaseSchemaDiffDialog from '@/components/workspace/database/DatabaseSchemaDiffDialog.vue'
import DatabaseDocDialog from '@/components/workspace/database/DatabaseDocDialog.vue'
import DatabaseSessionMonitor from '@/components/workspace/database/DatabaseSessionMonitor.vue'
import DatabaseUserManager from '@/components/workspace/database/DatabaseUserManager.vue'
import DatabaseBackupDialog from '@/components/workspace/database/DatabaseBackupDialog.vue'
import DatabaseTestDataDialog from '@/components/workspace/database/DatabaseTestDataDialog.vue'
import DatabaseGuardDialog from '@/components/workspace/database/DatabaseGuardDialog.vue'
import DatabaseTransferDialog, {
  type DatabaseTransferMode,
} from '@/components/workspace/database/DatabaseTransferDialog.vue'
import AiAgentPanel from '@/components/agent/AiAgentPanel.vue'
import DatabaseStatusBar from '@/components/workspace/database/DatabaseStatusBar.vue'
import { provideDatabaseStatusSelection } from '@/composables/useDatabaseStatusBar'
import { useSettingsStore } from '@/stores/settings'
import { matchesShortcut } from '@/utils/shortcut'
import AppResizeHandle from '@/components/ui/AppResizeHandle.vue'
import AppSidePane from '@/components/ui/AppSidePane.vue'
import { useAgentPaneWidth } from '@/composables/useAgentPaneWidth'
import type { AgentContextRequest, AgentTarget } from '@/types/agent'
import {
  registerDatabaseWorkspaceTabs,
  databaseWorkspaceTabTarget,
} from '@/composables/useDatabaseWorkspaceTabs'

const { t } = useI18n()

interface QueryTab extends TabItem {
  kind: 'query'
  sql: string
  database: string
  savedQueryId: string | null
}

interface ObjectTab extends TabItem {
  kind: 'object'
  object: DatabaseObject
  panel: 'data' | 'columns'
  panelNonce: number
  /** 外键跳转带来的筛选条件，filterNonce 递增时生效。 */
  presetFilters?: RowFilter[]
  filterNonce?: number
}

interface TableDesignerTab extends TabItem {
  kind: 'table-designer'
  schema: string
  /** 编辑模式：要设计的现有表；null 为新建表。 */
  editTarget: { schema: string; name: string } | null
}

type WorkspaceTab = QueryTab | ObjectTab | TableDesignerTab
type NameActionMode =
  | 'create-database'
  | 'rename-database'
  | 'rename-object'
  | 'save-query'
  | 'create-saved-query'
  | 'rename-saved-query'

interface SqlEditorExpose {
  runnableSql: () => string
}

const props = defineProps<{
  connection?: SavedConnection
  active?: boolean
  workspaceHostId?: string
}>()

const emit = defineEmits<{
  status: [status: SshSessionStatus, sessionId: string]
  showOverview: []
}>()

const databaseContainer = useTemplateRef<HTMLElement>('databaseContainer')
const browserCollapsed = shallowRef(false)
const historyTrigger = shallowRef<HTMLElement | null>(null)
const {
  width: sidebarWidth,
  min: sidebarMin,
  max: sidebarMax,
  style: sidebarStyle,
} = useDatabaseSidebarWidth(databaseContainer, () => props.connection?.id)

// AI 面板从标签工具栏打开，默认停靠在工作区右侧；面板标题栏可切换为全宽显示或关闭。
// 布局与查询编辑器独立，审批始终绑定后端会话及活动库。
const agentState = reactive({
  agentOpen: false,
  agentSplit: true,
  // 主动选中的 SQL，绑定当前连接与数据库
  contextRequest: null as AgentContextRequest | null,
})
const { agentOpen, agentSplit, contextRequest } = toRefs(agentState)
const agentContainer = useTemplateRef<HTMLElement>('agentContainer')
const {
  width: agentWidth,
  min: agentMin,
  max: agentMax,
  style: agentStyle,
} = useAgentPaneWidth(
  agentContainer,
  'database',
  () => props.connection?.id,
  () =>
    (!agentState.agentOpen || agentState.agentSplit) && !browserHidden.value
      ? sidebarWidth.value + 2
      : 0
)
/** 从当前数据库功能栏打开或收起 AI 面板，首次打开时使用分栏布局。 */
function toggleAgent(): void {
  if (agentState.agentOpen) {
    agentState.agentOpen = false
    return
  }
  agentState.agentSplit = true
  agentState.agentOpen = true
}
function toggleAgentSplit(): void {
  agentState.agentSplit = !agentState.agentSplit
}
function askAgent(
  content: string,
  intent: 'explain' | 'optimize' | 'fix'
): void {
  if (!agentTarget.value.sessionId) return
  agentState.contextRequest = {
    id: crypto.randomUUID(),
    target: { ...agentTarget.value },
    source: 'sql',
    intent,
    content,
  }
  agentState.agentSplit = true
  agentState.agentOpen = true
}
async function askAgentStructure(object: DatabaseObject): Promise<void> {
  const target = { ...agentTarget.value }
  if (!target.sessionId) return
  try {
    const columns = await database.describeObject(
      target.sessionId,
      object.schema,
      object.name
    )
    if (JSON.stringify(target) !== JSON.stringify(agentTarget.value)) return
    agentState.contextRequest = {
      id: crypto.randomUUID(),
      target,
      source: 'schema',
      intent: 'explain',
      name: 'table-structure.json',
      content: JSON.stringify(
        {
          database: target.database,
          schema: object.schema,
          table: object.name,
          columns,
        },
        null,
        2
      ),
    }
    agentState.agentSplit = true
    agentState.agentOpen = true
  } catch (error) {
    toast.error({
      title: t('读取表结构失败'),
      description: database.errorMessage(error),
    })
  }
}
const connection = toRef(props, 'connection')
const password = shallowRef('')
const editors = new Map<string, SqlEditorExpose>()
function setEditor(id: string, editor: unknown): void {
  if (editor) editors.set(id, editor as SqlEditorExpose)
  else editors.delete(id)
}
const queryRowLimit = useStorage('miraihub:database-query-row-limit', '500')
const queryRowLimitOptions = computed(() =>
  [500, 1000, 5000, 10000, 50000].map(value => ({
    value: String(value),
    label: t('最多 {count} 行', { count: value }),
  }))
)
const queryEditorRatio = useStorage<number>(
  `miraihub:database-query-split:${props.connection?.id ?? 'default'}`,
  58
)
const configuredDatabase =
  props.connection && isSqlConnection(props.connection)
    ? props.connection.settings.database
    : ''
const {
  queries: savedQueries,
  createQuery: createSavedQuery,
  updateQuery: updateSavedQuery,
  removeQuery: removeSavedQuery,
  loadWorkspace: loadQueryWorkspace,
  saveWorkspace: saveQueryWorkspace,
  persistQueries,
} = useSavedDatabaseQueries(props.connection?.id ?? 'default')
const restoredWorkspace = loadQueryWorkspace()
const savedQueriesById = new Map(
  savedQueries.value.map(query => [query.id, query])
)
const restoredQueryTabs = restoredWorkspace.tabs.map((tab): QueryTab => {
  const saved = tab.savedQueryId
    ? savedQueriesById.get(tab.savedQueryId)
    : undefined
  return {
    id: tab.id,
    label: saved?.name ?? tab.label,
    icon: saved ? 'lucide:file-code-2' : 'lucide:square-terminal',
    closable: true,
    kind: 'query',
    sql: saved?.sql ?? tab.sql,
    database: saved?.database ?? tab.database,
    savedQueryId: saved?.id ?? null,
  }
})
const queryState = reactive({
  tabs: [...restoredQueryTabs] as WorkspaceTab[],
  // 恢复 SQL 草稿标签，但打开连接时先显示数据库概览，查询由用户主动选择。
  activeId: '',
})
const historyEntries = shallowRef<DatabaseHistoryEntry[]>([])
const historyMenu = reactive({ open: false, x: 0, y: 0, tabId: '', source: '' })
const nameDialog = reactive({
  open: false,
  mode: 'create-database' as NameActionMode,
  targetDatabase: '',
  targetObject: null as DatabaseObject | null,
  initialValue: '',
  targetSavedQuery: null as SavedDatabaseQuery | null,
  targetQueryTabId: '',
  queryDatabase: '',
  querySql: '',
  loading: false,
})
const deleteDialog = reactive({
  open: false,
  database: '',
  object: null as DatabaseObject | null,
  savedQuery: null as SavedDatabaseQuery | null,
  truncateTarget: null as DatabaseObject | null,
})

// 响应式状态
const state = reactive({
  // 当前导入或导出弹窗的模式；关闭时为空。
  transferMode: null as DatabaseTransferMode | null,
  // 正在切换到右键选中的目标库，防止重复打开弹窗。
  preparingTransfer: false,
  overviewSchema: '',
  // 正在执行查询的来源标签，结果始终归回该标签。
  runningQueryId: '',
  // 切换查询目标库期间阻止重复执行。
  preparingQuery: false,
  // 各查询标签独立保留执行结果和错误。
  queryResults: {} as Record<
    string,
    {
      execution: DatabaseExecution | null
      error: string
      // 最近一次执行的 SQL，用于定位失败语句和重试
      sql?: string
      // 最近 N 次结果与固定结果
      history?: QueryResultEntry[]
    }
  >,
  // 各查询标签最近一次的执行计划与分析状态
  queryPlans: {} as Record<
    string,
    { plan: PlanNode | null; loading: boolean; sql?: string }
  >,
  // ER 图与结构对比浮层
  erOpen: false,
  schemaDiffOpen: false,
  // 运维：原生备份、会话监控、用户与权限
  backupOpen: false,
  sessionMonitorOpen: false,
  userManagerOpen: false,
  // 右键触发的测试数据与数据字典弹窗
  testDataObject: null as DatabaseObject | null,
  docOpen: false,
  docObject: null as DatabaseObject | null,
})
const { transferMode, preparingTransfer } = toRefs(state)

const {
  sessionId,
  session,
  status,
  connectionError,
  connectionErrorKind,
  needsPassword,
  databases,
  databasesLoading,
  selectedDatabase: browsedDatabase,
  objects,
  objectsLoading,
  loadedDatabases,
  loadingDatabases,
  objectsError,
  columnsByObject,
  inspectingKeys,
  queryExecution,
  queryLoading,
  queryError,
  connected,
  connect,
  disconnect,
  refreshObjects,
  refreshDatabases,
  switchDatabase,
  inspectObject,
  executeSql,
  cancelQuery,
} = useDatabaseSession(connection, {
  onStatus: (nextStatus, nextSessionId) =>
    emit('status', nextStatus, nextSessionId),
  // 其他库的目录读取失败时提示库名，当前表清单继续显示所选库的数据。
  onBackgroundObjectError: (name, message) =>
    toast.error({
      title: t('读取数据库对象失败'),
      description: `${name} · ${message}`,
    }),
})

// watch 会立即读取 getter；先创建数据库会话，再派生和监听 AI 的执行目标。
const agentTarget = computed(() => ({
  kind: 'database' as const,
  sessionId: connected.value ? sessionId.value : '',
  database: session.value?.database ?? '',
}))
provide(EXPLAIN_AGENT_TARGET, agentTarget)
watch(
  () => JSON.stringify(agentTarget.value),
  () => {
    agentState.contextRequest = null
  }
)

const databaseKind = computed<DatabaseKind>(() =>
  props.connection && isSqlConnection(props.connection)
    ? props.connection.kind
    : 'mysql'
)
const databaseName = computed(() => {
  if (session.value?.database) return session.value.database
  const target = props.connection
  if (!target || !isSqlConnection(target)) return t('未选择连接')
  return target.settings.database || target.name
})
const databaseOptions = computed(() =>
  databases.value.map(name => ({ value: name, label: name }))
)
// 各内容标签复用同一组操作，直接放进对应的功能栏，避免额外的信息栏。
const [DefineDatabaseActions, DatabaseActions] = createReusableTemplate<{
  tab?: WorkspaceTab
}>({ inheritAttrs: false })
// 当前库与版本信息嵌入数据分页栏，分屏按各自标签显示库名。
const [DefineDatabaseStatus, DatabaseStatus] = createReusableTemplate<{
  tab?: WorkspaceTab
  embedded?: boolean
}>({ inheritAttrs: false })

/** 从所在标签的工具栏切库；查询单独记录目标库，分屏时不会修改其他查询。 */
async function selectToolbarDatabase(
  value: string,
  tab?: WorkspaceTab
): Promise<void> {
  await changeDatabase(value)
  if (tab?.kind === 'query' && session.value?.database === value) {
    tab.database = value
    if (tab.savedQueryId)
      updateSavedQuery(tab.savedQueryId, { database: value })
  }
}

const overviewSchema = computed(() =>
  databaseKind.value === 'mysql' ? browsedDatabase.value : state.overviewSchema
)
const overviewObjects = computed(() =>
  objects.value.filter(object => object.schema === overviewSchema.value)
)
watch(sessionId, () => {
  state.overviewSchema = ''
  state.queryResults = {}
})

/** 从对象树切回所选库的表清单，保留已经打开的查询、表和设计草稿。 */
function selectSchema(name: string): void {
  if (
    state.transferMode ||
    state.preparingTransfer ||
    queryLoading.value ||
    state.preparingQuery
  )
    return
  queryState.activeId = ''
  emit('showOverview')
  if (databaseKind.value === 'mysql') void changeDatabase(name)
  else state.overviewSchema = name
}

watch(objectsError, error => {
  if (error) toast.error({ title: t('读取数据库对象失败'), description: error })
})
const displayedTabId = computed(() =>
  props.workspaceHostId === undefined
    ? queryState.activeId
    : (databaseWorkspaceTabTarget(props.workspaceHostId)?.tabId ?? '')
)
const activeTab = computed(() =>
  queryState.tabs.find(tab => tab.id === displayedTabId.value)
)
// 只有表格页有展开入口，回到查询或总览时应始终能访问对象树。
const browserHidden = computed(() => {
  const tab = activeTab.value
  return (
    skinRuntime.layout === 'twilight' &&
    browserCollapsed.value &&
    connected.value &&
    tab?.kind === 'object' &&
    (tab.object.kind === 'table' || tab.object.kind === 'view')
  )
})
const activeQuery = computed(() =>
  activeTab.value?.kind === 'query' ? activeTab.value : undefined
)
const selectedSavedQueryId = computed(
  () => activeQuery.value?.savedQueryId ?? ''
)
function tabDatabase(tab: WorkspaceTab): string {
  if (tab.kind === 'query') return tab.database
  if (databaseKind.value === 'mysql')
    return tab.kind === 'object' ? tab.object.schema : tab.schema
  return session.value?.database || configuredDatabase
}

/** 记录查询历史菜单的连接、会话和标签，避免旧菜单影响切换后的查询。 */
function queryHistoryContext(tabId: string): string {
  const tab = queryState.tabs.find(item => item.id === tabId)
  return JSON.stringify([
    props.connection?.id,
    sessionId.value,
    connected.value,
    status.value,
    databaseKind.value,
    props.active !== false,
    props.workspaceHostId,
    displayedTabId.value,
    queryState.activeId,
    databaseName.value,
    browsedDatabase.value,
    queryLoading.value,
    state.preparingQuery,
    tabId ? (tab ? [tab.id, tab.kind, tabDatabase(tab)] : null) : 'overview',
  ])
}

// 查询历史同样归属其触发标签，切换上下文后旧历史项不能写入另一查询。
watch(
  () => queryHistoryContext(historyMenu.tabId),
  () => {
    historyMenu.open = false
  },
  { flush: 'sync' }
)

/** 为数据库内部的表、查询和设计标签提供其自身所属库的悬停信息。 */
function tabTooltip(tab: WorkspaceTab): NonNullable<TabItem['tooltip']> {
  const connection = props.connection
  return [
    { label: t('连接'), value: connection?.name || '—' },
    ...(tab.label !== connection?.name
      ? [{ label: t('名称'), value: tab.label }]
      : []),
    {
      label: 'Host',
      value: connection ? `${connection.host}:${connection.port}` : '—',
    },
    { label: 'Db', value: tabDatabase(tab) || '—' },
    { label: t('备注'), value: connection?.description || '—' },
  ]
}
/** 在表、查询和设计标签后附上所属数据库，分屏和跨库打开同名对象时仍可区分。 */
function tabLabel(tab: WorkspaceTab): string {
  const name = tabDatabase(tab)
  return name ? `${tab.label} @${name}` : tab.label
}
const designerTabs = computed(() =>
  queryState.tabs.filter(
    (tab): tab is TableDesignerTab => tab.kind === 'table-designer'
  )
)
/* 建表标签的未保存状态：设计器有真正修改（草稿或 ALTER 差异）才提示。 */
const dirtyDesignerIds = reactive(new Set<string>())
function setDesignerDirty(id: string, dirty: boolean): void {
  if (dirty) dirtyDesignerIds.add(id)
  else dirtyDesignerIds.delete(id)
}
/* 表数据标签的未提交行改动：标签显示圆点，关闭标签或连接前提示。 */
const dirtyObjectIds = reactive(new Set<string>())
function setObjectDirty(id: string, dirty: boolean): void {
  if (dirty) dirtyObjectIds.add(id)
  else dirtyObjectIds.delete(id)
}

const persistedQueryTabs = computed<PersistedDatabaseQueryTab[]>(() =>
  queryState.tabs.flatMap(tab =>
    tab.kind === 'query'
      ? [
          {
            id: tab.id,
            label: tab.label,
            sql: tab.sql,
            database: tab.database,
            savedQueryId: tab.savedQueryId,
          },
        ]
      : []
  )
)
const lastActiveQueryId = shallowRef(
  activeQuery.value?.id ?? persistedQueryTabs.value[0]?.id ?? ''
)
let workspaceDisposed = false
const persistQueryWorkspace = (): void => {
  if (!workspaceDisposed)
    saveQueryWorkspace({
      activeId: lastActiveQueryId.value,
      tabs: persistedQueryTabs.value,
    })
}
onBeforeUnmount(() => {
  persistQueryWorkspace()
  persistQueries()
  workspaceDisposed = true
})
const persistQueryWorkspaceSoon = useDebounceFn(persistQueryWorkspace, 220, {
  maxWait: 900,
})

watch(activeQuery, tab => {
  if (tab) lastActiveQueryId.value = tab.id
  else if (!persistedQueryTabs.value.length) lastActiveQueryId.value = ''
})
watch(
  [persistedQueryTabs, lastActiveQueryId],
  () => void persistQueryWorkspaceSoon(),
  { deep: true, immediate: true }
)
useEventListener(window, 'beforeunload', () => {
  persistQueryWorkspace()
  persistQueries()
})

const completionSessionId = computed(() =>
  browsedDatabase.value && browsedDatabase.value === session.value?.database
    ? sessionId.value
    : ''
)
const { columns: completionColumns, tableColumns: sqlTableColumns } =
  useDatabaseCompletions(completionSessionId, databaseName, objects)
const sqlSuggestions = computed(() => {
  const values: string[] = [...completionColumns.value]
  for (const object of objects.value) {
    values.push(object.name, `${object.schema}.${object.name}`)
    for (const column of columnsByObject.value[databaseObjectKey(object)] ?? [])
      values.push(column.name)
  }
  return [...new Set(values)]
})
const historyItems = computed<ContextMenuItem[]>(() => {
  const items = historyEntries.value
    .slice(0, 20)
    .map((entry, index): ContextMenuItem => ({
      id: `history:${entry.id}`,
      label: entry.sql.replace(/\s+/gu, ' ').trim().slice(0, 72),
      icon:
        entry.ok === false
          ? 'lucide:circle-x'
          : entry.ok
            ? 'lucide:circle-check'
            : 'lucide:history',
      danger: entry.ok === false,
      shortcut: [
        entry.durationMs !== undefined ? `${entry.durationMs}ms` : '',
        entry.rowCount !== undefined ? `${entry.rowCount}r` : '',
        new Date(entry.executedAt).toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
        }),
      ]
        .filter(Boolean)
        .join(' · '),
      groupLabel: index === 0 ? t('最近执行') : undefined,
    }))
  if (!items.length)
    items.push({
      id: 'empty',
      label: t('还没有查询历史'),
      icon: 'lucide:inbox',
      disabled: true,
    })
  items.push({
    id: 'clear',
    label: t('清空当前连接历史'),
    icon: 'lucide:trash-2',
    danger: true,
    separatorBefore: true,
    disabled: !historyEntries.value.length,
  })
  return items
})
const nameDialogTitle = computed(() => {
  if (nameDialog.mode === 'create-database') return t('新建数据库')
  if (nameDialog.mode === 'rename-database') return t('重命名数据库')
  if (nameDialog.mode === 'save-query') return t('保存查询')
  if (nameDialog.mode === 'create-saved-query') return t('新建已保存查询')
  if (nameDialog.mode === 'rename-saved-query') return t('重命名查询')
  return t('重命名{value0}', {
    value0: nameDialog.targetObject
      ? objectKindLabel(nameDialog.targetObject.kind)
      : t('对象'),
  })
})
const nameDialogDescription = computed(() => {
  if (nameDialog.mode === 'create-database')
    return t('{value0} · 创建后会自动刷新对象树', {
      value0: props.connection?.name ?? t('数据库连接'),
    })
  if (nameDialog.mode === 'rename-database' && databaseKind.value === 'mysql')
    return t(
      'MySQL 不支持原生 RENAME DATABASE；应用会拒绝危险的模拟迁移并给出说明。'
    )
  if (
    nameDialog.mode === 'save-query' ||
    nameDialog.mode === 'create-saved-query'
  )
    return t('{value0} · 保存后会显示在 Queries 中，并自动同步后续修改', {
      value0: nameDialog.queryDatabase,
    })
  if (nameDialog.mode === 'rename-saved-query')
    return `${nameDialog.targetSavedQuery?.database ?? nameDialog.queryDatabase} / Queries`
  return (
    nameDialog.targetDatabase ||
    `${nameDialog.targetObject?.schema}.${nameDialog.targetObject?.name}`
  )
})
const nameDialogConfirmLabel = computed(() => {
  if (nameDialog.mode === 'create-database') return t('创建数据库')
  if (nameDialog.mode === 'save-query') return t('保存查询')
  if (nameDialog.mode === 'create-saved-query') return t('创建查询')
  return t('保存名称')
})
const deleteTitle = computed(() =>
  deleteDialog.savedQuery
    ? t('删除已保存查询？')
    : deleteDialog.truncateTarget
      ? t('清空表数据？')
      : deleteDialog.object
        ? t('删除{value0}？', {
            value0: objectKindLabel(deleteDialog.object.kind),
          })
        : t('删除数据库？')
)
const deleteDescription = computed(() => {
  if (deleteDialog.savedQuery)
    return t(
      '将删除查询“{value0}”。已经打开的标签会转为临时草稿，SQL 内容不会丢失。',
      { value0: deleteDialog.savedQuery.name }
    )
  if (deleteDialog.truncateTarget)
    return t(
      '将清空 {value0} 的全部数据并重置自增计数器（TRUNCATE）。表结构保持不变，此操作无法撤销，请确认已有备份。',
      { value0: qualifiedName(deleteDialog.truncateTarget) }
    )
  if (deleteDialog.object)
    return t('将永久删除 {value0}。此操作无法撤销，请确认已有备份。', {
      value0: qualifiedName(deleteDialog.object),
    })
  return t(
    '将永久删除数据库“{value0}”及其中的全部对象和数据。当前活动数据库不能删除。',
    { value0: deleteDialog.database }
  )
})

function refreshForConnection(connectionId: string): void {
  if (props.connection?.id === connectionId) void refreshAll()
}

/** 工作区快捷入口指定的是连接上的数据库，可直接作为新查询的目标。 */
async function newQueryForConnection(
  connectionId: string,
  targetDatabase: string
): Promise<void> {
  if (props.connection?.id !== connectionId) return
  await newQueryForDatabase(targetDatabase || undefined)
}

defineExpose({
  refreshForConnection,
  newQueryForConnection,
  reconnectFor: async (id: string) => {
    if (props.connection?.id === id) await connect()
  },
  disconnectFor: async (id: string) => {
    if (props.connection?.id === id) await disconnect()
  },
  closeWarningFor: (ids: string[]) => {
    if (!props.connection || !ids.includes(props.connection.id)) return ''
    const dirtyTabs = designerTabs.value.filter(tab =>
      dirtyDesignerIds.has(tab.id)
    )
    const warnings = [
      dirtyTabs.length
        ? t('database.unsavedTableDrafts', { count: dirtyTabs.length })
        : '',
      dirtyObjectIds.size
        ? t('{value0} 个表数据标签有未提交的改动，关闭连接后将丢失。', {
            value0: dirtyObjectIds.size,
          })
        : '',
    ].filter(Boolean)
    return warnings.length
      ? `${props.connection.name}: ${warnings.join(' ')}`
      : ''
  },
})

async function refreshAll(): Promise<void> {
  await Promise.all([
    refreshDatabases(),
    browsedDatabase.value && browsedDatabase.value !== session.value?.database
      ? switchDatabase(browsedDatabase.value)
      : refreshObjects(),
  ])
}

function addQueryTab(
  sql = '',
  targetDatabase = session.value?.database || configuredDatabase
): QueryTab {
  const index = queryState.tabs.filter(tab => tab.kind === 'query').length + 1
  const id = `query-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  const tab: QueryTab = {
    id,
    label: `Query ${index}`,
    icon: 'lucide:square-terminal',
    closable: true,
    kind: 'query',
    sql,
    database: targetDatabase,
    savedQueryId: null,
  }
  queryState.tabs.push(tab)
  queryState.activeId = id
  return tab
}

// 将 AI 生成的 SQL 放入当前库的查询页；有内容的查询保留在原标签，避免覆盖草稿。
function applyAgentSql(sql: string, target: AgentTarget): void {
  if (
    !sql.trim() ||
    JSON.stringify(target) !== JSON.stringify(agentTarget.value)
  )
    return
  const tab = activeQuery.value
  if (tab && !tab.sql.trim() && tab.database === target.database) tab.sql = sql
  else addQueryTab(sql, target.database)
  agentState.agentOpen = true
  agentState.agentSplit = true
  toast.success(t('agent.sqlApplied'))
}

function closeTab(id: string): void {
  closeQueryTabs([id])
}
function closeQueryTabs(ids: string[]): void {
  const closing = new Set(ids)
  for (const id of closing) dirtyDesignerIds.delete(id)
  for (const id of closing) dirtyObjectIds.delete(id)
  for (const id of closing) delete state.queryResults[id]
  const next = activeAfterTabClose(queryState.tabs, queryState.activeId, ids)
  queryState.tabs = queryState.tabs.filter(tab => !closing.has(tab.id))
  queryState.activeId = next
}
const queryTabActions = useDatabaseTabActions({
  tabs: () =>
    queryState.tabs.map(tab => ({
      ...tab,
      dirty:
        (tab.kind === 'table-designer' && dirtyDesignerIds.has(tab.id)) ||
        (tab.kind === 'object' && dirtyObjectIds.has(tab.id)),
    })),
  close: closeQueryTabs,
  hasSavedQuery: id => savedQueries.value.some(query => query.id === id),
  save: id => saveQueryTab(id),
  duplicate: id => {
    const source = queryState.tabs.find(tab => tab.id === id)
    if (source?.kind === 'query') {
      const duplicate = addQueryTab(source.sql, source.database)
      duplicate.label = t('{value0} 副本', { value0: source.label })
    }
  },
  copy: async id => {
    const tab = queryState.tabs.find(tab => tab.id === id)
    if (tab?.kind !== 'query') return
    try {
      await copyText(tab.sql)
      toast.success(t('SQL 已复制'))
    } catch {
      toast.error(t('复制失败，请检查剪贴板权限'))
    }
  },
})

// 顶部主标签栏拖动同一连接的内容标签时，只调整内容顺序并保留编辑器实例。
function reorderTabs(fromIndex: number, toIndex: number): void {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= queryState.tabs.length ||
    toIndex >= queryState.tabs.length
  )
    return
  const [tab] = queryState.tabs.splice(fromIndex, 1)
  if (tab) queryState.tabs.splice(toIndex, 0, tab)
}

registerDatabaseWorkspaceTabs(props.connection?.id, {
  tabs: () =>
    queryState.tabs.map(tab => ({
      id: tab.id,
      icon: tab.icon,
      closable: tab.closable,
      label: tabLabel(tab) + (dirtyObjectIds.has(tab.id) ? ' •' : ''),
      tooltip: tabTooltip(tab),
      table:
        tab.kind === 'object' && tab.object.kind === 'table'
          ? { name: tab.object.name, schema: tab.object.schema }
          : undefined,
    })),
  activeId: () => queryState.activeId,
  select: id => {
    queryState.activeId = id
  },
  add: () => {
    addQueryTab()
  },
  close: queryTabActions.requestClose,
  reorder: reorderTabs,
  contextItems: queryTabActions.contextItems,
  action: queryTabActions.action,
})

function closeObjectTab(object: DatabaseObject): void {
  const id = objectTabId(object)
  if (queryState.tabs.some(tab => tab.id === id)) closeTab(id)
}

function quoteIdentifier(identifier: string): string {
  return databaseKind.value === 'mysql'
    ? `\`${identifier.replaceAll('`', '``')}\``
    : `"${identifier.replaceAll('"', '""')}"`
}

function qualifiedName(
  object: Pick<DatabaseObject, 'schema' | 'name'>
): string {
  return `${quoteIdentifier(object.schema)}.${quoteIdentifier(object.name)}`
}

function objectTabId(object: DatabaseObject): string {
  return `object:${encodeURIComponent(databaseObjectKey(object))}`
}

function objectKindLabel(kind: DatabaseObjectKind): string {
  if (kind === 'table') return t('表')
  if (kind === 'view') return t('视图')
  if (kind === 'procedure') return t('存储过程')
  return t('函数')
}

function objectIcon(kind: DatabaseObjectKind): string {
  if (kind === 'table') return 'lucide:table-2'
  if (kind === 'view') return 'lucide:eye'
  if (kind === 'procedure') return 'lucide:workflow'
  return 'lucide:braces'
}

function openQuery(sql: string): void {
  const tab =
    activeQuery.value && !activeQuery.value.savedQueryId
      ? activeQuery.value
      : addQueryTab()
  tab.sql = sql
  queryState.activeId = tab.id
}

function createObjectQuery(object: DatabaseObject): void {
  const name = qualifiedName(object)
  if (object.kind === 'procedure')
    openQuery(`CALL ${name}(/* ${t('参数')} */);`)
  else if (object.kind === 'function')
    openQuery(`SELECT ${name}(/* ${t('参数')} */);`)
  else openQuery(`SELECT *\nFROM ${name}\nLIMIT 100;`)
}

/** 对象树节点在 PostgreSQL 下是 schema，新查询应继续使用当前数据库。 */
function newQueryForSchema(schema?: string): Promise<void> {
  return newQueryForDatabase(databaseKind.value === 'mysql' ? schema : undefined)
}

/** 在指定数据库建立空白查询；MySQL 先复用现有切库与元数据缓存流程。 */
async function newQueryForDatabase(target?: string): Promise<void> {
  if (
    target &&
    databaseKind.value === 'mysql' &&
    target !== session.value?.database
  )
    await changeDatabase(target)
  addQueryTab('', target || session.value?.database || configuredDatabase)
}

async function openSavedQuery(query: SavedDatabaseQuery): Promise<void> {
  if (
    databaseKind.value === 'mysql' &&
    query.database &&
    query.database !== session.value?.database
  )
    await changeDatabase(query.database)
  const id = `saved:${query.id}`
  const existing = queryState.tabs.find(
    tab => tab.kind === 'query' && tab.savedQueryId === query.id
  )
  if (existing?.kind === 'query') {
    existing.label = query.name
    existing.icon = 'lucide:file-code-2'
    existing.sql = query.sql
    existing.database = query.database
    queryState.activeId = existing.id
    return
  }
  queryState.tabs.push({
    id,
    label: query.name,
    icon: 'lucide:file-code-2',
    closable: true,
    kind: 'query',
    sql: query.sql,
    database: query.database,
    savedQueryId: query.id,
  })
  queryState.activeId = id
}

/** 保存工具栏所属查询标签的 SQL 和目标库，未命名查询先打开命名弹窗。 */
function saveQueryTab(id: string): void {
  const tab = queryState.tabs.find(tab => tab.id === id)
  if (tab?.kind !== 'query') return
  if (tab.savedQueryId) {
    updateSavedQuery(tab.savedQueryId, {
      sql: tab.sql,
      database: tab.database || databaseName.value,
    })
    persistQueries()
    toast.success(t('查询“{value0}”已保存', { value0: tab.label }))
    return
  }
  showQueryNameDialog(
    'save-query',
    tab.database || databaseName.value,
    tab.sql,
    tab
  )
}

function showQueryNameDialog(
  mode: Extract<
    NameActionMode,
    'save-query' | 'create-saved-query' | 'rename-saved-query'
  >,
  targetDatabase: string,
  sql = '',
  target?: QueryTab | SavedDatabaseQuery
): void {
  nameDialog.mode = mode
  nameDialog.targetDatabase = ''
  nameDialog.targetObject = null
  nameDialog.targetQueryTabId =
    target && 'kind' in target && target.kind === 'query' ? target.id : ''
  nameDialog.targetSavedQuery = target && !('kind' in target) ? target : null
  nameDialog.queryDatabase = targetDatabase || databaseName.value
  nameDialog.querySql = sql
  nameDialog.initialValue =
    mode === 'rename-saved-query'
      ? (nameDialog.targetSavedQuery?.name ?? '')
      : mode === 'save-query' &&
          target &&
          'label' in target &&
          !/^Query \d+$/u.test(target.label)
        ? target.label
        : ''
  nameDialog.loading = false
  nameDialog.open = true
}

function duplicateSavedQuery(query: SavedDatabaseQuery): void {
  const duplicate = createSavedQuery(
    query.database,
    t('{value0} 副本', { value0: query.name }),
    query.sql
  )
  persistQueries()
  void openSavedQuery(duplicate)
}

function createObjectTemplate(schema: string, kind: DatabaseObjectKind): void {
  if (kind === 'table') {
    openTableDesigner(schema)
    return
  }
  const placeholder =
    kind === 'view'
      ? 'new_view'
      : kind === 'procedure'
        ? 'new_procedure'
        : 'new_function'
  const name = `${quoteIdentifier(schema)}.${quoteIdentifier(placeholder)}`
  if (kind === 'view') {
    openQuery(`CREATE VIEW ${name} AS\nSELECT 1 AS example;`)
  } else if (kind === 'procedure' && databaseKind.value === 'mysql') {
    openQuery(`CREATE PROCEDURE ${name}()\nSELECT 1 AS result;`)
  } else if (kind === 'function' && databaseKind.value === 'mysql') {
    openQuery(
      `CREATE FUNCTION ${name}()\nRETURNS INTEGER\nDETERMINISTIC\nRETURN 1;`
    )
  } else if (kind === 'procedure') {
    openQuery(
      `CREATE PROCEDURE ${name}()\nLANGUAGE SQL\nAS $$\n  SELECT 1;\n$$;`
    )
  } else {
    openQuery(
      `CREATE FUNCTION ${name}()\nRETURNS INTEGER\nLANGUAGE SQL\nAS $$\n  SELECT 1;\n$$;`
    )
  }
}

function openTableDesigner(
  schema: string,
  editTarget: { schema: string; name: string } | null = null
): void {
  // SQLite 的 ALTER TABLE 能力很弱，可视化设计器生成的语句不可靠，改为打开建表模板
  if (databaseKind.value === 'sqlite') {
    toast.info(t('SQLite 暂不支持可视化设计表，已打开 SQL 模板'))
    openQuery(
      editTarget
        ? `-- ${t('SQLite 只支持 ADD / RENAME / DROP COLUMN')}\nALTER TABLE "${editTarget.name.replaceAll('"', '""')}" ADD COLUMN new_column TEXT;`
        : 'CREATE TABLE new_table (\n  id INTEGER PRIMARY KEY,\n  name TEXT NOT NULL\n);'
    )
    return
  }
  const id = `table-designer-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  queryState.tabs.push({
    id,
    label: editTarget ? t('设计表') : t('新建表'),
    icon: 'lucide:table-properties',
    closable: true,
    kind: 'table-designer',
    schema,
    editTarget,
  })
  queryState.activeId = id
}

function openTableDesignerForObject(object: DatabaseObject): void {
  openTableDesigner(object.schema, { schema: object.schema, name: object.name })
}

async function handleTableCreated(
  tabId: string,
  schema: string,
  name: string
): Promise<void> {
  closeTab(tabId)
  await refreshObjects()
  const object = objects.value.find(
    candidate =>
      candidate.kind === 'table' &&
      candidate.schema === schema &&
      candidate.name === name
  )
  if (object) openObject(object)
  toast.success(
    object
      ? t('表“{value0}”已创建并打开', { value0: name })
      : t('表“{value0}.{value1}”已创建', { value0: schema, value1: name })
  )
}

async function handleTableApplied(
  tabId: string,
  schema: string,
  name: string
): Promise<void> {
  // 表可能被改名或移动 schema，同步设计器标签，让它重新加载新结构。
  const designerTab = queryState.tabs.find(tab => tab.id === tabId)
  if (designerTab?.kind === 'table-designer') {
    designerTab.schema = schema
    designerTab.editTarget = { schema, name }
  }
  await refreshObjects()
  for (const tab of queryState.tabs) {
    if (
      tab.kind === 'object' &&
      tab.object.kind === 'table' &&
      tab.object.schema === schema &&
      tab.object.name === name
    )
      tab.panelNonce += 1
  }
  toast.success(t('表“{value0}”的修改已保存', { value0: name }))
}

function openObject(
  object: DatabaseObject,
  panel: 'data' | 'columns' = 'data'
): void {
  const resolvedPanel =
    object.kind === 'view' && panel === 'columns' ? 'data' : panel
  const id = objectTabId(object)
  const existing = queryState.tabs.find(tab => tab.id === id)
  if (!existing) {
    queryState.tabs.push({
      id,
      label:
        object.kind === 'table'
          ? object.name
          : `${objectKindLabel(object.kind)}: ${object.name}`,
      icon: objectIcon(object.kind),
      closable: true,
      kind: 'object',
      object,
      panel: resolvedPanel,
      panelNonce: 0,
    })
  } else if (existing.kind === 'object') {
    existing.panel = resolvedPanel
    existing.panelNonce += 1
  }
  queryState.activeId = id
}

/**
 * 表格外键跳转：打开目标表并带上筛选条件。
 * 目标不在已加载的对象列表（如其他 schema）时按表名构造一个对象。
 */
function openRelatedObject(target: {
  schema: string
  name: string
  filters: RowFilter[]
}): void {
  const object: DatabaseObject = objects.value.find(
    item =>
      item.schema === target.schema &&
      item.name === target.name &&
      item.kind === 'table'
  ) ?? {
    schema: target.schema,
    name: target.name,
    kind: 'table',
    identity: '',
    rowEstimate: null,
    comment: null,
    createdAt: null,
    updatedAt: null,
  }
  openObject(object)
  const tab = queryState.tabs.find(item => item.id === objectTabId(object))
  if (tab?.kind !== 'object') return
  tab.presetFilters = target.filters
  tab.filterNonce = (tab.filterNonce ?? 0) + 1
}

async function copyObjectName(object: DatabaseObject): Promise<void> {
  await copyText(qualifiedName(object))
  toast.success(t('已复制限定名称'))
}

function showNameDialog(
  mode: NameActionMode,
  target?: string | DatabaseObject
): void {
  nameDialog.mode = mode
  nameDialog.targetDatabase = typeof target === 'string' ? target : ''
  nameDialog.targetObject = typeof target === 'object' ? target : null
  nameDialog.targetSavedQuery = null
  nameDialog.targetQueryTabId = ''
  nameDialog.queryDatabase = ''
  nameDialog.querySql = ''
  nameDialog.initialValue =
    mode === 'rename-database'
      ? String(target ?? '')
      : mode === 'rename-object' && typeof target === 'object'
        ? target.name
        : ''
  nameDialog.loading = false
  nameDialog.open = true
}

async function submitNameAction(name: string): Promise<void> {
  nameDialog.loading = true
  try {
    let successMessage = t('操作已完成')
    if (nameDialog.mode === 'save-query') {
      const tab = queryState.tabs.find(
        candidate =>
          candidate.kind === 'query' &&
          candidate.id === nameDialog.targetQueryTabId
      )
      if (!tab || tab.kind !== 'query')
        throw new Error(t('要保存的查询标签已关闭'))
      const saved = createSavedQuery(nameDialog.queryDatabase, name, tab.sql)
      tab.savedQueryId = saved.id
      tab.label = saved.name
      tab.icon = 'lucide:file-code-2'
      tab.database = saved.database
      persistQueries()
      successMessage = t('查询“{value0}”已保存', { value0: saved.name })
    } else if (nameDialog.mode === 'create-saved-query') {
      const saved = createSavedQuery(
        nameDialog.queryDatabase,
        name,
        nameDialog.querySql || 'SELECT 1;'
      )
      persistQueries()
      await openSavedQuery(saved)
      successMessage = t('查询“{value0}”已创建', { value0: saved.name })
    } else if (
      nameDialog.mode === 'rename-saved-query' &&
      nameDialog.targetSavedQuery
    ) {
      const saved = updateSavedQuery(nameDialog.targetSavedQuery.id, { name })
      if (!saved) throw new Error(t('查询不存在或已被删除'))
      for (const tab of queryState.tabs) {
        if (tab.kind === 'query' && tab.savedQueryId === saved.id)
          tab.label = saved.name
      }
      persistQueries()
      successMessage = t('查询已重命名为“{value0}”', { value0: saved.name })
    } else {
      if (!sessionId.value) throw new Error(t('数据库尚未连接'))
      if (nameDialog.mode === 'create-database') {
        await database.createDatabase(sessionId.value, name)
        successMessage = t('数据库“{value0}”已创建', { value0: name })
      } else if (nameDialog.mode === 'rename-database') {
        await database.renameDatabase(
          sessionId.value,
          nameDialog.targetDatabase,
          name
        )
        successMessage = t('数据库已重命名为“{value0}”', { value0: name })
      } else if (nameDialog.targetObject) {
        await database.renameObject(
          sessionId.value,
          nameDialog.targetObject,
          name
        )
        closeObjectTab(nameDialog.targetObject)
        successMessage = t('{value0}已重命名为“{value1}”', {
          value0: objectKindLabel(nameDialog.targetObject.kind),
          value1: name,
        })
      }
      await refreshAll()
    }
    toast.success(successMessage)
    nameDialog.open = false
  } catch (error) {
    toast.error({
      title: t('操作失败'),
      description: database.errorMessage(error),
    })
  } finally {
    nameDialog.loading = false
  }
}

function requestDeleteDatabase(name: string): void {
  deleteDialog.database = name
  deleteDialog.object = null
  deleteDialog.savedQuery = null
  deleteDialog.truncateTarget = null
  deleteDialog.open = true
}

function requestDeleteObject(object: DatabaseObject): void {
  deleteDialog.database = ''
  deleteDialog.object = object
  deleteDialog.savedQuery = null
  deleteDialog.truncateTarget = null
  deleteDialog.open = true
}

function openDatabaseDoc(object: DatabaseObject | null): void {
  state.docObject = object
  state.docOpen = true
}

function requestTruncateTable(object: DatabaseObject): void {
  deleteDialog.database = ''
  deleteDialog.object = null
  deleteDialog.savedQuery = null
  deleteDialog.truncateTarget = object
  deleteDialog.open = true
}

function requestDeleteSavedQuery(query: SavedDatabaseQuery): void {
  deleteDialog.database = ''
  deleteDialog.object = null
  deleteDialog.savedQuery = query
  deleteDialog.truncateTarget = null
  deleteDialog.open = true
}

async function confirmDelete(): Promise<void> {
  const truncateTarget = deleteDialog.truncateTarget
  if (truncateTarget) {
    deleteDialog.open = false
    deleteDialog.truncateTarget = null
    if (!sessionId.value) return
    try {
      await database.truncateTable(
        sessionId.value,
        truncateTarget.schema,
        truncateTarget.name
      )
      toast.success(
        t('表“{value0}”已清空，自增计数器已重置', {
          value0: truncateTarget.name,
        })
      )
      await refreshObjects()
    } catch (cause) {
      toast.error({
        title: t('清空表数据失败'),
        description: database.errorMessage(cause),
      })
    }
    return
  }
  const targetSavedQuery = deleteDialog.savedQuery
  if (targetSavedQuery) {
    removeSavedQuery(targetSavedQuery.id)
    for (const tab of queryState.tabs) {
      if (tab.kind !== 'query' || tab.savedQueryId !== targetSavedQuery.id)
        continue
      tab.savedQueryId = null
      tab.icon = 'lucide:square-terminal'
      tab.label = t('{value0}（草稿）', { value0: targetSavedQuery.name })
    }
    persistQueries()
    deleteDialog.open = false
    deleteDialog.savedQuery = null
    toast.success(
      t('已删除查询“{value0}”，打开的内容已保留为草稿', {
        value0: targetSavedQuery.name,
      })
    )
    return
  }
  if (!sessionId.value) return
  const targetObject = deleteDialog.object
  const targetDatabase = deleteDialog.database
  deleteDialog.open = false
  try {
    let successMessage = ''
    if (targetObject) {
      await database.dropObject(sessionId.value, targetObject)
      closeObjectTab(targetObject)
      successMessage = t('{value0}“{value1}”已删除', {
        value0: objectKindLabel(targetObject.kind),
        value1: targetObject.name,
      })
    } else {
      await database.dropDatabase(sessionId.value, targetDatabase)
      successMessage = t('数据库“{value0}”已删除', { value0: targetDatabase })
    }
    await refreshAll()
    toast.success(successMessage)
  } catch (error) {
    toast.error({
      title: t('删除失败'),
      description: database.errorMessage(error),
    })
  }
}

// 查询工具栏按所在屏的标签运行 SQL，分离内容通过显式 tabId 定位，避免焦点切屏后跑错草稿。
const sqlParamsPrompt = useSqlParamsPrompt()

async function runQuery(
  sqlOverride?: string,
  tabId = activeTab.value?.id ?? queryState.activeId
): Promise<void> {
  if (state.transferMode || state.preparingTransfer || state.preparingQuery)
    return
  const tab = queryState.tabs.find(tab => tab.id === tabId)
  if (tab?.kind !== 'query') return
  const sql = (
    sqlOverride ??
    editors.get(tabId)?.runnableSql() ??
    tab.sql
  ).trim()
  if (!connected.value || !sql || queryLoading.value) return
  // 含 :name / ? / $1 占位符时先填参数；取消即不执行。
  const bound = await sqlParamsPrompt.prepare(
    sql,
    databaseKind.value,
    props.connection?.id ?? ''
  )
  if (!bound || !connected.value || queryLoading.value) return
  const originalSessionId = sessionId.value
  state.preparingQuery = true
  state.runningQueryId = tabId
  try {
    if (tab.database && tab.database !== session.value?.database)
      await changeDatabase(tab.database, false, true)
    if (
      sessionId.value !== originalSessionId ||
      (tab.database && session.value?.database !== tab.database)
    )
      return
    let historyId = ''
    if (props.connection) {
      historyId = addQueryHistory({
        connectionId: props.connection.id,
        database: databaseName.value,
        sql,
      }).id
      historyEntries.value = listQueryHistory(props.connection.id)
    }
    // 重跑时保留上一次结果（界面置灰），完成后整体替换，避免结果区闪烁。
    const previous = state.queryResults[tabId]
    const maxRows = Number(queryRowLimit.value)
    await executeSql(
      bound.sql,
      [500, 1000, 5000, 10000, 50000].includes(maxRows) ? maxRows : 500,
      bound.params
    )
    const execution = queryExecution.value
    if (historyId && props.connection) {
      updateQueryHistory(historyId, {
        durationMs: execution?.elapsedMs,
        ok:
          !queryError.value && !execution?.statements.some(item => item.error),
        rowCount: execution?.statements.reduce(
          (sum, item) =>
            sum + (item.columns.length ? item.rows.length : item.rowsAffected),
          0
        ),
      })
      historyEntries.value = listQueryHistory(props.connection.id)
    }
    if (
      sessionId.value === originalSessionId &&
      queryState.tabs.some(tab => tab.id === tabId)
    )
      // 每次都整体替换该标签的结果，不需要为整份结果集建立深层代理。
      state.queryResults[tabId] = markRaw({
        execution: queryExecution.value,
        error: queryError.value,
        sql,
        history: pushQueryResult(previous?.history ?? [], {
          id: historyId || `${Date.now()}`,
          sql,
          executedAt: Date.now(),
          execution: queryExecution.value,
          error: queryError.value,
          pinned: false,
          evicted: false,
        }),
      })
  } finally {
    state.preparingQuery = false
    state.runningQueryId = ''
  }
}

/** 用上一次执行的 SQL 原样重跑，不受编辑器当前选区影响。 */
function retryQuery(tabId: string): void {
  const sql = state.queryResults[tabId]?.sql
  void runQuery(sql || undefined, tabId)
}

/** 固定/取消固定或关闭某次历史结果；关闭的是最新结果时回退到上一次。 */
function updateResultHistory(
  tabId: string,
  entryId: string,
  action: 'pin' | 'close'
): void {
  const current = state.queryResults[tabId]
  if (!current?.history) return
  const history =
    action === 'pin'
      ? current.history.map(entry =>
          entry.id === entryId ? { ...entry, pinned: !entry.pinned } : entry
        )
      : current.history.filter(entry => entry.id !== entryId)
  const latest = history.at(-1)
  const closedLatest = current.history.at(-1)?.id !== latest?.id
  state.queryResults[tabId] = markRaw({
    ...current,
    history,
    ...(closedLatest
      ? {
          execution: latest?.execution ?? null,
          error: latest?.error ?? '',
          sql: latest?.sql ?? '',
        }
      : {}),
  })
}

/**
 * 分析当前标签里某条语句的执行计划，结果挂在该标签下的 Plan 页签。
 * 语句含 :name / ? / $1 占位符时与执行一样先弹变量面板，按绑定参数分析；取消则不分析。
 */
async function explainQuery(sql: string, tabId: string): Promise<void> {
  if (!connected.value || !sessionId.value) return
  const kind = databaseKind.value
  const bound = await sqlParamsPrompt.prepare(
    sql,
    kind,
    props.connection?.id ?? ''
  )
  const currentSession = sessionId.value
  if (!bound || !connected.value || !currentSession) return
  state.queryPlans[tabId] = { plan: null, loading: true }
  try {
    const json = await database.explain(
      currentSession,
      bound.sql,
      bound.params.length ? bound.params : undefined
    )
    state.queryPlans[tabId] = {
      plan: parseExplainPlan(kind, json),
      loading: false,
      sql,
    }
  } catch (error) {
    delete state.queryPlans[tabId]
    toast.error({
      title: t('执行计划分析失败'),
      description: database.errorMessage(error),
    })
  }
}

/** 在所在查询工具栏打开连接历史，记录来源供选择时再次核对。 */
function showHistory(event: MouseEvent, tabId: string): void {
  if (historyMenu.open) {
    historyMenu.open = false
    return
  }
  if (props.connection)
    historyEntries.value = listQueryHistory(props.connection.id)
  historyTrigger.value = event.currentTarget as HTMLElement
  const rect = historyTrigger.value.getBoundingClientRect()
  historyMenu.x = rect.right
  historyMenu.y = rect.bottom + 5
  historyMenu.tabId = tabId
  historyMenu.source = queryHistoryContext(historyMenu.tabId)
  historyMenu.open = true
}

/** 选择历史项前复核工具栏来源，保留原打开查询与清空历史的业务入口。 */
function handleHistoryAction(id: string): void {
  if (
    !historyMenu.open ||
    historyMenu.source !== queryHistoryContext(historyMenu.tabId)
  ) {
    historyMenu.open = false
    return
  }
  if (id === 'clear') {
    clearQueryHistory(props.connection?.id)
    historyEntries.value = []
    return
  }
  const entry = historyEntries.value.find(
    candidate => `history:${candidate.id}` === id
  )
  if (entry) openQuery(entry.sql)
}

async function changeDatabase(
  value: string,
  preparing = false,
  fromQuery = false
): Promise<void> {
  if (state.transferMode || (state.preparingTransfer && !preparing)) return
  if (queryLoading.value || (state.preparingQuery && !fromQuery)) return
  if (!value) return
  if (
    value === browsedDatabase.value &&
    value === session.value?.database &&
    !objectsError.value
  )
    return
  // MySQL 对象使用完整库名访问，切库后继续保留标签和未提交改动。
  if (databaseKind.value === 'postgresql') {
    const dirty = designerTabs.value.some(tab => dirtyDesignerIds.has(tab.id))
    if (dirty) {
      toast.warning(t('请先保存或关闭表设计草稿再切换数据库'))
      return
    }
    if (dirtyObjectIds.size) {
      toast.warning(t('请先提交或放弃表数据改动再切换数据库'))
      return
    }
    for (const tab of [...queryState.tabs])
      if (tab.kind === 'object' || tab.kind === 'table-designer')
        closeTab(tab.id)
  }
  if (databaseKind.value === 'postgresql') state.overviewSchema = ''
  await switchDatabase(value)
}

async function openDatabaseTransfer(
  name: string,
  mode: DatabaseTransferMode
): Promise<void> {
  if (
    !connected.value ||
    !name ||
    state.preparingTransfer ||
    state.transferMode
  )
    return
  if (queryLoading.value) {
    toast.warning(t('请等待当前查询完成后再导入或导出数据库'))
    return
  }
  state.preparingTransfer = true
  const originalSessionId = sessionId.value
  try {
    await changeDatabase(name, true)
    // 切库失败或连接已重建时，不允许误用旧库继续操作。
    if (
      sessionId.value !== originalSessionId ||
      session.value?.database !== name
    )
      return
    state.transferMode = mode
  } finally {
    state.preparingTransfer = false
  }
}

function handleDatabaseTransferFinished(mode: DatabaseTransferMode): void {
  if (mode === 'import') void refreshAll()
}

watch(
  () => props.connection?.id,
  id => {
    historyEntries.value = id ? listQueryHistory(id) : []
  }
)

// 底部状态栏、结果面板开关与数据库快捷键（UX-1）
const statusSelection = provideDatabaseStatusSelection()
const objectTree = useTemplateRef<{ focusFilter: () => void }>('objectTree')
const resultsHidden = useStorage('miraihub:database-results-hidden', false)
const dbShortcuts = useSettingsStore().values
const runningQueryCount = computed(() =>
  queryLoading.value || state.preparingQuery ? 1 : 0
)
useEventListener(window, 'keydown', (event: KeyboardEvent) => {
  if (props.active === false || event.defaultPrevented || !props.connection)
    return
  if (matchesShortcut(event, dbShortcuts.shortcutDbNewQuery)) {
    event.preventDefault()
    if (connected.value) void newQueryForSchema()
  } else if (matchesShortcut(event, dbShortcuts.shortcutDbToggleResults)) {
    if (!activeQuery.value) return
    event.preventDefault()
    resultsHidden.value = !resultsHidden.value
  } else if (matchesShortcut(event, dbShortcuts.shortcutDbRefresh)) {
    event.preventDefault()
    if (connected.value) void refreshAll()
  } else if (matchesShortcut(event, dbShortcuts.shortcutDbFocusFilter)) {
    event.preventDefault()
    objectTree.value?.focusFilter()
  }
})

// 命令面板（UX-2）：激活且已连接时把对象、已保存查询与常用动作交给面板
registerDatabaseCommandSource(
  () => props.active !== false && !!props.connection && connected.value,
  () => {
    const ready = (): boolean => connected.value && !!sessionId.value
    const currentDatabase = (): string => session.value?.database ?? ''
    return {
      connectionId: props.connection!.id,
      connectionName: props.connection!.name,
      objects,
      savedQueries,
      openObject: object => openObject(object),
      designObject: openTableDesignerForObject,
      openSavedQuery: query => void openSavedQuery(query),
      actions: [
        {
          id: 'new-query',
          label: '新建查询',
          icon: 'lucide:file-plus',
          enabled: ready,
          run: () => void newQueryForSchema(),
        },
        {
          id: 'open-table',
          label: '打开表…',
          icon: 'lucide:table',
          run: 'pick-object',
        },
        {
          id: 'design-table',
          label: '设计表…',
          icon: 'lucide:pencil-ruler',
          run: 'pick-design',
        },
        {
          id: 'new-table',
          label: '新建表',
          icon: 'lucide:table-properties',
          enabled: ready,
          run: () =>
            openTableDesigner(state.overviewSchema || currentDatabase()),
        },
        {
          id: 'er-diagram',
          label: 'ER 图',
          icon: 'lucide:network',
          enabled: ready,
          run: () => (state.erOpen = true),
        },
        {
          id: 'export-database',
          label: '导出数据库',
          icon: 'lucide:download',
          enabled: () => ready() && !!currentDatabase(),
          run: () => void openDatabaseTransfer(currentDatabase(), 'export'),
        },
        {
          id: 'import-database',
          label: '导入数据库',
          icon: 'lucide:upload',
          enabled: () => ready() && !!currentDatabase(),
          run: () => void openDatabaseTransfer(currentDatabase(), 'import'),
        },
        {
          // 备份优先用 mysqldump/pg_dump，找不到时对话框内回退到内置导出
          id: 'backup-database',
          label: '备份数据库',
          icon: 'lucide:database-backup',
          enabled: ready,
          run: () => (state.backupOpen = true),
        },
        {
          id: 'session-monitor',
          label: '会话监控',
          icon: 'lucide:activity',
          enabled: () => ready() && databaseKind.value !== 'sqlite',
          run: () => (state.sessionMonitorOpen = true),
        },
        {
          id: 'user-manager',
          label: '用户与权限',
          icon: 'lucide:users',
          enabled: () => ready() && databaseKind.value !== 'sqlite',
          run: () => (state.userManagerOpen = true),
        },
        {
          id: 'schema-diff',
          label: '结构对比',
          icon: 'lucide:git-compare-arrows',
          enabled: ready,
          run: () => (state.schemaDiffOpen = true),
        },
        {
          id: 'data-dictionary',
          label: '数据字典',
          icon: 'lucide:book-text',
          enabled: ready,
          run: () => openDatabaseDoc(null),
        },
        {
          id: 'toggle-results',
          label: '显示/隐藏结果面板',
          icon: 'lucide:panel-bottom',
          run: () => (resultsHidden.value = !resultsHidden.value),
        },
        {
          id: 'refresh-tree',
          label: '刷新对象树',
          icon: 'lucide:refresh-cw',
          enabled: ready,
          run: () => void refreshAll(),
        },
        {
          id: 'disconnect',
          label: '断开连接',
          icon: 'lucide:unplug',
          run: () => void disconnect(),
        },
      ],
    }
  }
)
</script>

<template>
  <div
    v-if="!connection"
    class="pane flex-1 items-center justify-center"
  >
    <div class="flex flex-col items-center gap-3 text-center">
      <div
        class="border-line bg-card text-txt-3 grid size-14 place-items-center rounded-2xl border"
      >
        <AppIcon
          name="lucide:database"
          :size="26"
        />
      </div>
      <p class="text-txt-2 text-sm">{{ t('还没有打开数据库') }}</p>
      <p class="text-txt-4 max-w-70 text-xs">
        {{ t('从左侧选一个数据库连接，或新建一个') }}
      </p>
      <AppButton
        class="mt-1"
        @click="openConnectionWindow('database')"
        ><AppIcon
          name="lucide:plus"
          :size="13"
        /><span> {{ t('新建数据库连接') }} </span></AppButton
      >
    </div>
  </div>

  <div
    v-else
    ref="databaseContainer"
    data-database-layout
    class="relative flex min-h-0 min-w-0 flex-1"
  >
    <DatabaseGuardDialog />
    <!-- 可复用模板放在根元素内，让父级 v-show 能正确隐藏缓存的连接视图。 -->
    <DefineDatabaseStatus v-slot="{ tab, embedded }">
      <DatabaseStatusBar
        :session="session ?? null"
        :database="tab ? tabDatabase(tab) : browsedDatabase"
        :running-queries="runningQueryCount"
        :selection="embedded ? null : statusSelection"
        :embedded="embedded"
      />
    </DefineDatabaseStatus>
    <DefineDatabaseActions v-slot="{ tab }">
      <div
        class="scroll-none flex max-w-full min-w-0 items-center gap-1.5 overflow-x-auto"
        role="group"
        :aria-label="t('数据库工具栏')"
      >
        <template v-if="tab?.kind === 'query'">
          <IconButton
            :icon="queryLoading ? 'lucide:loader-circle' : 'lucide:play'"
            :size="12"
            :class="[
              'bg-accent-deep hover:bg-accent size-6 shrink-0 text-white hover:text-white',
              queryLoading && '[&_svg]:animate-spin',
            ]"
            :title="t('执行选中内容或全部 SQL（Ctrl+Enter）')"
            :disabled="
              !connected ||
              queryLoading ||
              state.preparingQuery ||
              !tab.sql.trim()
            "
            @click="runQuery(undefined, tab.id)"
          />
          <div class="w-32 shrink-0">
            <AppSelect
              icon="lucide:list-end"
              v-model="queryRowLimit"
              :label="t('查询返回行数上限')"
              :options="queryRowLimitOptions"
              :disabled="queryLoading"
              compact
              hide-label
            />
          </div>
          <IconButton
            icon="lucide:history"
            :size="13"
            class="shrink-0"
            :title="t('查询历史')"
            aria-haspopup="menu"
            :aria-expanded="historyMenu.open"
            @click="showHistory($event, tab.id)"
          />
          <IconButton
            icon="lucide:network"
            :size="13"
            class="shrink-0"
            :title="t('ER 图')"
            :disabled="!connected"
            @click="state.erOpen = true"
          />
          <IconButton
            icon="lucide:git-compare-arrows"
            :size="13"
            class="shrink-0"
            :title="t('结构对比')"
            :disabled="!connected"
            @click="state.schemaDiffOpen = true"
          />
          <IconButton
            icon="lucide:book-text"
            :size="13"
            class="shrink-0"
            :title="t('数据字典')"
            :disabled="!connected"
            @click="openDatabaseDoc(null)"
          />
          <IconButton
            icon="lucide:database-backup"
            :size="13"
            class="shrink-0"
            :title="t('备份与恢复')"
            :disabled="!connected"
            @click="state.backupOpen = true"
          />
          <IconButton
            v-if="databaseKind !== 'sqlite'"
            icon="lucide:activity"
            :size="13"
            class="shrink-0"
            :title="t('会话监控')"
            :disabled="!connected"
            @click="state.sessionMonitorOpen = true"
          />
          <IconButton
            v-if="databaseKind !== 'sqlite'"
            icon="lucide:users"
            :size="13"
            class="shrink-0"
            :title="t('用户与权限')"
            :disabled="!connected"
            @click="state.userManagerOpen = true"
          />
          <IconButton
            :icon="tab.savedQueryId ? 'lucide:cloud-check' : 'lucide:save'"
            :size="13"
            class="shrink-0"
            :title="
              tab.savedQueryId
                ? t('立即保存查询（Ctrl+S）')
                : t('保存到 Queries（Ctrl+S）')
            "
            @click="saveQueryTab(tab.id)"
          />
        </template>
        <AppButton
          v-if="queryLoading"
          variant="danger"
          size="sm"
          class="h-6 shrink-0"
          :title="t('取消当前查询')"
          @click="cancelQuery"
        >
          <AppIcon
            name="lucide:square"
            :size="10"
          />
          <span>{{ t('停止') }}</span>
        </AppButton>
        <div
          v-if="connected && databaseOptions.length"
          class="w-32 shrink-0"
        >
          <AppSelect
            icon="lucide:database"
            :model-value="
              tab?.kind === 'query' ? tab.database : browsedDatabase
            "
            :label="t('活动数据库')"
            :options="databaseOptions"
            :disabled="
              databasesLoading ||
              queryLoading ||
              state.preparingQuery ||
              preparingTransfer ||
              transferMode !== null
            "
            hide-label
            compact
            searchable
            @update:model-value="selectToolbarDatabase($event, tab)"
          />
        </div>
        <span
          class="bg-line-soft mx-0.5 h-4 w-px shrink-0"
          aria-hidden="true"
        />
        <IconButton
          :icon="connected ? 'lucide:unplug' : 'lucide:plug-zap'"
          :size="13"
          class="shrink-0"
          :title="connected ? t('断开连接') : t('重新连接')"
          :disabled="status === 'connecting'"
          @click="connected ? disconnect() : connect()"
        />
        <IconButton
          icon="lucide:bot"
          :size="14"
          class="shrink-0"
          :title="agentOpen ? t('关闭 AI Agent') : t('打开 AI Agent')"
          :aria-pressed="agentOpen"
          :class="agentOpen && 'text-accent'"
          @click="toggleAgent"
        />
      </div>
    </DefineDatabaseActions>

    <!-- 主区与 AI 各自拥有面板表面，分隔条所在的共享布局保持透明。 -->
    <div
      ref="agentContainer"
      class="flex min-h-0 min-w-0 flex-1"
    >
      <div
        v-show="!agentOpen || agentSplit"
        data-database-pane
        class="pane flex-1 flex-row"
      >
        <DatabaseObjectTree
          ref="objectTree"
          :key="sessionId"
          v-show="!browserHidden && (!agentOpen || agentSplit)"
          :style="sidebarStyle"
          :database-name="databaseName"
          :connection-name="connection?.name"
          :database-kind="databaseKind"
          :server-version="session?.serverVersion"
          :active-object-key="
            activeTab?.kind === 'object'
              ? databaseObjectKey(activeTab.object)
              : ''
          "
          :ready="connected && !databasesLoading"
          :active-database="overviewSchema"
          :current-database="session?.database"
          :database-names="databaseKind === 'postgresql' ? [] : databases"
          :objects="objects"
          :saved-queries="savedQueries"
          :selected-saved-query-id="selectedSavedQueryId"
          :columns-by-object="columnsByObject"
          :inspecting-keys="inspectingKeys"
          :loaded-databases="loadedDatabases"
          :loading-databases="loadingDatabases"
          :switching-disabled="
            !connected || queryLoading || state.preparingQuery
          "
          :loading="objectsLoading"
          :databases-loading="databasesLoading || status === 'connecting'"
          :preparing-transfer="preparingTransfer"
          :error="objectsError"
          @refresh="refreshAll"
          @inspect="inspectObject"
          @ask-agent="askAgentStructure"
          @open="openObject"
          @query="createObjectQuery"
          @copy="copyObjectName"
          @select-database="changeDatabase"
          @select-schema="selectSchema"
          @export-database="openDatabaseTransfer($event, 'export')"
          @import-database="openDatabaseTransfer($event, 'import')"
          @backup-database="state.backupOpen = true"
          @session-monitor="state.sessionMonitorOpen = true"
          @user-manager="state.userManagerOpen = true"
          @create-database="showNameDialog('create-database')"
          @create-object="createObjectTemplate"
          @new-query="newQueryForSchema"
          @create-saved-query="
            targetDatabase =>
              showQueryNameDialog('create-saved-query', targetDatabase)
          "
          @open-saved-query="openSavedQuery"
          @duplicate-saved-query="duplicateSavedQuery"
          @rename-saved-query="
            query =>
              showQueryNameDialog(
                'rename-saved-query',
                query.database,
                query.sql,
                query
              )
          "
          @remove-saved-query="requestDeleteSavedQuery"
          @rename-database="showNameDialog('rename-database', $event)"
          @remove-database="requestDeleteDatabase"
          @rename-object="showNameDialog('rename-object', $event)"
          @remove-object="requestDeleteObject"
          @design-object="openTableDesignerForObject"
          @truncate-object="requestTruncateTable"
          @test-data="state.testDataObject = $event"
          @document-object="openDatabaseDoc"
        />
        <AppResizeHandle
          v-show="!browserHidden && (!agentOpen || agentSplit)"
          v-model="sidebarWidth"
          pane-side="left"
          :min="sidebarMin"
          :max="sidebarMax"
          :label="t('调整数据库侧栏宽度')"
          overlay
        />

        <div
          class="database-main bg-panel flex min-h-0 min-w-0 flex-1 flex-col"
        >
          <div
            v-if="!connected"
            class="border-line-soft flex min-h-10 min-w-0 shrink-0 items-center justify-end border-b px-2.5 py-1"
          >
            <DatabaseActions />
          </div>

          <div
            v-if="preparingTransfer"
            class="border-line-soft bg-accent/5 text-txt-2 flex shrink-0 items-center gap-2 border-b px-3 py-2 text-[11px]"
            role="status"
            aria-live="polite"
          >
            <AppIcon
              name="lucide:loader-circle"
              :size="13"
              class="text-accent animate-spin"
            />
            {{ t('正在读取数据库结构…') }}
          </div>

          <!-- 连接中 / 失败 / 未连接 / 重连统一由连接状态页呈现 -->
          <DatabaseConnectionState
            v-if="!connected"
            v-model:password="password"
            :status="status"
            :needs-password="needsPassword"
            :error="connectionError"
            :error-kind="connectionErrorKind"
            :connection="connection"
            :active="active !== false"
            @connect="connect"
            @cancel="disconnect"
          />
          <DatabaseTabWorkspace
            v-else
            :active="displayedTabId"
            :tabs="queryState.tabs"
            :connection-id="connection?.id"
            :workspace-host-id="workspaceHostId"
          >
            <template #empty>
              <DatabaseTableOverview
                :objects="overviewObjects"
                :schema="overviewSchema"
                :database-kind="databaseKind"
                :read-only="session?.readOnly"
                :loading="objectsLoading"
                :error="objectsError"
                @new-query="newQueryForSchema(overviewSchema)"
                @new-table="openTableDesigner(overviewSchema)"
                @open="openObject"
                @inspect="inspectObject"
                @ask-agent="askAgentStructure"
                @query="createObjectQuery"
                @copy="copyObjectName"
                @rename-object="showNameDialog('rename-object', $event)"
                @remove-object="requestDeleteObject"
                @design-object="openTableDesignerForObject"
                @truncate-object="requestTruncateTable"
                @test-data="state.testDataObject = $event"
                @document-object="openDatabaseDoc"
                @refresh="refreshAll"
              >
                <template #connection-actions>
                  <DatabaseActions />
                </template>
              </DatabaseTableOverview>
              <DatabaseStatus />
            </template>
            <template #default="{ tab }">
              <div
                v-if="tab.kind === 'query'"
                class="border-line-soft flex min-h-10 min-w-0 shrink-0 items-center border-b px-2.5 py-1"
              >
                <DatabaseActions :tab="tab" />
              </div>
              <DatabaseQueryPane
                v-if="tab.kind === 'query'"
                :ref="editor => setEditor(tab.id, editor)"
                v-model="tab.sql"
                v-model:ratio="queryEditorRatio"
                :results-hidden="resultsHidden"
                :database-kind="databaseKind"
                :database-name="tab.database"
                :execution="state.queryResults[tab.id]?.execution ?? null"
                :error="state.queryResults[tab.id]?.error ?? ''"
                :history="state.queryResults[tab.id]?.history ?? []"
                :executed-sql="state.queryResults[tab.id]?.sql ?? ''"
                @cancel="cancelQuery"
                @retry="retryQuery(tab.id)"
                @toggle-pin="id => updateResultHistory(tab.id, id, 'pin')"
                @close-result="id => updateResultHistory(tab.id, id, 'close')"
                :loading="
                  state.runningQueryId === tab.id &&
                  (queryLoading || state.preparingQuery)
                "
                :suggestions="sqlSuggestions"
                :table-columns="sqlTableColumns"
                :plan="state.queryPlans[tab.id]?.plan ?? null"
                :plan-loading="state.queryPlans[tab.id]?.loading ?? false"
                :plan-sql="state.queryPlans[tab.id]?.sql ?? ''"
                @explain="sql => explainQuery(sql, tab.id)"
                @update:model-value="
                  value => {
                    if (tab.savedQueryId)
                      updateSavedQuery(tab.savedQueryId, { sql: value })
                  }
                "
                @run="sql => runQuery(sql, tab.id)"
                @save="saveQueryTab(tab.id)"
                @ask-agent="askAgent"
              >
                <template #status="{ embedded }">
                  <DatabaseStatus
                    :tab="tab"
                    :embedded="embedded"
                  />
                </template>
              </DatabaseQueryPane>
              <DatabaseTableView
                v-else-if="
                  tab.kind === 'object' &&
                  (tab.object.kind === 'table' || tab.object.kind === 'view')
                "
                :session-id="sessionId"
                :database-kind="databaseKind"
                :database-name="tabDatabase(tab)"
                :connection-id="connection?.id"
                :object="tab.object"
                :initial-panel="tab.panel"
                :panel-nonce="tab.panelNonce"
                :preset-filters="tab.presetFilters"
                :filter-nonce="tab.filterNonce"
                @open-related="openRelatedObject"
                @query="openQuery"
                @dirty="value => setObjectDirty(tab.id, value)"
              >
                <template #navigator>
                  <IconButton
                    icon="lucide:panel-left"
                    :title="browserHidden ? t('显示对象浏览器') : t('隐藏对象浏览器')"
                    :aria-expanded="!browserHidden"
                    @click="browserCollapsed = !browserCollapsed"
                  />
                </template>
                <template #toolbar>
                  <DatabaseActions :tab="tab" />
                </template>
                <template #status="{ embedded }">
                  <DatabaseStatus
                    :tab="tab"
                    :embedded="embedded"
                  />
                </template>
              </DatabaseTableView>
              <DatabaseRoutineView
                v-else-if="tab.kind === 'object'"
                :session-id="sessionId"
                :database-kind="databaseKind"
                :object="tab.object"
                @query="openQuery"
              >
                <template #toolbar>
                  <DatabaseActions :tab="tab" />
                </template>
              </DatabaseRoutineView>
              <DatabaseTableDesigner
                v-else-if="tab.kind === 'table-designer'"
                :session-id="sessionId"
                :database-kind="databaseKind"
                :schema="tab.schema"
                :objects="objects"
                :edit-table="tab.editTarget"
                @query="openQuery"
                @created="
                  (schema, name) => handleTableCreated(tab.id, schema, name)
                "
                @applied="
                  (schema, name) => handleTableApplied(tab.id, schema, name)
                "
                @dirty="value => setDesignerDirty(tab.id, value)"
              >
                <template #toolbar>
                  <DatabaseActions :tab="tab" />
                </template>
                <template #status>
                  <DatabaseStatus
                    :tab="tab"
                    embedded
                  />
                </template>
              </DatabaseTableDesigner>
              <DatabaseStatus
                v-if="
                  tab.kind === 'object' &&
                  tab.object.kind !== 'table' &&
                  tab.object.kind !== 'view'
                "
                :tab="tab"
              />
            </template>
          </DatabaseTabWorkspace>
        </div>
      </div>
      <AppSidePane
        :open="agentOpen"
        :width="agentSplit ? agentWidth + 10 : undefined"
      >
        <AppResizeHandle
          v-if="agentSplit"
          v-model="agentWidth"
          pane-side="right"
          :min="agentMin"
          :max="agentMax"
          :label="t('调整数据库 AI Agent 宽度')"
        />
        <AiAgentPanel
          :target="agentTarget"
          :context-request="contextRequest"
          :title="databaseName"
          :active="active !== false && agentOpen"
          :split="agentSplit"
          :style="agentSplit ? agentStyle : undefined"
          @split="toggleAgentSplit"
          @close="agentOpen = false"
          @context-consumed="agentState.contextRequest = null"
          @apply-sql="applyAgentSql"
        />
      </AppSidePane>
    </div>

    <AppContextMenu
      :open="historyMenu.open"
      :x="historyMenu.x"
      :y="historyMenu.y"
      :items="historyItems"
      :label="t('查询历史')"
      :trigger="historyTrigger"
      @close="historyMenu.open = false"
      @select="handleHistoryAction"
    />
    <DatabaseObjectNameDialog
      :open="nameDialog.open"
      :title="nameDialogTitle"
      :description="nameDialogDescription"
      :initial-value="nameDialog.initialValue"
      :confirm-label="nameDialogConfirmLabel"
      :loading="nameDialog.loading"
      @close="nameDialog.open = false"
      @submit="submitNameAction"
    />
    <ErDiagramView
      v-if="state.erOpen && sessionId"
      :session-id="sessionId"
      :database-name="databaseName"
      @close="state.erOpen = false"
      @open="
        table => {
          state.erOpen = false
          const object = objects.find(
            item => item.schema === table.schema && item.name === table.name
          )
          if (object) openObject(object)
        }
      "
    />
    <DatabaseSessionMonitor
      v-if="state.sessionMonitorOpen && sessionId"
      :session-id="sessionId"
      :connection-name="connection?.name ?? ''"
      @close="state.sessionMonitorOpen = false"
      @open-sql="
        sql => {
          state.sessionMonitorOpen = false
          addQueryTab(sql)
        }
      "
    />
    <DatabaseUserManager
      v-if="state.userManagerOpen && sessionId"
      :session-id="sessionId"
      :database-kind="databaseKind"
      :database-name="databaseName"
      :connection-name="connection?.name ?? ''"
      @close="state.userManagerOpen = false"
    />
    <DatabaseBackupDialog
      v-if="state.backupOpen && sessionId"
      :session-id="sessionId"
      :database-kind="databaseKind"
      :database-name="databaseName"
      :connection-id="connection?.id ?? ''"
      :connection-name="connection?.name ?? ''"
      @close="state.backupOpen = false"
      @export="
        () => {
          state.backupOpen = false
          void openDatabaseTransfer(databaseName, 'export')
        }
      "
    />
    <DatabaseSchemaDiffDialog
      v-if="state.schemaDiffOpen && sessionId"
      :session-id="sessionId"
      :database-kind="databaseKind"
      :database-name="databaseName"
      @close="state.schemaDiffOpen = false"
      @open-sql="
        (sql, target) => {
          state.schemaDiffOpen = false
          addQueryTab(sql, target)
        }
      "
    />
    <DatabaseTestDataDialog
      v-if="state.testDataObject && sessionId"
      :session-id="sessionId"
      :database-kind="databaseKind"
      :database-name="databaseName"
      :connection-name="connection?.name"
      :object="state.testDataObject"
      :read-only="session?.readOnly"
      :target="agentTarget"
      @close="state.testDataObject = null"
      @finished="refreshAll"
    />
    <DatabaseDocDialog
      v-if="state.docOpen && sessionId"
      :session-id="sessionId"
      :database-name="databaseName"
      :initial="state.docObject"
      :target="agentTarget"
      @close="state.docOpen = false"
    />
    <DatabaseTransferDialog
      :open="transferMode !== null"
      :mode="transferMode ?? 'export'"
      :connection="connection"
      :session-id="sessionId"
      :database-name="session?.database"
      @close="state.transferMode = null"
      @finished="handleDatabaseTransferFinished"
    />
    <AppConfirmDialog
      :open="!!queryTabActions.state.pendingIds.length"
      :title="t('关闭未保存的标签？')"
      :description="queryTabActions.description.value"
      :confirm-label="t('放弃草稿并关闭')"
      danger
      @close="queryTabActions.cancel"
      @confirm="queryTabActions.confirm"
    />
    <AppConfirmDialog
      :open="deleteDialog.open"
      :title="deleteTitle"
      :description="deleteDescription"
      :confirm-label="deleteDialog.savedQuery ? t('删除查询') : t('确认删除')"
      danger
      @close="deleteDialog.open = false"
      @confirm="confirmDelete"
    />
    <DatabaseQueryParamsDialog />
  </div>
</template>

<style scoped>
.query-workspace {
  display: grid;
  min-height: 0;
  flex: 1;
  overflow: hidden;
}
</style>
