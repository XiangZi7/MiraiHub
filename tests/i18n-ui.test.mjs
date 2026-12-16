import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRenderer, h, markRaw, nextTick, reactive, toRef } from 'vue'
import { createPinia } from 'pinia'
import { sourceLoader, dataModule } from './helpers/source-module.mjs'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { parse, compileTemplate } from 'vue/compiler-sfc'

const components = [
  'src/components/workspace/transfer/TransferStatusFilter.vue',
  'src/components/workspace/transfer/TransferTaskCard.vue',
  'src/components/workspace/transfer/TransferPanelHeader.vue',
  'src/components/agent/AgentComposer.vue',
  'src/components/agent/AgentApprovalCard.vue',
  'src/components/agent/AgentMarkdown.vue',
  'src/components/agent/AgentRetryStatus.vue',
  'src/pages/settings/components/ai-capacity-fields.vue',
  // 容量输入框改用公共 AppInput；需真实渲染才能断言 input 的 id/min/max/step。
  'src/components/ui/AppInput.vue',
  // 模型窗口快捷档位使用实际按钮，验证禁用和按下状态。
  'src/components/ui/AppButton.vue',
]
const load = sourceLoader({}, components)
const { i18n } = await load('src/i18n/index.ts')
const { translateNativeMessage } = await load('src/i18n/native.ts')
const { messages } = await load('src/i18n/messages.ts')
const node = (type, text = '') =>
  markRaw({
    type,
    text,
    style: {},
    scrollHeight: 30,
    props: {},
    children: [],
    parent: null,
    addEventListener() {},
    removeEventListener() {},
  })
