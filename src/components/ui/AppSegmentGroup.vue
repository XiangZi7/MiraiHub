<script setup lang="ts">
import { computed, onMounted, onUpdated, shallowRef, useTemplateRef } from 'vue'
import { useResizeObserver } from '@vueuse/core'
import { skinRuntime } from '@/utils/skin-state'

const props = defineProps<{ static?: boolean }>()
const sliding = computed(
  () => !props.static && skinRuntime.layout === 'twilight'
)
const track = useTemplateRef<HTMLDivElement>('track')
const selected = shallowRef<HTMLButtonElement>()

/** 选中项变化时移动同一块底色。初次显示、恢复隐藏面板及调整宽度时直接对齐。 */
function alignSelection(): void {
  const root = track.value
  if (!root) return
  const button = sliding.value
    ? root.querySelector<HTMLButtonElement>(
        ':scope > button:is([aria-selected="true"], [aria-pressed="true"])'
      )
    : null
  if (!button?.offsetWidth) {
    selected.value = undefined
    root.removeAttribute('data-slider')
    return
  }
  const left = `${button.offsetLeft}px`
  const width = `${button.offsetWidth}px`
  if (
    selected.value === button &&
    root.style.getPropertyValue('--segment-left') === left &&
    root.style.getPropertyValue('--segment-width') === width
  )
    return
  root.dataset.slider =
    selected.value && selected.value !== button ? 'slide' : 'still'
  root.style.setProperty('--segment-left', left)
  root.style.setProperty('--segment-width', width)
  selected.value = button
}

onMounted(alignSelection)
onUpdated(alignSelection)
useResizeObserver([track, selected], alignSelection)
</script>

<template>
  <div
    ref="track"
    :class="{ 'segment-track': sliding }"
  >
    <slot />
  </div>
</template>

<style scoped>
.segment-track {
  position: relative;
  isolation: isolate;
}
.segment-track > :slotted(button) {
  background: transparent;
  box-shadow: none;
  transition: color 150ms ease;
}
.segment-track[data-slider]::before {
  content: '';
  position: absolute;
  z-index: -1;
  pointer-events: none;
  inset: 2px auto 2px 0;
  width: var(--segment-width);
  transform: translateX(var(--segment-left));
  transition-property: none;
  border-radius: 6px;
  background: var(--control-selected);
  box-shadow:
    0 1px 2px rgb(0 0 0 / 18%),
    0 0 0 0.5px var(--control-border);
}
@media (prefers-reduced-motion: no-preference) {
  html:not(.reduce-motion) .segment-track[data-slider='slide']::before {
    transition-property: transform, width;
    transition-duration: 360ms;
    transition-timing-function: cubic-bezier(0.16, 0.75, 0.25, 1.06);
    /* 原型弹簧曲线每 18ms 采样，回弹系数 0.16。旧版 WebView 使用上方近似曲线。 */
    transition-timing-function: linear(
      0,
      0.0748,
      0.2339,
      0.4124,
      0.5763,
      0.7114,
      0.8147,
      0.8889,
      0.9393,
      0.9716,
      0.9909,
      1.0013,
      1.0062,
      1.0077,
      1.0074,
      1.0062,
      1.0049,
      1.0036,
      1.0025,
      1.0016,
      1
    );
  }
}
</style>
