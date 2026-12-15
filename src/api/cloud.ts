import { invoke } from '@tauri-apps/api/core'

/** 只暴露展示和比对身份需要的字段，令牌与加密密钥由原生端保管。 */
export interface CloudSession {
  server: string
  user: { id: string; username: string }
  expiresAt: number
}

/** 保存前用登录请求相同的规则规范化基地址，此过程不发送请求。 */
export function serverUrl(server: string) {
  return invoke<string>('cloud_server_url', { server })
}

/** 应用重启或跨窗口切换账号后，从系统保护的会话文件恢复身份。 */
export function session() {
  return invoke<CloudSession | null>('cloud_session')
}

/** 注册或登录自托管账号，成功后由原生端保存当前设备会话。 */
export function login(
  server: string,
  username: string,
  password: string,
  register: boolean
) {
  return invoke<CloudSession>('cloud_login', {
    server,
    username,
    password,
    register,
  })
}

/** 退出当前设备，清除本机凭据并撤销服务器上的对应令牌。 */
export function logout() {
  return invoke<void>('cloud_logout')
}

/** 用本机保存的登录令牌读取 XieMemon 头像，默认头像返回空值。 */
export function avatar({ server, user }: CloudSession) {
  return invoke<string | null>('cloud_avatar', { server, userId: user.id })
}

/** 保存 256 × 256 PNG 的 Base64 内容，传 null 恢复默认头像。 */
export function saveAvatar({ server, user }: CloudSession, png: string | null) {
  return invoke<string | null>('cloud_save_avatar', {
    server,
    userId: user.id,
    png,
  })
}

/** 只检查当前账号的远端版本，未上传过数据时返回空值。 */
export function head(userId: string) {
  return invoke<string | null>('cloud_head', { userId })
}

/** 读取指定版本，校验及解密成功后才会返回快照文本。 */
export function download(userId: string, etag: string) {
  return invoke<string>('cloud_download', { userId, etag })
}

/** 按已核对的版本上传连接，原生端加密后提交，成功时返回新版本。 */
export function upload(userId: string, etag: string | null, content: string) {
  return invoke<string>('cloud_upload', { userId, etag, content })
}
