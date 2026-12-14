<script setup lang="ts">
import { useI18n } from 'vue-i18n'

import {
  computed,
  onBeforeUnmount,
  onMounted,
  reactive,
  nextTick,
  shallowRef,
  useTemplateRef,
  watch,
} from 'vue'
import { useResizeObserver, useStorage, useTimeoutFn } from '@vueuse/core'
import * as columnTagsApi from '@/api/column-tags'
import * as database from '@/api/database'
import DdlCode from '@/components/workspace/database/ddl-code.vue'
import TwilightTableMetadata from './TwilightTableMetadata.vue'
import AppButton from '@/components/ui/AppButton.vue'
import AppColumnResizeHandle from '@/components/ui/AppColumnResizeHandle.vue'
import AppConfirmDialog from '@/components/ui/AppConfirmDialog.vue'
import AppContextMenu from '@/components/ui/AppContextMenu.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppInput from '@/components/ui/AppInput.vue'
import AppSegmentGroup from '@/components/ui/AppSegmentGroup.vue'
import AppSelect from '@/components/ui/AppSelect.vue'
import AppTextarea from '@/components/ui/AppTextarea.vue'
import IconButton from '@/components/ui/IconButton.vue'
import {
  columnTagsMessage,
  SAMPLE_VALUE_LIMIT,
  SAMPLE_VALUE_MAX_LENGTH,
  startColumnTagsReceiver,
  tagsVisible,
  toggleTagsVisible,
  useDatabaseColumnTags,
} from '@/composables/useDatabaseColumnTags'
import { useDatabaseColumnWidths } from '@/composables/useDatabaseColumnWidths'
import {
  columnTypeParametersVisible,
  toggleColumnTypeParameters,
} from '@/composables/useDatabaseColumnTypes'
import { databaseColumnTypeLabels } from '@/utils/database-column-types'
import { toast } from '@/composables/useToast'
import type { ContextMenuItem } from '@/types/context-menu'
import type {
  CellValue,
  ColumnTagConfig,
  DatabaseObject,
  DatabaseForeignKey,
  DatabaseKind,
  DatabaseReferencingKey,
  DatabaseRowPage,
  DatabaseTableDetail,
  MutationRequest,
  RowFilter,
  RowFilterOperator,
  RowMutation,
  RowSort,
} from '@/types/database'
import { copyText as copyClipboardText } from '@/utils/clipboard'
import { cn } from '@/utils/cn'
import { isJsonType, validateDatabaseJson } from '@/utils/database-value'
import { skinRuntime } from '@/utils/skin-state'
import { IS_TAURI } from '@/utils/window'
import DatabaseColumnTagDialog from '@/components/workspace/database/DatabaseColumnTagDialog.vue'
import DatabaseDataRow from '@/components/workspace/database/DatabaseDataRow.vue'
import DatabaseGridContextMenu from '@/components/workspace/database/DatabaseGridContextMenu.vue'
import DatabaseValueViewer from '@/components/workspace/database/DatabaseValueViewer.vue'
import {
  formatGridNumber,
  useGridDensity,
  useGridSelection,
} from '@/composables/useGridSelection'
import {
  toStatusSelection,
  usePublishDatabaseSelection,
} from '@/composables/useDatabaseStatusBar'
import {
  formatGridSelection,
  isBinaryValue,
  isNumericType,
  type GridCopyFormat,
  type GridRange,
} from '@/utils/database-grid'
import DatabaseValueInput from '@/components/workspace/database/database-value-input.vue'
import DatabaseExportMenu from '@/components/workspace/database/DatabaseExportMenu.vue'
import DatabasePageJump from '@/components/workspace/database/database-page-jump.vue'
import type {
  DatabaseExportData,
  DatabaseExportLoader,
} from '@/types/database-export'

const { t } = useI18n()
const twilight = computed(() => skinRuntime.layout === 'twilight')
const toolbarExpanded = shallowRef(false)
const sqlVisible = shallowRef(false)

type DetailPanel =
  'definition' | 'data' | 'columns' | 'indexes' | 'relations' | 'ddl'

const props = defineProps<{
  sessionId: string
  databaseKind?: DatabaseKind
  databaseName?: string
  connectionId?: string
  object: DatabaseObject
  initialPanel?: 'data' | 'columns'
  panelNonce?: number
  /** 外键跳转带来的筛选条件；filterNonce 变化时替换当前筛选。 */
  presetFilters?: RowFilter[]
  filterNonce?: number
}>()

const emit = defineEmits<{
  query: [sql: string]
  /** 是否有未提交的单元格修改、删除标记或新增行，供标签页显示圆点和关闭确认。 */
  dirty: [dirty: boolean]
  /** 外键跳转：打开目标表并筛选到相关记录。 */
  openRelated: [target: { schema: string; name: string; filters: RowFilter[] }]
}>()

/**
 * 当前页数据整体替换、不做深层响应：几百行 × 几十列的单元格不必逐个包 Proxy，
 * 翻页时也只触发一次更新。修改一律走 edits / deletedRows，不直接改 rows。
 */
const page = shallowRef<DatabaseRowPage | null>(null)
type PageQuery = ReturnType<typeof currentPageQuery>
/** 已显示的行与其查询条件必须一起更新；重试单独保留失败时的目标。 */
const displayedQuery = shallowRef<PageQuery | null>(null)
let failedQuery: PageQuery | undefined

const state = reactive({
  detail: null as DatabaseTableDetail | null,
  loading: false,
  pageLoading: false,
  countLoading: false,
  mutationLoading: false,
  error: '',
  activePanel: 'data' as DetailPanel,
  offset: 0,
  pageSize: '100',
  sort: null as RowSort | null,
  filters: [] as RowFilter[],
  /** 条件之间用 OR 连接；默认 AND。 */
  matchAny: false,
  /** 已生效的 WHERE 高级条件，与上面的结构化条件以 AND 组合。 */
  whereSql: '',
  exactCount: null as number | null,
})
const filterDraft = reactive({
  column: '',
  operator: 'contains' as RowFilterOperator,
  value: '',
  value2: '',
})
/** WHERE 高级模式的输入框状态；点“应用”后才写入 state.whereSql。 */
const whereDraft = reactive({ open: false, value: '' })
const edits = reactive(new Map<string, string | null>())
const deletedRows = reactive(new Set<number>())
const insertedRows = reactive<Array<Record<string, string | null>>>([])
// 一次确认对应一次预览，提交时使用相同的会话、目标和改动快照。
const pendingSave = shallowRef<{
  sessionId: string
  request: MutationRequest
} | null>(null)
// 确认弹窗里展示的待执行 SQL；预览失败时为空，不阻塞提交
const previewStatements = shallowRef<string[]>([])
const previewText = computed(() =>
  previewStatements.value.map(statement => `${statement};`).join('\n')
)

let loadRevision = 0
let pageRevision = 0
let countRevision = 0
/** 已应用过的 filterNonce，手动刷新时不再把跳转条件重新套回来。 */
let appliedFilterNonce: number | undefined

const exportData = computed<DatabaseExportData>(() => ({
  name: props.object.name,
  schema: props.object.schema,
  databaseKind: props.databaseKind ?? 'mysql',
  columns: page.value?.columns.length
    ? page.value.columns
    : (state.detail?.columns ?? []),
  rows: page.value?.rows ?? [],
  detail: state.detail,
}))
/** 固定可见页的查询与列顺序，按批写入；表结构变更时停止，避免值落在错误的列下。 */
function loadAllExportRows(): DatabaseExportLoader | undefined {
  const query = displayedQuery.value
  if (!query) return
  const data = { ...exportData.value, rows: [] as Array<Array<string | null>> }
  const sessionId = props.sessionId
  const databaseName = props.databaseName || props.object.schema
  return async ({ signal, onProgress, onRows }) => {
    signal.throwIfAborted()
    const owned = await database.forkSession(sessionId, databaseName)
    try {
      let offset = 0
      while (!signal.aborted) {
        const page = await database.fetchRows(owned.sessionId, {
          ...query,
          offset,
          limit: 200,
        })
        if (signal.aborted) throw new Error('Export cancelled')
        if (
          page.rows.length &&
          (page.columns.length !== data.columns.length ||
            page.columns.some(
              (column, index) => column.name !== data.columns[index]?.name
            ))
        )
          throw new Error(t('导出期间列已改变，请刷新表后重新导出'))
        if (onRows) await onRows(page.rows)
        else data.rows.push(...page.rows)
        onProgress(offset + page.rows.length)
        if (!page.hasMore || !page.rows.length) return data
        offset += page.rows.length
      }
      throw new Error('Export cancelled')
    } finally {
      await database.disconnect(owned.sessionId)
    }
  }
}

const tablePanels = computed<
  Array<{ id: DetailPanel; label: string; icon: string }>
>(() => [
  { id: 'data', label: t('数据'), icon: 'lucide:table-2' },
  { id: 'columns', label: t('字段'), icon: 'lucide:columns-3' },
  { id: 'indexes', label: t('索引'), icon: 'lucide:list-tree' },
  { id: 'relations', label: t('外键'), icon: 'lucide:git-branch' },
  { id: 'ddl', label: 'DDL', icon: 'lucide:file-code-2' },
])
const viewPanels = computed<
  Array<{ id: DetailPanel; label: string; icon: string }>
>(() => [
  { id: 'definition', label: t('定义'), icon: 'lucide:file-code-2' },
  { id: 'data', label: t('数据预览'), icon: 'lucide:table-2' },
  { id: 'ddl', label: 'DDL', icon: 'lucide:braces' },
])

const pageSizeOptions = computed(() =>
  [50, 100, 200, 500].map(value => ({
    value: String(value),
    label: t('{value0} 行/页', { value0: value }),
  }))
)
const operatorOptions = computed<
  Array<{ value: RowFilterOperator; label: string }>
>(() => [
  { value: 'contains', label: t('包含') },
  { value: 'equals', label: t('等于') },
  { value: 'notEquals', label: t('不等于') },
  { value: 'notContains', label: t('不包含') },
  { value: 'startsWith', label: t('开头是') },
  { value: 'greaterThan', label: t('大于') },
  { value: 'greaterOrEqual', label: t('大于等于') },
  { value: 'lessThan', label: t('小于') },
  { value: 'lessOrEqual', label: t('小于等于') },
  { value: 'in', label: t('在列表中') },
  { value: 'notIn', label: t('不在列表中') },
  { value: 'between', label: t('介于') },
  { value: 'isNull', label: t('为空') },
  { value: 'notNull', label: t('不为空') },
])

const filterColumnOptions = computed(() =>
  (state.detail?.columns ?? []).map(column => ({
    value: column.name,
    label: column.name,
    description: column.dataType,
  }))
)
/** 条件 chip 上显示的运算符，用 SQL 符号比中文标签更紧凑。 */
const OPERATOR_SYMBOLS: Record<RowFilterOperator, string> = {
  equals: '=',
  notEquals: '!=',
  contains: 'LIKE',
  notContains: 'NOT LIKE',
  startsWith: 'LIKE',
  greaterThan: '>',
  lessThan: '<',
  greaterOrEqual: '>=',
  lessOrEqual: '<=',
  in: 'IN',
  notIn: 'NOT IN',
  between: 'BETWEEN',
  isNull: 'IS NULL',
  notNull: 'IS NOT NULL',
}
const hasActiveFilter = computed(
  () => state.filters.length > 0 || Boolean(state.whereSql)
)
// 数据上方的条件标签跟随已经显示的行，新的筛选仍可在读取期间继续输入。
const visibleFilter = computed(() => displayedQuery.value ?? state)
/** 空结果的文案：区分筛选无结果、翻过末页和表本身为空。 */
const emptyMessage = computed(() => {
  if (hasActiveFilter.value) return t('没有符合筛选条件的数据')
  if (state.offset > 0) return t('当前页没有数据')
  return isView.value ? t('视图没有数据') : t('这张表还没有数据')
})
const isView = computed(() => props.object.kind === 'view')
const panels = computed(() =>
  isView.value ? viewPanels.value : tablePanels.value
)
const gridColumns = computed(() =>
  page.value?.columns.length
    ? page.value.columns
    : (state.detail?.columns ?? []).map(column => ({
        name: column.name,
        dataType: column.dataType,
      }))
)
// 用真实字段识别日志列。自定义标签优先，关闭标签显示时也关闭自动着色。
const cellStyles = computed(() =>
  twilight.value && tagsVisible.value
    ? gridColumns.value.map(column =>
        columnHasTags(column.name) ? '' : column.name.toLowerCase()
      )
    : undefined
)
const columnTypeLabels = computed(() =>
  databaseColumnTypeLabels(
    gridColumns.value,
    columnTypeParametersVisible.value,
    state.detail?.columns
  )
)
const columnComments = computed(
  () =>
    new Map(
      (state.detail?.columns ?? []).map(column => [
        column.name,
        column.comment?.trim() ?? '',
      ])
    )
)
// 列宽跟着这张表走，切换表或重开连接后仍然保留。
const columnScope = computed(() => `table:${props.object.identity}`)
const { resized, widthOf, beginResize, autoFit, keyboardResize, resetWidths } =
  useDatabaseColumnWidths(columnScope)
