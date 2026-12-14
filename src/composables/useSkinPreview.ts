import { onBeforeUnmount, watch } from 'vue'
import { useEventListener } from '@vueuse/core'
import {
  createSkinPreviewSession,
  skinPreviewSnapshot,
} from '@/api/skin-preview'
import { applySkin } from '@/utils/skin-runtime'
import type { AppearanceSettings } from '@/utils/skin'

/** 设置窗口按草稿预览明暗，主窗口只接收皮肤字段，保存或取消时释放预览。 */
export function useSkinPreview(
  draft: AppearanceSettings,
  saved: AppearanceSettings
) {
  const session = createSkinPreviewSession()
  const stop = watch(
    () => [skinPreviewSnapshot(draft), draft.colorMode] as const,
    ([skin, colorMode], previous) => {
      applySkin(
        { ...skin, colorMode },
        { includeCustom: false, animate: Boolean(previous) }
      )
      session.preview(skin)
    },
    { immediate: true }
  )
  function finish(): Promise<void> {
    stop()
    applySkin(saved, { includeCustom: false, animate: false })
    return session.end()
  }
  useEventListener(window, 'pagehide', () => {
    void finish()
  })
  useEventListener(window, 'miraihub:settings-hidden', () => {
    void finish()
  })
  onBeforeUnmount(() => {
    void finish()
  })
  return { finish }
}
