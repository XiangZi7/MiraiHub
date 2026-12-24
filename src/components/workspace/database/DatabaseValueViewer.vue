<script setup lang="ts">
import { jsonLanguage } from '@codemirror/lang-json'
import {
  useElementSize,
  useEventListener,
  useParentElement,
  useStorage,
} from '@vueuse/core'
import {
  computed,
  onBeforeUnmount,
  reactive,
  shallowRef,
  useId,
  useTemplateRef,
  watch,
  type CSSProperties,
} from 'vue'
import { useI18n } from 'vue-i18n'
import CodeEditor from '@/components/operations/CodeEditor.vue'
import AppButton from '@/components/ui/AppButton.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppResizeHandle from '@/components/ui/AppResizeHandle.vue'
import IconButton from '@/components/ui/IconButton.vue'
import DatabaseAdPolicyOverview from '@/components/workspace/database/DatabaseAdPolicyOverview.vue'
import DatabaseJsonFieldNotes from '@/components/workspace/database/DatabaseJsonFieldNotes.vue'
import { usePointerDeferredStorage } from '@/composables/useAgentPaneWidth'
import { toast } from '@/composables/useToast'
import { copyText } from '@/utils/clipboard'
import { cn } from '@/utils/cn'
import { databaseAdPolicyOverview } from '@/utils/database-ad-policy-overview'
import { decodeBinaryValue, isBinaryValue } from '@/utils/database-grid'
import {
  databaseJsonFieldAt,
  setDatabaseJsonBooleanAtPath,
} from '@/utils/database-json-fields'
import { isJsonType, validateDatabaseJson } from '@/utils/database-value'

const { t, locale } = useI18n()

type ViewerTab = 'overview' | 'text' | 'json' | 'hex' | 'image'

/** 十六进制视图最多展示的字节数，超大 BLOB 不把 DOM 撑爆。 */
const HEX_LIMIT = 4096
const JSON_LINE_LIMIT = 5000

const props = defineProps<{
  /** 当前单元格的标识，用于区分选择切换时各单元格的草稿。 */
  cellKey: string | null
  column?: string
  tableName?: string
  columnComment?: string
  notesScope?: string
  dataType?: string
  value: string | null
  editable?: boolean
  nullable?: boolean
}>()

const emit = defineEmits<{
  save: [value: string | null, cellKey: string]
  close: []
}>()

const viewer = useTemplateRef<HTMLElement>('viewer')
const viewerId = useId()
const defaultWidth = 320
const widthKey = computed(() => 'miraihub:database-value-viewer-width')
const preferredWidth = usePointerDeferredStorage(
  useStorage(widthKey, defaultWidth),
  widthKey
)
const { width: containerWidth } = useElementSize(useParentElement(viewer))
const availableWidth = computed(() => Math.floor(containerWidth.value || 800))
const minWidth = computed(() =>
  Math.min(240, Math.floor(availableWidth.value / 2))
)
const maxWidth = computed(
  () =>
    availableWidth.value - Math.min(240, Math.floor(availableWidth.value / 3))
)
/** 根据表格所在区域限制查看器宽度，临时缩小区域时保留用户的宽度偏好。 */
const viewerWidth = computed({
  get: () => {
    const preferred = Number.isFinite(preferredWidth.value)
      ? preferredWidth.value
      : defaultWidth
    return Math.min(maxWidth.value, Math.max(minWidth.value, preferred))
  },
  set: (width: number) => {
    preferredWidth.value = width
  },
})

const draft = shallowRef(props.value ?? '')
let baseline = props.value ?? ''
const activeTab = shallowRef<ViewerTab>('text')
const isAdPolicy = computed(
  () => props.tableName === 'minis_ad_config' && props.column === 'policy'
)
const savedAdPolicyGroups = computed(() =>
  isAdPolicy.value && props.value !== null
    ? databaseAdPolicyOverview(props.value, locale.value)
    : []
)

const columnComment = computed(() => props.columnComment?.trim() ?? '')
const columnCommentId = useId()
const columnCommentPanel = useTemplateRef<HTMLElement>('columnCommentPanel')
const columnCommentPosition = shallowRef<CSSProperties>({})

