<script setup lang="ts">
import { useI18n } from 'vue-i18n'

import {
  computed,
  nextTick,
  shallowRef,
  toRef,
  useId,
  useTemplateRef,
  watch,
  type VNode,
} from 'vue'
import { useElementSize } from '@vueuse/core'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppInput from '@/components/ui/AppInput.vue'
import { fileIcon } from '@/constants/files'
import { formatBytes } from '@/utils/format'
import { formatDateTime } from '@/utils/time'
import { skinRuntime } from '@/utils/skin-state'
import type { SshRemoteFile } from '@/types/ssh'
import { useRemoteFileSelection } from '@/components/workspace/useRemoteFileSelection'
import { useFilePaneDrag } from '@/components/workspace/useFilePaneDrag'

const { t } = useI18n()

const props = defineProps<{
  busy?: boolean
  cutPaths?: string[]
  directoryKey?: string
  dragSessionId?: string
  local?: boolean
  files: SshRemoteFile[]
  selected: string
  selection: string[]
  renaming?: SshRemoteFile | null
  renamePending?: boolean
}>()
const emit = defineEmits<{
  select: [paths: string[], focus: string]
  open: [file: SshRemoteFile]
  rename: [file: SshRemoteFile]
  batchRename: []
  commitRename: [name: string]
  cancelRename: []
  contextmenu: [event: MouseEvent, file: SshRemoteFile]
  backgroundMenu: [event: MouseEvent]
  clipboardShortcut: [event: KeyboardEvent]
  focusAddress: []
  directoryShortcut: [action: 'back' | 'forward' | 'parent' | 'refresh']
  deleteSelection: []
}>()
const twilight = computed(() => skinRuntime.layout === 'twilight')
// 行内编辑期间延后行高变化，避免输入框滚出虚拟窗口后失焦提交。
const rowHeight = computed<number>(previous =>
  props.renaming && previous ? previous : twilight.value ? 26 : 32
)
const id = useId()
const renameDraft = shallowRef('')
const viewport = useTemplateRef<HTMLElement>('viewport')
const { height } = useElementSize(viewport)
// 以行数记录滚动位置，保留首行被裁去的比例。固定行高可直接定位，不用遍历整个目录。
const offset = shallowRef(0)
const overscan = 6
const capacity = computed(() => Math.ceil(height.value / rowHeight.value) + 1)
const start = computed(() =>
  Math.max(
    0,
    Math.min(Math.floor(offset.value), props.files.length - capacity.value) -
      overscan
  )
)
const wrapperStyle = computed(() => ({
  marginTop: `${start.value * rowHeight.value}px`,
  height: `${(props.files.length - start.value) * rowHeight.value}px`,
}))
/** 用户滚动或键盘定位时，按当前行高记录视口位置。 */
function rememberOffset(): void {
  if (viewport.value?.clientHeight)
    offset.value = viewport.value.scrollTop / rowHeight.value
}
/** 跳转后读取实际滚动位置，目录末尾由浏览器限制最大偏移。 */
function scrollTo(index: number): void {
  offset.value = index
  if (!viewport.value) return
  viewport.value.scrollTop = index * rowHeight.value
  rememberOffset()
}
// 布局更新或隐藏的文件页签恢复显示后，按新行高重新定位，保留原有 DOM 和草稿。
watch(
  [rowHeight, () => height.value > 0],
  () => {
    cancelGestures()
    if (height.value) scrollTo(offset.value)
  },
  { flush: 'post' }
)

const { box, selectedSet, select, pointerDown, pointerMove, stopDrag } =
  useRemoteFileSelection(
    toRef(props, 'files'),
    toRef(props, 'selection'),
    toRef(props, 'selected'),
    viewport,
    (paths, focus) => emit('select', paths, focus),
    rowHeight
  )
