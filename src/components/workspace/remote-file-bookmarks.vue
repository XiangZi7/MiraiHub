<script setup lang="ts">
import { computed, nextTick, shallowRef, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'
import AppButton from '@/components/ui/AppButton.vue'
import AppDialog from '@/components/ui/AppDialog.vue'
import AppInput from '@/components/ui/AppInput.vue'
import IconButton from '@/components/ui/IconButton.vue'
import type { RemoteFileBookmark } from '@/composables/useRemoteFiles'

const props = defineProps<{
  path: string
  bookmarks: readonly RemoteFileBookmark[]
  disabled: boolean
}>()
const emit = defineEmits<{
  navigate: [path: string]
  add: [name: string]
  remove: [path: string]
}>()
const { t } = useI18n()
const open = shallowRef(false)
const name = shallowRef('')
const trigger = useTemplateRef<InstanceType<typeof IconButton>>('trigger')
const input = useTemplateRef<InstanceType<typeof AppInput>>('input')
const currentBookmark = computed(() =>
  props.bookmarks.find(item => item.path === props.path)
)

/** 打开收藏窗口，填入已有名称或采用当前路径的末段作为建议。 */
async function show(): Promise<void> {
  name.value =
    currentBookmark.value?.name ??
    props.path.split('/').filter(Boolean).at(-1) ??
    '/'
  open.value = true
  await nextTick()
  const field = input.value?.$el as HTMLInputElement | undefined
  field?.focus()
  field?.select()
}

/** 关闭收藏窗口并把键盘焦点还给工具栏入口。 */
async function close(): Promise<void> {
  open.value = false
  await nextTick()
  const button = trigger.value?.$el as HTMLButtonElement | undefined
  button?.focus()
}

/** 保存当前目录的显示名称；空白名称交给按钮校验。 */
function save(): void {
  if (name.value.trim()) emit('add', name.value)
}

/** 从收藏打开目录并关闭窗口。 */
function openBookmark(path: string): void {
  emit('navigate', path)
  void close()
}
</script>

<template>
  <IconButton
    ref="trigger"
    :icon="currentBookmark ? 'lucide:bookmark-check' : 'lucide:bookmark'"
    :title="t('目录收藏')"
    :disabled="disabled"
    aria-haspopup="dialog"
    :aria-expanded="open"
    @click="show"
  />
  <AppDialog
    v-if="open && !disabled"
    trap-focus
    :title="t('目录收藏')"
    @close="close"
  >
    <form
      class="flex items-center gap-2"
      @submit.prevent="save"
    >
      <AppInput
        ref="input"
        v-model="name"
        class="min-w-0 flex-1"
        :aria-label="t('收藏名称')"
        :placeholder="t('收藏名称')"
        maxlength="120"
      />
      <AppButton
        variant="primary"
        type="submit"
        :disabled="!name.trim()"
      >
        {{ currentBookmark ? t('更新收藏名称') : t('收藏当前目录') }}
      </AppButton>
    </form>
    <ul
      v-if="bookmarks.length"
      class="scroll-thin mt-3 max-h-64 space-y-1 overflow-auto"
      :aria-label="t('已收藏目录')"
    >
      <li
        v-for="bookmark in bookmarks"
        :key="bookmark.path"
        class="bg-card flex items-center gap-1 rounded-md px-1"
      >
        <button
          type="button"
          class="hover:bg-hover focus-visible:ring-accent grid min-w-0 flex-1 gap-0.5 rounded px-2 py-1.5 text-left text-xs focus-visible:ring-1 focus-visible:outline-none"
          :title="bookmark.path"
          @click="openBookmark(bookmark.path)"
        >
          <span class="text-txt truncate">{{ bookmark.name }}</span>
          <span class="text-txt-3 truncate font-mono text-[11px]">{{
            bookmark.path
          }}</span>
        </button>
        <IconButton
          icon="lucide:trash-2"
          :size="13"
          :title="t('移除收藏 {value0}', { value0: bookmark.name })"
          @click="emit('remove', bookmark.path)"
        />
      </li>
    </ul>
    <p
      v-else
      class="text-txt-3 mt-3 text-xs"
    >
      {{ t('此连接暂无目录收藏') }}
    </p>
  </AppDialog>
</template>
