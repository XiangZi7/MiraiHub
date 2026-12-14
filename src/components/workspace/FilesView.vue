<script setup lang="ts">
import { useI18n } from 'vue-i18n'

import {
  computed,
  nextTick,
  onScopeDispose,
  reactive,
  shallowRef,
  toRef,
  toRefs,
  useTemplateRef,
  watch,
} from 'vue'
import { useClipboard, useEventListener } from '@vueuse/core'
import {
  open as openFileDialog,
  save as saveFileDialog,
} from '@tauri-apps/plugin-dialog'
import { openPath } from '@tauri-apps/plugin-opener'
import AppConfirmDialog from '@/components/ui/AppConfirmDialog.vue'
import AppContextMenu from '@/components/ui/AppContextMenu.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import FileDropOverlay from '@/components/workspace/file-drop-overlay.vue'
import AppEmptyState from '@/components/ui/AppEmptyState.vue'
import AppSkeleton from '@/components/ui/AppSkeleton.vue'
import IconButton from '@/components/ui/IconButton.vue'
import * as ssh from '@/api/ssh'
import { readFileContext } from '@/api/agent'
import { useFileTransfers } from '@/composables/useFileTransfers'
import { useLocalDownloadBatch } from '@/composables/useLocalDownloadBatch'
import { useRemoteFileClipboard } from '@/composables/useRemoteFileClipboard'
import { useNativeFileDrop } from '@/composables/useNativeFileDrop'
import { useRemoteEditor } from '@/composables/useRemoteEditor'
import { useRemoteFiles } from '@/composables/useRemoteFiles'
import { useRemoteUploads } from '@/composables/useRemoteUploads'
import { useSettings } from '@/composables/useSettings'
import { toast } from '@/composables/useToast'
import type { ContextMenuItem } from '@/types/context-menu'
import type { SshDirectoryListing, SshRemoteFile } from '@/types/ssh'
import { copyText, scheduleClipboardClear } from '@/utils/clipboard'
import FileConflictDialog from '@/components/workspace/FileConflictDialog.vue'
import RemoteFileCreateDialog from '@/components/workspace/RemoteFileCreateDialog.vue'
import RemoteFileChmodDialog from '@/components/workspace/RemoteFileChmodDialog.vue'
import RemoteBatchRenameDialog from '@/components/workspace/remote-batch-rename-dialog.vue'
import RemoteFileTrashDialog from '@/components/workspace/remote-file-trash-dialog.vue'
import RemoteFileList from '@/components/workspace/RemoteFileList.vue'
import RemoteFileSearchDialog from '@/components/workspace/remote-file-search-dialog.vue'
import FileBrowserControls from '@/components/workspace/file-browser-controls.vue'
import {
  canMoveFilesInto,
  type FilePaneDrop,
} from '@/components/workspace/useFilePaneDrag'
import RemoteFileTransferDialog from '@/components/workspace/RemoteFileTransferDialog.vue'
import AppDialog from '@/components/ui/AppDialog.vue'
import LocalFilePane from '@/components/workspace/local-file-pane.vue'
import { formatBytes } from '@/utils/format'
import { isMacPlatform } from '@/utils/shortcut'

const { t } = useI18n()

interface FileTransferRequest {
  mode: 'move' | 'copy'
  files: FilePaneDrop['files']
  sessionId: string
  directory: string
}

interface FileSelectionRequest {
  sessionId: string
  directory: string
  files: SshRemoteFile[]
}

interface DeleteRequest extends FileSelectionRequest {
  mode: 'trash' | 'permanent'
  trashDirectory: string
}

interface PermissionRequest extends FileSelectionRequest {
  skippedLinks: number
}

type RemoteConflictAction = 'rename' | 'overwrite' | 'skip' | 'cancel'

const { settings } = useSettings()
const emit = defineEmits<{
  askAgent: [request: { sessionId: string; path: string; text: string }]
}>()

const props = withDefaults(
  defineProps<{
    sessionId: string
    connectionId?: string
    connectionName?: string
  }>(),
  {
    connectionName: '',
  }
)

const {
  path,
  entries,
  sortedEntries,
  loading,
  error,
  selected,
  canGoBack,
  canGoForward,
  load,
  enter,
  goUp,
  goBack,
  goForward,
  refresh,
  sort,
  bookmarks,
  addBookmark,
  removeBookmark,
  trashPreferences,
  saveTrashPreferences,
} = useRemoteFiles(toRef(props, 'sessionId'), toRef(props, 'connectionId'))

const { save: saveSettings } = useSettings()
// 由机器面板标题栏控制双栏，独立挂载文件视图时仍默认单栏。
const dualPane = defineModel<boolean>('dualPane', { default: false })
const filterText = shallowRef('')
const createMenuTrigger = shallowRef<HTMLElement | null>(null)
function toggleHidden(): void {
  saveSettings({ ...settings, showHiddenFiles: !settings.showHiddenFiles })
}
const transfers = useFileTransfers()
const localDownloads = useLocalDownloadBatch()
const remoteClipboard = useRemoteFileClipboard()
const fileList = useTemplateRef('fileList')
const browserControls = useTemplateRef('browserControls')
const searchOpen = shallowRef(false)
const trashOpen = shallowRef(false)
const clipboard = remoteClipboard.selection
const canPaste = computed(
  () =>
    clipboard.value &&
    (clipboard.value.mode === 'copy' ||
      clipboard.value.sessionId === props.sessionId)
)
const cutPaths = computed(() =>
  clipboard.value?.mode === 'move' &&
  clipboard.value.sessionId === props.sessionId
    ? clipboard.value.files.map(file => file.path)
    : []
)
const shortcutMod = isMacPlatform() ? '⌘' : 'Ctrl+'
const editor = useRemoteEditor()
const dropZone = useTemplateRef<HTMLElement>('dropZone')
const browserDragging = shallowRef(false)
// 拖拽经过子元素时 dragenter/dragleave 成对触发，用计数判断是否真正离开整个区域
let dragDepth = 0
const state = reactive({
  menuOpen: false,
  menuX: 0,
  menuY: 0,
  menuFile: null as SshRemoteFile | null,
  // 列表多选集合；右键菜单使用打开时的快照，避免异步操作目标漂移
  selection: [] as string[],
  // 当前菜单对应的一组远端项目
  menuFiles: [] as SshRemoteFile[],
  // 等待用户确认删除的项目
  pendingDelete: null as DeleteRequest | null,
  // 正在删除的目录，用于在对应列表内显示加载状态
  deleting: null as DeleteRequest | null,
  // 正在检查同名冲突的批次，用于提示目标目录读取进度
  preparingTransfer: null as { sessionId: string; directory: string } | null,
  // 批量操作期间阻止重复提交
  processing: false,
  // 移动/复制弹窗锁定菜单打开时的文件与会话，目录切换不会改变操作目标
  transfer: null as FileTransferRequest | null,
  // 属性面板所展示的文件快照
  properties: [] as SshRemoteFile[],
  renaming: null as SshRemoteFile | null,
  batchRename: null as FileSelectionRequest | null,
  renamePending: false,
  createMenuOpen: false,
  createMenuX: 0,
  createMenuY: 0,
  creating: null as 'file' | 'directory' | null,
  // 正在读取将加入 AI 草稿的配置文件
  readingContext: false,
  // 正在修改权限的远端项目
  chmodTarget: null as PermissionRequest | null,
})
const { selection } = toRefs(state)
const remoteConflict = reactive({
  open: false,
  name: '',
  directory: '',
  remaining: 0,
  allowOverwrite: false,
  always: false,
})
let resolveRemoteConflict:
  | ((decision: { action: RemoteConflictAction; always: boolean }) => void)
  | undefined
