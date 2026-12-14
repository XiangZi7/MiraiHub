<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import {
  computed,
  nextTick,
  onMounted,
  reactive,
  ref,
  toRefs,
  useTemplateRef,
  watch,
} from 'vue'
import { useEventListener } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { RouterView } from 'vue-router'
import AppIcon from '@/components/ui/AppIcon.vue'
import BrandLogo from '@/components/ui/BrandLogo.vue'
import BrandWordmark from '@/components/ui/BrandWordmark.vue'
import IconButton from '@/components/ui/IconButton.vue'
import AppResizeHandle from '@/components/ui/AppResizeHandle.vue'
import SearchField from '@/components/ui/SearchField.vue'
import WindowControls from '@/components/ui/WindowControls.vue'
import WindowFrame from '@/components/ui/WindowFrame.vue'
import WorkspaceConnectionViews from '@/components/workspace/WorkspaceConnectionViews.vue'
import NavigationControls from '@/components/workspace/NavigationControls.vue'
import AppSidebar from '@/components/workspace/AppSidebar.vue'
import CommandPalette from '@/components/workspace/CommandPalette.vue'
import WorkspaceHelp from '@/components/workspace/WorkspaceHelp.vue'
import TransferCenter from '@/components/workspace/TransferCenter.vue'
import LocalDownloadConflictHost from '@/components/workspace/LocalDownloadConflictHost.vue'
import AppUpdateControl from '@/components/workspace/AppUpdateControl.vue'
import RemoteEditorHost from '@/components/operations/RemoteEditorHost.vue'
import SshPromptHost from '@/components/workspace/SshPromptHost.vue'
import { useFullscreen } from '@/composables/useFullscreen'
import { useWorkspaceNavigation } from '@/composables/useWorkspaceNavigation'
import { provideWorkspaceControllers } from '@/composables/useWorkspaceControllers'
import {
  provideDatabaseWorkspaceTabs,
  workspaceViewTabs,
  databaseWorkspaceTabId,
  databaseWorkspaceTabTarget,
} from '@/composables/useDatabaseWorkspaceTabs'
import {
  provideWorkspaceTabSplit,
  useWorkspaceTabSplit,
} from '@/composables/useWorkspaceTabSplit'
import { useSettingsStore } from '@/stores/settings'
import { useConnectionsStore } from '@/stores/connections'
import { useWorkspaceStore } from '@/stores/workspace'
import {
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_MAX_WIDTH,
  useWorkspaceLayoutStore,
} from '@/stores/workspace-layout'
import { toast } from '@/composables/useToast'
import { useWindowAgentContextBridge } from '@/composables/useAgentContextBus'
import { COMMAND_TARGETS, NAV_GROUP_KIND } from '@/constants/workspace'
import type { CommandItem } from '@/types'
import { isDatabaseConnection, type SavedConnection } from '@/types/connection'
import { formatShortcut, matchesShortcut } from '@/utils/shortcut'
import { SKIN_CHANGE_EVENT, skinRuntime } from '@/utils/skin-runtime'
import {
  appReady,
  documentPrefersLight,
  isMaximized,
  launchAtStartupEnabled,
  openConnectionWindow,
  openSettingsWindow,
  setLaunchAtStartup,
  setMinimizeToTray,
  setTrayVisible,
  setWindowMaterial,
  toggleMaximizeWindow,
} from '@/utils/window'

const { t } = useI18n()

const settingsStore = useSettingsStore()
const settings = settingsStore.values
const connections = useConnectionsStore()
const workspace = useWorkspaceStore()
const openTabs = workspace.tabs
const { activeId, active: activeTab } = storeToRefs(workspace)
const layout = useWorkspaceLayoutStore()
const { sidebarWidth, sidebarCollapsed } = storeToRefs(layout)
const twilight = computed(() => skinRuntime.layout === 'twilight')
const {
  activeNav,
  hasOpenSectionTabs,
  selectNav,
  openConnection,
  openDockerForSsh,
  selectTab,
  followActiveTab,
} = useWorkspaceNavigation()
const controllers = provideWorkspaceControllers()
const databaseWorkspaceTabs = provideDatabaseWorkspaceTabs()
const viewTabs = computed(() =>
  workspaceViewTabs(openTabs, databaseWorkspaceTabs)
)
const activeViewId = computed(() => {
  const contentId = databaseWorkspaceTabs.get(activeId.value)?.activeId()
  return contentId
    ? databaseWorkspaceTabId(activeId.value, contentId)
    : activeId.value
})
const tabSplit = useWorkspaceTabSplit({
  tabs: () => viewTabs.value,
  activeId: () => activeViewId.value,
  enabled: () => hasOpenSectionTabs.value,
})
provideWorkspaceTabSplit(tabSplit)

