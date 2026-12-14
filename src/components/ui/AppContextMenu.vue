<script setup lang="ts">
import type { CSSProperties } from 'vue'
import { nextTick, shallowRef, useTemplateRef, watch } from 'vue'
import { useEventListener } from '@vueuse/core'
import type { ContextMenuItem } from '@/types/context-menu'
import AppIcon from './AppIcon.vue'
import AppMenuSurface from './AppMenuSurface.vue'

const props = defineProps<{
  open: boolean
  x: number
  y: number
  items: readonly ContextMenuItem[]
  label?: string
  scrollable?: boolean
  appearance?: 'bubble'
  /** 点击触发按钮由调用方切换，避免 pointerdown 先关闭、click 又打开。 */
  trigger?: HTMLElement | null
}>()

const emit = defineEmits<{
  close: []
  select: [id: string]
}>()

const menu = useTemplateRef<HTMLElement>('menu')
const menuStyle = shallowRef<CSSProperties>({
  left: '8px',
  top: '8px',
  visibility: 'hidden',
})
const submenuLeft = shallowRef(false)

function rootEnabledItems(): HTMLButtonElement[] {
  return [
    ...(menu.value?.querySelectorAll<HTMLButtonElement>(
      ':scope > .app-context-menu-entry > [role="menuitem"]:not(:disabled)'
    ) ?? []),
  ]
}

async function positionMenu(): Promise<void> {
  if (!props.open) return
  menuStyle.value = {
    left: `${props.x}px`,
    top: `${props.y}px`,
    visibility: 'hidden',
  }
  await nextTick()
  const element = menu.value
  if (!element || !props.open) return
  const padding = 8
  const width = element.offsetWidth
  const height = element.offsetHeight
  const left = Math.max(
    padding,
    Math.min(props.x, window.innerWidth - width - padding)
  )
  const top = Math.max(
    padding,
    Math.min(props.y, window.innerHeight - height - padding)
  )
  submenuLeft.value = left + width * 2 + 14 > window.innerWidth
  menuStyle.value = {
    left: `${left}px`,
    top: `${top}px`,
    '--menu-origin-x': left < props.x ? '100%' : '0%',
    '--menu-origin-y': top < props.y ? '100%' : '0%',
  }
  // 等待 visibility 生效后再聚焦，否则浏览器会忽略对隐藏菜单项的 focus。
  await nextTick()
  if (props.open && menu.value === element)
    (rootEnabledItems()[0] ?? element).focus()
}

function selectItem(item: ContextMenuItem): void {
  if (item.disabled || item.children?.length) return
  emit('select', item.id)
  emit('close')
}

function handleKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    emit('close')
    return
  }
  const current = document.activeElement as HTMLButtonElement | null
  const submenu = current?.closest<HTMLElement>('.app-context-submenu')
  const scope = submenu ?? menu.value
  const items = [
    ...(scope?.querySelectorAll<HTMLButtonElement>(
      ':scope > .app-context-menu-entry > [role="menuitem"]:not(:disabled)'
    ) ?? []),
  ]
  if (!items.length) return
  const index = items.indexOf(current as HTMLButtonElement)
  let nextIndex = index

  if (event.key === 'ArrowDown')
    nextIndex = index < items.length - 1 ? index + 1 : 0
  else if (event.key === 'ArrowUp')
    nextIndex = index > 0 ? index - 1 : items.length - 1
  else if (event.key === 'Home') nextIndex = 0
  else if (event.key === 'End') nextIndex = items.length - 1
  else if (
    event.key === 'ArrowRight' &&
    current?.dataset.hasChildren === 'true'
  ) {
    event.preventDefault()
    current.parentElement
      ?.querySelector<HTMLButtonElement>(
        '.app-context-submenu [role="menuitem"]:not(:disabled)'
      )
      ?.focus()
    return
  } else if (event.key === 'ArrowLeft' && submenu) {
    event.preventDefault()
    submenu.parentElement
      ?.querySelector<HTMLButtonElement>(':scope > [role="menuitem"]')
      ?.focus()
    return
  } else {
    return
  }

  event.preventDefault()
  items[nextIndex]?.focus()
}

watch(
  [() => props.open, () => props.x, () => props.y, () => props.items],
  ([open]) => {
    if (open) void positionMenu()
  },
  // 菜单项每次打开都是新数组，按引用比较即可，无需深度遍历每一项。
  { immediate: true }
)

