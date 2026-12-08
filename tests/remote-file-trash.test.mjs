import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRenderer, h, markRaw, nextTick, reactive } from 'vue'
import { dataModule, sourceLoader } from './helpers/source-module.mjs'

const component = 'src/components/workspace/remote-file-trash-dialog.vue'
const vue = JSON.stringify(import.meta.resolve('vue'))
const stub = (tag, footer = false) =>
  dataModule(`
  import { h } from ${vue}
  export default { inheritAttrs: false, setup(_props, { attrs, slots }) {
    return () => h('${tag}', attrs, [...(slots.default?.() ?? []), ${footer ? '...(slots.footer?.() ?? [])' : ''}])
  } }
`)
const load = sourceLoader(
  {
    'vue-i18n': dataModule(String.raw`
    export const useI18n = () => ({ t: (key, values = {}) => key.replace(/\{(\w+)\}/g, (_match, field) => values[field] ?? field) })
  `),
    '@/api/ssh': dataModule(`
    export const listTrash = (...args) => globalThis.trashFixture.list(...args)
    export const restoreTrash = (...args) => globalThis.trashFixture.restore(...args)
    export const isAppError = error => typeof error?.kind === 'string'
    export const errorMessage = error => error.message
  `),
    '@/i18n/native': dataModule(
      'export const translateNativeMessage = value => value'
    ),
    '@/utils/time': dataModule(
      'export const formatDateTime = value => `date ${value}`'
    ),
    '@/composables/useToast': dataModule(`
    export const toast = {
      success: message => globalThis.trashFixture.successes.push(message),
      error: message => globalThis.trashFixture.failures.push(message),
    }
  `),
    '@/components/ui/AppDialog.vue': stub('dialog-stub', true),
    '@/components/ui/AppButton.vue': stub('button'),
    '@/components/ui/AppCheckbox.vue': stub('checkbox-stub'),
    '@/components/ui/AppEmptyState.vue': stub('empty-stub'),
    '@/components/ui/AppInput.vue': stub('input'),
    '@/components/ui/AppSwitch.vue': stub('switch-stub'),
    '@/components/ui/IconButton.vue': stub('button'),
  },
  [component]
)
const { default: TrashDialog } = await load(component)

const descendants = node => [node, ...node.children.flatMap(descendants)]
const text = node => node.text + node.children.map(text).join('')
const entry = (id, trashedAt) => ({
  id,
  name: `${id}.txt`,
  kind: 'file',
  originalPath: `/srv/${id}.txt`,
  trashedAt,
})
const flush = async () => {
  for (let count = 0; count < 8; count++) await nextTick()
}

/** 使用真实模板与 Vue 状态，边界替换为可控制的 SSH 请求和基础控件。 */
function fixture(t, options = {}) {
  const props = reactive({
    sessionId: 'first',
    enabled: false,
    trashDirectory: '',
  })
  const successes = []
  const failures = []
  const restored = []
  const configured = []
  globalThis.trashFixture = {
    successes,
    failures,
    list: async () => [],
    ...options,
  }
  const node = tag =>
    markRaw({ tag, text: '', children: [], props: {}, parent: null })
  const root = node('root')
  const detach = child => {
    if (child.parent)
      child.parent.children.splice(child.parent.children.indexOf(child), 1)
  }
  const renderer = createRenderer({
    createElement: node,
    createComment: () => node('comment'),
    createText: value => Object.assign(node('text'), { text: value }),
    insert(child, parent, anchor) {
      detach(child)
      child.parent = parent
      const position = anchor ? parent.children.indexOf(anchor) : -1
      parent.children.splice(
        position < 0 ? parent.children.length : position,
        0,
        child
      )
    },
    remove(child) {
      detach(child)
      child.parent = null
    },
    patchProp(child, key, _before, value) {
      child.props[key] = value
    },
    parentNode: child => child.parent,
    nextSibling: child =>
      child.parent?.children[child.parent.children.indexOf(child) + 1] ?? null,
    setText(child, value) {
      child.text = value
    },
    setElementText(child, value) {
      child.text = value
      child.children = []
    },
  })
  const app = renderer.createApp({
    render: () =>
      h(TrashDialog, {
        ...props,
        onRestored: payload => restored.push(payload),
        onConfigure: ({ enabled, directory }) => {
          configured.push({ enabled, directory })
          props.enabled = enabled
          props.trashDirectory = directory
        },
      }),
  })
  app.mount(root)
  t.after(() => {
    app.unmount()
    delete globalThis.trashFixture
  })
  return {
    props,
    root,
    restored,
    configured,
    successes,
    failures,
    find: where => descendants(root).find(where),
  }
}

