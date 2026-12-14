import { getCurrentWindow } from '@tauri-apps/api/window'
import { useDebounceFn, useEventListener, useIntervalFn } from '@vueuse/core'
import { defineStore } from 'pinia'
import { onScopeDispose, shallowRef } from 'vue'
import * as cloud from '@/api/cloud'
import { subscribe } from '@/api/connections'
import { toast } from '@/composables/useToast'
import { i18n } from '@/i18n'
import { translateNativeMessage } from '@/i18n/native'
import {
  bindAccount,
  checkpoint,
  syncConnections,
  SYNC_KEY,
  type SyncConflict,
} from '@/services/cloud-sync'
import { IS_TAURI } from '@/utils/window'

type Status = 'idle' | 'syncing' | 'synced' | 'conflict' | 'error'
const SERVER_KEY = 'miraihub.cloud-server.v1'
let pending = Promise.resolve()

/** 主窗口自动检查和设置窗口的手动操作互斥，防止退出或切换账号时仍套用旧的同步结果。 */
async function exclusive(action: () => Promise<void>): Promise<void> {
  if (navigator.locks) {
    await navigator.locks.request('miraihub:cloud', action)
    return
  }
  const next = pending.then(action, action)
  pending = next.catch(() => {})
  return next
}

export const useCloudStore = defineStore('cloud', () => {
  const session = shallowRef<cloud.CloudSession | null>(null)
  const server = shallowRef(localStorage.getItem(SERVER_KEY) ?? '')
  const status = shallowRef<Status>('idle')
  const lastSyncedAt = shallowRef(0)
  const conflict = shallowRef<SyncConflict | null>(null)

  /** 只展示当前服务和账号的时间，退出不会擦除本机连接及上次同步归属。 */
  function setAccount(account: cloud.CloudSession | null): void {
    session.value = account
    conflict.value = null
    lastSyncedAt.value = 0
    status.value = 'idle'
    if (!account) return
    server.value = account.server
    const last = checkpoint()
    if (last?.userId === account.user.id && last.server === account.server)
      lastSyncedAt.value = last.lastSyncedAt
  }

  /** 在同一把锁内检查版本并更新界面。仅在原生端确认失效时移除身份，断网允许下次重试。 */
  async function reconcile(
    account: cloud.CloudSession,
    prefer?: 'local' | 'remote'
  ): Promise<void> {
    const preview = conflict.value
    try {
      setAccount(account)
      status.value = 'syncing'
      if (prefer && !preview)
        throw new Error(i18n.global.t('连接已更改，请重新检查同步'))
      bindAccount(account)
      conflict.value = await syncConnections(
        account,
        prefer && preview ? { prefer, preview } : undefined
      )
      if (conflict.value) {
        status.value = 'conflict'
      } else {
        lastSyncedAt.value = checkpoint()?.lastSyncedAt ?? 0
        status.value = 'synced'
      }
    } catch (error) {
      if ((error as { kind?: string })?.kind === 'auth') setAccount(null)
      else status.value = 'error'
      throw error
    }
  }

  /** 手动同步前重新确认系统会话，任何一次覆盖都必须对应当前窗口展示的冲突版本。 */
  function sync(prefer?: 'local' | 'remote'): Promise<void> {
    return exclusive(async () => {
      const account = await cloud.session()
      if (!account) {
        // 用户可能刚从设置窗口主动退出，主窗口的下次定时检查无需重复提示。
        const expired =
          !!prefer ||
          (!!session.value && getCurrentWindow().label === 'settings')
        setAccount(null)
        if (expired)
          throw new Error(i18n.global.t('账号登录已失效，请重新登录'))
        return
      }
      await reconcile(account, prefer)
    })
  }

  /** 设置窗口每次打开都读取原生会话，浏览器预览不访问系统凭据。 */
  async function initialize(): Promise<void> {
    if (IS_TAURI) await sync()
  }

  /** 未登录时可单独保存手动填写的 XieMemon 基地址，登录后地址随当前会话锁定。 */
  function saveServer(url: string): Promise<void> {
    return exclusive(async () => {
      const account = await cloud.session()
      if (account) {
        setAccount(account)
        throw new Error(i18n.global.t('请先退出当前账号'))
      }
      const normalized = await cloud.serverUrl(url.trim())
      localStorage.setItem(SERVER_KEY, normalized)
      server.value = normalized
    })
  }

  /** 登录或注册成功后立即检查此设备是否可以安全同步。 */
  function login(
    url: string,
    username: string,
    password: string,
    register: boolean
  ): Promise<void> {
    return exclusive(async () => {
      const account = await cloud.login(
        url.trim(),
        username.trim(),
        password,
        register
      )
      session.value = account
      server.value = account.server
      localStorage.setItem(SERVER_KEY, account.server)
      await reconcile(account)
    })
  }

  /** 即使本机会话损坏也允许主动退出，网络异常时按系统存储实际状态更新界面。 */
  function logout(): Promise<void> {
    return exclusive(async () => {
      try {
        await cloud.logout()
        setAccount(null)
      } catch (error) {
        setAccount(await cloud.session().catch(() => null))
        throw error
      }
    })
  }

  /** 只在进入冲突或失败时通知一次，避免断网时每分钟重复弹出相同提示。 */
  async function checkInBackground(): Promise<void> {
    const previous = status.value
    try {
      await sync()
      if (status.value === 'conflict' && previous !== 'conflict')
        toast.warning(
          i18n.global.t('连接同步已暂停，请在设置中选择要保留的版本')
        )
    } catch (error) {
      status.value = 'error'
      if (previous === 'error') return
      const message = (error as { message?: string })?.message
      toast.warning({
        title: i18n.global.t('连接同步失败'),
        description: message ? translateNativeMessage(message) : undefined,
      })
    }
  }

  // 仅主窗口承担自动同步，订阅现有的跨窗口连接变动；设置窗口也能看到后台完成的同步时间。
  if (IS_TAURI && getCurrentWindow().label === 'main') {
    const schedule = useDebounceFn(checkInBackground, 650, { maxWait: 4000 })
    const unsubscribe = subscribe(schedule)
    useEventListener(window, 'online', schedule)
    useIntervalFn(checkInBackground, 60_000)
    onScopeDispose(() => {
      unsubscribe()
      schedule.cancel()
    })
  } else if (IS_TAURI) {
    useEventListener(window, 'storage', event => {
      if (event.key !== SYNC_KEY || !session.value) return
      const last = checkpoint()
      if (
        last?.server === session.value.server &&
        last.userId === session.value.user.id &&
        last.lastSyncedAt > lastSyncedAt.value &&
        status.value !== 'syncing'
      ) {
        lastSyncedAt.value = last.lastSyncedAt
        conflict.value = null
        status.value = 'synced'
      }
    })
  }

  return {
    session,
    server,
    status,
    lastSyncedAt,
    conflict,
    initialize,
    saveServer,
    login,
    logout,
    sync,
    checkInBackground,
  }
})
