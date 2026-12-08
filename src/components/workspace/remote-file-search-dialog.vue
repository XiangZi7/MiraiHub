<script setup lang="ts">
import {
  onBeforeUnmount,
  onMounted,
  reactive,
  shallowRef,
  toRefs,
  useTemplateRef,
} from 'vue'
import { useI18n } from 'vue-i18n'
import * as ssh from '@/api/ssh'
import AppButton from '@/components/ui/AppButton.vue'
import AppDialog from '@/components/ui/AppDialog.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppInput from '@/components/ui/AppInput.vue'
import { toast } from '@/composables/useToast'
import { fileIcon } from '@/constants/files'
import {
  searchRemoteFileNames,
  type RemoteFileSearchResult,
} from '@/utils/remote-file-search'

const props = defineProps<{
  sessionId: string
  directory: string
  showHidden: boolean
}>()
const emit = defineEmits<{
  close: []
  reveal: [result: RemoteFileSearchResult]
}>()
const { t } = useI18n()
const query = shallowRef('')
const searchInput = useTemplateRef<InstanceType<typeof AppInput>>('searchInput')
const state = reactive({
  running: false,
  searched: false,
  stopped: false,
  scanned: 0,
  skipped: 0,
  limited: false,
  results: [] as RemoteFileSearchResult[],
})
const { running, searched, stopped, scanned, skipped, limited, results } =
  toRefs(state)
let controller: AbortController | undefined
let activeSearch = Promise.resolve()
let previousFocus: HTMLElement | null = null

// 打开搜索后直接接收键盘输入，关闭时可回到触发入口。
onMounted(() => {
  const field = searchInput.value?.$el as HTMLInputElement | undefined
  previousFocus = (field?.ownerDocument?.activeElement as HTMLElement) ?? null
  field?.focus?.()
})

/** 在已提交的读取结束后开始新查询，以免反复停止和开始占满 SSH 读取通道。 */
async function start(): Promise<void> {
  const keyword = query.value.trim()
  if (!keyword || state.running) return
  const sessionId = props.sessionId
  const { directory, showHidden } = props
  const next = new AbortController()
  controller = next
  Object.assign(state, {
    running: true,
    searched: false,
    stopped: false,
    scanned: 0,
    skipped: 0,
    limited: false,
    results: [],
  })
  const search = activeSearch.then(async () => {
    await searchRemoteFileNames({
      directory,
      query: keyword,
      showHidden,
      signal: next.signal,
      listDirectory: path => ssh.listDirectory(sessionId, path),
      onProgress: ({ matches, scanned, skipped, limited }) => {
        state.results.push(...matches)
        Object.assign(state, { scanned, skipped, limited })
      },
    })
  })
  activeSearch = search.catch(() => {})
  try {
    await search
    if (next.signal.aborted) return
    state.searched = true
  } catch (error) {
    if (!next.signal.aborted)
      toast.error({
        title: t('搜索远端文件失败'),
        description: ssh.errorMessage(error),
      })
  } finally {
    if (controller === next) {
      state.running = false
      controller = undefined
    }
  }
}

/** 停止继续扫描，已找到的文件仍可定位。 */
function stop(): void {
  controller?.abort()
  controller = undefined
  state.running = false
  state.stopped = true
}

// 关闭弹窗时撤销扫描，避免迟到的结果更新已卸载的列表。
onBeforeUnmount(() => {
  controller?.abort()
  if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true })
})

/** 停止扫描并把结果交给主文件列表定位。 */
function reveal(result: RemoteFileSearchResult): void {
  if (state.running) stop()
  emit('reveal', result)
}
</script>

<template>
  <AppDialog
    wide
    trap-focus
    :title="t('搜索远端文件')"
    @close="emit('close')"
  >
    <p
      class="text-txt-3 truncate font-mono text-xs"
      :title="directory"
    >
      {{ directory }}
    </p>
    <form
      class="mt-2 flex items-center gap-2"
      @submit.prevent="start"
    >
      <AppInput
        ref="searchInput"
        v-model="query"
        type="search"
        :readonly="running"
        :aria-label="t('文件名关键词')"
        :placeholder="t('文件名关键词')"
      />
      <AppButton
        v-if="running"
        @click="stop"
        >{{ t('停止搜索') }}</AppButton
      >
      <AppButton
        v-else
        variant="primary"
        type="submit"
        :disabled="!query.trim()"
        >{{ t('搜索') }}</AppButton
      >
    </form>
    <div
      class="text-txt-3 mt-2 flex items-center gap-2 text-xs"
      role="status"
    >
      <AppIcon
        v-if="running"
        name="lucide:loader-circle"
        :size="13"
        class="text-accent motion-safe:animate-spin"
        aria-hidden="true"
      />
      <span v-if="running || searched || stopped">
        {{
          stopped
            ? t('搜索已停止')
            : t('已扫描 {value0} 个目录', { value0: scanned })
        }}
      </span>
      <span v-if="skipped">{{
        t('跳过 {value0} 个无法读取的目录', { value0: skipped })
      }}</span>
    </div>
    <p
      v-if="limited"
      class="text-txt-3 mt-1 text-xs"
    >
      {{ t('已达到搜索上限，可从更具体的目录重新搜索。') }}
    </p>
    <ul
      v-if="results.length"
      class="scroll-thin mt-2 max-h-80 overflow-y-auto"
      :aria-label="t('搜索结果')"
    >
      <li
        v-for="result in results"
        :key="result.entry.path"
      >
        <button
          type="button"
          class="hover:bg-hover focus-visible:ring-accent flex w-full min-w-0 items-center gap-2 rounded px-2 py-1.5 text-left text-xs focus-visible:ring-1 focus-visible:outline-none"
          :title="result.entry.path"
          @click="reveal(result)"
        >
          <AppIcon
            :name="fileIcon(result.entry.name, result.entry.kind).icon"
            :size="16"
            aria-hidden="true"
          />
          <span class="grid min-w-0 flex-1 gap-0.5">
            <span class="text-txt truncate">{{ result.entry.name }}</span>
            <span class="text-txt-3 truncate font-mono text-[11px]">{{
              result.directory
            }}</span>
          </span>
          <AppIcon
            name="lucide:arrow-up-right"
            :size="13"
            class="text-txt-4"
            aria-hidden="true"
          />
        </button>
      </li>
    </ul>
    <p
      v-else-if="searched"
      class="text-txt-3 mt-4 text-center text-xs"
    >
      {{ t('没有找到匹配的文件或目录') }}
    </p>
  </AppDialog>
</template>
