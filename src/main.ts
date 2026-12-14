import { createApp, nextTick, watchEffect } from 'vue'
import { addCollection, type IconifyJSON } from '@iconify/vue'
import lucideIcons from 'virtual:mirai-icons'
import fileIcons from 'virtual:mirai-file-icons'
import App from './App.vue'

// 离线字体：打包进产物，断网也能正常渲染。
// 只取 latin 子集 —— 完整包会把 cyrillic / greek / vietnamese / latin-ext
// 的 woff 与 woff2 全塞进安装包，而界面只有中英文，非拉丁字符本就走系统字体。
import '@fontsource/inter/latin-400.css'
import '@fontsource/inter/latin-500.css'
import '@fontsource/inter/latin-600.css'

import '@/assets/styles/main.css'
import { MIRAI_ICONS } from '@/constants/icons'
import databaseIcons from '@/constants/database-icons.json'
import { startSettingsRuntime } from '@/utils/settings-runtime'
import {
  appReady,
  documentPrefersLight,
  windowReady,
  IS_TAURI,
} from '@/utils/window'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { pinia } from '@/stores'
import { createAppRouter } from '@/router'
import { resolveWindowEntry } from '@/router/window-entry'
import { loadSettings } from '@/api/settings'
import { i18n, translateLabel } from '@/i18n'
import { startLanguageRuntime } from '@/i18n/runtime'
import { startMainToastReceiver } from '@/composables/useToast'
import { useAppUpdaterStore } from '@/stores/app-updater'
import { purgeSensitiveRedisHistory } from '@/utils/redis-console-history'

// 构建时自动收集实际使用的图标，保留离线能力而不加载整套图标集。
addCollection(lucideIcons as IconifyJSON)
addCollection(fileIcons as IconifyJSON)
// 自绘补充集：实心文件/文件夹 + Windows 窗口控制符号
addCollection(MIRAI_ICONS)
// Iconify logos 原版彩色数据库图标，按需收录并保持离线可用。
addCollection(databaseIcons as IconifyJSON)

// Tauri 里窗口是透明的，交给系统 acrylic 打底；
// 浏览器预览时没有系统效果，保留 CSS 兜底桌面背景
if (IS_TAURI) document.documentElement.classList.add('is-tauri')

// 启动时清掉旧版本写入 Redis 控制台历史的含凭据命令（AUTH、CONFIG SET requirepass 等）
purgeSensitiveRedisHistory()

// 启动画面使用独立 Logo 与 Blur，不参与工作区缩放 / 材质设置；其余窗口在挂载前先应用设置
const entry = resolveWindowEntry(
  window.location.search,
  window.location.hash,
  IS_TAURI ? getCurrentWindow().label : undefined
)
const app = createApp(App)
app.use(pinia)
app.use(i18n)
const settingsReady =
  entry.surface === 'splash'
    ? undefined
    : startSettingsRuntime({ skinPreview: entry.surface === 'workspace' })
// 保留旧版子窗口 query，同时让第一次导航直接命中正式路由。
if (!window.location.hash && entry.surface !== 'workspace')
  window.history.replaceState(
    window.history.state,
    '',
    window.location.pathname + window.location.search + '#' + entry.path
  )
const router = createAppRouter(pinia, entry)
app.use(router)
watchEffect(() => {
  document.title = `${translateLabel(router.currentRoute.value.meta.title ?? '工作区')} · MiraiHub`
})
router.onError(error => {
  console.error('页面加载失败：', error)
})
Promise.all([
  settingsReady,
  router.isReady(),
  startLanguageRuntime(),
  startMainToastReceiver(),
])
  .then(async () => {
    app.mount('#app')
    if (IS_TAURI && entry.surface === 'workspace')
      void useAppUpdaterStore(pinia).start()
    // 主窗口挂载后异步恢复账号与连接；云服务离线不影响本机工作台启动。
    if (IS_TAURI && getCurrentWindow().label === 'main')
      void import('@/stores/cloud').then(({ useCloudStore }) =>
        useCloudStore(pinia).checkInBackground()
      )
    if (IS_TAURI && entry.surface === 'settings') {
      await getCurrentWindow().listen('settings-hidden', () => {
        window.dispatchEvent(new Event('miraihub:settings-hidden'))
      })
      await getCurrentWindow().listen('settings-reopen', async () => {
        await router.replace('/settings/general')
        window.dispatchEvent(new Event('miraihub:settings-reopen'))
        await nextTick()
        await windowReady(loadSettings().windowMaterial, documentPrefersLight())
      })
    }
    if (entry.surface !== 'workspace' && entry.surface !== 'splash')
      await windowReady(loadSettings().windowMaterial, documentPrefersLight())
  })
  .catch(() => {
    const root = document.getElementById('app')
    if (root) {
      root.textContent = i18n.global.t('页面加载失败，请重新启动 MiraiHub。')
      root.style.cssText = 'padding:32px;color:#eee'
      // 启动失败也显示可读错误，避免主窗口一直隐藏在启动画面后。
      if (entry.surface === 'workspace') void appReady()
      else if (entry.surface !== 'splash')
        void windowReady(loadSettings().windowMaterial, documentPrefersLight())
    }
  })
