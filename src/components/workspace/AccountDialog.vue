<script setup lang="ts">
import { computed, onMounted, reactive, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { errorMessage, isAppError } from '@/api/ssh'
import AppButton from '@/components/ui/AppButton.vue'
import AppDialog from '@/components/ui/AppDialog.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppInput from '@/components/ui/AppInput.vue'
import { toast } from '@/composables/useToast'
import { translateNativeMessage } from '@/i18n/native'
import { useCloudStore } from '@/stores/cloud'
import { IS_TAURI } from '@/utils/window'

const { t } = useI18n()
const emit = defineEmits<{ close: []; help: [] }>()
const cloud = useCloudStore()
const form = reactive({
  server: '',
  username: '',
  password: '',
  confirmation: '',
})
const register = shallowRef(false)
const pending = shallowRef<'read' | 'login' | 'logout'>()
const needsRecovery = shallowRef(false)
const busy = computed(
  () => Boolean(pending.value) || cloud.status === 'syncing'
)
const title = computed(() =>
  cloud.session || needsRecovery.value || pending.value === 'read'
    ? t('我的账号')
    : register.value
      ? t('注册账号')
      : t('登录账号')
)

function clearPasswords(): void {
  form.password = ''
  form.confirmation = ''
}

function switchMode(): void {
  clearPasswords()
  register.value = !register.value
}

/** 只读取当前设备的会话，打开头像不触发额外的网络同步。 */
async function refresh(): Promise<void> {
  if (!IS_TAURI || pending.value) return
  pending.value = 'read'
  needsRecovery.value = false
  try {
    await cloud.refreshSession()
  } catch (error) {
    needsRecovery.value =
      isAppError(error) && (error.kind === 'internal' || error.kind === 'io')
    toast.error(translateNativeMessage(errorMessage(error)))
  } finally {
    pending.value = undefined
  }
}

function validate(server: string): string {
  if (!server) return t('请填写服务器地址')
  if (!/^[a-zA-Z0-9_-]{3,32}$/.test(form.username.trim()))
    return t('用户名需为 3 至 32 位英文字母、数字、下划线或短横线')
  const length = [...form.password].length
  if (length < 8 || length > 128) return t('密码长度需为 8 至 128 个字符')
  if (register.value && form.password !== form.confirmation)
    return t('两次输入的密码不一致')
  return ''
}

async function submit(): Promise<void> {
  if (!IS_TAURI || busy.value || cloud.session) return
  const server = cloud.server || form.server.trim()
  const problem = validate(server)
  if (problem) {
    toast.warning(problem)
    return
  }
  pending.value = 'login'
  try {
    const login = cloud.login(
      server,
      form.username.trim(),
      form.password,
      register.value
    )
    clearPasswords()
    await login
    if (cloud.conflict)
      toast.warning(t('连接同步已暂停，请在设置中选择要保留的版本'))
    else toast.success(register.value ? t('注册成功，已登录') : t('登录成功'))
    emit('close')
  } catch (error) {
    const description = translateNativeMessage(errorMessage(error))
    if (cloud.session) toast.error({ title: t('连接同步失败'), description })
    else toast.error(description)
  } finally {
    pending.value = undefined
  }
}

async function logout(): Promise<void> {
  if (!IS_TAURI || busy.value) return
  pending.value = 'logout'
  try {
    await cloud.logout()
    toast.success(t('已退出登录'))
    emit('close')
  } catch (error) {
    toast.error(translateNativeMessage(errorMessage(error)))
  } finally {
    if (!cloud.session) needsRecovery.value = false
    pending.value = undefined
  }
}

// 设置窗口更换服务时，要求重新输入密码，避免将旧密码发往另一台服务器。
watch(() => cloud.server, clearPasswords)
onMounted(refresh)
</script>

<template>
  <AppDialog
    :title="title"
    trap-focus
    @close="emit('close')"
  >
    <p
      v-if="pending === 'read'"
      role="status"
      class="text-txt-2 py-3 text-center text-xs"
    >
      {{ t('读取中…') }}
    </p>
    <div
      v-else-if="needsRecovery"
      class="flex flex-col gap-3 text-xs"
    >
      <p>{{ t('可解锁系统钥匙串后重试，或退出登录以清除本机会话。') }}</p>
      <AppButton
        :disabled="busy"
        @click="refresh"
        >{{ t('重试') }}</AppButton
      >
    </div>
    <div
      v-else-if="cloud.session"
      class="flex items-center gap-3 py-1"
    >
      <AppIcon
        name="lucide:user-round"
        :size="18"
        class="text-accent"
      />
      <strong class="text-txt text-sm wrap-anywhere">{{
        cloud.session.user.username
      }}</strong>
    </div>
    <form
      v-else
      class="account-form"
      @submit.prevent="submit"
    >
      <fieldset
        class="flex min-w-0 flex-col gap-3 text-xs"
        :disabled="busy || !IS_TAURI"
      >
        <label
          v-if="!cloud.server"
          class="flex flex-col gap-1.5"
        >
          {{ t('服务器地址') }}
          <AppInput
            v-model="form.server"
            inputmode="url"
            autocomplete="off"
            autocapitalize="none"
            :spellcheck="false"
            required
          />
        </label>
        <label class="flex flex-col gap-1.5">
          {{ t('用户名') }}
          <AppInput
            v-model="form.username"
            autocomplete="username"
            autocapitalize="none"
            :spellcheck="false"
            maxlength="32"
            required
          />
        </label>
        <label class="flex flex-col gap-1.5">
          {{ t('密码') }}
          <AppInput
            v-model="form.password"
            type="password"
            :autocomplete="register ? 'new-password' : 'current-password'"
            required
          />
        </label>
        <label
          v-if="register"
          class="flex flex-col gap-1.5"
        >
          {{ t('确认密码') }}
          <AppInput
            v-model="form.confirmation"
            type="password"
            autocomplete="new-password"
            required
          />
        </label>
        <AppButton
          type="submit"
          variant="primary"
          :disabled="busy || !IS_TAURI"
        >
          {{
            pending === 'login'
              ? t('处理中…')
              : register
                ? t('注册并同步')
                : t('登录并同步')
          }}
        </AppButton>
      </fieldset>
    </form>
    <template #footer>
      <AppButton
        variant="ghost"
        size="sm"
        @click="emit('help')"
      >
        {{ t('帮助与快捷键') }}
      </AppButton>
      <div class="flex-1" />
      <AppButton
        v-if="cloud.session || needsRecovery"
        size="sm"
        :disabled="busy"
        @click="logout"
      >
        {{ pending === 'logout' ? t('处理中…') : t('退出登录') }}
      </AppButton>
      <AppButton
        v-else-if="pending !== 'read'"
        size="sm"
        variant="ghost"
        :disabled="busy"
        @click="switchMode"
      >
        {{ register ? t('已有账号，去登录') : t('注册账号') }}
      </AppButton>
    </template>
  </AppDialog>
</template>