/** 侧栏最近打开和分屏标签共用焦点逻辑，只在跨连接时切换路由。 */
function activateViewTab(id: string): void {
  tabSplit.activate(id)
  const target = databaseWorkspaceTabTarget(id)
  const owner = target?.connectionId ?? id
  databaseWorkspaceTabs.get(owner)?.select(target?.tabId ?? '')
  if (workspace.activeId !== owner) void selectTab(owner)
}

// 标签栏不再放全屏按钮，但 F11 / Esc 仍然要能用，所以这里只挂监听不取返回值。
useFullscreen()
// 全局唯一入口：接收远端编辑器等原生子窗口转交给 AI 助手的上下文。
useWindowAgentContextBridge()
const searchRef = useTemplateRef<InstanceType<typeof SearchField>>('search')
const state = reactive({ keyword: '', paletteOpen: false })
const { keyword, paletteOpen } = toRefs(state)
const activeSshTab = computed(() =>
  activeTab.value?.connection.kind === 'ssh' ? activeTab.value : undefined
)

onMounted(() => {
  void appReady()
})
/**
 * 原生材质的明暗跟着文档实际生效的配色走。
 *
 * 不自己再算一遍 usesLightScheme：applySkin 每次改明暗都会写
 * data-skin-scheme 并广播 SKIN_CHANGE_EVENT，读那一处才不会和 CSS 打架 ——
 * 跟随系统、切皮肤、改模式三条路径都汇总在同一个事件里。
 */
const syncWindowMaterial = () =>
  void setWindowMaterial(settings.windowMaterial, documentPrefersLight())
watch(() => settings.windowMaterial, syncWindowMaterial, { immediate: true })
useEventListener(window, SKIN_CHANGE_EVENT, syncWindowMaterial)

/**
 * 标题栏的明暗开关。
 *
 * 读的是 data-skin-scheme 而不是 settings.colorMode：跟随系统时模式是 'system'，
 * 图标得反映此刻真正生效的那一面。同一个事件里刷新，和原生材质走同一条路径。
 */
const lightScheme = ref(documentPrefersLight())
// 暮光的按钮图标表示切换目标，其他皮肤保持原有的当前状态图标。
const colorModeIcon = computed(() => {
  const showSun = twilight.value ? !lightScheme.value : lightScheme.value
  return showSun ? 'lucide:sun' : 'lucide:moon'
})
useEventListener(window, SKIN_CHANGE_EVENT, () => {
  lightScheme.value = documentPrefersLight()
})
/** 一个图标只切明暗两态；"跟随系统"留在设置里选。 */
function toggleColorMode(): void {
  settingsStore.save({
    ...settings,
    colorMode: lightScheme.value ? 'dark' : 'light',
  })
}
watch(
  () => [settings.showTrayIcon, settings.minimizeToTray] as const,
  ([showTray, minimize]) => {
    void setTrayVisible(showTray)
    void setMinimizeToTray(showTray && minimize)
  },
  { immediate: true }
)
watch(
  () => settings.launchAtStartup,
  async enabled => {
    try {
      if ((await launchAtStartupEnabled()) !== enabled)
        await setLaunchAtStartup(enabled)
    } catch (error) {
      toast.error({ title: t('更新开机启动失败'), description: String(error) })
    }
  },
  { immediate: true }
)

watch(
  () => connections.items.map(item => item.id),
  ids => {
    if (!connections.loaded) return
    const alive = new Set(ids)
    const removed = openTabs
      .filter(tab => !alive.has(tab.id))
      .map(tab => tab.id)
    if (removed.length) closeTabs(removed)
  }
)

