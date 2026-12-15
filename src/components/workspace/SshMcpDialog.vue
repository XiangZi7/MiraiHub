<script setup lang="ts">
import { computed, reactive, shallowRef } from 'vue'
import { useI18n } from 'vue-i18n'
import * as mcp from '@/api/codex-mcp'
import { errorMessage } from '@/api/ssh'
import AppButton from '@/components/ui/AppButton.vue'
import AppCheckbox from '@/components/ui/AppCheckbox.vue'
import AppDialog from '@/components/ui/AppDialog.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import { useCodexPrompt } from '@/composables/useCodexPrompt'
import { toast } from '@/composables/useToast'
import { translateNativeMessage } from '@/i18n/native'
import { copyText } from '@/utils/clipboard'

const props = defineProps<{
  sessionId: string
  name: string
  address: string
  initial?: mcp.Grant
  limited: boolean
}>()
const emit = defineEmits<{ close: []; changed: [grant?: mcp.Grant] }>()
const { t } = useI18n()
const { copyPrompt } = useCodexPrompt()
const grant = shallowRef(props.initial)
const busy = shallowRef(false)
const denied = { read: false, create: false, update: false, delete: false }
const permissions = reactive<mcp.Permissions>({
  ...(props.initial?.permissions ?? denied),
})
const options = computed(
  () =>
    [
      { key: 'read', label: t('读取文件') },
      { key: 'create', label: t('新建文件') },
      { key: 'update', label: t('修改文件') },
      { key: 'delete', label: t('删除文件') },
    ] as const
)
const changed = computed(() =>
  options.value.some(
    ({ key }) => permissions[key] !== grant.value?.permissions[key]
  )
)
const summary = computed(() =>
  options.value
    .filter(({ key }) => grant.value?.permissions[key])
    .map(({ label }) => label)
    .join(' · ')
)

