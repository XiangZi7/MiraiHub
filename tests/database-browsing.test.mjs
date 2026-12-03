import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRenderer, h, markRaw, nextTick, shallowRef } from 'vue'
import { createPinia } from 'pinia'
import { sourceLoader, dataModule } from './helpers/source-module.mjs'

// 对象树展开过渡依赖动画帧，测试环境用定时器模拟。
globalThis.requestAnimationFrame ??= callback => setTimeout(callback, 0)
globalThis.cancelAnimationFrame ??= id => clearTimeout(id)

const api = dataModule(`
  export const mock = { calls: [], handlers: {} }
  const call = async (name, args) => {
    mock.calls.push([name, ...args]); return mock.handlers[name]?.(...args)
  }
  export const connect = (...args) => call('connect', args)
  export const disconnect = (...args) => call('disconnect', args)
  export const listDatabases = (...args) => call('listDatabases', args)
  export const listObjects = (...args) => call('listObjects', args)
  export const useDatabase = (...args) => call('useDatabase', args)
  export const execute = (...args) => call('execute', args)
  export const completionColumns = (...args) => call('completionColumns', args)
  export const ping = (...args) => call('ping', args)
  export const errorMessage = error => error.message ?? String(error)
  export const isAppError = () => false
`)
const load = sourceLoader(
  {
    '@/api/database': api,
    '@/composables/useToast': dataModule(
      'export const toast = { error(){}, warning(){}, success(){} }'
    ),
    '@/components/ui/AppIcon.vue': dataModule(`
      import { h } from ${JSON.stringify(import.meta.resolve('vue'))}
      export default { props:['name'], setup: props => () => h('i', { 'data-icon':props.name }) }
    `),
    '@/components/ui/AppContextMenu.vue': dataModule(`
      import { h } from ${JSON.stringify(import.meta.resolve('vue'))}
      export default { props:['open','items'], emits:['select'], setup: (props, { emit }) => () =>
        props.open ? h('menu', props.items.map(item => h('button', {
          'data-action': item.id, disabled: item.disabled, onClick: () => emit('select', item.id)
        }, item.label))) : null }
    `),
    '@/components/ui/SearchField.vue': dataModule(`
      import { h, shallowRef } from ${JSON.stringify(import.meta.resolve('vue'))}
      export default { props:['modelValue'], emits:['update:modelValue'], setup(props, {emit, expose}) {
        const input = shallowRef()
        expose({ focus: () => input.value.focus() })
        return () => h('input', {ref:input, 'data-tree-search':true, value:props.modelValue,
          onInput:value=>emit('update:modelValue',value)})
      }}
    `),
    '@/components/workspace/database/DatabaseTableView.vue': dataModule(`
      import { h } from ${JSON.stringify(import.meta.resolve('vue'))}
      import { mock } from ${JSON.stringify(api)}
      export default { props:['object'], setup(props) {
        mock.mounts = (mock.mounts ?? 0) + 1
        const marker = mock.mounts
        return () => h('div', { 'data-table-marker': marker }, props.object.name)
      } }
    `),
    '@/components/workspace/database/DatabaseQueryPane.vue': dataModule(`
      import { h } from ${JSON.stringify(import.meta.resolve('vue'))}
      export default { props:['modelValue','databaseName','execution'], emits:['update:modelValue','run'], setup(props,{emit,expose}) {
        expose({ runnableSql: () => props.modelValue })
        return () => h('div', { 'data-query-db':props.databaseName }, [
          h('textarea', { value:props.modelValue, onInput:value=>emit('update:modelValue',value) }),
          h('button', { onClick:()=>emit('run') }, 'Run fixture'),
          h('output', props.execution?.statements[0]?.rows[0]?.[0] ?? '')
        ])
      } }
    `),
    '@/components/workspace/database/DatabaseTransferDialog.vue': dataModule(`
      import { h } from ${JSON.stringify(import.meta.resolve('vue'))}
      export default { props:['open','mode'], setup: props => () =>
        props.open ? h('dialog', { 'data-transfer-mode': props.mode }) : null }
    `),
    '@/components/agent/AiAgentPanel.vue': dataModule(`
      import { h } from ${JSON.stringify(import.meta.resolve('vue'))}
      export default { props:['target'], emits:['applySql'], setup:(props,{emit})=>()=>h('button',{
        'data-apply-agent-sql':true,onClick:()=>emit('applySql','SELECT generated FROM users;',props.target)
      },'Apply AI SQL fixture') }
    `),
    '@/components/ui/AppSidePane.vue': dataModule(`
      export default { props:['open','width'], setup:(_props,{slots})=>()=>slots.default?.() }
    `),
  },
  [
    'src/components/workspace/DatabaseView.vue',
    'src/components/workspace/database/DatabaseTabWorkspace.vue',
    'src/components/ui/SplitPaneGroup.vue',
    'src/components/ui/TabBar.vue',
    'src/components/ui/IconButton.vue',
    'src/components/workspace/database/DatabaseObjectTree.vue',
    'src/components/workspace/database/DatabaseObjectCategory.vue',
    'src/components/workspace/database/DatabaseTreeCollapse.vue',
    'src/components/workspace/database/DatabaseTableOverview.vue',
    'src/components/ui/AppDataTable.vue',
    'src/components/workspace/database/DatabaseConnectingSkeleton.vue',
    'src/components/workspace/database/DatabaseConnectionState.vue',
    'src/components/workspace/database/DatabaseStatusBar.vue',
    'src/components/ui/AppButton.vue',
  ]
)
const { mock } = await import(api)
const { i18n } = await load('src/i18n/index.ts')
const { default: DatabaseView } = await load(
  'src/components/workspace/DatabaseView.vue'
)
i18n.global.locale.value = 'zh-CN'
const { provideDatabaseWorkspaceTabs } = await load(
  'src/composables/useDatabaseWorkspaceTabs.ts'
)

