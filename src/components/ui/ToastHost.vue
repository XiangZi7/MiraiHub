<script setup lang="ts">
import { translateNativeMessage } from '@/i18n/native'
import { useI18n } from 'vue-i18n'
import AppIcon from '@/components/ui/AppIcon.vue'
import { computed } from 'vue'
import { useToast, type ToastTone } from '@/composables/useToast'
import { skinRuntime } from '@/utils/skin-state'

const { t } = useI18n()

const { toasts, dismiss, pause, resume } = useToast()
const twilight = computed(() => skinRuntime.layout === 'twilight')

const toneMeta = computed<Record<ToastTone, { icon: string; label: string }>>(
  () => ({
    success: {
      icon: twilight.value ? 'lucide:circle-check' : 'lucide:check',
      label: t('成功'),
    },
    error: {
      icon: twilight.value ? 'lucide:circle-alert' : 'lucide:x',
      label: t('错误'),
    },
    warning: { icon: 'lucide:triangle-alert', label: t('警告') },
    info: { icon: 'lucide:info', label: t('提示') },
  })
)

/** 底部堆叠收缩时，离场消息留在原位，其余消息由 TransitionGroup 补位。 */
function anchorLeavingToast(element: Element): void {
  if (!twilight.value || !(element instanceof HTMLElement)) return
  const list = element.offsetParent
  if (list)
    element.style.bottom = `${list.clientHeight - element.offsetTop - element.offsetHeight}px`
}
</script>

<template>
  <Teleport to="body">
    <section
      class="toast-viewport"
      :class="{ 'twilight-toasts': twilight }"
      :aria-label="t('通知')"
      aria-live="polite"
      aria-relevant="additions"
    >
      <TransitionGroup
        :name="twilight ? 'twilight-toast' : 'toast-list'"
        tag="div"
        class="toast-list"
        @before-leave="anchorLeavingToast"
      >
        <article
          v-for="item in toasts"
          :key="item.id"
          :class="['toast-card', `toast-card-${item.tone}`]"
          :style="{ '--toast-duration': `${item.duration}ms` }"
          :role="item.tone === 'error' ? 'alert' : 'status'"
          aria-atomic="true"
          @mouseenter="pause(item.id)"
          @mouseleave="resume(item.id)"
        >
          <span
            v-if="!twilight"
            class="tone-glow"
            aria-hidden="true"
          />

          <div
            class="toast-icon"
            aria-hidden="true"
          >
            <AppIcon
              :name="toneMeta[item.tone].icon"
              :size="
                twilight
                  ? 17
                  : item.tone === 'warning' || item.tone === 'info'
                    ? 14
                    : 13
              "
            />
          </div>

          <div
            class="toast-copy"
            :class="{ 'scroll-thin': twilight }"
          >
            <span class="sr-only">{{ toneMeta[item.tone].label }}：</span>
            <p class="toast-title">{{ translateNativeMessage(item.title) }}</p>
            <p
              v-if="item.description"
              class="toast-description scroll-thin"
            >
              {{ translateNativeMessage(item.description) }}
            </p>
          </div>

          <button
            type="button"
            class="toast-close"
            :aria-label="
              t('notification.dismiss', { tone: toneMeta[item.tone].label })
            "
            :title="t('关闭')"
            @click="dismiss(item.id)"
          >
            <AppIcon
              name="lucide:x"
              :size="13"
            />
          </button>

          <span
            v-if="!twilight && item.duration > 0"
            class="toast-progress"
            aria-hidden="true"
          />
        </article>
      </TransitionGroup>
    </section>
  </Teleport>
</template>

<style scoped>
/* 右下角堆叠：不遮挡标题栏工具与标签页，也是桌面应用的通行位置 */
.toast-viewport {
  position: fixed;
  right: 18px;
  bottom: 18px;
  z-index: 200;
  width: min(352px, calc(100vw - 36px));
  pointer-events: none;
}

