<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import AppIcon from '@/components/ui/AppIcon.vue'

const props = defineProps<{ value: string; active?: boolean }>()
const emit = defineEmits<{ open: [] }>()
const { t } = useI18n()

// 只截取单元格需要显示的内容，完整文档由值查看器按需解析。
const preview = computed(() => {
  const text = props.value.trimStart()
  return text.length > 160 ? `${text.slice(0, 160)}…` : text
})
</script>

<template>
  <div class="flex min-w-0 flex-1 items-center gap-1.5">
    <button
      type="button"
      :tabindex="active ? 0 : -1"
      class="bg-violet/10 text-violet hover:bg-violet/20 focus-visible:ring-violet/70 inline-flex min-h-5 shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 text-[10px] font-medium focus-visible:ring-1 focus-visible:outline-none"
      :title="t('查看 JSON')"
      :aria-label="t('查看 JSON')"
      @dblclick.stop
      @click.stop="emit('open')"
    >
      <AppIcon
        name="lucide:braces"
        :size="11"
        aria-hidden="true"
      />
      JSON
    </button>
    <span class="min-w-0 truncate">{{ preview }}</span>
  </div>
</template>