const node = (type, text = '') =>
  markRaw({
    type,
    text,
    style: {},
    props: {},
    children: [],
    parent: null,
    focus() {
      this.focused = true
    },
  })
const body = node('body')
const renderer = createRenderer({
  querySelector: selector => (selector === 'body' ? body : null),
  createElement: type => node(type),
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
  nextSibling: el =>
    el.parent?.children[el.parent.children.indexOf(el) + 1] ?? null,
  insert(el, parent, anchor) {
    if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1)
    el.parent = parent
    const index = anchor ? parent.children.indexOf(anchor) : -1
    parent.children.splice(index < 0 ? parent.children.length : index, 0, el)
  },
  remove(el) {
    if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1)
  },
})
const all = el => [el, ...el.children.flatMap(all)]
const textOf = el =>
  (el.type === '#comment' ? '' : el.text) + el.children.map(textOf).join('')
const flush = async () => {
  for (let i = 0; i < 25; i++) await nextTick()
}
/** 从收起的工具栏打开对象搜索，返回已获得焦点的输入框。 */
async function openTreeSearch(tree) {
  const trigger = all(tree).find(
    el => el.props.title === '搜索查询、表、视图或存储过程'
  )
  assert.equal(trigger.props['aria-expanded'], false)
  assert.ok(!all(tree).some(el => el.props['data-tree-search']))
  trigger.props.onClick({ stopPropagation() {} })
  await flush()
  const field = all(tree).find(el => el.props['data-tree-search'])
  assert.ok(field.focused)
  return field
}
const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
const session = database => ({
  sessionId: 'db-browse',
  database,
  endpoint: 'fixture.invalid:3306',
  serverVersion: '8',
})
const object = (schema, name = `${schema}_table`) => ({
  schema,
  name,
  kind: 'table',
  identity: '',
  comment: '',
  rowEstimate: null,
})

async function fixture(
  t,
  {
    database = '',
    kind = 'mysql',
    handlers = {},
    savedQueries = [],
    queryWorkspace = null,
    secondConnection = false,
  } = {}
) {
  const originalWindow = globalThis.window
  const originalStorage = globalThis.localStorage
  globalThis.window = new EventTarget()
  const storage = new Map()
  storage.set(
    'miraihub.database-saved-queries.v1',
    JSON.stringify(savedQueries)
  )
  if (queryWorkspace)
    storage.set(
      'miraihub.database-query-workspace.v1:browse-test',
      JSON.stringify(queryWorkspace)
    )
  globalThis.localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: key => storage.delete(key),
  }
  mock.calls = []
  mock.mounts = 0
  mock.handlers = {
    connect: async () => session(database),
    listDatabases: async () => ['alpha', 'beta'],
    useDatabase: async (_id, name) => session(name),
    listObjects: async () => [object('alpha'), object('beta')],
    execute: async (_id, sql) => ({
      statements: [
        {
          columns: [{ name: 'value', dataType: 'text' }],
          rows: [[sql]],
          error: null,
        },
      ],
      elapsedMs: 1,
      cancelled: false,
    }),
    completionColumns: async () => [],
    ...handlers,
  }
  const root = node('root')
  const errors = []
  let mainTabs
  const active = shallowRef(true)
  const connection = {
    id: 'browse-test',
    kind,
    name: 'Fixture connection',
    host: 'fixture.invalid',
    port: 3306,
    username: 'fixture',
    settings: { database, password: '', ssl: false },
    tags: [],
    tagColor: 'green',
    group: '',
    createdAt: 1,
    updatedAt: 1,
  }
  const app = renderer.createApp({
    setup() {
      mainTabs = provideDatabaseWorkspaceTabs()
      return () =>
        h('main', [
          h(DatabaseView, {
            connection,
            active: active.value,
          }),
          secondConnection
            ? h(DatabaseView, {
                connection: {
                  ...connection,
                  id: 'browse-second',
                  host: 'second.invalid',
                },
                active: !active.value,
              })
            : null,
        ])
    },
  })
  app.config.errorHandler = error => errors.push(error)
  app.use(createPinia()).use(i18n).mount(root)
  t.after(() => {
    app.unmount()
    if (originalWindow === undefined) delete globalThis.window
    else globalThis.window = originalWindow
    if (originalStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = originalStorage
    assert.deepEqual(errors, [])
  })
  await flush()
  return {
    root,
    active,
    mainTabs: (id = 'browse-test') => mainTabs.get(id),
    overview: (index = 0) =>
      all(root).filter(el => el.props['aria-label'] === '当前数据库的表')[
        index
      ],
    tree: (index = 0) =>
      all(root).filter(
        el => el.type === 'nav' && el.props['aria-label'] === '数据库对象'
      )[index],
    async select(name, index = 0) {
      const tree = all(root).filter(
        el => el.type === 'nav' && el.props['aria-label'] === '数据库对象'
      )[index]
      const button = all(tree).find(
        el =>
          el.type === 'button' &&
          el.props['aria-expanded'] !== undefined &&
          textOf(el) === name
      )
      assert.ok(button, `Schema button ${name} must be visible`)
      button.props.onClick({ stopPropagation() {} })
      await flush()
    },
  }
}

