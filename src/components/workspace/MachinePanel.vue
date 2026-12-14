<script setup lang="ts">
import { useI18n } from 'vue-i18n'

import {
  computed,
  defineAsyncComponent,
  nextTick,
  reactive,
  shallowRef,
  toRefs,
  useTemplateRef,
  watch,
} from 'vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppSegmentGroup from '@/components/ui/AppSegmentGroup.vue'
import IconButton from '@/components/ui/IconButton.vue'
import { MACHINE_VIEWS } from '@/constants/workspace'
import type { MachineViewId } from '@/types'
import type {
  LocalConnectionSettings,
  SavedConnection,
} from '@/types/connection'
import type { AgentContextRequest, AgentTarget } from '@/types/agent'
import type { AgentTerminalTarget } from '@/composables/useAgentContextBus'
import { cn } from '@/utils/cn'
import { skinRuntime } from '@/utils/skin-state'
import FilesView from '@/components/workspace/FilesView.vue'
import LocalFilePane from '@/components/workspace/local-file-pane.vue'

const AiAgentPanel = defineAsyncComponent(
  () => import('@/components/agent/AiAgentPanel.vue')
)

const { t } = useI18n()
// 只替换图标，皮肤变化时保留当前文件目录、草稿和已访问的视图。
const views = computed(() =>
  skinRuntime.layout === 'twilight'
    ? MACHINE_VIEWS.map(item => ({
        ...item,
        icon: item.id === 'files' ? 'lucide:folder' : 'lucide:sparkles',
      }))
    : MACHINE_VIEWS
)

/**
 * 机器详情面板。
 * 文件和 AI Agent 共用机器侧面板；Agent 首次打开后保持挂载，保留当前草稿与会话。
 */

const props = defineProps<{
  /** 当前标签对应的连接，无标签时为 undefined */
  connection?: SavedConnection
  localSettings?: Pick<LocalConnectionSettings, 'workingDirectory'>
  terminalInsertTarget?: AgentTerminalTarget
  title?: string
  active: boolean
  /** 后端终端会话 id，未连上时为空串 */
  sessionId: string
  /** 当前连接独立管理并适配当前分屏的面板宽度 */
  width: number
  contextRequest?: AgentContextRequest | null
}>()

// 当前视图属于这条连接，文件/Agent 的切换不会影响其他分屏。
const view = defineModel<MachineViewId>('view', { required: true })

const emit = defineEmits<{
  /** 请求收起面板 */
  close: []
  contextConsumed: [id: string]
}>()

// 转成 ref 传给子组件的 composable：它们 watch 会话 id 的变化来重新取数
const filesView = useTemplateRef<InstanceType<typeof FilesView>>('filesView')
async function upload(): Promise<void> {
  view.value = 'files'
  await nextTick()
  await filesView.value?.pickUploadFiles()
}
defineExpose({ upload })

const agentVisited = shallowRef(false)
const filesVisited = shallowRef(false)
watch(
  () => (props.active ? view.value : null),
  current => {
    if (current === 'agent') agentVisited.value = true
    if (current === 'files') filesVisited.value = true
  },
  { immediate: true }
)
const target = computed<AgentTarget>(() => ({
  kind: props.localSettings ? 'local' : 'ssh',
  sessionId: props.sessionId,
  database: '',
}))
// 响应式状态
const state = reactive({
  // 文件双栏开关放在标题栏，切换文件与 Agent 时保留当前布局。
  dualPane: false,
  // 从文件浏览器显式附加到 AI 的配置原文
  fileContext: null as AgentContextRequest | null,
})
const { dualPane, fileContext } = toRefs(state)
function contextConsumed(id: string): void {
  if (state.fileContext?.id === id) state.fileContext = null
  emit('contextConsumed', id)
}
function askAgentFile(request: {
  sessionId: string
  path: string
  text: string
}): void {
  if (request.sessionId !== props.sessionId) return
  state.fileContext = {
    id: crypto.randomUUID(),
    target: { ...target.value },
    source: 'file',
    intent: 'explain',
    name: request.path.split('/').at(-1) || 'config.txt',
    content: JSON.stringify(
      { path: request.path, text: request.text },
      null,
      2
    ),
  }
  view.value = 'agent'
}
watch(
  () => props.sessionId,
  () => {
    state.fileContext = null
  }
)
</script>

<template>
  <section
    data-machine-panel
    class="machine-pane pane min-w-0 shrink-0"
    :style="{ width: `${props.width}px` }"
  >
    <!-- 视图切换 -->
    <header
      class="border-line-soft flex h-10 shrink-0 items-center gap-1 border-b px-2"
    >
      <AppSegmentGroup class="machine-views contents">
        <button
          v-for="item in views"
          :key="item.id"
          type="button"
          :class="cn('seg', view === item.id && 'seg-active')"
          :title="t(item.label)"
          :aria-label="t(item.label)"
          :aria-pressed="view === item.id"
          @click="view = item.id"
        >
          <AppIcon
            :name="item.icon"
            :size="13"
          />
          <span v-if="width >= 300">{{ t(item.label) }}</span>
          <span
            v-if="item.id === 'agent' && width >= 300"
            class="machine-beta text-blue bg-blue/10 rounded px-1 text-[8px]"
            >BETA</span
          >
        </button>
      </AppSegmentGroup>

      <div class="machine-spacer flex-1" />

      <IconButton
        v-if="view === 'files' && !localSettings"
        icon="lucide:columns-2"
        :size="14"
        :title="t('本地与远端双栏')"
        :class="dualPane && 'text-accent'"
        :aria-pressed="dualPane"
        @click="dualPane = !dualPane"
      />
      <!-- 保留双栏按钮的空间，避免切到 AI 时分段栏和文字突然变宽。 -->
      <span
        v-else-if="!localSettings && skinRuntime.layout === 'twilight'"
        class="size-6 shrink-0"
        aria-hidden="true"
      />
      <IconButton
        icon="lucide:panel-right-close"
        class="machine-close"
        :size="14"
        :title="t('收起机器面板')"
        @click="$emit('close')"
      />
    </header>

    <div
      v-if="filesVisited"
      v-show="view === 'files'"
      class="panel-fade-in flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <LocalFilePane
        v-if="localSettings"
        :session-id="sessionId"
        :initial-path="localSettings.workingDirectory"
      />
      <FilesView
        v-else
        ref="filesView"
        v-model:dual-pane="dualPane"
        :session-id="sessionId"
        :connection-id="connection?.id"
        @ask-agent="askAgentFile"
        :connection-name="
          connection ? `${connection.name} (${connection.host})` : ''
        "
      />
    </div>
    <AiAgentPanel
      v-if="agentVisited"
      v-show="view === 'agent'"
      class="panel-fade-in"
      :target="target"
      :context-request="fileContext || contextRequest"
      :title="connection?.name || title"
      :active="active && view === 'agent'"
      :terminal-insert-target="terminalInsertTarget"
      embedded
      @context-consumed="contextConsumed"
    />
  </section>
</template>

<style scoped>
.machine-pane {
  container-type: inline-size;
  container-name: machine-pane;
}
@container machine-pane (max-width: 360px) {
  :deep(.remote-file-columns) {
    grid-template-columns: minmax(0, 1fr) 60px;
    gap: 8px;
  }
  :deep(.remote-file-modified) {
    display: none;
  }
}
</style>
