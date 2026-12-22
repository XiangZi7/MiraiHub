import { i18n } from '@/i18n'
import { computed, reactive, watch, type MaybeRefOrGetter, toValue } from 'vue'
import { open, save } from '@tauri-apps/plugin-dialog'
import * as connections from '@/api/connections'
import * as operations from '@/api/operations'
import { useSettings } from '@/composables/useSettings'
import { toast } from '@/composables/useToast'
import { isRdpConnection, isSshConnection } from '@/types/connection'
import type {
  SshConfigTransferItem,
  SshConfigTransferPreview,
} from '@/types/ssh-config-transfer'
import {
  createConnectionBackup,
  parseConnectionBackup,
  restorePlan,
  type ConnectionSnapshot,
} from '@/utils/connection-backup'

/** 备份密码与原生端使用相同的 UTF-8 字节数。 */
function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length
}

/** 管理侧栏 SSH / RDP 备份的本地预览与用户确认后的读写操作。 */
export function useSshConfigTransfer(opened: MaybeRefOrGetter<boolean>) {
  const { settings } = useSettings()
  const state = reactive({
    snapshot: null as ConnectionSnapshot | null,
    loading: false,
    loadingSnapshot: false,
    exportBasicOnly: false,
    exportPassword: '',
    selectedExportIds: [] as string[],
    importPath: '',
    importPassword: '',
    previewStatus: 'idle' as 'idle' | 'reading' | 'locked' | 'ready' | 'failed',
    importPreview: null as SshConfigTransferPreview | null,
    selectedImportIds: [] as string[],
    importCredentials: false,
    importStartupCommands: false,
  })

  // 列表仅展示协议、连接信息和登录凭据状态，凭据本身留在原始快照中。
  const exportItems = computed(() => {
    const items: SshConfigTransferItem[] = []
    for (const connection of state.snapshot?.connections ?? []) {
      const { id, name, host, port, username, group } = connection
      const common = { id, name, host, port, username, group }
      if (isRdpConnection(connection)) {
        items.push({
          ...common,
          kind: 'rdp',
          authType: 'password',
          hasCredentials: Boolean(connection.settings.rdpCredential),
        })
      } else if (isSshConnection(connection)) {
        const { auth } = connection.settings
        items.push({
          ...common,
          kind: 'ssh',
          authType: auth.type,
          hasCredentials:
            auth.type === 'password'
              ? Boolean(auth.password)
              : auth.type === 'privateKey' && Boolean(auth.path),
        })
      }
    }
    return items
  })
  const canImportCredentials = computed(() => settings.rememberPasswords)

  let visit = 0
  let previewRevision = 0
  let previewTimer: ReturnType<typeof setTimeout> | undefined

  /** 切换文件或关闭窗口时丢弃待触发和正在返回的旧预览。 */
  function clearPreview(): void {
    clearTimeout(previewTimer)
    previewRevision++
    state.previewStatus = 'idle'
    state.importPreview = null
    state.selectedImportIds = []
    state.importCredentials = false
    state.importStartupCommands = false
  }

  /** 读取当前连接用于导出，不阻塞用户选择导入文件。 */
  async function loadSnapshot(session: number): Promise<void> {
    state.loadingSnapshot = true
    try {
      const snapshot = await connections.backupSnapshot()
      if (session !== visit) return
      state.snapshot = snapshot
      state.selectedExportIds = exportItems.value.map(item => item.id)
    } catch (error) {
      if (session === visit) toast.error(operations.errorMessage(error))
    } finally {
      if (session === visit) state.loadingSnapshot = false
    }
  }

  watch(
    () => toValue(opened),
    (value, _, onCleanup) => {
      if (!value) return
      onCleanup(() => {
        visit++
        clearPreview()
        state.snapshot = null
        state.selectedExportIds = []
        state.exportBasicOnly = false
        state.exportPassword = ''
        state.importPath = ''
        state.importPassword = ''
      })
      void loadSnapshot(visit)
    },
    { immediate: true }
  )

  /** 只打包已选连接及其使用的分组与标签。 */
  function selectedSnapshot(): ConnectionSnapshot {
    if (!state.snapshot)
      throw new Error(i18n.global.t('SSH / RDP 配置尚未加载完成'))
    const ids = new Set(state.selectedExportIds)
    const selectedConnections = state.snapshot.connections.filter(
      connection =>
        ids.has(connection.id) &&
        (isSshConnection(connection) || isRdpConnection(connection))
    )
    const groupNames = new Set(
      selectedConnections.map(connection =>
        connection.group.toLocaleLowerCase()
      )
    )
    const tagNames = new Set(
      selectedConnections.flatMap(connection =>
        connection.tags.map(tag => tag.toLocaleLowerCase())
      )
    )
    return {
      connections: selectedConnections,
      groups: state.snapshot.groups.filter(
        group =>
          group.kind === 'ssh' && groupNames.has(group.name.toLocaleLowerCase())
      ),
      tags: state.snapshot.tags.filter(tag =>
        tagNames.has(tag.name.toLocaleLowerCase())
      ),
    }
  }

  /** 校验导出选项后调用原生保存对话框。 */
  async function exportSelected(): Promise<boolean> {
    if (state.loading || state.loadingSnapshot) return false
    if (!state.selectedExportIds.length) {
      toast.error(i18n.global.t('请至少选择一个 SSH / RDP 配置'))
      return false
    }
    const passwordBytes = utf8Length(state.exportPassword)
    if (
      !state.exportBasicOnly &&
      (passwordBytes < 10 || passwordBytes > 1024)
    ) {
      toast.error(i18n.global.t('备份密码需为 10–1024 字节'))
      return false
    }

    state.loading = true
    try {
      const destination = await save({
        title: i18n.global.t('导出 SSH / RDP 配置'),
        defaultPath: `MiraiHub-ssh-rdp-${new Date().toISOString().slice(0, 10)}.json`,
        filters: [
          {
            name: i18n.global.t('MiraiHub SSH / RDP 配置'),
            extensions: ['json'],
          },
        ],
      })
      if (!destination) return false

      const includeCredentials = !state.exportBasicOnly
      const payload = createConnectionBackup(
        selectedSnapshot(),
        includeCredentials,
        'servers'
      )
      await operations.writeSshConfigBackup(
        destination,
        payload,
        includeCredentials ? state.exportPassword : '',
        includeCredentials
      )
      state.exportPassword = ''
      toast.success({
        title: i18n.global.t('SSH / RDP 配置已导出'),
        description: i18n.global.t('已导出 {value0} 条配置到 {value1}', {
          value0: state.selectedExportIds.length,
          value1: destination,
        }),
      })
      return true
    } catch (error) {
      toast.error(operations.errorMessage(error))
      return false
    } finally {
      state.loading = false
    }
  }

  /** 兼容资源管理器“复制文件地址”附带的成对引号。 */
  function normalizedPath(path: string): string {
    return path.trim().replace(/^"(.+)"$/, '$1')
  }

  /** 输入时清空旧文件的密码和选择。完整的本地 JSON 路径停止输入后自动预览。 */
  function editImportPath(path: string): void {
    if (state.loading) return
    clearPreview()
    state.importPath = path
    state.importPassword = ''
    if (/^(?:[a-z]:[\\/]|\/).+\.json$/i.test(normalizedPath(path)))
      previewTimer = setTimeout(previewImport, 300)
  }

  /** 文件选择器确认后立即读取，取消选择时保留原有预览。 */
  async function chooseImportFile(): Promise<void> {
    if (state.loading) return
    const session = visit
    try {
      const path = await open({
        title: i18n.global.t('选择 SSH / RDP 配置文件'),
        directory: false,
        multiple: false,
        filters: [
          { name: i18n.global.t('SSH / RDP 配置备份'), extensions: ['json'] },
        ],
      })
      if (session !== visit || typeof path !== 'string') return
      state.importPath = path
      state.importPassword = ''
      await previewImport()
    } catch (error) {
      if (session === visit) toast.error(operations.errorMessage(error))
    }
  }

  /** 只读取备份元数据，密码由用户确认后再提交，过期响应不能覆盖新文件。 */
  async function previewImport(): Promise<void> {
    const path = normalizedPath(state.importPath)
    if (!path || state.loading || !toValue(opened)) return
    clearPreview()
    const revision = previewRevision
    state.importPath = path
    state.previewStatus = 'reading'
    try {
      const preview = await operations.previewSshConfigBackup(
        path,
        state.importPassword
      )
      if (revision !== previewRevision) return
      state.importPreview = preview
      state.previewStatus = 'ready'
      state.selectedImportIds = preview.connections.map(item => item.id)
      state.importCredentials =
        preview.includesCredentials && settings.rememberPasswords
    } catch (error) {
      if (revision !== previewRevision) return
      const message = operations.errorMessage(error)
      // 原生端对加密备份的空密码返回长度校验错误，普通文件无需额外填写密码。
      const needsPassword = message === '备份密码需为 10–1024 字节'
      state.previewStatus =
        needsPassword || state.importPassword ? 'locked' : 'failed'
      if (!needsPassword || state.importPassword)
        toast.error({
          title: i18n.global.t('读取配置失败'),
          description: message,
        })
    }
  }

  /** 用户确认后再导入所选配置，跳过已有 ID，启动命令始终需要显式勾选。 */
  async function importSelected(): Promise<boolean> {
    if (!state.importPreview || state.loading) return false
    if (!state.selectedImportIds.length) {
      toast.error(i18n.global.t('请至少选择一个 SSH / RDP 配置'))
      return false
    }
    state.loading = true
    try {
      const current = await connections.backupSnapshot()
      const existingIds = new Set(
        current.connections.map(connection => connection.id)
      )
      const importableIds = state.selectedImportIds.filter(
        id => !existingIds.has(id)
      )
      const skipped = state.selectedImportIds.length - importableIds.length
      if (!importableIds.length) {
        state.importPassword = ''
        toast.info(i18n.global.t('所选 SSH / RDP 配置均已存在，未重复导入'))
        return true
      }
      const imported = parseConnectionBackup(
        await operations.importSshConfigBackup(
          state.importPath,
          state.importPassword,
          importableIds,
          state.importCredentials && settings.rememberPasswords,
          state.importStartupCommands
        ),
        'servers'
      )
      const plan = restorePlan(
        current,
        imported,
        {
          mode: 'skip',
          credentials: state.importCredentials && settings.rememberPasswords,
          startupCommands: state.importStartupCommands,
        },
        () => `conn-${crypto.randomUUID()}`
      )
      connections.applyBackupSnapshot(current, plan.next)
      const added = plan.changes.filter(
        change => change.action === 'add'
      ).length
      const planSkipped = plan.changes.filter(
        change => change.action === 'skip'
      ).length
      state.importPassword = ''
      state.snapshot = plan.next
      toast.success({
        title: i18n.global.t('SSH / RDP 配置导入完成'),
        description: i18n.global.t(
          '新增 {value0} 条，跳过 {value1} 条同 ID 配置。不会自动连接服务器。',
          { value0: added, value1: skipped + planSkipped }
        ),
      })
      return true
    } catch (error) {
      toast.error(operations.errorMessage(error))
      return false
    } finally {
      state.loading = false
    }
  }

  return {
    state,
    exportItems,
    canImportCredentials,
    exportSelected,
    editImportPath,
    chooseImportFile,
    previewImport,
    importSelected,
  }
}