test('MySQL initially shows no tables or metadata requests, including configured databases', async t => {
  for (const database of ['', 'alpha']) {
    await t.test(database || 'no default database', async t => {
      const view = await fixture(t, { database })
      assert.equal(textOf(view.overview()), '')
      assert.equal(
        mock.calls.some(
          ([name]) => name === 'listObjects' || name === 'completionColumns'
        ),
        false
      )
      await view.select('alpha')
      assert.match(textOf(view.overview()), /alpha_table/)
      assert.doesNotMatch(textOf(view.overview()), /beta_table/)
      assert.equal(
        mock.calls.filter(([name]) => name === 'listObjects').length,
        1
      )
      assert.equal(
        mock.calls.filter(([name]) => name === 'useDatabase').length,
        database ? 0 : 1
      )
    })
  }
})

test('连接中不重复显示底栏，连接后仅保留库名和版本且不再探测延迟', async t => {
  const connected = deferred()
  const view = await fixture(t, {
    handlers: { connect: () => connected.promise, ping: async () => 318 },
  })
  const statusBars = () =>
    all(view.root).filter(el => el.props['aria-label'] === '数据库状态栏')
  assert.equal(statusBars().length, 0)
  assert.ok(
    all(view.root).some(el => el.type === 'button' && textOf(el) === '取消')
  )
  assert.match(textOf(view.root), /正在连接 Fixture connection/)
  connected.resolve({
    ...session('alpha'),
    serverVersion: '5.7.44-txsql-log',
    environment: 'development',
  })
  await flush()
  assert.equal(statusBars().length, 1)
  const status = textOf(statusBars()[0])
  assert.match(status, /alpha/)
  assert.match(status, /5\.7\.44-txsql-log/)
  assert.doesNotMatch(status, /Fixture connection|开发环境|318 ms/)
  assert.equal(
    mock.calls.some(([name]) => name === 'ping'),
    false
  )
  assert.equal(
    all(view.root).some(el => el.type === 'button' && textOf(el) === '取消'),
    false
  )
})

test('打开数据库保留恢复的 SQL 草稿，但不自动弹出查询编辑页', async t => {
  const view = await fixture(t, {
    queryWorkspace: {
      activeId: 'draft',
      tabs: [
        {
          id: 'draft',
          label: 'SQL draft',
          sql: 'SELECT 1;',
          database: 'alpha',
          savedQueryId: null,
        },
      ],
    },
  })
  assert.equal(view.mainTabs().tabs().length, 1)
  assert.equal(view.mainTabs().activeId(), '')
  const shown = element =>
    !element || (element.style.display !== 'none' && shown(element.parent))
  assert.equal(
    all(view.root).some(el => el.type === 'textarea' && shown(el)),
    false
  )
  view.mainTabs().select('draft')
  await flush()
  assert.equal(
    all(view.root).find(el => el.type === 'textarea').props.value,
    'SELECT 1;'
  )
  assert.ok(shown(all(view.root).find(el => el.type === 'textarea')))
})

test('unloaded databases spin their collapsed arrow and expand only after metadata arrives', async t => {
  const connected = deferred(),
    objects = deferred()
  const view = await fixture(t, {
    handlers: {
      connect: () => connected.promise,
      listObjects: () => objects.promise,
    },
  })
  assert.ok(
    all(view.root).some(
      el =>
        el.props.role === 'status' &&
        el.props['aria-label'] === '正在连接数据库…'
    )
  )
  assert.doesNotMatch(textOf(view.root), /Connecting|正在连接数据库/)
  // 连接中只有底栏一处转圈，并点名连接目标
  assert.match(textOf(view.root), /正在连接 Fixture connection…/)
  assert.equal(
    all(view.root).filter(
      el => el.props['data-icon'] === 'lucide:loader-circle'
    ).length,
    1
  )
  connected.resolve(session(''))
  await flush()
  await view.select('alpha')
  assert.doesNotMatch(textOf(view.tree()), /暂无对象/)
  assert.equal(
    all(view.tree()).some(
      el => el.props['aria-label'] === '正在读取数据库结构…'
    ),
    false
  )
  assert.ok(
    all(view.tree()).some(
      el => el.props['data-icon'] === 'lucide:loader-circle'
    )
  )
  assert.doesNotMatch(textOf(view.tree()), /查询|存储过程|函数/)
  assert.ok(
    all(view.tree()).some(
      el => el.type === 'button' && el.props['aria-busy'] === true
    )
  )
  assert.ok(
    all(view.overview()).some(
      el =>
        el.props.role === 'status' &&
        el.props['aria-label'] === '正在加载表列表…'
    )
  )
  assert.equal(textOf(view.overview()), '')
  assert.equal(
    all(view.root).some(el => el.props['data-icon'] === 'lucide:loader-circle'),
    true
  )
  objects.resolve([object('alpha')])
  await flush()
  assert.match(textOf(view.overview()), /alpha_table/)
  assert.match(textOf(view.tree()), /alpha_table/)
  assert.equal(
    all(view.tree()).some(el => el.props['aria-busy'] === true),
    false
  )
})

