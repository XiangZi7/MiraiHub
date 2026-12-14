import { computed, reactive, toRefs, watch } from 'vue'
import { useWindowSize } from '@vueuse/core'
import { acceptHMRUpdate, defineStore } from 'pinia'
import type { MachineViewId } from '@/types'
import { skinRuntime } from '@/utils/skin-state'

export const SIDEBAR_MIN_WIDTH = 184
export const SIDEBAR_MAX_WIDTH = 380
export const MACHINE_MIN_WIDTH = 384
const DEFAULT_SIDEBAR_WIDTH = 224

export interface MachinePaneLayout {
  width: number
  open: boolean
  view: MachineViewId
}

export const useWorkspaceLayoutStore = defineStore('workspace-layout', () => {
  const { width } = useWindowSize()
  const twilight = computed(() => skinRuntime.layout === 'twilight')
  const defaultSidebarWidth = computed(() =>
    twilight.value ? 248 : DEFAULT_SIDEBAR_WIDTH
  )
  const originalMachineWidth = Math.min(
    620,
    Math.max(
      MACHINE_MIN_WIDTH,
      (width.value - DEFAULT_SIDEBAR_WIDTH - 20) * 0.42
    )
  )
  const defaultMachineWidth = computed(() =>
    twilight.value ? 334 : originalMachineWidth
  )
  const state = reactive({
    sidebarWidth: defaultSidebarWidth.value,
    sidebarCollapsed: false,
    machineWidth: defaultMachineWidth.value,
    machineOpen: true,
    machineView: 'files' as MachineViewId,
  })
  // 每个连接独立持有文件/Agent 的宽度、视图和开关，移动分屏时仍绑定原连接。
  const machinePanes = reactive<Record<string, MachinePaneLayout>>(
    Object.create(null)
  )
  // 预览和撤销主题时只跟随尚未手动拖动的尺寸，不改动已打开面板的开关或视图。
  watch(defaultSidebarWidth, (next, previous) => {
    if (state.sidebarWidth === previous) state.sidebarWidth = next
  })
  watch(defaultMachineWidth, (next, previous) => {
    if (state.machineWidth === previous) state.machineWidth = next
    for (const pane of Object.values(machinePanes))
      if (pane.width === previous) pane.width = next
  })
  /** 每条连接首次打开时选择文件面板的初始宽度与可见性。 */
  function machinePaneFor(id: string): MachinePaneLayout {
    if (!machinePanes[id])
      machinePanes[id] = {
        width: state.machineWidth,
        open: state.machineOpen && (!twilight.value || width.value >= 1180),
        view: state.machineView,
      }
    return machinePanes[id]!
  }
  function openMachinePane(id: string, view: MachineViewId): void {
    const pane = machinePaneFor(id)
    pane.open = true
    pane.view = view
  }
  function removeMachinePane(id: string): void {
    delete machinePanes[id]
  }

  const machineMaxWidth = computed(() =>
    Math.max(
      MACHINE_MIN_WIDTH,
      width.value - (state.sidebarCollapsed ? 52 : state.sidebarWidth) - 68
    )
  )
  watch(
    machineMaxWidth,
    max => {
      state.machineWidth = Math.min(state.machineWidth, max)
    },
    { immediate: true }
  )
  /** 按当前主题恢复侧栏和所有工作区的默认尺寸。 */
  function reset(): void {
    Object.assign(state, {
      sidebarWidth: defaultSidebarWidth.value,
      sidebarCollapsed: false,
      machineWidth: Math.min(defaultMachineWidth.value, machineMaxWidth.value),
      machineOpen: true,
      machineView: 'files',
    })
    for (const pane of Object.values(machinePanes))
      Object.assign(pane, {
        width: state.machineWidth,
        open: true,
        view: 'files',
      })
  }
  return {
    ...toRefs(state),
    machineMaxWidth,
    machinePanes,
    machinePaneFor,
    openMachinePane,
    removeMachinePane,
    reset,
  }
})

if (import.meta.hot)
  import.meta.hot.accept(
    acceptHMRUpdate(useWorkspaceLayoutStore, import.meta.hot)
  )