// 列的标签化显示规则也跟着这张表走。
const {
  tags: columnTagConfigs,
  lookups: columnTagLookups,
  hasAny: hasColumnTags,
  hasTags: columnHasTags,
  configOf: columnTagConfig,
  setTags: setColumnTags,
} = useDatabaseColumnTags(columnScope)
const columnMenu = reactive({ open: false, x: 0, y: 0, column: '' })
// 行操作放在右键菜单里，已有行的删除仍先暂存，再通过提交确认执行。
const rowMenu = reactive({ open: false, x: 0, y: 0, row: -1, inserted: false })
/** 浏览器预览时的页内标签设置浮层；桌面版改用 Rust 创建的原生子窗口。 */
const tagDialog = reactive({ open: false, column: '' })
/** 正在编辑的单元格。表格平时只渲染文本，点击后才挂输入框。 */
const editing = shallowRef<{ row: number; column: number } | null>(null)
const filterNeedsValue = computed(
  () => !['isNull', 'notNull'].includes(filterDraft.operator)
)
const filterNeedsRange = computed(() => filterDraft.operator === 'between')
const filterValuePlaceholder = computed(() => {
  if (filterNeedsRange.value) return t('起始值')
  if (['in', 'notIn'].includes(filterDraft.operator)) return t('多个值用逗号分隔')
  return twilight.value ? t('筛选值，回车添加') : t('筛选值')
})
const { density, densityIcon, cycleDensity } = useGridDensity()
const DENSITY_HEIGHT = {
  compact: 'h-6',
  standard: 'h-7',
  comfortable: 'h-9',
} as const
const densityLabel = computed(
  () =>
    ({
      compact: t('紧凑'),
      standard: t('标准'),
      comfortable: t('宽松'),
    })[density.value]
)
/** 切页或清空改动时递增，值查看器里迟到的草稿不会写到新页面的同一位置。 */
const viewerGeneration = shallowRef(0)
const scroller = useTemplateRef<HTMLElement>('scroller')
const selection = useGridSelection({
  container: computed(() => scroller.value ?? null),
  rowCount: () => page.value?.rows.length ?? 0,
  columnCount: () => gridColumns.value.length,
  valueAt: (row, column) => displayValue(row, column),
  numericColumn: column => numericColumns.value[column] ?? false,
  revealRow: row => revealRow(row),
  copy: value => void copyText(value),
  edit: position => openCell(position.row, position.column),
  clearCells: range => setRangeNull(range),
})
// 把多选统计同步到数据库底部状态栏；表格不可见（切走标签、切到结构页）时清掉
usePublishDatabaseSelection(
  () => toStatusSelection(selection.stats.value),
  () => scroller.value
)
/** 只有完整加载的当前页接受改动，以免按旧页行号暂存的输入落到下一页。 */
const canInsert = computed(
  () =>
    state.detail?.kind === 'table' &&
    !!page.value &&
    !state.loading &&
    !state.pageLoading &&
    !state.error &&
    !state.mutationLoading &&
    !pendingSave.value
)
const canEditExisting = computed(
  () => canInsert.value && Boolean(state.detail?.primaryKey.length)
)
const pageNumber = computed(() =>
  page.value ? Math.floor(page.value.offset / page.value.limit) + 1 : 1
)
const estimatedCount = computed(
  () =>
    state.exactCount ?? state.detail?.rowEstimate ?? props.object.rowEstimate
)
// 筛选后的结果没有全表行数对应的总页数，避免把估算值当成翻页上限。
const pageCount = computed(() => {
  if (!twilight.value || !page.value || hasActiveFilter.value) return
  if (!page.value.hasMore) return pageNumber.value
  if (!estimatedCount.value) return
  const total = Math.ceil(estimatedCount.value / page.value.limit)
  return total > pageNumber.value ? total : undefined
})
const pendingMutationCount = computed(() => buildMutations().length)
const deleteCount = computed(() => deletedRows.size)

const columnMenuItems = computed<ContextMenuItem[]>(() => {
  const tagged = columnHasTags(columnMenu.column)
  return [
    {
      id: 'tags',
      label: tagged ? t('编辑标签…') : t('标签化显示…'),
      icon: 'lucide:tag',
      iconTone: 'violet',
    },
    ...(tagged
      ? [
          {
            id: 'clear-tags',
            label: t('取消标签化'),
            icon: 'lucide:tag-x',
          },
        ]
      : []),
    {
      id: 'copy-name',
      label: t('复制列名'),
      icon: 'lucide:copy',
      separatorBefore: true,
    },
    {
      id: 'toggle-type-parameters',
      label: columnTypeParametersVisible.value
        ? t('隐藏字段长度')
        : t('显示字段长度'),
      icon: 'lucide:ruler',
      checked: columnTypeParametersVisible.value,
      separatorBefore: true,
    },
  ]
})
const rowMenuItems = computed<ContextMenuItem[]>(() => {
  if (rowMenu.inserted)
    return [
      {
        id: 'remove-new',
        label: t('移除新增行'),
        icon: 'lucide:trash-2',
        danger: true,
        disabled: !canInsert.value || !insertedRows[rowMenu.row],
      },
    ]
  const deleted = deletedRows.has(rowMenu.row)
  return [
    {
      id: 'toggle-delete',
      label: deleted ? t('撤销删除') : t('标记删除'),
      icon: deleted ? 'lucide:undo-2' : 'lucide:trash-2',
      danger: !deleted,
      disabled: !canEditExisting.value || !page.value?.rows[rowMenu.row],
    },
  ]
})

const tagDialogInitial = computed<ColumnTagConfig | null>(() =>
  tagDialog.open ? columnTagConfig(tagDialog.column) : null
)
const tagDialogSamples = computed(() =>
  tagDialog.open ? sampleValuesOf(tagDialog.column) : []
)
/** 隐藏标签样式时不把规则交给行组件，整表按原值渲染。 */
const visibleTagConfigs = computed(() =>
  tagsVisible.value ? columnTagConfigs.value : null
)
const visibleTagLookups = computed(() =>
  tagsVisible.value ? columnTagLookups.value : null
)

function openColumnMenu(event: MouseEvent, column: string): void {
  rowMenu.open = false
  columnMenu.column = column
  columnMenu.x = event.clientX
  columnMenu.y = event.clientY
  columnMenu.open = true
}
function openRowMenu(event: MouseEvent, row: number, inserted = false): void {
  columnMenu.open = false
  rowMenu.row = row
  rowMenu.inserted = inserted
  rowMenu.x = event.clientX
  rowMenu.y = event.clientY
  rowMenu.open = true
}
function handleRowAction(id: string): void {
  if (rowMenuItems.value.find(item => item.id === id)?.disabled !== false)
    return
  if (id === 'remove-new') insertedRows.splice(rowMenu.row, 1)
  else if (id === 'toggle-delete') toggleDelete(rowMenu.row)
}
watch(
  [
    () => page.value,
    () => state.activePanel,
    () => state.pageLoading,
    () => state.mutationLoading,
  ],
  () => {
    rowMenu.open = false
    gridMenu.open = false
  }
)

/** 处理列头右键动作：切换字段长度、配置标签或复制字段名，保持原始数据列不变。 */
async function handleColumnAction(id: string): Promise<void> {
  const column = columnMenu.column
  if (!column) return
  if (id === 'toggle-type-parameters') {
    toggleColumnTypeParameters()
  } else if (id === 'tags') {
    await openTagSettings(column)
  } else if (id === 'clear-tags') {
    setColumnTags(column, null)
    toast.success(columnTagsMessage(column, null))
  } else if (id === 'copy-name') {
    await copyText(column)
  }
}

/** 桌面版打开 Rust 创建的原生设置窗口，结果由主窗口统一接收；浏览器预览用页内浮层。 */
async function openTagSettings(column: string): Promise<void> {
  if (!IS_TAURI) {
    tagDialog.column = column
    tagDialog.open = true
    return
  }
  try {
    await columnTagsApi.openColumnTagsWindow({
      scope: columnScope.value,
      column,
      initial: columnTagConfig(column),
      sampleValues: sampleValuesOf(column),
    })
  } catch (error) {
    toast.error({
      title: t('无法打开标签设置窗口'),
      description: columnTagsApi.errorMessage(error),
    })
  }
}

function saveColumnTags(config: ColumnTagConfig | null): void {
  const column = tagDialog.column
  tagDialog.open = false
  if (!column) return
  toast.success(columnTagsMessage(column, setColumnTags(column, config)))
}

/** 当前页里某列出现过的非空短值，按出现顺序去重，供“从当前页取值”使用。 */
function sampleValuesOf(column: string): string[] {
  const index = gridColumns.value.findIndex(item => item.name === column)
  if (index < 0 || !page.value) return []
  const seen = new Set<string>()
  for (const row of page.value.rows) {
    const value = row[index]
    if (!value || value.length > SAMPLE_VALUE_MAX_LENGTH) continue
    seen.add(value)
    if (seen.size >= SAMPLE_VALUE_LIMIT) break
  }
  return [...seen]
}

function startEdit(rowIndex: number, columnIndex: number): void {
  if (!canEditExisting.value || deletedRows.has(rowIndex)) return
  selection.select({ row: rowIndex, column: columnIndex })
  editing.value = { row: rowIndex, column: columnIndex }
}

function commitEdit(
  rowIndex: number,
  columnIndex: number,
  value: string
): void {
  // 只接受仍处于编辑态的单元格：清空改动或换表时编辑器被卸载，不应再写回旧草稿
  const current = editing.value
  if (current?.row !== rowIndex || current.column !== columnIndex) return
  setCellValue(rowIndex, columnIndex, value)
  editing.value = null
}

function cancelEdit(): void {
  editing.value = null
}

/** Tab / Shift+Tab：编辑焦点移到相邻单元格，行尾折到下一行，跳过已标记删除的行。 */
function moveEdit(rowIndex: number, columnIndex: number, delta: 1 | -1): void {
  if (!canEditExisting.value) return
  const columns = gridColumns.value.length
  const rows = page.value?.rows.length ?? 0
  let row = rowIndex
  let column = columnIndex + delta
  if (column >= columns) {
    row += 1
    column = 0
  } else if (column < 0) {
    row -= 1
    column = columns - 1
  }
  while (row >= 0 && row < rows && deletedRows.has(row)) row += delta
  editing.value = row >= 0 && row < rows && column >= 0 ? { row, column } : null
  if (editing.value) {
    selection.select(editing.value)
    revealRow(row)
  }
}

onMounted(startColumnTagsReceiver)

function clearChanges(): void {
  rowMenu.open = false
  edits.clear()
  deletedRows.clear()
  insertedRows.splice(0)
  editing.value = null
  selection.clear()
  viewerGeneration.value += 1
}

