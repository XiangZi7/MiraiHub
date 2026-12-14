<script setup lang="ts">
import { computed, shallowRef, toRef, useId, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import AppIcon from '@/components/ui/AppIcon.vue'
import { useSystemStats } from '@/composables/useSystemStats'
import { formatRate, formatUptime, percent, splitKb } from '@/utils/format'
import { copyText } from '@/utils/clipboard'
import { toast } from '@/composables/useToast'
import { requestAgentContext } from '@/composables/useAgentContextBus'
import { serverAlerts, serverSnapshotText } from '@/utils/server-alerts'
import { skinRuntime } from '@/utils/skin-state'

const props = defineProps<{ sessionId: string; active: boolean }>()
const twilight = computed(() => skinRuntime.layout === 'twilight')
const { t } = useI18n()
const detailsId = useId()
const details = useTemplateRef<HTMLElement>('details')
watch([() => props.sessionId, () => props.active], () =>
  details.value?.hidePopover()
)
const detailsPosition = shallowRef({ left: '0px', top: '0px' })
/** 在监控入口下方打开详情，靠近右边缘时让浮层留在窗口内。 */
function positionDetails(event: MouseEvent): void {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  detailsPosition.value = {
    left: `${Math.max(8, Math.min(rect.right - 340, window.innerWidth - 348))}px`,
    top: `${rect.bottom + 8}px`,
  }
}
const { stats, loading, error, refresh } = useSystemStats(
  toRef(props, 'sessionId'),
  toRef(props, 'active')
)
const systemInfo = computed(() => {
  const snapshot = stats.value
  if (!snapshot) return ''
  return [
    snapshot.hostname,
    snapshot.os,
    snapshot.kernel,
    snapshot.arch,
    snapshot.cpu.model,
    `${t('Online users')}: ${snapshot.onlineUsers}`,
  ].join('\n')
})
/** 给进度条限定填充范围并区分负载，详情和复制仍使用完整的指标值。 */
function metricGauge(main: string, sub: string, percent: number) {
  return {
    main,
    sub,
    width: `${Math.min(100, Math.max(3, percent))}%`,
    tone:
      percent >= 85 ? 'bg-danger' : percent >= 65 ? 'bg-orange' : 'bg-success',
  }
}

/** 内存与磁盘采用同一刻度，已用和总量单位一致时只保留末尾的单位。 */
function usage(used: number, total: number) {
  const current = splitKb(used)
  const capacity = splitKb(total)
  const main =
    current.unit === capacity.unit
      ? current.value
      : `${current.value} ${current.unit}`
  const sub = `${capacity.value} ${capacity.unit}`
  return {
    value: `${main}/${sub}`,
    gauge: metricGauge(main, `/ ${sub}`, total > 0 ? (used / total) * 100 : 0),
  }
}
/** 监控栏和详情弹窗复用同一份会话快照。 */
const metrics = computed(() => {
  const snapshot = stats.value
  if (!snapshot) return []
  const { cpu, memory, disk, network } = snapshot
  const cores = twilight.value
    ? t('{count} 核', { count: cpu.cores })
    : `${cpu.cores}C`
  const diskUsage = usage(disk.usedKb, disk.totalKb)
  return [
    {
      id: 'cpu',
      icon: 'lucide:cpu',
      gauge: metricGauge(`${cpu.usage.toFixed(0)}%`, cores, cpu.usage),
      value: `${cpu.usage.toFixed(0)}% (${cores})`,
      title: `CPU · ${t('{value0} 核 · 负载 {value1}', { value0: cpu.cores, value1: cpu.load[0].toFixed(2) })}`,
    },
    {
      id: 'memory',
      icon: 'lucide:memory-stick',
      ...usage(memory.usedKb, memory.totalKb),
      title: `${t('Memory')} · ${percent(memory.usedKb, memory.totalKb)}`,
    },
    {
      id: 'disk',
      icon: 'lucide:hard-drive',
      gauge: diskUsage.gauge,
      value: `${diskUsage.value} (${percent(disk.usedKb, disk.totalKb)})`,
      title: t('Disk'),
    },
    {
      id: 'download',
      icon: twilight.value ? 'lucide:arrow-down' : 'lucide:arrow-down-to-line',
      value: formatRate(network.rxBytesPerSec),
      title: t('下载速率'),
      tone: 'text-success',
    },
    {
      id: 'upload',
      icon: twilight.value ? 'lucide:arrow-up' : 'lucide:arrow-up-from-line',
      value: formatRate(network.txBytesPerSec),
      title: t('上传速率'),
      tone: 'text-blue',
    },
    {
      id: 'uptime',
      icon: 'lucide:clock',
      value: formatUptime(snapshot.uptimeSecs),
      title: `${t('Uptime')}\n${systemInfo.value}`,
    },
  ]
})
// 暮光将上下行合成一列，运行时间放在末尾。详情和复制始终包含全部指标。
const barMetrics = computed(() =>
  twilight.value ? metrics.value.filter(metric => metric.gauge) : metrics.value
)
const rates = computed(() =>
  metrics.value.filter(
    metric => metric.id === 'download' || metric.id === 'upload'
  )
)
/** 超过阈值的指标描述，为空表示一切正常 */
const alerts = computed(() => serverAlerts(stats.value))
/** 将告警快照放入当前会话的 AI 草稿。 */
function analyzeAlerts(): void {
  const snapshot = stats.value
  if (!snapshot) return
  const handled = requestAgentContext({
    sessionId: props.sessionId,
    intent: 'explain',
    name: t('服务器监控快照.txt'),
    content: serverSnapshotText(snapshot, alerts.value),
  })
  if (!handled) toast.error(t('没有可用的 AI 助手，请先连接终端'))
}
// 复制系统信息与当前指标。
async function copyInfo(): Promise<void> {
  try {
    await copyText(
      [
        systemInfo.value,
        ...metrics.value.map(
          metric => `${metric.title.split('\n')[0]}: ${metric.value}`
        ),
      ].join('\n')
    )
    toast.success(t('服务器信息已复制'))
  } catch (error) {
    toast.error({ title: t('复制服务器信息失败'), description: String(error) })
  }
}
</script>

<template>
  <div
    class="server-status-bar"
    :class="{ 'twilight-status-bar': twilight }"
  >
    <div
      v-if="stats && !error"
      class="server-metrics"
      :aria-label="t('服务器指标')"
      :tabindex="twilight ? undefined : 0"
    >
      <span
        v-for="metric in barMetrics"
        :key="metric.id"
        class="server-metric"
        :data-metric="metric.id"
        :title="metric.title"
        :aria-label="`${metric.title}: ${metric.value}`"
      >
        <AppIcon
          :name="metric.icon"
          :size="twilight ? 14 : 13"
          :class="metric.tone"
        />
        <span
          v-if="twilight && metric.gauge"
          class="server-gauge"
        >
          <span class="server-gauge-value">
            <strong>{{ metric.gauge.main }}</strong>
            <span>{{ metric.gauge.sub }}</span>
          </span>
          <span
            class="server-gauge-track"
            aria-hidden="true"
          >
            <span
              :class="metric.gauge.tone"
              :style="{ width: metric.gauge.width }"
            />
          </span>
        </span>
        <span v-else>{{ metric.value }}</span>
      </span>
      <template v-if="twilight">
        <span class="server-metric server-rates">
          <span
            v-for="rate in rates"
            :key="rate.id"
            :data-metric="rate.id"
            :title="rate.title"
            :aria-label="`${rate.title}: ${rate.value}`"
          >
            <AppIcon
              :name="rate.icon"
              :size="10"
              :class="rate.tone"
            />
            {{ rate.value }}
          </span>
        </span>
        <span
          class="server-metric server-uptime"
          data-metric="uptime"
          :title="`${t('Uptime')}\n${systemInfo}`"
        >
          <AppIcon
            name="lucide:clock"
            :size="13"
          />
          {{
            t('已运行 {duration}', { duration: formatUptime(stats.uptimeSecs) })
          }}
        </span>
      </template>
    </div>
    <button
      v-if="stats && !error"
      type="button"
      class="metrics-details-trigger"
      :popovertarget="detailsId"
      :title="t('服务器指标')"
      :aria-label="t('服务器指标')"
      @click="positionDetails"
    >
      <AppIcon
        name="lucide:chevron-down"
        :size="12"
      />
    </button>
    <button
      v-if="!twilight && stats && !error && alerts.length"
      type="button"
      class="text-danger hover:bg-hover ml-1 inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[11px] whitespace-nowrap"
      :title="[...alerts, t('让 AI 分析')].join('\n')"
      :aria-label="t('让 AI 分析')"
      @click="analyzeAlerts"
    >
      <AppIcon
        name="lucide:sparkles"
        :size="12"
      />{{ t('让 AI 分析') }}
    </button>
    <div
      ref="details"
      :id="detailsId"
      popover="auto"
      class="metrics-details"
      :style="detailsPosition"
    >
      <p class="text-txt mb-3 text-xs font-medium">{{ t('服务器指标') }}</p>
      <div
        v-for="metric in metrics"
        :key="metric.id"
        class="metrics-detail-row"
      >
        <AppIcon
          :name="metric.icon"
          :size="13"
          :class="metric.tone"
        />
        <span class="flex-1">{{ metric.title.split('\n')[0] }}</span
        ><span>{{ metric.value }}</span>
      </div>
      <p class="border-line-soft mt-3 border-t pt-3 whitespace-pre-line">
        {{ systemInfo }}
      </p>
      <div class="mt-3 flex flex-wrap gap-3">
        <button
          type="button"
          class="text-txt-2 hover:text-txt cursor-pointer"
          :disabled="loading"
          @click="refresh"
        >
          {{ t('刷新系统信息') }}
        </button>
        <button
          type="button"
          class="text-txt-2 hover:text-txt cursor-pointer"
          @click="copyInfo"
        >
          {{ t('复制信息') }}
        </button>
      </div>
    </div>
    <button
      v-if="error"
      type="button"
      class="metrics-error"
      :title="`${error}\n${t('刷新系统信息')}`"
      :aria-label="t('刷新系统信息')"
      @click="refresh"
    >
      <AppIcon
        name="lucide:circle-alert"
        :size="13"
      /><span>{{ t('指标暂不可用') }}</span>
    </button>
    <span
      v-else-if="loading"
      class="metrics-loading"
      role="status"
      :aria-label="t('正在采集指标…')"
    >
      <AppIcon
        v-if="twilight"
        name="lucide:loader-circle"
        :size="13"
        class="motion-safe:animate-spin"
      />
      <span>{{ t('正在采集指标…') }}</span>
    </span>
  </div>
</template>

<style scoped>
.server-status-bar {
  display: flex;
  align-items: center;
  flex: 1;
  min-width: 0;
}
.server-metrics {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 12px;
  overflow-x: auto;
  scrollbar-width: none;
  padding: 5px 0;
}
.metrics-details-trigger {
  display: grid;
  place-items: center;
  flex-shrink: 0;
  width: 20px;
  height: 26px;
  color: var(--color-txt-3);
  cursor: pointer;
}
.metrics-details-trigger:hover {
  color: var(--color-txt);
}
.metrics-details {
  position: fixed;
  margin: 0;
  width: 340px;
  max-width: calc(100vw - 16px);
  max-height: 70vh;
  overflow-y: auto;
  padding: 14px;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-panel);
  /* 浮层玻璃与其余 popover（Toast、菜单）统一：模糊 + 提饱和透出背景 */
  -webkit-backdrop-filter: blur(30px) saturate(175%);
  backdrop-filter: blur(30px) saturate(175%);
  color: var(--color-txt-3);
  box-shadow: 0 12px 32px #0004;
  font-size: 11px;
}
.metrics-detail-row {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 0;
  font-variant-numeric: tabular-nums;
}
.server-metrics::-webkit-scrollbar {
  display: none;
}
.server-metric {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  gap: 4px;
  color: var(--color-txt-3);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.metrics-error,
.metrics-loading {
  display: flex;
  align-items: center;
  gap: 5px;
  color: var(--color-txt-3);
  font-size: 11px;
  white-space: nowrap;
}
.metrics-error {
  cursor: pointer;
}
.metrics-error:hover {
  color: var(--color-txt);
}
.server-metrics:focus-visible,
.metrics-error:focus-visible {
  outline: 1px solid var(--color-accent);
  outline-offset: 2px;
  border-radius: 3px;
}

/* 使用监控栏实际可用宽度，适配长连接名、分屏、侧栏缩放和中英文。 */
.twilight-status-bar {
  container: server-status / inline-size;
}
.twilight-status-bar .server-metrics {
  flex: 1;
  flex-wrap: wrap;
  align-content: start;
  gap: 0;
  height: 36px;
  overflow: clip;
  padding: 0;
}
/* 分隔符和指标都占完整一行的高度，放不下的卡片整块换到不可见行，详情仍可展开。 */
.twilight-status-bar .server-metrics::before {
  content: '';
  flex: none;
  width: 1px;
  height: 36px;
  margin-right: 4px;
  background: linear-gradient(var(--sep), var(--sep)) center / 1px 20px
    no-repeat;
}
.twilight-status-bar .server-metric {
  height: 36px;
  gap: 8px;
  padding-inline: 8px;
  border-radius: 8px;
  color: var(--label-3);
  font-size: 10.5px;
  line-height: 14px;
  transition: background-color 150ms;
}
.twilight-status-bar .server-metric:hover {
  background: var(--fill-1);
}
.server-gauge {
  display: grid;
  gap: 5px;
}
.server-gauge-value {
  display: flex;
  align-items: baseline;
  gap: 4px;
}
.server-gauge-value strong {
  color: var(--label);
  font-size: 12px;
  font-weight: 600;
  line-height: 16px;
}
.server-gauge-track {
  width: 64px;
  height: 3px;
  border-radius: 99px;
  background: var(--fill-2);
}
.server-gauge-track > span {
  display: block;
  height: 100%;
  border-radius: inherit;
  transition: width 700ms cubic-bezier(0.32, 0.72, 0, 1);
}
.twilight-status-bar .server-rates {
  flex-direction: column;
  align-items: start;
  justify-content: center;
  gap: 3px;
  line-height: 1;
  color: var(--label-2);
}
.server-rates > span {
  display: flex;
  align-items: center;
  gap: 4px;
}
.twilight-status-bar .server-uptime {
  gap: 6px;
  font-size: 11px;
  color: var(--label-2);
}
.server-uptime svg {
  color: var(--label-3);
}
@container server-status (width < 132px) {
  .twilight-status-bar .server-metrics {
    visibility: hidden;
  }
  .metrics-loading span,
  .metrics-error span {
    display: none;
  }
}
</style>
