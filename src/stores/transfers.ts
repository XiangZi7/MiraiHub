import { i18n } from '@/i18n'
import {
  computed,
  onScopeDispose,
  reactive,
  shallowReactive,
  toRef,
  watch,
} from 'vue'
import * as ssh from '@/api/ssh'
import { settingNumber } from '@/composables/useSettings'
import { acceptHMRUpdate, defineStore } from 'pinia'
import { useSettingsStore } from '@/stores/settings'
import { useWorkspaceStore, type WorkspaceTab } from '@/stores/workspace'
import type {
  SshSessionInfo,
  SshTransferEvent,
  SshTransferStatus,
} from '@/types/ssh'
import {
  matchesTransferSession,
  publicTransferEndpoint,
  readTransferRecovery,
  saveTransferRecovery,
  type TransferEndpoint,
  type TransferRecovery,
  type TransferRecoveryRecord,
} from '@/utils/file-transfer-recovery'
import { IS_TAURI } from '@/utils/window'

export type FileTransferDirection =
  'upload' | 'download' | 'remote-copy' | 'remote-move'

export interface FileTransferTask {
  id: string
  direction: FileTransferDirection
  fileName: string
  source: string
  target: string
  connectionName: string
  status: SshTransferStatus
  transferredBytes: number
  totalBytes: number
  error: string
  localPath: string
  createdAt: number
  completedAt: number
  /** 数据库导出共用传输队列，读取数据时不伪造字节百分比。 */
  kind?: 'database-export' | 'database-import'
  resumable?: boolean
  /** 上次退出前尚未结束的任务，等待手动续传。 */
  interrupted?: boolean
  phase?: 'reading' | 'encoding' | 'writing'
  processedRows?: number
}

export interface ExportTransferContext {
  taskId: string
  signal: AbortSignal
  progress: (
    update: Pick<
      Partial<FileTransferTask>,
      'phase' | 'processedRows' | 'totalBytes' | 'transferredBytes'
    >
  ) => void
  bindCancel: (cancel: () => Promise<void>) => void
}

interface ExportTransferOptions {
  kind?: FileTransferTask['kind']
  onQueued?: (taskId: string) => void
  fileName: string
  source: string
  target: string
  connectionName: string
  run: (context: ExportTransferContext) => Promise<string>
}

interface UploadOptions {
  sessionId: string
  connectionName?: string
  localPath: string
  remotePath: string
  overwrite?: boolean
  preserveMtime?: boolean
}

interface DownloadOptions {
  sessionId: string
  connectionName?: string
  remotePath: string
  localPath?: string
  intoDirectory?: boolean
  overwrite?: boolean
  preserveMtime?: boolean
}

interface RemotePathOptions {
  sessionId: string
  source: string
  remotePath: string
  connectionName: string
  autoRename?: boolean
  overwrite?: boolean
}

const HISTORY_STORAGE_KEY = 'miraihub:file-transfer-history'
const SETTLED_STATUSES: SshTransferStatus[] = [
  'completed',
  'error',
  'cancelled',
]

function loadTransferHistory(): FileTransferTask[] {
  if (typeof localStorage === 'undefined') return []
  try {
    const parsed = JSON.parse(
      localStorage.getItem(HISTORY_STORAGE_KEY) ?? '[]'
    ) as FileTransferTask[]
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter(
        task =>
          task &&
          typeof task.id === 'string' &&
          SETTLED_STATUSES.includes(task.status)
      )
      .slice(0, 100)
      .map(task => ({ ...task, resumable: false, interrupted: false }))
  } catch {
    return []
  }
}

/** 传输中心任务名使用目标路径或下载源路径的最后一段。 */
function nameOf(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path
}

