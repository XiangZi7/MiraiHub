<script setup lang="ts">
import { useI18n } from 'vue-i18n'

import { computed, useTemplateRef, watch } from 'vue'
import { useResizeObserver } from '@vueuse/core'
import AppIcon from './AppIcon.vue'
import AppContextMenu from './AppContextMenu.vue'
import type { ContextMenuItem } from '@/types/context-menu'
import { useTabContextMenu } from '@/composables/useTabContextMenu'
import StatusDot from './StatusDot.vue'
import { useTabReorder, type TabDragEvent } from '@/composables/useTabReorder'
import { cn } from '@/utils/cn'

const { t } = useI18n()

export interface TabItem {
  /** 唯一标识 */
  id: string
  /** 标签文案 */
  label: string
  /** 左侧图标（与 dot 二选一） */
  icon?: string
  /** 图标尺寸，产品图标可适当放大以便辨认。 */
  iconSize?: number
  /** 协议图标可以随标签的激活状态着色。 */
  iconClass?: string
  /** 左侧状态点色调 */
  dot?: 'accent' | 'success' | 'amber' | 'txt-3'
  /** 激活下划线颜色；连接标签可跟随用户选择的标签色。 */
  accent?: string
  /** 是否可关闭 */
  closable?: boolean
  /** 悬停时以字段表展示的连接信息，不包含密码或私钥。 */
  tooltip?: readonly { label: string; value: string }[]
}

const props = defineProps<{
  tabs: readonly TabItem[]
  /** 是否显示新建按钮 */
  addable?: boolean
  contextItems?: (id: string) => readonly ContextMenuItem[]
  splitDraggable?: boolean
}>()

const emit = defineEmits<{
  add: []
  /** 请求关闭某个标签 */
  close: [id: string]
  closeMany: [ids: string[]]
  contextAction: [id: string, action: string]
  contextOpen: [id: string]
  /** 请求父组件将标签从一个索引移动到另一个索引 */
  reorder: [fromIndex: number, toIndex: number]
  tabDragMove: [drag: TabDragEvent]
  tabDrop: [drag: TabDragEvent]
  tabDragEnd: []
}>()

const active = defineModel<string>('active', { required: true })
const tabList = useTemplateRef<HTMLElement>('tabList')
const tabTrack = useTemplateRef('tabTrack')

/** 标签溢出时把普通滚轮转为横向滚动，保留触控板横滑、Shift 滚动和缩放手势。 */
function scrollTabs(event: WheelEvent): void {
  const list = tabList.value
  if (
    !list ||
    event.ctrlKey ||
    event.shiftKey ||
    Math.abs(event.deltaX) >= Math.abs(event.deltaY) ||
    list.scrollWidth <= list.clientWidth
  )
    return
  const unit =
    event.deltaMode === WheelEvent.DOM_DELTA_LINE
      ? 16
      : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
        ? list.clientWidth
        : 1
  list.scrollLeft += event.deltaY * unit
  event.preventDefault()
}

/** 切换标签时只滚动到足以看清当前标签的位置，不改变终端焦点。 */
function revealActiveTab(): void {
  const list = tabList.value
  if (!list || list.scrollWidth <= list.clientWidth) return
  list
    .querySelector<HTMLElement>(
      `[data-reorderable-tab-id="${CSS.escape(active.value)}"]`
    )
    ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}

watch(active, revealActiveTab, { flush: 'post' })
// 窗口、分屏宽度变化以及字体加载、标签展开都会改变当前标签的可见范围。
useResizeObserver([tabList, tabTrack], revealActiveTab)

const reorder = useTabReorder({
  tabs: () => props.tabs,
  container: () => tabList.value,
  onReorder: (fromIndex, toIndex) => emit('reorder', fromIndex, toIndex),
  onDragMove: drag => {
    if (props.splitDraggable) emit('tabDragMove', drag)
  },
  onDrop: drag => {
    if (props.splitDraggable) emit('tabDrop', drag)
  },
  onDragEnd: () => {
    if (props.splitDraggable) emit('tabDragEnd')
  },
})
const menu = useTabContextMenu({
  tabs: () => props.tabs,
  container: () => tabList.value,
  active: () => active.value,
  extraItems: id => props.contextItems?.(id) ?? [],
  close: id => emit('close', id),
  closeMany: ids => emit('closeMany', ids),
  reorder: (from, to) => emit('reorder', from, to),
  action: (id, action) => emit('contextAction', id, action),
})
function closeFromPointer(id: string): void {
  if (props.tabs.find(tab => tab.id === id)?.closable) emit('close', id)
}
const draggedTab = computed(() =>
  props.tabs.find(tab => tab.id === reorder.draggedId.value)
)