useEventListener(
  document,
  'pointerdown',
  (event: PointerEvent) => {
    const target = event.target as Node
    if (
      props.open &&
      !menu.value?.contains(target) &&
      !props.trigger?.contains(target)
    )
      emit('close')
  },
  { capture: true }
)
useEventListener(window, 'resize', () => props.open && emit('close'))
useEventListener(window, 'blur', () => props.open && emit('close'))
</script>

<template>
  <Teleport to="body">
    <Transition name="context-menu">
      <div
        v-show="open"
        ref="menu"
        class="app-context-menu"
        :class="[
          scrollable && 'app-context-menu-scroll scroll-thin',
          appearance === 'bubble' && 'app-context-menu-bubble',
        ]"
        role="menu"
        tabindex="-1"
        aria-orientation="vertical"
        :aria-label="label ?? 'Context menu'"
        :style="menuStyle"
        @keydown="handleKeydown"
        @contextmenu.prevent
      >
        <AppMenuSurface />
        <slot name="tools" />
        <template
          v-for="item in items"
          :key="item.id"
        >
          <div
            v-if="item.groupLabel"
            class="app-context-menu-group"
          >
            {{ item.groupLabel }}
          </div>
          <div
            v-if="item.separatorBefore"
            class="app-context-menu-separator"
            role="separator"
          />
          <div class="app-context-menu-entry">
            <button
              type="button"
              role="menuitem"
              :aria-checked="item.checked ?? undefined"
              :aria-haspopup="item.children?.length ? 'menu' : undefined"
              :disabled="item.disabled"
              :data-has-children="Boolean(item.children?.length)"
              :class="[
                'app-context-menu-item',
                item.danger && 'app-context-menu-item-danger',
              ]"
              @click="selectItem(item)"
            >
              <span
                :class="[
                  'app-context-menu-icon',
                  item.iconTone && `app-context-menu-icon-${item.iconTone}`,
                ]"
                aria-hidden="true"
              >
                <AppIcon
                  v-if="item.checked"
                  name="lucide:check"
                  :size="14"
                />
                <AppIcon
                  v-else-if="item.icon"
                  :name="item.icon"
                  :size="14"
                />
              </span>
              <span class="min-w-0 flex-1 truncate text-left">{{
                item.label
              }}</span>
              <kbd
                v-if="item.shortcut"
                class="app-context-menu-shortcut"
                >{{ item.shortcut }}</kbd
              >
              <AppIcon
                v-if="item.children?.length"
                name="lucide:chevron-right"
                :size="12"
                class="text-txt-4"
              />
            </button>

            <div
              v-if="item.children?.length"
              :class="[
                'app-context-submenu',
                submenuLeft && 'app-context-submenu-left',
              ]"
              role="menu"
              :aria-label="item.label"
            >
              <AppMenuSurface />
              <template
                v-for="child in item.children"
                :key="child.id"
              >
                <div
                  v-if="child.groupLabel"
                  class="app-context-menu-group"
                >
                  {{ child.groupLabel }}
                </div>
                <div
                  v-if="child.separatorBefore"
                  class="app-context-menu-separator"
                  role="separator"
                />
                <div class="app-context-menu-entry">
                  <button
                    type="button"
                    role="menuitem"
                    :aria-checked="child.checked ?? undefined"
                    :disabled="child.disabled"
                    :class="[
                      'app-context-menu-item',
                      child.danger && 'app-context-menu-item-danger',
                    ]"
                    @click="selectItem(child)"
                  >
                    <span
                      :class="[
                        'app-context-menu-icon',
                        child.iconTone &&
                          `app-context-menu-icon-${child.iconTone}`,
                      ]"
                      aria-hidden="true"
                    >
                      <AppIcon
                        v-if="child.checked"
                        name="lucide:check"
                        :size="14"
                      />
                      <AppIcon
                        v-else-if="child.icon"
                        :name="child.icon"
                        :size="14"
                      />
                    </span>
                    <span class="min-w-0 flex-1 truncate text-left">{{
                      child.label
                    }}</span>
                    <kbd
                      v-if="child.shortcut"
                      class="app-context-menu-shortcut"
                      >{{ child.shortcut }}</kbd
                    >
                  </button>
                </div>
              </template>
            </div>
          </div>
        </template>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.app-context-menu,
.app-context-submenu {
  width: 224px;
  border: 1px solid color-mix(in oklch, var(--color-line-strong) 88%, white 5%);
  border-radius: 11px;
  box-shadow:
    0 18px 48px rgb(0 0 0 / 34%),
    0 3px 12px rgb(0 0 0 / 22%),
    inset 0 1px var(--glass-highlight);
  padding: 6px;
}