const renderer = createRenderer({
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
const visible = el =>
  [
    el.type === '#comment' ? '' : el.text,
    ...Object.entries(el.props)
      .filter(([key]) =>
        ['title', 'aria-label', 'placeholder', 'innerHTML'].includes(key)
      )
      .map(([, value]) => value),
    ...el.children.map(visible),
  ].join(' ')

test('ready updates show Update now and Not now in About and the floating notice, with no close-connection instructions', async () => {
  const boundary = dataModule(`
    import { defineStore } from ${JSON.stringify(import.meta.resolve('pinia'))};
    import { reactive } from ${JSON.stringify(import.meta.resolve('vue'))};
    export const state = reactive({ phase:'ready', version:'2.1.0', downloaded:100, total:100, error:'', errorStage:'', reason:'', deferred:false, dismissed:false });
    export const values = reactive({ autoUpdate:true });
    export const commands = [];
    export const useAppUpdaterStore = defineStore('update-ui', () => ({ state, start:async () => {}, command:value => commands.push(value) }));
    export const useSettingsStore = defineStore('update-ui-settings', () => ({ values }));
    export const openUrl = async () => {};
  `)
  const { state, values, commands } = await import(boundary)
  const file = 'src/pages/settings/components/app-update-status.vue'
  const updateLoad = sourceLoader(
    {
      '@/stores/app-updater': boundary,
      '@/stores/settings': boundary,
      '@tauri-apps/plugin-opener': boundary,
    },
    [file, 'src/components/ui/AppButton.vue']
  )
  const { default: UpdateStatus } = await updateLoad(file)
  const props = reactive({ floating: false, currentVersion: '2.0.0' })
  const root = node('root')
  const app = renderer.createApp({ render: () => h(UpdateStatus, props) })
  const buttons = el => [
    ...(el.type === 'button' && el.props.class?.includes('update-action')
      ? [el]
      : []),
    ...el.children.flatMap(buttons),
  ]
  const pinia = createPinia()
  i18n.global.locale.value = 'zh-CN'
  app.use(pinia).use(i18n).mount(root)
  try {
    for (const autoUpdate of [true, false]) {
      values.autoUpdate = autoUpdate
      await nextTick()
      const actions = buttons(root)
      assert.equal(actions.length, 2)
      assert.match(visible(actions[0]), /立即更新/)
      assert.match(visible(actions[1]), /暂不更新/)
      assert.equal(visible(root).match(/2\.0\.0/g)?.length, 1)
      assert.match(visible(root), /v2\.1\.0/)
      assert.doesNotMatch(visible(root), /关闭连接|空闲后安装|恢复自动安装/)
    }
    buttons(root)[0].props.onClick()
    buttons(root)[1].props.onClick()
    assert.deepEqual(commands, ['install', 'defer'])
    state.deferred = true
    await nextTick()
    assert.match(visible(buttons(root)[0]), /立即更新/)
    assert.equal(buttons(root)[1].props.disabled, true)
    i18n.global.locale.value = 'en-US'
    props.floating = true
    await nextTick()
    assert.match(visible(buttons(root)[0]), /Update now/)
    assert.match(visible(buttons(root)[1]), /Not now/)
    assert.doesNotMatch(visible(root), /2\.0\.0/)
    state.dismissed = true
    await nextTick()
    assert.equal(buttons(root).length, 0)
    props.floating = false
    await nextTick()
    assert.equal(
      buttons(root).length,
      2,
      'postponed updates remain available in About'
    )
  } finally {
    app.unmount()
  }
})

test('同步设置不显示网址或登录表单，头像弹窗负责注册和退出，冲突仍需确认', async () => {
  const boundary = dataModule(`
    import { reactive, toRefs } from ${JSON.stringify(import.meta.resolve('vue'))};
    export const calls = [], warnings = [], saved = []
    export const toast = { success() {}, error: (e) => warnings.push(e), warning: (e) => warnings.push(e) }
    export const cloud = reactive({
      server: '', session: null, status: 'idle', conflict: null, lastSyncedAt: 0,
      async initialize() {},
      async refreshSession() {},
      async saveServer(url) { saved.push(url); this.server = new URL(url).origin },
      async login(server, username, password, register) {
        calls.push([server, username, password, register])
        this.server = server
        this.session = { server, user: { id: '1', username } }
        this.status = 'conflict'
        this.conflict = { localCount: 0, remoteCount: 1, startupCommands: [{ name: 'prod', command: 'cd /app' }] }
      },
      async sync(mode) { calls.push(mode); this.conflict = null; this.status = 'synced' },
      async logout() { calls.push('logout'); this.session = null },
    })
    export const useCloudStore = () => reactive(toRefs(cloud))
  `)
  const file = 'src/pages/settings/components/cloud-settings-panel.vue'
  const accountFile = 'src/components/workspace/AccountDialog.vue'
  const panelLoad = sourceLoader(
    {
      '@/stores/cloud': boundary,
      '@/composables/useToast': boundary,
      '@/utils/window': dataModule('export const IS_TAURI = true'),
      '@/utils/skin-state': dataModule(
        "export const skinRuntime = { layout: 'default' }"
      ),
      '@/components/ui/AppInput.vue': dataModule(`
      import { h } from ${JSON.stringify(import.meta.resolve('vue'))}
      export default props => h('input', props)
    `),
      '@/components/ui/AppDialog.vue': dataModule(`
      import { h } from ${JSON.stringify(import.meta.resolve('vue'))}
      export default (props, {slots}) => h('section', props, [...slots.header({titleId: 'account'}), ...slots.default()])
    `),
      '@/components/ui/AppSegmentGroup.vue': dataModule(`
      import { h } from ${JSON.stringify(import.meta.resolve('vue'))}
      export default (props, {slots}) => h('div', props, slots.default())
    `),
      '@/components/ui/AppConfirmDialog.vue': dataModule(`
      import { h } from ${JSON.stringify(import.meta.resolve('vue'))}
      export default (props, {slots}) => props.open ? h('dialog', props, slots.default()) : null
    `),
    },
    [
      file,
      accountFile,
      'src/components/ui/AppButton.vue',
      'src/components/ui/IconButton.vue',
    ]
  )
  const { calls, warnings, saved } = await import(boundary)
  const { default: Panel } = await panelLoad(file)
  const { default: Account } = await panelLoad(accountFile)
  const modal = reactive({ open: false })
  const root = node('root')
  const app = renderer.createApp({
    render: () =>
      h('main', [
        h(Panel),
        modal.open &&
          h(Account, {
            onClose: () => {
              modal.open = false
            },
          }),
      ]),
  })
  const openAccount = async () => {
    modal.open = true
    await nextTick()
    await Promise.resolve()
    await nextTick()
  }
  const elements = (type, el = root) => [
    ...(el.type === type ? [el] : []),
    ...el.children.flatMap(child => elements(type, child)),
  ]
  const button = label =>
    elements('button').find(el => visible(el).includes(label))
  const submit = () =>
    elements('form')[0].props.onSubmit({ preventDefault() {} })
  i18n.global.locale.value = 'zh-CN'
  app.use(i18n).mount(root)
  try {
    await Promise.resolve()
    await nextTick()
    assert.doesNotMatch(
      visible(root),
      /XieMemon|https?:\/\/|登录并同步|注册账号/
    )
    assert.equal(elements('form').length, 0)
    assert.equal(elements('input').length, 0)
    await openAccount()
    assert.equal(elements('input').length, 3)
    assert.equal(elements('input')[0].props.placeholder, undefined)
    modal.open = false
    await nextTick()
    button('同步服务器').props.onClick()
    await nextTick()
    const server = elements('input')[0]
    assert.equal(server.props['model-value'], '')
    assert.equal(server.props.placeholder, undefined)
    assert.equal(button('保存地址').props.disabled, true)
    server.props['onUpdate:modelValue'](' https://sync.example.com/ ')
    await nextTick()
    await button('保存地址').props.onClick()
    await nextTick()
    assert.deepEqual(saved, ['https://sync.example.com/'])
    assert.equal(elements('input').length, 0)
    assert.equal(calls.length, 0)
    await openAccount()
    assert.equal(elements('input').length, 2)
    assert.doesNotMatch(visible(root), /https?:\/\//)
    assert.equal(button('登录账号').props['aria-pressed'], true)
    assert.equal(button('注册账号').props['aria-pressed'], false)
    elements('input')[1].props['onUpdate:modelValue']('discard-me')
    button('显示密码').props.onClick()
    await nextTick()
    assert.equal(elements('input')[1].props.type, 'text')
    button('登录账号').props.onClick()
    await nextTick()
    assert.equal(elements('input')[1].props.modelValue, 'discard-me')
    button('注册账号').props.onClick()
    await nextTick()
    const [username, password, confirmation] = elements('input')
    assert.equal(button('注册账号').props['aria-pressed'], true)
    assert.equal(password.props.type, 'password')
    assert.equal(confirmation.props.type, 'password')
    assert.equal(password.props.modelValue, '')
    username.props['onUpdate:modelValue']('alice')
    password.props['onUpdate:modelValue']('  正确的密码  ')
    confirmation.props['onUpdate:modelValue']('错误的密码')
    await submit()
    assert.deepEqual(warnings, ['两次输入的密码不一致'])
    assert.equal(calls.length, 0)
    confirmation.props['onUpdate:modelValue']('  正确的密码  ')
    await submit()
    await nextTick()
    assert.deepEqual(calls, [
      ['https://sync.example.com', 'alice', '  正确的密码  ', true],
    ])
    assert.equal(modal.open, false)
    assert.equal(button('退出登录'), undefined)
    assert.match(visible(root), /alice/)
    button('同步服务器').props.onClick()
    await nextTick()
    assert.equal(elements('input')[0].props.readonly, true)
    button('用云端替换本机').props.onClick()
    await nextTick()
    const dialog = elements('dialog')[0]
    assert.match(visible(dialog), /cd \/app/)
    assert.equal(calls.length, 1)
    await dialog.props.onConfirm()
    await nextTick()
    assert.equal(calls[1], 'remote')
    await openAccount()
    await button('退出登录').props.onClick()
    await nextTick()
    assert.equal(calls[2], 'logout')
    assert.equal(elements('input').length, 0)
    button('同步服务器').props.onClick()
    await nextTick()
    assert.equal(elements('input')[0].props.readonly, false)
    assert.equal(
      elements('input')[0].props['model-value'],
      'https://sync.example.com'
    )
  } finally {
    app.unmount()
  }
})

test('个人卡片只显示服务主机，预览裁切后经确认才更新共享头像', async () => {
  const file = 'src/components/workspace/AccountProfile.vue'
  const boundary = dataModule(`
    import { reactive } from ${JSON.stringify(import.meta.resolve('vue'))}
    export const calls = [], errors = []
    export const toast = { success() {}, warning: e => errors.push(e), error: e => errors.push(e) }
    export const cloud = reactive({
      session: { server: 'https://abc@example.org:8443/path?detail=private', user: { username: 'alice' } },
      status: 'synced',
      async refreshAvatar() { calls.push('read') },
      async saveAvatar(png) { calls.push(png) },
      async logout() { calls.push('logout') }
    })
    export const useCloudStore = () => cloud
  `)
  const profileLoad = sourceLoader(
    { '@/stores/cloud': boundary, '@/composables/useToast': boundary },
    [file, 'src/components/ui/AppButton.vue']
  )
  const { calls, errors, cloud } = await import(boundary)
  const { default: Profile } = await profileLoad(file)
  const props = reactive({ initial: 'A', avatar: 'data:image/png;base64,old' })
  const root = node('root')
  const app = renderer.createApp({ render: () => h(Profile, props) })
  const all = el => [el, ...el.children.flatMap(all)]
  const button = label =>
    all(root).find(el => el.type === 'button' && visible(el).includes(label))
  const photo = () => all(root).find(el => el.type === 'img')?.props.src
  i18n.global.locale.value = 'zh-CN'
  app.use(i18n).mount(root)
  try {
    assert.match(visible(root), /alice.*example\.org:8443.*连接已同步/)
    assert.doesNotMatch(visible(root), /https:|abc@|path|private/)
    const input = all(root).find(el => el.type === 'input')
    input.files = [{ type: 'image/svg+xml' }]
    await input.props.onChange()
    input.files = [{ type: 'image/png', size: 10 * 1024 * 1024 + 1 }]
    await input.props.onChange()
    assert.deepEqual(errors, [
      '请选择 PNG、JPG 或 WebP 图片',
      '请选择不超过 10 MB 的图片',
    ])
    let crop
    const bitmap = { width: 900, height: 600, close() {} }
    globalThis.createImageBitmap = async () => bitmap
    globalThis.document = {
      createElement: () => ({
        getContext: () => ({
          drawImage: (...args) => {
            crop = args
          },
        }),
        toDataURL: type => `data:${type};base64,new`,
      }),
    }
    input.files = [{ type: 'image/jpeg', size: 2000 }]
    await input.props.onChange()
    await nextTick()
    assert.deepEqual(crop, [bitmap, 150, 0, 600, 600, 0, 0, 256, 256])
    assert.equal(photo(), 'data:image/png;base64,new')
    assert.deepEqual(calls, ['read'])
    button('取消').props.onClick()
    await nextTick()
    assert.equal(photo(), props.avatar)
    await input.props.onChange()
    await nextTick()
    await button('保存头像').props.onClick()
    await nextTick()
    button('移除头像').props.onClick()
    await nextTick()
    assert.equal(photo(), undefined)
    assert.deepEqual(calls, ['read', 'new'])
    await button('确认移除').props.onClick()
    cloud.status = 'syncing'
    await nextTick()
    assert.equal(button('退出登录').props.disabled, true)
    cloud.status = 'idle'
    i18n.global.locale.value = 'en-US'
    await nextTick()
    assert.match(visible(root), /Change photo.*Remove photo/)
    await button('Sign out').props.onClick()
    assert.deepEqual(calls, ['read', 'new', null, 'logout'])
  } finally {
    app.unmount()
    delete globalThis.document
    delete globalThis.createImageBitmap
    i18n.global.locale.value = 'zh-CN'
  }
})

test('Codex MCP 按会话和目标独立授权，只有点击复制才取配置', async () => {
  const file = 'src/pages/settings/components/codex-mcp-panel.vue'
  const boundary = dataModule(`
    export const calls = [], copied = [], notices = []
    export const grants = [], listeners = {}
    export const useEventListener = (event, handler) => {listeners[event] = handler}
    export const toast = { success: text => notices.push(text), error: text => notices.push(text) }
    export const copyText = async text => copied.push(text)
    export const errorMessage = error => error.message
    export const IS_TAURI = true
    export const formatDateTime = () => '12:00'
    export const skinRuntime = {layout:'twilight'}
    export const late = Promise.withResolvers()
    export async function invoke(command, args) {
      calls.push([command, args])
      if (command === 'codex_mcp_status') return {
        grants: structuredClone(grants),
        ssh: [{ id:'ssh1', host:'demo', username:'alice', port:22 }],
        databases: ['old', 'current', 'readonly'].map(sessionId => ({
          sessionId, database:'sales', endpoint:sessionId, kind:'mysql', readOnly:sessionId==='readonly'
        }))
      }
      if (command === 'codex_mcp_grant') {
        const item = { id:args.target.sessionId, target:args.target, permissions:args.permissions }
        const existing = grants.findIndex(entry => entry.id === item.id)
        if (existing >= 0) grants.splice(existing, 1)
        grants.unshift(item)
        return item
      }
      if (command === 'codex_mcp_revoke') grants.splice(grants.findIndex(item => item.id === args.id), 1)
      if (command === 'codex_mcp_stop') grants.splice(0)
      if (command === 'codex_mcp_config') return 'sensitive-config'
      if (command === 'codex_mcp_prompt') {
        const grant = grants.find(item => item.id === args.id)
        if (!grant) throw new Error('MCP 授权已失效，请重新选择目标')
        return {
          grant: structuredClone(grant),
          address: grant.target.kind === 'ssh' ? 'alice@demo:22' : 'dbuser@db.test:3306',
          shell: 'powershell', minutes: 60,
          command: 'curl.exe -q --header @test-header http://127.0.0.1:12345/mcp'
        }
      }
      if (command === 'codex_mcp_tables') {
        if (args.sessionId==='old') return late.promise
        return [{schema:'a',name:'logs'}, {schema:'b',name:'logs'}]
      }
    }
  `)
  const host = tag =>
    dataModule(`
    import { h } from ${JSON.stringify(import.meta.resolve('vue'))}
    export default (props, {slots}) => h('${tag}', props, slots.default?.())
  `)
  const loadPanel = sourceLoader(
    {
      ...Object.fromEntries(
        [
          '@tauri-apps/api/core',
          '@vueuse/core',
          '@/composables/useToast',
          '@/api/ssh',
          '@/utils/window',
          '@/utils/skin-state',
          '@/utils/clipboard',
          '@/utils/time',
        ].map(key => [key, boundary])
      ),
      '@/components/ui/AppSelect.vue': host('select'),
      '@/components/ui/AppInput.vue': host('path'),
      '@/components/ui/AppCheckbox.vue': host('permission'),
      '@/components/ui/AppSegmentGroup.vue': host('segments'),
    },
    [file, 'src/components/ui/AppButton.vue']
  )
  const { calls, copied, notices, late, grants, listeners } = await import(
    boundary
  )
  const { default: Panel } = await loadPanel(file)
  const root = node('root')
  const app = renderer.createApp(Panel)
  const all = el => [el, ...el.children.flatMap(all)]
  const find = type => all(root).filter(el => el.type === type)
  const button = label => find('button').find(el => visible(el).includes(label))
  const change = async (el, value) => {
    el.props['onUpdate:modelValue'](value)
    await nextTick()
  }
  const click = async label => {
    const el = button(label)
    assert.ok(el && !el.props.disabled, label)
    await el.props.onClick()
    await nextTick()
  }
  const checks = () => find('permission').map(el => el.props.modelValue)
  const focus = async () => {
    await listeners.focus()
    await nextTick()
    assert.equal(calls.at(-1)[0], 'codex_mcp_status')
  }
  const none = [false, false, false, false]
  i18n.global.locale.value = 'zh-CN'
  app.use(i18n).mount(root)
  try {
    await Promise.resolve()
    await nextTick()
    assert.deepEqual(calls, [['codex_mcp_status', undefined]])
    assert.deepEqual(checks(), none)
    assert.ok(find('permission').every(el => el.props.disabled))
    await change(find('select')[0], 'ssh1')
    assert.equal(find('path').length, 0)
    assert.equal(find('select')[1].props.modelValue, 'all')
    assert.deepEqual(checks(), none)
    assert.ok(button('开通授权').props.disabled)
    await change(find('permission')[0], true)
    await focus()
    assert.deepEqual(checks(), [true, false, false, false])
    await click('开通授权')
    assert.deepEqual(calls.at(-1), [
      'codex_mcp_grant',
      {
        target: { kind: 'ssh', sessionId: 'ssh1', root: '/' },
        permissions: {
          read: true,
          create: false,
          update: false,
          delete: false,
        },
      },
    ])
    assert.match(visible(find('li')[0]), /全部路径/)
    assert.equal(copied.length, 0)
    await click('复制提示词')
    assert.deepEqual(calls.at(-1), ['codex_mcp_prompt', { id: 'ssh1' }])
    assert.match(copied[0], /alice@demo:22.+全部路径.+读取文件/)
    assert.match(copied[0], /curl\.exe.+127\.0\.0\.1:12345\/mcp/)
    assert.match(copied[0], /tools\/call/)
    assert.match(copied[0], /60.+分钟/)
    assert.match(copied[0], /只确认连接和可用权限/)
    assert.doesNotMatch(
      copied[0],
      /sensitive-config|Authorization|Bearer|config\.toml|删除文件/
    )
    assert.ok(!calls.some(([name]) => name === 'codex_mcp_config'))
    copied.length = 0
    await click('撤销授权')
    await change(find('select')[0], 'ssh1')
    await change(find('permission')[0], true)
    await change(find('select')[1], 'directory')
    assert.deepEqual(checks(), none)
    assert.ok(find('permission').every(el => el.props.disabled))
    for (const root of ['/', '/dev', '/sys/fs', '/proc', '/data/../etc']) {
      await change(find('path')[0], root)
      assert.ok(find('permission').every(el => el.props.disabled))
    }
    await change(find('path')[0], '/data')
    await change(find('permission')[0], true)
    await change(find('path')[0], '/srv/')
    assert.deepEqual(checks(), none)
    assert.ok(button('开通授权').props.disabled)
    await change(find('permission')[2], true)
    await click('开通授权')
    assert.deepEqual(calls.at(-1), [
      'codex_mcp_grant',
      {
        target: { kind: 'ssh', sessionId: 'ssh1', root: '/srv' },
        permissions: {
          read: false,
          create: false,
          update: true,
          delete: false,
        },
      },
    ])
    assert.deepEqual(checks(), none)
    assert.equal(copied.length, 0)
    await click('复制配置')
    assert.deepEqual(copied, ['sensitive-config'])
    assert.doesNotMatch(visible(root) + notices.join(' '), /sensitive-config/)
    await click('复制提示词')
    assert.deepEqual(calls.at(-1), ['codex_mcp_prompt', { id: 'ssh1' }])
    assert.match(copied.at(-1), /alice@demo:22.+\/srv/)
    assert.match(copied.at(-1), /修改文件/)
    assert.doesNotMatch(
      copied.at(-1),
      /sensitive-config|读取文件|删除文件|Bearer|config\.toml/
    )
    find('div').find(el =>
      el.props.class?.includes('settings-rows')
    ).scrollIntoView = () => {}
    await click('修改权限')
    assert.deepEqual(checks(), [false, false, true, false])
    await change(find('permission')[0], true)
    await focus()
    assert.deepEqual(checks(), [true, false, true, false])
    await click('保存权限')
    assert.equal(calls.at(-1)[1].permissions.read, true)
    assert.equal(calls.at(-1)[1].expectedId, 'ssh1')
    await click('数据库表')
    await change(find('select')[0], 'old')
    await change(find('select')[0], 'current')
    late.resolve([{ schema: 'wrong', name: 'stale' }])
    await late.promise
    await nextTick()
    const tables = () => find('select')[1].props.options
    assert.deepEqual(
      tables().map(item => item.label),
      ['a.logs', 'b.logs']
    )
    await change(find('select')[1], tables()[0].value)
    await change(find('permission')[3], true)
    await change(find('select')[1], tables()[1].value)
    assert.deepEqual(checks(), none)
    await change(find('permission')[1], true)
    const remote = {
      id: 'from-main',
      target: { kind: 'ssh', sessionId: 'ssh1', root: '/' },
      permissions: { read: true, create: false, update: false, delete: false },
    }
    grants.push(remote)
    await focus()
    assert.match(visible(find('li')[1]), /全部路径/)
    assert.equal(find('select')[1].props.modelValue, tables()[1].value)
    assert.deepEqual(checks(), [false, true, false, false])
    grants.pop()
    await focus()
    await click('开通授权')
    assert.deepEqual(calls.at(-1)[1].target, {
      kind: 'database',
      sessionId: 'current',
      database: 'sales',
      schema: 'b',
      table: 'logs',
    })
    assert.equal(find('li').length, 2)
    await click('复制提示词')
    assert.deepEqual(calls.at(-1), ['codex_mcp_prompt', { id: 'current' }])
    assert.match(copied.at(-1), /dbuser@db\.test:3306.+sales\.b\.logs.+新增行/)
    assert.doesNotMatch(copied.at(-1), /alice|读取文件|Bearer|config\.toml/)
    await change(find('select')[0], 'readonly')
    await nextTick()
    await change(find('select')[1], tables()[0].value)
    assert.deepEqual(
      find('permission').map(el => el.props.disabled),
      [false, true, true, true]
    )
    await click('撤销授权')
    assert.deepEqual(calls.at(-1), ['codex_mcp_revoke', { id: 'current' }])
    await click('修改权限')
    await change(find('permission')[1], true)
    grants[0] = { ...grants[0], id: 'reissued' }
    await focus()
    assert.equal(button('保存权限'), undefined)
    assert.deepEqual(checks(), none)
    await click('全部停用')
    assert.equal(calls.at(-1)[0], 'codex_mcp_stop')
    assert.equal(find('li').length, 0)
  } finally {
    app.unmount()
  }
})

test('agent composer pastes images, leaves text paste native, previews images and respects disabled or reading state', async () => {
  const { default: Composer } = await load(components[3])
  const { readAgentAttachment } = await load('src/utils/agent-attachments.ts')
  const attached = []
  let cancelledReads = 0
  const props = reactive({
    modelValue: 'Existing prompt',
    approvalMode: 'auto',
    isDatabase: false,
    attachments: [],
    disabled: false,
    awaitingApproval: false,
    busy: false,
    canSend: true,
    reading: false,
    readingProgress: '',
    attachmentError: '',
    activeId: '',
    profileOptions: [],
    profileDisabled: false,
    profileError: '',
    onAttach: files => attached.push(files),
    onCancelReading: () => cancelledReads++,
  })
  const input = new File(
    [
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
        'base64'
      ),
    ],
    'screenshot.png',
    { type: 'image/png' }
  )
  const find = (el, type) =>
    el.type === type
      ? el
      : el.children.map(child => find(child, type)).find(Boolean)
  const root = node('root')
  const app = renderer.createApp({ render: () => h(Composer, props) })
  app.use(i18n).mount(root)
  try {
    const textarea = find(root, 'textarea')
    assert.equal(textarea.props.maxlength, 256000)
    let prevented = 0
    const event = (files, text = '') => ({
      clipboardData: {
        items: files.map(file => ({
          kind: 'file',
          type: file.type,
          getAsFile: () => file,
        })),
        files,
        getData: () => text,
      },
      preventDefault: () => prevented++,
    })
    textarea.props.onPaste(event([input]))
    assert.equal(prevented, 1)
    assert.deepEqual(attached, [[input]])
    assert.equal(props.modelValue, 'Existing prompt')
    textarea.props.onPaste(event([], 'Pasted text'))
    assert.equal(prevented, 1)
    assert.equal(attached.length, 1)
    textarea.props.onPaste(event([input], 'Image caption'))
    assert.equal(prevented, 1)
    assert.equal(attached.length, 2)
    for (const key of ['disabled', 'reading']) {
      props[key] = true
      await nextTick()
      textarea.props.onPaste(event([input]))
      assert.equal(attached.length, 2)
      props[key] = false
    }
    props.attachments = [await readAgentAttachment(input)]
    await nextTick()
    const preview = find(root, 'img')
    assert.match(preview.props.src, /^data:image\/png;base64,/)
    assert.equal(preview.props.alt, 'screenshot.png')
    const form = find(root, 'form')
    const dropped = { dataTransfer: { files: [input] }, preventDefault() {} }
    form.props.onDrop(dropped)
    assert.equal(attached.length, 3)
    props.reading = true
    props.readingProgress = '1/2 · large.log · 50 MB / 100 MB'
    await nextTick()
    form.props.onDrop(dropped)
    assert.equal(attached.length, 3)
    const findCancel = el =>
      el.props && Object.hasOwn(el.props, 'data-cancel-reading')
        ? el
        : el.children.map(findCancel).find(Boolean)
    const cancel = findCancel(root)
    cancel.props.onClick()
    assert.equal(cancelledReads, 1)
  } finally {
    app.unmount()
  }
})

test('retry status counts down, translates diagnostics, and updates for the next attempt', async context => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 10000 })
  const { default: RetryStatus } = await load(components[6])
  const props = reactive({
    retry: {
      attempt: 1,
      max: 999,
      retryAt: 12000,
      reason: '模型服务错误：HTTP 429 · Too many requests',
    },
  })
  const root = node('root')
  const app = renderer.createApp({ render: () => h(RetryStatus, props) })
  i18n.global.locale.value = 'zh-CN'
  app.use(i18n).mount(root)
  try {
    assert.match(visible(root), /第 1\/999 次重试 · 2 秒/)
    context.mock.timers.tick(1000)
    await nextTick()
    assert.match(visible(root), /1 秒后/)
    props.retry = { ...props.retry, attempt: 2, retryAt: 14000 }
    i18n.global.locale.value = 'en-US'
    await nextTick()
    assert.match(visible(root), /Retry 2\/999.*3s/)
    assert.match(visible(root), /Model service error: HTTP 429/)
    context.mock.timers.tick(5000)
    await nextTick()
    assert.match(visible(root), /in 0s/)
  } finally {
    app.unmount()
  }
})