/** 切换或重载表结构时立即废弃上一视图的分页读取和重试条件。 */
async function loadDetailAndRows(): Promise<void> {
  const revision = ++loadRevision
  pageRevision++
  state.pageLoading = false
  displayedQuery.value = null
  failedQuery = undefined
  state.loading = true
  state.error = ''
  state.detail = null
  page.value = null
  state.offset = 0
  state.sort = null
  // 外键跳转打开的新标签：第一次加载就带上条件，避免先读一遍全表
  const preset = props.filterNonce !== appliedFilterNonce
  appliedFilterNonce = props.filterNonce
  state.filters = preset
    ? (props.presetFilters ?? []).map(item => ({ ...item }))
    : []
  state.matchAny = false
  state.whereSql = ''
  whereDraft.value = ''
  whereDraft.open = false
  invalidateRowCount()
  clearChanges()
  if (
    isView.value &&
    !['definition', 'data', 'ddl'].includes(state.activePanel)
  )
    state.activePanel = 'data'

  try {
    const detail = await database.tableDetail(
      props.sessionId,
      props.object.schema,
      props.object.name,
      props.object.kind
    )
    if (revision !== loadRevision) return

    state.detail = detail
    filterDraft.column = detail.columns[0]?.name ?? ''
    void loadReferencingKeys(revision)
    await loadRows()
  } catch (error) {
    if (revision === loadRevision) {
      state.error = database.errorMessage(error)
      toast.error({ title: t('读取表结构失败'), description: state.error })
    }
  } finally {
    if (revision === loadRevision) state.loading = false
  }
}

/** 固定本次读取的表、分页、排序和筛选，后续输入不改变在途或待重试的请求。 */
function currentPageQuery() {
  return {
    schema: props.object.schema,
    table: props.object.name,
    offset: state.offset,
    limit: Number(state.pageSize),
    sort: state.sort ? { ...state.sort } : undefined,
    filters: state.filters.map(filter => ({ ...filter })),
    matchAny: state.matchAny,
    whereSql: state.whereSql || undefined,
  }
}

/** 将分页和筛选控件对齐可见的页，保留仍在编辑的 WHERE 草稿。 */
function showPageQuery(query: PageQuery): void {
  state.offset = query.offset
  state.pageSize = String(query.limit)
  state.sort = query.sort ? { ...query.sort } : null
  state.filters = query.filters.map(filter => ({ ...filter }))
  state.matchAny = query.matchAny
  state.whereSql = query.whereSql ?? ''
}

/** 仅采用最新一次读行响应；失败时恢复已显示页的条件，并记住用户想重试的请求。 */
async function loadRows(request = currentPageQuery()): Promise<void> {
  if (!props.sessionId) return
  const revision = ++pageRevision
  failedQuery = undefined
  state.pageLoading = true
  state.error = ''
  try {
    const next = await database.fetchRows(props.sessionId, request)
    if (revision === pageRevision) {
      displayedQuery.value = {
        ...request,
        offset: next.offset,
        limit: next.limit,
      }
      showPageQuery(displayedQuery.value)
      page.value = next
      flashRows.value = new Set()
      resetScroll()
    }
  } catch (error) {
    if (revision === pageRevision) {
      failedQuery = request
      if (displayedQuery.value) showPageQuery(displayedQuery.value)
      state.error = database.errorMessage(error)
      if (state.activePanel !== 'data')
        toast.error({ title: t('读取表数据失败'), description: state.error })
    }
  } finally {
    if (revision === pageRevision) state.pageLoading = false
  }
}

/** 原地重试刚才失败的请求，即使控件已回到旧页也保留用户选择的目标。 */
function retryRows(): void {
  if (failedQuery) void loadRows(failedQuery)
}

/** 改动筛选条件的统一入口：经未提交改动确认后修改条件，并回到第一页重新读取。 */
function updateFilters(change: () => void): void {
  guardChanges(() => {
    change()
    state.offset = 0
    clearChanges()
    void loadRows()
  })
}

/** 追加一个条件；完全相同的条件不重复添加。 */
function addFilter(filter: RowFilter): void {
  const exists = state.filters.some(
    item =>
      item.column === filter.column &&
      item.operator === filter.operator &&
      item.value === filter.value &&
      (item.value2 ?? '') === (filter.value2 ?? '')
  )
  updateFilters(() => {
    if (!exists) state.filters = [...state.filters, filter]
  })
}

/** 工具栏“添加条件”：校验 IN / BETWEEN 的取值后追加为 chip，并清空输入框。 */
function applyFilter(): void {
  if (!filterDraft.column) return
  const value = filterNeedsValue.value ? filterDraft.value : ''
  const value2 = filterNeedsRange.value ? filterDraft.value2 : ''
  if (
    (filterNeedsRange.value && (!value.trim() || !value2.trim())) ||
    (['in', 'notIn'].includes(filterDraft.operator) && !value.trim())
  ) {
    toast.warning(t('请填写完整的筛选值'))
    return
  }
  const filter: RowFilter = {
    column: filterDraft.column,
    operator: filterDraft.operator,
    value,
    ...(filterNeedsRange.value ? { value2 } : {}),
  }
  addFilter(filter)
  filterDraft.value = ''
  filterDraft.value2 = ''
}

/** 点击 chip 上的关闭按钮时移除对应条件。 */
function removeFilter(index: number): void {
  updateFilters(() => {
    state.filters = state.filters.filter((_, position) => position !== index)
  })
}

/** 切换条件之间的 AND / OR；不足两个条件时结果不变，只记住选择不重新读取。 */
function setMatchAny(value: boolean): void {
  if (value === state.matchAny) return
  if (state.filters.length < 2) {
    state.matchAny = value
    return
  }
  updateFilters(() => {
    state.matchAny = value
  })
}

/** 应用 WHERE 高级模式里手写的条件，分号由后端拒绝。 */
function applyWhere(): void {
  const value = whereDraft.value.trim()
  if (value === state.whereSql) return
  updateFilters(() => {
    state.whereSql = value
  })
}

/** 清除全部条件和输入框内容。 */
function clearFilter(): void {
  const active = hasActiveFilter.value
  if (!active) {
    filterDraft.value = ''
    filterDraft.value2 = ''
    whereDraft.value = ''
    return
  }
  updateFilters(() => {
    state.filters = []
    state.whereSql = ''
    filterDraft.value = ''
    filterDraft.value2 = ''
    whereDraft.value = ''
  })
}

/** 生成 chip 上的值文本；空判断没有值，BETWEEN 显示上下界。 */
function filterValueText(filter: RowFilter): string {
  if (filter.operator === 'isNull' || filter.operator === 'notNull') return ''
  if (filter.operator === 'between')
    return `${filter.value} AND ${filter.value2 ?? ''}`
  return filter.value
}

/** 按可见页的实际大小跳转；输入页码和前后翻页共用未提交改动确认。 */
function goToPage(number: number): void {
  const current = page.value
  if (
    !current ||
    state.pageLoading ||
    !Number.isSafeInteger(number) ||
    number < 1
  )
    return
  const next = (number - 1) * current.limit
  if (!Number.isSafeInteger(next) || next === current.offset) return
  guardChanges(() => {
    state.offset = next
    clearChanges()
    void loadRows()
  })
}

/** 循环切换列的排序方向，重新读取时从第一页开始。 */
function toggleSort(column: string): void {
  guardChanges(() => {
    state.sort =
      state.sort?.column === column
        ? state.sort.descending
          ? null
          : { column, descending: true }
        : { column, descending: false }
    state.offset = 0
    clearChanges()
    void loadRows()
  })
}

/** 分页大小经由确认守卫切换，取消时下拉框保持原值。 */
const pageSizeModel = computed({
  get: () => (page.value ? String(page.value.limit) : state.pageSize),
  set: (value: string) => {
    if (value === state.pageSize) return
    guardChanges(() => {
      state.pageSize = value
      state.offset = 0
      clearChanges()
      void loadRows()
    })
  },
})

function refreshObject(): void {
  guardChanges(() => void loadDetailAndRows())
}

/* ---------- 未提交改动保护 ---------- */

const hasChanges = computed(
  () => pendingMutationCount.value > 0 || insertedRows.length > 0
)
watch(hasChanges, value => emit('dirty', value), { immediate: true })

/** 会丢掉改动的操作先挂起，等用户在确认框里选择提交、放弃或取消。 */
const guardOpen = shallowRef(false)
let guardedAction: (() => void) | null = null
/** 从守卫里选择“提交并继续”时，提交成功后再执行被挂起的操作。 */
let afterCommit: (() => void) | null = null

/** 确认或提交期间固定当前草稿，其余切页和筛选先经过未提交改动确认。 */
function guardChanges(action: () => void): void {
  if (state.mutationLoading || pendingSave.value) return
  if (!hasChanges.value) {
    action()
    return
  }
  guardedAction = action
  guardOpen.value = true
}

/** 关闭未提交改动确认框，并丢弃被挂起的操作（对应“取消”）。 */
function closeGuard(): void {
  guardOpen.value = false
  guardedAction = null
}

/** 放弃当前改动（保留可撤销快照）后执行被挂起的翻页、排序、筛选或刷新。 */
function discardAndContinue(): void {
  const action = guardedAction
  closeGuard()
  discardChanges()
  action?.()
}

/** 先走提交确认流程，提交成功后再执行被挂起的操作。 */
function commitAndContinue(): void {
  const action = guardedAction
  closeGuard()
  // 只有空白新增行时没有可提交的语句，直接丢掉空行继续
  if (!pendingMutationCount.value) {
    clearChanges()
    action?.()
    return
  }
  requestSave(action)
}

/** 放弃时保留一份快照（连同当时的页数据与查询条件），可以撤销一次。 */
interface DiscardedChanges {
  page: DatabaseRowPage | null
  query: PageQuery
  edits: Array<[string, string | null]>
  deleted: number[]
  inserted: Array<Record<string, string | null>>
}
const discarded = shallowRef<DiscardedChanges | null>(null)

/** 暂存用户放弃的草稿和视图，以便稍后恢复到原页。 */
function discardChanges(): void {
  if (!hasChanges.value || state.mutationLoading || pendingSave.value) return
  discarded.value = {
    page: page.value,
    query: displayedQuery.value ?? currentPageQuery(),
    edits: [...edits],
    deleted: [...deletedRows],
    inserted: insertedRows.map(row => ({ ...row })),
  }
  clearChanges()
  toast.info(t('已放弃未提交改动，可点击工具栏“恢复改动”撤销'))
}

/** 恢复到放弃前的页面与改动；作废进行中的读取，避免新页覆盖回来的旧行。 */
function restoreDiscarded(): void {
  const snapshot = discarded.value
  if (!snapshot || hasChanges.value) return
  pageRevision += 1
  state.pageLoading = false
  state.error = ''
  failedQuery = undefined
  displayedQuery.value = snapshot.query
  showPageQuery(snapshot.query)
  page.value = snapshot.page
  whereDraft.value = state.whereSql
  clearChanges()
  for (const [key, value] of snapshot.edits) edits.set(key, value)
  for (const row of snapshot.deleted) deletedRows.add(row)
  insertedRows.push(...snapshot.inserted)
  discarded.value = null
  resetScroll()
}

/* ---------- 行虚拟滚动 ---------- */

/** 超过这个行数才启用窗口化，小页面保持整表渲染、列宽完全稳定。 */
const VIRTUAL_THRESHOLD = 120
const OVERSCAN = 10
const scrollTop = shallowRef(0)
const viewportHeight = shallowRef(600)
/** 行高按实际渲染测量，默认值对应 h-7 单元格加 1px 边框。 */
const rowHeight = shallowRef(29)
let scrollFrame = 0

useResizeObserver(scroller, entries => {
  const height = entries[0]?.contentRect.height
  if (height) viewportHeight.value = height
})

/** 滚动事件按帧合并，快速拖动滚动条时每帧只重算一次窗口。 */
function handleScroll(): void {
  if (scrollFrame) return
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = 0
    scrollTop.value = scroller.value?.scrollTop ?? 0
  })
}
// 关闭标签后不再采纳迟到的结构、分页、计数及关联写入回调。
onBeforeUnmount(() => {
  loadRevision++
  pageRevision++
  invalidateRowCount()
  cancelAnimationFrame(scrollFrame)
})

/** 换页或恢复快照后把表格滚回顶部，并同步虚拟窗口的滚动位置。 */
function resetScroll(): void {
  if (scroller.value) scroller.value.scrollTop = 0
  scrollTop.value = 0
}

