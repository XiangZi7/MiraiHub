import { computed, shallowRef } from 'vue'
import type { SshRemoteFile } from '@/types/ssh'

interface ClipboardSelection {
  mode: 'copy' | 'move'
  sessionId: string
  files: Pick<SshRemoteFile, 'path' | 'name' | 'kind'>[]
}

const clipboard = shallowRef<ClipboardSelection>()

/** 在 SSH 文件面板之间共享剪贴板中的文件和操作方式。 */
export function useRemoteFileClipboard() {
  const selection = computed(() => clipboard.value)

  /** 固定复制或剪切的会话和文件路径，离开原目录后仍可粘贴。 */
  function capture(
    mode: ClipboardSelection['mode'],
    sessionId: string,
    files: readonly SshRemoteFile[]
  ): void {
    if (!sessionId || !files.length) return
    clipboard.value = {
      mode,
      sessionId,
      files: files.map(({ path, name, kind }) => ({ path, name, kind })),
    }
  }

  /** 移除已提交的剪切项，期间重新复制或剪切时保留之后的选择。 */
  function consumeCut(source: ClipboardSelection, submitted: string[]): void {
    if (clipboard.value !== source || source.mode !== 'move') return
    const paths = new Set(submitted)
    const files = source.files.filter(file => !paths.has(file.path))
    clipboard.value = files.length ? { ...source, files } : undefined
  }

  return { selection, capture, consumeCut }
}
