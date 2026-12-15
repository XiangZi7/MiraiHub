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
const detailsWidth = 340
/** 宽栏跟随点击的指标，键盘打开时靠近展开箭头。界面缩放后也保留窗口边距。 */
function positionDetails(event: MouseEvent): void {
  const trigger = event.currentTarget as HTMLElement
  const rect = trigger.getBoundingClientRect()
  const scale = rect.width / trigger.offsetWidth || 1
  const right = Math.min(rect.right, window.innerWidth - 8) / scale
  const left =
    twilight.value && event.detail
      ? Math.min(event.clientX / scale - detailsWidth / 2, right - detailsWidth)
      : right - detailsWidth
  detailsPosition.value = {
    left: `${Math.max(8, left)}px`,
    top: `${rect.bottom / scale + 8}px`,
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
function metricGauge(label: string, detail: string, percent: number) {
  return {
    label,
    detail,
    percent: `${percent.toFixed(0)}%`,
    width: `${Math.min(100, Math.max(0, percent))}%`,
    tone:
      percent >= 85 ? 'bg-danger' : percent >= 65 ? 'bg-orange' : 'bg-success',
  }
}

/** 内存与磁盘采用同一刻度，已用和总量单位一致时只保留末尾的单位。 */
function usage(label: string, used: number, total: number) {
  const current = splitKb(used)
  const capacity = splitKb(total)
  const main =
    current.unit === capacity.unit
      ? current.value
      : `${current.value} ${current.unit}`
  const sub = `${capacity.value} ${capacity.unit}`
  return {
    value: `${main}/${sub}`,
    gauge: metricGauge(
      label,
      `${main} / ${sub}`,
      total > 0 ? (used / total) * 100 : 0
    ),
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
  const diskUsage = usage(t('Disk'), disk.usedKb, disk.totalKb)
  return [
    {
      id: 'cpu',
      icon: 'lucide:cpu',
      gauge: metricGauge('CPU', cores, cpu.usage),
      value: `${cpu.usage.toFixed(0)}% (${cores})`,
      title: `CPU · ${t('{value0} 核 · 负载 {value1}', { value0: cpu.cores, value1: cpu.load[0].toFixed(2) })}`,
    },
    {
      id: 'memory',
      icon: 'lucide:memory-stick',
      ...usage(t('Memory'), memory.usedKb, memory.totalKb),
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
// 暮光顶栏只压缩展示，详情和复制始终包含全部指标。
const gauges = computed(() =>
  metrics.value.filter(metric => metric.gauge !== undefined)
)
const rates = computed(() =>
  metrics.value.filter(
    metric => metric.id === 'download' || metric.id === 'upload'
  )
)
/** 紧凑模式仍为读屏和复制提供完整数值，去掉运行时间提示里重复的系统信息。 */
const metricSummary = computed(() =>
  metrics.value
    .map(metric => `${metric.title.split('\n')[0]}: ${metric.value}`)
    .join('\n')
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
    await copyText(`${systemInfo.value}\n${metricSummary.value}`)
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
    <template v-if="stats && !error">
      <div
        v-if="!twilight"
        class="server-metrics"
        :aria-label="t('服务器指标')"
        tabindex="0"
      >
        <span
          v-for="metric in metrics"
          :key="metric.id"
          class="server-metric"
          :data-metric="metric.id"
          :title="metric.title"
          :aria-label="`${metric.title}: ${metric.value}`"
        >
          <AppIcon
            :name="metric.icon"
            :size="13"
            :class="metric.tone"
          />
          <span>{{ metric.value }}</span>
        </span>
      </div>
      <!-- 暮光整组读数都能打开详情，缩小时仍保留监控入口。 -->
      <button
        type="button"
        class="metrics-details-trigger"
        :popovertarget="detailsId"
        :title="t('服务器指标')"
        :aria-label="t('服务器指标')"
        :aria-description="twilight ? metricSummary : undefined"
        @click="positionDetails"
      >
        <template v-if="twilight">
          <span
            v-for="metric in gauges"
            :key="metric.id"
            class="server-gauge"
            :data-metric="metric.id"
            :title="`${metric.title}\n${metric.value}`"
          >
            <span class="server-gauge-heading">
              <AppIcon
                :name="metric.icon"
                :size="14"
              />
              <span>{{ metric.gauge.label }}</span>
              <span class="server-gauge-detail ml-auto">{{
                metric.gauge.detail
              }}</span>
            </span>
            <span class="server-gauge-value">
              <span class="server-gauge-track">
                <span
                  :class="metric.gauge.tone"
                  :style="{ width: metric.gauge.width }"
                />
              </span>
              <strong>{{ metric.gauge.percent }}</strong>
            </span>
          </span>
          <span class="server-rates">
            <span
              v-for="rate in rates"
              :key="rate.id"
              :data-metric="rate.id"
              :title="rate.title"
            >
              <AppIcon
                :name="rate.icon"
                :size="13"
                :class="rate.tone"
              />
              {{ rate.value }}
            </span>
          </span>
          <span
            class="server-uptime"
            data-metric="uptime"
            :title="`${t('Uptime')}\n${systemInfo}`"
          >
            <span class="flex items-center gap-1.5">
              <AppIcon
                name="lucide:clock"
                :size="13"
              />
              {{ t('Uptime') }}
            </span>
            <span class="text-txt font-medium">{{
              formatUptime(stats.uptimeSecs)
            }}</span>
          </span>
          <AppIcon
            class="metrics-compact-icon"
            name="lucide:activity"
            :size="16"
          />
        </template>
        <AppIcon
          name="lucide:chevron-down"
          class="metrics-chevron"
          :size="twilight ? 14 : 12"
        />
      </button>
    </template>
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
  width: v-bind("detailsWidth + 'px'");
  max-width: calc(100vw / var(--preview-zoom, 1) - 16px);
  max-height: calc(70vh / var(--preview-zoom, 1));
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
.twilight-status-bar .metrics-details {
  font-size: 12px;
  color: var(--label-2);
  overflow-wrap: anywhere;
}
.twilight-status-bar .metrics-detail-row > :last-child {
  color: var(--label);
  text-align: right;
}
.twilight-status-bar .metrics-details-trigger {
  display: flex;
  width: fit-content;
  max-width: 100%;
  height: 40px;
  padding: 0 8px;
  gap: clamp(12px, 3cqw, 26px);
  border-radius: 8px;
  font-size: 11.5px;
  line-height: 15px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  color: var(--label-2);
}
.twilight-status-bar .metrics-details-trigger:hover,
.twilight-status-bar:has(:popover-open) .metrics-details-trigger {
  background: var(--fill-1);
}
.metrics-details-trigger:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 1px;
}
.twilight-status-bar:has(:popover-open) .metrics-chevron {
  transform: rotate(180deg);
}
.server-gauge,
.server-rates,
.server-uptime {
  display: grid;
  min-width: 0;
  gap: 3px;
  text-align: left;
}
.server-gauge {
  width: 176px;
  grid-template-columns: minmax(0, 1fr);
}
.server-gauge[data-metric='cpu'] {
  width: 118px;
}
.server-gauge-heading,
.server-gauge-value,
.server-rates > span {
  display: flex;
  align-items: center;
  gap: 6px;
}
.server-gauge-heading,
.server-gauge-value strong,
.server-rates {
  color: var(--label);
}
.server-gauge-heading {
  /* 不同量级的已用量和容量可能同时带单位，放不下时整段收进详情。 */
  flex-wrap: wrap;
  height: 15px;
  overflow: clip;
  font-size: 12px;
  font-weight: 500;
}
.server-gauge-heading svg,
.server-gauge-detail {
  color: var(--label-2);
}
.server-gauge-detail {
  font-size: 11.5px;
  font-weight: 400;
}
.server-gauge-value strong {
  min-width: 3.75ch;
  text-align: right;
  font-size: 12px;
  font-weight: 600;
}
.server-gauge-track {
  flex: 1;
  height: 4px;
  border-radius: 99px;
  background: var(--fill-3);
}
.server-gauge-track > span {
  display: block;
  height: 100%;
  border-radius: inherit;
}
@media (prefers-reduced-motion: no-preference) {
  .server-gauge-track > span {
    transition: width 400ms ease;
  }
}
.server-rates {
  flex: none;
  width: 115px;
  padding-left: 20px;
  border-left: 1px solid var(--sep-strong);
}
.server-uptime {
  flex: none;
  min-width: 82px;
}
.metrics-compact-icon {
  display: none;
}
@container server-status (width < 720px) {
  .server-uptime {
    display: none;
  }
}
@container server-status (width < 590px) {
  .server-rates {
    display: none;
  }
}
@container server-status (width < 460px) {
  .server-gauge-detail {
    display: none;
  }
  .server-gauge,
  .server-gauge[data-metric='cpu'] {
    width: 100px;
  }
}
@container server-status (width < 310px) {
  .server-gauge-heading svg,
  .server-gauge-track {
    display: none;
  }
  .server-gauge-value strong {
    text-align: left;
  }
  .server-gauge-heading {
    font-size: 11px;
  }
}
@container server-status (width < 195px) {
  .server-gauge,
  .metrics-chevron,
  .metrics-loading span,
  .metrics-error span {
    display: none;
  }
  .metrics-compact-icon {
    display: block;
  }
  .twilight-status-bar .metrics-details-trigger {
    width: 28px;
    height: 28px;
    justify-content: center;
    padding: 0;
  }
}
</style>
