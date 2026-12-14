<script setup lang="ts">
import { useI18n } from 'vue-i18n'

import {
  computed,
  nextTick,
  reactive,
  shallowRef,
  toRefs,
  useId,
  useTemplateRef,
  watch,
  watchEffect,
} from 'vue'
import AppButton from '@/components/ui/AppButton.vue'
import AppContextMenu from '@/components/ui/AppContextMenu.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import IconButton from '@/components/ui/IconButton.vue'
import SearchField from '@/components/ui/SearchField.vue'
import { databaseObjectKey } from '@/composables/useDatabaseSession'
import { DATABASE_CONNECTION_ICONS } from '@/constants/connection'
import type { ContextMenuItem } from '@/types/context-menu'
import type {
  DatabaseColumn,
  DatabaseKind,
  DatabaseObject,
  DatabaseObjectKind,
} from '@/types/database'
import type { SavedDatabaseQuery } from '@/types/database-query'
import { cn } from '@/utils/cn'
import { skinRuntime } from '@/utils/skin-state'
import DatabaseObjectCategory from '@/components/workspace/database/DatabaseObjectCategory.vue'
import DatabaseObjectContextMenu from '@/components/workspace/database/DatabaseObjectContextMenu.vue'
import DatabaseSavedQueryCategory from '@/components/workspace/database/DatabaseSavedQueryCategory.vue'
import DatabaseTreeCollapse from '@/components/workspace/database/DatabaseTreeCollapse.vue'

const { t } = useI18n()

const props = defineProps<{
  databaseName: string
  connectionName?: string
  databaseKind: DatabaseKind
  serverVersion?: string
  activeObjectKey?: string
  activeDatabase: string
  currentDatabase?: string
  databaseNames: readonly string[]
  objects: DatabaseObject[]
  savedQueries: readonly SavedDatabaseQuery[]
  selectedSavedQueryId: string
  columnsByObject: Record<string, DatabaseColumn[] | undefined>
  inspectingKeys: Set<string>
  loadedDatabases: ReadonlySet<string>
  loadingDatabases: ReadonlySet<string>
  switchingDisabled?: boolean
  loading: boolean
  databasesLoading?: boolean
  preparingTransfer?: boolean
  error: string
  ready?: boolean
}>()

const emit = defineEmits<{
  refresh: []
  inspect: [object: DatabaseObject]
  askAgent: [object: DatabaseObject]
  open: [object: DatabaseObject, panel?: 'data' | 'columns']
  query: [object: DatabaseObject]
  copy: [object: DatabaseObject]
  selectDatabase: [name: string]
  selectSchema: [name: string]
  createDatabase: []
  createObject: [schema: string, kind: DatabaseObjectKind]
  newQuery: [schema?: string]
  renameDatabase: [name: string]
  removeDatabase: [name: string]
  exportDatabase: [name: string]
  importDatabase: [name: string]
  backupDatabase: []
  sessionMonitor: []
  userManager: []
  renameObject: [object: DatabaseObject]
  removeObject: [object: DatabaseObject]
  designObject: [object: DatabaseObject]
  truncateObject: [object: DatabaseObject]
  testData: [object: DatabaseObject]
  documentObject: [object: DatabaseObject]
  createSavedQuery: [database: string]
  openSavedQuery: [query: SavedDatabaseQuery]
  renameSavedQuery: [query: SavedDatabaseQuery]
  removeSavedQuery: [query: SavedDatabaseQuery]
  duplicateSavedQuery: [query: SavedDatabaseQuery]
}>()

interface SchemaGroup {
  name: string
  queries: SavedDatabaseQuery[]
  tables: DatabaseObject[]
  views: DatabaseObject[]
  procedures: DatabaseObject[]
  functions: DatabaseObject[]
}

type ContextTarget =
  'root' | 'database' | 'category' | 'object' | 'query-category' | 'saved-query'

const expanded = reactive(new Set<string>())
// 响应式状态
const state = reactive({
  // 记录用户点开的待加载库，各库读完后独立展开。
  pendingSchemas: new Set<string>(),
  // 点击放大镜或使用快捷键时，在标题栏内展开筛选框。
  searchOpen: false,
  // 当前对象树的过滤词，收起输入框时一起清除。
  search: '',
})
const { pendingSchemas, searchOpen, search } = toRefs(state)
// 暮光主题将同一个筛选框固定在标题下方，保留快捷键和切换主题时的筛选条件。
const twilight = computed(() => skinRuntime.layout === 'twilight')
const filtering = computed(() => twilight.value && Boolean(state.search.trim()))
/** 标题展示实际连接版本和未筛选的库数。PostgreSQL 树节点是 schema，不作为数据库计数。 */
const navigatorSummary = computed(() => {
  const engine = DATABASE_CONNECTION_ICONS[props.databaseKind].label
  const version =
    props.serverVersion?.match(/\d+(?:\.\d+)+/)?.[0] || props.serverVersion
  const title = version ? `${engine} ${version}` : engine
  const count = props.databaseNames.length
  if (props.databaseKind === 'postgresql' || props.ready === false) return title
  return `${title} · ${t('database.navigatorCount', { count }, count)}`
})

