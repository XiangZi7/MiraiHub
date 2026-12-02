import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dataModule, sourceLoader } from './helpers/source-module.mjs'

globalThis.requestAnimationFrame = () => 0
globalThis.cancelAnimationFrame = () => {}

const nativeModule = dataModule(`
  export const native = { connected: [], closed: [], written: [], output: new Map(), status: new Map(), handlers: {} }
  export async function connect(config) {
    const id = 'ssh-' + (native.connected.length + 1)
    native.connected.push(id)
    await native.handlers.connect?.(id)
    return id
  }
  export async function disconnect(id) {
    native.closed.push(id)
    await native.handlers.close?.(id)
  }
  export async function onStatus(id, callback) {
    native.status.set(id, callback)
    return () => native.status.delete(id)
  }
  export async function openShell(id, options, callback) {
    native.output.set(id, callback)
    await native.handlers.openShell?.(options)
  }
  export async function writeToShell(id, data) {
    native.written.push({ id, data })
    await native.handlers.write?.(id, data)
  }
  export async function resizeShell(id, cols, rows) { await native.handlers.resize?.(id, cols, rows) }
  export const errorMessage = error => error.message
`)
const xtermModule = dataModule(`
  import { shallowRef } from ${JSON.stringify(import.meta.resolve('vue'))}
  export function useXterm() {
    const term = shallowRef()
    return {
      term, fit() { return true }, stopSettingsWatch() {},
      writeOutput(data) { term.value.write(data) }, resetOutput() {},
      open() {
        term.value = {
          cols: 80, rows: 24, screen: '', pending: [], focuses: 0,
          onResize() {}, onData() {}, reset() { this.screen = '' },
          write(data) { this.pending.push(typeof data === 'string' ? data : new TextDecoder().decode(data)) },
          writeln(data) { this.write(data + '\\r\\n') },
          flush() {
            for (const data of this.pending.splice(0)) {
              if (data === '\\x1bc') this.screen = ''
              else this.screen += data
            }
          },
          focus() { this.focuses++ }, dispose() {},
        }
        return term.value
      },
    }
  }
`)
const load = sourceLoader({
  vue: dataModule(`
    export * from ${JSON.stringify(import.meta.resolve('vue'))}
    export function onBeforeUnmount() {}
  `),
  '@vueuse/core': dataModule('export const useDebounceFn = fn => fn'),
  '@/api/ssh': nativeModule,
  '@/composables/useXterm': xtermModule,
  '@/i18n': dataModule('export const i18n = { global: { t: value => value } }'),
  '@/i18n/native': dataModule(
    'export const translateNativeMessage = value => value'
  ),
  '@/utils/terminal-recording': dataModule(
    'export function recordOutput() {}\nexport function recordResize() {}'
  ),
})
const { native } = await import(nativeModule)
const { useSshTerminal } = await load('src/composables/useSshTerminal.ts')
const config = {
  host: 'fixture.invalid',
  port: 22,
  username: 'test',
  auth: { type: 'agent' },
}

/** 为每个连接场景建立独立终端，原生边界可控制旧会话关闭的时机。 */
function fixture(t) {
  native.connected.length = 0
  native.closed.length = 0
  native.written.length = 0
  native.output.clear()
  native.status.clear()
  native.handlers = {}
  const api = useSshTerminal()
  api.mount({})
  t.after(async () => {
    native.handlers = {}
    await api.disconnect()
  })
  return api
}

for (const [label, reason, exitCode] of [
  ['远端关闭', '远端关闭连接', null],
  ['正常退出', null, 0],
  ['异常退出', '网络连接中断', 1],
]) {
  test(`SSH ${label}只更新断开状态和原因，不插入提示行或清空原输出`, async t => {
    const api = fixture(t)
    await api.connect(config)
    const id = api.sessionId.value
    const terminal = api.term.value
    // 远端程序自己输出的同名文案仍原样保留，仅禁止客户端追加状态文字。
    const output = 'root@server:~# \r\n程序原始输出：连接已断开\r\n'
    native.output.get(id)(new TextEncoder().encode(output))
    terminal.flush()
    assert.equal(terminal.screen, output)
    native.status.get(id)({ status: 'disconnected', reason, exitCode })
    terminal.flush()
    assert.equal(api.status.value, 'disconnected')
    assert.equal(api.error.value, reason ?? '')
    assert.equal(api.sessionId.value, id)
    assert.equal(terminal.screen, output)
    assert.deepEqual(terminal.pending, [])
    api.sendInput('ignored after disconnect')
    assert.deepEqual(native.written, [])
  })
}