test('capacity presets preserve the independently editable retry count', async () => {
  const { default: Capacity } = await load(components[7])
  const { DEFAULT_AGENT_LIMITS } = await load('src/constants/agent-limits.ts')
  const state = reactive({
    limits: { ...DEFAULT_AGENT_LIMITS, maxRetries: 999 },
  })
  const root = node('root')
  const app = renderer.createApp({
    render: () =>
      h(Capacity, {
        disabled: false,
        modelValue: state.limits,
        'onUpdate:modelValue': value => {
          state.limits = value
        },
      }),
  })
  app.use(i18n).mount(root)
  try {
    const section = app._instance.subTree.component.subTree
    const select = section.children.find(
      child => child.props?.['onUpdate:modelValue']
    )
    for (const [value, maxSteps, maxContextKb, maxMessages] of [
      ['standard', 32, 4000, 256],
      ['extended', 64, 16000, 512],
      ['max', 128, 64000, 2048],
    ]) {
      select.props['onUpdate:modelValue'](value)
      await nextTick()
      assert.deepEqual(
        { ...state.limits },
        {
          ...DEFAULT_AGENT_LIMITS,
          maxSteps,
          maxContextKb,
          maxMessages,
          maxRetries: 999,
        }
      )
      assert.match(visible(root), new RegExp(`${maxContextKb / 1000} MB`))
    }
    select.props['onUpdate:modelValue']('custom')
    await nextTick()
    const all = element => [element, ...element.children.flatMap(all)]
    const contextInput = all(root).find(
      child => child.props.id === 'ai-capacity-maxContextKb'
    )
    assert.ok(contextInput)
    assert.equal(contextInput.props.min, 64)
    assert.equal(contextInput.props.max, 64000)
    assert.equal(contextInput.props.step, '1')
    assert.equal(state.limits.maxContextKb, 64000)
    const retryInput = root.children[0].children
      .flatMap(child => child.children)
      .find(child => child.props.id === 'ai-max-retries')
    assert.ok(retryInput)
    assert.equal(retryInput.props.min, 0)
    assert.equal(retryInput.props.max, 999)
  } finally {
    app.unmount()
  }
})

