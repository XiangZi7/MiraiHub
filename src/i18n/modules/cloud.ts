/** 中文键同时作为中文界面文案，供设置与原生账号服务共用。 */
export const en: Record<string, string> = {
  账号与同步: 'Account & Sync',
  '可解锁系统钥匙串后重试，或退出登录以清除本机会话。':
    'Unlock your system keychain and retry, or sign out to clear the session on this device.',
  '登录或注册 XieMemon 账号，同步 SSH、数据库和 Docker 连接。':
    'Sign in or create a XieMemon account to sync SSH, database and Docker connections.',
  '登录后自动同步 SSH、数据库和 Docker 连接。已保存的密码、私钥口令、启动命令、分组和标签会在本机加密后上传。':
    'Signing in automatically syncs SSH, database and Docker connections. Saved passwords, key passphrases, startup commands, groups and tags are encrypted on this device before upload.',
  '私钥文件、本地终端和远程桌面不参与同步。':
    'Private key files, local terminals and Remote Desktop connections stay on this device.',
  '请在桌面应用中登录或注册。': 'Sign in or register in the desktop app.',
  '登录 XieMemon 账号': 'Sign in to XieMemon',
  '注册 XieMemon 账号': 'Create a XieMemon account',
  服务器基地址: 'Server base URL',
  保存地址: 'Save URL',
  服务器地址已保存: 'Server URL saved',
  退出登录后可更换服务器: 'Sign out to change servers',
  '请先在安全设置中允许保存密码，再同步包含凭据的连接':
    'Allow saving passwords in Security settings before syncing connections that include credentials.',
  '当前服务器未启用 MiraiHub 连接同步，请检查服务版本和代理配置':
    'This server does not support MiraiHub connection sync. Check the server version and proxy settings.',
  注册账号: 'Create account',
  '已有账号，去登录': 'Sign in instead',
  '填写可信的 XieMemon 服务地址，无需添加 /api/v1。远程服务请使用 HTTPS。':
    'Enter a trusted XieMemon URL without /api/v1. Remote servers require HTTPS.',
  请填写服务器基地址: 'Enter the server base URL',
  '用户名需为 3 至 32 位英文字母、数字、下划线或短横线':
    'Use 3–32 letters (A–Z), digits, underscores or hyphens for the username',
  '密码长度需为 8 至 128 个字符': 'Use 8–128 characters for the password',
  注册并同步: 'Register and sync',
  登录并同步: 'Sign in and sync',
  '注册成功，已登录': 'Account created and signed in',
  登录成功: 'Signed in',
  退出登录: 'Sign out',
  已退出登录: 'Signed out',
  '退出登录将停止同步，本机仍保留已保存的连接和凭据。':
    'Signing out stops sync. Saved connections and credentials stay on this device.',
  等待同步: 'Waiting to sync',
  同步已暂停: 'Sync paused',
  连接同步失败: 'Could not sync connections',
  连接已同步: 'Connections synced',
  '上次同步 {time}': 'Last synced {time}',
  立即同步: 'Sync now',
  重新检查: 'Check again',
  '本机 {local} 个连接，云端 {remote} 个连接':
    '{local} connections on this device, {remote} in the cloud',
  '本机连接来自其他账号或服务，上传前请核对当前账号。':
    'These connections belong to a different account or service. Check your account before uploading.',
  '请选择要保留的版本。另一端的连接配置会被覆盖，建议先在「备份与恢复」中导出本机连接。':
    'Choose which version to keep. This will overwrite the other copy. We recommend exporting local connections in Backup & Restore first.',
  用本机覆盖云端: 'Overwrite cloud copy',
  用云端替换本机: 'Replace local copy',
  '将覆盖账号 {name} 的云端连接，包括已保存的密码和启动命令。此操作无法撤销。':
    'This will overwrite all cloud connections for {name}, including saved passwords and startup commands. This cannot be undone.',
  '本机同步范围内的连接将全部替换，云端为空时会清空这些连接。云端 SSH 启动命令会在连接时执行，请仅恢复可信配置。':
    'All local connections in scope will be replaced, or removed if the cloud copy is empty. SSH startup commands run when you connect. Restore only trusted settings.',
  确认覆盖云端: 'Overwrite cloud copy',
  确认替换本机: 'Replace local copy',
  请核对新增或变更的启动命令: 'Review new or changed startup commands',
  '本机连接配置损坏，请检查后重试':
    'Local connection settings are damaged. Check them and try again.',
  无法读取云端连接配置: 'Could not read cloud connection settings',
  '连接已更改，请重新检查同步': 'Connections changed. Check sync again.',
  '账号登录已失效，请重新登录': 'Your session expired. Sign in again.',
  '连接同步已暂停，请在设置中选择要保留的版本':
    'Connection sync paused. Choose which version to keep in Settings.',
  '请输入 HTTPS 服务地址，本机可使用 HTTP':
    'Enter an HTTPS service URL. HTTP is allowed for loopback addresses.',
  无法创建云服务连接: 'Could not create a connection to the cloud service',
  云服务响应超过大小限制: 'The cloud service response is too large',
  云服务响应中断: 'The cloud service response was interrupted',
  '无法连接云服务，请检查服务器地址和网络':
    'Could not reach the cloud service. Check the service URL and network.',
  用户名或密码错误: 'Incorrect username or password',
  '服务器未开放注册，请使用已有账号登录':
    'Registration is closed on this server. Sign in with an existing account.',
  用户名已被占用: 'This username is already taken',
  用户名或密码格式不符合要求: 'Invalid username or password format',
  '尝试次数过多，请稍后重试': 'Too many attempts. Try again later.',
  '账号服务暂不可用，请核对服务器地址后重试':
    'Account service unavailable. Check the service URL and try again.',
  服务器返回的登录信息无效: 'The server returned invalid sign-in details',
  '云端连接版本无效，请重新检查': 'Invalid cloud revision. Check again.',
  '云端连接已变更，请重新检查': 'Cloud connections changed. Check again.',
  '登录已失效，请重新登录': 'Your session expired. Sign in again.',
  连接快照超过服务器大小限制:
    'Connection snapshot exceeds the server size limit',
  '云端连接服务暂不可用，请稍后重试':
    'Cloud sync unavailable. Try again later.',
  云端连接快照校验失败: 'Cloud connection snapshot verification failed',
  服务器返回了无效账号: 'The server returned an invalid account',
  连接同步密钥参数无效: 'Invalid connection sync key parameters',
  连接同步密钥派生失败: 'Could not derive the connection sync key',
  '连接快照为空或超过 8 MiB 限制':
    'The connection snapshot is empty or exceeds the 8 MiB limit',
  无法加密连接快照: 'Could not encrypt the connection snapshot',
  云端连接快照格式无效: 'Invalid cloud connection snapshot format',
  '无法解密云端连接，请核对账号密码和快照完整性':
    'Could not decrypt cloud connections. Check the account password and snapshot integrity.',
  云端连接快照编码无效: 'Invalid cloud connection snapshot encoding',
  请在主窗口或设置窗口使用云同步:
    'Use cloud sync in the main window or Settings',
  无法定位云账号目录: 'Could not locate the cloud account directory',
  无法编码云账号信息: 'Could not encode cloud account details',
  本机云账号信息已损坏: 'Saved cloud account details are damaged',
  无法读取云账号信息: 'Could not read cloud account details',
  请先退出当前账号: 'Sign out of the current account first',
  无法保存云账号信息: 'Could not save cloud account details',
  '已从本机退出，未能确认云端会话已撤销':
    'Signed out locally. Could not confirm that the server revoked this session.',
  '登录已更改，请重新检查账号':
    'Your session changed. Check your account again.',
}