/** 应用重新打开时只登记待续传任务，保持传输结果可查并等待用户操作。 */
function restoreTransferTasks(
  history: FileTransferTask[],
  recovery: Iterable<TransferRecoveryRecord>
): FileTransferTask[] {
  const items = new Map(history.map(task => [task.id, task]))
  for (const record of recovery) {
    const { recovery: operation, taskId, connectionName, createdAt } = record
    const previous = items.get(taskId)
    const source =
      operation.direction === 'remote-copy'
        ? operation.source
        : operation.direction === 'upload'
          ? operation.localPath
          : operation.remotePath
    const target =
      operation.direction === 'download'
        ? operation.localPath
        : operation.remotePath
    items.set(taskId, {
      id: taskId,
      direction: operation.direction,
      fileName: nameOf(source),
      source,
      target,
      connectionName,
      status: 'error',
      interrupted: true,
      resumable: true,
      transferredBytes: previous?.transferredBytes ?? 0,
      totalBytes: previous?.totalBytes ?? 0,
      error: previous?.error ?? '',
      localPath: '',
      createdAt,
      completedAt: previous?.completedAt ?? 0,
    })
  }
  return [...items.values()].sort((a, b) => b.createdAt - a.createdAt)
}

export const useTransfersStore = defineStore('transfers', () => {
  const settings = useSettingsStore().values
  const workspace = useWorkspaceStore()
  const history = loadTransferHistory()
  const completedIds = new Set(
    history.filter(task => task.status !== 'error').map(task => task.id)
  )
  const recoveries = shallowReactive(
    new Map(
      readTransferRecovery()
        .filter(record => !completedIds.has(record.taskId))
        .map(record => [record.taskId, record])
    )
  )
  const state = reactive({
    items: restoreTransferTasks(history, recoveries.values()),
    // 后台导出入队时打开现有传输中心。
    panelOpen: false,
    // 尚未在导航栏传输中心查看的任务结果。
    unreadTaskIds: [] as string[],
  })
  let disposed = false
  let unlisten: (() => void) | undefined
  onScopeDispose(() => {
    saveTransferRecovery([...recoveries.values()])
    disposed = true
    unlisten?.()
  })
  let listenerReady: Promise<void> | undefined
  let sessionRequest: Promise<SshSessionInfo[]> | undefined
  let runningJobs = 0
  let runningDatabaseJobs = 0

  interface PendingJob {
    taskId: string
    run: () => Promise<void>
    cancel: () => void
  }

  const pendingJobs: PendingJob[] = []
  const retryJobs = new Map<string, PendingJob>()
  const checkingRecovery = new Set<string>()
  // 本进程原始会话 ID 仅用于直接重试，磁盘恢复始终重新匹配连接。
  const jobBindings = new Map<string, { target: string; source?: string }>()
  const exportControls = new Map<
    string,
    { controller: AbortController; cancelNative?: () => Promise<void> }
  >()

  const settledSnapshot = computed(() =>
    state.items
      .filter(task => SETTLED_STATUSES.includes(task.status))
      .slice(0, 100)
      .map(task => ({ ...task }))
  )

  watch(
    settledSnapshot,
    items => {
      if (typeof localStorage === 'undefined') return
      try {
        localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(items))
      } catch {
        // 存储空间或隐私策略不可用时仍保留本次运行内的传输历史。
      }
    },
    { deep: true, immediate: true }
  )

  watch(() => [...recoveries.values()], saveTransferRecovery, {
    immediate: true,
  })

  /** 仅读取当前活跃的原生会话；同一批次的多项检查共用一次查询。 */
  function listLiveSessions(): Promise<SshSessionInfo[]> {
    sessionRequest ??= Promise.resolve()
      .then(() => ssh.listSessions())
      .catch(() => [])
      .finally(() => {
        sessionRequest = undefined
      })
    return sessionRequest
  }

  /** 从在用 SSH 标签提取公开连接标识，确保保存的描述与实际会话一致。 */
  async function captureEndpoint(
    sessionId: string
  ): Promise<TransferEndpoint | undefined> {
    const tab = workspace.tabs.find(
      item => item.status === 'connected' && item.sessionId === sessionId
    )
    const connection = tab?.connection
    if (!connection) return
    const endpoint = publicTransferEndpoint(connection)
    if (!endpoint) return
    const session = (await listLiveSessions()).find(
      item => item.id === sessionId
    )
    if (session && matchesTransferSession(connection, session)) return endpoint
  }

  /** 使用已打开的同一配置查找续传目标；更改地址或断开连接时不会匹配。 */
  function connectedTab(endpoint: TransferEndpoint): WorkspaceTab | undefined {
    const tab = workspace.tabs.find(item => item.id === endpoint.profileId)
    if (
      tab?.status === 'connected' &&
      tab.sessionId &&
      publicTransferEndpoint(tab.connection)?.identity === endpoint.identity
    )
      return tab
  }

  /** 重新解析会话 ID，并在用户点击续传时核对实际连接地址。 */
  async function verifiedSession(
    endpoint: TransferEndpoint
  ): Promise<string | undefined> {
    const tab = connectedTab(endpoint)
    if (!tab) return
    const { connection, sessionId } = tab
    const session = (await listLiveSessions()).find(
      item => item.id === sessionId
    )
    if (
      connectedTab(endpoint)?.sessionId === sessionId &&
      session &&
      matchesTransferSession(connection, session)
    )
      return sessionId
  }

  /** 仅保存路径与已核对的连接信息，源和目标会话 ID 不写入磁盘。 */
  function registerRecovery(
    task: FileTransferTask,
    recovery: TransferRecovery | undefined,
    target: string,
    source?: string
  ): void {
    if (!recovery) return
    const connection = connectedTab(recovery.endpoint)?.connection
    task.connectionName ||= connection?.name || connection?.host || ''
    recoveries.set(task.id, {
      taskId: task.id,
      createdAt: task.createdAt,
      connectionName: task.connectionName,
      recovery,
    })
    jobBindings.set(task.id, { target, source })
  }

  /** 完成或取消的任务不可再次续传，移除本地恢复记录。 */
  function discardRecovery(taskId: string): void {
    recoveries.delete(taskId)
    jobBindings.delete(taskId)
  }

  function newTaskId(): string {
    if ('randomUUID' in crypto) return `transfer-${crypto.randomUUID()}`
    return `transfer-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  }

  function findTask(taskId: string): FileTransferTask | undefined {
    return state.items.find(task => task.id === taskId)
  }

  /** 合并原生传输事件；跨 SSH 的迟到进度不应重新激活暂停或已结束的任务。 */
  function applyEvent(event: SshTransferEvent): void {
    const task = findTask(event.taskId)
    if (!task) return
    if (Boolean(task.kind) && task.status === 'cancelled') return
    if (!task.kind && event.status === 'running' && task.status !== 'running') {
      if (task.status === 'completed' && event.totalBytes !== null) {
        task.totalBytes = event.totalBytes
        task.transferredBytes = event.totalBytes
      }
      return
    }

    task.status = event.status
    if (event.transferredBytes !== null)
      task.transferredBytes = event.transferredBytes
    if (event.totalBytes !== null) task.totalBytes = event.totalBytes
    if (event.localPath !== null) task.localPath = event.localPath
    if (event.error !== null) task.error = event.error
    if (event.processedRows != null) task.processedRows = event.processedRows
    if (
      event.status === 'completed' ||
      event.status === 'error' ||
      event.status === 'cancelled'
    )
      task.completedAt = Date.now()
  }

  function ensureListener(): Promise<void> {
    if (!IS_TAURI) return Promise.resolve()
    if (!listenerReady) {
      listenerReady = ssh
        .onTransfer(applyEvent)
        .then(stop => {
          if (disposed) stop()
          else unlisten = stop
        })
        .catch(error => {
          listenerReady = undefined
          console.error('监听文件传输状态失败：', error)
        })
    }
    return listenerReady
  }

  function createTask(
    input: Pick<
      FileTransferTask,
      'direction' | 'fileName' | 'source' | 'target' | 'connectionName'
    >
  ): FileTransferTask {
    const task = reactive<FileTransferTask>({
      id: newTaskId(),
      ...input,
      status: 'queued',
      transferredBytes: 0,
      totalBytes: 0,
      error: '',
      localPath: '',
      createdAt: Date.now(),
      completedAt: 0,
    })
    state.items.unshift(task)
    return task
  }

  /** 按现有并发设置调度传输；数据库编解码任务串行运行，避免多个工作簿同时争抢内存。 */
  function pumpQueue(): void {
    const limit = Math.min(
      8,
      Math.max(1, Math.floor(settingNumber('maxFileTransfers', 3)))
    )
    while (runningJobs < limit && pendingJobs.length) {
      const databaseRunning = runningDatabaseJobs > 0
      const index = pendingJobs.findIndex(
        job => !databaseRunning || !findTask(job.taskId)?.kind
      )
      if (index < 0) return
      const job = pendingJobs.splice(index, 1)[0]
      if (!job) return
      const task = findTask(job.taskId)
      if (!task || task.status === 'cancelled') {
        job.cancel()
        continue
      }

      if (!task.kind) {
        retryJobs.set(task.id, job)
        task.resumable = false
      }
      runningJobs += 1
      if (task.kind) runningDatabaseJobs += 1
      task.status = 'running'
      void job.run().finally(() => {
        if (task.status === 'error' && !task.kind) task.resumable = true
        else {
          retryJobs.delete(task.id)
          discardRecovery(task.id)
          task.resumable = false
        }
        runningJobs -= 1
        if (task.kind) runningDatabaseJobs -= 1
        pumpQueue()
      })
    }
  }

  watch(() => settings.maxFileTransfers, pumpQueue)

  function notifyFinished(task: FileTransferTask): void {
    if (settings.notifyTransferComplete) markUnread(task)
  }

  function notifyFailed(task: FileTransferTask): void {
    markUnread(task)
  }

  function markUnread(task: FileTransferTask): void {
    if (!state.unreadTaskIds.includes(task.id))
      state.unreadTaskIds.push(task.id)
  }

  function markAllSeen(): void {
    state.unreadTaskIds.splice(0)
  }

  /** 上传检查失败时保留源文件和目标路径，便于在传输中心定位。 */
  function recordUploadError(options: UploadOptions, error: unknown): void {
    recordTransferError(
      {
        direction: 'upload',
        fileName: nameOf(options.localPath),
        source: options.localPath,
        target: options.remotePath,
        connectionName: options.connectionName ?? '',
      },
      error
    )
  }

  /** 下载规划遇到无法处理的路径时，仍在传输中心显示对应的项目和原因。 */
  function recordDownloadError(options: DownloadOptions, error: unknown): void {
    recordTransferError(
      {
        direction: 'download',
        fileName: nameOf(options.remotePath),
        source: options.remotePath,
        target: options.localPath ?? '',
        connectionName: options.connectionName ?? '',
      },
      error
    )
  }

  /** 为未能进入传输队列的项目记录可查看的失败结果。 */
  function recordTransferError(
    input: Parameters<typeof createTask>[0],
    error: unknown
  ): void {
    const task = createTask(input)
    task.status = 'error'
    task.error = ssh.errorMessage(error)
    task.completedAt = Date.now()
    notifyFailed(task)
  }

  /** 上传本地文件时，使用同一写入队列安排通道和重试。 */
  async function upload(options: UploadOptions): Promise<boolean> {
    const endpoint = await captureEndpoint(options.sessionId)
    return queueRemoteWrite(
      {
        direction: 'upload',
        fileName: nameOf(options.localPath),
        source: options.localPath,
        target: options.remotePath,
        connectionName: options.connectionName ?? '',
      },
      task => writeUpload(task, options),
      endpoint && {
        target: options.sessionId,
        recovery: {
          direction: 'upload',
          endpoint,
          localPath: options.localPath,
          remotePath: options.remotePath,
          preserveMtime: options.preserveMtime ?? false,
        },
      }
    )
  }

  /** 原任务 ID 让原生端找到并校验本次上传的可恢复数据。 */
  function writeUpload(
    task: FileTransferTask,
    options: UploadOptions
  ): Promise<string> {
    return ssh.uploadFile({
      sessionId: options.sessionId,
      taskId: task.id,
      localPath: options.localPath,
      remotePath: options.remotePath,
      overwrite: options.overwrite ?? false,
      resume: true,
      preserveMtime: options.preserveMtime ?? false,
      bufferSizeKb: settingNumber('transferBufferSizeKb', 128),
      concurrency: Math.min(
        32,
        Math.max(1, Math.floor(settingNumber('folderUploadConcurrency', 12)))
      ),
    })
  }

  /** 固定两端会话，并让传输中心显示粘贴后实际取得的文件名。 */
  function copyRemote(
    options: RemotePathOptions & { sourceSessionId: string }
  ): Promise<boolean> {
    return queueRemotePath(options, options.sourceSessionId, 'remote-copy')
  }

  /** 同会话移动使用独立的传输任务，失败可在传输中心重试。 */
  function moveRemote(options: RemotePathOptions): Promise<boolean> {
    return queueRemotePath(options, options.sessionId, 'remote-move')
  }

  /** 为复制和移动保存固定的源、目标和冲突策略，以便后台执行或重试。 */
  async function queueRemotePath(
    options: RemotePathOptions,
    sourceSessionId: string,
    direction: 'remote-copy' | 'remote-move'
  ): Promise<boolean> {
    const { sessionId, source, remotePath, connectionName } = options
    const [endpoint, sourceEndpoint] =
      direction === 'remote-copy' && !options.autoRename && !options.overwrite
        ? await Promise.all([
            captureEndpoint(sessionId),
            captureEndpoint(sourceSessionId),
          ])
        : []
    return queueRemoteWrite(
      {
        direction,
        fileName: nameOf(source),
        source,
        target: remotePath,
        connectionName,
      },
      task =>
        writeRemotePath(
          task,
          options,
          sourceSessionId,
          direction === 'remote-move'
        ),
      endpoint &&
        sourceEndpoint && {
          target: sessionId,
          source: sourceSessionId,
          recovery: {
            direction: 'remote-copy',
            endpoint,
            sourceEndpoint,
            source,
            remotePath,
          },
        }
    )
  }

  /** 后端返回实际目标名，失败或重试不应修改该任务保存的源路径。 */
  async function writeRemotePath(
    task: FileTransferTask,
    options: RemotePathOptions,
    sourceSessionId: string,
    moveSource: boolean
  ): Promise<void> {
    const destination = await ssh.copyBetweenSessions({
      taskId: task.id,
      sourceSessionId,
      targetSessionId: options.sessionId,
      source: options.source,
      destination: options.remotePath,
      autoRename: options.autoRename,
      overwrite: options.overwrite,
      moveSource,
      bufferSizeKb: settingNumber('transferBufferSizeKb', 128),
    })
    task.target = destination
    task.fileName = nameOf(destination)
  }

  /** 统一记录写入远端的任务状态，并使用原任务 ID 重试失败的操作。 */
  async function queueRemoteWrite(
    input: Parameters<typeof createTask>[0],
    write: (task: FileTransferTask) => Promise<unknown>,
    binding?: { recovery: TransferRecovery; target: string; source?: string }
  ): Promise<boolean> {
    await ensureListener()
    const task = createTask(input)
    if (binding)
      registerRecovery(task, binding.recovery, binding.target, binding.source)
    return new Promise<boolean>(resolve => {
      pendingJobs.push(remoteWriteJob(task, write, resolve))
      pumpQueue()
    })
  }

  /** 使用同样的任务结果处理首次写入、进程内重试和已恢复的写入。 */
  function remoteWriteJob(
    task: FileTransferTask,
    write: (task: FileTransferTask) => Promise<unknown>,
    resolve: (success: boolean) => void = () => {}
  ): PendingJob {
    return {
      taskId: task.id,
      cancel: () => resolve(false),
      run: async () => {
        try {
          await write(task)
          if (
            task.status !== 'cancelled' ||
            task.direction === 'remote-copy' ||
            task.direction === 'remote-move'
          ) {
            task.status = 'completed'
            task.transferredBytes = task.totalBytes
            task.error = ''
            task.completedAt = Date.now()
            notifyFinished(task)
          }
          resolve(task.status === 'completed')
        } catch (error) {
          if (task.status !== 'cancelled') {
            task.status = 'error'
            task.error = ssh.errorMessage(error)
            task.completedAt = Date.now()
            notifyFailed(task)
          }
          resolve(false)
        }
      },
    }
  }

  /** 下载到用户选择的固定路径才登记跨重启续传，临时打开文件仍使用进程内重试。 */
  async function download(options: DownloadOptions): Promise<string | null> {
    const endpoint =
      options.localPath && (await captureEndpoint(options.sessionId))
    await ensureListener()
    const task = createTask({
      direction: 'download',
      fileName: nameOf(options.remotePath),
      source: options.remotePath,
      target: options.localPath || i18n.global.t('临时目录'),
      connectionName: options.connectionName ?? '',
    })
    if (endpoint && options.localPath)
      registerRecovery(
        task,
        {
          direction: 'download',
          endpoint,
          localPath: options.localPath,
          remotePath: options.remotePath,
          intoDirectory: options.intoDirectory,
          preserveMtime: options.preserveMtime ?? false,
        },
        options.sessionId
      )
    return new Promise<string | null>(resolve => {
      pendingJobs.push(downloadJob(task, options, resolve))
      pumpQueue()
    })
  }

  /** 下载重用相同任务 ID，原生端先校验未完成的临时文件再续写。 */
  function downloadJob(
    task: FileTransferTask,
    options: DownloadOptions,
    resolve: (path: string | null) => void = () => {}
  ): PendingJob {
    return {
      taskId: task.id,
      cancel: () => resolve(null),
      run: async () => {
        try {
          const localPath = await ssh.downloadFile({
            sessionId: options.sessionId,
            taskId: task.id,
            remotePath: options.remotePath,
            localPath: options.localPath ?? '',
            intoDirectory: options.intoDirectory,
            overwrite: options.overwrite ?? false,
            resume: true,
            preserveMtime: options.preserveMtime ?? false,
            bufferSizeKb: settingNumber('transferBufferSizeKb', 128),
          })
          if (task.status === 'cancelled') {
            resolve(null)
            return
          }
          task.status = 'completed'
          task.transferredBytes = task.totalBytes
          task.localPath = localPath
          task.target = localPath
          task.completedAt = Date.now()
          notifyFinished(task)
          resolve(localPath)
        } catch (error) {
          if (task.status !== 'cancelled') {
            task.status = 'error'
            task.error = ssh.errorMessage(error)
            task.completedAt = Date.now()
            notifyFailed(task)
          }
          resolve(null)
        }
      },
    }
  }

  /** 中断后的覆盖结果未知，重新接入时仅允许写入仍然空闲的目标。 */
  function recoveryJob(
    task: FileTransferTask,
    record: TransferRecoveryRecord,
    sessionId: string,
    sourceSessionId: string
  ): PendingJob {
    const recovery = record.recovery
    if (recovery.direction === 'remote-copy') {
      return remoteWriteJob(task, item =>
        writeRemotePath(
          item,
          {
            sessionId,
            source: recovery.source,
            remotePath: recovery.remotePath,
            connectionName: task.connectionName,
          },
          sourceSessionId,
          false
        )
      )
    }
    const options = {
      sessionId,
      localPath: recovery.localPath,
      remotePath: recovery.remotePath,
      overwrite: false,
      preserveMtime: recovery.preserveMtime,
    }
    return recovery.direction === 'upload'
      ? remoteWriteJob(task, item => writeUpload(item, options))
      : downloadJob(task, { ...options, intoDirectory: recovery.intoDirectory })
  }

  /** 只暂停原生文件传输，数据库事务和编解码任务使用取消以保持一致的提交语义。 */
  async function pause(taskId: string): Promise<void> {
    const task = findTask(taskId)
    if (!task || task.status !== 'running' || Boolean(task.kind)) return
    task.status = 'paused'
    try {
      await ssh.pauseTransfer(taskId)
    } catch (error) {
      task.status = 'running'
      task.error = ssh.errorMessage(error)
    }
  }

  /** 失败任务重用原任务 ID 和临时文件，暂停任务继续已有网络通道。 */
  async function resume(taskId: string): Promise<void> {
    const task = findTask(taskId)
    if (!task) return
    if (task.status === 'error' && task.resumable) {
      let job = retryJobs.get(taskId)
      const record = recoveries.get(taskId)
      if (record) {
        if (checkingRecovery.has(taskId)) return
        checkingRecovery.add(taskId)
        try {
          const operation = record.recovery
          const [sessionId, sourceSessionId] = await Promise.all([
            verifiedSession(operation.endpoint),
            operation.direction === 'remote-copy'
              ? verifiedSession(operation.sourceEndpoint)
              : undefined,
          ])
          if (
            disposed ||
            findTask(taskId) !== task ||
            task.status !== 'error' ||
            recoveries.get(taskId) !== record
          )
            return
          if (
            !sessionId ||
            (operation.direction === 'remote-copy' && !sourceSessionId)
          ) {
            task.error = i18n.global.t('连接原服务器后可继续传输')
            return
          }
          const binding = jobBindings.get(taskId)
          if (
            !job ||
            task.interrupted ||
            binding?.target !== sessionId ||
            binding?.source !== sourceSessionId
          ) {
            job = recoveryJob(
              task,
              record,
              sessionId,
              sourceSessionId ?? sessionId
            )
            jobBindings.set(taskId, {
              target: sessionId,
              source: sourceSessionId,
            })
          }
        } finally {
          checkingRecovery.delete(taskId)
        }
      }
      if (!job) return
      task.status = 'queued'
      task.interrupted = false
      task.error = ''
      task.completedAt = 0
      pendingJobs.push(job)
      pumpQueue()
      return
    }
    if (task.status !== 'paused') return
    task.status = 'running'
    try {
      await ssh.resumeTransfer(taskId)
    } catch (error) {
      task.status = 'paused'
      task.error = ssh.errorMessage(error)
    }
  }

  /** 取消排队任务或正在执行的传输；数据库任务先终止 Worker，再通知原生查询或事务退出。 */
  async function cancel(taskId: string): Promise<void> {
    const task = findTask(taskId)
    if (!task || !['queued', 'running', 'paused'].includes(task.status)) return
    const previous = task.status
    task.status = 'cancelled'
    task.completedAt = Date.now()
    discardRecovery(taskId)
    const exporting = exportControls.get(taskId)
    if (exporting) {
      exporting.controller.abort()
      if (previous === 'queued') {
        const index = pendingJobs.findIndex(job => job.taskId === taskId)
        const [job] = index >= 0 ? pendingJobs.splice(index, 1) : []
        job?.cancel()
        exportControls.delete(taskId)
      }
      await exporting.cancelNative?.().catch(() => {})
      return
    }
    if (previous === 'queued') {
      const index = pendingJobs.findIndex(job => job.taskId === taskId)
      const [job] = index >= 0 ? pendingJobs.splice(index, 1) : []
      job?.cancel()
      return
    }
    try {
      await ssh.cancelTransfer(taskId)
    } catch (error) {
      // 极短任务可能恰好已经结束；保留取消态，后端若已完成会用最终事件覆盖。
      if (task.status === 'cancelled') task.error = ssh.errorMessage(error)
    }
  }

  /** 数据库导入导出沿用并发限制、取消、完成通知与传输历史。 */
  function exportFile(options: ExportTransferOptions): Promise<string | null> {
    const task = createTask({
      fileName: options.fileName,
      source: options.source,
      target: options.target,
      connectionName: options.connectionName,
      direction: options.kind === 'database-import' ? 'upload' : 'download',
    })
    state.panelOpen = true
    task.kind = options.kind ?? 'database-export'
    task.phase = 'reading'
    const control = {
      controller: new AbortController(),
      cancelNative: undefined as (() => Promise<void>) | undefined,
    }
    exportControls.set(task.id, control)
    options.onQueued?.(task.id)
    return new Promise(resolve => {
      pendingJobs.push({
        taskId: task.id,
        cancel: () => resolve(null),
        run: async () => {
          try {
            await ensureListener()
            control.controller.signal.throwIfAborted()
            const path = await options.run({
              taskId: task.id,
              signal: control.controller.signal,
              progress: update => {
                if (task.status !== 'cancelled') Object.assign(task, update)
              },
              bindCancel: cancel => {
                control.cancelNative = cancel
                if (control.controller.signal.aborted)
                  void cancel().catch(() => {})
              },
            })
            if (task.status !== 'cancelled') {
              task.status = 'completed'
              task.localPath = path
              if (task.kind !== 'database-import') task.target = path
              task.transferredBytes = task.totalBytes || task.transferredBytes
              task.totalBytes = task.transferredBytes
              task.completedAt = Date.now()
              notifyFinished(task)
            }
            resolve(task.status === 'completed' ? path : null)
          } catch (error) {
            if (task.status !== 'cancelled') {
              task.status = 'error'
              task.error = ssh.errorMessage(error)
              task.completedAt = Date.now()
              notifyFailed(task)
            }
            resolve(null)
          } finally {
            exportControls.delete(task.id)
          }
        },
      })
      pumpQueue()
    })
  }

  async function pauseAll(): Promise<void> {
    const runningIds = state.items
      .filter(task => task.status === 'running')
      .map(task => task.id)
    await Promise.all(runningIds.map(pause))
  }

  async function resumeAll(): Promise<void> {
    const pausedIds = state.items
      .filter(task => task.status === 'paused')
      .map(task => task.id)
    await Promise.all(pausedIds.map(resume))
  }

  async function cancelAll(): Promise<void> {
    const activeIds = state.items
      .filter(task => ['queued', 'running', 'paused'].includes(task.status))
      .map(task => task.id)
    await Promise.all(activeIds.map(cancel))
  }

  function clearSettled(): void {
    const active = state.items.filter(task =>
      ['queued', 'running', 'paused'].includes(task.status)
    )
    const activeIds = new Set(active.map(task => task.id))
    for (const task of state.items) {
      if (activeIds.has(task.id)) continue
      retryJobs.delete(task.id)
      discardRecovery(task.id)
    }
    state.items.splice(0, state.items.length, ...active)
    markAllSeen()
  }

  const unreadCount = computed(() => state.unreadTaskIds.length)
  const hasUnreadError = computed(() =>
    state.items.some(
      task => task.status === 'error' && state.unreadTaskIds.includes(task.id)
    )
  )

  const activeTasks = computed(() =>
    state.items.filter(task =>
      ['queued', 'running', 'paused'].includes(task.status)
    )
  )
  const completedTasks = computed(() =>
    state.items.filter(task => task.status === 'completed')
  )
  const failedTasks = computed(() =>
    state.items.filter(
      task => task.status === 'error' || task.status === 'cancelled'
    )
  )

  const awaitingConnection = computed(
    () =>
      new Set(
        state.items
          .filter(task => {
            if (task.status !== 'error' || !task.resumable) return false
            const operation = recoveries.get(task.id)?.recovery
            return (
              operation &&
              (!connectedTab(operation.endpoint) ||
                (operation.direction === 'remote-copy' &&
                  !connectedTab(operation.sourceEndpoint)))
            )
          })
          .map(task => task.id)
      )
  )

  return {
    tasks: state.items,
    panelOpen: toRef(state, 'panelOpen'),
    ensureListener,
    activeTasks,
    completedTasks,
    failedTasks,
    awaitingConnection,
    unreadCount,
    hasUnreadError,
    markAllSeen,
    recordUploadError,
    recordDownloadError,
    upload,
    copyRemote,
    moveRemote,
    download,
    exportFile,
    pause,
    resume,
    cancel,
    pauseAll,
    resumeAll,
    cancelAll,
    clearSettled,
  }
})

if (import.meta.hot)
  import.meta.hot.accept(acceptHMRUpdate(useTransfersStore, import.meta.hot))