/** 在值查看器标题旁定位备注，窗口底部空间不足时向上展开。 */
function positionColumnComment(event: MouseEvent): void {
  const pane = viewer.value?.getBoundingClientRect()
  if (!pane) return
  const trigger = (event.currentTarget as HTMLElement).getBoundingClientRect()
  const gutter = 8
  const width = Math.min(340, pane.width - 2 * gutter)
  const right = Math.min(pane.right, window.innerWidth) - gutter
  const roomBelow = window.innerHeight - trigger.bottom - 2 * gutter
  const roomAbove = trigger.top - 2 * gutter
  const openAbove = roomBelow < 140 && roomAbove > roomBelow
  columnCommentPosition.value = {
    left: Math.max(gutter, right - width) + 'px',
    width: width + 'px',
    top: openAbove ? undefined : trigger.bottom + gutter + 'px',
    bottom: openAbove
      ? window.innerHeight - trigger.top + gutter + 'px'
      : undefined,
    maxHeight: Math.min(240, openAbove ? roomAbove : roomBelow) + 'px',
  }
}

/** 切换单元格或调整窗口时收起备注。 */
function closeColumnComment(): void {
  columnCommentPanel.value?.hidePopover()
}

watch(
  [() => props.cellKey, columnComment, activeTab, viewerWidth],
  closeColumnComment
)
useEventListener('resize', closeColumnComment)

const binary = computed(() => isBinaryValue(props.value, props.dataType))
const bytes = computed<Uint8Array | null>(() => {
  if (props.value === null) return null
  return binary.value
    ? decodeBinaryValue(props.value)
    : new TextEncoder().encode(props.value)
})
/** 后端写入时不解码 base64，二进制值只读，避免把编码文本当内容写回。 */
const textEditable = computed(() => Boolean(props.editable) && !binary.value)
const dirty = computed(() => textEditable.value && draft.value !== baseline)

const imageMime = computed(() => {
  const data = binary.value ? bytes.value : null
  if (!data || data.length < 12) return ''
  const hex = Array.from(data.subarray(0, 12), byte =>
    byte.toString(16).padStart(2, '0')
  ).join('')
  if (hex.startsWith('89504e47')) return 'image/png'
  if (hex.startsWith('ffd8ff')) return 'image/jpeg'
  if (hex.startsWith('47494638')) return 'image/gif'
  if (hex.startsWith('424d')) return 'image/bmp'
  if (hex.startsWith('52494646') && hex.slice(16, 24) === '57454250')
    return 'image/webp'
  return ''
})
const imageUrl = computed(() =>
  imageMime.value && props.value
    ? `data:${imageMime.value};base64,${props.value.slice(7)}`
    : ''
)

/* ---------- JSON ---------- */

const jsonParser = jsonLanguage.parser.configure({ strict: true })
const jsonScalarTones = new Map([
  ['String', 'text-success'],
  ['Number', 'text-blue'],
  ['True', 'text-amber'],
  ['False', 'text-amber'],
  ['Null', 'text-amber'],
])