const rowWindow = computed(() => {
  const total = page.value?.rows.length ?? 0
  if (total <= VIRTUAL_THRESHOLD)
    return { start: 0, end: total, top: 0, bottom: 0 }
  const height = rowHeight.value
  const start = Math.max(0, Math.floor(scrollTop.value / height) - OVERSCAN)
  const end = Math.min(
    total,
    Math.ceil((scrollTop.value + viewportHeight.value) / height) + OVERSCAN
  )
  return {
    start,
    end,
    top: start * height,
    bottom: (total - end) * height,
  }
})
/** 窗口内的行带着真实行索引，编辑、删除标记和右键菜单都按真实索引寻址。 */
const visibleRows = computed(() => {
  const rows = page.value?.rows ?? []
  const { start, end } = rowWindow.value
  return rows.slice(start, end).map((row, offset) => ({
    row,
    index: start + offset,
  }))
})

// 主题或密度变化会改变行高，重测虚拟滚动的占位高度以保持远处的行可达。
watch(
  [visibleRows, density, twilight],
  () => {
    const row = scroller.value?.querySelector<HTMLElement>('tr[data-row-index]')
    const height = row?.getBoundingClientRect().height
    if (height && Math.abs(height - rowHeight.value) > 0.5)
      rowHeight.value = height
  },
  { flush: 'post' }
)

/** 键盘移动编辑焦点到窗口外的行时，先把那一行滚进可视区。 */
function revealRow(rowIndex: number): void {
  const element = scroller.value
  if (!element) return
  const height = rowHeight.value
  const header = element.querySelector('thead')?.offsetHeight ?? 0
  const top = rowIndex * height
  if (top < element.scrollTop) element.scrollTop = top
  else if (top + height > element.scrollTop + element.clientHeight - header)
    element.scrollTop = top + height - element.clientHeight + header
  scrollTop.value = element.scrollTop
}

/** 刷新表结构或提交增删后废弃旧的全表计数，防止迟到的结果覆盖新统计。 */
function invalidateRowCount(): void {
  countRevision++
  state.countLoading = false
  state.exactCount = null
}

/** 仅应用户请求统计整表行数，统计成功或失败均保留网格自己的读取状态。 */
async function calculateCount(): Promise<void> {
  if (!props.sessionId || !state.detail || state.countLoading) return
  const revision = ++countRevision
  state.countLoading = true
  try {
    const count = await database.countRows(
      props.sessionId,
      props.object.schema,
      props.object.name
    )
    if (revision === countRevision) state.exactCount = count
  } catch (error) {
    if (revision !== countRevision) return
    toast.error({
      title: t('统计行数失败'),
      description: database.errorMessage(error),
    })
  } finally {
    if (revision === countRevision) state.countLoading = false
  }
}

function cellKey(rowIndex: number, columnIndex: number): string {
  return `${rowIndex}:${columnIndex}`
}

/** 仅在当前可编辑页按行列写入草稿，忽略旧编辑器迟到的提交。 */
function setCellValue(
  rowIndex: number,
  columnIndex: number,
  value: string | null
): void {
  if (!canEditExisting.value) return
  const original = page.value?.rows[rowIndex]?.[columnIndex] ?? null
  const key = cellKey(rowIndex, columnIndex)
  if (value === original) edits.delete(key)
  else edits.set(key, value)
}

/** 新行字段直接写入响应式记录，使提交计数随第一次输入更新。 */
function setInsertedValue(
  rowIndex: number,
  column: string,
  value: string | null
): void {
  const row = insertedRows[rowIndex]
  if (canInsert.value && row) row[column] = value
}

/** 使用可追踪的属性存在判断，未填写字段仍交给数据库默认值。 */
function insertedValue(rowIndex: number, column: string): string | null {
  const row = insertedRows[rowIndex]
  return row && column in row ? (row[column] ?? null) : null
}

function toggleDelete(rowIndex: number): void {
  if (deletedRows.has(rowIndex)) deletedRows.delete(rowIndex)
  else deletedRows.add(rowIndex)
}

function primaryKeys(row: Array<string | null>): CellValue[] {
  const detail = state.detail
  const current = page.value
  if (!detail || !current) return []
  return detail.primaryKey.map(column => {
    const index = gridColumns.value.findIndex(
      candidate => candidate.name === column
    )
    return { column, value: index >= 0 ? (row[index] ?? null) : null }
  })
}

/** 按表格顺序生成暂存变更，只遍历有草稿的行；显式 NULL、空字符串与未填写字段保持区分。 */
function buildMutations(): RowMutation[] {
  const detail = state.detail
  const current = page.value
  if (!detail || !current) return []

  const mutations: RowMutation[] = []
  const changedRows = new Set(deletedRows)
  for (const key of edits.keys()) changedRows.add(parseInt(key, 10))
  for (const rowIndex of [...changedRows].sort((a, b) => a - b)) {
    const row = current.rows[rowIndex]
    if (!row) continue
    if (deletedRows.has(rowIndex)) {
      mutations.push({ type: 'delete', keys: primaryKeys(row) })
      continue
    }

    const changes: CellValue[] = []
    gridColumns.value.forEach((column, columnIndex) => {
      const key = cellKey(rowIndex, columnIndex)
      if (edits.has(key))
        changes.push({ column: column.name, value: edits.get(key) ?? null })
    })
    if (changes.length)
      mutations.push({ type: 'update', keys: primaryKeys(row), changes })
  }

  for (const row of insertedRows) {
    const values = detail.columns.flatMap((column): CellValue[] => {
      if (!(column.name in row)) return []
      const value = row[column.name] ?? null
      if (column.autoIncrement && (value === null || value === '')) return []
      return [{ column: column.name, value }]
    })
    if (values.length) mutations.push({ type: 'insert', values })
  }
  return mutations
}

/** 取消当前确认及其后续导航，晚到的 SQL 预览随快照失效。 */
function cancelSave(): void {
  pendingSave.value = null
  afterCommit = null
}

/** 校验本次写入的 JSON 字段，跳过未修改的字段和作为 SQL NULL 提交的值。 */
function validateJsonMutations(mutations: readonly RowMutation[]): boolean {
  const jsonColumns = new Set(
    state.detail?.columns
      .filter(column => isJsonType(column.dataType))
      .map(column => column.name)
  )
  gridColumns.value.forEach((column, index) => {
    if (jsonColumnTypes.value[index]) jsonColumns.add(column.name)
  })
  if (!jsonColumns.size) return true

  for (const mutation of mutations) {
    if (mutation.type === 'delete') continue
    const fields =
      mutation.type === 'insert' ? mutation.values : mutation.changes
    for (const { column, value } of fields) {
      if (value === null || !jsonColumns.has(column)) continue
      const error = validateDatabaseJson(value)
      if (!error) continue
      toast.error(
        t('“{column}”的 JSON 格式无效（第 {line} 行，第 {columnNumber} 列）', {
          column,
          line: error.line,
          columnNumber: error.column,
        })
      )
      return false
    }
  }
  return true
}

/** 校验后固定即将提交的改动，只为通过校验的快照生成 SQL 预览。 */
function requestSave(next: (() => void) | null = null): void {
  if (!canInsert.value) return
  const mutations = buildMutations()
  if (!mutations.length || !validateJsonMutations(mutations)) return

  afterCommit = next
  previewStatements.value = []
  const save = {
    sessionId: props.sessionId,
    request: {
      schema: props.object.schema,
      table: props.object.name,
      mutations,
    },
  }
  pendingSave.value = save
  database
    .previewMutations(save.sessionId, save.request)
    .then(statements => {
      if (pendingSave.value === save) previewStatements.value = statements
    })
    .catch(() => {
      // 预览只是辅助信息，失败时仍可直接提交
    })
}

/** 提交成功后要闪一下的行号（重新读取后的页内位置）；只含本次更新或新增的行。 */
const flashRows = shallowRef<ReadonlySet<number>>(new Set())
/** 闪烁结束后清空行号；时长与 grid-commit-flash 动画一致。 */
const { start: startRowFlash } = useTimeoutFn(
  () => {
    flashRows.value = new Set()
  },
  800,
  { immediate: false }
)

/**
 * 提交后在重新读取的数据里找出本次改动过的行，供提交成功动画只闪这些行。
 *
 * 更新：按主键定位，主键本身被改时用改后的值；新增：填了全部主键时按主键定位，
 * 否则按已填写的字段比对，只有唯一命中才算（避免把相同取值的旧行也闪一遍）。
 * 删除的行已不在结果里，不处理。值按数据库返回的文本比较，格式不同时宁可不闪。
 */
function changedRowIndexes(mutations: RowMutation[]): Set<number> {
  const rows = page.value?.rows ?? []
  const indexes = new Set<number>()
  const columnIndex = new Map(
    gridColumns.value.map((column, index) => [column.name, index])
  )
  const primaryKey = state.detail?.primaryKey ?? []
  const matching = (values: CellValue[]): number[] => {
    if (!values.length || values.some(item => !columnIndex.has(item.column)))
      return []
    return rows.flatMap((row, index) =>
      values.every(
        item => (row[columnIndex.get(item.column)!] ?? null) === item.value
      )
        ? [index]
        : []
    )
  }

  for (const mutation of mutations) {
    if (mutation.type === 'update') {
      const keys = mutation.keys.map(
        key =>
          mutation.changes.find(change => change.column === key.column) ?? key
      )
      matching(keys).forEach(index => indexes.add(index))
    } else if (mutation.type === 'insert') {
      const keys = primaryKey.map(column =>
        mutation.values.find(item => item.column === column)
      )
      const byKey =
        keys.length > 0 && keys.every(item => item && item.value !== null)
      const found = matching(byKey ? (keys as CellValue[]) : mutation.values)
      if (byKey || found.length === 1)
        found.forEach(index => indexes.add(index))
    }
  }
  return indexes
}

/** 只提交用户确认过的快照，迟到的写入结果不影响已切换的连接或表。 */
async function commitChanges(): Promise<void> {
  const save = pendingSave.value
  if (!save || state.mutationLoading) return
  const revision = loadRevision
  const { mutations } = save.request
  pendingSave.value = null

  state.mutationLoading = true
  try {
    const result = await database.mutateRows(save.sessionId, save.request)
    if (revision !== loadRevision) return
    if (mutations.some(item => item.type !== 'update')) invalidateRowCount()
    clearChanges()
    discarded.value = null
    const next = afterCommit
    afterCommit = null
    if (next) {
      state.mutationLoading = false
      next()
    } else {
      // 提交后接着切页/筛选等操作时数据已换，不再闪烁；原地刷新才标出改动的行
      await loadRows()
      if (revision !== loadRevision) return
      flashRows.value = state.error ? new Set() : changedRowIndexes(mutations)
      if (flashRows.value.size) startRowFlash()
    }
    toast.success(
      t('已提交 {value0} 项改动，影响 {value1} 行（{value2} ms）', {
        value0: mutations.length,
        value1: result.rowsAffected,
        value2: result.elapsedMs,
      })
    )
  } catch (error) {
    if (revision !== loadRevision) return
    afterCommit = null
    toast.error({
      title: t('提交数据改动失败'),
      description: database.errorMessage(error),
    })
  } finally {
    if (revision === loadRevision) state.mutationLoading = false
  }
}

async function copyText(value: string): Promise<void> {
  await copyClipboardText(value)
  toast.success(t('已复制到剪贴板'))
}

/* ---------- 单元格选区、右键菜单与值查看器 ---------- */

const numericColumns = computed(() =>
  gridColumns.value.map(column => isNumericType(column.dataType))
)
const jsonColumnTypes = computed(() => {
  const declaredTypes = new Map(
    state.detail?.columns.map(column => [column.name, column.dataType])
  )
  return gridColumns.value.map(column => {
    if (isJsonType(column.dataType)) return column.dataType
    const declaredType = declaredTypes.get(column.name)
    return isJsonType(declaredType) ? declaredType : undefined
  })
})

/** 单元格当前显示的值，包含未提交的修改。 */
function displayValue(rowIndex: number, columnIndex: number): string | null {
  const key = cellKey(rowIndex, columnIndex)
  if (edits.has(key)) return edits.get(key) ?? null
  return page.value?.rows[rowIndex]?.[columnIndex] ?? null
}

function columnDetail(columnIndex: number) {
  const name = gridColumns.value[columnIndex]?.name
  return state.detail?.columns.find(column => column.name === name)
}

/** 编辑结束后焦点回到表格，方向键可以继续导航。 */
watch(
  editing,
  (value, previous) => {
    if (!value && previous && document.activeElement === document.body)
      scroller.value?.focus({ preventScroll: true })
  },
  { flush: 'post' }
)

