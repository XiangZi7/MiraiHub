import { useI18n } from 'vue-i18n'
import { toast } from '@/composables/useToast'
import { copyText } from '@/utils/clipboard'

/** 聊天用的提示词只接收公开服务名和授权摘要，不读取配置或访问令牌。 */
export function useCodexPrompt() {
  const { t } = useI18n()

  /** 复制目标指令，留给用户在 Codex 里补充任务。 */
  async function copyPrompt(server: string, actions: string): Promise<void> {
    try {
      await copyText(
        t('请只使用 MiraiHub 的 MCP 服务 {server}（已授权{actions}）。请帮我', {
          server,
          actions,
        })
      )
      toast.success(t('提示词已复制，粘贴到 Codex 后补充具体任务'))
    } catch {
      toast.error(t('复制失败，请检查剪贴板权限'))
    }
  }

  return { copyPrompt }
}
