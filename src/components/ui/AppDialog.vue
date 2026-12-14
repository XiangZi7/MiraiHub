<script setup lang="ts">
import { useI18n } from 'vue-i18n'

import {
  nextTick,
  onBeforeUnmount,
  onMounted,
  useId,
  useTemplateRef,
} from 'vue'
import { useEventListener } from '@vueuse/core'
import IconButton from './IconButton.vue'

const { t } = useI18n()

/**
 * 窗口内浮层对话框。
 *
 * 不用原生 <dialog>：它的 ::backdrop 不吃 backdrop-filter 的层叠上下文，
 * 而这个应用的浮层要透出下面的玻璃质感。
 */

const props = defineProps<{
  title: string
  /** 标题下的说明文字 */
  description?: string
  /** 需要展示批量清单时使用更宽的对话框。 */
  wide?: boolean
  trapFocus?: boolean
}>()

const emit = defineEmits<{
  close: []
}>()

const titleId = useId()
const dialog = useTemplateRef<HTMLElement>('dialog')
let previousFocus: HTMLElement | null = null

// 需要限制焦点的弹窗打开后接管键盘，关闭时恢复触发位置。
onMounted(async () => {
  if (!props.trapFocus) return
  previousFocus = document.activeElement as HTMLElement | null
  await nextTick()
  const element = dialog.value
  if (element && !element.contains(document.activeElement))
    (element.querySelector<HTMLElement>('[autofocus]') ?? element).focus()
})
onBeforeUnmount(() => {
  if (props.trapFocus && dialog.value?.contains(document.activeElement))
    previousFocus?.focus({ preventScroll: true })
})

// 在弹窗的可见控件之间循环 Tab，避免触发背景列表的快捷键。
function handleTab(event: KeyboardEvent): void {
  const element = dialog.value
  if (!props.trapFocus || event.key !== 'Tab' || !element) return
  const controls = Array.from(
    element.querySelectorAll<HTMLElement>(
      'button, input, select, textarea, a[href], [tabindex]'
    )
  ).filter(
    control =>
      control.tabIndex >= 0 &&
      !control.matches(':disabled') &&
      control.getClientRects().length
  )
  const first = controls[0]
  const last = controls.at(-1)
  const active = document.activeElement
  const wraps = event.shiftKey
    ? active === first || active === element
    : active === last
  if (!first || wraps) {
    event.preventDefault()
    if (event.shiftKey) last?.focus()
    else first?.focus()
  }
}

// Esc 关闭。挂在 window 而不是浮层元素上：焦点可能在任何一个输入框里
useEventListener(window, 'keydown', (event: KeyboardEvent) => {
  if (event.key === 'Escape') emit('close')
})
</script>

<template>
  <!-- 点遮罩关闭，但只认落在遮罩自身上的点击：
       从对话框内部拖选文字到外面松手不该关掉它 -->
  <Transition
    name="fade"
    appear
  >
    <div
      class="absolute inset-0 z-50 flex items-center justify-center bg-black/45 p-6"
      @click.self="emit('close')"
    >
      <Transition
        name="fade-scale"
        appear
      >
        <section
          ref="dialog"
          :class="[
            'overlay-surface relative flex max-h-full min-h-0 w-full min-w-0 flex-col overflow-hidden',
            wide ? 'max-w-[620px]' : 'max-w-100',
          ]"
          role="dialog"
          aria-modal="true"
          :aria-labelledby="titleId"
          :tabindex="trapFocus ? -1 : undefined"
          @keydown="handleTab"
        >
          <slot
            v-if="$slots.header"
            name="header"
            :title-id="titleId"
          />
          <header
            v-else
            class="border-line-soft flex shrink-0 items-start gap-2 border-b px-4 py-3"
          >
            <div class="min-w-0 flex-1">
              <h2
                :id="titleId"
                class="text-txt text-[13px] font-medium"
              >
                {{ title }}
              </h2>
              <p
                v-if="description"
                class="text-txt-3 mt-1 text-[11px]"
              >
                {{ description }}
              </p>
            </div>
            <IconButton
              icon="lucide:x"
              :size="15"
              :title="t('关闭')"
              @click="emit('close')"
            />
          </header>

          <div class="scroll-thin min-h-0 flex-1 overflow-y-auto px-4 py-3.5">
            <slot />
          </div>

          <footer
            v-if="$slots.footer"
            class="border-line-soft flex shrink-0 items-center gap-2 border-t px-4 py-3"
          >
            <slot name="footer" />
          </footer>
        </section>
      </Transition>
    </div>
  </Transition>
</template>