let transferDisposed = false

// 连接变化时撤销旧会话的弹窗目标，已开始的操作仍使用各自锁定的会话 ID。
watch(
  () => props.sessionId,
  () => {
    settleRemoteConflict('cancel')
    searchOpen.value = false
    trashOpen.value = false
    state.transfer = null
    state.properties = []
    // 权限弹窗绑定旧会话的路径，切换连接后不能对新会话的同名路径提交
    state.chmodTarget = null
  }
)
onScopeDispose(() => {
  transferDisposed = true
  settleRemoteConflict('cancel')
})

const {
  conflictOpen,
  conflictFileName,
  conflictRemaining,
  conflictAlways,
  settleConflict,
  uploadPaths,
} = useRemoteUploads({
  context: () => ({
    sessionId: props.sessionId,
    connectionName: props.connectionName,
    directory: path.value,
  }),
  refresh,
})

const { isDragging: nativeDragging } = useNativeFileDrop(
  dropZone,
  paths => void uploadPaths(paths)
)
const dropActive = computed(() => nativeDragging.value || browserDragging.value)
const connected = computed(() => Boolean(props.sessionId))
const deletingCurrentDirectory = computed(
  () =>
    state.deleting?.sessionId === props.sessionId &&
    state.deleting.directory === path.value
)
const preparingCurrentDirectory = computed(
  () =>
    state.preparingTransfer?.sessionId === props.sessionId &&
    state.preparingTransfer.directory === path.value
)
const showDirectorySkeleton = computed(() => loading.value && !path.value)
const selectedFiles = computed(() =>
  visibleEntries.value.filter(file => state.selection.includes(file.path))
)
const deleteDescription = computed(() => {
  const request = state.pendingDelete
  if (!request) return ''
  const { files, mode } = request
  if (mode === 'trash')
    return files.length === 1
      ? t('files.trash.confirmMoveSingle', { name: files[0]!.name })
      : t('files.trash.confirmMove', { count: files.length })

  if (files.length === 1) {
    const file = files[0]!
    return file.kind === 'directory'
      ? t(
          '确定删除目录“{value0}”吗？目录中的所有文件和子目录都会被递归删除，此操作无法撤销。',
          { value0: file.name }
        )
      : t('确定删除远端文件“{value0}”吗？此操作无法撤销。', {
          value0: file.name,
        })
  }

  if (files.some(file => file.kind === 'directory'))
    return t('files.trash.confirmPermanentDirectories', { count: files.length })
  return t('files.trash.confirmPermanent', { count: files.length })
})
/** 地址栏查询输入路径的实际父目录，不改变当前列表、选中项或浏览历史。 */
function listPathDirectory(directory: string): Promise<SshDirectoryListing> {
  return ssh.listDirectory(props.sessionId, directory)
}

/** 从搜索结果跳到所在目录并定位该文件，失败时保留搜索结果供重试。 */
async function revealSearchResult(result: {
  directory: string
  entry: SshRemoteFile
}): Promise<void> {
  if (path.value !== result.directory && !(await load(result.directory))) return
  if (!entries.value.some(entry => entry.path === result.entry.path)) {
    toast.info(t('files.searchResultMissing'))
    return
  }
  searchOpen.value = false
  filterText.value = ''
  selectFiles([result.entry.path], result.entry.path)
  await nextTick()
  fileList.value?.reveal(result.entry.path)
}

/** 只在文件列表聚焦时处理目录导航快捷键。 */
function handleDirectoryShortcut(
  action: 'back' | 'forward' | 'parent' | 'refresh'
): void {
  if (action === 'back') void goBack()
  else if (action === 'forward') void goForward()
  else if (action === 'parent') void goUp()
  else void refresh()
}

const pathEntries = computed(() =>
  sortedEntries.value.filter(
    file => settings.showHiddenFiles || !file.name.startsWith('.')
  )
)
const visibleEntries = computed(() => {
  const query = filterText.value.trim().toLocaleLowerCase()
  return query
    ? pathEntries.value.filter(file =>
        file.name.toLocaleLowerCase().includes(query)
      )
    : pathEntries.value
})
watch([() => props.sessionId, path], () => {
  // 筛选仅作用于当前目录；成功切换目录时清空，原地刷新或导航失败则保留。
  filterText.value = ''
  state.selection = []
  state.menuOpen = false
  state.pendingDelete = null
  state.renaming = null
  state.batchRename = null
  state.chmodTarget = null
})
const pathClip = useClipboard({ copiedDuring: 1600 })

watch(visibleEntries, files => {
  if (selected.value && !files.some(file => file.path === selected.value))
    selected.value = ''
  const visible = new Set(files.map(file => file.path))
  state.selection = state.selection.filter(path => visible.has(path))
  if (state.renaming && !visible.has(state.renaming.path)) state.renaming = null
})

watch(error, message => {
  if (message)
    toast.error({ title: t('读取远端文件失败'), description: message })
})

async function copyPath(): Promise<void> {
  await pathClip.copy(path.value)
  scheduleClipboardClear(path.value)
  toast.success(t('远端路径已复制'))
}

const createItems = computed<ContextMenuItem[]>(() => [
  { id: 'file', label: t('新建文件'), icon: 'lucide:file-plus' },
  { id: 'directory', label: t('新建文件夹'), icon: 'lucide:folder-plus' },
])

function openCreateMenu(event: MouseEvent): void {
  if (state.createMenuOpen) {
    state.createMenuOpen = false
    return
  }
  createMenuTrigger.value = event.currentTarget as HTMLElement
  const rect = createMenuTrigger.value.getBoundingClientRect()
  state.createMenuX = rect.left
  state.createMenuY = rect.bottom + 4
  state.createMenuOpen = true
}

async function createRemote(name: string): Promise<void> {
  const kind = state.creating
  state.creating = null
  if (!kind || !props.sessionId || !path.value) return
  const session = props.sessionId
  const directory = path.value
  try {
    await ssh.createPath(session, directory, name, kind === 'directory')
    if (props.sessionId === session && path.value === directory) await refresh()
    toast.success(t('已创建“{value0}”', { value0: name }))
  } catch (createError) {
    toast.error({
      title: t('创建失败'),
      description: ssh.errorMessage(createError),
    })
  }
}

