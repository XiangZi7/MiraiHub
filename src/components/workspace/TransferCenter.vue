<script setup lang="ts">
import { useI18n } from 'vue-i18n'

import { computed, reactive, shallowRef, useTemplateRef, watch } from 'vue'
import { useEventListener, useIntervalFn, useNow } from '@vueuse/core'
import AppIcon from '@/components/ui/AppIcon.vue'
import {
  useFileTransfers,
  type FileTransferDirection,
  type FileTransferTask,
} from '@/composables/useFileTransfers'
import { formatBytes, formatRate } from '@/utils/format'
import { formatDuration } from '@/utils/time'
import { skinRuntime } from '@/utils/skin-state'
import TransferPanelFooter from './transfer/TransferPanelFooter.vue'
import TransferPanelHeader from './transfer/TransferPanelHeader.vue'
import TransferTaskGroup from './transfer/TransferTaskGroup.vue'
import TransferStatusFilter, {
  type TransferStatusFilter as TransferFilter,
} from './transfer/TransferStatusFilter.vue'

const { t } = useI18n()

interface TransferGroupView {
  key: string
  direction: FileTransferDirection
  connectionName: string
  tasks: FileTransferTask[]
}

const twilight = computed(() => skinRuntime.layout === 'twilight')

const {
  tasks,
  panelOpen: open,
  activeTasks,
  completedTasks,
  failedTasks,
  awaitingConnection,
  unreadCount,
  hasUnreadError,
  markAllSeen,
  pause,
  resume,
  cancel,
  pauseAll,
  resumeAll,
  cancelAll,
  clearSettled,
} = useFileTransfers()

const statusFilter = shallowRef<TransferFilter>('all')
const collapsedGroups = reactive(new Set<string>())
/** 按任务组记住开合状态，切换筛选或重新打开面板时仍可继续浏览。 */
function toggleGroup(key: string): void {
  if (collapsedGroups.has(key)) collapsedGroups.delete(key)
  else collapsedGroups.add(key)
}

function clearHistory(): void {
  clearSettled()
  // 清空历史后，旧的异常筛选和折叠状态会把下一批传输藏起来。
  if (twilight.value && !tasks.length) {
    statusFilter.value = 'all'
    collapsedGroups.clear()
  }
}

const triggerRoot = useTemplateRef<HTMLElement>('triggerRoot')
const panelRoot = useTemplateRef<HTMLElement>('panelRoot')
// 时钟只用于面板里的速率与剩余时间；面板关闭或没有活动任务时停掉，避免常驻每秒重算。
const {
  now,
  pause: pauseClock,
  resume: resumeClock,
} = useNow({
  controls: true,
  scheduler: update => useIntervalFn(update, 1000, { immediate: false }),
})

const statusCounts = computed<Record<TransferFilter, number>>(() => ({
  all: tasks.length,
  active: activeTasks.value.length,
  completed: completedTasks.value.length,
  failed: failedTasks.value.length,
}))
const visibleTasks = computed(() => {
  if (statusFilter.value === 'active') return activeTasks.value
  if (statusFilter.value === 'completed') return completedTasks.value
  if (statusFilter.value === 'failed') return failedTasks.value
  return tasks
})

const groups = computed<TransferGroupView[]>(() => {
  const byConnection = new Map<string, TransferGroupView>()

  for (const task of visibleTasks.value) {
    const connectionName = task.connectionName || t('Remote server')
    const key = `${task.direction}:${task.connectionName}`
    const existing = byConnection.get(key)
    if (existing) {
      existing.tasks.push(task)
      continue
    }
    byConnection.set(key, {
      key,
      direction: task.direction,
      connectionName,
      tasks: [task],
    })
  }

  return [...byConnection.values()]
})

const aggregate = computed(() => {
  const current = activeTasks.value.length ? activeTasks.value : tasks
  const totalBytes = current.reduce((sum, task) => sum + task.totalBytes, 0)
  const transferredBytes = current.reduce((sum, task) => {
    if (!task.totalBytes) return sum + task.transferredBytes
    return sum + Math.min(task.transferredBytes, task.totalBytes)
  }, 0)
  const progress = totalBytes
    ? Math.min(100, Math.round((transferredBytes / totalBytes) * 100))
    : current.length && current.every(task => task.status === 'completed')
      ? 100
      : 0
  const startedAt = current.length
    ? Math.min(...current.map(task => task.createdAt))
    : 0
  const elapsedSeconds = startedAt
    ? Math.max(1, (now.value.getTime() - startedAt) / 1000)
    : 0
  const rate = elapsedSeconds ? transferredBytes / elapsedSeconds : 0
  const remainingMs =
    rate > 0 && totalBytes > transferredBytes
      ? ((totalBytes - transferredBytes) / rate) * 1000
      : 0

  return { totalBytes, transferredBytes, progress, rate, remainingMs }
})