/** 验证实际快捷按钮、手动输入和禁用状态，防止 1M 档位串改其他容量。 */
test('model window buttons select 1M without changing other limits and preserve exact custom values', async t => {
  // Vue 3.5 数字输入通过 getRootNode 与 DOM 构造器检查焦点；隔离虚拟 renderer 的宿主类型。
  const previous = { Document: globalThis.Document, ShadowRoot: globalThis.ShadowRoot }
  globalThis.Document ??= class {}
  globalThis.ShadowRoot ??= class {}
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]
      else globalThis[key] = value
    }
  })
  const { default: Capacity } = await load(components[7])
  const { DEFAULT_AGENT_LIMITS } = await load('src/constants/agent-limits.ts')
  const state = reactive({
    disabled: false,
    limits: {
      ...DEFAULT_AGENT_LIMITS,
      contextWindowTokens: 1048576,
      maxRetries: 7,
    },
  })
  const original = { ...state.limits }
  const root = node('root')
  const app = renderer.createApp({
    render: () =>
      h(Capacity, {
        disabled: state.disabled,
        modelValue: state.limits,
        'onUpdate:modelValue': value => {
          state.limits = value
        },
      }),
  })
  i18n.global.locale.value = 'zh-CN'
  app.use(i18n).mount(root)
  const all = element => [element, ...element.children.flatMap(all)]
  const buttons = () => all(root).filter(element => element.type === 'button')
  try {
    // 虚拟输入不在真实 Document / ShadowRoot 中，提供对应的根节点查询。
    for (const input of all(root).filter(element => element.type === 'input'))
      input.getRootNode = () => null
    assert.equal(buttons().length, 3)
    assert.ok(buttons().every(button => button.props['aria-pressed'] === false))
    buttons()
      .find(button => visible(button).trim() === '1M')
      .props.onClick()
    await nextTick()
    assert.deepEqual(
      { ...state.limits },
      { ...original, contextWindowTokens: 1000000 }
    )
    assert.equal(
      buttons().find(button => visible(button).trim() === '1M').props[
        'aria-pressed'
      ],
      true
    )
    const input = all(root).find(
      element => element.props.id === 'ai-context-window'
    )
    assert.ok(input)
    assert.equal(input.props.max, 2000000)
    // 数字输入的 v-model 按原生 number 控件回传数值，仍允许精确的自定义窗口。
    input.props['onUpdate:modelValue'](1048576)
    await nextTick()
    assert.deepEqual({ ...state.limits }, original)
    assert.ok(buttons().every(button => button.props['aria-pressed'] === false))
    i18n.global.locale.value = 'en-US'
    await nextTick()
    assert.match(visible(root), /1,000,000 tokens/)
    state.disabled = true
    await nextTick()
    assert.ok(buttons().every(button => button.props.disabled === true))
  } finally {
    app.unmount()
  }
})