test('database list loading does not flash an empty tree', async t => {
  const databases = deferred()
  const view = await fixture(t, {
    handlers: { listDatabases: () => databases.promise },
  })
  assert.doesNotMatch(textOf(view.tree()), /没有可显示的数据库对象/)
  assert.ok(all(view.tree()).some(el => el.props.role === 'status'))
  databases.resolve(['alpha'])
  await flush()
  assert.match(textOf(view.tree()), /alpha/)
  assert.equal(
    all(view.tree()).some(el => el.props.role === 'status'),
    false
  )
})

test('an empty category appears only after loading completes and a failure stays distinct', async t => {
  const objects = deferred()
  const view = await fixture(t, {
    handlers: { listObjects: () => objects.promise },
  })
  await view.select('alpha')
  assert.doesNotMatch(textOf(view.tree()), /暂无对象/)
  objects.reject(new Error('fixture metadata failed'))
  await flush()
  assert.doesNotMatch(textOf(view.tree()), /暂无对象/)
  assert.match(textOf(view.tree()), /对象列表加载失败/)
  mock.handlers.listObjects = async () => []
  const retry = all(view.overview()).find(
    el => el.type === 'button' && textOf(el) === '重新加载'
  )
  retry.props.onClick()
  await flush()
  await view.select('alpha')
  assert.match(textOf(view.tree()), /暂无对象/)
  assert.doesNotMatch(textOf(view.tree()), /对象列表加载失败/)
})

test('preparing a database export shows feedback and prevents changing its target', async t => {
  const switched = deferred()
  const view = await fixture(t, {
    handlers: {
      useDatabase: (_id, name) =>
        name === 'beta' ? switched.promise : Promise.resolve(session(name)),
    },
  })
  const beta = all(view.tree()).find(
    el => el.type === 'button' && textOf(el) === 'beta'
  )
  beta.props.onContextmenu({
    preventDefault() {},
    stopPropagation() {},
    clientX: 0,
    clientY: 0,
  })
  await flush()
  const exportButton = all(view.root).find(
    el => el.props['data-action'] === 'export-database'
  )
  assert.equal(Boolean(exportButton.props.disabled), false)
  exportButton.props.onClick()
  await flush()
  assert.ok(
    all(view.root).some(
      el =>
        el.props.role === 'status' &&
        textOf(el).trim() === '正在读取数据库结构…'
    )
  )
  assert.equal(
    all(view.root).some(el => el.type === 'dialog'),
    false
  )
  await view.select('alpha')
  assert.deepEqual(
    mock.calls.filter(([name]) => name === 'useDatabase').map(call => call[2]),
    ['beta']
  )
  switched.resolve(session('beta'))
  await flush()
  assert.ok(
    all(view.root).some(el => el.props['data-transfer-mode'] === 'export')
  )
  assert.equal(
    all(view.root).some(
      el =>
        el.props.role === 'status' &&
        textOf(el).trim() === '正在读取数据库结构…'
    ),
    false
  )
})

test('连续点击的数据库分别加载并展开，表清单跟随最后一次选择', async t => {
  const alpha = deferred()
  const beta = deferred()
  const pending = { alpha, beta }
  const view = await fixture(t, {
    handlers: {
      listObjects: (_id, name) => pending[name].promise,
    },
  })
  const row = name =>
    all(view.tree()).find(
      el => el.props['aria-level'] === '1' && el.props['data-tree-label'] === name
    )

  await view.select('alpha')
  await view.select('beta')
  await view.select('alpha')
  assert.equal(row('alpha').props['aria-selected'], true)
  await view.select('beta')
  for (const name of ['alpha', 'beta']) {
    assert.equal(row(name).props['aria-busy'], true)
    assert.equal(row(name).props['aria-expanded'], false)
  }
  assert.deepEqual(
    mock.calls.filter(([method]) => method === 'listObjects'),
    [
      ['listObjects', 'db-browse', 'alpha'],
      ['listObjects', 'db-browse', 'beta'],
    ]
  )

  beta.resolve([object('beta')])
  await flush()
  assert.equal(row('beta').props['aria-expanded'], true)
  assert.equal(row('alpha').props['aria-busy'], true)
  assert.match(textOf(view.overview()), /beta_table/)

  alpha.resolve([object('alpha')])
  await flush()
  assert.equal(row('alpha').props['aria-expanded'], true)
  assert.equal(row('alpha').props['aria-busy'], false)
  assert.equal(row('beta').props['aria-selected'], true)
  assert.match(textOf(view.tree()), /alpha_table/)
  assert.match(textOf(view.tree()), /beta_table/)
  assert.match(textOf(view.overview()), /beta_table/)
  assert.doesNotMatch(textOf(view.overview()), /alpha_table/)
})

test('switching keeps both database trees and reuses loaded metadata, including empty databases', async t => {
  const view = await fixture(t, {
    handlers: { listObjects: async () => [object('alpha')] },
  })
  await view.select('alpha')
  await view.select('beta')
  assert.match(textOf(view.tree()), /alpha_table/)
  assert.doesNotMatch(textOf(view.overview()), /alpha_table/)
  assert.equal(mock.calls.filter(([name]) => name === 'listObjects').length, 2)
  await view.select('alpha')
  assert.match(textOf(view.overview()), /alpha_table/)
  await view.select('beta')
  assert.equal(mock.calls.filter(([name]) => name === 'listObjects').length, 2)
})