/** 选中目标单元格，并在侧边栏展示完整值。 */
function openViewer(row: number, column: number): void {
  selection.select({ row, column })
  viewerOpen.value = true
}

/** 双击或按 F2 时用侧栏处理 JSON 字段，包括以 SQL NULL 起始的字段。 */
function openCell(rowIndex: number, columnIndex: number): void {
  const value = displayValue(rowIndex, columnIndex)
  if (
    canEditExisting.value &&
    !deletedRows.has(rowIndex) &&
    !jsonColumnTypes.value[columnIndex] &&
    !isBinaryValue(value, gridColumns.value[columnIndex]?.dataType)
  )
    startEdit(rowIndex, columnIndex)
  else openViewer(rowIndex, columnIndex)
}

/** 选区内的单元格设为 NULL；跳过已删除行和不允许 NULL 的字段。 */
function setRangeNull(range: GridRange): void {
  if (!canEditExisting.value) return
  let skipped = 0
  for (let row = range.top; row <= range.bottom; row += 1) {
    if (deletedRows.has(row)) continue
    for (let column = range.left; column <= range.right; column += 1) {
      if (columnDetail(column)?.nullable === false) {
        skipped += 1
        continue
      }
      setCellValue(row, column, null)
    }
  }
  if (skipped)
    toast.info(
      t('{value0} 个单元格的字段不允许为 NULL，已跳过', { value0: skipped })
    )
}

/* ---------- 外键跳转 ---------- */

/** 引用当前表的外键，右键“查看引用此行的记录”使用；读取失败时只是没有该菜单项。 */
const referencingKeys = shallowRef<DatabaseReferencingKey[]>([])

/** 随表结构一起读取反向外键；revision 用于丢弃切换表之后迟到的结果。 */
async function loadReferencingKeys(revision: number): Promise<void> {
  referencingKeys.value = []
  if (props.object.kind !== 'table') return
  try {
    const keys = await database.referencingKeys(
      props.sessionId,
      props.object.schema,
      props.object.name
    )
    if (revision === loadRevision) referencingKeys.value = keys
  } catch {
    // 反向外键只是辅助入口，读取失败不打断看数据
  }
}

/** 每一列所属的外键；一列属于多个外键时取第一个。 */
const columnForeignKeys = computed(() => {
  const keys = new Map<string, DatabaseForeignKey>()
  for (const key of state.detail?.foreignKeys ?? [])
    for (const column of key.columns)
      if (!keys.has(column)) keys.set(column, key)
  return keys
})
const foreignKeyColumns = computed(() =>
  gridColumns.value.map(column => columnForeignKeys.value.has(column.name))
)

/**
 * 用当前行的值生成目标表上的等值条件，sources 与 targets 按位置对应。
 * 任一来源列不在结果里或值为 NULL 时返回 null：这一行没有可以定位的目标。
 */
function keyFilters(
  rowIndex: number,
  sources: string[],
  targets: string[]
): RowFilter[] | null {
  const filters: RowFilter[] = []
  for (const [position, source] of sources.entries()) {
    const column = gridColumns.value.findIndex(item => item.name === source)
    const target = targets[position]
    const value = column >= 0 ? displayValue(rowIndex, column) : null
    if (value === null || !target) return null
    filters.push({ column: target, operator: 'equals', value })
  }
  return filters.length ? filters : null
}

/** 点击外键单元格的链接图标或右键菜单：打开被引用表并筛选到对应行。 */
function followForeignKey(rowIndex: number, columnIndex: number): void {
  const name = gridColumns.value[columnIndex]?.name
  const key = name ? columnForeignKeys.value.get(name) : undefined
  if (!key) return
  const filters = keyFilters(rowIndex, key.columns, key.referencedColumns)
  if (!filters) {
    toast.info(t('外键值为 NULL，没有引用的记录'))
    return
  }
  emit('openRelated', {
    schema: key.referencedSchema || props.object.schema,
    name: key.referencedTable,
    filters,
  })
}

/** 右键“查看引用此行的记录”：打开引用方的表并按外键列筛选到当前行。 */
function openReferencing(rowIndex: number, key: DatabaseReferencingKey): void {
  const filters = keyFilters(rowIndex, key.referencedColumns, key.columns)
  if (!filters) {
    toast.info(t('被引用列的值为 NULL，没有引用此行的记录'))
    return
  }
  emit('openRelated', {
    schema: key.schema || props.object.schema,
    name: key.table,
    filters,
  })
}

const gridMenu = reactive({ open: false, x: 0, y: 0 })
const menuCanFollow = computed(() => {
  const cell = selection.anchor.value
  const name = cell ? gridColumns.value[cell.column]?.name : undefined
  return Boolean(name && columnForeignKeys.value.has(name))
})
const menuReferencing = computed(() =>
  referencingKeys.value.map((key, index) => ({
    id: `referencing:${index}`,
    label: `${key.table} (${key.columns.join(', ')})`,
  }))
)
const menuValue = computed(() => {
  const cell = selection.anchor.value
  return cell ? displayValue(cell.row, cell.column) : null
})
const menuRangeDeleted = computed(() => {
  const range = selection.range.value
  if (!range) return false
  for (let row = range.top; row <= range.bottom; row += 1)
    if (!deletedRows.has(row)) return false
  return true
})
const menuCanFilter = computed(() => {
  const cell = selection.anchor.value
  return Boolean(
    cell &&
    !isBinaryValue(menuValue.value, gridColumns.value[cell.column]?.dataType)
  )
})

function openGridMenu(event: MouseEvent, rowIndex: number): void {
  columnMenu.open = false
  rowMenu.open = false
  // 选区已在 pointerdown 时更新；行号上右键且行不在选区内时选中整行
  if (!selection.rowSelection(rowIndex))
    selection.select({ row: rowIndex, column: 0 })
  gridMenu.x = event.clientX
  gridMenu.y = event.clientY
  gridMenu.open = true
}

function exportBase() {
  return {
    name: props.object.name,
    schema: props.object.schema ?? undefined,
    databaseKind: props.databaseKind ?? 'mysql',
    columns: gridColumns.value,
    rows: [],
  }
}

async function handleGridAction(id: string): Promise<void> {
  const range = selection.range.value
  const cell = selection.anchor.value
  gridMenu.open = false
  if (!range || !cell) return
  const column = gridColumns.value[cell.column]
  if (id === 'copy-value') await copyText(menuValue.value ?? 'NULL')
  else if (id === 'copy-row' || id.startsWith('copy:')) {
    const format = (id === 'copy-row' ? 'tsv' : id.slice(5)) as GridCopyFormat
    const target =
      id === 'copy-row'
        ? { ...range, left: 0, right: gridColumns.value.length - 1 }
        : range
    await copyText(
      formatGridSelection(
        format,
        exportBase(),
        target,
        displayValue,
        state.detail?.primaryKey ?? []
      )
    )
  } else if (id === 'view') viewerOpen.value = true
  else if (id === 'follow-key') followForeignKey(cell.row, cell.column)
  else if (id.startsWith('referencing:')) {
    const key = referencingKeys.value[Number(id.slice('referencing:'.length))]
    if (key) openReferencing(cell.row, key)
  } else if ((id === 'filter-equal' || id === 'filter-exclude') && column) {
    if (!menuCanFilter.value) return
    const value = menuValue.value
    const equal = id === 'filter-equal'
    const filter: RowFilter = {
      column: column.name,
      operator:
        value === null
          ? equal
            ? 'isNull'
            : 'notNull'
          : equal
            ? 'equals'
            : 'notEquals',
      value: value ?? '',
    }
    addFilter(filter)
  } else if (id === 'set-null') setRangeNull(range)
  else if (id === 'clone') cloneRows(range)
  else if (id === 'delete' && canEditExisting.value) {
    const restore = menuRangeDeleted.value
    for (let row = range.top; row <= range.bottom; row += 1) {
      if (restore) deletedRows.delete(row)
      else deletedRows.add(row)
      if (editing.value?.row === row) editing.value = null
    }
  }
}

/** 把选中行当前显示的值复制成新增行，自增列留给数据库生成。 */
function cloneRows(range: GridRange): void {
  const detail = state.detail
  if (!detail || !canInsert.value) return
  for (let row = range.top; row <= range.bottom; row += 1) {
    const record: Record<string, string | null> = {}
    gridColumns.value.forEach((column, index) => {
      const info = detail.columns.find(item => item.name === column.name)
      if (!info || info.autoIncrement) return
      record[column.name] = displayValue(row, index)
    })
    insertedRows.push(record)
  }
  void nextTick(() => {
    const element = scroller.value
    if (element) element.scrollTop = element.scrollHeight
  })
}

const viewerOpen = useStorage('miraihub:database-value-viewer', false)
const viewerCell = computed(() => {
  const cell = selection.anchor.value
  if (!viewerOpen.value || !cell || !page.value?.rows[cell.row]) return null
  const column = gridColumns.value[cell.column]
  if (!column) return null
  return {
    key: `${viewerGeneration.value}:${cell.row}:${cell.column}`,
    name: column.name,
    comment: columnComments.value.get(column.name),
    notesScope: props.connectionId
      ? JSON.stringify([
          props.connectionId,
          props.databaseName || props.object.schema,
          props.object.schema,
          props.object.name,
          column.name,
        ])
      : undefined,
    dataType: jsonColumnTypes.value[cell.column] ?? column.dataType,
    value: displayValue(cell.row, cell.column),
    editable: canEditExisting.value && !deletedRows.has(cell.row),
    nullable: columnDetail(cell.column)?.nullable !== false,
  }
})

function saveViewerValue(value: string | null, key: string): void {
  const [generation, row, column] = key.split(':').map(Number)
  if (
    generation !== viewerGeneration.value ||
    row === undefined ||
    column === undefined
  )
    return
  if (!canEditExisting.value || deletedRows.has(row)) return
  if (editing.value?.row === row && editing.value.column === column)
    editing.value = null
  setCellValue(row, column, value)
}

watch(
  [() => props.sessionId, () => props.object.schema, () => props.object.name],
  () => {
    discarded.value = null
    cancelSave()
    closeGuard()
    state.mutationLoading = false
    void loadDetailAndRows()
  },
  { immediate: true }
)

/** 外键跳转复用标签时，等当前提交结束再应用最新条件；仍有草稿则先确认。 */
watch(
  [() => props.filterNonce, () => state.mutationLoading, pendingSave],
  ([nonce, saving, confirming]) => {
    if (saving || confirming || nonce === appliedFilterNonce) return
    appliedFilterNonce = nonce
    const filters = (props.presetFilters ?? []).map(item => ({ ...item }))
    updateFilters(() => {
      state.filters = filters
      state.matchAny = false
      state.whereSql = ''
      whereDraft.value = ''
    })
  }
)

watch(
  () => props.panelNonce,
  () => {
    const panel = props.initialPanel
    if (panel) state.activePanel = panel
  },
  { immediate: true }
)
</script>

