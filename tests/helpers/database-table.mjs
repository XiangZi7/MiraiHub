import assert from 'node:assert/strict'
import { createRenderer, h, markRaw, nextTick, reactive } from 'vue'
import { dataModule, sourceLoader } from './source-module.mjs'

globalThis.requestAnimationFrame ??= callback => setTimeout(callback, 0)
globalThis.cancelAnimationFrame ??= id => clearTimeout(id)
const vue = JSON.stringify(import.meta.resolve('vue'))
const clipboard = dataModule(
  'export const copied = []; export async function copyText(text) { copied.push(text) }'
)
export const { copied } = await import(clipboard)
const methods = [
  'tableDetail',
  'fetchRows',
  'previewMutations',
  'mutateRows',
  'countRows',
  'referencingKeys',
  'forkSession',
  'disconnect',
]
const api = dataModule(
  [
    'export const mock = { calls: {}, handlers: {} }',
    'export const errorMessage = error => error.message',
    ...methods.map(
      name => `export async function ${name}(...args) {
    mock.calls.${name}.push(args)
    return mock.handlers.${name}(...args)
  }`
    ),
  ].join('\n')
)
const columns = [
  { name: 'id', dataType: 'int', autoIncrement: true, nullable: false },
  { name: 'name', dataType: 'varchar(100)', nullable: true },
  { name: 'created_at', dataType: 'datetime', nullable: true },
]
const defaults = {
  tableDetail: (_id, schema, name) => ({
    schema,
    name,
    kind: 'table',
    columns,
    primaryKey: ['id'],
    indexes: [],
    foreignKeys: [],
  }),
  fetchRows: (_id, { offset, limit }) => ({
    columns,
    rows: [],
    offset,
    limit,
    hasMore: false,
    elapsedMs: 1,
  }),
  previewMutations: () => ['INSERT INTO items ...'],
  mutateRows: () => ({ affectedRows: 1 }),
  referencingKeys: () => [],
  countRows: () => 0,
  forkSession: () => ({ sessionId: 'export' }),
  disconnect: () => {},
}
/** 仅替换依赖原生 DOM 的输入和弹窗，保留 props、事件及复合插槽。 */
function host(definition) {
  return dataModule(`import { h } from ${vue}; export default ${definition}`)
}
const load = sourceLoader(
  {
    '@/api/database': api,
    '@/utils/clipboard': clipboard,
    '@/composables/useToast': dataModule(
      'export const toast = { error() {}, success() {}, warning() {}, info() {} }'
    ),
    '@/components/operations/CodeEditor.vue': host(`{
      props: ['modelValue', 'label', 'invalid', 'describedBy', 'disabled'],
      emits: ['update:modelValue'],
      setup(props, { emit, expose }) {
        let input
        expose({ focus: () => input?.focus() })
        return () => h('textarea', {
          ref: el => { input = el },
          'aria-label': props.label, 'aria-invalid': props.invalid,
          'aria-describedby': props.describedBy, disabled: props.disabled,
          value: props.modelValue, onInput: value => emit('update:modelValue', value),
        })
      },
    }`),
    '@/components/workspace/database/database-value-input.vue': host(`{
      props: ['modelValue', 'dataType'],
      emits: ['update:modelValue'],
      setup: (props, { emit }) => () => h('input', {
        'data-type': props.dataType, value: props.modelValue,
        onInput: value => emit('update:modelValue', value),
      }),
    }`),
    '@/components/workspace/database/DatabaseExportMenu.vue': host(`{
      props: ['data', 'loadAll', 'disabled', 'rowsAvailable'],
      setup: props => () => h('export-menu', {
        data: props.data, loadAll: props.loadAll,
        disabled: props.disabled, rowsAvailable: props.rowsAvailable,
      }),
    }`),
    '@/components/ui/AppConfirmDialog.vue': host(`{
      props: ['open'],
      setup: (props, { attrs, slots }) => () => props.open
        ? h('dialog', { ...attrs, type: 'confirm' }, slots.default?.()) : null,
    }`),
    '@/components/ui/AppSelect.vue': host(`{
      props: ['modelValue', 'label', 'options', 'disabled'],
      emits: ['update:modelValue'],
      setup: (props, { emit }) => () => h('select', {
        value: props.modelValue, 'aria-label': props.label, disabled: props.disabled,
        onChange: value => emit('update:modelValue', value),
      }),
    }`),
  },
  [
    'src/components/workspace/database/DatabaseTableView.vue',
    'src/components/workspace/database/DatabaseDataRow.vue',
    'src/components/workspace/database/DatabaseJsonCell.vue',
    'src/components/workspace/database/DatabaseValueViewer.vue',
    'src/components/workspace/database/database-page-jump.vue',
    'src/components/ui/AppButton.vue',
    'src/components/ui/IconButton.vue',
  ]
)
const { i18n } = await load('src/i18n/index.ts')
const { default: Table } = await load(
  'src/components/workspace/database/DatabaseTableView.vue'
)
export const { mock } = await import(api)

