import { DEFAULT_LOCAL_SHELL } from '@/utils/platform'
import { DEFAULT_TERMINAL_FONT, DEFAULT_UI_FONT } from '@/constants/fonts'

export type SettingValue = string | boolean

/**
 * 全部设置项及默认值。
 *
 * 每一项都必须有消费方：没有地方读取的开关只会让用户误以为它有效。
 * 界面语言默认跟随 Rust 读取的系统语言。
 */
export const DEFAULT_SETTINGS = {
  language: 'system',
  launchAtStartup: false,
  autoUpdate: true,
  updateSource: 'auto',
  updateDownloadProxy: '',
  restoreLastSession: true,
  timeFormat: '24-hour',
  dateFormat: 'YYYY-MM-DD',
  showTrayIcon: true,
  minimizeToTray: false,

  windowMaterial: 'acrylic',
  windowBackgroundOpacity: '50',
  colorMode: 'dark',
  compactLayout: false,
  showConnectionAddress: true,
  uiScale: '100',
  uiFont: DEFAULT_UI_FONT,
  reduceMotion: false,
  skinTheme: 'default',
  skinBase: 'default',
  skinLibrary: '[]',
  skinStyle: 'builtin',
  skinCustomCss: '',
  skinCustomColors: '{}',
  skinBackground: 'theme',
  skinBackgroundImage: '',
  skinBackgroundName: '',
  skinBackgroundOpacity: '30',
  skinBackgroundBlur: '0',
  skinBackgroundFit: 'cover',
  skinBackgroundPosition: 'center',

  shortcutPalette: 'Ctrl+K',
  shortcutTerminal: 'Ctrl+T',
  shortcutSearch: 'Ctrl+Shift+F',
  shortcutFiles: 'Ctrl+O',
  shortcutDbNewQuery: 'Ctrl+N',
  shortcutDbExecute: 'Ctrl+Enter',
  shortcutDbExecuteCurrent: 'Ctrl+Shift+Enter',
  shortcutDbFormat: 'Shift+Alt+F',
  shortcutDbToggleResults: 'Ctrl+J',
  shortcutDbRefresh: 'F5',
  shortcutDbFocusFilter: 'Ctrl+Shift+L',

  sshTimeout: '30',
  keepConnectionAlive: true,
  autoReconnect: false,
  sqlAiInlineCompletion: false,
  databaseTimeout: '30',
  maxDatabaseConnections: '10',
  sqlExecutionTimeout: '300',
  maxFileTransfers: '3',
  folderUploadConcurrency: '12',
  transferBufferSizeKb: '128',

  terminalShell: DEFAULT_LOCAL_SHELL,
  terminalFont: DEFAULT_TERMINAL_FONT,
  terminalFontSize: '13',
  terminalCursor: 'bar',
  terminalCursorBlink: true,
  terminalScrollback: '5000',
  terminalCopyOnSelect: false,

  showHiddenFiles: false,
  confirmFileDelete: true,
  overwriteBehavior: 'ask',
  defaultDownloadDirectory: '',

  saveSessionHistory: true,
  saveQueryHistory: true,
  historyRetention: '30',
  maxRecentItems: '50',

  verifyHostKey: true,
  rememberPasswords: true,
  clipboardClearTimeout: '0',

  notifyTransferComplete: true,
  notifyErrors: true,
  notificationSound: false,
} satisfies Record<string, SettingValue>

export type SettingsValues = {
  [
    K in keyof typeof DEFAULT_SETTINGS
  ]: (typeof DEFAULT_SETTINGS)[K] extends boolean ? boolean : string
}
export type SettingKey = keyof SettingsValues

export type SettingsPageId =
  | 'cloud'
  | 'backup'
  | 'ai'
  | 'codex-mcp'
  | 'general'
  | 'appearance'
  | 'skin'
  | 'shortcuts'
  | 'connections'
  | 'terminal'
  | 'files'
  | 'data'
  | 'security'
  | 'notifications'
  | 'about'

export interface SettingOption {
  value: string
  label: string
  description?: string
  /** 在选中值和下拉菜单中显示的选项图标。 */
  icon?: string
}

/** 数值输入的合法范围，保存时校验。 */
export interface SettingRange {
  min: number
  max: number
}

export interface EditableSettingField {
  key: SettingKey
  label: string
  description?: string
  /** 同类下拉选项的默认图标，选项专属图标优先。 */
  icon?: string
  control:
    'switch' | 'select' | 'text' | 'shortcut' | 'directory' | 'scale' | 'slider'
  options?: readonly SettingOption[]
  placeholder?: string
  inputmode?: 'text' | 'numeric' | 'url'
  size?: 'sm' | 'md' | 'lg'
  /** 数值文本框或滑杆的合法范围。 */
  range?: SettingRange
  /** 仅滑杆显示。 */
  unit?: string
  /** 依赖的开关项为 false 时禁用本项 */
  dependsOn?: SettingKey
}

export interface DisplaySettingField {
  /** 运行时可覆盖的取值 id，如版本号 */
  id?: string
  label: string
  description?: string
  control: 'display'
  displayValue: string
}

export type SettingField = EditableSettingField | DisplaySettingField

export interface SettingsGroup {
  title: string
  fields: readonly SettingField[]
}

export interface SettingsPage {
  id: SettingsPageId
  label: string
  title: string
  description?: string
  icon: string
  groups: readonly SettingsGroup[]
}