const transferDrag = useFilePaneDrag({
  source: () => (props.local ? 'local' : 'remote'),
  sessionId: () => props.dragSessionId,
  files: () => props.files,
  selection: () => props.selection,
  container: viewport,
  select,
})
// 名称区域用于拖动文件，大小、日期和空白区域支持拖动框选。
function handlePointerDown(event: PointerEvent): void {
  if (!transferDrag.start(event)) pointerDown(event)
}
// 取消手势时同时清理选择框和文件预览。
function cancelGestures(): void {
  transferDrag.cancel()
  stopDrag()
}
const selectedIndex = computed(() =>
  props.files.findIndex(file => file.path === props.selected)
)
/** 行菜单已截断冒泡，剩余的空白处交给远端面板打开当前目录的菜单。 */
function openBackgroundMenu(event: MouseEvent): void {
  if (props.local) return
  event.preventDefault()
  emit('backgroundMenu', event)
}
const cutSet = computed(() => new Set(props.cutPaths))
/** 只格式化视口及前后缓冲区内的文件，保留其在完整目录中的索引。 */
const rows = computed(() =>
  props.files
    .slice(start.value, start.value + capacity.value + overscan * 2)
    .map((file, index) => ({
      file,
      index: start.value + index,
      meta: fileIcon(file.name, file.kind),
      size: file.kind === 'directory' ? '–' : formatBytes(file.size),
      modified: file.modifiedAt ? formatDateTime(file.modifiedAt) : '—',
    }))
)
const activeDescendant = computed(() => {
  const row = rows.value.find(row => row.file.path === props.selected)
  return row ? `${id}-${row.index}` : undefined
})
watch(() => props.files, cancelGestures, { flush: 'post' })
watch(
  () => props.directoryKey,
  () => scrollTo(0),
  { flush: 'post' }
)

// 在虚拟列表中先定位待编辑的行；编辑结束时只恢复仍在输入框内的焦点。
watch(
  () => props.renaming,
  file => {
    const container = viewport.value
    if (!file) {
      const active = container?.ownerDocument.activeElement
      if (
        active?.hasAttribute('data-rename-input') &&
        container?.contains(active)
      )
        focus()
      return
    }
    renameDraft.value = file.name
    const index = props.files.findIndex(row => row.path === file.path)
    if (
      container &&
      index >= 0 &&
      (index * rowHeight.value < container.scrollTop ||
        (index + 1) * rowHeight.value >
          container.scrollTop + container.clientHeight)
    )
      scrollTo(index)
  }
)

/** 行内输入框渲染后聚焦并选中原名称。 */
function focusRenameInput(vnode: VNode): void {
  const input = vnode.el as HTMLInputElement
  input.focus({ preventScroll: true })
  input.select()
}

/** 回车和失焦共用保存入口。 */
function commitRename(): void {
  if (props.renaming && !props.renamePending)
    emit('commitRename', renameDraft.value)
}

/** 输入法组字期间保留原生行为；Esc 只取消尚未提交的编辑。 */
function handleRenameKey(event: KeyboardEvent): void {
  if (event.isComposing) return
  if (event.key === 'Enter') {
    event.preventDefault()
    if (!event.repeat) commitRename()
  } else if (event.key === 'Escape') {
    event.preventDefault()
    if (!props.renamePending) emit('cancelRename')
  }
}

// 在当前键盘焦点旁打开右键菜单，菜单关闭后由面板恢复焦点。
function openKeyboardMenu(): void {
  const container = viewport.value
  if (!container || props.local) return
  const file = props.files[selectedIndex.value]
  const row = file
    ? container.querySelector(`[data-file-index="${selectedIndex.value}"]`)
    : null
  const position = (row ?? container).getBoundingClientRect()
  const event = new MouseEvent('contextmenu', {
    clientX: position.left + 16,
    clientY: row ? position.bottom : position.top + 16,
  })
  if (file) emit('contextmenu', event, file)
  else emit('backgroundMenu', event)
}