function handleTitleBarDblClick(event: MouseEvent): void {
  if ((event.target as HTMLElement).hasAttribute('data-tauri-drag-region'))
    toggleMaximizeWindow()
}
function addConnection(): void {
  openConnectionWindow(NAV_GROUP_KIND[activeNav.value])
}
/** 释放连接及其内容，并把焦点交给仍打开的标签，兼容已隐藏总览的连接。 */
function closeTabs(ids: string[]): void {
  const wasActive = ids.includes(activeId.value)
  const closingViews = [
    ...ids,
    ...viewTabs.value
      .filter(tab => ids.includes(tab.connection.id))
      .map(tab => tab.id),
  ]
  const preferred = tabSplit.preferredAfterClose(closingViews)
  workspace.closeMany(ids)
  if (preferred) {
    const target = databaseWorkspaceTabTarget(preferred)
    if (target)
      databaseWorkspaceTabs.get(target.connectionId)?.select(target.tabId)
    workspace.activate(target?.connectionId ?? preferred)
  }
  if (wasActive) void followActiveTab()
}

/** 关闭数据库总览时只移除它的标签入口，表、查询和未保存编辑仍使用原会话。 */
function closeDatabaseOverview(id: string): void {
  const wasActive = activeId.value === id
  const preferred = tabSplit.preferredAfterClose([id])
  workspace.hideDatabaseOverview(id)
  if (preferred) {
    const target = databaseWorkspaceTabTarget(preferred)
    databaseWorkspaceTabs
      .get(target?.connectionId ?? preferred)
      ?.select(target?.tabId ?? '')
    workspace.activate(target?.connectionId ?? preferred)
  }
  if (wasActive) void followActiveTab()
}

// 总览已关闭的连接在最后一个内容标签真正关闭后释放；取消草稿确认时仍保留会话。
watch(
  () =>
    openTabs
      .filter(
        tab =>
          tab.databaseOverviewClosed &&
          databaseWorkspaceTabs.has(tab.id) &&
          !databaseWorkspaceTabs.get(tab.id)!.tabs().length
      )
      .map(tab => tab.id),
  ids => {
    if (ids.length) closeTabs(ids)
  }
)
function closeWarning(ids: string[]): string {
  return controllers.get('databases')?.closeWarning?.(ids) ?? ''
}
async function newDatabaseQuery(connection: SavedConnection): Promise<void> {
  if (!isDatabaseConnection(connection)) return
  await openConnection(connection)
  await nextTick()
  await controllers
    .get('databases')
    ?.newQuery?.(connection.id, connection.settings.database)
}
/** 命令面板“切换连接”：按 id 找到已保存的数据库连接并打开 */
function openPaletteConnection(id: string): void {
  const connection = connections.items.find(item => item.id === id)
  if (connection) void openConnection(connection)
}
function refreshImportedDatabase(id: string): void {
  controllers.get('databases')?.refreshDatabase?.(id)
}
async function tabAction(id: string, action: string): Promise<void> {
  const tab = openTabs.find(tab => tab.id === id)
  if (!tab) return
  try {
    await selectTab(id)
    await nextTick()
    await controllers
      .get(isDatabaseConnection(tab.connection) ? 'databases' : 'servers')
      ?.action?.(id, action)
  } catch (error) {
    toast.error({ title: t('连接操作失败'), description: String(error) })
  }
}
/** 从快捷键或命令面板打开活动终端的文件栏，分屏与上传沿用 SSH 操作。 */
async function runWorkspaceAction(action: string): Promise<void> {
  if (action === 'database') {
    openConnectionWindow('database')
    return
  }
  const tab =
    action === 'files' && activeTab.value?.connection.kind === 'local'
      ? activeTab.value
      : activeSshTab.value
  if (!tab) {
    toast.info(t(action === 'files' ? '请先打开终端' : '请先打开一个 SSH 连接'))
    return
  }
  await tabAction(tab.id, action)
}
/** 执行命令面板的操作，连接和终端命令沿用工作区当前选项。 */
async function runCommand(item: CommandItem): Promise<void> {
  if (item.id === 'split-terminal') {
    await runWorkspaceAction('split')
    return
  }
  if (item.id === 'upload-files') {
    await runWorkspaceAction('upload')
    return
  }
  const target = COMMAND_TARGETS[item.id]
  if (!target) return
  if (target.newConnection) {
    openConnectionWindow(target.newConnection)
    return
  }
  if (target.nav) await selectNav(target.nav)
  if (target.machineView === 'files') await runWorkspaceAction('files')
  else if (target.machineView) {
    const tab =
      activeTab.value?.connection.kind === 'local'
        ? activeTab.value
        : activeSshTab.value
    if (tab) layout.openMachinePane(tab.id, target.machineView)
    else toast.info(t('请先打开一个 SSH 连接'))
  }
  if (target.focusSearch) focusSearch()
}
/** 暮光工具栏的搜索入口直接唤起可搜索连接和命令的面板。 */
function focusSearch(): void {
  if (twilight.value) paletteOpen.value = true
  else void nextTick(() => searchRef.value?.focus())
}
function resetLayout(): void {
  layout.reset()
  toast.success(t('已恢复默认布局'))
}
useEventListener(window, 'keydown', (event: KeyboardEvent) => {
  if (matchesShortcut(event, settings.shortcutPalette)) {
    event.preventDefault()
    state.paletteOpen = !state.paletteOpen
  } else if (matchesShortcut(event, settings.shortcutTerminal)) {
    event.preventDefault()
    openConnectionWindow('local')
  } else if (matchesShortcut(event, settings.shortcutSearch)) {
    event.preventDefault()
    focusSearch()
  } else if (matchesShortcut(event, settings.shortcutFiles)) {
    event.preventDefault()
    void runWorkspaceAction('files')
  } else if (event.key === 'Escape') state.paletteOpen = false
})
</script>

