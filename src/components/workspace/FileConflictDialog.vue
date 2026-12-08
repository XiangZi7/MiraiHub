<script setup lang="ts">
import { useI18n } from 'vue-i18n'

import { nextTick, onBeforeUnmount, useId, useTemplateRef, watch } from 'vue'
import AppButton from '@/components/ui/AppButton.vue'
import AppCheckbox from '@/components/ui/AppCheckbox.vue'
import AppIcon from '@/components/ui/AppIcon.vue'

const { t } = useI18n()

const props = withDefaults(
  defineProps<{
    open: boolean
    fileName: string
    directory?: string
    remaining: number
    local?: boolean
    allowRename?: boolean
    allowOverwrite?: boolean
    overwriteLabel?: string
    cancelLabel?: string
  }>(),
  { allowOverwrite: true }
)

const always = defineModel<boolean>('always', { required: true })
const emit = defineEmits<{
  overwrite: []
  rename: []
  skip: []
  cancel: []
}>()

const titleId = useId()
const descriptionId = useId()
const dialog = useTemplateRef<HTMLElement>('dialog')
let previousFocus: HTMLElement | null = null

// 打开冲突提示或切换到下一个文件时，聚焦不会覆盖目标的默认选项。
watch(
  [() => props.open, () => props.fileName, () => props.allowRename],
  async ([open], previous) => {
    if (!open) {
      previousFocus?.focus({ preventScroll: true })
      previousFocus = null
      return
    }
    if (!previous?.[0] && document.activeElement instanceof HTMLElement)
      previousFocus = document.activeElement
    await nextTick()
    if (props.open)
      dialog.value
        ?.querySelector<HTMLElement>('[data-default-action]')
        ?.focus({ preventScroll: true })
  },
  { immediate: true }
)

// 宿主卸载时还原弹窗打开前的焦点，避免影响后来打开的其他弹窗。
onBeforeUnmount(() => {
  if (dialog.value?.contains(document.activeElement))
    previousFocus?.focus({ preventScroll: true })
})

// 冲突提示拥有键盘焦点时，Escape 取消余下项目，Tab 在本提示内循环。
function handleKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    emit('cancel')
    return
  }
  if (event.key !== 'Tab' || !dialog.value) return
  const controls = Array.from(
    dialog.value.querySelectorAll<HTMLElement>(
      'button:not(:disabled), input:not(:disabled)'
    )
  )
  const first = controls[0]
  const last = controls.at(-1)
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault()
    last?.focus()
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault()
    first?.focus()
  }
}
</script>

<template>
  <Teleport to="body">
    <Transition name="file-conflict">
      <div
        v-if="open"
        class="file-conflict-backdrop"
      >
        <section
          ref="dialog"
          class="overlay-surface file-conflict-dialog"
          role="alertdialog"
          aria-modal="true"
          :aria-labelledby="titleId"
          :aria-describedby="descriptionId"
          @keydown="handleKeydown"
        >
          <div
            class="bg-amber/12 text-amber grid size-9 shrink-0 place-items-center rounded-lg"
          >
            <AppIcon
              name="lucide:files"
              :size="18"
            />
          </div>
          <div class="min-w-0 flex-1">
            <h2
              :id="titleId"
              class="text-txt text-[13px] font-semibold"
            >
              {{
                local
                  ? t('本地已有同名文件或文件夹')
                  : t('远端已有同名文件或文件夹')
              }}
            </h2>
            <p
              :id="descriptionId"
              class="text-txt-3 mt-1 text-[11px] leading-4 break-all"
            >
              {{ t('files.conflict', { name: fileName }) }}
              <span
                v-if="directory"
                class="mt-1 block truncate font-mono"
                :title="directory"
                >{{ t('目标：{value0}', { value0: directory }) }}</span
              >
            </p>
            <AppCheckbox
              v-if="remaining > 0"
              v-model="always"
              class="mt-3"
              :label="t('对后续同名冲突应用此选择')"
              :description="
                t('本批次还有 {value0} 个项目待处理', { value0: remaining })
              "
            />
          </div>
          <footer class="col-span-2 mt-2 flex flex-wrap justify-end gap-2">
            <AppButton
              size="sm"
              variant="ghost"
              @click="emit('cancel')"
            >
              {{ cancelLabel || t('取消剩余操作') }}
            </AppButton>
            <AppButton
              size="sm"
              :variant="allowRename ? 'default' : 'primary'"
              :data-default-action="allowRename ? undefined : ''"
              @click="emit('skip')"
            >
              {{ t('跳过') }}
            </AppButton>
            <AppButton
              v-if="allowRename"
              size="sm"
              variant="primary"
              data-default-action
              @click="emit('rename')"
            >
              {{ t('保留两份') }}
            </AppButton>
            <AppButton
              v-if="allowOverwrite"
              size="sm"
              variant="danger"
              @click="emit('overwrite')"
            >
              {{ overwriteLabel || t('合并 / 覆盖') }}
            </AppButton>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.file-conflict-backdrop {
  position: fixed;
  inset: 0;
  z-index: 115;
  display: grid;
  place-items: center;
  background: rgb(0 0 0 / 0.48);
  padding: 24px;
  backdrop-filter: blur(3px);
}

.file-conflict-dialog {
  display: grid;
  width: min(410px, 100%);
  grid-template-columns: auto minmax(0, 1fr);
  gap: 11px;
  padding: 16px;
}

.file-conflict-enter-active,
.file-conflict-leave-active {
  transition: opacity 130ms ease;
}

.file-conflict-enter-from,
.file-conflict-leave-to {
  opacity: 0;
}

@media (prefers-reduced-motion: reduce) {
  .file-conflict-enter-active,
  .file-conflict-leave-active {
    transition: none;
  }
}
</style>