const canPause = computed(() =>
  activeTasks.value.some(task => task.status === 'running' && !task.kind)
)
const canResume = computed(
  () =>
    !canPause.value && activeTasks.value.some(task => task.status === 'paused')
)
const canCancel = computed(() => activeTasks.value.length > 0)
const canClear = computed(() => tasks.length > activeTasks.value.length)

const status = computed<{ label: string; icon: string; busy: boolean }>(() => {
  const active = activeTasks.value
  if (!active.length) {
    if (twilight.value && failedTasks.value.length) {
      const errors = failedTasks.value.filter(
        task => task.status === 'error'
      ).length
      const cancelled = failedTasks.value.length - errors
      return {
        label: [
          errors && t('transfer.failedCount', { count: errors }),
          cancelled && t('transfer.cancelledCount', { count: cancelled }),
        ]
          .filter(Boolean)
          .join(' · '),
        icon: errors ? 'lucide:circle-alert' : 'lucide:circle-x',
        busy: false,
      }
    }
    if (tasks.some(task => task.status === 'error'))
      return { label: t('Failed'), icon: 'lucide:circle-alert', busy: false }
    if (tasks.some(task => task.status === 'cancelled'))
      return { label: t('Cancelled'), icon: 'lucide:circle-x', busy: false }
    return tasks.length
      ? { label: t('Complete'), icon: 'lucide:circle-check', busy: false }
      : { label: t('Idle'), icon: 'lucide:moon', busy: false }
  }
  if (!active.some(task => task.status === 'running'))
    return active.some(task => task.status === 'queued')
      ? { label: t('Queued'), icon: 'lucide:clock', busy: false }
      : { label: t('Paused'), icon: 'lucide:pause', busy: false }
  const directions = new Set(active.map(task => task.direction))
  if (directions.size === 1 && directions.has('remote-move'))
    return {
      label: t('files.moving'),
      icon: 'lucide:loader-circle',
      busy: true,
    }
  if (directions.size > 1 || directions.has('remote-copy'))
    return {
      label: t('Transferring'),
      icon: 'lucide:loader-circle',
      busy: true,
    }
  return directions.has('upload')
    ? { label: t('Uploading'), icon: 'lucide:loader-circle', busy: true }
    : { label: t('Downloading'), icon: 'lucide:loader-circle', busy: true }
})

// 结束后按任务数汇总。字节传完仍可能校验失败，不能把它显示成「失败 100%」。
const overviewProgress = computed(() => {
  if (!twilight.value) return aggregate.value.progress
  if (
    !activeTasks.value.length ||
    activeTasks.value.some(task => !task.totalBytes)
  )
    return undefined
  return aggregate.value.progress
})

const footerSummary = computed(() => {
  if (twilight.value && !activeTasks.value.length) {
    const result = t('transfer.completedCount', {
      done: completedTasks.value.length,
      total: tasks.length,
    })
    const bytes = aggregate.value.transferredBytes
    return bytes ? `${result} · ${formatBytes(bytes)}` : result
  }
  if (twilight.value && (!status.value.busy || overviewProgress.value == null))
    return t('transfer.activeCount', { count: activeTasks.value.length })
  const total = aggregate.value.totalBytes
    ? formatBytes(aggregate.value.totalBytes)
    : activeTasks.value.length
      ? '--'
      : formatBytes(0)
  const rate = aggregate.value.rate ? formatRate(aggregate.value.rate) : '--'
  const remaining = aggregate.value.remainingMs
    ? ` · ${t('transfer.remaining', { duration: formatDuration(aggregate.value.remainingMs) })}`
    : ''
  return `${formatBytes(aggregate.value.transferredBytes)} / ${total} · ${rate}${remaining}`
})

const emptyLabel = computed(() => {
  if (statusFilter.value === 'active') return t('当前没有进行中的传输')
  if (statusFilter.value === 'completed') return t('还没有已完成的传输')
  if (statusFilter.value === 'failed') return t('当前没有错误或已取消的传输')
  return t('还没有文件传输')
})

watch(
  [
    open,
    () => (twilight.value ? status.value.busy : activeTasks.value.length > 0),
  ],
  ([visible, active]) => {
    // 打开或任务状态变化时先校准一次，暂停期间停住的旧时间不参与速率计算。
    if (visible) now.value = new Date()
    if (visible && active) resumeClock()
    else pauseClock()
  },
  { immediate: true }
)

watch([open, unreadCount], ([visible]) => {
  if (visible) markAllSeen()
})