test('table tabs move to the main registry and remain mounted across database switches', async t => {
  const view = await fixture(t)
  await view.select('alpha')
  const table = all(view.overview()).find(el => el.props.onDblclick)
  assert.ok(table)
  table.props.onDblclick()
  await flush()
  assert.match(
    view
      .mainTabs()
      .tabs()
      .map(tab => tab.label)
      .join(' '),
    /alpha_table @alpha/
  )
  await view.select('beta')
  const content = view.mainTabs().tabs()[0]
  assert.match(content.label, /alpha_table @alpha/)
  assert.equal(
    all(view.root).some(el => el.props.role === 'tablist'),
    false,
    'no database-local tab bar remains'
  )
  view.mainTabs().select('')
  await flush()
  view.mainTabs().select(content.id)
  await flush()
  assert.equal(
    mock.mounts,
    1,
    'switching from the main tab registry preserves the mounted table instance'
  )
})

test('两个数据库连接分别缓存表和搜索状态，反复切换不会重建表或重复读取目录', async t => {
  const view = await fixture(t, { secondConnection: true })
  await view.select('alpha', 0)
  await view.select('beta', 1)
  const openTables = [view.overview(0), view.overview(1)].map(overview =>
    all(overview).find(el => el.props.onDblclick)
  )
  assert.ok(openTables.every(Boolean), '两条连接均显示自己已加载的表')
  for (let index = 0; index < 2; index++) {
    openTables[index].props.onDblclick()
    await flush()
    const field = await openTreeSearch(view.tree(index))
    field.props.onInput(index === 0 ? 'alpha' : 'beta')
  }
  await flush()
  const trees = [view.tree(0), view.tree(1)]
  const tables = all(view.root).filter(el => el.props['data-table-marker'])
  const requests = mock.calls.length
  assert.equal(mock.mounts, 2)
  assert.equal(mock.calls.filter(([name]) => name === 'connect').length, 2)
  for (let i = 0; i < 4; i++) {
    view.active.value = !view.active.value
    await flush()
  }
  assert.equal(mock.calls.length, requests)
  assert.deepEqual([view.tree(0), view.tree(1)], trees)
  assert.deepEqual(
    all(view.root).filter(el => el.props['data-table-marker']),
    tables
  )
  assert.deepEqual(
    trees.map(
      tree => all(tree).find(el => el.props['data-tree-search']).props.value
    ),
    ['alpha', 'beta']
  )
  assert.match(view.mainTabs().tabs()[0].label, /alpha_table @alpha/)
  assert.match(
    view.mainTabs('browse-second').tabs()[0].label,
    /beta_table @beta/
  )
})

test('rapid database changes serialize pool switches and keep the last selection', async t => {
  const firstSwitch = deferred()
  const view = await fixture(t, {
    handlers: {
      useDatabase: (_id, name) =>
        name === 'alpha' ? firstSwitch.promise : Promise.resolve(session(name)),
    },
  })
  await view.select('alpha')
  await view.select('beta')
  assert.deepEqual(
    mock.calls.filter(([name]) => name === 'useDatabase').map(call => call[2]),
    ['alpha']
  )
  assert.deepEqual(
    mock.calls.filter(([name]) => name === 'listObjects').map(call => call[2]),
    ['alpha', 'beta'],
    '两次点击立即开始读取各自的目录'
  )
  firstSwitch.resolve(session('alpha'))
  await flush()
  assert.deepEqual(
    mock.calls.filter(([name]) => name === 'useDatabase').map(call => call[2]),
    ['alpha', 'beta']
  )
  assert.match(textOf(view.overview()), /beta_table/)
  assert.doesNotMatch(textOf(view.overview()), /alpha_table/)
})

test('前一个数据库的目录失败后可重试，当前库仍可正常查看', async t => {
  const firstLoad = deferred()
  let attempts = 0
  const view = await fixture(t, {
    handlers: {
      listObjects: async (_id, name) => {
        if (name === 'alpha' && ++attempts === 1) return firstLoad.promise
        return [object(name)]
      },
    },
  })
  await view.select('alpha')
  await view.select('beta')
  firstLoad.reject(new Error('fixture metadata failure'))
  await flush()
  assert.match(textOf(view.overview()), /beta_table/)
  assert.doesNotMatch(textOf(view.overview()), /表列表加载失败/)
  assert.doesNotMatch(textOf(view.tree()), /alpha_table/)

  await view.select('alpha')
  assert.equal(attempts, 2)
  assert.match(textOf(view.overview()), /alpha_table/)
  assert.match(textOf(view.tree()), /beta_table/)
})

test('a failed database selection can be retried from the table overview', async t => {
  let switches = 0
  const view = await fixture(t, {
    handlers: {
      useDatabase: async (_id, name) => {
        if (++switches === 1) throw new Error('fixture connection failed')
        return session(name)
      },
    },
  })
  await view.select('alpha')
  assert.match(textOf(view.overview()), /表列表加载失败/)
  const retry = all(view.overview()).find(
    el => el.type === 'button' && textOf(el) === '重新加载'
  )
  retry.props.onClick()
  await flush()
  assert.equal(switches, 2)
  assert.match(textOf(view.overview()), /alpha_table/)
})

test('PostgreSQL initially leaves the overview empty and filters by the clicked schema', async t => {
  const view = await fixture(t, {
    kind: 'postgresql',
    database: 'postgres',
    handlers: {
      listObjects: async () => [
        object('public', 'users'),
        object('audit', 'events'),
      ],
    },
  })
  assert.equal(textOf(view.overview()), '')
  await view.select('public')
  assert.match(textOf(view.overview()), /users/)
  assert.doesNotMatch(textOf(view.overview()), /events/)
  await view.select('audit')
  assert.match(textOf(view.overview()), /events/)
  assert.doesNotMatch(textOf(view.overview()), /users/)
  assert.equal(
    mock.calls.some(([name]) => name === 'useDatabase'),
    false
  )
})

