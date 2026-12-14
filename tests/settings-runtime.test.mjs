import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { effectScope, nextTick } from 'vue'
import { dataModule, sourceLoader } from './helpers/source-module.mjs'

const defaults = sourceLoader()
const { DEFAULT_SETTINGS } = await defaults('src/types/settings.ts')

/** 每个窗口单独初始化设置，手动控制皮肤目录何时就绪。 */
async function fixture(t, theme) {
  const previous = globalThis.document
  const properties = new Map()
  globalThis.document = {
    documentElement: {
      classList: { toggle() {} },
      style: { setProperty: (name, value) => properties.set(name, value) },
    },
  }
  const scope = effectScope()
  t.after(() => {
    scope.stop()
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  })

  const initial = {
    ...DEFAULT_SETTINGS,
    uiFont: 'hanyi',
    skinTheme: theme,
    skinBase: theme,
    colorMode: 'dark',
  }
  const runtime = dataModule(`
    import { reactive } from ${JSON.stringify(import.meta.resolve('vue'))}
    export const settings = reactive(${JSON.stringify(initial)})
    export const useSettingsStore = () => ({ values: settings })
    export const loadSettings = () => settings
    export const skinRegistry = reactive({ loaded: false, version: 0 })
    let resolve
    const pending = new Promise(done => { resolve = done })
    export const loadSkinRegistry = () => pending
    export function finish() {
      skinRegistry.loaded = true
      skinRegistry.version++
      resolve()
    }
    export const applied = []
    export function applySkin({ skinTheme, colorMode }, options) {
      applied.push([skinTheme, colorMode, options?.animate ?? true])
    }
  `)
  const load = sourceLoader({
    '@/stores': dataModule('export const pinia = {}'),
    '@/stores/settings': runtime,
    '@/api/settings': runtime,
    '@/api/skin-preview': dataModule(
      'export const subscribeSkinPreview = () => () => {}'
    ),
    '@/utils/skin-registry': runtime,
    '@/utils/skin-runtime': runtime,
    '@/utils/window': dataModule('export const IS_TAURI = false'),
  })
  const { startSettingsRuntime } = await load('src/utils/settings-runtime.ts')
  const { uiFontFamily } = await load('src/utils/fonts.ts')
  return {
    ...(await import(runtime)),
    start: () => scope.run(() => startSettingsRuntime()),
    font: () => properties.get('--font-sans'),
    expectedFont: uiFontFamily(initial.uiFont),
  }
}

/** 以事件循环为界判断就绪状态，避免依赖机器速度或固定的毫秒数。 */
function readyThisTurn(ready) {
  return Promise.race([ready.then(() => true), setImmediate(false)])
}

test('暮光首屏等待皮肤目录，直接应用最新设置，后续切换保留动画', async t => {
  const f = await fixture(t, 'twilight')
  const ready = f.start()
  assert.ok(ready instanceof Promise)
  assert.equal(f.start(), ready)
  assert.equal(f.font(), f.expectedFont)
  assert.deepEqual(f.applied, [])

  f.settings.colorMode = 'light'
  await nextTick()
  assert.equal(await readyThisTurn(ready), false)
  assert.deepEqual(f.applied, [])
  f.finish()
  await ready
  assert.deepEqual(f.applied, [['twilight', 'light', false]])
  assert.equal(f.start(), ready)

  f.settings.colorMode = 'dark'
  await nextTick()
  assert.deepEqual(f.applied, [
    ['twilight', 'light', false],
    ['twilight', 'dark', true],
  ])
})

test('默认皮肤首屏不依赖异步目录扫描', async t => {
  const f = await fixture(t, 'default')
  const ready = f.start()
  assert.ok(ready instanceof Promise)
  assert.equal(await readyThisTurn(ready), true)
  assert.equal(f.skinRegistry.loaded, false)
  assert.deepEqual(
    f.applied.map(([theme]) => theme),
    ['default']
  )
  assert.equal(f.font(), f.expectedFont)
  f.finish()
  await nextTick()
})