const contextItems = computed<ContextMenuItem[]>(() => {
  const file = state.menuFile
  const paste: ContextMenuItem = {
    id: 'paste',
    label: t(clipboard.value?.mode === 'move' ? 'files.pasteMove' : '粘贴'),
    icon: 'lucide:clipboard-paste',
    shortcut: `${shortcutMod}V`,
    disabled:
      !canPaste.value || loading.value || !path.value || state.processing,
  }
  const refreshItem = {
    id: 'refresh',
    label: t('刷新'),
    icon: 'lucide:refresh-cw',
  }
  const trashMenu: ContextMenuItem = {
    id: 'open-trash',
    label: t('files.trash.title'),
    icon: 'lucide:archive-restore',
    disabled: !connected.value,
  }
  if (!file) return [paste, refreshItem, trashMenu]
  const deleteItems: ContextMenuItem[] = [
    {
      id: 'trash',
      label: t('files.trash.move'),
      icon: 'lucide:trash-2',
      separatorBefore: true,
      disabled: state.processing,
    },
    {
      id: 'permanent-delete',
      label: t('files.trash.permanentDelete'),
      icon: 'lucide:trash',
      danger: true,
      disabled: state.processing,
    },
  ]
  const common: ContextMenuItem[] = [
    {
      id: 'cut',
      label: t('剪切'),
      icon: 'lucide:scissors',
      shortcut: `${shortcutMod}X`,
      disabled: state.processing || !state.menuFiles.every(canTransferFile),
      separatorBefore: true,
    },
    {
      id: 'copy',
      label: t('复制'),
      icon: 'lucide:copy',
      shortcut: `${shortcutMod}C`,
      disabled: !state.menuFiles.every(canTransferFile),
    },
    paste,
    {
      id: 'move',
      label: t('files.moveTo'),
      icon: 'lucide:folder-input',
      disabled: state.processing,
    },
    {
      id: 'copy-to',
      label: t('files.copyTo'),
      icon: 'lucide:copy-plus',
      disabled: state.processing,
    },
    {
      id: 'copy-names',
      label: t('files.copyNames'),
      icon: 'lucide:text-cursor-input',
    },
    { id: 'properties', label: t('files.properties'), icon: 'lucide:info' },
    {
      id: 'select-all',
      label: t('files.selectAll'),
      icon: 'lucide:list-checks',
      separatorBefore: true,
    },
    {
      id: 'invert-selection',
      label: t('files.invertSelection'),
      icon: 'lucide:replace',
    },
    refreshItem,
  ]
  if (state.menuFiles.length > 1)
    return [
      {
        id: 'download',
        label: t('files.downloadSelected', { count: state.menuFiles.length }),
        icon: 'lucide:download',
        disabled: state.processing || !state.menuFiles.every(canTransferFile),
      },
      { id: 'copy-paths', label: t('files.copyPaths'), icon: 'lucide:copy' },
      {
        id: 'batch-rename',
        label: t('files.batchRename'),
        icon: 'lucide:pencil-line',
        shortcut: 'F2',
        disabled: state.processing || loading.value,
      },
      {
        id: 'chmod',
        label: t('files.batchChmod'),
        icon: 'lucide:shield',
        disabled:
          state.processing ||
          state.menuFiles.every(file => file.kind === 'symlink'),
      },
      ...common,
      ...deleteItems,
    ]
  const directory = file.kind === 'directory'
  return [
    {
      id: 'open',
      label:
        directory || file.kind === 'symlink'
          ? t('打开目录')
          : t('编辑文本文件'),
      icon: directory ? 'lucide:folder-open' : 'lucide:file-pen-line',
    },
    {
      id: 'ask-agent',
      label: t('让 AI 解释配置'),
      icon: 'lucide:sparkles',
      disabled: file.kind !== 'file' || state.readingContext,
    },
    {
      id: 'external',
      label: t('下载并用外部程序打开'),
      icon: 'lucide:external-link',
      disabled: directory,
    },
    {
      id: 'download',
      label: t('下载到…'),
      icon: 'lucide:download',
      disabled: state.processing || !canTransferFile(file),
    },
    {
      id: 'rename',
      label: t('重命名'),
      icon: 'lucide:pencil',
      shortcut: 'F2',
      separatorBefore: true,
    },
    {
      id: 'chmod',
      label: t('修改权限'),
      icon: 'lucide:shield',
      disabled: file.kind === 'symlink' || state.processing,
    },
    {
      id: 'copy-paths',
      label: t('复制路径'),
      icon: 'lucide:copy',
    },
    ...common,
    ...deleteItems,
  ]
})

const summary = computed(() => {
  const dirs = visibleEntries.value.filter(
    item => item.kind === 'directory'
  ).length
  return t('{value0} 个目录，{value1} 个文件', {
    value0: dirs,
    value1: visibleEntries.value.length - dirs,
  })
})

function remoteChildPath(name: string): string {
  return path.value === '/'
    ? `/${name}`
    : `${path.value.replace(/\/$/, '')}/${name}`
}

function defaultDownloadPath(fileName: string): string {
  const directory = settings.defaultDownloadDirectory.trim()
  if (!directory) return fileName
  const separator = directory.includes('\\') ? '\\' : '/'
  return `${directory.replace(/[\\/]$/, '')}${separator}${fileName}`
}

async function pickUploadFiles(): Promise<void> {
  await pickUpload(false)
}

async function pickUploadFolder(): Promise<void> {
  await pickUpload(true)
}

async function pickUpload(directoryOnly: boolean): Promise<void> {
  const session = props.sessionId
  if (!session) return
  if (!path.value && !(await load(''))) return
  if (props.sessionId !== session || !path.value) return
  const directory = path.value
  const result = await openFileDialog({
    title: directoryOnly ? t('选择要上传的文件夹') : t('选择要上传的文件'),
    multiple: true,
    directory: directoryOnly,
  })
  if (!result) return
  if (props.sessionId !== session || path.value !== directory) {
    for (const localPath of Array.isArray(result) ? result : [result]) {
      transfers.recordUploadError(
        {
          sessionId: session,
          connectionName: props.connectionName,
          localPath,
          remotePath: directory,
        },
        t('当前服务器或目录已变化，请重新选择上传项目')
      )
    }
    return
  }
  await uploadPaths(Array.isArray(result) ? result : [result])
}

// 选择下载位置前固定 SSH 会话，选择期间若已切换连接则取消本次操作。
async function download(file: SshRemoteFile): Promise<void> {
  if (file.kind === 'directory') return
  const sessionId = props.sessionId
  const connectionName = props.connectionName
  const destination = await saveFileDialog({
    title: t('下载 {value0}', { value0: file.name }),
    defaultPath: defaultDownloadPath(file.name),
  })
  if (!destination || sessionId !== props.sessionId) return
  await transfers.download({
    sessionId,
    connectionName,
    remotePath: file.path,
    localPath: destination,
    overwrite: true,
  })
}