const node = (type, text = '') =>
  markRaw({
    type,
    text,
    props: {},
    children: [],
    parent: null,
    querySelector: () => null,
    focus() {
      this.focused = true
    },
    select() {
      this.selected = true
    },
    contains(target) {
      return !!target && all(this).includes(target)
    },
  })
const renderer = createRenderer({
  createElement: node,
  createText: text => node('#text', text),
  createComment: text => node('#comment', text),
  setText: (el, text) => {
    el.text = text
  },
  setElementText: (el, text) => {
    el.text = text
    el.children = []
  },
  patchProp: (el, key, _old, value) => {
    el.props[key] = value
  },
  parentNode: el => el.parent,
  // 插槽切换会删除 Fragment，宿主需返回真实兄弟节点并支持节点移动。
  nextSibling: el =>
    el.parent?.children[el.parent.children.indexOf(el) + 1] ?? null,
  insert(el, parent, anchor) {
    if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1)
    el.parent = parent
    const index = anchor ? parent.children.indexOf(anchor) : -1
    parent.children.splice(index < 0 ? parent.children.length : index, 0, el)
  },
  remove(el) {
    el.parent?.children.splice(el.parent.children.indexOf(el), 1)
    el.parent = null
  },
})
export const all = el => [el, ...el.children.flatMap(all)]
export const text = el => el.text + el.children.map(text).join('')
export const flush = async () => {
  for (let index = 0; index < 12; index++) await nextTick()
}

/** 挂载真实表浏览组件；每个场景独立记录请求，可控制原生边界的响应时机。 */
export async function mountTable(t, options = {}) {
  i18n.global.locale.value = 'zh-CN'
  const root = node('root')
  const calls = Object.fromEntries(methods.map(name => [name, []]))
  const handlers = { ...defaults, ...options.handlers }
  Object.assign(mock, { calls, handlers })
  const props = reactive({
    sessionId: 'demo',
    databaseKind: 'mysql',
    object: {
      schema: 'demo',
      name: 'items',
      kind: 'table',
      identity: 'demo.items',
    },
    ...options.props,
  })
  const app = renderer.createApp({ render: () => h(Table, { ...props }) })
  const errors = []
  app.config.errorHandler = error => errors.push(error)
  app.use(i18n).mount(root)
  let mounted = true
  /** 允许用例先关表再让旧请求结束，并在收尾时复查渲染错误。 */
  function unmount() {
    if (mounted) app.unmount()
    mounted = false
  }
  t.after(() => {
    try {
      unmount()
    } finally {
      assert.deepEqual(errors, [])
    }
  })
  await flush()
  const button = label =>
    all(root).find(
      el => el.type === 'button' && text(el).trim().startsWith(label)
    )
  return { root, button, props, calls, handlers, unmount }
}
