<script setup lang="ts">
import {
  computed,
  nextTick,
  shallowRef,
  useId,
  useTemplateRef,
  watch,
  type CSSProperties,
} from 'vue'
import { useEventListener, useResizeObserver, useTimeoutFn } from '@vueuse/core'
import { useI18n } from 'vue-i18n'
import AccountDialog from '@/components/workspace/AccountDialog.vue'
import AccountProfile from '@/components/workspace/AccountProfile.vue'
import { useCloudStore } from '@/stores/cloud'
import { skinRuntime } from '@/utils/skin-state'
import { tooltipPosition } from '@/utils/tooltip-position'

const { t } = useI18n()
const emit = defineEmits<{ help: [] }>()
const cloud = useCloudStore()
const dialogOpen = shallowRef(false)
const trigger = useTemplateRef<HTMLButtonElement>('trigger')
const panel = useTemplateRef<HTMLElement>('panel')
const panelId = useId()
const mode = shallowRef<'hover' | 'pinned'>()
const position = shallowRef<CSSProperties>({})
const username = computed(() => cloud.session?.user.username)
const label = computed(() => username.value || t('登录账号'))
const initial = computed(() => username.value?.charAt(0).toUpperCase() || 'M')
const avatar = computed(() =>
  cloud.avatar ? `data:image/png;base64,${cloud.avatar}` : undefined
)

/** 气泡挂在窗口顶层，按标题栏头像定位，并为界面缩放和小窗口预留边距。 */
function positionPanel(): void {
  if (!panel.value || !trigger.value) return
  const anchor = trigger.value.getBoundingClientRect()
  const size = panel.value.getBoundingClientRect()
  const scale = size.width / panel.value.offsetWidth || 1
  const { left, top, arrowX } = tooltipPosition(
    { x: anchor.left + anchor.width / 2, y: anchor.bottom, top: anchor.top },
    size,
    { width: window.innerWidth, height: window.innerHeight, scale }
  )
  position.value = {
    left: `${left}px`,
    top: `${top}px`,
    '--account-arrow-x': `${arrowX}px`,
  }
}

// 路过标题栏不立即打开，跨过头像与卡片间的空隙时也不会闪退。
const show = useTimeoutFn(
  () => {
    if (cloud.session && !dialogOpen.value && !mode.value) mode.value = 'hover'
  },
  180,
  { immediate: false }
)
const hide = useTimeoutFn(
  () => {
    if (mode.value === 'hover') mode.value = undefined
  },
  180,
  { immediate: false }
)

/** 只有鼠标悬停预览账号，触屏和键盘通过按钮显式打开。 */
function enter(event: PointerEvent): void {
  hide.stop()
  if (event.pointerType === 'mouse' && cloud.session && !mode.value)
    show.start()
}

/** 进入编辑或点击固定气泡后，允许鼠标移出窗口选择本地图片。 */
function leave(): void {
  show.stop()
  if (mode.value === 'hover') hide.start()
}

/** 取消待执行的悬停操作，切换账号时同时卸载包含头像草稿的卡片。 */
function closePanel(): void {
  show.stop()
  hide.stop()
  mode.value = undefined
}

/** 未登录保留原登录入口，已登录时点击固定预览，键盘打开后把焦点移到第一项。 */
async function activate(event: MouseEvent): Promise<void> {
  const pinned = mode.value === 'pinned'
  closePanel()
  if (!cloud.session) {
    dialogOpen.value = true
  } else if (!pinned) {
    mode.value = 'pinned'
    if (event.detail === 0) {
      await nextTick()
      panel.value?.querySelector<HTMLButtonElement>('button:enabled')?.focus()
    }
  }
}

/** 从登录框或个人卡片进入已有的帮助与快捷键弹窗。 */
function showHelp(): void {
  closePanel()
  dialogOpen.value = false
  emit('help')
}

// 登录身份变更时收起卡片；同一账号的后台连接同步不影响正在编辑的头像。
watch([() => cloud.session?.server, () => cloud.session?.user.id], closePanel)
watch(panel, positionPanel, { flush: 'post' })
useResizeObserver([trigger, panel], positionPanel)
useEventListener('resize', positionPanel)

// 指针按下或键盘焦点离开卡片时关闭，保留外部控件的新焦点。
useEventListener(
  ['pointerdown', 'focusin'],
  event => {
    if (!mode.value && !show.isPending.value) return
    const target = event.target as Node
    if (!trigger.value?.contains(target) && !panel.value?.contains(target))
      closePanel()
  },
  { capture: true }
)
// 键盘关闭时将焦点还给头像；仅悬停时不打断终端输入。
useEventListener('keydown', event => {
  if (event.key !== 'Escape' || !mode.value) return
  if (panel.value?.contains(document.activeElement)) trigger.value?.focus()
  closePanel()
})
</script>

<template>
  <button
    ref="trigger"
    type="button"
    class="workspace-account shrink-0 cursor-pointer overflow-hidden"
    :class="
      skinRuntime.layout === 'twilight' ? 'twilight-avatar' : 'account-avatar'
    "
    :title="username ? undefined : label"
    :aria-label="label"
    aria-haspopup="dialog"
    :aria-controls="mode ? panelId : undefined"
    :aria-expanded="Boolean(mode) || dialogOpen"
    @pointerenter="enter"
    @pointerleave="leave"
    @click="activate"
  >
    <img
      v-if="username && avatar"
      :src="avatar"
      alt=""
      draggable="false"
      class="bg-canvas size-full object-cover"
    />
    <template v-else>{{ initial }}</template>
  </button>
  <Teleport to="body">
    <section
      v-if="mode && cloud.session"
      ref="panel"
      :id="panelId"
      role="dialog"
      class="account-popover overlay-surface text-txt fixed z-120 w-70 text-xs"
      :aria-label="t('我的账号')"
      :style="position"
      @pointerenter="hide.stop()"
      @pointerleave="leave"
      @pointerdown="mode = 'pinned'"
      @focusin="mode = 'pinned'"
    >
      <AccountProfile
        :initial="initial"
        :avatar="avatar"
        @help="showHelp"
      />
    </section>
    <AccountDialog
      v-if="dialogOpen"
      @close="dialogOpen = false"
      @help="showHelp"
    />
  </Teleport>
</template>

<style scoped>
.account-avatar {
  width: 28px;
  height: 28px;
  margin-left: 4px;
  border: 1px solid var(--color-line-strong);
  border-radius: 50%;
  background: linear-gradient(140deg, var(--color-orange), var(--color-pink));
  color: white;
  font-size: 12px;
  font-weight: 600;
}
.workspace-account:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}
.account-popover {
  max-width: calc((100vw - 16px) / var(--preview-zoom, 1));
}
.account-popover::before {
  content: '';
  position: absolute;
  top: -7px;
  left: var(--account-arrow-x);
  width: 12px;
  height: 12px;
  transform: translateX(-50%) rotate(45deg);
  clip-path: polygon(0 0, 100% 0, 0 100%);
  border-top: 1px solid var(--color-line-strong);
  border-left: 1px solid var(--color-line-strong);
  background: inherit;
}
/* 透明热区覆盖头像与尖角之间的缝隙，慢速移动也能进入卡片。 */
.account-popover::after {
  content: '';
  position: absolute;
  inset: -9px 0 auto;
  height: 9px;
}
</style>
