import assert from 'node:assert/strict'
import { test } from 'node:test'
import { effectScope, shallowRef } from 'vue'
import { dataModule, sourceLoader } from './helpers/source-module.mjs'

const load = sourceLoader({
  '@/utils/color': dataModule('export const parseColor = n => [n, 0, 0]'),
})
const { useTerminalColors } = await load('src/composables/useTerminalColors.ts')

/** 模拟输出、动画帧与可见性，统计实际扫描和目录请求，不启动终端会话。 */
function fixture(t, observe = true) {
  const scope = effectScope()
  t.after(() => scope.stop())
  const frames = new Map()
  const events = new Map()
  const markers = new Set()
  const colors = []
  const lines = ['user@host:/demo$ ls', 'data']
  const stats = { scans: 0, requests: 0, disconnected: false }
  let notify
  let next = 0
  const doc = Object.assign(new EventTarget(), {
    documentElement: { dataset: { skinLayout: 'twilight' } },
    hidden: false,
  })
  class Observer {
    constructor(callback) {
      notify = visible => callback([{ isIntersecting: visible }])
    }
    observe() {}
    disconnect() {
      stats.disconnected = true
    }
  }
  for (const [key, value] of Object.entries({
    document: doc,
    requestAnimationFrame: fn => (frames.set(++next, fn), next),
    cancelAnimationFrame: id => frames.delete(id),
    IntersectionObserver: observe ? Observer : undefined,
  })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key)
    globalThis[key] = value
    t.after(() => {
      if (old) Object.defineProperty(globalThis, key, old)
      else delete globalThis[key]
    })
  }
  const on = name => fn => {
    events.set(name, fn)
    return { dispose: () => events.delete(name) }
  }
  const buffer = {
    type: 'normal',
    baseY: 0,
    viewportY: 0,
    cursorY: 1,
    length: 2,
    getLine(row) {
      stats.scans++
      const text = lines[row]
      return {
        length: text.length,
        translateToString: () => text,
        getCell: () => ({
          getWidth: () => 1,
          getChars: () => 'a',
          isFgDefault: () => true,
        }),
      }
    },
  }
  const terminal = {
    element: {},
    options: { theme: { green: 1, blue: 2 } },
    rows: 2,
    buffer: { active: buffer, normal: buffer, onBufferChange: on('buffer') },
    onWriteParsed: on('write'),
    onResize: on('resize'),
    onScroll: on('scroll'),
    onRender: on('render'),
    registerMarker(offset) {
      const marker = { line: offset + 1, dispose: () => markers.delete(marker) }
      markers.add(marker)
      return marker
    },
    registerDecoration: item => colors.push(item.foregroundColor),
  }
  scope.run(() =>
    useTerminalColors(shallowRef(terminal), shallowRef('demo'), async () => {
      stats.requests++
      return [{ name: 'data', kind: 'directory' }]
    })
  )
  function flush() {
    assert.equal(frames.size, 1)
    const [fn] = frames.values()
    frames.clear()
    fn()
  }
  return {
    scope,
    frames,
    events,
    markers,
    colors,
    stats,
    notify,
    doc,
    terminal,
    flush,
  }
}

test('隐藏终端暂停补色，恢复后按最新主题合并刷新，并清理监听及标记', async t => {
  const f = fixture(t)
  f.notify(false)
  for (const fn of f.events.values()) fn()
  assert.equal(f.frames.size, 0)
  assert.equal(f.stats.scans, 0)
  assert.equal(f.stats.requests, 0)
  f.notify(true)
  f.events.get('write')()
  f.flush()
  assert.equal(f.stats.requests, 1)
  assert.equal(f.markers.size, 1)
  f.events.get('scroll')()
  f.notify(false)
  await Promise.resolve()
  f.terminal.options.theme = { green: 3, blue: 4 }
  f.events.get('render')()
  assert.equal(f.frames.size, 0)
  assert.equal(f.markers.size, 1)
  f.notify(true)
  f.flush()
  assert.deepEqual(f.colors.slice(-3), ['#030000', '#040000', '#040000'])
  assert.equal(f.markers.size, 2)
  f.events.get('resize')()
  f.scope.stop()
  f.notify(true)
  assert.equal(f.stats.disconnected, true)
  assert.equal(f.frames.size + f.events.size + f.markers.size, 0)
})

test('缺少 IntersectionObserver 时仍按窗口可见性暂停和恢复', t => {
  const f = fixture(t, false)
  f.doc.hidden = true
  f.doc.dispatchEvent(new Event('visibilitychange'))
  f.events.get('write')()
  assert.equal(f.frames.size, 0)
  f.doc.hidden = false
  f.doc.dispatchEvent(new Event('visibilitychange'))
  f.flush()
  assert.equal(f.stats.scans, 2)
})
