<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import AppIcon from '@/components/ui/AppIcon.vue'
import { skinRuntime } from '@/utils/skin-state'

withDefaults(
  defineProps<{
    message: string
    title?: string
    retryLabel?: string
  }>(),
  { title: '', retryLabel: '' }
)

defineEmits<{
  retry: []
  dismiss: []
}>()

const { t } = useI18n()
const twilight = computed(() => skinRuntime.layout === 'twilight')
</script>

<template>
  <!-- 外层接收当前面板的定位，连接错误始终保留到用户关闭或重试。 -->
  <div
    role="alert"
    :class="{ 'twilight-toasts session-error': twilight }"
  >
    <div
      class="toast-card border-line-strong bg-panel/95 glass relative grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-2 overflow-hidden rounded-[10px] border py-2.5 pr-2 pl-3 shadow-(--shadow-notice) [--tone:var(--color-danger)]"
      :class="
        !twilight &&
        'motion-safe:animate-[session-error-reveal_200ms_cubic-bezier(0.2,0.8,0.2,1)]'
      "
    >
      <span
        v-if="!twilight"
        class="tone-glow"
        aria-hidden="true"
      />

      <!-- 错误图标与当前皮肤的 Toast 一致。 -->
      <AppIcon
        :name="twilight ? 'lucide:circle-alert' : 'lucide:triangle-alert'"
        :size="twilight ? 17 : 14"
        class="session-error-icon relative mt-px shrink-0 text-(--tone)"
        aria-hidden="true"
      />

      <div
        class="toast-copy relative min-w-0"
        :class="{ 'scroll-thin': twilight }"
        :tabindex="twilight ? 0 : undefined"
      >
        <p
          class="toast-title text-txt text-[11.5px] leading-[1.45] font-semibold wrap-anywhere"
        >
          {{ title || t('连接失败') }}
        </p>
        <p
          class="toast-description scroll-thin text-txt-3 max-h-20 overflow-y-auto text-[11px] leading-[1.5] wrap-anywhere whitespace-pre-wrap"
        >
          {{ message }}
        </p>
      </div>

      <!-- 操作独立于可滚动的错误详情，长消息下也能直接操作。 -->
      <div
        class="session-actions relative -mt-0.5 flex shrink-0 items-center gap-0.5"
      >
        <button
          type="button"
          class="text-txt-2 hover:bg-hover hover:text-txt focus-visible:bg-hover focus-visible:text-txt inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11px] transition-colors duration-150 outline-none"
          :aria-label="retryLabel || t('重试')"
          :title="twilight ? retryLabel || t('重试') : undefined"
          @click="$emit('retry')"
        >
          <AppIcon
            name="lucide:rotate-cw"
            :size="11"
          />
          <span>{{ retryLabel || t('重试') }}</span>
        </button>
        <!-- 不像 Toast 那样 hover 才浮现：这条错误不会自动消失，关闭入口得一直看得见 -->
        <button
          type="button"
          class="text-txt-4 hover:bg-hover hover:text-txt focus-visible:bg-hover focus-visible:text-txt grid size-6 cursor-pointer place-items-center rounded-md transition-colors duration-150 outline-none"
          :aria-label="t('关闭提示')"
          :title="t('关闭')"
          @click="$emit('dismiss')"
        >
          <AppIcon
            name="lucide:x"
            :size="12"
          />
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
@keyframes session-error-reveal {
  from {
    opacity: 0;
    transform: translateY(-5px) scale(0.98);
  }
}

/* 以当前面板为定位和尺寸参照，分屏时不覆盖相邻终端。 */
.session-error {
  inset: 0;
  display: grid;
  width: auto;
  container: session-notice / size;
  place-items: end center;
  pointer-events: none;
}

.session-error .toast-card {
  --notice-bottom: clamp(4px, 100cqh - 90px, 32px);
  max-width: min(90cqw, 760px);
  margin-bottom: var(--notice-bottom);
  padding: 8px 8px 8px 12px;
  column-gap: 10px;
  pointer-events: auto;
}

.session-error .session-error-icon {
  margin: 0;
  color: var(--sys-red);
}

.session-error .toast-copy {
  max-height: clamp(18px, 100cqh - var(--notice-bottom) - 24px, 120px);
  overscroll-behavior: contain;
  user-select: text;
}

.session-error .session-actions {
  margin: 0;
}

.session-error button {
  border-radius: 12px;
  color: var(--label-2);
  font-size: 12px;
  font-weight: 500;
}

.session-error button:is(:hover, :focus-visible) {
  background: var(--fill-2);
  color: var(--label);
}

.session-error :focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

/* 面板收窄时操作移到下一行，短分屏保留图标按钮以节省高度。 */
@container session-notice (width < 380px) and (height >= 116px) {
  .session-error .toast-card {
    grid-template-columns: auto minmax(0, 1fr);
    row-gap: 4px;
    padding: 10px 12px 8px;
  }

  .session-error .toast-copy {
    max-height: clamp(36px, 100cqh - var(--notice-bottom) - 52px, 120px);
  }

  .session-actions {
    grid-column: 2;
    justify-self: end;
  }
}

@container session-notice (width < 300px) and (height < 116px) {
  .session-actions span {
    display: none;
  }

  .session-error .toast-card {
    column-gap: 5px;
  }
}

@media (prefers-reduced-motion: no-preference) {
  html:not(.reduce-motion) .session-error .toast-card {
    animation: session-toast-reveal var(--toast-spring);
  }
}

@keyframes session-toast-reveal {
  from {
    opacity: 0;
    transform: translateY(18px) scale(0.95);
  }
}
</style>
<style src="../../assets/styles/twilight-toast.css"></style>