test('重连立即清空旧屏，排队及迟到的旧输出不再混入新会话', async t => {
  const api = fixture(t)
  await api.connect(config)
  const oldId = api.sessionId.value
  const oldOutput = native.output.get(oldId)
  const oldStatus = native.status.get(oldId)
  const terminal = api.term.value
  oldOutput(new TextEncoder().encode('old prompt'))
  terminal.flush()
  assert.equal(terminal.screen, 'old prompt')
  oldOutput(new TextEncoder().encode('queued old output'))

  const closing = Promise.withResolvers()
  native.handlers.close = () => closing.promise
  const reconnecting = api.connect(config)
  assert.equal(api.status.value, 'connecting')
  assert.equal(api.sessionId.value, '')
  assert.equal(terminal.screen, '')
  oldOutput(new TextEncoder().encode('late old output'))
  oldStatus({
    status: 'disconnected',
    reason: 'old connection closed',
    exitCode: null,
  })
  terminal.flush()
  assert.equal(terminal.screen, '')
  assert.equal(api.status.value, 'connecting')

  closing.resolve()
  await reconnecting
  native.output.get(api.sessionId.value)(new TextEncoder().encode('new prompt'))
  terminal.flush()
  assert.equal(terminal.screen, 'new prompt')
  assert.equal(api.status.value, 'connected')
  assert.deepEqual(native.closed, [oldId])
})

test('等待旧连接关闭时取消重连，不会在关闭完成后重新发起连接', async t => {
  const api = fixture(t)
  await api.connect(config)
  const closing = Promise.withResolvers()
  native.handlers.close = () => closing.promise
  const reconnecting = api.connect(config)
  await api.disconnect()
  closing.resolve()
  await reconnecting
  assert.equal(api.status.value, 'disconnected')
  assert.equal(api.sessionId.value, '')
  assert.equal(native.connected.length, 1)
})

test('重叠的连接请求只保留最新会话，旧请求迟到时只回收自己的连接', async t => {
  const api = fixture(t)
  const first = Promise.withResolvers()
  native.handlers.connect = id => (id === 'ssh-1' ? first.promise : undefined)
  const earlier = api.connect(config)
  await api.connect(config)
  const latestId = api.sessionId.value
  native.output.get(latestId)(new TextEncoder().encode('latest prompt'))
  api.term.value.flush()
  first.resolve()
  await earlier
  assert.equal(api.sessionId.value, latestId)
  assert.equal(api.status.value, 'connected')
  assert.equal(api.term.value.screen, 'latest prompt')
  assert.deepEqual(native.closed, ['ssh-1'])
})

test('打开远端 PTY 期间网格变化时，连接后重新同步列数和行数', async t => {
  const api = fixture(t)
  const frame = t.mock.method(globalThis, 'requestAnimationFrame', () => 1)
  const resize = t.mock.fn()
  native.handlers.resize = resize
  native.handlers.openShell = options => {
    assert.equal(options.cols, 80)
    assert.equal(options.rows, 24)
    Object.assign(api.term.value, { cols: 120, rows: 32 })
  }

  await api.connect(config)
  frame.mock.calls.at(-1).arguments[0]()
  assert.deepEqual(resize.mock.calls[0]?.arguments, [
    api.sessionId.value,
    120,
    32,
  ])
})

test('PTY 打开期间远端已退出，迟到的就绪通知不会恢复连接或执行启动命令', async t => {
  const api = fixture(t)
  native.handlers.openShell = () => {
    const notify = native.status.get(api.sessionId.value)
    notify({ status: 'disconnected', reason: '会话已结束', exitCode: 1 })
    notify({ status: 'connected' })
  }

  await api.connect(config, { startupCommand: 'pwd' })
  assert.equal(api.status.value, 'disconnected')
  assert.equal(api.error.value, '会话已结束')
  assert.equal(api.term.value.focuses, 0)
  assert.deepEqual(native.written, [])
})