.toast-list {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.toast-card {
  --tone: var(--color-violet);

  position: relative;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: start;
  column-gap: 10px;
  overflow: hidden;
  border: 1px solid
    color-mix(in oklch, var(--tone) 24%, var(--color-line-strong));
  border-radius: 12px;
  background: color-mix(in oklch, var(--color-panel) 94%, transparent);
  box-shadow: var(--shadow-notice);
  padding: 11px 10px 12px 12px;
  pointer-events: auto;
  -webkit-backdrop-filter: blur(30px) saturate(175%);
  backdrop-filter: blur(30px) saturate(175%);
}

.toast-card-success {
  --tone: var(--color-success);
}
.toast-card-error {
  --tone: var(--color-danger);
}
.toast-card-warning {
  --tone: var(--color-amber);
}

.toast-icon {
  position: relative;
  display: grid;
  width: 26px;
  height: 26px;
  margin-top: 1px;
  place-items: center;
  border-radius: 999px;
  background: color-mix(in oklch, var(--tone) 18%, transparent);
  color: var(--tone);
  box-shadow:
    inset 0 0 0 1px color-mix(in oklch, var(--tone) 34%, transparent),
    0 0 14px color-mix(in oklch, var(--tone) 22%, transparent);
}

.toast-copy {
  position: relative;
  min-width: 0;
  padding-top: 4px;
}

.toast-title {
  color: var(--color-txt);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.35;
  letter-spacing: -0.005em;
  overflow-wrap: anywhere;
}

.toast-description {
  max-height: 96px;
  overflow-y: auto;
  margin-top: 3px;
  color: var(--color-txt-3);
  font-size: 10.5px;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.toast-close {
  position: relative;
  display: grid;
  width: 24px;
  height: 24px;
  cursor: pointer;
  place-items: center;
  border-radius: 6px;
  color: var(--color-txt-4);
  opacity: 0;
  transition:
    background-color 150ms ease,
    color 150ms ease,
    opacity 150ms ease;
}

.toast-card:hover .toast-close,
.toast-card:focus-within .toast-close {
  opacity: 1;
}

.toast-close:hover,
.toast-close:focus-visible {
  background: var(--color-hover);
  color: var(--color-txt);
  opacity: 1;
  outline: none;
}

/* 底部倒计时：与 JS 定时器同源的时长，悬停时两边一起暂停 */
.toast-progress {
  position: absolute;
  right: 0;
  bottom: 0;
  left: 0;
  height: 2px;
  background: linear-gradient(
    90deg,
    var(--tone),
    color-mix(in oklch, var(--tone) 55%, transparent)
  );
  transform-origin: left center;
  animation: toast-drain var(--toast-duration, 4000ms) linear forwards;
}

.toast-card:hover .toast-progress {
  animation-play-state: paused;
}

@keyframes toast-drain {
  from {
    transform: scaleX(1);
  }
  to {
    transform: scaleX(0);
  }
}

.toast-list-enter-active {
  transition:
    opacity 220ms cubic-bezier(0.2, 0.8, 0.2, 1),
    transform 260ms cubic-bezier(0.2, 0.8, 0.2, 1);
}

.toast-list-leave-active {
  transition:
    opacity 160ms ease,
    transform 160ms ease;
}

.toast-list-move {
  transition: transform 240ms cubic-bezier(0.2, 0.8, 0.2, 1);
}

.toast-list-enter-from {
  opacity: 0;
  transform: translateX(28px) scale(0.96);
}

.toast-list-leave-to {
  opacity: 0;
  transform: translateY(6px) scale(0.97);
}

.toast-list-leave-active,
.twilight-toast-leave-active {
  position: absolute;
  right: 0;
  left: 0;
}

/* 暮光通知贴近窗口底边居中，短文本单行显示，详情过长时允许换行和滚动。 */
.twilight-toasts {
  right: 0;
  bottom: 32px;
  left: 0;
  width: auto;
  --toast-spring: 450ms cubic-bezier(0.2, 0.85, 0.25, 1.12);
}

.twilight-toasts .toast-list {
  gap: 8px;
}

.twilight-toasts .toast-card {
  grid-template-columns: auto minmax(0, 1fr);
  align-items: center;
  width: fit-content;
  max-width: 90vw;
  min-height: 40px;
  margin-inline: auto;
  padding: 10px 16px 10px 12px;
  overflow: visible;
  border: 0;
  border-radius: 20px;
  background: var(--mat-elevated);
  box-shadow: var(--shadow-pop);
  backdrop-filter: blur(28px) saturate(190%);
}

.twilight-toasts .toast-card::before {
  content: '';
  position: absolute;
  inset: 0;
  padding: 1px;
  border-radius: inherit;
  pointer-events: none;
  background: linear-gradient(
    180deg,
    var(--rim-top),
    var(--rim-mid) 28% 72%,
    var(--rim-end)
  );
  mask:
    linear-gradient(#000 0 0) content-box exclude,
    linear-gradient(#000 0 0);
}

.twilight-toasts .toast-card-info {
  --tone: var(--color-accent);
}

.twilight-toasts .toast-card-warning {
  --tone: var(--sys-orange);
}

.twilight-toasts .toast-icon {
  width: 17px;
  height: 17px;
  margin: 0;
  background: transparent;
  box-shadow: none;
}

.twilight-toasts .toast-copy {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 4px 10px;
  max-height: clamp(36px, 25vh - 34px, 96px);
  overflow-y: auto;
  padding: 0;
}

.twilight-toasts .toast-title,
.twilight-toasts .toast-description {
  min-width: 0;
  margin: 0;
  max-height: none;
  overflow: visible;
  font-size: 13px;
  line-height: 18px;
  font-weight: 500;
  letter-spacing: normal;
}

.twilight-toasts .toast-close {
  position: absolute;
  top: -5px;
  right: -4px;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: var(--mat-elevated);
  color: var(--label-2);
  box-shadow: var(--shadow-card);
}

.twilight-toasts .toast-close:is(:hover, :focus-visible) {
  background: var(--control-selected);
  color: var(--label);
}

/* 参考动画的弹簧曲线，时长 450ms，回弹系数 0.25。 */
@supports (transition-timing-function: linear(0, 1)) {
  .twilight-toasts {
    --toast-spring: 450ms
      linear(
        0,
        0.1592,
        0.4469,
        0.7031,
        0.8779,
        0.9752,
        1.0176,
        1.0283,
        1.0245,
        1.0164,
        1.009,
        1.0038,
        1.0009,
        0.9996,
        1
      );
  }
}

.twilight-toast-enter-active {
  transition:
    opacity var(--toast-spring),
    transform var(--toast-spring);
}

.twilight-toast-enter-from {
  opacity: 0;
  transform: translateY(18px) scale(0.95);
}

.twilight-toast-move {
  transition: transform var(--toast-spring);
}

.twilight-toast-leave-active {
  transition:
    opacity 180ms ease-out,
    transform 180ms ease-out;
  pointer-events: none;
}

.twilight-toast-leave-to {
  opacity: 0;
  transform: translateY(8px) scale(0.97);
}

@media (prefers-reduced-motion: reduce) {
  .twilight-toast-enter-active,
  .twilight-toast-leave-active,
  .twilight-toast-move,
  .toast-list-enter-active,
  .toast-list-leave-active,
  .toast-list-move,
  .toast-close {
    transition: none;
  }

  .toast-progress {
    animation: none;
    transform: scaleX(1);
  }
}
</style>
