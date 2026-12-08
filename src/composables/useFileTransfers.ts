import { readonly } from 'vue'
import { storeToRefs } from 'pinia'
import { useTransfersStore } from '@/stores/transfers'
export type {
  FileTransferDirection,
  FileTransferTask,
} from '@/stores/transfers'
export function useFileTransfers() {
  const store = useTransfersStore()
  void store.ensureListener()
  const {
    panelOpen,
    activeTasks,
    completedTasks,
    failedTasks,
    awaitingConnection,
    unreadCount,
    hasUnreadError,
  } = storeToRefs(store)
  const {
    upload,
    copyRemote,
    moveRemote,
    download,
    pause,
    resume,
    cancel,
    pauseAll,
    resumeAll,
    cancelAll,
    clearSettled,
    markAllSeen,
    recordUploadError,
    recordDownloadError,
  } = store
  return {
    tasks: readonly(store.tasks),
    panelOpen,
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
    pause,
    resume,
    cancel,
    pauseAll,
    resumeAll,
    cancelAll,
    clearSettled,
  }
}