<template>
  <WindowFrame
    ambient
    class="workspace-window h-screen w-screen"
  >
    <div
      class="workspace-shell contents"
      :class="{ 'is-maximized': isMaximized }"
    >
      <!-- 标题栏：Windows 形态 —— 品牌在左，窗口按钮贴右上角。
         带 data-tauri-drag-region 的区域可拖拽，按钮本身不带故不受影响 -->
      <header
        class="win-bar relative z-10"
        data-tauri-drag-region
        @dblclick="handleTitleBarDblClick"
      >
        <div
          v-if="!twilight"
          class="flex shrink-0 items-center gap-2"
          data-tauri-drag-region
        >
          <BrandLogo />
          <h1
            class="pointer-events-none"
            data-tauri-drag-region
          >
            <span class="sr-only">MiraiHub</span>
            <BrandWordmark />
          </h1>
        </div>

        <Transition name="sidebar-toggle">
          <IconButton
            v-if="twilight && sidebarCollapsed"
            icon="lucide:panel-left"
            :title="t('展开侧栏')"
            :aria-expanded="false"
            @click="sidebarCollapsed = false"
          />
        </Transition>
        <NavigationControls :chevrons="twilight" />
        <!-- 单组标签与搜索共用标题栏，分屏时各组仍保留各自的可拖动标签。 -->
        <div
          id="workspace-title-tabs"
          class="flex min-w-0 flex-1 items-center"
          data-tauri-drag-region
        >
          <template v-if="twilight && !hasOpenSectionTabs">
            <div
              v-if="activeNav === 'docker'"
              id="twilight-docker-title"
              class="flex min-w-0 items-center"
            />
            <IconButton
              v-else
              icon="lucide:plus"
              :title="t('新建连接')"
              @click="addConnection"
            />
          </template>
        </div>

        <button
          v-if="twilight"
          type="button"
          class="twilight-search"
          :title="t('搜索服务器、文件、命令…')"
          :aria-label="t('命令面板')"
          @click="focusSearch"
        >
          <AppIcon
            name="lucide:search"
            :size="13"
          />
          <span class="min-w-0 flex-1 truncate text-left">{{
            t('搜索服务器、文件、命令…')
          }}</span>
          <kbd class="kbd">{{ formatShortcut(settings.shortcutPalette) }}</kbd>
        </button>
        <SearchField
          v-else
          ref="search"
          v-model="keyword"
          icon="lucide:search"
          :placeholder="t('搜索服务器、文件、命令…')"
          :shortcut="formatShortcut(settings.shortcutPalette)"
          class="w-75"
        />

        <div class="workspace-actions flex items-center gap-1.5">
          <AppUpdateControl />
          <IconButton
            :icon="colorModeIcon"
            :title="lightScheme ? t('切换到深色外观') : t('切换到浅色外观')"
            @click="toggleColorMode"
          />
          <IconButton
            v-if="!twilight"
            icon="lucide:command"
            :title="
              t('workspace.paletteShortcut', {
                shortcut: formatShortcut(settings.shortcutPalette),
              })
            "
            @click="paletteOpen = true"
          />
          <IconButton
            v-if="!twilight"
            icon="lucide:plus"
            :title="t('新建连接')"
            @click="addConnection"
          />
          <TransferCenter />
          <IconButton
            v-if="twilight"
            icon="lucide:settings"
            :title="t('设置')"
            @click="openSettingsWindow"
          />
          <WorkspaceHelp :avatar="twilight" />

          <button
            v-if="!twilight"
            type="button"
            class="border-line-strong ml-1 size-7 shrink-0 rounded-full border"
            style="
              background: linear-gradient(
                140deg,
                var(--color-orange),
                var(--color-pink)
              );
            "
            :title="t('设置')"
            :aria-label="t('打开设置')"
            @click="openSettingsWindow"
          />
        </div>

        <WindowControls class="workspace-window-controls" />
      </header>

      <!-- 主体 -->
      <div class="workspace-body relative z-10 flex min-h-0 flex-1">
        <div class="workspace-sidebar flex min-h-0 shrink-0">
          <AppSidebar
            :active="activeNav"
            :view-tabs="viewTabs"
            :active-view-id="activeViewId"
            v-model:width="sidebarWidth"
            v-model:collapsed="sidebarCollapsed"
            @select-view-tab="activateViewTab"
            @open="openConnection"
            @open-docker="openDockerForSsh"
            @new-database-query="newDatabaseQuery"
            @database-imported="refreshImportedDatabase"
            @reset-layout="resetLayout"
          />
        </div>
        <AppResizeHandle
          v-if="!sidebarCollapsed"
          v-model="sidebarWidth"
          pane-side="left"
          :min="SIDEBAR_MIN_WIDTH"
          :max="SIDEBAR_MAX_WIDTH"
          :label="t('调整主侧栏宽度')"
          overlay
        />

        <div
          class="workspace-main flex min-w-0 flex-1 flex-col"
          :class="{ 'is-docker': activeNav === 'docker' }"
        >
          <!-- 主视图：跟随侧栏切换。各视图自带 .pane，浮在窗口底色上 -->
          <div class="flex min-h-0 flex-1">
            <WorkspaceConnectionViews
              :close-warning="closeWarning"
              @activate="activateViewTab"
              @add="addConnection"
              @search="focusSearch"
              @close-many="closeTabs"
              @close-overview="closeDatabaseOverview"
              @action="tabAction"
            />
            <RouterView v-slot="{ Component, route }">
              <KeepAlive>
                <component
                  :is="Component"
                  :key="route.name"
                  v-if="route.name !== 'servers' && route.name !== 'databases'"
                />
              </KeepAlive>
            </RouterView>
          </div>
        </div>
      </div>
    </div>

    <RemoteEditorHost />
    <SshPromptHost />
    <LocalDownloadConflictHost />
  </WindowFrame>

  <!-- 脱离窗口壳的滤镜层，让模糊直接采样工作区内容。 -->
  <Teleport to="body">
    <Transition name="palette">
      <div
        v-if="paletteOpen"
        class="palette-backdrop fixed inset-0 z-100 flex justify-center bg-black/45 px-4 pt-[13vh] pb-4"
        @click.self="paletteOpen = false"
      >
        <CommandPalette
          @close="paletteOpen = false"
          @run="runCommand"
          @open-connection="openPaletteConnection"
        />
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.palette-enter-active,
.palette-leave-active {
  transition: background-color 0.15s ease;
}

.palette-enter-active :deep(> *),
.palette-leave-active :deep(> *) {
  transition: transform 0.15s ease;
}

.palette-enter-from,
.palette-leave-to {
  background-color: transparent;
}

.palette-enter-from :deep(> *),
.palette-leave-to :deep(> *) {
  transform: translateY(-8px) scale(0.98);
}
</style>