// 文件列表聚焦时，键盘可管理多选、打开菜单以及切换目录。
async function navigate(event: KeyboardEvent): Promise<void> {
  const modifier = event.ctrlKey || event.metaKey
  const key = event.key.toLowerCase()
  if (!props.local && modifier) emit('clipboardShortcut', event)
  if (event.defaultPrevented) return

  if (modifier && key === 'l' && !event.shiftKey && !event.altKey) {
    event.preventDefault()
    emit('focusAddress')
    return
  }
  const directoryAction =
    event.key === 'F5' ||
    (modifier && key === 'r' && !event.shiftKey && !event.altKey)
      ? 'refresh'
      : event.altKey && event.key === 'ArrowLeft'
        ? 'back'
        : event.altKey && event.key === 'ArrowRight'
          ? 'forward'
          : event.key === 'Backspace' ||
              (event.altKey && event.key === 'ArrowUp')
            ? 'parent'
            : undefined
  if (directoryAction) {
    event.preventDefault()
    if (!event.repeat) emit('directoryShortcut', directoryAction)
    return
  }
  if (
    !props.local &&
    (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))
  ) {
    event.preventDefault()
    if (!event.repeat) openKeyboardMenu()
    return
  }
  if (
    !props.local &&
    event.key === 'Delete' &&
    !modifier &&
    !event.altKey &&
    props.selection.length
  ) {
    event.preventDefault()
    if (!event.repeat) emit('deleteSelection')
    return
  }
  if (modifier && key === 'a') {
    event.preventDefault()
    emit(
      'select',
      props.files.map(file => file.path),
      props.selected || props.files[0]?.path || ''
    )
    return
  }
  if (event.key === 'Escape') {
    cancelGestures()
    emit('select', [], '')
    return
  }
  if (!props.files.length) return
  if (
    event.key === 'F2' &&
    !props.local &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    props.selection.length > 0
  ) {
    event.preventDefault()
    if (event.repeat) return
    if (props.selection.length > 1) emit('batchRename')
    else {
      const file = props.files.find(file => file.path === props.selection[0])
      if (file) emit('rename', file)
    }
    return
  }
  if (event.key === 'Enter' && selectedIndex.value >= 0) {
    event.preventDefault()
    emit('open', props.files[selectedIndex.value])
    return
  }
  if (event.key === ' ' && selectedIndex.value >= 0) {
    event.preventDefault()
    if (!event.repeat) select(selectedIndex.value, event.shiftKey, true)
    return
  }
  const page = Math.max(
    1,
    Math.floor((viewport.value?.clientHeight || 0) / rowHeight.value)
  )
  const current = selectedIndex.value
  const targets: Record<string, number> = {
    ArrowDown: current + 1,
    ArrowUp: current < 0 ? 0 : current - 1,
    Home: 0,
    End: props.files.length - 1,
    PageDown: current + page,
    PageUp: current - page,
  }
  if (!(event.key in targets)) return
  event.preventDefault()
  const index = Math.max(
    0,
    Math.min(props.files.length - 1, targets[event.key])
  )
  if (modifier && !event.shiftKey)
    emit('select', props.selection, props.files[index]!.path)
  else select(index, event.shiftKey, modifier)
  const container = viewport.value
  if (
    container &&
    (index * rowHeight.value < container.scrollTop ||
      (index + 1) * rowHeight.value >
        container.scrollTop + container.clientHeight)
  ) {
    scrollTo(index < current ? index : Math.max(0, index - page + 1))
  }
  await nextTick()
}
/** 将键盘焦点交还给文件列表，保留当前滚动位置。 */
function focus(): void {
  viewport.value?.focus({ preventScroll: true })
}

/** 将搜索命中的路径滚动到可见区域，并把键盘焦点交给列表。 */
function reveal(path: string): void {
  const index = props.files.findIndex(file => file.path === path)
  if (index >= 0) scrollTo(index)
  focus()
}
defineExpose({ focus, reveal })
</script>

