import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRenderer, h, nextTick, ref } from 'vue'
import { dataModule, sourceLoader } from './helpers/source-module.mjs'

test('批量修改权限必须显式选定完整权限，递归只在有目录时可选', async t => {
  const component = 'src/components/workspace/RemoteFileChmodDialog.vue'
  const vue = JSON.stringify(import.meta.resolve('vue'))
  const load = sourceLoader(
    {
      'vue-i18n': dataModule(
        'export const useI18n = () => ({ t: key => key })'
      ),
      '@/composables/useToast': dataModule(
        'export const toast = { warning() {} }'
      ),
      '@/components/ui/AppDialog.vue': dataModule(`
        import {h} from ${vue}
        export default { setup: (_, {slots}) => () => h('section', [slots.default?.(), slots.footer?.()]) }
      `),
      '@/components/ui/AppButton.vue': dataModule(`
        import {h} from ${vue}
        export default { setup: (_, {attrs, slots}) => () => h('button', attrs, slots.default?.()) }
      `),
      '@/components/ui/AppInput.vue': dataModule(`
        import {h} from ${vue}
        export default {
          props: ['modelValue'], emits: ['update:modelValue'],
          setup: (props, {emit}) => () => h('input', {
            value: props.modelValue, onInput: value => emit('update:modelValue', value),
          }),
        }
      `),
      '@/components/ui/AppCheckbox.vue': dataModule(`
        import {h} from ${vue}
        export default {
          props: ['modelValue', 'label'], emits: ['update:modelValue'],
          setup: (props, {emit}) => () => h('input', {
            type: 'checkbox', label: props.label, onInput: value => emit('update:modelValue', value),
          }),
        }
      `),
    },
    [component]
  )
  const { default: dialog } = await load(component)
  const elements = []
  const renderer = createRenderer({
    createElement(tag) {
      const node = { tag, props: {} }
      elements.push(node)
      return node
    },
    createText: () => ({}),
    createComment: () => ({}),
    insert(node, parent) {
      node.parent = parent
    },
    remove() {},
    parentNode: node => node.parent,
    nextSibling: () => null,
    setText() {},
    setElementText() {},
    patchProp(node, key, _, value) {
      node.props[key] = value
    },
  })
  const calls = []
  const busy = ref(false)
  const files = [
    { kind: 'file', path: '/project/config', permissions: '-rw-r--r--' },
    { kind: 'directory', path: '/project/bin', permissions: 'drwxr-xr-x' },
  ]
  const app = renderer.createApp({
    render: () =>
      h(dialog, {
        files,
        busy: busy.value,
        onSubmit: (...args) => calls.push(args),
      }),
  })
  app.mount({})
  t.after(() => app.unmount())

  const apply = elements.filter(node => node.tag === 'button').at(-1)
  const octal = elements.find(
    node => node.tag === 'input' && node.props.type !== 'checkbox'
  )
  const recursive = elements.find(node => node.props.label === '递归应用到子项')

  assert.equal(octal.props.value, '')
  assert.equal(apply.props.disabled, true)
  apply.props.onClick()
  assert.deepEqual(calls, [])

  octal.props.onInput('0750')
  recursive.props.onInput(true)
  await nextTick()
  assert.equal(apply.props.disabled, false)
  apply.props.onClick()
  assert.deepEqual(calls, [[0o750, true]])

  busy.value = true
  await nextTick()
  assert.equal(apply.props.disabled, true)
  apply.props.onClick()
  assert.equal(calls.length, 1)
})