test('旧会话调整窗口失败后，新会话只同步发生变化的网格', async t => {
  const api = fixture(t)
  const frame = t.mock.method(globalThis, 'requestAnimationFrame', () => 1)
  const pending = Promise.withResolvers()
  const resize = t.mock.fn(() => pending.promise)
  native.handlers.resize = resize
  await api.connect(config)
  api.term.value.cols = 100
  api.resize()
  frame.mock.calls.at(-1).arguments[0]()
  assert.deepEqual(resize.mock.calls[0].arguments, [
    api.sessionId.value,
    100,
    24,
  ])

  await api.connect(config)
  pending.reject(new Error('旧会话已关闭'))
  await new Promise(resolve => setImmediate(resolve))
  frame.mock.calls.at(-1).arguments[0]()
  assert.equal(resize.mock.callCount(), 1)

  resize.mock.mockImplementation(() => {})
  api.term.value.cols = 110
  api.resize()
  frame.mock.calls.at(-1).arguments[0]()
  assert.deepEqual(resize.mock.calls[1].arguments, [
    api.sessionId.value,
    110,
    24,
  ])
})

for (const method of ['sendInput', 'writeRaw']) {
  test(`重连后忽略旧会话的 ${method} 写入错误，当前会话失败仍提示`, async t => {
    const api = fixture(t)
    await api.connect(config)
    const pending = Promise.withResolvers()
    native.handlers.write = () => pending.promise
    api[method]('a')
    await api.connect(config)
    pending.reject(new Error('旧会话已关闭'))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(api.status.value, 'connected')
    assert.equal(api.error.value, '')

    native.handlers.write = () => Promise.reject(new Error('当前会话写入失败'))
    api[method]('b')
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(native.written.at(-1), {
      id: api.sessionId.value,
      data: 'b',
    })
    assert.equal(api.status.value, 'disconnected')
    assert.equal(api.error.value, '当前会话写入失败')
  })
}

test('补全纠正路径大小写时，合并的退格与替换文本保持输入镜像和提交命令一致', async t => {
  const api = fixture(t)
  await api.connect(config)
  const submitted = []
  api.setSubmitHandler(line => submitted.push(line))
  api.sendInput('cd miraitv')
  const replacement = '\x7f'.repeat(7) + 'miraiTV/'
  api.sendInput(replacement)
  assert.equal(api.inputLine.value, 'cd miraiTV/')
  assert.equal(native.written.at(-1).data, replacement)
  api.sendInput('\r')
  assert.deepEqual(submitted, ['cd miraiTV/'])
  assert.equal(api.inputLine.value, '')
})

test('历史、光标和原生 Tab 后暂停客户端补全，后续字符不能被误认成完整命令', async t => {
  const api = fixture(t)
  await api.connect(config)
  for (const editing of ['\x1b[A', '\x1b[D', '\x01', '\t']) {
    api.sendInput('cd initial')
    api.sendInput(editing)
    assert.equal(api.inputReliable.value, false)
    api.sendInput('partial')
    assert.equal(api.inputLine.value, '')
    api.sendInput('\r')
    assert.equal(api.inputReliable.value, true)
    api.sendInput('ls')
    assert.equal(api.inputLine.value, 'ls')
    api.sendInput('\x03')
  }
})

test('终端自动光标/焦点/设备报告不清空输入，Ctrl+L 与退格保留可靠镜像', async t => {
  const api = fixture(t)
  await api.connect(config)
  api.sendInput('cd /var/logs')
  for (const report of [
    '\x1b[1;2R',
    '\x1b[I',
    '\x1b[O',
    '\x1b[?1;2c',
    '\x0c',
  ]) {
    api.sendInput(report)
    assert.equal(api.inputLine.value, 'cd /var/logs')
    assert.equal(api.inputReliable.value, true)
  }
  api.sendInput('\x7f')
  assert.equal(api.inputLine.value, 'cd /var/log')
  api.sendInput('\x15')
  assert.equal(api.inputLine.value, '')
  api.sendInput('new line')
  api.sendInput('\x17')
  assert.equal(api.inputLine.value, 'new ')
})

test('带引号路径的整体补全替换不损坏前面的命令，重连恢复可靠输入', async t => {
  const api = fixture(t)
  await api.connect(config)
  api.sendInput('cd "/srv/My F')
  const replacement = '\x7f'.repeat('"/srv/My F'.length) + "'/srv/My Folder/'"
  api.sendInput(replacement)
  assert.equal(api.inputLine.value, "cd '/srv/My Folder/'")
  api.sendInput('\x1b[A')
  await api.connect(config)
  assert.equal(api.inputLine.value, '')
  assert.equal(api.inputReliable.value, true)
})
