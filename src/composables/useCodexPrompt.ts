import { useI18n } from 'vue-i18n'
import * as mcp from '@/api/codex-mcp'
import { errorMessage } from '@/api/ssh'
import { toast } from '@/composables/useToast'
import { translateNativeMessage } from '@/i18n/native'
import { copyText } from '@/utils/clipboard'

/** 将连接信息作为单行数据展示，不能把用户的目录或表名拼进命令。 */
function display(value: string): string {
  return JSON.stringify(value).replaceAll('`', '\\u0060')
}

/** 两个入口共用同一份即时授权与目标信息。 */
export function useCodexPrompt() {
  const { t } = useI18n()

  /** 附上直接可运行的工具发现命令。调用仍由原 MCP 服务检查目标和权限。 */
  function buildPrompt({
    grant,
    address,
    command,
    shell,
    minutes,
  }: mcp.Prompt) {
    const { target, permissions } = grant
    const ssh = target.kind === 'ssh'
    const scope = ssh
      ? target.root === '/'
        ? t('全部路径')
        : display(target.root)
      : display(
          [
            target.database,
            target.schema === target.database ? '' : target.schema,
            target.table,
          ]
            .filter(Boolean)
            .join('.')
        )
    const actions = [
      permissions.read && (ssh ? t('读取文件') : t('查询行')),
      permissions.create && (ssh ? t('新建文件') : t('新增行')),
      permissions.update && (ssh ? t('修改文件') : t('修改行')),
      permissions.delete && (ssh ? t('删除文件') : t('删除行')),
    ]
      .filter(Boolean)
      .join(' · ')
    const call = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: '<tool>', arguments: {} },
    })
    return [
      t(
        '请仅通过 MiraiHub 操作 {kind} {address}（{scope}）。已授权{actions}。',
        {
          kind: ssh ? 'SSH' : t('数据库表'),
          address: display(address),
          scope,
          actions,
        }
      ),
      t('在本机终端执行以下命令列出可用工具，无需修改 Codex 配置。'),
      '```' + shell,
      command,
      '```',
      t(
        '调用时把命令中的 JSON 换成下列格式，按工具定义填写 name 和 arguments。'
      ),
      call,
      t(
        '仅用此接口，勿输出请求头文件。授权有效期 {minutes} 分钟，失效后请让我重新复制提示词。',
        { minutes }
      ),
      t('如果我没有附上具体任务，只确认连接和可用权限，等我下一步指示。'),
      '',
    ].join('\n')
  }

  /** 获取授权失败时不复制过期的目标，也不回退到含令牌的客户端配置。 */
  async function copyPrompt(id: string): Promise<void> {
    let prompt: mcp.Prompt
    try {
      prompt = await mcp.prompt(id)
    } catch (error) {
      toast.error(translateNativeMessage(errorMessage(error)))
      return
    }
    try {
      await copyText(buildPrompt(prompt))
      toast.success(
        t('提示词已复制，可直接粘贴到本机 Codex，有效期 {minutes} 分钟', {
          minutes: prompt.minutes,
        })
      )
    } catch {
      toast.error(t('复制失败，请检查剪贴板权限'))
    }
  }

  return { copyPrompt }
}