useEventListener(
  document,
  'pointerdown',
  (event: PointerEvent) => {
    const target = event.target as Node
    if (
      !open.value ||
      triggerRoot.value?.contains(target) ||
      panelRoot.value?.contains(target)
    )
      return
    open.value = false
  },
  { capture: true }
)

useEventListener(window, 'keydown', (event: KeyboardEvent) => {
  if (open.value && event.key === 'Escape') open.value = false
})
</script>

<template>
  <div
    ref="triggerRoot"
    class="relative"
  >
    <button
      type="button"
      class="icon-btn transfer-trigger relative"
      :title="
        hasUnreadError
          ? t('文件传输：有失败的任务')
          : unreadCount
            ? t('文件传输：有新的传输结果')
            : t('文件传输')
      "
      :aria-label="t('文件传输')"
      :aria-expanded="open"
      aria-haspopup="dialog"
      @click="open = !open"
    >
      <AppIcon
        name="lucide:download"
        :size="15"
      />
      <span
        v-if="activeTasks.length"
        :class="['transfer-badge', hasUnreadError && 'transfer-badge-error']"
        >{{ Math.min(activeTasks.length, 9) }}</span
      >
      <span
        v-else-if="unreadCount"
        :class="['transfer-unread', hasUnreadError && 'transfer-badge-error']"
        aria-hidden="true"
      />
    </button>

    <Teleport to="body">
      <Transition name="transfer-center">
        <section
          v-if="open"
          ref="panelRoot"
          class="overlay-surface transfer-center"
          role="dialog"
          :aria-label="t('文件传输')"
        >
          <TransferPanelHeader
            :status-label="twilight && !tasks.length ? '' : status.label"
            :status-icon="status.icon"
            :busy="status.busy"
            :progress="overviewProgress"
            @close="open = false"
          />

          <TransferStatusFilter
            v-if="!twilight || tasks.length"
            v-model="statusFilter"
            :counts="statusCounts"
          />

          <div class="transfer-content scroll-thin">
            <TransferTaskGroup
              v-for="group in groups"
              :key="group.key"
              :direction="group.direction"
              :connection-name="group.connectionName"
              :tasks="group.tasks"
              :awaiting-connection="awaitingConnection"
              :expanded="!collapsedGroups.has(group.key)"
              @toggle="toggleGroup(group.key)"
              @pause="pause"
              @resume="resume"
              @cancel="cancel"
            />

            <div
              v-if="!groups.length"
              class="transfer-empty"
            >
              <AppIcon
                name="lucide:folder-clock"
                :size="24"
              />
              <p>
                {{
                  twilight && !tasks.length ? t('还没有文件传输') : emptyLabel
                }}
              </p>
            </div>
          </div>

          <TransferPanelFooter
            v-if="!twilight || tasks.length"
            :summary="footerSummary"
            :can-pause="canPause"
            :can-resume="canResume"
            :can-cancel="canCancel"
            :can-clear="canClear"
            @pause-all="pauseAll"
            @resume-all="resumeAll"
            @cancel-all="cancelAll"
            @clear-history="clearHistory"
          />
        </section>
      </Transition>
    </Teleport>
  </div>
</template>

<style scoped>
.transfer-badge {
  position: absolute;
  top: -2px;
  right: -3px;
  display: grid;
  min-width: 14px;
  height: 14px;
  place-items: center;
  border: 1px solid var(--color-panel);
  border-radius: 999px;
  background: var(--color-blue);
  padding: 0 3px;
  color: #fff;
  font-size: 8px;
  line-height: 1;
}

.transfer-unread {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--color-success);
}

.transfer-badge-error {
  background: var(--color-danger);
}

.transfer-center {
  position: fixed;
  z-index: 110;
  top: 42px;
  right: 8px;
  display: flex;
  width: min(420px, calc(100vw - 16px));
  height: min(560px, calc(100vh - 50px));
  overflow: hidden;
  flex-direction: column;
}

.transfer-content {
  min-height: 0;
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 8px 6px 10px;
}

.transfer-empty {
  display: grid;
  min-height: 240px;
  height: 100%;
  place-items: center;
  align-content: center;
  gap: 8px;
  color: var(--color-txt-3);
  font-size: 10.5px;
  text-align: center;
}

.transfer-center-enter-active,
.transfer-center-leave-active {
  transition:
    opacity 130ms ease,
    transform 130ms ease;
  transform-origin: top right;
}

.transfer-center-enter-from,
.transfer-center-leave-to {
  transform: translateY(-4px) scale(0.988);
  opacity: 0;
}

@media (prefers-reduced-motion: reduce) {
  .transfer-center-enter-active,
  .transfer-center-leave-active {
    transition: none;
  }
}
</style>