test('panel preserves the selected permission across profiles and conversations, but resets for another target', async () => {
  const mockUrl = dataModule(`
    import { shallowRef, watch } from ${JSON.stringify(import.meta.resolve('vue'))}
    export let profileChanged
    const ref = shallowRef
    export function useAgentProfiles(changed) {
      profileChanged = changed
      return { activeId: ref('a'), active: ref({enabled:true}), options: ref([]), loading: ref(false), switching: ref(false), error: ref(''), select() {} }
    }
    export function useAiAgent(target) {
      const approvalMode = ref('auto')
      watch(target, () => { approvalMode.value = 'auto' })
      return { approvalMode, setApprovalMode(mode) { approvalMode.value = mode }, run:ref(null), busy:ref(false), progress:ref(null), error:ref(''), awaitingApproval:ref(false), conversations:ref([]), historyLoading:ref(false), historyError:ref(''), historyMutating:ref(false), switchingConversation:ref(false), selectConversation() {}, removeConversation() {}, renameConversation() {}, refreshHistory() {}, send() {}, decide() {}, stop() {}, clear() {}, changeProfile() {} }
    }
    export function useAgentDraft() {
      return { prompt:ref(''), attachments:ref([]), reading:ref(false), attachmentError:ref(''), reset() {}, clearAttachments() {} }
    }
  `)
  const panelLoad = sourceLoader(
    {
      '@/composables/useAgentProfiles': mockUrl,
      '@/composables/useAiAgent': mockUrl,
      '@/composables/useAgentDraft': mockUrl,
    },
    ['src/components/agent/AiAgentPanel.vue']
  )
  const { default: Panel } = await panelLoad(
    'src/components/agent/AiAgentPanel.vue'
  )
  const mock = await import(mockUrl)
  const root = node('root')
  const state = reactive({
    target: { kind: 'ssh', sessionId: 'a', database: '' },
  })
  const app = renderer.createApp({
    render: () => h(Panel, { target: state.target }),
  })
  app.use(createPinia()).use(i18n).mount(root)
  const find = predicate => {
    const visit = vnode => {
      if (predicate(vnode)) return vnode
      for (const child of Array.isArray(vnode.children) ? vnode.children : []) {
        const match = child && typeof child === 'object' ? visit(child) : null
        if (match) return match
      }
    }
    return visit(app._instance.subTree.component.subTree)
  }
  const composer = () => find(vnode => vnode.props?.['onUpdate:approvalMode'])
  try {
    assert.equal(composer().props['approval-mode'], 'auto')
    composer().props['onUpdate:approvalMode']('full')
    await nextTick()
    mock.profileChanged()
    await nextTick()
    assert.equal(composer().props['approval-mode'], 'full')
    find(vnode => vnode.props?.icon === 'lucide:square-pen').props.onClick()
    await nextTick()
    assert.equal(composer().props['approval-mode'], 'full')
    find(vnode => vnode.props?.onSelect).props.onSelect('another-chat')
    await nextTick()
    assert.equal(composer().props['approval-mode'], 'full')
    state.target = { ...state.target, sessionId: 'b' }
    await nextTick()
    assert.equal(composer().props['approval-mode'], 'auto')
  } finally {
    app.unmount()
  }
})