test('PostgreSQL transfers target the current database instead of its selected schema', async t => {
  const view = await fixture(t, {
    kind: 'postgresql',
    database: 'postgres',
    handlers: { listObjects: async () => [object('public', 'users')] },
  })
  await view.select('public')
  view
    .tree()
    .props.onContextmenu({ preventDefault() {}, clientX: 0, clientY: 0 })
  await flush()
  const exportButton = all(view.root).find(
    el => el.props['data-action'] === 'export-database'
  )
  assert.equal(Boolean(exportButton.props.disabled), false)
  exportButton.props.onClick()
  await flush()
  assert.ok(
    all(view.root).some(el => el.props['data-transfer-mode'] === 'export')
  )
  assert.equal(
    mock.calls.some(([name]) => name === 'useDatabase'),
    false
  )
})

test('main query tabs keep independent SQL and results while switching databases and content', async t => {
  const view = await fixture(t)
  await view.select('alpha')
  const add = () =>
    all(view.root)
      .find(el => el.props.title === '在当前数据库中新建查询')
      .props.onClick({ stopPropagation() {} })
  add()
  await flush()
  const alpha = () =>
    all(view.root).find(el => el.props['data-query-db'] === 'alpha')
  all(alpha())
    .find(el => el.type === 'textarea')
    .props.onInput('SELECT alpha')
  await flush()
  all(alpha())
    .find(el => el.type === 'button')
    .props.onClick()
  await flush()
  assert.match(textOf(alpha()), /SELECT alpha/)
  await view.select('beta')
  add()
  await flush()
  const beta = () =>
    all(view.root).find(el => el.props['data-query-db'] === 'beta')
  all(beta())
    .find(el => el.type === 'textarea')
    .props.onInput('SELECT beta')
  await flush()
  all(beta())
    .find(el => el.type === 'button')
    .props.onClick()
  await flush()
  const tabs = view.mainTabs().tabs()
  view.mainTabs().select(tabs[0].id)
  await flush()
  view.mainTabs().select(tabs[1].id)
  await flush()
  assert.match(textOf(alpha()), /SELECT alpha/)
  assert.match(textOf(beta()), /SELECT beta/)
  assert.equal(
    all(alpha()).find(el => el.type === 'textarea').props.value,
    'SELECT alpha'
  )
  assert.match(tabs.map(tab => tab.label).join(' '), /Query 1 @alpha/)
  assert.match(tabs.map(tab => tab.label).join(' '), /Query 2 @beta/)
})

test('applying AI SQL creates a main query tab without overwriting the current draft or running SQL', async t => {
  const view = await fixture(t)
  await view.select('alpha')
  view.mainTabs().add()
  await flush()
  const original = all(view.root).find(
    el => el.props['data-query-db'] === 'alpha'
  )
  all(original)
    .find(el => el.type === 'textarea')
    .props.onInput('SELECT original_draft')
  await flush()
  const executions = mock.calls.filter(([name]) => name === 'execute').length
  all(view.root)
    .find(el => el.props['data-apply-agent-sql'])
    .props.onClick()
  await flush()
  const editors = all(view.root).filter(
    el => el.props['data-query-db'] === 'alpha'
  )
  assert.deepEqual(
    editors.map(
      editor => all(editor).find(el => el.type === 'textarea').props.value
    ),
    ['SELECT original_draft', 'SELECT generated FROM users;']
  )
  assert.equal(view.mainTabs().tabs().length, 2)
  assert.equal(
    mock.calls.filter(([name]) => name === 'execute').length,
    executions
  )
})

const savedQuery = (database, name) => ({
  id: `saved-${name}`,
  connectionId: 'browse-test',
  database,
  name,
  sql: 'SELECT 1',
  createdAt: 1,
  updatedAt: 1,
})

// 覆盖截图中的 fr 搜索：SQL 的 FROM 和跨库引用不能把无关数据库带入结果。
test('对象树按库名、对象名和查询名称搜索，不匹配已保存查询的 SQL 正文', async t => {
  const databaseNames = ['freeclip', 'freeclip-test', 'ttminis', 'ttminis-test']
  const view = await fixture(t, {
    savedQueries: [
      {
        ...savedQuery('freeclip', '审核人员'),
        sql: 'SELECT * FROM request_log',
      },
      {
        ...savedQuery('ttminis', 'test222'),
        sql: 'SELECT * FROM freeclip.request_log',
      },
      {
        ...savedQuery('ttminis-test', 'test333'),
        sql: 'SELECT * FROM archive',
      },
    ],
    handlers: {
      listDatabases: async () => databaseNames,
      listObjects: async () => [
        object('freeclip', 'request_log'),
        object('ttminis', 'users'),
      ],
    },
  })
  await view.select('ttminis')
  await view.select('freeclip')
  const requests = mock.calls.length
  const field = await openTreeSearch(view.tree())
  for (const [term, expected] of [
    [' FR ', ['freeclip', 'freeclip-test']],
    [' TeSt222 ', ['ttminis']],
    ['request_log', ['freeclip']],
    [' users ', ['ttminis']],
    ['from', []],
    [' ', databaseNames],
  ]) {
    field.props.onInput(term)
    await flush()
    const names = all(view.tree())
      .filter(el => el.props['aria-level'] === '1')
      .map(el => el.props['data-tree-label'])
    assert.deepEqual(names, expected, `搜索 ${JSON.stringify(term)}`)
    if (!expected.length)
      assert.match(textOf(view.tree()), /没有可显示的数据库对象/)
  }
  field.props.onInput('users')
  await flush()
  field.props.onKeydown({
    key: 'Escape',
    stopPropagation() {},
    preventDefault() {},
  })
  await flush()
  assert.deepEqual(
    all(view.tree())
      .filter(el => el.props['aria-level'] === '1')
      .map(el => el.props['data-tree-label']),
    databaseNames
  )
  assert.ok(
    all(view.tree()).find(el => el.props.title === '搜索查询、表、视图或存储过程')
      .focused
  )
  assert.equal(
    mock.calls.length,
    requests,
    '搜索仅过滤本地目录，不重新请求数据库'
  )
})