/** 暮光默认只展开表分类，筛选时同时展开其他有匹配项的分类。 */
function expandCategory(schema: string, count: number): boolean {
  return count > 0 && (twilight.value ? filtering.value : schema === props.activeDatabase)
}
const inspectedKey = shallowRef('')
// 进入表或视图后高亮当前标签；不影响其他主题和原有的字段展开选择。
const selectedKey = computed(() =>
  twilight.value && props.activeObjectKey
    ? props.activeObjectKey
    : inspectedKey.value
)
const context = reactive({
  open: false,
  x: 0,
  y: 0,
  target: 'root' as ContextTarget,
  database: '',
  category: 'table' as DatabaseObjectKind,
  object: null as DatabaseObject | null,
  savedQuery: null as SavedDatabaseQuery | null,
})

function emptySchema(name: string): SchemaGroup {
  return {
    name,
    queries: [],
    tables: [],
    views: [],
    procedures: [],
    functions: [],
  }
}

// 按库名、对象信息、已加载列名和查询名称筛选树节点，避免 SQL 正文造成无关库误匹配。
const schemas = computed<SchemaGroup[]>(() => {
  if (props.ready === false) return []
  const term = state.search.trim().toLocaleLowerCase()
  const groups = new Map<string, SchemaGroup>()

  for (const name of props.databaseNames) {
    if (!term || name.toLocaleLowerCase().includes(term)) {
      groups.set(name, emptySchema(name))
    }
  }

  for (const object of props.objects) {
    const key = databaseObjectKey(object)
    const matchesColumn = (props.columnsByObject[key] ?? []).some(column =>
      column.name.toLocaleLowerCase().includes(term)
    )
    const searchable =
      `${object.schema}.${object.name} ${object.identity}`.toLocaleLowerCase()
    if (term && !searchable.includes(term) && !matchesColumn) continue

    const group = groups.get(object.schema) ?? emptySchema(object.schema)
    if (object.kind === 'view') group.views.push(object)
    else if (object.kind === 'procedure') group.procedures.push(object)
    else if (object.kind === 'function') group.functions.push(object)
    else group.tables.push(object)
    groups.set(object.schema, group)
  }

  for (const query of props.savedQueries) {
    // 已保存查询是本地数据，不能凭它在当前连接中虚构一个尚未读取或已删除的库。
    if (
      props.databaseKind === 'mysql' &&
      !props.databaseNames.includes(query.database)
    )
      continue
    const searchable = `${query.database}.${query.name}`.toLocaleLowerCase()
    if (term && !searchable.includes(term)) continue
    const group = groups.get(query.database) ?? emptySchema(query.database)
    group.queries.push(query)
    groups.set(query.database, group)
  }

  return [...groups.values()]
    .map(group => ({
      ...group,
      queries: [...group.queries].sort(
        (a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name)
      ),
      tables: [...group.tables].sort((a, b) => a.name.localeCompare(b.name)),
      views: [...group.views].sort((a, b) => a.name.localeCompare(b.name)),
      procedures: [...group.procedures].sort((a, b) =>
        a.name.localeCompare(b.name)
      ),
      functions: [...group.functions].sort((a, b) =>
        a.name.localeCompare(b.name)
      ),
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
})

function createObjectItems(schema: string): ContextMenuItem[] {
  return [
    {
      id: `create-table:${schema}`,
      label: t('新建表'),
      icon: 'lucide:table-2',
      iconTone: 'blue',
    },
    {
      id: `create-view:${schema}`,
      label: t('新建视图'),
      icon: 'lucide:eye',
      iconTone: 'violet',
    },
    {
      id: `create-procedure:${schema}`,
      label: t('新建存储过程'),
      icon: 'lucide:workflow',
      iconTone: 'violet',
    },
    {
      id: `create-function:${schema}`,
      label: t('新建函数'),
      icon: 'lucide:braces',
      iconTone: 'amber',
    },
  ]
}

const transferDatabase = computed(() =>
  props.databaseKind === 'postgresql'
    ? props.currentDatabase || props.activeDatabase
    : context.target === 'database'
      ? context.database
      : props.activeDatabase
)
const transferItems = computed<ContextMenuItem[]>(() => [
  {
    id: 'export-database',
    label:
      props.databaseKind === 'postgresql'
        ? t('导出当前数据库…')
        : t('导出数据库…'),
    icon: 'lucide:database-backup',
    iconTone: 'blue',
    separatorBefore: true,
    disabled:
      props.loading || props.preparingTransfer || !transferDatabase.value,
  },
  {
    id: 'import-database',
    label:
      props.databaseKind === 'postgresql'
        ? t('导入到当前数据库…')
        : t('导入数据库…'),
    icon: 'lucide:file-input',
    iconTone: 'blue',
    disabled:
      props.loading || props.preparingTransfer || !transferDatabase.value,
  },
])

const contextItems = computed<ContextMenuItem[]>(() => {
  if (context.target === 'root') {
    return [
      {
        id: 'create-database',
        label: t('新建数据库'),
        icon: 'lucide:database',
        iconTone: 'violet',
      },
      {
        id: 'new-query',
        label: t('新建查询'),
        icon: 'lucide:square-terminal',
        iconTone: 'blue',
      },
      {
        id: 'refresh',
        label: t('刷新数据库列表'),
        icon: 'lucide:rotate-cw',
        separatorBefore: true,
      },
      ...transferItems.value,
      {
        id: 'backup-database',
        label: t('备份与恢复…'),
        icon: 'lucide:archive-restore',
        iconTone: 'blue',
        disabled: props.loading,
      },
      // 运维入口：SQLite 没有服务器会话和账号体系
      ...(props.databaseKind === 'sqlite'
        ? []
        : [
            {
              id: 'session-monitor',
              label: t('会话监控'),
              icon: 'lucide:activity',
              separatorBefore: true,
            },
            {
              id: 'user-manager',
              label: t('用户与权限'),
              icon: 'lucide:users',
            },
          ]),
    ]
  }

  if (context.target === 'database') {
    if (props.databaseKind === 'postgresql') {
      return [
        {
          id: 'schema-label',
          label: 'Schema',
          icon: 'lucide:layers-3',
          disabled: true,
          groupLabel: context.database,
        },
        {
          id: 'new-query',
          label: t('新建查询'),
          icon: 'lucide:square-terminal',
          iconTone: 'blue',
        },
        {
          id: 'create-object',
          label: t('新建对象'),
          icon: 'lucide:plus',
          children: createObjectItems(context.database),
        },
        {
          id: 'refresh',
          label: t('刷新对象树'),
          icon: 'lucide:rotate-cw',
          separatorBefore: true,
        },
        ...transferItems.value,
      ]
    }
    const active = context.database === props.activeDatabase
    return [
      {
        id: 'activate-database',
        label: active ? t('当前数据库') : t('设为当前数据库'),
        icon: 'lucide:circle-check',
        checked: active,
        disabled: active,
        groupLabel: context.database,
      },
      {
        id: 'new-query',
        label: t('新建查询'),
        icon: 'lucide:square-terminal',
        iconTone: 'blue',
      },
      {
        id: 'create-object',
        label: t('新建对象'),
        icon: 'lucide:plus',
        children: createObjectItems(context.database),
      },
      ...transferItems.value,
      {
        id: 'rename-database',
        label:
          props.databaseKind === 'mysql'
            ? t('迁移/重命名数据库…')
            : t('重命名数据库…'),
        icon: 'lucide:pencil',
        separatorBefore: true,
      },
      { id: 'refresh', label: t('刷新'), icon: 'lucide:rotate-cw' },
      {
        id: 'remove-database',
        label: t('删除数据库…'),
        icon: 'lucide:trash-2',
        iconTone: 'danger',
        danger: true,
        separatorBefore: true,
      },
    ]
  }

  if (context.target === 'category') {
    return [
      {
        id: 'create-current-object',
        label: t('新建{value0}', { value0: kindLabel(context.category) }),
        icon: 'lucide:plus',
        iconTone: 'violet',
        groupLabel: `${context.database} / ${kindLabel(context.category)}`,
      },
      { id: 'new-query', label: t('新建查询'), icon: 'lucide:square-terminal' },
      {
        id: 'refresh',
        label: t('刷新对象树'),
        icon: 'lucide:rotate-cw',
        separatorBefore: true,
      },
    ]
  }

  if (context.target === 'query-category') {
    return [
      {
        id: 'create-saved-query',
        label: t('新建已保存查询'),
        icon: 'lucide:file-plus-2',
        iconTone: 'blue',
        groupLabel: `${context.database} / Queries`,
      },
      {
        id: 'new-query',
        label: t('新建临时查询'),
        icon: 'lucide:square-terminal',
      },
    ]
  }

  if (context.target === 'saved-query') {
    const query = context.savedQuery
    if (!query) return []
    return [
      {
        id: 'open-saved-query',
        label: t('打开查询'),
        icon: 'lucide:file-code-2',
        iconTone: 'blue',
        groupLabel: query.name,
      },
      {
        id: 'duplicate-saved-query',
        label: t('创建副本'),
        icon: 'lucide:copy-plus',
      },
      {
        id: 'rename-saved-query',
        label: t('重命名…'),
        icon: 'lucide:pencil',
        separatorBefore: true,
      },
      {
        id: 'remove-saved-query',
        label: t('删除查询…'),
        icon: 'lucide:trash-2',
        iconTone: 'danger',
        danger: true,
      },
    ]
  }

  return []
})

function kindLabel(kind: DatabaseObjectKind): string {
  if (kind === 'table') return t('表')
  if (kind === 'view') return t('视图')
  if (kind === 'procedure') return t('存储过程')
  return t('函数')
}

/** 获取库下面的对象分类加载状态，MySQL 分类只跟随对应库的请求。 */
function schemaLoading(name: string): boolean {
  if (props.databaseKind === 'mysql') return props.loadingDatabases.has(name)
  return (
    props.loading &&
    (props.databaseKind === 'postgresql' || name === props.activeDatabase)
  )
}

function schemaError(name: string): string {
  return props.databaseKind === 'postgresql' || name === props.activeDatabase
    ? props.error
    : ''
}

function toggle(key: string): void {
  if (expanded.has(key)) expanded.delete(key)
  else expanded.add(key)
}

/**
 * 点击数据库时先判断缓存；未加载的库在各自的箭头处展示进度。
 * 已缓存的库立即切换展开状态，正在加载的库可以重新选中。
 */
function selectSchema(name: string): void {
  if (props.preparingTransfer || props.switchingDisabled) return
  if (props.databaseKind === 'mysql' && !props.loadedDatabases.has(name)) {
    state.pendingSchemas.add(name)
    emit('selectSchema', name)
    return
  }
  toggle(`schema:${name}`)
  emit('selectSchema', name)
}

// 每个点开的库读完后独立展开，读取失败时清除该行的等待状态以便重试。
watchEffect(() => {
  for (const name of state.pendingSchemas) {
    if (props.loadingDatabases.has(name)) continue
    if (props.loadedDatabases.has(name)) expanded.add(`schema:${name}`)
    state.pendingSchemas.delete(name)
  }
})

/** 选中对象时记录预览目标，表与视图继续按需加载字段。 */
function selectObject(object: DatabaseObject): void {
  inspectedKey.value = databaseObjectKey(object)
  if (object.kind === 'table' || object.kind === 'view') emit('inspect', object)
}

/** 打开对象树菜单并保留其所对应的对象。 */
function showContext(
  event: MouseEvent,
  target: ContextTarget,
  options: {
    database?: string
    category?: DatabaseObjectKind
    object?: DatabaseObject
    savedQuery?: SavedDatabaseQuery
  } = {}
): void {
  context.x = event.clientX
  context.y = event.clientY
  context.target = target
  context.database = options.database ?? ''
  context.category = options.category ?? 'table'
  context.object = options.object ?? null
  context.savedQuery = options.savedQuery ?? null
  if (options.object) inspectedKey.value = databaseObjectKey(options.object)
  context.open = true
}

const treeRef = useTemplateRef<HTMLElement>('tree')
const searchId = useId()
const searchButton =
  useTemplateRef<InstanceType<typeof IconButton>>('searchButton')
const searchRef =
  useTemplateRef<InstanceType<typeof SearchField>>('searchField')
/** 类型首字母跳转：短时间内连续输入的字符拼成前缀。 */
const typeahead = { text: '', at: 0 }

/** 当前可见的树节点（排除正在收起过渡中的分组），按 DOM 顺序。 */
function treeItems(): HTMLElement[] {
  const root = treeRef.value
  if (!root || typeof root.querySelectorAll !== 'function') return []
  return [...root.querySelectorAll<HTMLElement>('[role="treeitem"]')].filter(
    item => !item.closest('[data-tree-collapsed]') && !item.matches(':disabled')
  )
}

/** 漫游 tabindex：整棵树只有一个可 Tab 进入的节点。 */
function focusItem(item: HTMLElement | undefined): void {
  if (!item) return
  const focusable = treeRef.value?.querySelectorAll?.<HTMLElement>(
    '[role="treeitem"][tabindex="0"]'
  )
  for (const other of focusable ?? []) if (other !== item) other.tabIndex = -1
  item.tabIndex = 0
  item.focus({ preventScroll: true })
  item.scrollIntoView({ block: 'nearest' })
}

function onTreeFocusin(event: FocusEvent): void {
  const item = (event.target as HTMLElement).closest<HTMLElement>(
    '[role="treeitem"]'
  )
  if (item && item.tabIndex !== 0) focusItem(item)
}

// 列表变化后保证至少有一个节点可被 Tab 聚焦。
watch(
  schemas,
  async () => {
    await nextTick()
    const items = treeItems()
    if (items.length && !items.some(item => item.tabIndex === 0))
      items[0]!.tabIndex = 0
  },
  { immediate: true, flush: 'post' }
)

function itemLevel(item: HTMLElement): number {
  return Number(item.getAttribute('aria-level') ?? 1)
}

function parentItem(
  items: HTMLElement[],
  index: number
): HTMLElement | undefined {
  const level = itemLevel(items[index]!)
  for (let i = index - 1; i >= 0; i--)
    if (itemLevel(items[i]!) < level) return items[i]
  return undefined
}

function typeaheadTarget(
  items: HTMLElement[],
  index: number,
  key: string
): HTMLElement | undefined {
  const now = Date.now()
  typeahead.text =
    (now - typeahead.at < 700 ? typeahead.text : '') + key.toLocaleLowerCase()
  typeahead.at = now
  // 重复按同一字符时在同首字母的节点间循环。
  const repeated = [...typeahead.text].every(
    char => char === typeahead.text[0]
  )
  const prefix = repeated ? typeahead.text[0]! : typeahead.text
  const start = repeated || index < 0 ? index + 1 : index
  return [...items.slice(start), ...items.slice(0, start)].find(item =>
    (item.dataset.treeLabel ?? '').toLocaleLowerCase().startsWith(prefix)
  )
}

/**
 * 对象树键盘导航（WAI-ARIA Tree View）：节点自身处理展开/打开/重命名/删除并
 * preventDefault，这里只处理未被消费的移动类按键。
 */
function onTreeKeydown(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey)
    return
  const items = treeItems()
  const current = (event.target as HTMLElement).closest<HTMLElement>(
    '[role="treeitem"]'
  )
  const index = current ? items.indexOf(current) : -1
  let next: HTMLElement | undefined
  if (event.key === 'ArrowDown')
    next = items[Math.min(index + 1, items.length - 1)]
  else if (event.key === 'ArrowUp') next = items[Math.max(index - 1, 0)]
  else if (event.key === 'Home') next = items[0]
  else if (event.key === 'End') next = items.at(-1)
  else if (event.key === 'ArrowRight') {
    // 已展开时进入第一个子节点；叶子节点不动。
    const child = items[index + 1]
    if (
      current?.getAttribute('aria-expanded') === 'true' &&
      child &&
      itemLevel(child) > itemLevel(current)
    )
      next = child
  } else if (event.key === 'ArrowLeft') {
    if (index >= 0) next = parentItem(items, index)
  } else if (event.key.length === 1 && event.key.trim()) {
    next = typeaheadTarget(items, index, event.key)
    if (!next) return
  } else return
  event.preventDefault()
  focusItem(next)
}

function schemaKeydown(event: KeyboardEvent, name: string): void {
  if (event.altKey || event.ctrlKey || event.metaKey) return
  const open = expanded.has(`schema:${name}`)
  const editable = props.databaseKind !== 'postgresql'
  if (event.key === 'ArrowRight' && !open) selectSchema(name)
  else if (event.key === 'ArrowLeft' && open) expanded.delete(`schema:${name}`)
  else if (event.key === 'F2' && editable) emit('renameDatabase', name)
  else if (event.key === 'Delete' && editable) emit('removeDatabase', name)
  else return
  event.preventDefault()
}

/** 从工具栏或数据库快捷键展开对象搜索，并聚焦输入框。 */
async function focusFilter(): Promise<void> {
  state.searchOpen = true
  await nextTick()
  searchRef.value?.focus()
}

/** 清除筛选后保留暮光搜索框焦点，其他布局将焦点还给放大镜。 */
async function closeFilter(): Promise<void> {
  state.search = ''
  state.searchOpen = false
  await nextTick()
  if (twilight.value) searchRef.value?.focus()
  else searchButton.value?.$el.focus()
}

defineExpose({ focusFilter })

function handleContextAction(id: string): void {
  const savedQuery = context.savedQuery
  if (id === 'create-database') emit('createDatabase')
  else if (id === 'activate-database' && context.database)
    emit('selectDatabase', context.database)
  else if (id === 'new-query') emit('newQuery', context.database || undefined)
  else if (id === 'export-database')
    emit('exportDatabase', transferDatabase.value)
  else if (id === 'import-database')
    emit('importDatabase', transferDatabase.value)
  else if (id === 'backup-database') emit('backupDatabase')
  else if (id === 'session-monitor') emit('sessionMonitor')
  else if (id === 'user-manager') emit('userManager')
  else if (id === 'create-saved-query')
    emit('createSavedQuery', context.database)
  else if (id === 'open-saved-query' && savedQuery)
    emit('openSavedQuery', savedQuery)
  else if (id === 'duplicate-saved-query' && savedQuery)
    emit('duplicateSavedQuery', savedQuery)
  else if (id === 'rename-saved-query' && savedQuery)
    emit('renameSavedQuery', savedQuery)
  else if (id === 'remove-saved-query' && savedQuery)
    emit('removeSavedQuery', savedQuery)
  else if (id === 'create-current-object')
    emit('createObject', context.database, context.category)
  else if (id.startsWith('create-')) {
    const separator = id.indexOf(':')
    if (separator > 0)
      emit(
        'createObject',
        id.slice(separator + 1),
        id.slice(7, separator) as DatabaseObjectKind
      )
  } else if (id === 'rename-database') emit('renameDatabase', context.database)
  else if (id === 'remove-database') emit('removeDatabase', context.database)
  else if (id === 'refresh') emit('refresh')
}
</script>

<template>
  <nav
    class="database-tree border-line-soft bg-panel flex min-h-0 min-w-0 shrink-0 flex-col overflow-hidden border-r"
    :aria-label="t('数据库对象')"
    @contextmenu.prevent="showContext($event, 'root')"
  >
    <div
      class="database-tree-toolbar border-line-soft flex h-10 shrink-0 items-center gap-1 border-b px-2"
    >
      <!-- 暮光将筛选框固定在数据库信息下方，保留原来的快捷键入口。 -->
      <SearchField
        v-if="searchOpen || twilight"
        :id="searchId"
        ref="searchField"
        v-model="search"
        class="field-inline min-w-0 flex-1"
        icon="lucide:search"
        :placeholder="
          twilight ? t('筛选表…') : t('搜索查询、表、视图或存储过程')
        "
        @update:model-value="searchOpen = !twilight || Boolean($event)"
        @keydown.esc.stop.prevent="closeFilter"
      />
      <!-- 清除筛选并返回完整对象树。 -->
      <IconButton
        v-if="twilight && search"
        class="database-tree-clear"
        icon="lucide:x"
        :size="9"
        :title="t('清除筛选')"
        @click.stop="closeFilter"
      />
      <template v-if="!searchOpen || twilight">
        <AppIcon
          name="lucide:database"
          :size="14"
          class="database-tree-icon text-pink ml-1"
        />
        <span
          class="database-tree-title text-txt-2 min-w-0 flex-1 truncate px-1 text-xs"
          :title="twilight && connectionName ? connectionName : databaseName"
        >
          {{ twilight && connectionName ? connectionName : databaseName }}
          <span
            v-if="twilight"
            class="text-txt-3 block truncate text-[10.5px] font-normal"
            :title="navigatorSummary"
          >
            {{ navigatorSummary }}
          </span>
        </span>
      </template>
      <IconButton
        v-if="!twilight"
        ref="searchButton"
        :icon="searchOpen ? 'lucide:x' : 'lucide:search'"
        :size="13"
        :title="searchOpen ? t('取消搜索') : t('搜索查询、表、视图或存储过程')"
        :aria-expanded="searchOpen"
        :aria-controls="searchOpen ? searchId : undefined"
        @click.stop="searchOpen ? closeFilter() : focusFilter()"
      />
      <template v-if="!searchOpen || twilight">
        <!-- 暮光在空白筛选框右侧提供新建查询入口，输入筛选词后让位给清除按钮。 -->
        <IconButton
          v-if="!twilight || !search"
          class="database-tree-query"
          icon="lucide:square-terminal"
          :size="13"
          :title="t('在当前数据库中新建查询')"
          @click.stop="emit('newQuery', activeDatabase || undefined)"
        />
        <IconButton
          class="database-tree-create"
          icon="lucide:plus"
          :size="twilight ? 14 : 13"
          :title="t('新建数据库')"
          @click.stop="emit('createDatabase')"
        />
        <IconButton
          :icon="twilight ? 'lucide:refresh-cw' : 'lucide:rotate-cw'"
          :size="13"
          :title="t('刷新对象树')"
          :disabled="loading || databasesLoading || preparingTransfer"
          @click.stop="emit('refresh')"
        />
      </template>
    </div>

    <div
      ref="tree"
      class="scroll-thin flex-1 overflow-y-auto p-1.5"
      role="tree"
      :aria-label="t('数据库对象')"
      @keydown="onTreeKeydown"
      @focusin="onTreeFocusin"
    >
      <div
        v-if="(loading || databasesLoading) && !schemas.length"
        class="space-y-3 px-2 py-3 motion-safe:animate-pulse"
        role="status"
        :aria-label="t('正在读取数据库结构…')"
      >
        <div
          v-for="width in ['w-3/4', 'w-1/2', 'w-2/3']"
          :key="width"
          :class="cn('bg-txt-4/15 h-3 rounded-sm', width)"
          aria-hidden="true"
        />
      </div>
      <div
        v-else-if="error && !objects.length"
        class="text-txt-4 px-2 py-3 text-[11px] leading-5"
      >
        {{ t('对象列表加载失败，请刷新重试') }}
      </div>
      <div
        v-else-if="
          ready !== false && !loading && !databasesLoading && !schemas.length
        "
        class="text-txt-4 px-2 py-3 text-[11px]"
      >
        {{ t('当前连接中没有可显示的数据库对象') }}
      </div>

      <template
        v-for="schema in schemas"
        :key="schema.name"
      >
        <AppButton
          variant="bare"
          :class="
            cn(
              'nav-item h-7 w-full gap-1.5 text-xs',
              schema.name === activeDatabase && 'text-txt'
            )
          "
          role="treeitem"
          tabindex="-1"
          aria-level="1"
          :aria-expanded="expanded.has(`schema:${schema.name}`)"
          :aria-selected="schema.name === activeDatabase"
          :data-tree-key="`schema:${schema.name}`"
          :data-tree-label="schema.name"
          :disabled="preparingTransfer || switchingDisabled"
          :aria-busy="pendingSchemas.has(schema.name)"
          @click.stop="selectSchema(schema.name)"
          @keydown="schemaKeydown($event, schema.name)"
          @contextmenu.prevent.stop="
            showContext($event, 'database', { database: schema.name })
          "
        >
          <AppIcon
            :name="
              pendingSchemas.has(schema.name)
                ? 'lucide:loader-circle'
                : 'lucide:chevron-right'
            "
            :size="12"
            :class="
              cn(
                'text-txt-4 motion-safe:transition-transform',
                pendingSchemas.has(schema.name) &&
                  'text-accent animate-spin',
                expanded.has(`schema:${schema.name}`) && 'rotate-90'
              )
            "
          />
          <AppIcon
            :name="twilight ? 'lucide:database' : 'lucide:layers-3'"
            :size="13"
            class="text-txt-3"
          />
          <span class="min-w-0 flex-1 truncate text-left">{{
            schema.name
          }}</span>
          <span
            v-if="
              !twilight &&
              databaseKind === 'mysql' &&
              schema.name === activeDatabase
            "
            class="bg-accent size-1.5 shrink-0 rounded-full shadow-[0_0_7px_var(--color-accent)]"
            :title="t('当前数据库')"
          />
        </AppButton>

        <DatabaseTreeCollapse :open="expanded.has(`schema:${schema.name}`)">
          <DatabaseObjectCategory
            v-if="!filtering || schema.tables.length"
            :schema="schema.name"
            kind="table"
            :label="t('Tables')"
            icon="lucide:table-2"
            icon-class="text-blue"
            :objects="schema.tables"
            :loading="schemaLoading(schema.name)"
            :error="schemaError(schema.name)"
            :selected-key="selectedKey"
            :columns-by-object="columnsByObject"
            :inspecting-keys="inspectingKeys"
            :default-expanded="
              twilight
                ? schema.tables.length > 0
                : databaseKind === 'mysql' || schema.name === activeDatabase
            "
            @select-category="emit('selectSchema', schema.name)"
            @select="selectObject"
            @open="emit('open', $event)"
            @rename="emit('renameObject', $event)"
            @remove="emit('removeObject', $event)"
            @context="
              (event, object) =>
                showContext(event, 'object', {
                  database: object.schema,
                  object,
                })
            "
            @category-context="
              (event, database, category) =>
                showContext(event, 'category', { database, category })
            "
          />
          <DatabaseSavedQueryCategory
            v-if="!filtering || schema.queries.length"
            :database="schema.name"
            :queries="schema.queries"
            :selected-id="selectedSavedQueryId"
            :default-expanded="
              expandCategory(schema.name, schema.queries.length)
            "
            @create="emit('createSavedQuery', $event)"
            @open="emit('openSavedQuery', $event)"
            @rename="emit('renameSavedQuery', $event)"
            @remove="emit('removeSavedQuery', $event)"
            @context="
              (event, query) =>
                showContext(event, 'saved-query', {
                  database: query.database,
                  savedQuery: query,
                })
            "
            @category-context="
              (event, database) =>
                showContext(event, 'query-category', { database })
            "
          />
          <DatabaseObjectCategory
            v-if="!filtering || schema.views.length"
            :schema="schema.name"
            kind="view"
            :label="t('Views')"
            icon="lucide:eye"
            icon-class="text-accent"
            :objects="schema.views"
            :loading="schemaLoading(schema.name)"
            :error="schemaError(schema.name)"
            :selected-key="selectedKey"
            :columns-by-object="columnsByObject"
            :inspecting-keys="inspectingKeys"
            :default-expanded="expandCategory(schema.name, schema.views.length)"
            @select="selectObject"
            @open="emit('open', $event)"
            @rename="emit('renameObject', $event)"
            @remove="emit('removeObject', $event)"
            @context="
              (event, object) =>
                showContext(event, 'object', {
                  database: object.schema,
                  object,
                })
            "
            @category-context="
              (event, database, category) =>
                showContext(event, 'category', { database, category })
            "
          />
          <DatabaseObjectCategory
            v-if="!filtering || schema.procedures.length"
            :schema="schema.name"
            kind="procedure"
            :label="t('Stored Procedures')"
            icon="lucide:workflow"
            icon-class="text-violet"
            :objects="schema.procedures"
            :loading="schemaLoading(schema.name)"
            :error="schemaError(schema.name)"
            :selected-key="selectedKey"
            :columns-by-object="columnsByObject"
            :inspecting-keys="inspectingKeys"
            :default-expanded="
              expandCategory(schema.name, schema.procedures.length)
            "
            @select="selectObject"
            @open="emit('open', $event)"
            @rename="emit('renameObject', $event)"
            @remove="emit('removeObject', $event)"
            @context="
              (event, object) =>
                showContext(event, 'object', {
                  database: object.schema,
                  object,
                })
            "
            @category-context="
              (event, database, category) =>
                showContext(event, 'category', { database, category })
            "
          />
          <DatabaseObjectCategory
            v-if="!filtering || schema.functions.length"
            :schema="schema.name"
            kind="function"
            :label="t('Functions')"
            icon="lucide:braces"
            icon-class="text-amber"
            :objects="schema.functions"
            :loading="schemaLoading(schema.name)"
            :error="schemaError(schema.name)"
            :selected-key="selectedKey"
            :columns-by-object="columnsByObject"
            :inspecting-keys="inspectingKeys"
            :default-expanded="
              expandCategory(schema.name, schema.functions.length)
            "
            @select="selectObject"
            @open="emit('open', $event)"
            @rename="emit('renameObject', $event)"
            @remove="emit('removeObject', $event)"
            @context="
              (event, object) =>
                showContext(event, 'object', {
                  database: object.schema,
                  object,
                })
            "
            @category-context="
              (event, database, category) =>
                showContext(event, 'category', { database, category })
            "
          />
        </DatabaseTreeCollapse>
      </template>
    </div>

    <DatabaseObjectContextMenu
      v-if="context.target === 'object'"
      :open="context.open"
      :x="context.x"
      :y="context.y"
      :object="context.object"
      @close="context.open = false"
      @open="(object, panel) => emit('open', object, panel)"
      @inspect="emit('inspect', $event)"
      @ask-agent="emit('askAgent', $event)"
      @query="emit('query', $event)"
      @copy="emit('copy', $event)"
      @rename="emit('renameObject', $event)"
      @remove="emit('removeObject', $event)"
      @design="emit('designObject', $event)"
      @truncate="emit('truncateObject', $event)"
      @test-data="emit('testData', $event)"
      @document="emit('documentObject', $event)"
      @refresh="emit('refresh')"
    />
    <AppContextMenu
      v-else
      :open="context.open"
      :x="context.x"
      :y="context.y"
      :items="contextItems"
      :label="t('数据库对象操作')"
      @close="context.open = false"
      @select="handleContextAction"
    />
  </nav>
</template>