test('mounted transfer and AI components update immediately in both languages', async () => {
  const cases = [
    [
      components[0],
      {
        modelValue: 'all',
        counts: { all: 2, active: 1, completed: 1, failed: 0 },
      },
      '进行中',
      'In progress',
    ],
    [
      components[1],
      {
        task: {
          id: 'one',
          fileName: '服务器日志.txt',
          status: 'running',
          direction: 'upload',
          source: '/local/a',
          target: '/remote/a',
          totalBytes: 100,
          transferredBytes: 25,
        },
      },
      '暂停',
      'Pause',
    ],
    [
      components[2],
      { statusLabel: '', statusIcon: '', progress: 25, busy: false },
      '文件传输',
      'File transfers',
    ],
    [
      components[3],
      {
        modelValue: '',
        approvalMode: 'auto',
        isDatabase: false,
        attachments: [],
        disabled: false,
        awaitingApproval: false,
        busy: false,
        canSend: false,
        reading: false,
        attachmentError: '',
        activeId: '',
        profileOptions: [],
        profileDisabled: false,
        profileError: '',
      },
      '让 AI Agent 帮你完成任务',
      'Ask AI Agent to do something',
    ],
    [
      components[4],
      {
        approval: {
          id: 'one',
          expiresAt: Date.now() + 60000,
          label: '执行 Shell 命令',
          command: 'echo 测试',
          reason: '用户原因',
        },
        target: '用户服务器',
        busy: false,
      },
      '需要你的审批',
      'Your approval is required',
    ],
    [
      components[5],
      { content: '```sh\necho 用户内容\n```' },
      '复制代码',
      'Copy code',
    ],
  ]
  for (const [file, props, chinese, english] of cases) {
    const { default: component } = await load(file)
    const root = node('root')
    i18n.global.locale.value = 'zh-CN'
    const app = renderer.createApp({ render: () => h(component, props) })
    app.use(i18n)
    app.mount(root)
    try {
      assert.ok(visible(root).includes(chinese), `${file}: ${visible(root)}`)
      i18n.global.locale.value = 'en-US'
      await nextTick()
      assert.ok(visible(root).includes(english), `${file}: ${visible(root)}`)
      assert.ok(!visible(root).includes(chinese), `${file} retained Chinese UI`)
      if (file === components[1])
        assert.ok(visible(root).includes('服务器日志.txt'))
      if (file === components[4]) assert.ok(visible(root).includes('echo 测试'))
      i18n.global.locale.value = 'zh-CN'
      await nextTick()
      assert.ok(visible(root).includes(chinese), `${file} did not switch back`)
    } finally {
      app.unmount()
    }
  }
})