.app-context-menu {
  position: fixed;
  z-index: 100;
}
.app-context-menu-bubble,
.app-context-menu-bubble .app-context-submenu {
  /* 与提示气泡共用玻璃底、圆角和柔和投影。 */
  isolation: isolate;
  border: 0;
  border-radius: 6px;
  box-shadow: var(--shadow-pop-drop);
  --menu-surface-clip: inset(0 round 6px);
  --context-menu-text: var(--color-txt);
}
.app-context-menu-scroll {
  max-height: calc(100dvh - 16px);
  overflow-y: auto;
  overscroll-behavior: contain;
}
.app-context-menu-entry {
  position: relative;
}
.app-context-submenu {
  position: absolute;
  z-index: 1;
  top: -6px;
  left: calc(100% - 1px);
  display: none;
}
.app-context-submenu-left {
  right: calc(100% - 1px);
  left: auto;
}
.app-context-menu-entry:hover > .app-context-submenu,
.app-context-menu-entry:focus-within > .app-context-submenu {
  display: block;
}

.app-context-menu-item {
  display: flex;
  width: 100%;
  min-height: 34px;
  cursor: pointer;
  align-items: center;
  gap: 7px;
  border: 1px solid transparent;
  border-radius: 7px;
  padding: 0 7px;
  color: var(--context-menu-text, var(--color-txt-2));
  font-size: 11.5px;
  font-weight: 500;
  outline: none;
  transition:
    color 150ms ease,
    background-color 150ms ease,
    border-color 150ms ease;
}
.app-context-menu-item:hover,
.app-context-menu-item:focus-visible {
  background: var(--color-hover);
  border-color: color-mix(in oklch, var(--color-line-strong) 65%, transparent);
  color: var(--color-txt);
}
.app-context-menu-item:focus-visible {
  box-shadow: inset 0 0 0 1px
    color-mix(in oklch, var(--color-violet) 42%, transparent);
}
.app-context-menu-item:disabled {
  pointer-events: none;
  opacity: 0.38;
}
.app-context-menu-item-danger {
  color: var(--color-danger);
}
.app-context-menu-item-danger:hover,
.app-context-menu-item-danger:focus-visible {
  background: color-mix(in oklch, var(--color-danger) 12%, transparent);
  color: var(--color-danger);
}

.app-context-menu-icon {
  display: grid;
  width: 20px;
  height: 20px;
  flex: none;
  place-items: center;
  border-radius: 5px;
  color: var(--color-txt-3);
}
/* 降低通用悬停色的优先级，显式设置的格式颜色在悬停和键盘聚焦时仍保持。 */
:where(.app-context-menu-item:hover, .app-context-menu-item:focus-visible)
  .app-context-menu-icon,
.app-context-menu-icon-violet {
  color: var(--color-violet);
}
.app-context-menu-icon-blue {
  color: var(--color-blue);
}
.app-context-menu-icon-success {
  color: var(--color-success);
}
.app-context-menu-icon-cyan {
  color: var(--color-cyan);
}
.app-context-menu-icon-amber {
  color: var(--color-amber);
}
.app-context-menu-icon-danger {
  color: var(--color-danger);
}

.app-context-menu-shortcut {
  flex: none;
  border: 1px solid var(--color-line-soft);
  border-radius: 4px;
  background: color-mix(in oklch, var(--color-card) 78%, transparent);
  padding: 1px 5px;
  color: var(--color-txt-4);
  font-family: inherit;
  font-size: 9px;
  line-height: 1.4;
}
.app-context-menu-separator {
  height: 1px;
  margin: 5px 4px;
  background: var(--color-line-soft);
}
.app-context-menu-group {
  padding: 5px 8px 3px;
  overflow: hidden;
  color: var(--color-txt-4);
  font-size: 9px;
  font-weight: 650;
  letter-spacing: 0.06em;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.context-menu-enter-active {
  /* 整层 opacity 动画会限制背景采样，透明窗口中会闪白。
     保持玻璃层不透明，只做轻微位移；滤镜随 v-show 常驻复用。 */
  transition: transform 120ms cubic-bezier(0.16, 1, 0.3, 1);
}
.context-menu-enter-from {
  transform: translateY(3px);
}

@media (prefers-reduced-motion: reduce) {
  .app-context-menu-item,
  .context-menu-enter-active,
  .context-menu-leave-active {
    transition: none;
  }
}
</style>