async function openRemote(file: SshRemoteFile): Promise<void> {
  if (file.kind === 'directory' || file.kind === 'symlink') {
    await enter(file)
    return
  }

  editor.open({
    sessionId: props.sessionId,
    path: file.path,
    connectionName: props.connectionName,
  })
}

async function openExternal(file: SshRemoteFile): Promise<void> {
  const localPath = await transfers.download({
    sessionId: props.sessionId,
    connectionName: props.connectionName,
    remotePath: file.path,
  })
  if (localPath) await openPath(localPath)
}

// 列表选择事件同时保存多选集合与键盘焦点，不改变其他目录的状态。
function selectFiles(paths: string[], focus: string): void {
  state.selection = paths
  selected.value = focus
}

// 在已选行上右键保留整个集合，在未选行上右键只操作该行。
function openMenu(event: MouseEvent, file: SshRemoteFile | null = null): void {
  if (!connected.value || loading.value) return
  if (!file) state.selection = []
  else if (!state.selection.includes(file.path)) state.selection = [file.path]
  selected.value = file?.path ?? ''
  state.menuFile = file
  state.menuFiles = [...selectedFiles.value]
  state.menuX = event.clientX
  state.menuY = event.clientY
  state.menuOpen = true
}

/** 菜单关闭时将仍在菜单内的键盘焦点归还给文件列表。 */
function closeFileMenu(): void {
  if (document.activeElement?.closest('[role="menu"]')) fileList.value?.focus()
  state.menuOpen = false
}

// 根据菜单快照执行单项或批量操作，删除确认只出现一次。
function runContextAction(action: string): void {
  const file = state.menuFile
  if (action === 'paste') {
    fileList.value?.focus()
    void pasteFiles(file?.kind === 'directory' ? file.path : path.value)
    return
  }
  if (action === 'refresh') {
    void refresh()
    return
  }
  if (action === 'open-trash') {
    trashOpen.value = true
    return
  }
  if (!file) return
  if (action === 'copy' || action === 'cut') {
    captureClipboard(action === 'cut' ? 'move' : 'copy', state.menuFiles)
    fileList.value?.focus()
    return
  }
  if (action === 'move' || action === 'copy-to') {
    state.transfer = {
      mode: action === 'move' ? 'move' : 'copy',
      files: [...state.menuFiles],
      sessionId: props.sessionId,
      directory: path.value,
    }
    return
  }
  if (action === 'properties') {
    state.properties = [...state.menuFiles]
    return
  }
  if (action === 'copy-names') {
    void copySelectedNames()
    return
  }
  if (action === 'select-all') {
    selectFiles(
      visibleEntries.value.map(file => file.path),
      selected.value
    )
    return
  }
  if (action === 'invert-selection') {
    const paths = visibleEntries.value
      .filter(file => !state.selection.includes(file.path))
      .map(file => file.path)
    selectFiles(paths, paths[0] ?? '')
    return
  }
  if (action === 'open') void openRemote(file)
  else if (action === 'ask-agent') void askAgentFile(file)
  else if (action === 'external')
    void openExternal(file).catch(error =>
      toast.error({
        title: t('打开文件失败'),
        description: ssh.errorMessage(error),
      })
    )
  else if (action === 'download') void downloadFiles(state.menuFiles)
  else if (action === 'copy-paths') void copySelectedPaths(state.menuFiles)
  else if (action === 'rename') openRename(file)
  else if (action === 'batch-rename') openBatchRename(state.menuFiles)
  else if (action === 'chmod') openPermissions(state.menuFiles)
  else if (action === 'trash') requestDelete(state.menuFiles, 'trash')
  else if (action === 'permanent-delete')
    requestDelete(state.menuFiles, 'permanent', true)
}

/** 删除键遵循连接设置，显式永久删除与递归删除目录始终要求确认。 */
function requestDelete(
  files: SshRemoteFile[],
  mode: DeleteRequest['mode'] = trashPreferences.value.enabled
    ? 'trash'
    : 'permanent',
  confirm = false
): void {
  if (!props.sessionId || loading.value || state.processing || !files.length)
    return
  const request = {
    files: [...files],
    sessionId: props.sessionId,
    directory: path.value,
    mode,
    trashDirectory: trashPreferences.value.directory,
  }
  if (
    confirm ||
    settings.confirmFileDelete ||
    (mode === 'permanent' && files.some(item => item.kind === 'directory'))
  )
    state.pendingDelete = request
  else void deleteFiles(request)
}

/** 剪切只记录路径并提示粘贴的作用，实际移动由粘贴提交。 */
function captureClipboard(mode: 'copy' | 'move', files: SshRemoteFile[]): void {
  if (!props.sessionId || !files.length || !files.every(canTransferFile)) return
  remoteClipboard.capture(mode, props.sessionId, files)
  if (mode === 'move') toast.info(t('files.cutReady', { count: files.length }))
}

/** 粘贴到选定目录，完成后由目录浏览器协调刷新与正在进行的导航。 */
async function pasteFiles(directory: string): Promise<void> {
  const source = clipboard.value
  if (!props.sessionId || !directory || loading.value || !source) return
  if (!canPaste.value) {
    toast.info(t('files.cutSessionOnly'))
    return
  }
  await runFileTransfer(
    { ...source, directory: path.value },
    directory,
    paths => remoteClipboard.consumeCut(source, paths)
  )
}

/** 仅在文件列表聚焦时处理复制、粘贴快捷键，键盘粘贴使用当前目录。 */
function handleClipboardShortcut(event: KeyboardEvent): void {
  if (
    !(event.ctrlKey || event.metaKey) ||
    event.altKey ||
    event.shiftKey ||
    event.defaultPrevented
  )
    return
  const key = event.key.toLowerCase()
  if (
    (key === 'c' || key === 'x') &&
    selectedFiles.value.length &&
    selectedFiles.value.every(canTransferFile)
  ) {
    event.preventDefault()
    if (!event.repeat)
      captureClipboard(key === 'x' ? 'move' : 'copy', selectedFiles.value)
  } else if (key === 'v' && clipboard.value) {
    event.preventDefault()
    if (!event.repeat) void pasteFiles(path.value)
  }
}

// 复制名称时保留每个远端项目的大小写与空格，与复制绝对路径分开提供。
async function copySelectedNames(): Promise<void> {
  try {
    const text = state.menuFiles.map(file => file.name).join('\n')
    await copyText(text)
    scheduleClipboardClear(text)
    toast.success(t('files.namesCopied'))
  } catch (error) {
    toast.error({
      title: t('复制失败，请检查剪贴板权限'),
      description: ssh.errorMessage(error),
    })
  }
}

// 提交锁定的项目，入队后关闭本次提交对应的目标目录弹窗。
async function transferFiles(directory: string): Promise<void> {
  const request = state.transfer
  if (!request || state.processing) return
  await runFileTransfer(request, directory, () => {
    if (state.transfer === request) state.transfer = null
  })
}

// 结束本次同名冲突询问，关闭面板或切换连接时取消未提交的批次。
function settleRemoteConflict(action: RemoteConflictAction): void {
  const resolve = resolveRemoteConflict
  resolveRemoteConflict = undefined
  remoteConflict.open = false
  resolve?.({ action, always: remoteConflict.always })
}