test('copy buttons preserve exact text, update feedback and expose clipboard errors', async () => {
  const clipboardModule = dataModule(
    `export const clipboard={values:[],fail:false}; export async function copyText(text){if(clipboard.fail)throw new Error('denied');clipboard.values.push(text)}`
  )
  const { clipboard } = await import(clipboardModule)
  const file = 'src/components/agent/AgentCopyButton.vue'
  const { default: CopyButton } = await sourceLoader(
    { '@/utils/clipboard': clipboardModule },
    [file]
  )(file)
  const props = reactive({
    text: 'command -v pm2 && pm2 --version\n中文说明',
    label: '复制命令',
  })
  const root = node('root')
  const app = renderer.createApp({ render: () => h(CopyButton, props) })
  app.use(i18n)
  app.mount(root)
  const findButton = el =>
    el.type === 'button' ? el : el.children.map(findButton).find(Boolean)
  try {
    const button = findButton(root)
    await button.props.onClick({ stopPropagation() {} })
    await nextTick()
    assert.equal(clipboard.values[0], props.text)
    assert.match(visible(root), /已复制/)
    props.text = '更新后的文字'
    await nextTick()
    assert.doesNotMatch(visible(root), /已复制/)
    clipboard.fail = true
    await button.props.onClick({ stopPropagation() {} })
    await nextTick()
    assert.match(visible(root), /Ctrl\+C/)
  } finally {
    app.unmount()
  }
})

test('approval waiting keeps an actionable stop button in the composer', async () => {
  const { default: Composer } = await load(components[3])
  const root = node('root')
  let stopped = 0
  const app = renderer.createApp({
    render: () =>
      h(Composer, {
        modelValue: '',
        approvalMode: 'auto',
        disabled: true,
        busy: false,
        canSend: false,
        awaitingApproval: true,
        isDatabase: false,
        attachments: [],
        reading: false,
        attachmentError: '',
        activeId: '',
        profileOptions: [],
        profileDisabled: false,
        profileError: '',
        onStop: () => stopped++,
      }),
  })
  app.use(i18n)
  app.mount(root)
  const findStop = el =>
    el.type === 'button' && el.props['aria-label'] === '停止后续操作'
      ? el
      : el.children.map(findStop).find(Boolean)
  try {
    const button = findStop(root)
    assert.ok(button)
    assert.ok(!button.props.disabled)
    button.props.onClick()
    assert.equal(stopped, 1)
  } finally {
    app.unmount()
  }
})

test('all catalog messages compile, have matching parameters, and contain no untranslated Chinese in English', () => {
  const errors = []
  const previous = console.error
  console.error = (...args) => errors.push(args.join(' '))
  try {
    assert.deepEqual(
      Object.keys(messages['zh-CN']).sort(),
      Object.keys(messages['en-US']).sort()
    )
    for (const locale of ['zh-CN', 'en-US']) {
      i18n.global.locale.value = locale
      for (const [key, text] of Object.entries(messages[locale])) {
        const params = Object.fromEntries(
          [...text.matchAll(/\{(\w+)\}/g)].map(([, name]) => [name, 2])
        )
        const translated = i18n.global.t(key, params)
        if (locale === 'en-US' && text !== '简体中文')
          assert.doesNotMatch(translated, /[\u3400-\u9fff]/, key)
        const parameters = value =>
          [...value.matchAll(/\{(\w+)\}/g)].map(([, name]) => name).sort()
        assert.deepEqual(
          parameters(text),
          parameters(messages[locale === 'en-US' ? 'zh-CN' : 'en-US'][key]),
          key
        )
      }
    }
    assert.deepEqual(errors, [])
  } finally {
    console.error = previous
  }
})

test('native labels translate while external errors and user content stay intact', () => {
  i18n.global.locale.value = 'en-US'
  assert.equal(
    translateNativeMessage('等待审批；尚未执行'),
    'Awaiting approval; not executed yet'
  )
  assert.equal(
    translateNativeMessage('工具失败：数据库已切换'),
    'Tool failed: Database switched'
  )
  assert.equal(
    translateNativeMessage('数据库服务返回：用户自定义错误'),
    '数据库服务返回：用户自定义错误'
  )
  i18n.global.locale.value = 'zh-CN'
  assert.equal(
    translateNativeMessage('等待审批；尚未执行'),
    '等待审批；尚未执行'
  )
})

