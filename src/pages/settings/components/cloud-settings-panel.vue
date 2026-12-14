<script setup lang="ts">
import { computed, onMounted, reactive, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { storeToRefs } from 'pinia'
import { errorMessage, isAppError } from '@/api/ssh'
import AppButton from '@/components/ui/AppButton.vue'
import AppConfirmDialog from '@/components/ui/AppConfirmDialog.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppInput from '@/components/ui/AppInput.vue'
import { toast } from '@/composables/useToast'
import { translateNativeMessage } from '@/i18n/native'
import { useCloudStore } from '@/stores/cloud'
import { copyText } from '@/utils/clipboard'
import { skinRuntime } from '@/utils/skin-state'
import { formatDateTime } from '@/utils/time'
import { IS_TAURI } from '@/utils/window'

type Action = 'initialize' | 'saveServer' | 'login' | 'sync' | 'logout'
type Version = 'local' | 'remote'
const { t } = useI18n()
const cloud = useCloudStore()
const { session, conflict, lastSyncedAt } = storeToRefs(cloud)
const form = reactive({
  server: cloud.server,
  username: '',
  password: '',
  confirmation: '',
  register: false,
})
const pending = shallowRef<Action>()
const choice = shallowRef<Version>()
const needsRecovery = shallowRef(false)
const busy = computed(
  () => Boolean(pending.value) || cloud.status === 'syncing'
)
const canSaveServer = computed(
  () =>
    IS_TAURI &&
    !busy.value &&
    !session.value &&
    Boolean(form.server.trim()) &&
    form.server.trim() !== cloud.server
)

/** 已登录时只允许复制当前会话实际使用的地址，避免切换地址后误传凭据。 */
async function copyServer(): Promise<void> {
  if (!session.value) return
  try {
    await copyText(session.value.server)
    toast.success(t('已复制到剪贴板'))
  } catch {
    toast.error(t('复制失败'))
  }
}

/** 从共享同步状态派生当前提示，其他窗口的同步进度也会反映在面板中。 */
const statusLabel = computed(
  () =>
    ({
      idle: t('等待同步'),
      syncing: t('同步中…'),
      synced: t('已同步'),
      conflict: t('同步已暂停'),
      error: t('连接同步失败'),
    })[cloud.status]
)

/** 登录和注册共用服务地址与用户名，切换时不复用任何密码。 */
function switchMode(): void {
  form.register = !form.register
  form.password = ''
  form.confirmation = ''
}

/** 匹配服务端的用户名与 Unicode 密码长度要求，密码首尾空白保留原样。 */
function validateCredentials(): string {
  if (!form.server.trim()) return t('请填写服务器基地址')
  if (!/^[a-zA-Z0-9_-]{3,32}$/.test(form.username.trim()))
    return t('用户名需为 3 至 32 位英文字母、数字、下划线或短横线')
  const length = [...form.password].length
  if (length < 8 || length > 128) return t('密码长度需为 8 至 128 个字符')
  if (form.register && form.password !== form.confirmation)
    return t('两次输入的密码不一致')
  return ''
}

/** 串行处理面板操作，只有用户明确确认覆盖后才向同步服务传递版本选择。 */
async function run(action: Action, prefer?: Version): Promise<void> {
  if (!IS_TAURI || pending.value || (action !== 'initialize' && busy.value))
    return
  choice.value = undefined
  pending.value = action
  try {
    if (action === 'initialize') {
      needsRecovery.value = false
      await cloud.initialize()
      form.server = cloud.server
    } else if (action === 'saveServer') {
      await cloud.saveServer(form.server.trim())
      form.server = cloud.server
      toast.success(t('服务器地址已保存'))
    } else if (action === 'login') {
      const problem = validateCredentials()
      if (problem) {
        toast.warning(problem)
        return
      }
      const login = cloud.login(
        form.server.trim(),
        form.username.trim(),
        form.password,
        form.register
      )
      form.password = ''
      form.confirmation = ''
      await login
      toast.success(form.register ? t('注册成功，已登录') : t('登录成功'))
    } else if (action === 'logout') {
      await cloud.logout()
      toast.success(t('已退出登录'))
    } else {
      await cloud.sync(prefer)
      if (cloud.status === 'synced') toast.success(t('连接已同步'))
    }
  } catch (error) {
    const description = translateNativeMessage(errorMessage(error))
    // 本机会话文件或钥匙串不可读时保留退出入口；认证过期只需重新登录。
    if (
      action === 'initialize' &&
      !cloud.session &&
      isAppError(error) &&
      (error.kind === 'internal' || error.kind === 'io')
    )
      needsRecovery.value = true
    if (action === 'sync' || (action === 'login' && cloud.session))
      toast.error({ title: t('连接同步失败'), description })
    else toast.error(description)
  } finally {
    if (action === 'logout') needsRecovery.value = false
    if (action === 'logout' || (action === 'login' && cloud.session)) {
      form.server = cloud.server
      form.register = false
    }
    pending.value = undefined
  }
}

// 会话或冲突发生变化后撤回旧确认，防止误将刚才的选择应用到其他版本。
watch([session, conflict], () => {
  choice.value = undefined
})

// 仅桌面程序能读取系统安全存储中的登录状态。
onMounted(() => void run('initialize'))
</script>

<template>
  <!-- 账号设置内容区：加载时占据原有面板空间，浏览器预览不提交凭据。 -->
  <section
    class="settings-page scroll-thin text-txt flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5.5 text-xs"
    :aria-label="t('账号与同步')"
    :aria-busy="pending === 'initialize'"
  >
    <h2
      v-if="skinRuntime.layout !== 'twilight'"
      class="flex items-center gap-2 text-lg font-semibold"
    >
      <!-- 分类标题图标：与侧栏的账号入口一致。 -->
      <AppIcon
        name="lucide:cloud"
        :size="20"
      />
      {{ t('账号与同步') }}
    </h2>
    <p
      v-if="pending === 'initialize'"
      role="status"
      class="text-txt-3 flex flex-1 items-center justify-center gap-2"
    >
      <!-- 账号加载图标：等待桌面端读取已有登录状态。 -->
      <AppIcon
        name="lucide:loader-circle"
        class="motion-safe:animate-spin"
      />
      {{ t('读取中…') }}
    </p>
    <template v-else>
      <!-- 自托管服务：未登录也可单独保存基地址，登录后只能查看或复制。 -->
      <section
        v-if="!needsRecovery"
        class="settings-rows border-line rounded-card flex flex-col gap-2 border p-4"
      >
        <label
          for="cloud-server"
          class="flex items-center gap-2 text-[13px] font-semibold"
        >
          <!-- 地址区图标：标识自托管服务器设置。 -->
          <AppIcon
            name="lucide:server"
            :size="15"
          />
          {{ t('服务器基地址') }}
        </label>
        <div class="flex min-w-0 items-center gap-2">
          <!-- 基地址输入框：登录时读取当前输入，地址也可单独保存。 -->
          <AppInput
            id="cloud-server"
            :model-value="session?.server ?? form.server"
            class="flex-1"
            :readonly="Boolean(session)"
            :disabled="!IS_TAURI || (busy && !session)"
            inputmode="url"
            placeholder="https://sync.example.com"
            autocomplete="off"
            autocapitalize="none"
            :spellcheck="false"
            aria-describedby="cloud-server-info"
            @update:model-value="form.server = $event"
            @keydown.enter.prevent="canSaveServer && run('saveServer')"
          />
          <!-- 登录后复制服务器地址，便于在其他设备上配置同一服务。 -->
          <AppButton
            v-if="session"
            @click="copyServer"
            >{{ t('复制') }}</AppButton
          >
          <!-- 保存按钮：只保存地址，不要求填写账号或密码。 -->
          <AppButton
            v-else
            :disabled="!canSaveServer"
            @click="run('saveServer')"
          >
            {{ pending === 'saveServer' ? t('处理中…') : t('保存地址') }}
          </AppButton>
        </div>
        <p
          id="cloud-server-info"
          class="text-txt-3 text-[11px] leading-relaxed"
        >
          {{
            session
              ? t('退出登录后可更换服务器')
              : t(
                  '填写可信的 XieMemon 服务地址，无需添加 /api/v1。远程服务请使用 HTTPS。'
                )
          }}
        </p>
      </section>

      <!-- 同步范围说明：在用户提交账号前告知会保存的敏感信息和限制。 -->
      <p class="text-txt-2 text-[11px] leading-relaxed">
        {{
          t(
            '登录后自动同步 SSH、数据库和 Docker 连接。已保存的密码、私钥口令、启动命令、分组和标签会在本机加密后上传。'
          )
        }}
        {{ t('私钥文件、本地终端和远程桌面不参与同步。') }}
      </p>
      <p
        v-if="!IS_TAURI"
        class="text-txt-2"
        role="status"
      >
        {{ t('请在桌面应用中登录或注册。') }}
      </p>

      <!-- 会话恢复：系统钥匙串不可用时可重试，损坏时仍可主动清除本机登录。 -->
      <div
        v-if="needsRecovery"
        class="flex flex-wrap items-center gap-2"
      >
        <p class="text-txt-2 w-full">
          {{ t('可解锁系统钥匙串后重试，或退出登录以清除本机会话。') }}
        </p>
        <!-- 重新读取系统保护的会话。 -->
        <AppButton
          :disabled="busy"
          @click="run('initialize')"
          >{{ t('重试') }}</AppButton
        >
        <!-- 退出本机失效或损坏的登录。 -->
        <AppButton
          :disabled="busy"
          @click="run('logout')"
          >{{ pending === 'logout' ? t('处理中…') : t('退出登录') }}</AppButton
        >
      </div>

      <!-- 账号表单：使用上方的服务器基地址登录或注册 XieMemon 账号。 -->
      <form
        v-else-if="!session"
        @submit.prevent="run('login')"
      >
        <fieldset
          class="settings-rows border-line rounded-card flex min-w-0 flex-col gap-3 border p-4"
          :disabled="busy || !IS_TAURI"
        >
          <div class="flex items-center justify-between gap-2">
            <h3 class="text-[13px] font-semibold">
              {{
                form.register
                  ? t('注册 XieMemon 账号')
                  : t('登录 XieMemon 账号')
              }}
            </h3>
            <!-- 模式切换按钮：切换到同一服务上的登录或注册表单。 -->
            <AppButton
              variant="ghost"
              size="sm"
              @click="switchMode"
            >
              {{ form.register ? t('已有账号，去登录') : t('注册账号') }}
            </AppButton>
          </div>
          <label class="flex flex-col gap-1.5">
            {{ t('用户名') }}
            <!-- 用户名输入框：登录与注册共用，禁止自动更改大小写。 -->
            <AppInput
              v-model="form.username"
              autocomplete="username"
              autocapitalize="none"
              :spellcheck="false"
              maxlength="32"
              required
            />
            <span
              v-if="form.register"
              class="text-txt-3 text-[11px]"
              >{{
                t('用户名需为 3 至 32 位英文字母、数字、下划线或短横线')
              }}</span
            >
          </label>
          <label class="flex flex-col gap-1.5">
            {{ t('密码') }}
            <!-- 密码输入框：只作为单次登录或注册请求的入参。 -->
            <AppInput
              v-model="form.password"
              type="password"
              :autocomplete="
                form.register ? 'new-password' : 'current-password'
              "
              required
            />
            <span
              v-if="form.register"
              class="text-txt-3 text-[11px]"
              >{{ t('密码长度需为 8 至 128 个字符') }}</span
            >
          </label>
          <label
            v-if="form.register"
            class="flex flex-col gap-1.5"
          >
            {{ t('确认密码') }}
            <!-- 注册密码确认输入框：只在本机核对，不发送给服务。 -->
            <AppInput
              v-model="form.confirmation"
              type="password"
              autocomplete="new-password"
              required
            />
          </label>
          <!-- 账号提交按钮：支持回车并在处理中禁止重复请求。 -->
          <AppButton
            type="submit"
            variant="primary"
            :disabled="busy || !IS_TAURI"
          >
            {{
              pending === 'login'
                ? t('处理中…')
                : form.register
                  ? t('注册并同步')
                  : t('登录并同步')
            }}
          </AppButton>
        </fieldset>
      </form>

      <template v-else-if="session">
        <!-- 已登录账号：对应具体自托管服务，退出时保留离线连接。 -->
        <section
          class="settings-rows border-line rounded-card flex flex-col gap-3 border p-4"
        >
          <div class="flex items-center justify-between gap-3">
            <div class="min-w-0">
              <h3 class="text-[13px] font-semibold wrap-anywhere">
                {{ session.user.username }}
              </h3>
            </div>
            <!-- 退出按钮：撤销本机的登录会话并停止自动同步。 -->
            <AppButton
              size="sm"
              :disabled="busy"
              @click="run('logout')"
            >
              {{ pending === 'logout' ? t('处理中…') : t('退出登录') }}
            </AppButton>
          </div>
          <p class="text-txt-3 text-[11px]">
            {{ t('退出登录将停止同步，本机仍保留已保存的连接和凭据。') }}
          </p>
          <div
            class="border-line flex flex-wrap items-center justify-between gap-3 border-t pt-3"
          >
            <div role="status">
              <p>{{ statusLabel }}</p>
              <p
                v-if="lastSyncedAt"
                class="text-txt-3 mt-1 text-[11px]"
              >
                {{
                  t('上次同步 {time}', {
                    time: formatDateTime(lastSyncedAt),
                  })
                }}
              </p>
            </div>
            <!-- 手动同步按钮：出现冲突时可重新核对两端版本。 -->
            <AppButton
              variant="primary"
              :disabled="busy"
              @click="run('sync')"
            >
              {{
                pending === 'sync'
                  ? t('同步中…')
                  : conflict
                    ? t('重新检查')
                    : t('立即同步')
              }}
            </AppButton>
          </div>
        </section>

        <!-- 冲突处理：列出两端连接数量，选择方向后另行确认。 -->
        <section
          v-if="conflict"
          class="settings-rows border-line rounded-card flex flex-col gap-3 border p-4"
        >
          <h3 class="text-[13px] font-semibold">
            {{
              t('本机 {local} 个连接，云端 {remote} 个连接', {
                local: conflict.localCount,
                remote: conflict.remoteCount,
              })
            }}
          </h3>
          <p
            v-if="conflict.otherAccount"
            class="text-amber"
          >
            {{ t('本机连接来自其他账号或服务，上传前请核对当前账号。') }}
          </p>
          <p class="text-txt-2 text-[11px] leading-relaxed">
            {{
              t(
                '请选择要保留的版本。另一端的连接配置会被覆盖，建议先在「备份与恢复」中导出本机连接。'
              )
            }}
          </p>
          <div class="flex flex-wrap gap-2">
            <!-- 冲突操作按钮：选择本机为准，确认后上传。 -->
            <AppButton
              :disabled="busy"
              @click="choice = 'local'"
              >{{ t('用本机覆盖云端') }}</AppButton
            >
            <!-- 冲突操作按钮：选择云端为准，确认后恢复。 -->
            <AppButton
              :disabled="busy"
              @click="choice = 'remote'"
              >{{ t('用云端替换本机') }}</AppButton
            >
          </div>
          <!-- 覆盖确认框：明确会丢失哪一端的信息，恢复前预览启动命令。 -->
          <AppConfirmDialog
            :open="Boolean(choice)"
            danger
            :title="
              choice === 'local' ? t('用本机覆盖云端') : t('用云端替换本机')
            "
            :description="
              choice === 'local'
                ? t(
                    '将覆盖账号 {name} 的云端连接，包括已保存的密码和启动命令。此操作无法撤销。',
                    { name: session.user.username }
                  )
                : t(
                    '本机同步范围内的连接将全部替换，云端为空时会清空这些连接。云端 SSH 启动命令会在连接时执行，请仅恢复可信配置。'
                  )
            "
            :confirm-label="
              choice === 'local' ? t('确认覆盖云端') : t('确认替换本机')
            "
            @close="choice = undefined"
            @confirm="choice && run('sync', choice)"
          >
            <div
              v-if="choice === 'remote' && conflict.startupCommands.length"
              class="scroll-thin mt-2 max-h-36 overflow-auto text-[11px] wrap-anywhere"
            >
              <h4>{{ t('请核对新增或变更的启动命令') }}</h4>
              <div
                v-for="(item, index) in conflict.startupCommands"
                :key="index"
                class="mt-2"
              >
                <strong>{{ item.name }}</strong>
                <pre class="bg-panel mt-1 p-1.5 whitespace-pre-wrap">{{
                  item.command
                }}</pre>
              </div>
            </div>
          </AppConfirmDialog>
        </section>
      </template>
    </template>
  </section>
</template>
