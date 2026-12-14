<script setup lang="ts">
import { shallowRef, watch } from 'vue'

const props = defineProps<{ open: boolean; unmountOnHide?: boolean }>()
const closing = shallowRef(false)

// 保留网格容器作为动画起点，只在收起过渡期间暂留列表。重新展开会自动清理旧计时器。
watch(
  () => props.open,
  (open, _, onCleanup) => {
    closing.value = !open && !!props.unmountOnHide
    if (!closing.value) return
    // 祖先隐藏、禁用动画等情况下不会收到 transitionend。
    const timer = setTimeout(() => {
      closing.value = false
    }, 320)
    onCleanup(() => clearTimeout(timer))
  }
)

/** 忽略子项颜色和容器透明度过渡，等高度收完再释放内容。 */
function finishCollapse(event: TransitionEvent): void {
  if (event.propertyName === 'grid-template-rows') closing.value = false
}
</script>

<template>
  <div
    class="app-collapse"
    :class="{ 'is-open': open }"
    :inert="!open"
    :aria-hidden="!open"
    @transitionend.self="finishCollapse"
  >
    <div class="collapse-content">
      <slot v-if="!unmountOnHide || open || closing" />
    </div>
  </div>
</template>

<style scoped>
/* A grid track interpolates intrinsic height and also handles dynamic lists. */
.app-collapse {
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  transition:
    grid-template-rows var(--motion-panel),
    opacity 180ms ease;
}
.app-collapse.is-open {
  grid-template-rows: 1fr;
  opacity: 1;
}
.collapse-content {
  min-height: 0;
  overflow: hidden;
}
</style>