<template>
  <section
    class="database-table-view bg-terminal relative flex min-h-0 min-w-0 flex-1 flex-col"
    :aria-busy="state.loading || state.pageLoading"
  >
    <header
      class="border-line-soft flex min-h-10 min-w-0 shrink-0 flex-wrap items-center gap-1 border-b px-2.5 py-1"
    >
      <slot v-if="twilight" name="navigator" />
      <div
        v-if="twilight"
        class="database-table-title min-w-0 items-baseline gap-2"
      >
        <span class="text-txt truncate text-[13px] font-semibold">{{
          object.name
        }}</span>
        <span class="text-txt-3 truncate text-[11px]">
          {{ object.schema }}
          <template v-if="object.mysqlStats?.engine">
            · {{ object.mysqlStats.engine }}
          </template>
          <template v-if="object.comment"> · {{ object.comment }}</template>
        </span>
      </div>
      <AppSegmentGroup
        class="database-panels scroll-none flex min-w-0 items-center gap-1 overflow-x-auto"
      >
        <AppButton
          v-for="panel in panels"
          :key="panel.id"
          variant="bare"
          :aria-pressed="state.activePanel === panel.id"
          :class="
            cn(
              'flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[11px] transition-colors',
              state.activePanel === panel.id
                ? 'bg-raised text-txt'
                : 'text-txt-3 hover:bg-hover hover:text-txt-2'
            )
          "
          @click="state.activePanel = panel.id"
        >
          <AppIcon
            :name="panel.icon"
            :size="12"
          />
          {{ panel.label }}
          <span
            v-if="panel.id === 'columns' && state.detail"
            class="text-txt-4 text-[9px]"
            >{{ state.detail.columns.length }}</span
          >
          <span v-if="twilight && panel.id === 'indexes' && state.detail">{{
            state.detail.indexes.length
          }}</span>
          <span
            v-if="
              twilight && panel.id === 'relations' && state.detail?.foreignKeys.length
            "
          >{{ state.detail.foreignKeys.length }}</span>
        </AppButton>
      </AppSegmentGroup>
      <div class="flex-1" />
      <DatabaseExportMenu
        :data="exportData"
        :rows-available="!!page"
        :load-all="loadAllExportRows"
        :disabled="state.loading || state.pageLoading || state.mutationLoading"
      />
      <span
        v-if="state.detail?.kind === 'table' && !state.detail.primaryKey.length"
        class="text-amber mr-1 text-[10px]"
        :title="t('当前表没有主键，现有行无法安全定位')"
      >
        {{ t('无主键 · 只读行') }}
      </span>
      <IconButton
        v-if="hasColumnTags && state.activePanel === 'data'"
        :icon="tagsVisible ? 'lucide:tags' : 'lucide:eye-off'"
        :size="13"
        :class="tagsVisible ? 'text-violet' : undefined"
        :title="
          tagsVisible ? t('隐藏标签化样式，显示原值') : t('显示标签化样式')
        "
        :aria-pressed="tagsVisible"
        @click="toggleTagsVisible"
      />
      <IconButton
        v-if="resized && state.activePanel === 'data'"
        icon="lucide:unfold-horizontal"
        :size="13"
        :title="t('恢复自动列宽')"
        @click="resetWidths"
      />
      <IconButton
        icon="lucide:rotate-cw"
        :size="13"
        :title="t('刷新当前对象')"
        :disabled="state.loading || state.pageLoading"
        @click="refreshObject"
      />
      <IconButton
        v-if="twilight && $slots.toolbar"
        icon="lucide:ellipsis"
        :title="t('数据库工具栏')"
        :aria-expanded="toolbarExpanded"
        :class="toolbarExpanded && 'bg-raised text-txt'"
        @click="toolbarExpanded = !toolbarExpanded"
      />
      <slot v-if="!twilight" name="toolbar" />
    </header>
    <div v-if="twilight && toolbarExpanded" class="database-table-actions">
      <slot name="toolbar" />
    </div>

    <div
      v-if="state.loading || state.pageLoading"
      class="progress-indeterminate"
      role="progressbar"
      :aria-label="state.loading ? t('读取表结构…') : t('读取表数据…')"
    />
    <div
      v-if="state.loading && !state.detail"
      class="min-h-0 flex-1"
    />
    <div
      v-else-if="state.error && !state.detail"
      class="text-txt-4 grid min-h-0 flex-1 place-items-center text-center text-xs"
    >
      <div>
        <p>{{ t('表结构读取失败') }}</p>
        <AppButton
          class="mt-3"
          @click="loadDetailAndRows"
        >
          {{ t('重新加载') }}
        </AppButton>
      </div>
    </div>

    <div
      v-else-if="state.detail"
      class="flex min-h-0 flex-1"
    >
      <div class="flex min-w-0 flex-1 flex-col">
        <template v-if="state.activePanel === 'data'">
          <div
            class="database-filter-bar border-line-soft flex min-h-9 shrink-0 flex-wrap items-center gap-1.5 border-b px-2 py-1"
          >
            <AppIcon
              v-if="twilight"
              name="lucide:list-filter"
              :size="14"
              class="text-txt-3"
            />
            <div :class="twilight ? 'database-filter-input' : 'contents'">
              <div class="database-filter-column w-32">
                <AppSelect
                  :icon="twilight ? undefined : 'lucide:columns-3'"
                  v-model="filterDraft.column"
                  :label="t('筛选字段')"
                  :options="filterColumnOptions"
                  hide-label
                  compact
                  searchable
                />
              </div>
              <div class="database-filter-operator w-28">
                <AppSelect
                  :icon="twilight ? undefined : 'lucide:list-filter'"
                  v-model="filterDraft.operator"
                  :label="t('筛选方式')"
                  :options="operatorOptions"
                  hide-label
                  compact
                />
              </div>
              <AppInput
                v-if="filterNeedsValue"
                v-model="filterDraft.value"
                size="sm"
                class="min-w-28 flex-1"
                :placeholder="filterValuePlaceholder"
                @keydown.enter="applyFilter"
              />
              <AppInput
                v-if="filterNeedsRange"
                v-model="filterDraft.value2"
                size="sm"
                class="min-w-28 flex-1"
                :placeholder="t('结束值')"
                @keydown.enter="applyFilter"
              />
            </div>
            <AppButton
              size="sm"
              class="database-filter-add"
              :disabled="twilight && !filterDraft.value && filterDraft.operator === 'contains'"
              @click="applyFilter"
            >
              <AppIcon
                :name="twilight ? 'lucide:plus' : 'lucide:list-filter-plus'"
                :size="twilight ? 13 : 11"
              />
              {{ t('添加条件') }}
            </AppButton>
            <IconButton
              v-if="twilight && page?.sql"
              icon="lucide:code-xml"
              :size="14"
              :title="t('database.viewPageSql')"
              :aria-pressed="sqlVisible"
              :class="sqlVisible && 'text-violet bg-raised'"
              @click="sqlVisible = !sqlVisible"
            />
            <IconButton
              :icon="twilight ? 'lucide:list-filter-plus' : 'lucide:code'"
              :size="12"
              :title="t('WHERE 高级模式')"
              :aria-pressed="whereDraft.open"
              :class="(whereDraft.open || state.whereSql) && 'text-violet'"
              @click="whereDraft.open = !whereDraft.open"
            />
            <IconButton
              v-if="!twilight || hasActiveFilter || filterDraft.value || filterDraft.value2 || whereDraft.value"
              icon="lucide:filter-x"
              :size="12"
              :title="t('清除筛选')"
              :disabled="
                !hasActiveFilter &&
                !filterDraft.value &&
                !filterDraft.value2 &&
                !whereDraft.value
              "
              @click="clearFilter"
            />
            <span v-if="!twilight" class="bg-line-soft mx-0.5 h-4 w-px" />
            <IconButton
              icon="lucide:panel-right"
              :size="12"
              :title="viewerOpen ? t('关闭值查看器') : t('打开值查看器')"
              :aria-pressed="viewerOpen"
              :class="viewerOpen && 'text-violet'"
              @click="viewerOpen = !viewerOpen"
            />
            <span v-if="twilight" class="bg-line-strong mx-1 h-4 w-px" />
            <AppButton
              v-if="state.detail?.kind === 'table'"
              size="sm"
              :disabled="!canInsert"
              @click="insertedRows.push({})"
            >
              <AppIcon
                name="lucide:plus"
                :size="11"
              />
              {{ t('新增行') }}
            </AppButton>
            <AppButton
              size="sm"
              :variant="twilight && pendingMutationCount ? 'primary' : 'default'"
              :disabled="!pendingMutationCount || !canInsert"
              @click="requestSave()"
            >
              <AppIcon
                :name="twilight ? 'lucide:check' : 'lucide:save'"
                :size="11"
              />
              {{ t('提交') }}
              <span v-if="pendingMutationCount"
                >({{ pendingMutationCount }})</span
              >
            </AppButton>
            <IconButton
              icon="lucide:undo-2"
              :size="12"
              :title="t('放弃未提交改动')"
              :disabled="!hasChanges || state.mutationLoading || !!pendingSave"
              @click="discardChanges"
            />
            <AppButton
              v-if="discarded && !hasChanges"
              size="sm"
              :disabled="
                state.loading || state.pageLoading || state.mutationLoading
              "
              :title="t('撤销刚才的放弃，恢复当时的页面和改动')"
              @click="restoreDiscarded"
            >
              <AppIcon
                name="lucide:history"
                :size="11"
              />
              {{ t('恢复改动') }}
            </AppButton>
          </div>
          <div v-if="twilight && sqlVisible && page?.sql" class="database-sql-preview">
            <span>SQL</span>
            <DdlCode
              class="scroll-thin min-w-0 flex-1 overflow-x-auto"
              :source="page.sql"
              :kind="databaseKind"
            />
            <AppButton size="sm" @click="copyText(page.sql)">
              <AppIcon name="lucide:copy" :size="12" />{{ t('复制') }}
            </AppButton>
            <IconButton
              icon="lucide:external-link"
              :size="13"
              :title="t('发送到查询编辑器')"
              @click="emit('query', page.sql)"
            />
          </div>
          <div
            v-if="visibleFilter.filters.length || visibleFilter.whereSql"
            class="border-line-soft flex shrink-0 flex-wrap items-center gap-1 border-b px-2 py-1"
          >
            <div
              v-if="visibleFilter.filters.length > 1"
              class="border-line-soft mr-1 flex overflow-hidden rounded border"
              role="group"
              :aria-label="t('条件之间的关系')"
            >
              <AppButton
                v-for="option in [
                  { value: false, label: 'AND' },
                  { value: true, label: 'OR' },
                ]"
                :key="option.label"
                variant="bare"
                :class="
                  cn(
                    'px-1.5 py-0.5 font-mono text-[10px] transition-colors',
                    visibleFilter.matchAny === option.value
                      ? 'bg-violet/15 text-violet'
                      : 'text-txt-4 hover:bg-hover hover:text-txt-2'
                  )
                "
                :aria-pressed="visibleFilter.matchAny === option.value"
                :disabled="state.pageLoading || state.mutationLoading"
                @click="setMatchAny(option.value)"
              >
                {{ option.label }}
              </AppButton>
            </div>
            <span
              v-for="(filter, index) in visibleFilter.filters"
              :key="`${filter.column}:${filter.operator}:${index}`"
              class="database-filter-tag border-line-soft bg-raised text-txt-2 flex max-w-72 items-center gap-1 rounded border py-0.5 pr-0.5 pl-1.5 font-mono text-[10.5px]"
            >
              <span class="truncate">{{ filter.column }}</span>
              <span class="text-violet shrink-0">{{
                OPERATOR_SYMBOLS[filter.operator]
              }}</span>
              <span
                class="truncate"
                :title="filterValueText(filter)"
                >{{ filterValueText(filter) }}</span
              >
              <IconButton
                icon="lucide:x"
                :size="10"
                :title="t('移除条件')"
                :disabled="state.pageLoading || state.mutationLoading"
                @click="removeFilter(index)"
              />
            </span>
            <span
              v-if="visibleFilter.whereSql"
              class="border-violet/30 bg-violet/8 text-txt-2 max-w-96 truncate rounded border px-1.5 py-0.5 font-mono text-[10.5px]"
              :title="visibleFilter.whereSql"
              >WHERE {{ visibleFilter.whereSql }}</span
            >
          </div>
          <div
            v-if="whereDraft.open"
            class="border-line-soft flex shrink-0 items-start gap-1.5 border-b px-2 py-1"
          >
            <AppTextarea
              v-model="whereDraft.value"
              class="min-w-0 flex-1 font-mono text-[11px]"
              :rows="2"
              :label="t('WHERE 条件')"
              :placeholder="t('WHERE 后的条件，例如 age > 18 AND status = 1')"
              @keydown.ctrl.enter.prevent="applyWhere"
            />
            <AppButton
              size="sm"
              :disabled="whereDraft.value.trim() === state.whereSql"
              @click="applyWhere"
            >
              {{ t('应用') }}
            </AppButton>
          </div>

          <div class="flex min-h-0 flex-1">
          <div
            ref="scroller"
            class="scroll-thin focus-visible:ring-violet/35 relative min-h-0 min-w-0 flex-1 overflow-auto outline-none focus-visible:ring-1 focus-visible:ring-inset"
            tabindex="0"
            role="grid"
            :aria-label="t('表数据')"
            :aria-multiselectable="true"
            @scroll.passive="handleScroll"
            @pointerdown="selection.handlePointerDown"
            @keydown="selection.handleKeydown"
          >
            <div
              v-if="state.error && !state.pageLoading"
              role="alert"
              class="border-danger/30 bg-danger/10 sticky top-0 left-0 z-30 flex items-center gap-2 border-b px-3 py-1.5 text-[11px] backdrop-blur"
            >
              <AppIcon
                name="lucide:circle-alert"
                :size="12"
                class="text-danger shrink-0"
              />
              <span class="text-danger shrink-0 font-medium">{{
                t('读取表数据失败')
              }}</span>
              <span
                class="text-txt-3 min-w-0 truncate font-mono"
                :title="state.error"
                >{{ state.error }}</span
              >
              <span
                v-if="page"
                class="text-txt-4 shrink-0"
              >
                · {{ t('显示的是上一次成功读取的数据') }}</span
              >
              <div class="flex-1" />
              <AppButton
                size="sm"
                class="h-5 shrink-0"
                @click="retryRows"
              >
                <AppIcon
                  name="lucide:rotate-cw"
                  :size="10"
                />
                {{ t('重试') }}
              </AppButton>
            </div>
            <table
              v-if="page"
              :data-density="density"
              :class="
                cn(
                  'database-grid w-full border-collapse text-left font-mono text-[11px]',
                  resized && 'table-fixed',
                  (state.pageLoading || state.error) && 'stale-dim'
                )
              "
            >
              <colgroup v-if="resized">
                <col :style="{ width: twilight ? '56px' : '36px' }" />
                <col
                  v-for="(column, columnIndex) in gridColumns"
                  :key="`${column.name}:${columnIndex}`"
                  :style="{ width: `${widthOf(column.name)}px` }"
                />
              </colgroup>
              <thead
                class="database-glass-header database-glass-header--sticky"
              >
                <tr class="text-txt-3">
                  <th
                    class="border-line-soft w-9 border-r border-b px-1.5 py-1.5 text-right font-medium"
                  >
                    #
                  </th>
                  <th
                    v-for="(column, columnIndex) in gridColumns"
                    :key="`${column.name}:${columnIndex}`"
                    :data-tooltip="
                      columnComments.get(column.name) ||
                      t('按 {value0} 排序', { value0: column.name })
                    "
                    :data-column="column.name"
                    :class="
                      cn(
                        'border-line-soft hover:bg-hover focus-visible:ring-violet/45 cursor-pointer border-r border-b px-2.5 py-1.5 font-medium outline-none select-none focus-visible:ring-1 focus-visible:ring-inset',
                        !resized && 'min-w-36',
                        numericColumns[columnIndex] && 'text-right'
                      )
                    "
                    tabindex="0"
                    :aria-sort="
                      displayedQuery?.sort?.column === column.name
                        ? displayedQuery.sort.descending
                          ? 'descending'
                          : 'ascending'
                        : 'none'
                    "
                    @click="toggleSort(column.name)"
                    @keydown.enter.self.prevent="toggleSort(column.name)"
                    @keydown.space.self.prevent="toggleSort(column.name)"
                    @contextmenu.prevent="openColumnMenu($event, column.name)"
                  >
                    <span class="block truncate">
                      <span
                        v-if="twilight && numericColumns[columnIndex]"
                        class="text-txt-4 mr-1.5 text-[9px] font-normal"
                      >{{ columnTypeLabels[columnIndex] }}</span>
                      <span>{{ column.name }}</span>
                      <AppIcon
                        v-if="twilight && state.detail.primaryKey.includes(column.name)"
                        name="lucide:key-round"
                        :size="11"
                        class="text-amber ml-1.5 inline"
                        :aria-label="t('主键')"
                      />
                      <AppIcon
                        v-if="displayedQuery?.sort?.column === column.name"
                        :name="
                          displayedQuery.sort.descending
                            ? 'lucide:arrow-down'
                            : 'lucide:arrow-up'
                        "
                        :size="10"
                        class="text-violet ml-1 inline"
                      />
                      <AppIcon
                        v-if="columnHasTags(column.name)"
                        name="lucide:tag"
                        :size="10"
                        :class="
                          cn(
                            'ml-1 inline',
                            tagsVisible ? 'text-violet' : 'text-txt-4'
                          )
                        "
                        :aria-label="t('已启用标签化显示，右键可修改')"
                      />
                        <span
                          v-if="!twilight || !numericColumns[columnIndex]"
                          :title="columnTypeLabels[columnIndex]"
                          class="text-txt-4 ml-1.5 text-[9px] font-normal"
                          >{{ columnTypeLabels[columnIndex] }}</span
                        >
                    </span>
                    <AppColumnResizeHandle
                        :label="
                          t('调整“{value0}”列宽', { value0: column.name })
                        "
                      @pointerdown="beginResize(column.name, $event)"
                      @dblclick="autoFit(column.name, $event)"
                      @keydown="keyboardResize(column.name, $event)"
                    />
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-if="rowWindow.top"
                  aria-hidden="true"
                >
                  <td
                    :colspan="gridColumns.length + 1"
                    class="border-0 p-0"
                    :style="{ height: `${rowWindow.top}px` }"
                  />
                </tr>
                <DatabaseDataRow
                  v-for="{ row, index: rowIndex } in visibleRows"
                  :key="rowIndex"
                  :row="row"
                  :row-index="rowIndex"
                  :number="page.offset + rowIndex + 1"
                  :columns="gridColumns"
                  :can-edit="canEditExisting"
                  :deleted="deletedRows.has(rowIndex)"
                  :flash="flashRows.has(rowIndex)"
                  :edits="edits"
                  :editing-column="
                    editing?.row === rowIndex ? editing.column : null
                  "
                  :resized="resized"
                  :cell-styles="cellStyles"
                  :tags="visibleTagConfigs"
                  :tag-lookups="visibleTagLookups"
                    :selection-left="
                      selection.rowSelection(rowIndex)?.left ?? null
                    "
                  :selection-right="
                    selection.rowSelection(rowIndex)?.right ?? null
                  "
                  :active-column="selection.activeColumn(rowIndex)"
                  :numeric="numericColumns"
                  :json-types="jsonColumnTypes"
                  :foreign-keys="foreignKeyColumns"
                  :height-class="DENSITY_HEIGHT[density]"
                  @follow="followForeignKey(rowIndex, $event)"
                  @open="openCell(rowIndex, $event)"
                  @view="openViewer(rowIndex, $event)"
                  @edit="startEdit(rowIndex, $event)"
                  @commit="
                    (column, value) => commitEdit(rowIndex, column, value)
                  "
                  @cancel="cancelEdit"
                  @move="(column, delta) => moveEdit(rowIndex, column, delta)"
                  @context="openGridMenu($event, rowIndex)"
                />
                <tr
                  v-if="rowWindow.bottom"
                  aria-hidden="true"
                >
                  <td
                    :colspan="gridColumns.length + 1"
                    class="border-0 p-0"
                    :style="{ height: `${rowWindow.bottom}px` }"
                  />
                </tr>

                <tr
                  v-for="(_, rowIndex) in insertedRows"
                  :key="`new:${rowIndex}`"
                  class="bg-success/8 text-txt-2 motion-safe:grid-row-added"
                  @contextmenu.prevent.stop="
                    openRowMenu($event, rowIndex, true)
                  "
                >
                  <td
                    class="border-line-soft text-success border-r border-b px-1.5 py-1 text-right"
                  >
                    {{ t('NEW') }}
                  </td>
                  <td
                    v-for="column in state.detail.columns"
                    :key="column.name"
                    class="group/cell border-line-soft relative border-r border-b p-0 last:border-r-0"
                  >
                    <DatabaseValueInput
                      :disabled="!canInsert"
                      :model-value="insertedValue(rowIndex, column.name) ?? ''"
                      :data-type="column.dataType"
                      :placeholder="
                        column.autoIncrement
                          ? t('自动生成')
                          : insertedValue(rowIndex, column.name) === null
                            ? 'NULL'
                            : ''
                      "
                      @update:model-value="
                        setInsertedValue(rowIndex, column.name, $event)
                      "
                    />
                    <AppButton
                      v-if="column.nullable"
                      variant="bare"
                      class="bg-raised text-txt-4 hover:text-violet absolute top-1/2 hidden -translate-y-1/2 rounded px-1 text-[9px] group-focus-within/cell:block"
                      :class="
                        /date|time/i.test(column.dataType)
                          ? 'right-8'
                          : 'right-1'
                      "
                      :title="t('设为 NULL')"
                      :disabled="!canInsert"
                      @click="setInsertedValue(rowIndex, column.name, null)"
                      >NULL</AppButton
                    >
                  </td>
                </tr>
              </tbody>
            </table>
            <div
              v-if="
                page &&
                !page.rows.length &&
                !insertedRows.length &&
                !state.pageLoading &&
                !state.error
              "
              class="text-txt-4 flex flex-col items-center gap-3 py-12 text-xs"
            >
              <AppIcon
                :name="hasActiveFilter ? 'lucide:filter-x' : 'lucide:inbox'"
                :size="20"
              />
              {{ emptyMessage }}
              <AppButton
                v-if="hasActiveFilter"
                size="sm"
                @click="clearFilter"
              >
                {{ t('清除筛选') }}
              </AppButton>
            </div>
          </div>
          <DatabaseValueViewer
            v-if="viewerOpen"
            :cell-key="viewerCell?.key ?? null"
            :column="viewerCell?.name"
            :table-name="object.name"
            :column-comment="viewerCell?.comment"
            :notes-scope="viewerCell?.notesScope"
            :data-type="viewerCell?.dataType"
            :value="viewerCell?.value ?? null"
            :editable="viewerCell?.editable"
            :nullable="viewerCell?.nullable"
            @save="saveViewerValue"
            @close="viewerOpen = false"
          />
          </div>

          <footer
            class="database-grid-footer border-line-soft text-txt-3 flex min-h-8 shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 border-t px-2.5 py-1 text-[10.5px]"
          >
            <div :class="twilight ? 'database-pagination' : 'contents'">
              <IconButton
                icon="lucide:chevron-left"
                :size="12"
                :title="t('上一页')"
                :disabled="pageNumber <= 1 || state.pageLoading || state.mutationLoading"
                @click="goToPage(pageNumber - 1)"
              />
              <DatabasePageJump
                :page="pageNumber"
                :total-pages="pageCount"
                :page-size="Number(pageSizeModel)"
                :disabled="!page || state.loading || state.pageLoading || state.mutationLoading"
                @jump="goToPage"
              />
              <IconButton
                icon="lucide:chevron-right"
                :size="12"
                :title="t('下一页')"
                :disabled="!page?.hasMore || state.pageLoading || state.mutationLoading"
                @click="goToPage(pageNumber + 1)"
              />
            </div>
            <div class="w-25">
              <AppSelect
                :icon="twilight ? undefined : 'lucide:list-ordered'"
                v-model="pageSizeModel"
                :label="t('分页大小')"
                :disabled="state.pageLoading || state.mutationLoading"
                :options="pageSizeOptions"
                hide-label
                compact
              />
            </div>
            <span class="text-txt-4 ml-1">
              {{ t('common.rows', { count: page?.rows.length ?? 0 }) }} ·
              {{ page?.elapsedMs ?? 0 }} ms
            </span>
            <AppButton
              variant="bare"
              class="text-txt-4 hover:bg-hover hover:text-txt-2 ml-1 rounded px-1.5 py-1"
              :disabled="state.countLoading"
              :title="t('统计总行数')"
              @click="calculateCount"
            >
              <span v-if="hasActiveFilter">{{ t('全表') }} · </span>
              <template v-if="twilight && !state.countLoading && state.exactCount === null && estimatedCount != null">
                {{ t('约 {value0} 行', { value0: estimatedCount.toLocaleString() }) }}
                <span class="text-accent ml-1">{{ t('精确统计') }}</span>
              </template>
              <template v-else>{{
                state.countLoading
                  ? t('统计中…')
                  : state.exactCount !== null
                    ? t('精确 {value0} 行', {
                        value0: state.exactCount.toLocaleString(),
                      })
                    : estimatedCount !== null && estimatedCount !== undefined
                      ? t('约 {value0} 行 · 点此精确统计', {
                          value0: estimatedCount.toLocaleString(),
                        })
                      : t('统计总行数')
              }}</template>
            </AppButton>
            <span
              v-if="selection.stats.value"
              class="text-txt-3 ml-1 truncate tabular-nums"
              aria-live="polite"
            >
              {{
                t('已选 {value0} 格', { value0: selection.stats.value.cells })
              }}
              <template v-if="selection.stats.value.numbers">
                · {{ t('求和') }}
                {{ formatGridNumber(selection.stats.value.sum) }} ·
                {{ t('平均') }}
                {{ formatGridNumber(selection.stats.value.average) }}
              </template>
            </span>
            <slot
              name="status"
              :embedded="true"
            />
            <div
              v-if="!$slots.status"
              class="flex-1"
            />
            <IconButton
              :icon="densityIcon"
              :size="12"
              :title="t('行密度：{value0}', { value0: densityLabel })"
              @click="cycleDensity"
            />
            <AppButton
              v-if="page?.sql"
              variant="bare"
              class="text-txt-4 hover:bg-hover hover:text-txt-2 rounded px-1.5 py-1 font-mono"
              :title="twilight ? t('database.viewPageSql') : t('复制本页实际 SQL')"
              :aria-pressed="twilight ? sqlVisible : undefined"
              @click="twilight ? (sqlVisible = !sqlVisible) : copyText(page.sql)"
            >
              <AppIcon v-if="twilight" name="lucide:code-xml" :size="13" />
              SQL
            </AppButton>
            <IconButton
              v-if="!twilight && page?.sql"
              icon="lucide:external-link"
              :size="11"
              :title="t('发送到查询编辑器')"
              @click="emit('query', page.sql)"
            />
          </footer>
        </template>

        <TwilightTableMetadata
          v-else-if="twilight"
          :panel="state.activePanel"
          :detail="state.detail"
          :kind="databaseKind"
          @copy="copyText"
          @query="emit('query', $event)"
          @reference="emit('openRelated', { ...$event, filters: [] })"
        />

        <div
          v-else-if="state.activePanel === 'columns'"
          class="scroll-thin min-h-0 flex-1 overflow-auto"
        >
          <table class="w-full border-collapse text-left text-[11px]">
            <thead
              class="database-glass-header database-glass-header--sticky text-txt-3"
            >
              <tr>
                <th class="border-line-soft border-b px-3 py-2 font-medium">
                  {{ t('字段') }}
                </th>
                <th class="border-line-soft border-b px-3 py-2 font-medium">
                  {{ t('类型') }}
                </th>
                <th class="border-line-soft border-b px-3 py-2 font-medium">
                  {{ t('约束') }}
                </th>
                <th class="border-line-soft border-b px-3 py-2 font-medium">
                  {{ t('默认值') }}
                </th>
                <th class="border-line-soft border-b px-3 py-2 font-medium">
                  {{ t('备注') }}
                </th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="column in state.detail.columns"
                :key="column.name"
                class="hover:bg-hover"
              >
                <td
                  class="border-line-soft text-txt border-b px-3 py-2 font-mono"
                >
                  <AppIcon
                    v-if="column.primaryKey"
                    name="lucide:key-round"
                    :size="11"
                    class="text-amber mr-1.5 inline"
                  />{{ column.name }}
                </td>
                <td
                  class="border-line-soft text-blue border-b px-3 py-2 font-mono"
                >
                  {{ column.dataType }}
                </td>
                <td class="border-line-soft text-txt-3 border-b px-3 py-2">
                  {{ column.nullable ? 'NULL' : 'NOT NULL'
                  }}<span v-if="column.autoIncrement">
                    · {{ t('自动生成') }}</span
                  >
                </td>
                <td
                  class="border-line-soft text-txt-3 max-w-64 truncate border-b px-3 py-2 font-mono"
                  :title="column.defaultValue ?? ''"
                >
                  {{ column.defaultValue ?? '—' }}
                </td>
                <td
                  class="border-line-soft text-txt-3 max-w-64 truncate border-b px-3 py-2"
                  :title="column.comment ?? ''"
                >
                  {{ column.comment ?? '—' }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div
          v-else-if="state.activePanel === 'indexes'"
          class="scroll-thin min-h-0 flex-1 overflow-auto p-3"
        >
          <div
            v-if="!state.detail.indexes.length"
            class="text-txt-4 text-xs"
          >
            {{ t('没有索引') }}
          </div>
          <div
            v-for="index in state.detail.indexes"
            :key="index.name"
            class="border-line-soft bg-card mb-2 rounded-lg border p-3"
          >
            <div class="text-txt flex items-center gap-2 text-xs">
              <AppIcon
                :name="index.primary ? 'lucide:key-round' : 'lucide:list-tree'"
                :size="13"
                :class="index.primary ? 'text-amber' : 'text-violet'"
              />{{ index.name
              }}<span
                v-if="index.primary"
                class="badge"
                >PRIMARY</span
              ><span
                v-else-if="index.unique"
                class="badge"
                >UNIQUE</span
              >
            </div>
            <p class="text-txt-3 mt-1.5 font-mono text-[10.5px]">
              {{ index.columns.join(', ') }}
            </p>
          </div>
        </div>

        <div
          v-else-if="state.activePanel === 'relations'"
          class="scroll-thin min-h-0 flex-1 overflow-auto p-3"
        >
          <div
            v-if="!state.detail.foreignKeys.length"
            class="text-txt-4 text-xs"
          >
            {{ t('没有外键') }}
          </div>
          <div
            v-for="foreignKey in state.detail.foreignKeys"
            :key="foreignKey.name"
            class="border-line-soft bg-card mb-2 rounded-lg border p-3 text-[11px]"
          >
            <div class="text-txt flex items-center gap-2">
              <AppIcon
                name="lucide:git-branch"
                :size="13"
                class="text-violet"
              />{{ foreignKey.name }}
            </div>
            <p class="text-txt-3 mt-1.5 font-mono">
              ({{ foreignKey.columns.join(', ') }}) →
              {{ foreignKey.referencedSchema }}.{{
                foreignKey.referencedTable
              }}
              ({{ foreignKey.referencedColumns.join(', ') }})
            </p>
          </div>
        </div>

        <div
          v-else
          class="scroll-thin bg-terminal relative min-h-0 flex-1 overflow-auto p-4"
        >
          <AppButton
            size="sm"
            class="absolute top-3 right-3"
            @click="copyText(state.detail.ddl)"
            ><AppIcon
              name="lucide:copy"
              :size="11"
            />
            {{ t('复制 DDL') }}
          </AppButton>
          <DdlCode
            v-if="state.detail.ddl"
            :source="state.detail.ddl"
            :kind="databaseKind"
          />
          <p
            v-else
            class="text-term-fg pr-24 text-xs"
          >
            {{ t('无法生成 DDL') }}
          </p>
        </div>
      </div>

      <aside
        v-if="isView"
        class="border-line-soft bg-panel scroll-thin w-76 shrink-0 overflow-y-auto border-l p-3"
      >
        <h3 class="text-txt mb-2 text-[12px] font-medium">
          {{ t('视图信息') }}
        </h3>
        <dl
          class="border-line-soft bg-card grid grid-cols-[88px_minmax(0,1fr)] gap-x-2 gap-y-2 rounded-lg border p-3 text-[10.5px]"
        >
          <dt class="text-txt-4">{{ t('名称') }}</dt>
          <dd
            class="text-txt-2 truncate"
            :title="object.name"
          >
            {{ object.name }}
          </dd>
          <dt class="text-txt-4">{{ t('数据库') }}</dt>
          <dd class="text-txt-2 truncate">{{ object.schema }}</dd>
          <dt class="text-txt-4">{{ t('创建时间') }}</dt>
          <dd class="text-txt-3">{{ object.createdAt || '—' }}</dd>
          <dt class="text-txt-4">{{ t('更新时间') }}</dt>
          <dd class="text-txt-3">{{ object.updatedAt || '—' }}</dd>
          <dt class="text-txt-4">{{ t('注释') }}</dt>
          <dd class="text-txt-3 break-words">{{ object.comment || '—' }}</dd>
        </dl>

        <h3 class="text-txt mt-4 mb-2 text-[12px] font-medium">
          {{ t('字段信息') }}
        </h3>
        <div class="border-line-soft overflow-hidden rounded-lg border">
          <table class="w-full border-collapse text-left text-[10.5px]">
            <thead
              class="database-glass-header database-glass-header--card text-txt-3"
            >
              <tr>
                <th class="border-line-soft border-b px-2 py-1.5 font-medium">
                  {{ t('字段名') }}
                </th>
                <th class="border-line-soft border-b px-2 py-1.5 font-medium">
                  {{ t('类型') }}
                </th>
                <th class="border-line-soft border-b px-2 py-1.5 font-medium">
                  {{ t('可空') }}
                </th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="column in state.detail.columns"
                :key="`view:${column.name}`"
              >
                <td
                  class="border-line-soft text-txt-2 border-b px-2 py-1.5 font-mono"
                >
                  {{ column.name }}
                </td>
                <td
                  class="border-line-soft text-txt-3 border-b px-2 py-1.5 font-mono"
                >
                  {{ column.dataType }}
                </td>
                <td class="border-line-soft text-txt-3 border-b px-2 py-1.5">
                  {{ column.nullable ? t('是') : t('否') }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </aside>
    </div>

    <slot
      v-if="state.activePanel !== 'data' || !state.detail"
      name="status"
      :embedded="false"
    />

    <AppConfirmDialog
      :open="!!pendingSave"
      :title="t('提交数据改动？')"
      :description="
        t(
          '将以单个事务提交 {value0} 项改动{value1}。任一语句失败会整体回滚。',
          {
            value0: pendingMutationCount,
            value1: deleteCount
              ? t('，其中删除 {value0} 行', { value0: deleteCount })
              : '',
          }
        )
      "
      :confirm-label="t('提交改动')"
      :danger="deleteCount > 0"
      @close="cancelSave"
      @confirm="commitChanges"
    >
      <pre
        v-if="previewStatements.length"
        class="scroll-thin bg-terminal border-line-soft text-txt-2 mt-2.5 max-h-48 overflow-auto rounded-md border p-2 font-mono text-[10.5px] leading-4 whitespace-pre-wrap select-text"
        >{{ previewText }}</pre>
    </AppConfirmDialog>
    <AppConfirmDialog
      :open="guardOpen"
      :title="t('有未提交的改动')"
      :description="
        t(
          '当前页有 {value0} 项未提交改动，继续操作会丢失它们。可以先提交，或放弃后继续（放弃后可撤销一次）。',
          { value0: pendingMutationCount || insertedRows.length }
        )
      "
      :confirm-label="t('放弃并继续')"
      danger
      @close="closeGuard"
      @confirm="discardAndContinue"
    >
      <AppButton
        size="sm"
        class="mt-2.5"
        :disabled="state.mutationLoading"
        @click="commitAndContinue"
      >
        <AppIcon
          name="lucide:save"
          :size="11"
        />
        {{ t('提交并继续') }}
      </AppButton>
    </AppConfirmDialog>
    <DatabaseGridContextMenu
      :open="gridMenu.open"
      :x="gridMenu.x"
      :y="gridMenu.y"
      :can-filter="menuCanFilter"
      :can-edit="canEditExisting"
      :can-insert="canInsert"
      :can-follow="menuCanFollow"
      :referencing="menuReferencing"
      :deleted="menuRangeDeleted"
      @close="gridMenu.open = false"
      @select="handleGridAction"
    />
    <AppContextMenu
      :open="rowMenu.open"
      :x="rowMenu.x"
      :y="rowMenu.y"
      :items="rowMenuItems"
      :label="t('数据行操作')"
      @close="rowMenu.open = false"
      @select="handleRowAction"
    />
    <AppContextMenu
      :open="columnMenu.open"
      :x="columnMenu.x"
      :y="columnMenu.y"
      :items="columnMenuItems"
      :label="columnMenu.column"
      @close="columnMenu.open = false"
      @select="handleColumnAction"
    />
    <DatabaseColumnTagDialog
      :open="tagDialog.open"
      :column="tagDialog.column"
      :initial="tagDialogInitial"
      :sample-values="tagDialogSamples"
      @close="tagDialog.open = false"
      @submit="saveColumnTags"
    />
  </section>
</template>
