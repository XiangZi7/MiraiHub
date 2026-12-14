import { skinRuntime } from '@/utils/skin-state'
import { skinColorsCss } from '@/utils/skin-colors'
import { builtinSkin } from '@/utils/skin-registry'
import {
  normalizeSkinSettings,
  resolveSkinSettings,
  usesBuiltinStyle,
  usesLightScheme,
  type AppearanceSettings,
  type SkinSettings,
} from '@/utils/skin'

export const SKIN_CHANGE_EVENT = 'miraihub:skin-applied'
export { skinRuntime }
let previousSignature = ''
let previousAppearance = ''
let revision = 0
let transition: { skipTransition: () => void } | undefined
let cleanupTimer: ReturnType<typeof setTimeout> | undefined

/** 按当前外观选择壁纸，用户上传的图片或无背景选项优先。 */
export function skinBackground(settings: AppearanceSettings): string {
  settings = resolveSkinSettings(settings)
  if (settings.skinBackground === 'none') return ''
  if (settings.skinBackground === 'custom') return settings.skinBackgroundImage
  const skin = builtinSkin(settings.skinBase)
  if (skin?.lightBackground && usesLightScheme(settings))
    return skin.lightBackground
  return skin?.background ?? ''
}

/** 自定义副本继承基础布局，切换到项目默认样式时同时退出该布局。 */
export function skinLayout(values: SkinSettings): string {
  const settings = resolveSkinSettings(values)
  return settings.skinBase === 'twilight' &&
    settings.skinStyle !== 'default' &&
    builtinSkin(settings.skinBase)?.css
    ? 'twilight'
    : ''
}

export function skinCss(settings: SkinSettings, includeCustom = true): string {
  settings = resolveSkinSettings(settings)
  return [
    usesBuiltinStyle(settings)
      ? (builtinSkin(settings.skinBase)?.css ?? '')
      : '',
    includeCustom && settings.skinStyle === 'custom'
      ? settings.skinCustomCss
      : '',
    includeCustom && settings.skinStyle === 'custom'
      ? skinColorsCss(settings.skinCustomColors)
      : '',
  ].join('\n')
}

/** 同步每个窗口的颜色、布局和壁纸，预览与撤销也使用相同的应用流程。 */
export function applySkin(
  values: AppearanceSettings,
  options: { animate?: boolean; includeCustom?: boolean } = {}
): void {
  const settings = resolveSkinSettings(normalizeSkinSettings(values))
  const css = skinCss(settings, options.includeCustom !== false)
  const background = skinBackground(settings)
  const layout = skinLayout(settings)
  // 终端配色只关心明暗：浅色皮肤换一套适合浅底的 ANSI 色。
  // 明暗进签名，这样切外观模式也能走下面的 View Transition 交叉淡入。
  const nextScheme = usesLightScheme({
    ...settings,
    colorMode: values.colorMode,
  })
    ? 'light'
    : 'dark'
  const signature = JSON.stringify([
    settings.skinTheme,
    settings.skinStyle,
    layout,
    css,
    background,
    nextScheme,
    settings.skinBackgroundOpacity,
    settings.skinBackgroundBlur,
    settings.skinBackgroundFit,
    settings.skinBackgroundPosition,
  ])
  if (signature === previousSignature) return
  const initialized = Boolean(previousSignature)
  const appearance = JSON.stringify([css, background, nextScheme])
  const appearanceChanged = appearance !== previousAppearance
  previousSignature = signature
  previousAppearance = appearance
  const currentRevision = ++revision
  const root = document.documentElement
  const reduced =
    root.classList.contains('reduce-motion') ||
    matchMedia('(prefers-reduced-motion: reduce)').matches
  const apply = () => {
    if (currentRevision !== revision) return
    let style = document.getElementById(
      'miraihub-skin'
    ) as HTMLStyleElement | null
    if (!style) {
      style = document.createElement('style')
      style.id = 'miraihub-skin'
      document.head.append(style)
    }
    const colorsChanged =
      style.textContent !== css ||
      root.dataset.skin !== settings.skinTheme ||
      root.dataset.skinScheme !== nextScheme
    if (style.textContent !== css) style.textContent = css
    root.dataset.skin = settings.skinTheme
    root.dataset.skinScheme = nextScheme
    root.dataset.skinLayout = layout
    skinRuntime.layout = layout
    skinRuntime.background = background
    skinRuntime.opacity = Number(settings.skinBackgroundOpacity) / 100
    skinRuntime.blur = Number(settings.skinBackgroundBlur)
    skinRuntime.fit = settings.skinBackgroundFit
    skinRuntime.position = settings.skinBackgroundPosition
    if (colorsChanged) window.dispatchEvent(new Event(SKIN_CHANGE_EVENT))
  }
  transition?.skipTransition()
  transition = undefined
  if (
    !initialized ||
    !appearanceChanged ||
    reduced ||
    options.animate === false
  ) {
    apply()
    return
  }
  // View Transitions also cross-fade canvas terminals. Older WebViews use CSS.
  const doc = document as Document & {
    startViewTransition?: (update: () => void) => {
      skipTransition: () => void
      ready: Promise<void>
    }
  }
  if (doc.startViewTransition) {
    const next = doc.startViewTransition(apply)
    transition = next
    void next.ready.catch(() => {})
  } else {
    root.classList.add('skin-changing')
    apply()
    clearTimeout(cleanupTimer)
    cleanupTimer = setTimeout(() => root.classList.remove('skin-changing'), 420)
  }
}
