<script setup lang="ts">
import { nextTick, shallowRef, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import AppIcon from '@/components/ui/AppIcon.vue'

const props = defineProps<{
  page: number
  totalPages?: number
  pageSize: number
  disabled: boolean
}>()
const emit = defineEmits<{ jump: [page: number] }>()
const { t } = useI18n()
const editing = shallowRef(false)
const field = useTemplateRef<HTMLInputElement>('field')
const trigger = useTemplateRef<HTMLButtonElement>('trigger')

/** 点页码后选中当前值，键盘用户可以直接输入目标页。 */
async function open(): Promise<void> {
  if (props.disabled) return
  editing.value = true
  await nextTick()
  field.value?.focus()
  field.value?.select()
}

/** Esc 或提交后将焦点还给页码按钮；Tab 离开时保留用户选中的焦点。 */
async function close(restoreFocus: boolean): Promise<void> {
  editing.value = false
  if (restoreFocus) {
    await nextTick()
    trigger.value?.focus()
  }
}

/** 只有合法页码才触发导航；由父组件统一处理未提交改动和实际读取。 */
function submit(): void {
  const target = field.value?.valueAsNumber
  if (
    props.disabled ||
    target === undefined ||
    !Number.isSafeInteger(target) ||
    target < 1 ||
    !Number.isSafeInteger((target - 1) * props.pageSize)
  )
    return
  void close(true)
  emit('jump', target)
}

/** 输入框和确认按钮共用焦点区域，离开整个表单时撤销本次输入。 */
function leave(event: FocusEvent): void {
  if (
    !(event.currentTarget as HTMLElement).contains(
      event.relatedTarget as Node | null
    )
  )
    void close(false)
}

// 其他导航开始后关闭输入，避免旧页码草稿留在新的结果上。
watch([() => props.page, () => props.disabled], () => {
  editing.value = false
})
</script>

<template>
  <form
    v-if="editing"
    class="flex items-center gap-0.5"
    @submit.prevent="submit"
    @focusout="leave"
    @keydown.esc.stop.prevent="close(true)"
  >
    <input
      ref="field"
      class="field h-6 w-20 px-1.5 tabular-nums"
      type="number"
      inputmode="numeric"
      min="1"
      step="1"
      :max="Math.floor(Number.MAX_SAFE_INTEGER / pageSize) + 1"
      :value="page"
      :aria-label="t('目标页码')"
      required
    />
    <button
      type="submit"
      class="icon-btn"
      :aria-label="t('跳转到指定页')"
      :title="t('跳转到指定页')"
    >
      <AppIcon
        name="lucide:corner-down-left"
        :size="12"
      />
    </button>
  </form>
  <button
    v-else
    ref="trigger"
    type="button"
    class="hover:bg-hover rounded px-1.5 py-1 tabular-nums"
    :title="t('跳转到指定页')"
    :aria-label="t('第 {page} 页，跳转到指定页', { page })"
    :disabled="disabled"
    @click="open"
  >
    {{ t('database.page', { page: totalPages ? `${page.toLocaleString()} / ${totalPages.toLocaleString()}` : page }) }}
  </button>
</template>