function activateTab(id: string): void {
  if (reorder.consumeSuppressedClick(id)) return
  active.value = id
}

/** 鼠标和键盘打开菜单时，父组件可按需同步当前标签的操作状态。 */
function openMenu(event: MouseEvent | KeyboardEvent, id: string): void {
  emit('contextOpen', id)
  menu.show(event, id)
}

function handleTabKeydown(event: KeyboardEvent, id: string): void {
  if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
    openMenu(event, id)
    return
  }
  if ((event.target as HTMLElement).closest('[data-tab-action]')) return
  if (
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)
  ) {
    event.preventDefault()
    event.stopPropagation()
    const index = props.tabs.findIndex(tab => tab.id === id)
    const nextIndex =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? props.tabs.length - 1
          : (index + (event.key === 'ArrowLeft' ? -1 : 1) + props.tabs.length) %
            props.tabs.length
    const next = props.tabs[nextIndex]
    if (next) {
      active.value = next.id
      tabList.value
        ?.querySelectorAll<HTMLElement>('[role="tab"]')
        [nextIndex]?.focus()
    }
    return
  }
  if (
    event.altKey &&
    (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
  ) {
    event.preventDefault()
    event.stopPropagation()
    reorder.moveByKeyboard(id, event.key === 'ArrowLeft' ? -1 : 1)
    return
  }

  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    active.value = id
  }
}
</script>

