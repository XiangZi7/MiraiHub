<script setup lang="ts">
import { computed, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import AppIcon from '@/components/ui/AppIcon.vue'
import IconButton from '@/components/ui/IconButton.vue'
import RemotePathInput from '@/components/workspace/RemotePathInput.vue'
import RemoteFileBookmarks from '@/components/workspace/remote-file-bookmarks.vue'
import type { RemoteFileBookmark } from '@/composables/useRemoteFiles'
import type { SshDirectoryListing, SshRemoteFile } from '@/types/ssh'
import type { FileSort } from '@/utils/file-sort'

const props = defineProps<{
  path: string
  entries: readonly SshRemoteFile[]
  connected: boolean
  loading: boolean
  local?: boolean
  showHidden?: boolean
  contextKey?: string
  bookmarks?: readonly RemoteFileBookmark[]
  listDirectory?: (path: string) => Promise<SshDirectoryListing>
}>()
const filter = defineModel<string>('filter', { required: true })
const sort = defineModel<FileSort>('sort')
const emit = defineEmits<{
  navigate: [path: string]
  search: []
  addBookmark: [name: string]
  removeBookmark: [path: string]
}>()
const { t } = useI18n()
const pathInput =
  useTemplateRef<InstanceType<typeof RemotePathInput>>('pathInput')
const crumbList = useTemplateRef<HTMLElement>('crumbList')
const columns = [
  { key: 'name', label: 'Name' },
  { key: 'size', label: 'Size' },
  { key: 'modified', label: 'Modified' },
] as const
const breadcrumbs = computed(() => {
  if (!props.path.startsWith('/') || props.local) return []
  const parts = props.path.split('/').filter(Boolean)
  const roots = [{ name: '/', path: '/' }]
  return roots.concat(
    parts.map((name, index) => ({
      name,
      path: `/${parts.slice(0, index + 1).join('/')}`,
    }))
  )
})

// 长路径导航完成后显示最末级路径，左侧仍能横向滚动到上层路径。
watch(
  breadcrumbs,
  () => {
    if (crumbList.value)
      crumbList.value.scrollLeft = crumbList.value.scrollWidth
  },
  { flush: 'post' }
)

/** 列标题首次点击按升序排列，重复点击在升序与降序之间切换。 */
function sortBy(key: FileSort['key']): void {
  const current = sort.value
  if (current)
    sort.value = {
      key,
      direction:
        key === current.key && current.direction === 'ascending'
          ? 'descending'
          : 'ascending',
    }
}

/** 为带排序状态的列标题生成完整读屏说明。 */
function sortLabel(key: FileSort['key'], label: string): string {
  const column = t('按 {value0} 排序', { value0: t(label) })
  if (sort.value?.key !== key) return column
  return `${column} · ${sort.value.direction === 'ascending' ? t('升序') : t('降序')}`
}

/** 面板快捷键将输入焦点交给地址栏。 */
function focusPath(): void {
  pathInput.value?.focus()
}
defineExpose({ focusPath })
</script>
<template>
  <div
    class="border-line-soft flex shrink-0 flex-col gap-1 border-b px-2 py-1.5"
  >
    <div class="flex min-w-0 items-center gap-1">
      <RemotePathInput
        ref="pathInput"
        class="min-w-0 flex-1"
        :path="path"
        :entries="entries"
        :connected="connected"
        :loading="loading"
        :local="local"
        :show-hidden="showHidden"
        :context-key="contextKey"
        :list-directory="listDirectory"
        @navigate="emit('navigate', $event)"
      />
      <RemoteFileBookmarks
        v-if="bookmarks"
        :key="contextKey"
        :path="path"
        :bookmarks="bookmarks"
        :disabled="!connected || !path"
        @navigate="emit('navigate', $event)"
        @add="emit('addBookmark', $event)"
        @remove="emit('removeBookmark', $event)"
      />
    </div>
    <nav
      v-if="breadcrumbs.length > 1"
      ref="crumbList"
      class="scroll-none flex min-w-0 items-center gap-0.5 overflow-x-auto"
      :aria-label="t('目录层级')"
    >
      <template
        v-for="(crumb, index) in breadcrumbs"
        :key="crumb.path"
      >
        <AppIcon
          v-if="index"
          name="lucide:chevron-right"
          :size="10"
          class="text-txt-4"
          aria-hidden="true"
        />
        <span
          v-if="index === breadcrumbs.length - 1"
          class="text-txt-2 shrink-0 px-1 text-[10px]"
          aria-current="location"
          >{{ crumb.name }}</span
        >
        <button
          v-else
          type="button"
          class="text-txt-3 hover:bg-hover hover:text-txt shrink-0 rounded px-1 py-0.5 text-[10px]"
          :title="crumb.path"
          @click="emit('navigate', crumb.path)"
        >
          {{ crumb.name }}
        </button>
      </template>
    </nav>
  </div>
  <div
    class="border-line-soft flex shrink-0 items-center gap-2 border-b px-3 py-1.5"
  >
    <AppIcon
      name="lucide:search"
      :size="13"
      class="text-txt-3"
    />
    <input
      v-model="filter"
      :aria-label="t('筛选当前目录文件')"
      :placeholder="t('筛选当前目录文件…')"
      class="text-txt min-w-0 flex-1 bg-transparent text-xs outline-none"
      @keydown.esc.stop="filter = ''"
    />
    <IconButton
      v-if="filter"
      icon="lucide:x"
      :size="12"
      :title="t('清除文件筛选')"
      @click="filter = ''"
    />
    <IconButton
      v-if="!local"
      icon="lucide:folder-search"
      :size="14"
      :title="t('搜索当前目录及子目录')"
      :disabled="!connected || !path"
      @click="emit('search')"
    />
  </div>
  <div
    class="remote-file-columns border-line-soft text-txt-3 grid shrink-0 grid-cols-[1fr_80px_130px] gap-3 border-b px-3 py-1.5 text-[11px] font-medium"
  >
    <template
      v-for="column in columns"
      :key="column.key"
    >
      <button
        v-if="sort"
        type="button"
        class="hover:text-txt flex min-w-0 items-center gap-1 text-left"
        :class="[
          column.key === 'size' && 'justify-end',
          column.key === 'modified' && 'remote-file-modified',
          sort.key === column.key && 'text-txt-2',
        ]"
        :aria-pressed="sort.key === column.key"
        :aria-label="sortLabel(column.key, column.label)"
        :title="sortLabel(column.key, column.label)"
        @click="sortBy(column.key)"
      >
        <span class="truncate">{{ t(column.label) }}</span>
        <AppIcon
          v-if="sort.key === column.key"
          :name="
            sort.direction === 'ascending'
              ? 'lucide:chevron-up'
              : 'lucide:chevron-down'
          "
          :size="11"
          aria-hidden="true"
        />
      </button>
      <span
        v-else
        :class="
          column.key === 'size'
            ? 'text-right'
            : column.key === 'modified' && 'remote-file-modified'
        "
        >{{ t(column.label) }}</span
      >
    </template>
  </div>
</template>
