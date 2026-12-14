<script setup lang="ts">
import { useI18n } from 'vue-i18n'

import { computed, shallowRef } from 'vue'
import { useEventListener } from '@vueuse/core'
import AppIcon from '@/components/ui/AppIcon.vue'
import BrandLogo from '@/components/ui/BrandLogo.vue'
import IconButton from '@/components/ui/IconButton.vue'
import WindowFrame from '@/components/ui/WindowFrame.vue'
import { skinRuntime } from '@/utils/skin-state'
import { closeWindow, IS_TAURI } from '@/utils/window'
import DatabaseConnectionForm from '@/pages/connection/components/database-connection-form.vue'
import DockerConnectionForm from '@/pages/connection/components/docker-connection-form.vue'
import LocalConnectionForm from '@/pages/connection/components/local-connection-form.vue'
import RdpConnectionForm from '@/pages/connection/components/rdp-connection-form.vue'
import SshConnectionForm from '@/pages/connection/components/ssh-connection-form.vue'

const { t } = useI18n()

const props = withDefaults(
  defineProps<{ kind: string; connectionId: string; group?: string }>(),
  { group: '' }
)
const isDatabase = computed(() => props.kind === 'database')
const isLocal = computed(() => props.kind === 'local')
const isRdp = computed(() => props.kind === 'rdp')
const databaseKind = shallowRef<'mysql' | 'postgresql' | 'sqlite' | 'redis'>(
  'mysql'
)

/** 暮光连接窗口按实际表单类型显示图标和副标题，编辑已有连接时保留同一类型。 */
const connectionType = computed(() => {
  if (isDatabase.value)
    return { icon: 'lucide:database', label: t('Database Connection') }
  if (props.kind === 'docker')
    return { icon: 'lucide:container', label: t('Docker 连接') }
  if (isLocal.value)
    return { icon: 'lucide:square-terminal', label: t('本地终端') }
  if (isRdp.value)
    return { icon: 'lucide:monitor', label: t('Windows 远程桌面（RDP）') }
  return { icon: 'lucide:server', label: t('SSH 服务器') }
})

/** 根据连接类型与编辑状态显示对应的配置窗口标题。 */
const title = computed(() => {
  if (props.kind === 'docker')
    return props.connectionId ? t('编辑 Docker 连接') : t('新建 Docker 连接')
  if (isRdp.value)
    return props.connectionId ? t('编辑远程桌面连接') : t('新建远程桌面连接')
  return props.connectionId
    ? isDatabase.value
      ? 'Edit Database Connection'
      : isLocal.value
        ? 'Edit Local Terminal'
        : 'Edit SSH Connection'
    : isDatabase.value
      ? 'Add Database Connection'
      : isLocal.value
        ? 'Add Local Terminal'
        : 'Add SSH Connection'
})

/** 关闭连接配置窗口，桌面端走原生窗口入口，浏览器预览关闭当前窗口。 */
function closeDialog(): void {
  if (IS_TAURI) {
    closeWindow()
    return
  }

  window.close()
}

// 配置窗口支持 Esc 关闭；监听随页面卸载自动清理。
useEventListener(window, 'keydown', (event: KeyboardEvent) => {
  if (event.key === 'Escape') closeDialog()
})
</script>

<template>
  <!-- 连接窗口：沿用原生子窗口和表单校验流程。 -->
  <WindowFrame class="dialog-window connection-window h-screen w-screen">
    <header
      class="connection-titlebar relative z-10"
      data-tauri-drag-region
    >
      <!-- 暮光连接标题：图标和副标题标识当前配置类型。 -->
      <template v-if="skinRuntime.layout === 'twilight'">
        <AppIcon
          class="connection-tile pointer-events-none"
          :data-kind="kind"
          :name="connectionType.icon"
          :size="28"
        />
        <div
          class="connection-title pointer-events-none flex min-w-0 items-center"
        >
          <h1
            id="connection-window-title"
            class="shrink-0 text-sm leading-5 font-semibold tracking-[-0.01em]"
          >
            {{ connectionId ? t('编辑连接') : t('新建连接') }}
          </h1>
          <p class="text-txt-2 truncate text-xs">{{ connectionType.label }}</p>
        </div>
      </template>
      <!-- 其他主题保留原来的品牌与连接窗口标题。 -->
      <template v-else>
        <BrandLogo />
        <h1
          id="connection-window-title"
          class="text-txt text-[13px] font-semibold tracking-tight"
        >
          {{ title }}
        </h1>
      </template>
      <div
        class="flex-1"
        data-tauri-drag-region
      />
      <!-- 连接窗口关闭按钮：退出当前配置窗口。 -->
      <IconButton
        class="dialog-close"
        :icon="
          skinRuntime.layout === 'twilight' ? 'mirai:win-close' : 'lucide:x'
        "
        :size="skinRuntime.layout === 'twilight' ? 22 : 16"
        :title="t('关闭')"
        @click="closeDialog"
      />
    </header>

    <main class="relative z-10 flex min-h-0 flex-1 flex-col">
      <!-- Docker 配置区：设置引擎端点、连接方式和 SSH 隧道。 -->
      <DockerConnectionForm
        v-if="kind === 'docker'"
        :connection-id="connectionId"
        :default-group="group"
        @close="closeDialog"
      />
      <!-- 配置区：本地终端表单编辑 Shell 与启动参数。 -->
      <LocalConnectionForm
        v-else-if="isLocal"
        :connection-id="connectionId"
        :default-group="group"
        @close="closeDialog"
      />
      <!-- 配置区：RDP 表单编辑 Windows 主机与登录用户名。 -->
      <RdpConnectionForm
        v-else-if="isRdp"
        :connection-id="connectionId"
        :default-group="group"
        @close="closeDialog"
      />
      <!-- 配置区：SSH 表单编辑终端认证与连接参数。 -->
      <SshConnectionForm
        v-else-if="!isDatabase"
        :connection-id="connectionId"
        :default-group="group"
        @close="closeDialog"
      />
      <!-- 配置区：数据库表单编辑引擎与连接参数。 -->
      <DatabaseConnectionForm
        v-else
        v-model:kind="databaseKind"
        :connection-id="connectionId"
        :default-group="group"
        @close="closeDialog"
      />
    </main>
  </WindowFrame>
</template>

<style scoped>
.connection-titlebar {
  display: flex;
  height: 48px;
  flex-shrink: 0;
  align-items: center;
  gap: 9px;
  border-bottom: 1px solid var(--color-line-soft);
  padding: 0 12px 0 14px;
}
</style>
