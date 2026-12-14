import { shallowReactive } from 'vue'

/** 当前窗口实际显示的皮肤，设置预览期间也与文档同步。 */
export const skinRuntime = shallowReactive({
  layout: '',
  background: '',
  opacity: 1,
  blur: 0,
  fit: 'cover',
  position: 'center',
})