test('saved queries do not resurrect cached database names during connection or catalog loading', async t => {
  const connected = deferred(),
    databases = deferred()
  const view = await fixture(t, {
    savedQueries: [
      savedQuery('old_deleted_database', 'stale_query'),
      savedQuery('alpha', 'current_query'),
    ],
    handlers: {
      connect: () => connected.promise,
      listDatabases: () => databases.promise,
    },
  })
  assert.doesNotMatch(
    textOf(view.tree()),
    /old_deleted_database|alpha|stale_query|current_query/
  )
  assert.ok(all(view.tree()).some(el => el.props.role === 'status'))
  connected.resolve(session(''))
  await flush()
  assert.doesNotMatch(
    textOf(view.tree()),
    /old_deleted_database|alpha|stale_query|current_query/
  )
  databases.resolve(['alpha'])
  await flush()
  assert.match(textOf(view.tree()), /alpha/)
  assert.doesNotMatch(textOf(view.tree()), /old_deleted_database|stale_query/)
  await view.select('alpha')
  assert.equal(
    all(view.tree()).find(
      el => el.props['aria-expanded'] !== undefined && textOf(el) === 'alpha'
    ).props['aria-expanded'],
    true
  )
})

test('切换数据库连接保留目录、搜索和查询结果，仅手动刷新才重新读取目录', async t => {
  const refreshed = deferred()
  let reads = 0
  const view = await fixture(t, {
    savedQueries: [savedQuery('alpha', 'kept_query')],
    handlers: {
      listDatabases: () =>
        ++reads === 1 ? Promise.resolve(['alpha', 'beta']) : refreshed.promise,
    },
  })
  await view.select('alpha')
  view.mainTabs().add()
  await flush()
  const query = all(view.root).find(el => el.props['data-query-db'] === 'alpha')
  const editor = all(query).find(el => el.type === 'textarea')
  editor.props.onInput('SELECT keep_this_draft')
  await flush()
  all(query)
    .find(el => el.type === 'button')
    .props.onClick()
  await flush()
  const filter = await openTreeSearch(view.tree())
  filter.props.onInput('alpha')
  await flush()
  const tree = view.tree()
  const requests = mock.calls.length
  for (let i = 0; i < 3; i++) {
    view.active.value = false
    await flush()
    view.active.value = true
    await flush()
  }
  assert.equal(reads, 1)
  assert.equal(mock.calls.length, requests)
  assert.equal(view.tree(), tree)
  assert.equal(
    all(view.tree()).find(el => el.props['data-tree-search']).props.value,
    'alpha'
  )
  assert.equal(
    all(view.tree()).find(
      el =>
        el.type === 'button' &&
        el.props['aria-expanded'] !== undefined &&
        textOf(el) === 'alpha'
    ).props['aria-expanded'],
    true
  )
  assert.match(textOf(view.tree()), /alpha_table/)
  assert.equal(
    all(view.tree()).some(el => el.props.role === 'status'),
    false
  )
  // 显式刷新仍获取最新目录，并清理服务器上已经移除的库。
  all(view.tree())
    .find(el => el.props.title === '取消搜索')
    .props.onClick({ stopPropagation() {} })
  await flush()
  all(view.tree())
    .find(el => el.props.title === '刷新对象树')
    .props.onClick({ stopPropagation() {} })
  await flush()
  assert.equal(reads, 2)
  refreshed.resolve(['beta'])
  await flush()
  assert.doesNotMatch(textOf(view.tree()), /kept_query/)
  assert.equal(
    all(view.tree()).some(
      el =>
        el.type === 'button' &&
        el.props['aria-expanded'] !== undefined &&
        textOf(el) === 'alpha'
    ),
    false
  )
  const beta = all(view.tree()).find(
    el => el.props['aria-expanded'] !== undefined && textOf(el) === 'beta'
  )
  assert.equal(beta.props['aria-expanded'], false)
  assert.equal(
    all(view.root).find(el => el.props['data-query-db'] === 'alpha'),
    query
  )
  assert.equal(editor.props.value, 'SELECT keep_this_draft')
  assert.match(textOf(query), /SELECT keep_this_draft/)
  assert.equal(mock.calls.filter(([name]) => name === 'connect').length, 1)
  assert.equal(mock.calls.filter(([name]) => name === 'disconnect').length, 0)
})

