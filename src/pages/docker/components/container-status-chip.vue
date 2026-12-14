<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import StatusDot from '@/components/ui/StatusDot.vue'

const props = defineProps<{
  state: string
  label: string
  dotOnly?: boolean
  health?: string
  exitCode?: number | null
  detailed?: boolean
}>()
const { t, locale } = useI18n()
const states: Record<string, string> = {
  running: '运行中',
  exited: '已退出',
  created: '已创建',
  restarting: '正在重启',
  paused: '已暂停',
  removing: '正在移除',
  dead: '已失效',
}

/** 解析引擎的常用运行时长和退出信息，未知格式保留原文。 */
const summary = computed(() => {
  const { state, label } = props
  const health = /\((healthy|unhealthy|health: starting)\)/i
    .exec(label)?.[1]
    .toLowerCase()
  const status = health ? label.replace(/\s*\([^)]*\)$/, '') : label
  const code = /^Exited (\(\d+\))/i.exec(label)?.[1]
  let detail = status.replace(/^(?:Up|Exited \(\d+\))\s+/i, '')
  const duration =
    /^(\d+) (second|minute|hour|day|week|month|year)s?( ago)?$/i.exec(detail)
  if (duration) {
    const unit = duration[2].toLowerCase() as Intl.RelativeTimeFormatUnit
    const amount = Number(duration[1])
    detail = duration[3]
      ? new Intl.RelativeTimeFormat(locale.value).format(-amount, unit)
      : new Intl.NumberFormat(locale.value, {
          style: 'unit',
          unit,
          unitDisplay: 'long',
        }).format(amount)
  }
  if (state === 'running' && /^Up /i.test(status))
    detail = t('已运行 {duration}', { duration: detail })
  return {
    title:
      (states[state] ? t(states[state]) : state) + (code ? ' ' + code : ''),
    health:
      health &&
      t(
        health === 'healthy'
          ? '健康'
          : health === 'unhealthy'
            ? '不健康'
            : '正在启动'
      ),
    detail: detail === state ? '' : detail,
  }
})
const tone = computed(() => {
  const health = props.health || props.label
  if (
    props.state === 'dead' ||
    /\bunhealthy\b/i.test(health) ||
    (props.state === 'exited' &&
      (Boolean(props.exitCode) || /^Exited \([1-9]/i.test(props.label)))
  )
    return 'danger'
  if (
    ['paused', 'restarting'].includes(props.state) ||
    /\bstarting\b/i.test(health)
  )
    return 'amber'
  return props.state === 'running' ? 'success' : 'txt-3'
})
const backgrounds = {
  danger: 'bg-danger/10',
  amber: 'bg-amber/12',
  success: 'bg-success/10',
  'txt-3': 'bg-hover',
}
</script>

<template>
  <!-- 项目分组标题仅展示每个容器的状态点。 -->
  <StatusDot
    v-if="dotOnly"
    :tone="tone"
    :size="6"
    :glow="false"
  />
  <!-- 暮光容器列表的状态与时长分两行展示，完整状态可悬停查看。 -->
  <div
    v-else-if="detailed"
    class="flex min-w-0 flex-col gap-0.5 leading-tight"
    :title="label"
  >
    <span
      class="inline-flex items-center gap-1.5 font-medium"
      :class="state === 'exited' ? 'text-txt-2' : 'text-txt'"
    >
      <StatusDot
        :tone="tone"
        :size="8"
        :glow="false"
      />
      {{ summary.title }}
      <span
        v-if="summary.health"
        class="rounded-full text-[10.5px] font-semibold"
        :class="
          tone === 'success'
            ? 'text-success'
            : tone === 'danger'
              ? 'bg-danger/10 text-danger px-1.5 py-0.5'
              : 'bg-amber/10 text-amber px-1.5 py-0.5'
        "
        >{{ summary.health }}</span
      >
    </span>
    <span
      v-if="summary.detail"
      class="text-txt-3 truncate pl-3 text-[10.5px]"
      >{{ summary.detail }}</span
    >
  </div>
  <!-- 紧凑状态标签由原有状态点、文字和主题语义底色组成。 -->
  <span
    v-else
    class="docker-status text-txt-2 inline-flex max-w-full items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] leading-4"
    :class="backgrounds[tone]"
    :title="label"
  >
    <StatusDot
      :tone="tone"
      :size="6"
      :glow="false"
      aria-hidden="true"
    />
    <span class="min-w-0 truncate">{{ label }}</span>
  </span>
</template>