// 为已有同名项目询问处理方式，只在双方均为普通文件时提供覆盖。
function askRemoteConflict(
  directory: string,
  name: string,
  remaining: number,
  allowOverwrite: boolean
) {
  Object.assign(remoteConflict, {
    open: true,
    directory,
    name,
    remaining,
    allowOverwrite,
    always: false,
  })
  return new Promise<{ action: RemoteConflictAction; always: boolean }>(
    resolve => {
      resolveRemoteConflict = resolve
    }
  )
}

// 收集整批冲突决定后一次性提交，已提交的项目由传输中心负责完成和重试。
async function runFileTransfer(
  request: FileTransferRequest,
  directory: string,
  onQueued?: (paths: string[]) => void
): Promise<void> {
  const sessionId = props.sessionId
  const connectionName = props.connectionName
  const sameSession = request.sessionId === sessionId
  if (state.processing || !sessionId || !request.files.length) return
  if (request.mode === 'move' && !sameSession) return

  state.processing = true
  state.preparingTransfer = { sessionId, directory: path.value }
  let jobs: Promise<boolean>[] = []
  let skipped = 0
  try {
    const listing = await ssh.listDirectory(sessionId, directory)
    if (transferDisposed || props.sessionId !== sessionId) return
    directory = listing.path
    if (sameSession && !canMoveFilesInto(request.files, directory))
      throw new Error(t('files.invalidDestination'))

    const existing = new Map(
      listing.entries.map(file => [file.name, file.kind])
    )
    const originalNames = new Set(request.files.map(file => file.name))
    const reserved = new Set<string>()
    const plan: {
      source: string
      remotePath: string
      autoRename: boolean
      overwrite: boolean
    }[] = []
    let policy: Exclude<RemoteConflictAction, 'cancel'> | undefined
    const destinationPrefix = directory.replace(/\/$/, '')

    for (const [index, file] of request.files.entries()) {
      const samePath =
        sameSession && file.path === `${destinationPrefix}/${file.name}`
      if (samePath && request.mode === 'move') {
        skipped++
        continue
      }

      const duplicate = reserved.has(file.name)
      let action: RemoteConflictAction | undefined
      if (duplicate || existing.has(file.name)) {
        const allowOverwrite =
          !duplicate &&
          !samePath &&
          file.kind === 'file' &&
          existing.get(file.name) === 'file'
        action = policy
        if (!action || (action === 'overwrite' && !allowOverwrite)) {
          const decision = await askRemoteConflict(
            directory,
            file.name,
            request.files.length - index - 1,
            allowOverwrite
          )
          if (
            decision.action === 'cancel' ||
            transferDisposed ||
            props.sessionId !== sessionId
          )
            return
          action = decision.action
          if (decision.always) policy = action
        }
        if (action === 'skip') {
          skipped++
          continue
        }
      }

      let targetName = file.name
      if (action === 'rename') {
        // 为本批原名预留位置，防止编号副本先占了另一个项目的目标。
        const dot = file.kind === 'directory' ? -1 : file.name.lastIndexOf('.')
        const stem = dot > 0 ? file.name.slice(0, dot) : file.name
        const extension = dot > 0 ? file.name.slice(dot) : ''
        let number = 1
        do {
          targetName = `${stem} (${number++})${extension}`
        } while (
          existing.has(targetName) ||
          originalNames.has(targetName) ||
          reserved.has(targetName)
        )
      }
      reserved.add(targetName)
      plan.push({
        source: file.path,
        remotePath: `${destinationPrefix}/${targetName}`,
        autoRename: action === 'rename',
        overwrite: action === 'overwrite',
      })
    }

    if (transferDisposed || props.sessionId !== sessionId) return
    jobs = plan.map(item =>
      request.mode === 'move'
        ? transfers.moveRemote({ ...item, sessionId, connectionName })
        : transfers.copyRemote({
            ...item,
            sourceSessionId: request.sessionId,
            sessionId,
            connectionName,
          })
    )
    onQueued?.(plan.map(item => item.source))
  } catch (error) {
    toast.error({
      title: t('files.operationFailed'),
      description: ssh.errorMessage(error),
    })
  } finally {
    state.preparingTransfer = null
    state.processing = false
  }

  if (skipped) toast.info(t('files.skippedCount', { count: skipped }))
  if (jobs.length) {
    const results = await Promise.all(jobs)
    const completed = results.filter(Boolean).length
    if (completed)
      toast.success(
        t(request.mode === 'move' ? 'files.movedCount' : 'files.copiedCount', {
          count: completed,
        })
      )
    if (completed !== results.length)
      toast.error({
        title: t('files.operationFailed'),
        description: t('files.transferCenterHint'),
      })
    const affectedDirectories = [request.directory, directory]
    const viewedDirectory = path.value
    if (
      props.sessionId === sessionId &&
      affectedDirectories.includes(viewedDirectory)
    ) {
      await refresh()
      // 导航成功会跳过旧目录的排队刷新，若刚进入另一个受影响目录则补刷一次。
      if (
        props.sessionId === sessionId &&
        path.value !== viewedDirectory &&
        affectedDirectories.includes(path.value)
      )
        await refresh()
    }
  }
}

/** 文件和目录可通过传输队列下载或复制。 */
function canTransferFile(file: SshRemoteFile): boolean {
  return file.kind === 'file' || file.kind === 'directory'
}

// 单个文件可另存为；文件夹或混合多选只选择一次本地父目录。
async function downloadFiles(files: SshRemoteFile[]): Promise<void> {
  if (state.processing || !files.length || !files.every(canTransferFile)) return
  if (files.length === 1 && files[0]!.kind === 'file') {
    await download(files[0]!)
    return
  }
  const sessionId = props.sessionId
  const connectionName = props.connectionName
  const destination = await openFileDialog({
    title: t('files.downloadDirectory'),
    defaultPath: settings.defaultDownloadDirectory.trim() || undefined,
    directory: true,
    multiple: false,
  })
  if (
    !destination ||
    Array.isArray(destination) ||
    sessionId !== props.sessionId
  )
    return
  await localDownloads.enqueue({
    sessionId,
    connectionName,
    directory: destination,
    files,
  })
}

// 把选中项目的绝对路径逐行复制，便于在终端或其他工具中继续处理。
async function copySelectedPaths(files: SshRemoteFile[]): Promise<void> {
  try {
    const text = files.map(file => file.path).join('\n')
    await copyText(text)
    scheduleClipboardClear(text)
    toast.success(t('远端路径已复制'))
  } catch (error) {
    toast.error({
      title: t('复制失败，请检查剪贴板权限'),
      description: ssh.errorMessage(error),
    })
  }
}
async function askAgentFile(file: SshRemoteFile): Promise<void> {
  if (state.readingContext || file.kind !== 'file') return
  const sessionId = props.sessionId
  state.readingContext = true
  try {
    const result = await readFileContext(
      { kind: 'ssh', sessionId, database: '' },
      file.path
    )
    if (sessionId === props.sessionId)
      emit('askAgent', { sessionId, ...result })
  } catch (error) {
    toast.error({
      title: t('读取配置失败'),
      description: ssh.errorMessage(error),
    })
  } finally {
    state.readingContext = false
  }
}