/** 开通只绑定这一条在线会话。修改已有项时附带原标识，防止把已撤销的授权重新打开。 */
async function run(action: 'save' | 'copy' | 'revoke'): Promise<void> {
  if (busy.value) return
  const previous = grant.value
  busy.value = true
  try {
    if (action === 'save') {
      grant.value = await mcp.grant(
        { kind: 'ssh', sessionId: props.sessionId, root: '/' },
        { ...permissions },
        previous?.id
      )
      emit('changed', grant.value)
      toast.success(previous ? t('权限已更新') : t('已开通授权'))
    } else if (action === 'copy' && previous) {
      await copyText(await mcp.config(previous.id))
      toast.success(t('Codex 配置已复制'))
    } else if (action === 'revoke' && previous) {
      await mcp.revoke(previous.id)
      grant.value = undefined
      Object.assign(permissions, denied)
      emit('changed', undefined)
      toast.success(t('授权已撤销'))
    }
  } catch (error) {
    toast.error(
      action === 'copy'
        ? t('复制失败')
        : translateNativeMessage(errorMessage(error))
    )
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <Teleport to="body">
    <AppDialog
      title="Codex MCP"
      class="ssh-mcp-dialog"
      trap-focus
      @close="!busy && emit('close')"
    >
      <div class="text-txt grid gap-4 text-xs">
        <!-- 名称和登录地址同时显示，避免右键后台标签时误认当前活动连接。 -->
        <div class="flex min-w-0 items-center gap-2.5">
          <span
            class="mcp-machine-icon text-accent bg-accent/10 grid size-9 shrink-0 place-items-center rounded-lg"
          >
            <AppIcon
              name="lucide:terminal"
              :size="19"
            />
          </span>
          <div class="min-w-0 flex-1">
            <p
              class="truncate text-[13px] font-semibold"
              :title="name"
            >
              {{ name }}
            </p>
            <p class="text-txt-2 mt-0.5 wrap-anywhere tabular-nums">
              {{ address }}
            </p>
          </div>
          <span
            class="mcp-state flex shrink-0 items-center gap-1.5 text-[11px]"
            role="status"
            :class="grant ? 'text-success' : 'text-txt-2'"
          >
            <span class="size-1.5 rounded-full bg-current" />{{
              grant ? t('已开启') : t('未开启')
            }}
          </span>
        </div>
        <fieldset
          :aria-label="t('允许的操作')"
          class="mcp-permissions border-line bg-card grid min-w-0 gap-3 rounded-lg border p-3"
        >
          <div class="flex items-center justify-between gap-2">
            <span class="font-medium">{{ t('允许的操作') }}</span>
            <span class="text-txt-2 flex items-center gap-1 text-[11px]">
              <AppIcon
                name="lucide:folder-open"
                :size="13"
              />{{ t('全部路径') }}
            </span>
          </div>
          <div
            class="mcp-options flex flex-wrap items-center justify-between gap-3"
          >
            <AppCheckbox
              v-for="op in options"
              :key="op.key"
              v-model="permissions[op.key]"
              :label="op.label"
              :disabled="busy"
            />
          </div>
        </fieldset>
        <!-- 范围说明和接入步骤分开显示，避免把含令牌的配置当成提示词。 -->
        <div
          class="mcp-notes text-txt-2 grid gap-1.5 text-[11px] leading-relaxed"
        >
          <div class="flex items-start gap-2">
            <AppIcon
              name="lucide:shield-check"
              :size="14"
              class="mt-0.5 shrink-0"
            />
            <div class="min-w-0">
              <p>
                {{
                  t('该账号能访问的文本文件可能含密钥，SSH 断开后授权失效。')
                }}
              </p>
              <p v-if="limited">
                {{ t('单独授权的目录仍然有效，可在设置中管理。') }}
              </p>
            </div>
          </div>
          <div
            v-if="grant"
            class="flex items-start gap-2"
          >
            <AppIcon
              name="lucide:settings-2"
              :size="14"
              class="mt-0.5 shrink-0"
            />
            <div class="min-w-0">
              <i18n-t
                keypath="将配置写入 {path} 后重新加载 MCP。"
                tag="p"
                scope="global"
              >
                <template #path
                  ><code class="wrap-anywhere"
                    >~/.codex/config.toml</code
                  ></template
                >
              </i18n-t>
              <p>{{ t('配置含令牌，聊天时请用「复制提示词」。') }}</p>
            </div>
          </div>
        </div>
      </div>
      <template #footer>
        <div class="flex w-full flex-wrap items-center justify-end gap-2">
          <AppButton
            v-if="grant"
            size="sm"
            variant="ghost"
            class="mcp-revoke text-danger mr-auto"
            :disabled="busy"
            @click="run('revoke')"
            >{{ t('撤销授权') }}</AppButton
          >
          <template v-if="grant && !changed">
            <AppButton
              class="px-3 text-xs"
              :disabled="busy"
              :title="t('配置含访问令牌，仅用于本机配置文件')"
              @click="run('copy')"
            >
              <AppIcon
                name="lucide:copy"
                :size="13"
              />{{ t('复制配置') }}
            </AppButton>
            <AppButton
              variant="primary"
              class="px-3 text-xs"
              :disabled="busy"
              @click="copyPrompt(grant.id, summary)"
            >
              <AppIcon
                name="lucide:message-square-text"
                :size="13"
              />
              {{ t('复制提示词') }}
            </AppButton>
          </template>
          <template v-else>
            <AppButton
              class="px-3 text-xs"
              :disabled="busy"
              @click="emit('close')"
              >{{ t('取消') }}</AppButton
            >
            <AppButton
              variant="primary"
              class="px-3 text-xs"
              :disabled="busy || !Object.values(permissions).some(Boolean)"
              @click="run('save')"
            >
              <AppIcon
                :name="busy ? 'lucide:loader-circle' : 'lucide:shield-check'"
                :class="busy && 'motion-safe:animate-spin'"
                :size="14"
              />
              {{ grant ? t('保存权限') : t('开通授权') }}
            </AppButton>
          </template>
        </div>
      </template>
    </AppDialog>
  </Teleport>
</template>