// JSON 列支持标量，普通文本只在内容是有效对象或数组时提供结构化视图。
const parsedJson = computed(() => {
  const source = props.value?.trim()
  if (!source || binary.value) return null
  if (!isJsonType(props.dataType) && !/^[[{]/u.test(source)) return null
  try {
    return { source, tree: jsonParser.parse(source) }
  } catch {
    return null
  }
})

const jsonEditable = computed(
  () => textEditable.value && (isJsonType(props.dataType) || !!parsedJson.value)
)
const editingJson = computed(
  () => activeTab.value === 'json' && jsonEditable.value
)
const editingOverview = computed(
  () => activeTab.value === 'overview' && jsonEditable.value
)
const usingJsonDraft = computed(
  () => editingJson.value || editingOverview.value
)
const jsonEditor = useTemplateRef<InstanceType<typeof CodeEditor>>('jsonEditor')
const validationId = useId()
const jsonError = shallowRef<ReturnType<typeof validateDatabaseJson>>(null)
const jsonDrafts = reactive(
  new Map<string, { value: string | null; text: string }>()
)
const jsonBaseline = computed(() =>
  parsedJson.value ? formattedJson() : (props.value ?? '')
)

// 概览与 JSON 编辑器共用同一单元格的草稿，应用后才进入表格待提交改动。
const jsonDraft = computed({
  get() {
    const saved = props.cellKey ? jsonDrafts.get(props.cellKey) : undefined
    return saved && saved.value === props.value
      ? saved.text
      : jsonBaseline.value
  },
  set(text: string) {
    const key = props.cellKey
    if (!key) return
    jsonError.value = null
    if (text === jsonBaseline.value) jsonDrafts.delete(key)
    else jsonDrafts.set(key, { value: props.value, text })
  },
})
const jsonCaret = shallowRef<{ line: number; column: number } | null>(null)
const previewFieldOffset = shallowRef<number | null>(null)
const jsonLineOffsets = computed(() => [
  0,
  ...Array.from(
    jsonDraft.value.matchAll(/\r\n?|\n/gu),
    newline => newline.index + newline[0].length
  ),
])
const currentJsonField = computed(() => {
  if (!props.notesScope || activeTab.value !== 'json') return null
  if (editingJson.value) {
    const caret = jsonCaret.value
    if (!caret) return null
    const lineStart = jsonLineOffsets.value[caret.line - 1]
    if (lineStart === undefined) return null
    return databaseJsonFieldAt(jsonDraft.value, lineStart + caret.column - 1)
  }
  const offset = previewFieldOffset.value
  return offset === null || !parsedJson.value
    ? null
    : databaseJsonFieldAt(parsedJson.value.source, offset)
})

/** 同步编辑器光标位置，以便按当前草稿查找对应的 JSON 字段。 */
function updateJsonCaret(line: number, column: number): void {
  if (props.notesScope) jsonCaret.value = { line, column }
}

const jsonDirty = computed(() => jsonDraft.value !== jsonBaseline.value)
const adPolicyGroups = computed(() =>
  isAdPolicy.value && jsonEditable.value && jsonDirty.value
    ? databaseAdPolicyOverview(jsonDraft.value, locale.value)
    : savedAdPolicyGroups.value
)
const hasAdPolicyOverview = computed(
  () => savedAdPolicyGroups.value.length > 0 || adPolicyGroups.value.length > 0
)
const adPolicyNotes = computed(
  () =>
    new Map(
      (adPolicyGroups.value.length
        ? adPolicyGroups.value
        : savedAdPolicyGroups.value
      ).flatMap(group =>
        group.fields.map(field => [field.path, field] as const)
      )
    )
)
const canApply = computed(() =>
  usingJsonDraft.value
    ? jsonDirty.value &&
      (!editingOverview.value || adPolicyGroups.value.length > 0)
    : !jsonEditable.value && dirty.value
)

/** 概览只改当前单元格草稿中已有的布尔值，应用后才更新表格。 */
function updateAdPolicySwitch(path: string, checked: boolean): void {
  if (!editingOverview.value || !props.cellKey || !adPolicyGroups.value.length)
    return
  const field = adPolicyNotes.value.get(path)
  if (
    field?.checked === undefined ||
    field.checked === checked ||
    field.switchDisabledReason
  )
    return
  const updated = setDatabaseJsonBooleanAtPath(jsonDraft.value, path, checked)
  if (updated !== null) jsonDraft.value = updated
}

interface JsonLine {
  offset: number
  depth: number
  key?: string
  text: string
  tone: string
  foldable?: boolean
  selectable?: boolean
  collapsed?: boolean
}

const collapsed = reactive(new Set<number>())

/** 按语法树的原文位置生成预览行，保留数字精度、转义写法及重复属性。 */
function buildJsonLines(ignoreCollapse: boolean, limit: number): JsonLine[] {
  const document = parsedJson.value
  if (!document) return []
  const { source, tree } = document
  const cursor = tree.cursor()
  const lines: JsonLine[] = []
  let depth = 0
  let key: string | undefined
  let enterChildren = true

  do {
    const { name, from, to } = cursor
    enterChildren = true

    if (name === 'PropertyName') {
      key = source.slice(from, to)
      continue
    }
    if (name === ',') {
      const previous = lines.at(-1)
      if (previous) previous.text += ','
      continue
    }

    const opening = name === '{' || name === '['
    const closing = name === '}' || name === ']'
    const scalarTone = jsonScalarTones.get(name)
    if (!opening && !closing && !scalarTone) continue
    if (closing) depth -= 1

    const close = name === '{' ? '}' : ']'
    const empty = opening && cursor.node.nextSibling?.name === close
    const folded = opening && !ignoreCollapse && collapsed.has(from)
    const token = source.slice(from, to)

    lines.push({
      offset: from,
      depth,
      key,
      text: empty ? `${token}${close}` : folded ? `${token} … ${close}` : token,
      tone: scalarTone ?? (folded ? 'text-txt-4' : 'text-txt-2'),
      foldable: opening && !empty,
      selectable: depth > 0 && !closing,
      collapsed: folded,
    })
    key = undefined

    if (empty || folded) {
      // 回到容器节点，再跳过其后代，折叠的大数组也不用遍历所有元素。
      cursor.parent()
      enterChildren = false
    } else if (opening) depth += 1
  } while (lines.length < limit && cursor.next(enterChildren))

  return lines
}

const jsonLines = computed(() =>
  activeTab.value === 'json' && !editingJson.value
    ? buildJsonLines(false, JSON_LINE_LIMIT + 1)
    : []
)

/** 使用原始字符位置折叠容器，重复键也能分别展开。 */
function toggleFold(offset: number): void {
  if (collapsed.has(offset)) collapsed.delete(offset)
  else collapsed.add(offset)
}

/** 生成完整的两空格缩进文本，当前折叠状态及预览行数上限不影响内容。 */
function formattedJson(): string {
  return buildJsonLines(true, Number.POSITIVE_INFINITY)
    .map(
      line =>
        `${'  '.repeat(line.depth)}${line.key === undefined ? '' : `${line.key}: `}${line.text}`
    )
    .join('\n')
}

/* ---------- 十六进制 ---------- */

const hexRows = computed(() => {
  if (activeTab.value !== 'hex' || !bytes.value) return []
  const data = bytes.value.subarray(0, HEX_LIMIT)
  const rows: Array<{ offset: string; hex: string; ascii: string }> = []
  for (let start = 0; start < data.length; start += 16) {
    const chunk = data.subarray(start, start + 16)
    rows.push({
      offset: start.toString(16).padStart(8, '0'),
      hex: Array.from(chunk, byte => byte.toString(16).padStart(2, '0')).join(
        ' '
      ),
      ascii: Array.from(chunk, byte =>
        byte >= 0x20 && byte < 0x7f ? String.fromCharCode(byte) : '.'
      ).join(''),
    })
  }
  return rows
})

/* ---------- 切换单元格与写回 ---------- */

const tabs = computed(() => {
  const list: Array<{ id: ViewerTab; label: string }> = []
  if (hasAdPolicyOverview.value)
    list.push({ id: 'overview', label: t('配置概览') })
  if (parsedJson.value || jsonEditable.value)
    list.push({ id: 'json', label: 'JSON' })
  if (!binary.value)
    list.push({
      id: 'text',
      label: parsedJson.value || jsonEditable.value ? t('原始文本') : t('文本'),
    })
  if (imageMime.value) list.push({ id: 'image', label: t('图片') })
  if (bytes.value) list.push({ id: 'hex', label: t('十六进制') })
  return list
})

/** 优先展示可识别的广告配置，其余字段沿用对应的原始值视图。 */
function defaultTab(): ViewerTab {
  if (hasAdPolicyOverview.value) return 'overview'
  if (imageMime.value) return 'image'
  if (binary.value) return 'hex'
  return parsedJson.value || jsonEditable.value ? 'json' : 'text'
}

function flush(key: string | null | undefined): void {
  if (key && dirty.value) emit('save', draft.value, key)
}

watch(
  () => props.cellKey,
  (_, previous) => {
    // 这里 dirty 看的是新单元格的 editable；草稿只可能在可编辑时被改过，直接比较基线
    if (previous && draft.value !== baseline)
      emit('save', draft.value, previous)
    baseline = props.value ?? ''
    draft.value = baseline
    collapsed.clear()
    jsonCaret.value = null
    previewFieldOffset.value = null
    jsonError.value = null
    activeTab.value = defaultTab()
  }
)
watch(
  () => props.value,
  value => {
    baseline = value ?? ''
    draft.value = baseline
    collapsed.clear()
    previewFieldOffset.value = null
    jsonError.value = null
    if (!tabs.value.some(tab => tab.id === activeTab.value))
      activeTab.value = defaultTab()
  }
)
activeTab.value = defaultTab()
onBeforeUnmount(() => flush(props.cellKey))

/** 将通过语法校验的 JSON 草稿或普通文本记为本页待提交改动。 */
function apply(): void {
  const key = props.cellKey
  if (!key || !canApply.value) return
  if (usingJsonDraft.value) {
    const text = jsonDraft.value
    jsonError.value = validateDatabaseJson(text)
    if (jsonError.value) {
      jsonEditor.value?.focus()
      return
    }
    jsonDrafts.delete(key)
    emit('save', text, key)
  } else emit('save', draft.value, key)
}

/** 将可空字段设为数据库 NULL，并清除该单元格的 JSON 草稿。 */
function setNull(): void {
  if (!props.cellKey || !props.editable || !props.nullable) return
  jsonDrafts.delete(props.cellKey)
  jsonError.value = null
  baseline = ''
  draft.value = ''
  emit('save', null, props.cellKey)
}

/** 还原当前编辑器的草稿，保留已经应用的表格值。 */
function revert(): void {
  if (usingJsonDraft.value) jsonDraft.value = jsonBaseline.value
  else draft.value = baseline
}

/** 按所用入口复制原始单元格值或完整的格式化 JSON，不改动编辑草稿。 */
async function copyValue(formatted = false): Promise<void> {
  try {
    await copyText(formatted ? formattedJson() : (props.value ?? 'NULL'))
    toast.success(t('已复制到剪贴板'))
  } catch {
    toast.error(t('复制失败，请检查剪贴板权限'))
  }
}

const lengthLabel = computed(() => {
  if (props.value === null) return 'NULL'
  const size = bytes.value?.length ?? 0
  return binary.value
    ? t('{value0} 字节', { value0: size.toLocaleString() })
    : t('{value0} 字符 · {value1} 字节', {
        value0: props.value.length.toLocaleString(),
        value1: size.toLocaleString(),
      })
})
</script>

<template>
  <aside
    :id="viewerId"
    ref="viewer"
    class="database-value-viewer border-line-soft bg-panel relative flex min-w-0 shrink-0 flex-col border-l"
    :style="{ width: `${viewerWidth}px` }"
    :aria-label="t('值查看器')"
  >
    <AppResizeHandle
      v-model="viewerWidth"
      class="value-viewer-resize"
      pane-side="right"
      :min="minWidth"
      :max="maxWidth"
      :label="t('调整值查看器宽度')"
      :aria-controls="viewerId"
    />
    <header
      class="border-line-soft flex h-8 shrink-0 items-center gap-1 border-b pr-1 pl-2.5"
    >
      <span class="text-txt min-w-0 flex-1 truncate font-mono text-[11px]">{{
        activeTab === 'overview' ? t('广告配置') : (column ?? t('值查看器'))
      }}</span>
      <AppButton
        v-if="cellKey && columnComment"
        variant="bare"
        class="text-txt-3 hover:bg-hover hover:text-txt focus-visible:ring-violet h-6 shrink-0 gap-1 rounded px-1.5 text-[11px] whitespace-nowrap focus-visible:ring-1"
        :popovertarget="columnCommentId"
        @click="positionColumnComment"
      >
        <AppIcon
          name="lucide:message-square-text"
          :size="12"
          aria-hidden="true"
        />
        {{ t('字段备注') }}
      </AppButton>
      <div
        v-if="cellKey && columnComment"
        :id="columnCommentId"
        ref="columnCommentPanel"
        popover="auto"
        role="region"
        :aria-label="t('字段备注')"
        tabindex="0"
        autofocus
        class="floating-surface scroll-thin border-line-strong bg-panel text-txt-2 shadow-pop fixed inset-auto m-0 max-w-[calc(100vw-16px)] overflow-auto rounded-lg border px-3 py-2.5 text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap select-text"
        :style="columnCommentPosition"
      >
        {{ columnComment }}
      </div>
      <IconButton
        v-if="cellKey && parsedJson"
        icon="lucide:clipboard-copy"
        :size="12"
        :title="t('复制格式化 JSON')"
        @click="copyValue(true)"
      />
      <IconButton
        icon="lucide:copy"
        :size="12"
        :title="t('复制值')"
        :disabled="!cellKey"
        @click="copyValue()"
      />
      <IconButton
        icon="lucide:x"
        :size="12"
        :title="t('关闭值查看器')"
        @click="emit('close')"
      />
    </header>

    <div
      v-if="!cellKey"
      class="text-txt-4 grid min-h-0 flex-1 place-items-center px-4 text-center text-xs"
    >
      {{ t('选中一个单元格查看完整值') }}
    </div>
    <template v-else>
      <div
        v-if="activeTab !== 'overview'"
        class="border-line-soft text-txt-4 flex shrink-0 flex-wrap items-center gap-x-2 border-b px-2.5 py-1 text-[10px]"
      >
        <span class="text-blue font-mono">{{ dataType }}</span>
        <span>{{ lengthLabel }}</span>
      </div>
      <div
        v-if="tabs.length > 1"
        class="border-line-soft flex shrink-0 flex-wrap items-center gap-0.5 border-b px-1.5 py-1"
      >
        <AppButton
          v-for="tab in tabs"
          :key="tab.id"
          variant="bare"
          :aria-pressed="activeTab === tab.id"
          :class="
            cn(
              'rounded px-2 py-0.5 text-[10.5px] transition-colors',
              activeTab === tab.id
                ? 'bg-raised text-txt'
                : 'text-txt-3 hover:text-txt-2'
            )
          "
          @click="activeTab = tab.id"
        >
          {{ tab.label }}
        </AppButton>
      </div>

      <!-- 广告配置概览展示该行当前草稿，并允许修改已有的布尔开关。 -->
      <template v-if="activeTab === 'overview'">
        <DatabaseAdPolicyOverview
          v-if="adPolicyGroups.length"
          :groups="adPolicyGroups"
          :editable="editingOverview"
          @toggle="updateAdPolicySwitch"
        />
        <p
          v-else
          class="text-txt-3 min-h-0 flex-1 p-3 text-xs"
          role="status"
        >
          {{ t('当前 JSON 草稿无法生成配置概览，请在 JSON 页检查后再修改。') }}
        </p>
      </template>
      <div
        v-else-if="value === null && !dirty && !textEditable"
        class="text-txt-4 grid min-h-0 flex-1 place-items-center text-xs italic"
      >
        NULL
      </div>
      <CodeEditor
        v-else-if="editingJson"
        :key="cellKey"
        ref="jsonEditor"
        v-model="jsonDraft"
        path="value.json"
        :label="t('JSON 内容')"
        :invalid="!!jsonError"
        :described-by="jsonError ? validationId : undefined"
        class="bg-terminal"
        compact
        @cursor="updateJsonCaret"
      />
      <textarea
        v-else-if="activeTab === 'text'"
        v-model="draft"
        :readonly="!textEditable || jsonEditable"
        :placeholder="value === null ? 'NULL' : ''"
        :aria-label="t('单元格值')"
        spellcheck="false"
        class="scroll-thin bg-terminal text-txt-2 placeholder:text-txt-4 min-h-0 flex-1 resize-none p-2.5 font-mono text-[11px] leading-5 outline-none select-text placeholder:italic"
      />
      <div
        v-else-if="activeTab === 'json'"
        class="scroll-thin bg-terminal min-h-0 flex-1 overflow-auto py-1.5 pr-2 font-mono text-[11px] leading-5 select-text"
      >
        <div
          v-for="line in jsonLines.slice(0, JSON_LINE_LIMIT)"
          :key="line.offset"
          class="relative ps-[var(--json-indent)] wrap-anywhere whitespace-pre-wrap"
          :style="{
            '--json-indent': `${Math.min(line.depth, 10) * 14 + 18}px`,
          }"
        >
          <button
            v-if="line.foldable"
            type="button"
            class="text-txt-4 hover:text-txt focus-visible:ring-violet absolute start-[calc(var(--json-indent)-1rem)] top-0 grid h-5 w-4 cursor-pointer place-items-center rounded-sm focus-visible:ring-1 focus-visible:ring-inset"
            :aria-label="line.collapsed ? t('展开') : t('折叠')"
            :aria-expanded="!line.collapsed"
            @click="toggleFold(line.offset)"
          >
            <AppIcon
              :name="
                line.collapsed ? 'lucide:chevron-right' : 'lucide:chevron-down'
              "
              :size="10"
            />
          </button>
          <button
            v-if="notesScope && line.selectable"
            type="button"
            class="focus-visible:ring-violet inline cursor-pointer rounded text-start select-text hover:underline focus-visible:ring-1"
            :aria-pressed="previewFieldOffset === line.offset"
            :class="line.key === undefined ? line.tone : 'text-violet'"
            @click="previewFieldOffset = line.offset"
          >
            {{ line.key ?? line.text }}
          </button>
          <span
            v-else-if="line.key !== undefined"
            class="text-violet"
            >{{ line.key }}</span
          >
          <span
            v-if="line.key !== undefined"
            class="text-txt-4"
            >:&nbsp;</span
          >
          <span
            v-if="!notesScope || !line.selectable || line.key !== undefined"
            :class="line.tone"
            >{{ line.text }}</span
          >
        </div>
        <p
          v-if="jsonLines.length > JSON_LINE_LIMIT"
          class="text-amber px-2.5 pt-1 text-[10px]"
        >
          {{ t('内容过长，只显示前 {value0} 行', { value0: JSON_LINE_LIMIT }) }}
        </p>
      </div>
      <div
        v-else-if="activeTab === 'hex'"
        class="scroll-thin bg-terminal min-h-0 flex-1 overflow-auto p-2 font-mono text-[10px] leading-4 whitespace-pre select-text"
      >
        <div
          v-for="row in hexRows"
          :key="row.offset"
          class="flex gap-2"
        >
          <span class="text-txt-4">{{ row.offset }}</span>
          <span class="text-txt-2">{{ row.hex.padEnd(47) }}</span>
          <span class="text-txt-3">{{ row.ascii }}</span>
        </div>
        <p
          v-if="(bytes?.length ?? 0) > HEX_LIMIT"
          class="text-amber pt-1"
        >
          {{ t('只显示前 {value0} 字节', { value0: HEX_LIMIT }) }}
        </p>
      </div>
      <div
        v-else
        class="scroll-thin bg-terminal grid min-h-0 flex-1 place-items-center overflow-auto p-2"
      >
        <img
          :src="imageUrl"
          :alt="column"
          class="max-h-full max-w-full object-contain"
        />
      </div>

      <p
        v-if="editingJson && jsonError"
        :id="validationId"
        role="status"
        class="border-line-soft text-danger shrink-0 border-t px-2.5 py-1.5 text-[11px]"
      >
        {{ t('JSON 语法错误（第 {line} 行，第 {column} 列）', jsonError) }}
      </p>
      <DatabaseJsonFieldNotes
        v-if="notesScope && activeTab === 'json'"
        :scope="notesScope"
        :field="currentJsonField"
        :default-note="
          currentJsonField
            ? adPolicyNotes.get(currentJsonField.path)
            : undefined
        "
      />
      <footer
        v-if="editable"
        class="border-line-soft flex shrink-0 flex-wrap items-center gap-1.5 border-t px-2 py-1.5"
      >
        <p
          v-if="editingOverview && canApply"
          class="text-txt-3 w-full text-[11px]"
          role="status"
        >
          {{ t('应用后，再在表格工具栏提交。') }}
        </p>
        <AppButton
          v-if="!jsonEditable || usingJsonDraft"
          size="sm"
          :variant="usingJsonDraft ? 'primary' : 'default'"
          :disabled="!canApply"
          @click="apply"
        >
          {{ t('应用') }}
        </AppButton>
        <AppButton
          v-if="!jsonEditable || usingJsonDraft"
          size="sm"
          :disabled="usingJsonDraft ? !jsonDirty : !dirty"
          @click="revert"
        >
          {{ t('还原') }}
        </AppButton>
        <AppButton
          v-if="activeTab !== 'overview'"
          size="sm"
          :disabled="!nullable || value === null"
          :title="nullable ? undefined : t('该字段不允许为 NULL')"
          @click="setNull"
        >
          {{ t('设为 NULL') }}
        </AppButton>
      </footer>
    </template>
  </aside>
</template>

<style scoped>
.database-value-viewer > .value-viewer-resize {
  position: absolute;
  inset: 0 auto 0 -6px;
}
</style>