/** 右键菜单与 F2 都在目标行打开名称输入框。 */
function openRename(file: SshRemoteFile): void {
  if (
    connected.value &&
    !loading.value &&
    !state.processing &&
    !state.renamePending
  )
    state.renaming = file
}

/** 批量重命名固定当前目录和选区，等待预览确认。 */
function openBatchRename(files: SshRemoteFile[]): void {
  if (
    !props.sessionId ||
    loading.value ||
    state.processing ||
    state.renamePending ||
    files.length < 2
  )
    return
  state.batchRename = {
    sessionId: props.sessionId,
    directory: path.value,
    files: [...files],
  }
}

/** 验证并保存名称；仍在原目录时请求刷新，失败时保留输入。 */
async function renameFile(draft: string): Promise<void> {
  const file = state.renaming
  if (!file || loading.value || state.renamePending) return
  const name = draft.trim()
  if (draft === file.name || name === file.name) {
    state.renaming = null
    return
  }
  if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) {
    toast.warning(t('请输入不含斜杠的有效文件名'))
    return
  }
  const sessionId = props.sessionId
  const directory = path.value
  state.renamePending = true
  try {
    await ssh.renamePath(sessionId, file.path, remoteChildPath(name))
    if (state.renaming === file) state.renaming = null
    if (props.sessionId === sessionId && path.value === directory)
      await refresh()
    toast.success(t('已重命名为“{value0}”', { value0: name }))
  } catch (renameError) {
    toast.error({
      title: t('重命名失败'),
      description: ssh.errorMessage(renameError),
    })
  } finally {
    state.renamePending = false
  }
}

/** 固定批量权限操作的目标，符号链接不参与权限修改。 */
function openPermissions(files: SshRemoteFile[]): void {
  if (!props.sessionId || loading.value || state.processing) return
  const eligible = files.filter(file => file.kind !== 'symlink')
  if (!eligible.length) return
  state.chmodTarget = {
    sessionId: props.sessionId,
    directory: path.value,
    files: eligible,
    skippedLinks: files.length - eligible.length,
  }
}

/** 对选中项应用同一权限，失败项留在弹窗内供重试。 */
async function chmodFile(mode: number, recursive: boolean): Promise<void> {
  const request = state.chmodTarget
  if (!request || state.processing || request.sessionId !== props.sessionId)
    return
  const { sessionId, directory } = request
  state.processing = true
  const failed: SshRemoteFile[] = []
  const errors: string[] = []
  let count = 0
  try {
    for (const file of request.files) {
      if (props.sessionId !== sessionId || transferDisposed) break
      try {
        count += await ssh.chmodPath(
          sessionId,
          file.path,
          mode,
          recursive && file.kind === 'directory'
        )
      } catch (error) {
        failed.push(file)
        errors.push(`${file.name}: ${ssh.errorMessage(error)}`)
      }
    }
    if (state.chmodTarget === request) {
      if (failed.length) request.files = failed
      else state.chmodTarget = null
    }
    if (props.sessionId === sessionId && path.value === directory)
      await refresh()
    if (count) toast.success(t('已修改 {count} 个项目的权限', { count }))
    if (errors.length)
      toast.error({ title: t('修改权限失败'), description: errors.join('\n') })
  } finally {
    state.processing = false
  }
}

// 逐项删除并汇总失败，直到当前目录刷新完成才清除删除状态。
async function deleteFiles(request: DeleteRequest): Promise<void> {
  const { files, sessionId, directory, mode, trashDirectory } = request
  if (state.processing || !files.length || sessionId !== props.sessionId) return
  state.processing = true
  state.deleting = request
  const failures: string[] = []
  let deleted = 0
  try {
    for (const file of files) {
      if (sessionId !== props.sessionId || transferDisposed) break
      try {
        if (mode === 'trash')
          await ssh.trashPath(sessionId, file.path, trashDirectory || undefined)
        else if (file.kind === 'directory')
          await ssh.deleteTree(sessionId, file.path)
        else await ssh.deletePath(sessionId, file.path, false)
        deleted++
      } catch (error) {
        failures.push(`${file.name}: ${ssh.errorMessage(error)}`)
      }
    }
    if (props.sessionId === sessionId && path.value === directory)
      await refresh()
    if (deleted)
      toast.success(
        t(mode === 'trash' ? 'files.trash.movedCount' : 'files.deletedCount', {
          count: deleted,
        })
      )
    if (failures.length)
      toast.error({
        title: t(mode === 'trash' ? 'files.trash.moveFailed' : '删除失败'),
        description: failures.join('\n'),
      })
  } finally {
    state.deleting = null
    state.processing = false
  }
}

// 确认后使用弹窗打开时的项目快照，不依赖可能已变化的当前选中行。
async function confirmDelete(): Promise<void> {
  const request = state.pendingDelete
  state.pendingDelete = null
  if (request) await deleteFiles(request)
}

/** 恢复结束后刷新命中原位置的列表，避免覆盖用户已经切换的目录。 */
function handleTrashRestored(result: {
  sessionId: string
  paths: string[]
}): void {
  if (
    result.sessionId === props.sessionId &&
    result.paths.some(
      restored =>
        (restored.slice(0, restored.lastIndexOf('/')) || '/') === path.value
    )
  )
    void refresh()
}

// 根据来源处理投放，固定会话与目标目录后再移动、上传或跨 SSH 复制。
async function receivePaneDrop(event: Event): Promise<void> {
  const detail = (event as CustomEvent<FilePaneDrop>).detail
  const sessionId = props.sessionId
  const directory = path.value
  if (!sessionId || !directory || !detail.sessionId) return
  if (detail.source === 'local') {
    if (
      detail.sessionId === sessionId &&
      !loading.value &&
      (detail.directory === directory ||
        visibleEntries.value.some(
          file => file.kind === 'directory' && file.path === detail.directory
        ))
    )
      await uploadPaths(
        detail.files.map(file => file.path),
        detail.directory
      )
    return
  }
  if (loading.value) return
  const sameSession = detail.sessionId === sessionId
  if (
    (sameSession || detail.directory !== directory) &&
    !visibleEntries.value.some(
      entry => entry.kind === 'directory' && entry.path === detail.directory
    )
  )
    return
  if (sameSession) {
    if (!canMoveFilesInto(detail.files, detail.directory)) return
    await runFileTransfer(
      { mode: 'move', sessionId, directory, files: detail.files },
      detail.directory
    )
    return
  }
  await runFileTransfer(
    {
      mode: 'copy',
      sessionId: detail.sessionId,
      directory,
      files: detail.files,
    },
    detail.directory
  )
}

