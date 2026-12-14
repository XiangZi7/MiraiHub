<script setup lang="ts">
import { computed, onMounted, onUpdated, shallowRef, useTemplateRef } from 'vue'
import { useResizeObserver } from '@vueuse/core'
import { skinRuntime } from '@/utils/skin-state'

const props = defineProps<{
  static?: boolean
  /** 纵向分类导航使用当前页面链接，横向分段控件使用选中的按钮。 */
  verticalNav?: boolean
}>()
const sliding = computed(
  () => !props.static && skinRuntime.layout === 'twilight'
)
const track = useTemplateRef<HTMLElement>('track')
const selected = shallowRef<HTMLElement>()

/** 选中项变化时移动同一块底色。初次显示、恢复隐藏面板及调整宽度时直接对齐。 */
function alignSelection(): void {
  const root = track.value
  if (!root) return
  const item = sliding.value
    ? root.querySelector<HTMLElement>(
        props.verticalNav
          ? ':scope > a[aria-current="page"]'
          : ':scope > button:is([aria-selected="true"], [aria-pressed="true"])'
      )
    : null
  if (!item?.offsetWidth) {
    selected.value = undefined
    root.removeAttribute('data-slider')
    return
  }
  // 相对滚动内容定位，把分组间距计入位置。滚动容器时背景随链接一起移动。
  const offset = `${props.verticalNav ? item.offsetTop : item.offsetLeft}px`
  const size = `${props.verticalNav ? item.offsetHeight : item.offsetWidth}px`
  if (
    selected.value === item &&
    root.style.getPropertyValue('--segment-offset') === offset &&
    root.style.getPropertyValue('--segment-size') === size
  )
    return
  root.dataset.slider =
    selected.value && selected.value !== item ? 'slide' : 'still'
  root.style.setProperty('--segment-offset', offset)
  root.style.setProperty('--segment-size', size)
  selected.value = item
}

onMounted(alignSelection)
onUpdated(alignSelection)
useResizeObserver([track, selected], alignSelection)
</script>

<template>
  <component
    :is="verticalNav ? 'nav' : 'div'"
    ref="track"
    :class="{ 'segment-track': sliding }"
  >
    <slot />
  </component>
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
  transition-property: none;
}
div.segment-track[data-slider]::before {
  inset: 2px auto 2px 0;
  width: var(--segment-size);
  transform: translateX(var(--segment-offset));
  border-radius: 6px;
  background: var(--control-selected);
  box-shadow:
    0 1px 2px rgb(0 0 0 / 18%),
    0 0 0 0.5px var(--control-border);
}
nav.segment-track[data-slider]::before {
  inset: 0 var(--segment-inset, 0px) auto;
  height: var(--segment-size);
  transform: translateY(var(--segment-offset));
  border-radius: 7px;
  background: var(--color-accent);
}
@media (prefers-reduced-motion: no-preference) {
  html:not(.reduce-motion) .segment-track[data-slider='slide']::before {
    transition-property: transform;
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

  html:not(.reduce-motion) div.segment-track[data-slider='slide']::before {
    transition-property: transform, width;
  }
}
</style>