<template>
  <div class="flex h-full min-w-0 items-center">
    <div
      ref="tabList"
      role="tablist"
      :aria-label="t('打开的标签')"
      class="scroll-none h-full min-w-0 overflow-x-auto"
      @wheel="scrollTabs"
    >
      <!-- 关闭按钮嵌在标签里，所以外层用 div 而不是 button：button 不能嵌套 -->
      <!-- 增删与排序带位移过渡：新增从窄到宽淡入，关闭宽度收缩淡出，相邻标签随之平移；
         减少动画时全部瞬时完成 -->
      <TransitionGroup
        ref="tabTrack"
        tag="div"
        class="tab-track flex h-full w-max items-center gap-0.5"
        enter-active-class="overflow-hidden motion-safe:transition-[opacity,max-width,padding,translate] motion-safe:duration-180 motion-safe:ease-out motion-reduce:transition-none"
        enter-from-class="max-w-0 px-0! opacity-0 translate-y-1"
        enter-to-class="max-w-96"
        leave-active-class="overflow-hidden motion-safe:transition-[opacity,max-width,padding] motion-safe:duration-150 motion-safe:ease-in motion-reduce:transition-none"
        leave-from-class="max-w-96"
        leave-to-class="max-w-0 px-0! opacity-0"
        move-class="motion-safe:transition-[translate,transform] motion-safe:duration-200 motion-safe:ease-out motion-reduce:transition-none"
      >
        <div
          v-for="(tab, index) in tabs"
          :key="tab.id"
          role="tab"
          tabindex="0"
          :data-reorderable-tab-id="tab.id"
          :aria-selected="active === tab.id"
          :aria-posinset="index + 1"
          :aria-setsize="tabs.length"
          :data-tooltip="
            tab.tooltip?.map(row => `${row.label}：${row.value}`).join('\n')
          "
          :data-tooltip-details="
            tab.tooltip ? JSON.stringify(tab.tooltip) : undefined
          "
          :title="
            t(
              splitDraggable
                ? '{value0} · 拖到内容区边缘分屏；拖动或 Alt + ←/→ 排序'
                : '{value0} · 右键操作，中键关闭；拖动或 Alt + ←/→ 排序',
              {
                value0: tab.label,
              }
            )
          "
          :style="
            active === tab.id
              ? { borderBottomColor: tab.accent || 'var(--color-accent)' }
              : undefined
          "
          :class="
            cn(
              'tab-item group flex h-full shrink-0 items-center gap-2 rounded-t-lg border-b-2 px-3 text-xs transition-colors duration-150 motion-reduce:transition-none',
              active === tab.id
                ? 'bg-card text-txt border-transparent'
                : 'text-txt-3 hover:bg-panel hover:text-txt-2 border-transparent',
              reorder.draggedId.value === tab.id && 'tab-item-dragging',
              reorder.targetId.value === tab.id &&
                reorder.targetPosition.value === 'before' &&
                'tab-drop-before',
              reorder.targetId.value === tab.id &&
                reorder.targetPosition.value === 'after' &&
                'tab-drop-after'
            )
          "
          @click="activateTab(tab.id)"
          @keydown="handleTabKeydown($event, tab.id)"
          @pointerdown="reorder.start($event, tab.id)"
          @contextmenu="openMenu($event, tab.id)"
          @mousedown.middle.prevent
          @auxclick.middle.stop.prevent="closeFromPointer(tab.id)"
        >
          <StatusDot
            v-if="tab.dot"
            :tone="tab.dot"
            :size="6"
            :glow="tab.dot !== 'txt-3'"
          />
          <AppIcon
            v-else-if="tab.icon"
            :name="tab.icon"
            :size="tab.iconSize ?? 13"
            :class="tab.iconClass"
          />
          <span class="whitespace-nowrap">{{ tab.label }}</span>

          <!-- 常态半隐，hover 才显形：一排标签全挂着叉号太吵 -->
          <button
            v-if="tab.closable"
            type="button"
            data-tab-action
            class="hover:bg-hover -mr-1 grid size-4 shrink-0 place-items-center rounded opacity-0 transition-opacity group-focus-within:opacity-60 group-hover:opacity-60 hover:opacity-100!"
            :title="t('关闭 {value0}', { value0: tab.label })"
            @click.stop="emit('close', tab.id)"
          >
            <AppIcon
              name="lucide:x"
              :size="12"
            />
          </button>
        </div>
      </TransitionGroup>
    </div>

    <button
      v-if="addable"
      type="button"
      data-tab-action
      class="icon-btn ml-1"
      :title="t('新建')"
      @click="emit('add')"
    >
      <AppIcon
        name="lucide:plus"
        :size="14"
      />
    </button>

    <AppContextMenu
      scrollable
      :open="menu.state.open"
      :x="menu.state.x"
      :y="menu.state.y"
      :items="menu.items.value"
      :label="t('标签页操作')"
      @select="menu.select"
      @close="menu.dismiss"
    />

    <Teleport to="body">
      <div
        v-if="reorder.dragging.value && draggedTab"
        class="tab-drag-ghost"
        :style="reorder.dragStyle.value"
        aria-hidden="true"
      >
        <StatusDot
          v-if="draggedTab.dot"
          :tone="draggedTab.dot"
          :size="6"
          :glow="draggedTab.dot !== 'txt-3'"
        />
        <AppIcon
          v-else-if="draggedTab.icon"
          :name="draggedTab.icon"
          :size="draggedTab.iconSize ?? 13"
          :class="draggedTab.iconClass"
        />
        <span>{{ draggedTab.label }}</span>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.tab-item {
  position: relative;
  touch-action: none;
  user-select: none;
}

.tab-item-dragging {
  background: var(--color-hover);
  opacity: 0.42;
}

.tab-drop-before::before,
.tab-drop-after::after {
  position: absolute;
  top: 5px;
  bottom: 5px;
  width: 2px;
  border-radius: 999px;
  background: var(--color-violet);
  box-shadow: 0 0 9px color-mix(in oklch, var(--color-violet) 55%, transparent);
  content: '';
}

.tab-drop-before::before {
  left: -2px;
}

.tab-drop-after::after {
  right: -2px;
}

.tab-drag-ghost {
  position: fixed;
  z-index: 200;
  display: flex;
  max-width: 260px;
  pointer-events: none;
  align-items: center;
  gap: 7px;
  border: 1px solid
    color-mix(in oklch, var(--color-violet) 48%, var(--color-line));
  border-radius: 7px;
  background: var(--color-panel);
  /* 浮层玻璃与其余 popover 统一；拖动时每帧移动，模糊半径压低以减少重绘开销 */
  -webkit-backdrop-filter: blur(12px) saturate(165%);
  backdrop-filter: blur(12px) saturate(165%);
  box-shadow: 0 10px 28px rgb(0 0 0 / 28%);
  padding: 7px 10px;
  color: var(--color-txt);
  font-size: 11.5px;
  line-height: 1;
  transform: translateY(-50%);
  white-space: nowrap;
}
</style>