// 进入拖拽区域（含子元素）时累加计数并显示上传遮罩
function handleDragEnter(): void {
  dragDepth++
  browserDragging.value = true
}

// 只有离开最外层区域（计数归零）时才隐藏遮罩，避免经过子元素时闪烁
function handleDragLeave(): void {
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) browserDragging.value = false
}

// 拖放在任意位置结束（含被本地栏 stop 掉的 drop）时清零计数，防止遮罩卡住
function resetBrowserDrag(): void {
  dragDepth = 0
  browserDragging.value = false
}
useEventListener(window, 'drop', resetBrowserDrag, { capture: true })
useEventListener(window, 'dragend', resetBrowserDrag, { capture: true })

// 处理浏览器拖放：内部本地栏拖入或带路径的系统文件
function handleBrowserDrop(event: DragEvent): void {
  dragDepth = 0
  const internal = event.dataTransfer?.getData('application/x-miraihub-local')
  if (internal) {
    browserDragging.value = false
    try {
      const paths: unknown = JSON.parse(internal)
      if (Array.isArray(paths) && paths.every(path => typeof path === 'string'))
        void uploadPaths(paths)
    } catch (error) {
      toast.error(String(error))
    }
    return
  }

  browserDragging.value = false
  const paths = [...(event.dataTransfer?.files ?? [])]
    .map(file => (file as File & { path?: string }).path ?? '')
    .filter(Boolean)
  if (paths.length) void uploadPaths(paths)
}
defineExpose({ pickUploadFiles, pickUploadFolder })
</script>

