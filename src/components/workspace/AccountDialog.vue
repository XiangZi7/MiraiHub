<script setup lang="ts">
import { computed, onMounted, reactive, shallowRef, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { errorMessage, isAppError } from '@/api/ssh'
import AppButton from '@/components/ui/AppButton.vue'
import AppDialog from '@/components/ui/AppDialog.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppInput from '@/components/ui/AppInput.vue'
import AppSegmentGroup from '@/components/ui/AppSegmentGroup.vue'
import BrandLogo from '@/components/ui/BrandLogo.vue'
import BrandWordmark from '@/components/ui/BrandWordmark.vue'
import IconButton from '@/components/ui/IconButton.vue'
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
const fieldId = useId()
const revealed = shallowRef<keyof typeof form>()
const pending = shallowRef<'read' | 'login' | 'logout'>()
const needsRecovery = shallowRef(false)
const busy = computed(
  () => Boolean(pending.value) || cloud.status === 'syncing'
)
const showAccount = computed(
  () => needsRecovery.value || (cloud.session && pending.value !== 'login')
)
const title = computed(() =>
  showAccount.value
    ? t('我的账号')
    : register.value
      ? t('注册账号')
      : t('登录账号')
)

const fields = computed(() => {
  const rows = [
    {
      key: 'server',
      label: t('服务器地址'),
      icon: 'lucide:server',
      secret: false,
      autocomplete: 'off',
    },
    {
      key: 'username',
      label: t('用户名'),
      icon: 'lucide:user-round',
      secret: false,
      autocomplete: 'username',
    },
    {
      key: 'password',
      label: t('密码'),
      icon: 'lucide:lock-keyhole',
      secret: true,
      autocomplete: register.value ? 'new-password' : 'current-password',
    },
    {
      key: 'confirmation',
      label: t('确认密码'),
      icon: 'lucide:shield-check',
      secret: true,
      autocomplete: 'new-password',
    },
  ] as const
  return rows.filter(row =>
    row.key === 'server'
      ? !cloud.server
      : row.key !== 'confirmation' || register.value
  )
})

function clearPasswords(): void {
  revealed.value = undefined
  form.password = ''
  form.confirmation = ''
}

function switchMode(create: boolean): void {
  if (register.value === create || busy.value) return
  clearPasswords()
  register.value = create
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
    class="account-dialog"
    :title="title"
    trap-focus
    @close="emit('close')"
  >
    <template #header="{ titleId }">
      <h2
        :id="titleId"
        class="sr-only"
      >
        {{ title }}
      </h2>
      <header class="account-controls">
        <IconButton
          icon="lucide:circle-help"
          :size="17"
          :title="t('帮助与快捷键')"
          @click="emit('help')"
        />
        <IconButton
          icon="lucide:x"
          :size="16"
          :title="t('关闭')"
          @click="emit('close')"
        />
      </header>
    </template>

    <div class="account-content">
      <div class="account-brand">
        <BrandLogo
          :size="54"
          class="account-logo"
        />
        <BrandWordmark class="account-wordmark" />
      </div>
      <div
        v-if="showAccount"
        class="flex flex-col gap-4 text-center text-xs"
      >
        <template v-if="needsRecovery">
          <p>{{ t('可解锁系统钥匙串后重试，或退出登录以清除本机会话。') }}</p>
          <AppButton
            :disabled="busy"
            variant="primary"
            @click="refresh"
          >
            {{ t('重试') }}
          </AppButton>
        </template>
        <strong
          v-else
          class="text-txt text-sm wrap-anywhere"
        >
          {{ cloud.session?.user.username }}
        </strong>
        <AppButton
          :disabled="busy"
          @click="logout"
        >
          {{ pending === 'logout' ? t('处理中…') : t('退出登录') }}
        </AppButton>
      </div>
      <form
        v-else
        class="account-form"
        @submit.prevent="submit"
      >
        <AppSegmentGroup
          class="account-mode"
          role="group"
          :aria-label="t('我的账号')"
        >
          <button
            type="button"
            :disabled="busy"
            :aria-pressed="!register"
            @click="switchMode(false)"
          >
            {{ t('登录账号') }}
          </button>
          <button
            type="button"
            :disabled="busy"
            :aria-pressed="register"
            @click="switchMode(true)"
          >
            {{ t('注册账号') }}
          </button>
        </AppSegmentGroup>

        <fieldset
          class="account-fields"
          :style="{ '--account-rows': fields.length }"
          :disabled="!IS_TAURI || pending === 'login'"
        >
          <div
            v-for="(field, index) in fields"
            :key="field.key"
            class="account-row"
          >
            <label :for="fieldId + field.key">
              <AppIcon
                :name="field.icon"
                :size="16"
              />
              {{ field.label }}
            </label>
            <AppInput
              :id="fieldId + field.key"
              v-model="form[field.key]"
              :type="
                field.secret && field.key !== revealed ? 'password' : 'text'
              "
              :name="field.key"
              :inputmode="field.key === 'server' ? 'url' : 'text'"
              :autofocus="index === 0"
              :autocomplete="field.autocomplete"
              :maxlength="field.key === 'username' ? 32 : undefined"
              :readonly="pending === 'read'"
              autocapitalize="none"
              :spellcheck="false"
              required
            />
            <IconButton
              v-if="field.secret"
              :aria-controls="fieldId + field.key"
              :icon="revealed === field.key ? 'lucide:eye-off' : 'lucide:eye'"
              :title="revealed === field.key ? t('隐藏密码') : t('显示密码')"
              :aria-pressed="revealed === field.key"
              :size="16"
              @mousedown.prevent
              @click="revealed = revealed === field.key ? undefined : field.key"
            />
          </div>
        </fieldset>
        <AppButton
          type="submit"
          variant="primary"
          class="account-submit"
          :disabled="busy || !IS_TAURI"
        >
          <AppIcon
            v-if="pending === 'login'"
            class="motion-safe:animate-spin"
            name="lucide:loader-circle"
          />
          {{
            pending === 'login'
              ? t('处理中…')
              : register
                ? t('注册并同步')
                : t('登录并同步')
          }}
        </AppButton>
      </form>
    </div>
  </AppDialog>
</template>

<style scoped>
.account-dialog :deep(.overlay-surface) {
  max-width: 382px;
  border-radius: 20px;
}
.account-controls {
  pointer-events: none;
  position: absolute;
  z-index: 1;
  inset: 10px 10px auto;
  display: flex;
  justify-content: space-between;
}
.account-controls .icon-btn {
  pointer-events: auto;
  border-radius: 50%;
}
.account-content {
  padding: 12px 10px;
}
.account-brand {
  display: grid;
  justify-items: center;
  gap: 13px;
  margin-bottom: 24px;
}
.account-logo {
  box-shadow: 0 5px 16px
    color-mix(in srgb, var(--color-accent) 20%, transparent);
}
.account-wordmark {
  width: 106px;
}
.account-form {
  display: grid;
  gap: 18px;
}
.account-mode {
  display: flex;
  padding: 2px;
  border-radius: 9px;
  background: var(--track, var(--color-card));
  box-shadow: inset 0 0 0 1px var(--color-line-soft);
}
.account-mode button {
  min-width: 0;
  flex: 1;
  padding: 6px;
  border-radius: 7px;
  color: var(--color-txt-2);
  font-size: 13px;
  line-height: 18px;
  font-weight: 500;
  cursor: pointer;
}
.account-mode button:is(:hover, [aria-pressed='true']) {
  color: var(--color-txt);
}
.account-mode:not(.segment-track) button[aria-pressed='true'] {
  background: var(--color-raised);
}
.account-dialog button:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}
.account-fields {
  --row-height: 46px;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  grid-auto-rows: var(--row-height);
  height: calc(var(--row-height) * var(--account-rows) + 2px);
  min-width: 0;
  overflow: hidden;
  border-radius: 12px;
  border: 1px solid var(--color-line-strong);
  background: var(--color-card);
  transition:
    height var(--motion-panel),
    border-color 150ms ease,
    box-shadow 150ms ease;
}
.account-fields:focus-within {
  border-color: color-mix(in srgb, var(--color-accent) 75%, transparent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-accent) 13%, transparent);
}
.account-row {
  grid-column: 1 / -1;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  grid-template-columns: subgrid;
  align-items: center;
  margin: 0 10px 0 14px;
}
.account-row + .account-row {
  border-top: 1px solid var(--color-line-soft);
}
.account-row label {
  display: flex;
  align-items: center;
  gap: 10px;
  cursor: text;
  font-size: 13px;
  color: var(--color-txt-2);
}
.account-row:focus-within label {
  color: var(--color-txt);
}
.account-row:focus-within label svg {
  color: var(--color-accent);
}
.account-row :deep(input) {
  grid-column: 2 / -1;
  grid-row: 1;
  height: 44px;
  font-size: 13px;
  color: var(--color-txt);
  background: transparent;
  padding-inline: 14px 4px;
  border: none;
  box-shadow: none;
}
.account-row:has(.icon-btn) :deep(input) {
  grid-column-end: 3;
}
.account-row :deep(input::-ms-reveal) {
  display: none;
}
.account-content .account-submit {
  min-height: 40px;
  border-radius: 10px;
  font-size: 14px;
  font-weight: 600;
}

@media (prefers-reduced-motion: reduce) {
  .account-fields {
    transition: none;
  }
}
</style>