test('回收站批量恢复保留冲突项并通知已经恢复的路径', async t => {
  const first = entry('alpha', 20)
  const second = entry('beta', 10)
  const calls = []
  const pending = Promise.withResolvers()
  const view = fixture(t, {
    list: async () => [second, first],
    async restore(sessionId, id, directory) {
      calls.push([sessionId, id, directory])
      if (id === 'alpha') return pending.promise
      if (calls.length === 2) throw { kind: 'conflict', message: 'occupied' }
      return second.originalPath
    },
  })
  await flush()
  assert.match(
    text(view.root),
    /alpha\.txt.*\/srv\/alpha\.txt.*date 20.*beta\.txt/s
  )
  view
    .find(node => node.props.label === '全选')
    .props['onUpdate:modelValue'](true)
  await flush()
  view
    .find(node => node.tag === 'button' && text(node).trim() === '恢复所选')
    .props.onClick()
  await flush()
  assert.deepEqual(
    calls.map(call => call[1]),
    ['alpha']
  )
  assert.match(text(view.root), /正在恢复 0 \/ 2 项/)
  pending.resolve(first.originalPath)
  await flush()
  assert.deepEqual(calls, [
    ['first', 'alpha', ''],
    ['first', 'beta', ''],
  ])
  assert.deepEqual(view.restored, [
    { sessionId: 'first', paths: ['/srv/alpha.txt'] },
  ])
  assert.equal(view.failures.length, 0)
  assert.doesNotMatch(text(view.root), /alpha\.txt/)
  assert.match(text(view.root), /beta\.txt.*原位置已有同名项目/s)
  view.find(node => node.props.title === '恢复 beta.txt').props.onClick()
  await flush()
  assert.deepEqual(view.restored.at(-1), {
    sessionId: 'first',
    paths: ['/srv/beta.txt'],
  })
})

test('自定义回收站只保存有效绝对路径，保存后读取新位置', async t => {
  const requested = []
  const view = fixture(t, {
    async list(...args) {
      requested.push(args)
      return []
    },
  })
  await flush()
  view
    .find(node => node.tag === 'button' && text(node).includes('回收站设置'))
    .props.onClick()
  await flush()
  const form = () => view.find(node => node.tag === 'form')
  const input = () => view.find(node => node.tag === 'input')
  view
    .find(node => node.tag === 'switch-stub')
    .props['onUpdate:modelValue'](true)
  input().props['onUpdate:modelValue']('relative/path')
  await flush()
  assert.equal(input().props['aria-invalid'], true)
  form().props.onSubmit({ preventDefault() {} })
  assert.equal(view.configured.length, 0)
  input().props['onUpdate:modelValue'](' /mnt/.trash ')
  await flush()
  form().props.onSubmit({ preventDefault() {} })
  await flush()
  assert.deepEqual(view.configured, [
    { enabled: true, directory: '/mnt/.trash' },
  ])
  assert.deepEqual(requested, [
    ['first', ''],
    ['first', '/mnt/.trash'],
  ])
})

test('切换连接时忽略旧回收站迟到的列表', async t => {
  const pending = Promise.withResolvers()
  const view = fixture(t, {
    list: session =>
      session === 'first'
        ? pending.promise
        : Promise.resolve([entry('next', 1)]),
  })
  view.props.sessionId = 'second'
  await flush()
  pending.resolve([entry('stale', 99)])
  await flush()
  assert.match(text(view.root), /next\.txt/)
  assert.doesNotMatch(text(view.root), /stale\.txt/)
})