<template>
  <div
    ref="viewport"
    data-file-drop-scroll
    class="scroll-thin relative min-h-0 flex-1 overflow-y-auto outline-none select-none [overflow-anchor:none]"
    role="listbox"
    aria-multiselectable="true"
    :aria-busy="busy || undefined"
    :aria-label="local ? t('本地文件') : t('远端文件')"
    :aria-activedescendant="activeDescendant"
    tabindex="0"
    @scroll.passive="rememberOffset"
    @keydown="navigate"
    @contextmenu="openBackgroundMenu"
    @pointerdown="handlePointerDown"
    @pointermove="pointerMove"
    @pointerup="stopDrag"
    @pointercancel="cancelGestures"
    @lostpointercapture="cancelGestures"
    @click.capture="transferDrag.consumeClick"
    @dragstart.prevent
  >
    <div :style="wrapperStyle">
      <div
        v-for="row in rows"
        :id="`${id}-${row.index}`"
        :key="row.file.path"
        role="option"
        :aria-selected="selectedSet.has(row.file.path)"
        :data-file-index="row.index"
        :data-remote-drop-directory="
          !local && row.file.kind === 'directory' ? row.file.path : undefined
        "
        :data-local-drop-directory="
          local && row.file.kind === 'directory' ? row.file.path : undefined
        "
        :aria-posinset="row.index + 1"
        :aria-setsize="files.length"
        class="remote-file-columns grid w-full cursor-default grid-cols-[1fr_80px_130px] items-center gap-3 px-3 text-left text-xs"
        :class="[
          cutSet.has(row.file.path) && 'opacity-60',
          selectedSet.has(row.file.path)
            ? 'bg-accent/20 ring-accent/30 ring-1 ring-inset'
            : row.file.path === selected
              ? 'bg-hover'
              : 'hover:bg-hover',
        ]"
        :style="{ height: `${rowHeight}px` }"
        :title="
          local
            ? row.file.path
            : `${row.file.name}\n${row.file.permissions}  ${row.file.owner}:${row.file.group}`
        "
        @dblclick="emit('open', row.file)"
        @contextmenu.prevent.stop="emit('contextmenu', $event, row.file)"
      >
        <span
          data-file-drag-handle
          class="flex min-w-0 items-center gap-2"
        >
          <svg
            v-if="twilight && row.file.kind === 'directory'"
            class="size-4 shrink-0"
            viewBox="0 0 16 16"
            aria-hidden="true"
          >
            <path
              d="M1.5 3.7c0-.8.6-1.4 1.4-1.4h3.1c.4 0 .7.1 1 .4l.9.9h5.3c.8 0 1.4.6 1.4 1.4v.6H1.5z"
              fill="#3d95e3"
            />
            <rect
              x="1.5"
              y="4.7"
              width="13"
              height="9"
              rx="1.5"
              fill="#62b6fa"
            />
            <rect
              x="1.5"
              y="4.7"
              width="13"
              height="1.1"
              rx=".55"
              fill="#9ad2ff"
              opacity=".9"
            />
          </svg>
          <AppIcon
            v-else
            :name="row.meta.icon"
            :size="twilight ? 15 : 17"
            :class="row.meta.tone"
          />
          <AppInput
            v-if="renaming?.path === row.file.path"
            v-model="renameDraft"
            variant="cell"
            class="rounded-md"
            data-rename-input
            :aria-label="t('新名称')"
            :aria-busy="renamePending || undefined"
            :readonly="renamePending"
            autocomplete="off"
            spellcheck="false"
            @vue:mounted="focusRenameInput"
            @keydown.stop="handleRenameKey"
            @blur="commitRename"
            @pointerdown.stop
            @dblclick.stop
            @contextmenu.stop
          />
          <span
            v-else
            class="text-txt truncate"
            >{{ row.file.name }}</span
          >
          <span
            v-if="row.file.linkTarget && renaming?.path !== row.file.path"
            class="text-txt-4 shrink-0 truncate text-[10.5px]"
            >→ {{ row.file.linkTarget }}</span
          >
        </span>
        <span class="text-txt-3 text-right">{{ row.size }}</span>
        <span
          class="remote-file-modified text-txt-3 truncate"
          :title="twilight ? row.modified : undefined"
          >{{ row.modified }}</span
        >
      </div>
    </div>
    <slot />
    <div
      v-if="box"
      class="border-accent bg-accent/15 pointer-events-none absolute z-10 border"
      :style="{
        left: `${box.left}px`,
        top: `${box.top}px`,
        width: `${box.width}px`,
        height: `${box.height}px`,
      }"
      aria-hidden="true"
    />
  </div>
  <Teleport to="body">
    <div
      v-if="transferDrag.preview.visible"
      class="file-drag-preview bg-panel border-line text-txt pointer-events-none fixed z-100 flex max-w-64 items-center gap-2 rounded-lg border px-3 py-2 text-xs shadow-xl"
      :style="{
        left: `${transferDrag.preview.x}px`,
        top: `${transferDrag.preview.y}px`,
      }"
    >
      <AppIcon
        name="lucide:files"
        :size="16"
        class="text-accent"
      /><span class="truncate">{{ transferDrag.preview.name }}</span
      ><span class="bg-accent shrink-0 rounded-full px-1.5 text-white">{{
        transferDrag.preview.count
      }}</span>
    </div>
  </Teleport>
</template>
