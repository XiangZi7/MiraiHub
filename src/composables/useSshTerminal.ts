import { i18n } from '@/i18n'
import { translateNativeMessage } from '@/i18n/native'
/**
 * SSH 终端会话。
 *
 * 把 xterm.js 实例与一条 SSH 会话绑在一起：
 * 用户按键 → ssh_write，远端输出 → xterm.write，尺寸变化 → ssh_resize。
 *
 * 组件只负责给一个挂载容器和调用 connect/dispose，
 * 事件订阅、生命周期清理都在这里收口。
 */

import { nextTick, onBeforeUnmount, reactive, toRefs } from 'vue'
import { useDebounceFn } from '@vueuse/core'
import type { UnlistenFn } from '@tauri-apps/api/event'
import * as ssh from '@/api/ssh'
import type { SshConfig, SshSessionStatus, SshRouteProgress } from '@/types/ssh'
import { recordOutput, recordResize } from '@/utils/terminal-recording'
import { useXterm } from '@/composables/useXterm'

interface TerminalConnectOptions {
  terminalType?: string
  startupCommand?: string
}

type InputInterceptor = (data: string) => boolean
type SubmitHandler = (line: string) => void

/** 管理一块 SSH 终端的连接、输出隔离与卸载清理。 */
export function useSshTerminal() {
  const { term, fit, open, stopSettingsWatch, writeOutput, resetOutput } =
    useXterm(() => resize())

  // 响应式状态
  const state = reactive({
    // 会话 id，未连接时为空
    sessionId: '',
    // 当前连接请求的逐跳状态
    route: [] as SshRouteProgress[],
    // 连接状态，驱动工具条上的状态点
    status: 'disconnected' as SshSessionStatus,
    // 连接失败或异常断开的原因
    error: '',
    // 当前 shell 提示符后由用户输入的文本，仅用于前端补全，不写入历史。
    inputLine: '',
    // 光标或历史无法可靠镜像时暂停客户端补全，避免把局部后缀误当完整命令
    inputReliable: true,
  })

  const { sessionId, status, error, inputLine, inputReliable, route } =
    toRefs(state)

  // 事件订阅的取消函数，断开时逐个调用
  let unlisteners: UnlistenFn[] = []
  // 连接是多段异步流程。关闭标签或改配置时递增序号，让尚未返回的旧流程自行回收。
  let operation = 0
  let disposed = false
  let inputInterceptor: InputInterceptor | undefined
  let submitHandler: SubmitHandler | undefined

  /**
   * 挂载 xterm 到容器。
   * 与 connect 分开：先建立终端容器，再由面板展示连接进度。
   */
  function mount(container: HTMLElement): void {
    const terminal = open(container)

    // 用户输入直接转发给远端。未连接时丢弃：
    // 否则在断开的终端里敲字会攒下一堆无处可去的 invoke
    terminal.onResize(({ cols, rows }) => recordResize(terminal, cols, rows))
    terminal.onData(data => {
      // vim/top 等切到 alternate buffer 后，按键属于应用本身，不做 shell 补全。
      if (terminal.buffer.active.type === 'alternate') {
        state.inputLine = ''
        state.inputReliable = false
        sendInput(data)
        return
      }

      if (inputInterceptor?.(data)) return

      sendInput(data)
    })
  }

  /** 建立新 shell 前立即清空终端，隔离旧会话的输出与尚未完成的连接流程。 */
  async function connect(
    config: SshConfig,
    options: TerminalConnectOptions = {}
  ): Promise<void> {
    const terminal = term.value
    if (!terminal) throw new Error(i18n.global.t('终端尚未挂载'))

    const currentOperation = ++operation
    const previousSessionId = state.sessionId
    // 先取消旧订阅并进入连接态，旧会话关闭较慢时也不保留上一屏内容。
    cleanup()
    state.route = []
    state.status = 'connecting'
    state.inputReliable = true
    state.error = ''
    state.inputLine = ''
    resetOutput()
    terminal.reset()
    // 已排入 xterm 队列的旧输出仍可能到达，队尾再放一次复位，保证新输出从空屏开始。
    terminal.write('\x1bc')

    let id = ''

    try {
      if (previousSessionId) await discardSession(previousSessionId)
      if (!isActive(currentOperation)) return

      id = await ssh.connect(config, progress => {
        if (isActive(currentOperation)) state.route[progress.hop] = progress
      })

      if (!isActive(currentOperation)) {
        await discardSession(id)
        return
      }

      state.sessionId = id

      // shell 很快退出时，原生就绪通知可能晚于断开通知到达。
      const stopStatus = await ssh.onStatus(id, payload => {
        if (state.sessionId !== id) return
        if (
          state.status === 'disconnected' &&
          payload.status !== 'disconnected'
        )
          return

        state.status = payload.status

        if (payload.status === 'disconnected') {
          // 断线只更新顶栏状态与错误信息，不把客户端状态文案混进远端终端输出。
          state.error = payload.reason
            ? translateNativeMessage(payload.reason)
            : ''
        }
      })

      if (!isActive(currentOperation)) {
        stopStatus()
        await discardSession(id)
        return
      }

      unlisteners.push(stopStatus)

      // 输出通道随 openShell 一起交给后端，shell 启动瞬间的登录 banner 也能收到。
      // 断开或换会话后 sessionId 变了，迟到的输出直接丢弃。
      const pty = {
        term: options.terminalType || 'xterm-256color',
        cols: terminal.cols,
        rows: terminal.rows,
      }
      await ssh.openShell(id, pty, data => {
        if (state.sessionId !== id) return
        recordOutput(terminal, data)
        writeOutput(data)
      })

      if (!isActive(currentOperation)) {
        await discardSession(id)
        return
      }

      // 打开 PTY 的响应可能晚于退出事件；保留退出原因，也跳过启动命令。
      if (status.value === 'disconnected') return
      state.status = 'connected'
      // 只记录实际发给远端的初始网格，连接期间变化的尺寸需要重新同步。
      syncedSize = `${id}:${pty.cols}x${pty.rows}`
      resize()

      const startupCommand = options.startupCommand?.trim()
      if (startupCommand) await ssh.writeToShell(id, `${startupCommand}\r`)

      // 面板会在连接中隐藏输出层，等待 Vue 恢复可见后再聚焦输入。
      await nextTick()
      if (isActive(currentOperation) && status.value === 'connected')
        terminal.focus()
    } catch (err) {
      // 关闭标签/改配置导致的过期流程不应覆盖新连接的状态或打印伪错误。
      if (!isActive(currentOperation)) {
        if (id) await discardSession(id)
        return
      }

      state.status = 'disconnected'
      // Shown as a notice above the terminal. Writing it into xterm breaks CJK
      // glyphs, because the cell grid cannot match the fallback font's width.
      state.error = translateNativeMessage(ssh.errorMessage(err))

      // TCP 已连上但订阅、PTY 或启动命令失败时，后端会话已经登记进管理器；
      // 只清前端订阅会把它永久留在会话表里，所以这里也要主动断开。
      // 订阅可能已部分建立，清掉避免泄漏
      cleanup()

      if (id) await discardSession(id)

      throw err
    }
  }

  /**
   * 重新适配容器尺寸，并把新尺寸同步给远端。
   *
   * 防抖是因为拖拽窗口或面板会连续触发几十次，
   * 每次都往远端发 window_change 既浪费，也会让 vim/top 这类程序反复重绘闪烁。
   */
  // 本地 fit 用 rAF 合并到下一帧；远端同步单独防抖，并记住上次发送的尺寸
  let fitFrame = 0
  let syncedSize = ''

  // 容器尺寸变化：下一帧立即本地适配，再防抖把新尺寸同步给远端
  function resize(): void {
    cancelAnimationFrame(fitFrame)
    fitFrame = requestAnimationFrame(() => {
      fitFrame = 0
      if (fit()) syncRemoteSize()
    })
  }

  // 仅在 cols/rows 与上次发送不同时才通知远端
  const syncRemoteSize = useDebounceFn(() => {
    const terminal = term.value
    if (!terminal || state.status !== 'connected' || !state.sessionId) return
    const size = `${state.sessionId}:${terminal.cols}x${terminal.rows}`
    if (size === syncedSize) return
    syncedSize = size
    void ssh
      .resizeShell(state.sessionId, terminal.cols, terminal.rows)
      .catch(err => {
        if (syncedSize !== size) return
        syncedSize = ''
        console.warn('同步终端尺寸失败：', ssh.errorMessage(err))
      })
  }, 120)

  /** 将输入写入当前会话，重连后忽略旧会话迟到的写入错误。广播输入也走此路径。 */
  function writeRaw(data: string): void {
    const id = state.sessionId
    if (state.status !== 'connected' || !id) return
    void ssh.writeToShell(id, data).catch(err => {
      if (state.sessionId !== id || state.status !== 'connected') return
      state.status = 'disconnected'
      state.error = translateNativeMessage(ssh.errorMessage(err))
    })
  }

  /** 主动断开 */
  async function disconnect(): Promise<void> {
    operation += 1
    const id = state.sessionId

    cleanup()
    state.status = 'disconnected'
    state.inputLine = ''

    if (id) await discardSession(id)
  }

  function isActive(currentOperation: number): boolean {
    return !disposed && operation === currentOperation
  }

  async function discardSession(id: string): Promise<void> {
    await ssh
      .disconnect(id)
      .catch(err => console.warn('断开会话失败：', ssh.errorMessage(err)))
  }

  /** 取消所有事件订阅，重置会话 id */
  function cleanup(): void {
    for (const unlisten of unlisteners) unlisten()

    unlisteners = []
    state.sessionId = ''
  }

  /** 统一发送用户输入，并同步维护一份轻量的当前行镜像供补全使用。 */
  function sendInput(data: string): void {
    if (state.status !== 'connected' || !state.sessionId) return

    writeRaw(data)
    trackInput(data)
  }

  /** 同步当前行镜像；未知历史或光标操作后暂停补全直到提交/取消，终端自动报告不改变用户输入。 */
  function trackInput(data: string): void {
    // CPR、焦点与设备属性是 xterm 自动回复，不是 readline 编辑键。
    if (/^\x1b\[[\d;?>]*[RIOc]$/u.test(data)) return
    if (data === '\r' || data === '\n') {
      const submitted = state.inputReliable ? state.inputLine : ''
      state.inputLine = ''
      state.inputReliable = true
      submitHandler?.(submitted)
      return
    }
    if (data === '\x03') {
      state.inputLine = ''
      state.inputReliable = true
      return
    }
    if (data === '\x0c') return
    if (data === '\x15') {
      state.inputLine = ''
      return
    }
    if (data === '\x17') {
      if (state.inputReliable)
        state.inputLine = state.inputLine.replace(/\S+\s*$/, '')
      return
    }
    const replacement = data.match(/^([\x7f\b]+)([^\x00-\x1f\x7f]*)$/u)
    if (replacement) {
      if (state.inputReliable) {
        state.inputLine =
          [...state.inputLine].slice(0, -replacement[1]!.length).join('') +
          replacement[2]!
      }
      return
    }
    if ([...data].some(character => character < ' ' || character === '\x7f')) {
      // 原生 Tab、历史、光标移动或括号粘贴的结果无法仅根据按键推算，不能把之后的局部后缀当完整行。
      state.inputLine = ''
      state.inputReliable = false
      return
    }
    if (state.inputReliable) state.inputLine += data
  }

  function setInputInterceptor(handler?: InputInterceptor): void {
    inputInterceptor = handler
  }

  function setSubmitHandler(handler?: SubmitHandler): void {
    submitHandler = handler
  }

  // 组件卸载时必须清理：xterm 持有 DOM 引用，事件订阅握着 Tauri 侧的回调，
  // 漏掉任何一个都会在反复开关标签页时累积泄漏
  onBeforeUnmount(() => {
    stopSettingsWatch()
    cancelAnimationFrame(fitFrame)
    disposed = true
    void disconnect()
    term.value?.dispose()
  })

  return {
    term,
    route,
    sessionId,
    status,
    error,
    inputLine,
    inputReliable,
    mount,
    connect,
    disconnect,
    resize,
    sendInput,
    writeRaw,
    setInputInterceptor,
    setSubmitHandler,
  }
}