<template>
  <div class="relative flex min-h-0 flex-1 flex-col">
    <div class="flex min-h-0 flex-1">
      <LocalFilePane
        v-if="dualPane"
        :key="sessionId"
        :session-id="sessionId"
        :connection-name="connectionName"
        :remote-path="path"
        @upload="uploadPaths"
        @refreshed="refresh"
      />
      <div
        ref="dropZone"
        data-file-drop-target="remote"
        :data-file-session-id="sessionId"
        :data-file-directory="connected && !loading ? path : ''"
        @mirai-file-drop="receivePaneDrop"
        @dragenter.prevent="handleDragEnter"
        @dragover.prevent
        @dragleave.prevent="handleDragLeave"
        @drop.prevent="handleBrowserDrop"
        class="file-pane relative flex min-h-0 min-w-0 flex-1 flex-col"
      >
        <div
          class="file-toolbar scroll-none border-line-soft flex h-9 shrink-0 items-center gap-0.5 overflow-x-auto border-b px-2"
        >
          <IconButton
            icon="lucide:house"
            :size="14"
            :title="t('主目录')"
            :disabled="!connected"
            @click="load('')"
          />
          <IconButton
            icon="lucide:arrow-left"
            :size="14"
            :title="t('后退')"
            :disabled="!canGoBack"
            @click="goBack"
          />
          <IconButton
            icon="lucide:arrow-right"
            :size="14"
            :title="t('前进')"
            :disabled="!canGoForward"
            @click="goForward"
          />
          <IconButton
            icon="lucide:arrow-up"
            :size="14"
            :title="t('上一级')"
            :disabled="!connected || path === '/'"
            @click="goUp"
          />

          <div class="flex-1" />

          <IconButton
            :icon="pathClip.copied.value ? 'lucide:check' : 'lucide:copy'"
            :size="14"
            :title="t('复制路径')"
            :disabled="!path"
            @click="copyPath"
          />
          <IconButton
            icon="lucide:plus"
            :size="14"
            :title="t('新建文件或文件夹')"
            :disabled="!connected || !path"
            aria-haspopup="menu"
            :aria-expanded="state.createMenuOpen"
            @click="openCreateMenu"
          />
          <IconButton
            icon="lucide:upload"
            :size="14"
            :title="t('上传文件')"
            :disabled="!connected"
            @click="pickUploadFiles"
          />
          <IconButton
            icon="lucide:folder-up"
            :size="14"
            :title="t('上传文件夹')"
            :disabled="!connected"
            @click="pickUploadFolder"
          />
          <IconButton
            icon="lucide:download"
            :size="14"
            :title="t('files.downloadItems')"
            :disabled="
              !selectedFiles.length ||
              !selectedFiles.every(canTransferFile) ||
              state.processing
            "
            @click="downloadFiles(selectedFiles)"
          />
          <IconButton
            :icon="settings.showHiddenFiles ? 'lucide:eye' : 'lucide:eye-off'"
            :size="14"
            :title="
              settings.showHiddenFiles ? t('隐藏点文件') : t('显示隐藏文件')
            "
            @click="toggleHidden"
          />
          <IconButton
            icon="lucide:archive-restore"
            :size="14"
            :title="t('files.trash.title')"
            :disabled="!connected"
            aria-haspopup="dialog"
            @click="trashOpen = true"
          />
          <IconButton
            icon="lucide:rotate-cw"
            :size="14"
            :title="t('刷新')"
            :disabled="!connected"
            @click="refresh"
          />
        </div>

        <FileBrowserControls
          ref="browserControls"
          v-model:filter="filterText"
          v-model:sort="sort"
          :path="path"
          :entries="sortedEntries"
          :connected="connected"
          :loading="loading"
          :show-hidden="settings.showHiddenFiles"
          :context-key="sessionId"
          :bookmarks="connectionId ? bookmarks : undefined"
          :list-directory="listPathDirectory"
          @navigate="load"
          @add-bookmark="addBookmark"
          @remove-bookmark="removeBookmark"
          @search="searchOpen = true"
        />

        <div class="relative flex min-h-0 flex-1 flex-col">
          <RemoteFileList
            ref="fileList"
            :files="showDirectorySkeleton ? [] : visibleEntries"
            :busy="
              loading || deletingCurrentDirectory || preparingCurrentDirectory
            "
            :directory-key="`${sessionId}:${path}`"
            :cut-paths="cutPaths"
            :drag-session-id="connected ? sessionId : undefined"
            :selected="selected"
            :selection="selection"
            :renaming="state.renaming"
            :rename-pending="state.renamePending"
            @select="selectFiles"
            @open="openRemote"
            @rename="openRename"
            @batch-rename="openBatchRename(selectedFiles)"
            @commit-rename="renameFile"
            @cancel-rename="state.renaming = null"
            @contextmenu="openMenu"
            @background-menu="openMenu"
            @clipboard-shortcut="handleClipboardShortcut"
            @focus-address="browserControls?.focusPath()"
            @directory-shortcut="handleDirectoryShortcut"
            @delete-selection="requestDelete(selectedFiles)"
          >
            <AppSkeleton
              v-if="showDirectorySkeleton"
              :rows="8"
            />
            <AppEmptyState
              v-else-if="!connected"
              compact
              icon="lucide:plug-zap"
              :title="t('连上服务器后可以浏览远端文件')"
            />
            <AppEmptyState
              v-else-if="!visibleEntries.length && !error"
              compact
              :icon="
                filterText.trim() ? 'lucide:search-x' : 'lucide:folder-open'
              "
              :title="
                filterText.trim()
                  ? t('没有匹配的文件')
                  : entries.length
                    ? t('隐藏文件已在设置中隐藏')
                    : t('这个目录是空的')
              "
            />
          </RemoteFileList>
          <div
            class="pointer-events-none absolute inset-0 z-20 flex items-center justify-center"
            role="status"
          >
            <div
              v-if="deletingCurrentDirectory || preparingCurrentDirectory"
              class="overlay-surface text-txt-2 flex items-center gap-2 rounded-lg px-3 py-2 text-xs"
            >
              <AppIcon
                name="lucide:loader-circle"
                :size="16"
                class="text-accent motion-safe:animate-spin"
                aria-hidden="true"
              />
              {{
                t(
                  deletingCurrentDirectory
                    ? state.deleting?.mode === 'trash'
                      ? 'files.trash.moving'
                      : 'files.deleting'
                    : 'files.checkingConflicts'
                )
              }}
            </div>
          </div>
        </div>
        <FileDropOverlay
          :active="dropActive && connected"
          :directory="path || t('主目录')"
        />
      </div>
    </div>
    <footer
      class="file-summary border-line-soft text-txt-3 flex h-7 shrink-0 items-center gap-3 border-t px-3 text-[11px] leading-none"
    >
      <span class="truncate">{{ connected ? summary : t('未连接') }}</span>
      <span
        v-if="selection.length"
        class="text-accent shrink-0"
        >{{ t('files.selectedCount', { count: selection.length }) }}</span
      >
      <div class="flex-1" />
      <span class="text-txt-4 shrink-0">
        {{ t('files.selectionHint') }}
      </span>
    </footer>

    <RemoteFileChmodDialog
      v-if="state.chmodTarget"
      :files="state.chmodTarget.files"
      :skipped-links="state.chmodTarget.skippedLinks"
      :busy="state.processing"
      @submit="chmodFile"
      @close="state.chmodTarget = null"
    />
    <RemoteBatchRenameDialog
      v-if="state.batchRename"
      v-model:busy="state.processing"
      :session-id="state.batchRename.sessionId"
      :directory="state.batchRename.directory"
      :files="state.batchRename.files"
      :entries="entries"
      @close="state.batchRename = null"
      @applied="refresh"
    />
    <RemoteFileTrashDialog
      v-if="trashOpen && connected"
      :key="sessionId"
      :session-id="sessionId"
      :enabled="trashPreferences.enabled"
      :trash-directory="trashPreferences.directory || undefined"
      @close="trashOpen = false"
      @configure="saveTrashPreferences"
      @restored="handleTrashRestored"
    />
    <RemoteFileTransferDialog
      v-if="state.transfer"
      :session-id="state.transfer.sessionId"
      :directory="state.transfer.directory"
      :count="state.transfer.files.length"
      :mode="state.transfer.mode"
      :busy="state.processing"
      @close="state.transfer = null"
      @submit="transferFiles"
    />
    <AppDialog
      v-if="state.properties.length"
      :title="t('files.properties')"
      @close="state.properties = []"
    >
      <p class="text-txt-2 mb-3 text-xs">
        {{ t('files.selectedCount', { count: state.properties.length }) }} ·
        {{
          formatBytes(
            state.properties.reduce(
              (total, file) =>
                total + (file.kind === 'directory' ? 0 : file.size),
              0
            )
          )
        }}
      </p>
      <div class="scroll-thin max-h-80 space-y-3 overflow-auto">
        <dl
          v-for="file in state.properties"
          :key="file.path"
          class="border-line bg-input rounded-md border p-3 text-xs"
        >
          <dt class="text-txt font-medium break-all">{{ file.name }}</dt>
          <dd class="text-txt-3 mt-1 break-all">{{ file.path }}</dd>
          <dd class="text-txt-3 mt-2 font-mono">
            {{ file.permissions }} · {{ file.owner }}:{{ file.group }} ·
            {{
              file.kind === 'directory'
                ? t('files.directory')
                : formatBytes(file.size)
            }}
          </dd>
          <dd
            v-if="file.linkTarget"
            class="text-txt-3 mt-1 break-all"
          >
            → {{ file.linkTarget }}
          </dd>
        </dl>
      </div>
    </AppDialog>
    <RemoteFileCreateDialog
      v-if="state.creating"
      :is-directory="state.creating === 'directory'"
      @submit="createRemote"
      @close="state.creating = null"
    />
  </div>

  <AppContextMenu
    :open="state.createMenuOpen"
    :x="state.createMenuX"
    :y="state.createMenuY"
    :items="createItems"
    :label="t('新建文件或文件夹')"
    :trigger="createMenuTrigger"
    @select="state.creating = $event as 'file' | 'directory'"
    @close="state.createMenuOpen = false"
  />
  <AppContextMenu
    :open="state.menuOpen"
    scrollable
    :x="state.menuX"
    :y="state.menuY"
    :items="contextItems"
    :label="
      state.menuFile
        ? t('{value0} 操作', { value0: state.menuFile.name })
        : t('文件操作')
    "
    @select="runContextAction"
    @close="closeFileMenu"
  />

  <RemoteFileSearchDialog
    v-if="searchOpen && connected"
    :key="sessionId"
    :session-id="sessionId"
    :directory="path"
    :show-hidden="settings.showHiddenFiles"
    @close="searchOpen = false"
    @reveal="revealSearchResult"
  />

  <AppConfirmDialog
    :open="Boolean(state.pendingDelete)"
    :title="
      t(
        state.pendingDelete?.mode === 'trash'
          ? 'files.trash.move'
          : 'files.trash.permanentDelete'
      )
    "
    :description="deleteDescription"
    :confirm-label="
      t(
        state.pendingDelete?.mode === 'trash'
          ? 'files.trash.move'
          : 'files.trash.permanentDelete'
      )
    "
    :danger="state.pendingDelete?.mode === 'permanent'"
    @close="state.pendingDelete = null"
    @confirm="confirmDelete"
  />

  <FileConflictDialog
    v-model:always="conflictAlways"
    :open="conflictOpen && !remoteConflict.open"
    :file-name="conflictFileName"
    :remaining="conflictRemaining"
    allow-rename
    @overwrite="settleConflict('overwrite')"
    @rename="settleConflict('rename')"
    @skip="settleConflict('skip')"
    @cancel="settleConflict('cancel')"
  />
  <FileConflictDialog
    v-model:always="remoteConflict.always"
    :open="remoteConflict.open"
    :file-name="remoteConflict.name"
    :directory="remoteConflict.directory"
    :remaining="remoteConflict.remaining"
    :allow-overwrite="remoteConflict.allowOverwrite"
    :overwrite-label="t('files.replaceFile')"
    :cancel-label="t('files.cancelBatch')"
    allow-rename
    @overwrite="settleRemoteConflict('overwrite')"
    @rename="settleRemoteConflict('rename')"
    @skip="settleRemoteConflict('skip')"
    @cancel="settleRemoteConflict('cancel')"
  />
</template>