test('ssh backend messages translate fixed wording and keep hosts and server text verbatim', () => {
  i18n.global.locale.value = 'en-US'
  assert.equal(translateNativeMessage('网络超时：心跳无响应'), 'Network timeout: no keepalive response')
  assert.equal(
    translateNativeMessage('认证失败：服务器拒绝了 publickey 方式'),
    'Authentication failed: the server rejected the publickey method'
  )
  assert.equal(
    translateNativeMessage('远端关闭连接：Too many sessions'),
    'The remote host closed the connection: Too many sessions'
  )
  assert.equal(
    translateNativeMessage('连接 root@10.0.0.1:22 失败：网络超时'),
    'Failed to connect to root@10.0.0.1:22: Network timeout'
  )
  assert.equal(
    translateNativeMessage('120 秒内未确认'),
    'Not confirmed within 120 seconds'
  )
  assert.equal(translateNativeMessage('自定义服务端文本'), '自定义服务端文本')
  i18n.global.locale.value = 'zh-CN'
  assert.equal(
    translateNativeMessage('连接 root@10.0.0.1:22 失败：网络超时'),
    '连接 root@10.0.0.1:22 失败：网络超时'
  )
})

test('every literal translation key used by the frontend exists in both catalogs', () => {
  const missing = []
  function scan(code, file) {
    const ast = ts.createSourceFile(
      file + '.ts',
      code,
      ts.ScriptTarget.Latest,
      true
    )
    function visit(n) {
      if (
        ts.isCallExpression(n) &&
        /(?:^|\.)t$/.test(n.expression.getText(ast)) &&
        n.arguments[0] &&
        ts.isStringLiteral(n.arguments[0])
      ) {
        const key = n.arguments[0].text
        for (const locale of ['zh-CN', 'en-US'])
          if (!Object.hasOwn(messages[locale], key))
            missing.push(`${file}: ${locale}: ${key}`)
      }
      ts.forEachChild(n, visit)
    }
    visit(ast)
  }
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = `${dir}/${entry.name}`
      if (entry.isDirectory()) {
        if (entry.name !== 'i18n') walk(file)
        continue
      }
      if (!/\.(ts|vue)$/.test(file)) continue
      const source = readFileSync(file, 'utf8')
      if (file.endsWith('.vue')) {
        const { descriptor } = parse(source)
        scan(descriptor.scriptSetup?.content ?? '', file)
        if (descriptor.template)
          scan(
            compileTemplate({
              source: descriptor.template.content,
              filename: file,
              id: file,
            }).code,
            file
          )
      } else scan(source, file)
    }
  }
  walk(fileURLToPath(new URL('../src', import.meta.url)))
  assert.deepEqual(missing, [])
})

test('permission selection stays enabled while busy or awaiting approval without unlocking other controls', async () => {
  const permissionLoad = sourceLoader({}, [
    'src/components/agent/AgentComposer.vue',
    'src/components/agent/AgentPermissionSelect.vue',
  ])
  const { default: Composer } = await permissionLoad(
    'src/components/agent/AgentComposer.vue'
  )
  const props = reactive({
    modelValue: '检查服务器',
    approvalMode: 'auto',
    disabled: false,
    permissionDisabled: false,
    busy: true,
    awaitingApproval: false,
    canSend: false,
    isDatabase: false,
    attachments: [],
    reading: false,
    attachmentError: '',
    activeId: 'test',
    profileOptions: [],
    profileDisabled: false,
    profileError: '',
    'onUpdate:approvalMode': mode => {
      props.approvalMode = mode
    },
  })
  const app = renderer.createApp({ render: () => h(Composer, props) })
  app.use(i18n).mount(node('root'))
  const find = predicate => {
    const visit = vnode => {
      if (predicate(vnode)) return vnode
      if (vnode.component) {
        const found = visit(vnode.component.subTree)
        if (found) return found
      }
      for (const child of Array.isArray(vnode.children) ? vnode.children : []) {
        if (child && typeof child === 'object') {
          const found = visit(child)
          if (found) return found
        }
      }
    }
    return visit(app._instance.subTree)
  }
  const permission = () =>
    find(vnode => vnode.props?.['menu-min-width'] === 280)
  try {
    for (const awaiting of [false, true]) {
      props.disabled = awaiting
      props.awaitingApproval = awaiting
      await nextTick()
      assert.equal(permission().props.disabled, false)
      assert.equal(
        find(vnode => vnode.props?.['active-id'] === 'test').props.disabled,
        true
      )
      for (const mode of ['ask', 'full', 'auto']) {
        permission().props['onUpdate:modelValue'](mode)
        await nextTick()
        assert.equal(props.approvalMode, mode)
        assert.equal(permission().props.modelValue, mode)
      }
    }
    props.permissionDisabled = true
    await nextTick()
    assert.equal(permission().props.disabled, true)
    // Standalone composers retain their disabled fallback when no override exists.
    delete props.permissionDisabled
    await nextTick()
    assert.equal(permission().props.disabled, true)
  } finally {
    app.unmount()
  }
})

test('voice input preserves the typed draft, stops when disabled and releases the microphone on unmount', async () => {
  const previousWindow = globalThis.window
  const recognitions = []
  class Recognition {
    start() {
      this.started = true
    }
    stop() {
      this.stopped = true
    }
    abort() {
      this.aborted = true
    }
    constructor() {
      recognitions.push(this)
    }
  }
  globalThis.window = { SpeechRecognition: Recognition }
  const { useAgentDictation } = await load(
    'src/composables/useAgentDictation.ts'
  )
  const props = reactive({ prompt: 'Existing prompt', disabled: false })
  let dictation
  let mounted = false
  const app = renderer.createApp({
    setup() {
      dictation = useAgentDictation(
        toRef(props, 'prompt'),
        toRef(props, 'disabled')
      )
      return () => null
    },
  })
  try {
    app.use(i18n).mount(node('root'))
    mounted = true
    assert.equal(dictation.supported, true)
    dictation.toggle()
    const recognition = recognitions[0]
    recognition.onresult({ results: [[{ transcript: 'new words' }]] })
    assert.equal(props.prompt, 'Existing prompt new words')
    assert.equal(dictation.listening.value, true)
    props.disabled = true
    await nextTick()
    assert.equal(recognition.stopped, true)
    recognition.onend()
    assert.equal(dictation.listening.value, false)
    props.disabled = false
    await nextTick()
    dictation.toggle()
    props.prompt = ''
    await nextTick()
    assert.equal(recognitions[1].stopped, true)
    recognitions[1].onresult({
      results: [[{ transcript: 'Late words from the previous draft' }]],
    })
    assert.equal(props.prompt, '')
    recognitions[1].onend()
    assert.equal(dictation.listening.value, false)
    dictation.toggle()
    app.unmount()
    mounted = false
    assert.equal(recognitions[2].aborted, true)
  } finally {
    if (mounted) app.unmount()
    globalThis.window = previousWindow
  }
})