test('表清单显示存储统计并从所选库创建查询、表或打开字段', async t => {
  const view = await fixture(t, {
    handlers: {
      listObjects: async () => [
        {
          ...object('alpha', 'app_events'),
          rowEstimate: 90,
          comment: 'Operational logs',
          mysqlStats: {
            dataLength: 16384,
            indexLength: 0,
            autoIncrement: '9007199254740993',
            engine: 'InnoDB',
            charset: 'utf8mb4',
          },
        },
        { ...object('alpha', 'users'), rowEstimate: 2 },
      ],
    },
  })
  await view.select('alpha')
  const button = label =>
    all(view.root).find(el => el.type === 'button' && textOf(el).trim() === label)
  const overviewRows = () =>
    all(view.overview()).filter(el => el.type === 'tr' && el.props.onDblclick)
  const overviewColumns = all(view.overview()).filter(el => el.type === 'col')
  assert.equal(overviewColumns[0].props.style.width, 'max(8rem, 40cqw)')
  assert.equal(overviewColumns[1].props.style.width, 'clamp(12rem, 22cqw, 32rem)')
  assert.match(view.overview().props.class, /overflow-auto/)
  const cells = all(overviewRows()[0]).filter(el => el.type === 'td')
  assert.deepEqual(cells.slice(3, 8).map(textOf), [
    '16.0 KB', '0 B', '9007199254740993', 'InnoDB', 'utf8mb4',
  ])
  const filter = all(view.root).find(el => el.props.title === '按表名或备注筛选')
  assert.equal(filter.props['aria-expanded'], false)
  await filter.props.onClick()
  const input = all(view.root).find(
    el => el.type === 'input' && el.props.placeholder === '按表名或备注筛选'
  )
  assert.equal(input.focused, true)
  input.props.onInput('LOGS')
  await flush()
  assert.equal(overviewRows().length, 1)
  assert.match(textOf(overviewRows()[0]), /app_events/)
  await filter.props.onClick()
  assert.equal(overviewRows().length, 2)
  assert.equal(button('字段').props.disabled, true)
  button('预估行数').props.onClick()
  await flush()
  assert.match(textOf(overviewRows()[0]), /users/)
  overviewRows()[0].props.onClick()
  await flush()
  button('字段').props.onClick()
  await flush()
  const tableTab = view.mainTabs().activeId()
  assert.match(view.mainTabs().tabs()[0].label, /users @alpha/)
  const tableCategory = all(view.tree()).find(
    el => el.props['data-tree-key'] === 'category:alpha:table'
  )
  tableCategory.props.onClick()
  await flush()
  assert.ok(view.overview())
  button('新建表').props.onClick()
  await flush()
  assert.match(view.mainTabs().tabs().at(-1).label, /新建表 @alpha/)
  await view.select('alpha')
  button('新建查询').props.onClick()
  await flush()
  assert.ok(all(view.root).find(el => el.props['data-query-db'] === 'alpha'))
  assert.ok(view.mainTabs().tabs().some(tab => tab.id === tableTab))
})

test('从 PostgreSQL schema 表清单新建查询时仍以所在数据库为目标', async t => {
  const view = await fixture(t, {
    kind: 'postgresql',
    database: 'warehouse',
    handlers: { listObjects: async () => [object('reporting', 'events')] },
  })
  await view.select('reporting')
  all(view.root)
    .find(el => el.type === 'button' && textOf(el).trim() === '新建查询')
    .props.onClick()
  await flush()
  assert.ok(all(view.root).some(el => el.props['data-query-db'] === 'warehouse'))
  assert.equal(mock.calls.some(([name]) => name === 'useDatabase'), false)
})

test('加载目录期间切换连接不会重复请求，原请求完成后正常显示结果', async t => {
  const pending = deferred()
  let reads = 0
  const view = await fixture(t, {
    handlers: {
      listDatabases: () => {
        reads++
        return pending.promise
      },
    },
  })
  view.active.value = false
  await flush()
  view.active.value = true
  await flush()
  assert.equal(reads, 1)
  pending.resolve(['beta'])
  await flush()
  const names = all(view.tree())
    .filter(el => el.props['aria-level'] === '1')
    .map(textOf)
  assert.deepEqual(names, ['beta'])
})

test('后台查询期间来回切换连接保留目录和查询，完成后不触发额外刷新', async t => {
  const execution = deferred()
  let reads = 0
  const view = await fixture(t, {
    handlers: {
      listDatabases: async () => {
        reads++
        return ['alpha']
      },
      execute: () => execution.promise,
    },
  })
  await view.select('alpha')
  view.mainTabs().add()
  await flush()
  const query = all(view.root).find(el => el.props['data-query-db'] === 'alpha')
  all(query)
    .find(el => el.type === 'textarea')
    .props.onInput('SELECT background_query')
  await flush()
  all(query)
    .find(el => el.type === 'button')
    .props.onClick()
  await flush()
  view.active.value = false
  await flush()
  view.active.value = true
  await flush()
  assert.equal(reads, 1)
  assert.equal(
    all(view.tree()).find(
      el =>
        el.type === 'button' &&
        el.props['aria-expanded'] !== undefined &&
        textOf(el) === 'alpha'
    ).props['aria-expanded'],
    true
  )
  assert.equal(
    all(view.tree()).some(el => el.props.role === 'status'),
    false
  )
  execution.resolve({
    statements: [
      {
        columns: [{ name: 'result', dataType: 'text' }],
        rows: [['background result']],
        error: null,
      },
    ],
    elapsedMs: 1,
    cancelled: false,
  })
  await flush()
  assert.equal(reads, 1)
  assert.match(textOf(query), /background result/)
  assert.equal(mock.calls.filter(([name]) => name === 'disconnect').length, 0)
})
