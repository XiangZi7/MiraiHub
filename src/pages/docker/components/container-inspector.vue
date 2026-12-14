<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import AppButton from '@/components/ui/AppButton.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import IconButton from '@/components/ui/IconButton.vue'
import { toast } from '@/composables/useToast'
import { copyText } from '@/utils/clipboard'
import type { DockerContainer, DockerContainerAction } from '@/types/docker'
import ContainerPorts from './container-ports.vue'
import ContainerStatusChip from './container-status-chip.vue'

const { t } = useI18n()
const props = defineProps<{
  container: DockerContainer
  actions: readonly { id: DockerContainerAction; icon: string; label: string }[]
  disabled: boolean
}>()
const emit = defineEmits<{
  action: [id: DockerContainerAction]
  open: [view: 'details' | 'logs']
  close: []
}>()
const facts = computed(() => {
  const c = props.container
  return [
    [t('镜像'), c.image],
    [t('容器 ID'), c.id],
    [t('容器状态'), c.status || c.state],
    ...(c.composeProject
      ? [
          [
            'Compose',
            [c.composeProject, c.composeService].filter(Boolean).join(' / '),
          ],
        ]
      : []),
  ]
})
/** 复制完整 ID，沿用应用剪贴板清理偏好。 */
async function copyId(): Promise<void> {
  try {
    await copyText(props.container.id)
    toast.success(t('已复制到剪贴板'))
  } catch {
    toast.error(t('复制失败'))
  }
}
</script>

<template>
  <aside
    class="docker-inspector"
    :aria-label="t('容器详情')"
    @keydown.esc="emit('close')"
  >
    <div class="scroll-thin h-full overflow-y-auto">
      <header
        class="border-line-soft flex items-start gap-3 border-b px-4 pt-4 pb-3.5"
      >
        <span
          class="grid size-[38px] shrink-0 place-items-center rounded-[10px] text-white"
          :class="
            container.status.includes('(unhealthy)')
              ? 'bg-danger'
              : container.state === 'running'
                ? 'bg-blue-500'
                : 'bg-gray-500'
          "
        >
          <AppIcon
            :name="container.composeProject ? 'lucide:layers' : 'lucide:box'"
            :size="22"
          />
        </span>
        <div class="min-w-0 flex-1">
          <h3 class="mb-1 truncate text-[15px] font-semibold">
            {{ container.name }}
          </h3>
          <ContainerStatusChip
            :state="container.state"
            :label="container.status || container.state"
            detailed
          />
        </div>
        <IconButton
          icon="lucide:x"
          :title="t('关闭详情')"
          @click="emit('close')"
        />
      </header>
      <div class="flex flex-wrap gap-1.5 px-4 py-3">
        <AppButton
          v-for="action in actions"
          :key="action.id"
          :disabled="disabled"
          @click="emit('action', action.id)"
        >
          <AppIcon
            :name="action.icon"
            :size="13"
          />{{ t(action.label) }}
        </AppButton>
        <AppButton
          variant="ghost"
          @click="copyId"
        >
          <AppIcon
            name="lucide:copy"
            :size="13"
          />{{ t('复制') }} ID
        </AppButton>
      </div>
      <div class="mx-4 grid grid-cols-2 gap-2">
        <AppButton @click="emit('open', 'details')">
          <AppIcon
            name="lucide:info"
            :size="13"
          />{{ t('容器详情') }}
          <AppIcon
            name="lucide:arrow-up-right"
            :size="12"
          />
        </AppButton>
        <AppButton @click="emit('open', 'logs')">
          <AppIcon
            name="lucide:scroll-text"
            :size="13"
          />{{ t('容器日志') }}
          <AppIcon
            name="lucide:arrow-up-right"
            :size="12"
          />
        </AppButton>
      </div>
      <section class="m-4 select-text">
        <h4>{{ t('基本信息') }}</h4>
        <dl class="inspector-card">
          <div
            v-for="[label, value] in facts"
            :key="label"
            class="border-line-soft flex justify-between gap-4 border-b py-2 last:border-0"
          >
            <dt class="text-txt-2 shrink-0">{{ label }}</dt>
            <dd class="text-right break-all">{{ value }}</dd>
          </div>
        </dl>
        <h4>{{ t('端口映射') }}</h4>
        <div class="inspector-card py-2">
          <ContainerPorts :ports="container.ports" />
        </div>
      </section>
    </div>
  </aside>
</template>

<style scoped>
.docker-inspector {
  width: min(392px, 46%);
  flex-shrink: 0;
  overflow: hidden;
  background: var(--fill-1);
  border-left: 1px solid var(--sep);
  font-size: 12px;
}
h4 {
  margin: 16px 4px 6px;
  color: var(--label-3);
  font-size: 11px;
  font-weight: 600;
}
.inspector-card {
  border-radius: 11px;
  background: var(--group-bg);
  box-shadow: inset 0 0 0 0.5px var(--sep-strong);
  padding-inline: 12px;
}
.docker-inspector-enter-active,
.docker-inspector-leave-active {
  transition:
    width 380ms cubic-bezier(0.18, 0.78, 0.2, 1),
    opacity 200ms;
  pointer-events: none;
}
.docker-inspector-enter-from,
.docker-inspector-leave-to {
  width: 0;
  opacity: 0;
}
</style>
