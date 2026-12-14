<script setup lang="ts">
import { computed, onMounted, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { storeToRefs } from 'pinia'
import { errorMessage } from '@/api/ssh'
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

type Action = 'initialize' | 'saveServer' | 'sync'
type Version = 'local' | 'remote'
const { t } = useI18n()
const cloud = useCloudStore()
const { session, conflict, lastSyncedAt } = storeToRefs(cloud)
const editing = shallowRef(false)
const server = shallowRef(cloud.server)
const pending = shallowRef<Action>()
const choice = shallowRef<Version>()
const busy = computed(
  () => Boolean(pending.value) || cloud.status === 'syncing'
)
const canSaveServer = computed(
  () =>
    IS_TAURI &&
    !busy.value &&
    !session.value &&
    Boolean(server.value.trim()) &&
    server.value.trim() !== cloud.server
)

async function copyServer(): Promise<void> {
  if (!session.value) return
  try {
    await copyText(session.value.server)
    toast.success(t('已复制到剪贴板'))
  } catch {
    toast.error(t('复制失败'))
  }
}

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

function toggleServer(): void {
  server.value = cloud.server
  editing.value = !editing.value
}

/** 同步冲突只能在预览两个版本并确认后覆盖。 */
async function run(action: Action, prefer?: Version): Promise<void> {
  if (!IS_TAURI || pending.value || (action !== 'initialize' && busy.value))
    return
  choice.value = undefined
  pending.value = action
  try {
    if (action === 'initialize') {
      await cloud.initialize()
    } else if (action === 'saveServer') {
      if (session.value) return
      await cloud.saveServer(server.value.trim())
      editing.value = false
      toast.success(t('服务器地址已保存'))
    } else {
      await cloud.sync(prefer)
      if (cloud.status === 'synced') toast.success(t('连接已同步'))
    }
  } catch (error) {
    const description = translateNativeMessage(errorMessage(error))
    if (action === 'sync')
      toast.error({ title: t('连接同步失败'), description })
    else toast.error(description)
  } finally {
    pending.value = undefined
  }
}

watch([session, conflict], () => {
  choice.value = undefined
})

// 头像切换账号后收起地址，避免显示上一会话的草稿。
watch(
  () => session.value?.user.id,
  () => {
    editing.value = false
  }
)

onMounted(() => void run('initialize'))
</script>

<template>
  <section
    class="settings-page scroll-thin text-txt flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5.5 text-xs"
    :aria-label="t('账号与同步')"
    :aria-busy="pending === 'initialize'"
  >
    <h2
      v-if="skinRuntime.layout !== 'twilight'"
      class="flex items-center gap-2 text-lg font-semibold"
    >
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
      <AppIcon
        name="lucide:loader-circle"
        class="motion-safe:animate-spin"
      />
      {{ t('读取中…') }}
    </p>
    <template v-else>
      <section class="settings-rows border-line rounded-card border">
        <div
          class="settings-row flex items-center justify-between gap-3 px-4 py-3"
        >
          <div class="flex items-center gap-2">
            <AppIcon
              name="lucide:user-round"
              class="text-txt-2"
              :size="15"
            />
            <p>{{ t('我的账号') }}</p>
          </div>
          <span class="text-txt-2 min-w-0 truncate">{{
            session?.user.username || t('未登录')
          }}</span>
        </div>
        <div class="settings-row border-line-soft border-t px-4 py-3">
          <button
            type="button"
            class="flex min-h-7 w-full cursor-pointer items-center gap-2 text-left"
            :aria-expanded="editing"
            aria-controls="cloud-server-editor"
            @click="toggleServer"
          >
            <AppIcon
              name="lucide:server"
              class="text-txt-2"
              :size="15"
            />
            <span class="flex-1 text-[13px]">{{ t('同步服务器') }}</span>
            <span class="text-txt-2">{{
              cloud.server ? t('已配置') : t('未配置')
            }}</span>
            <AppIcon
              name="lucide:chevron-right"
              class="text-txt-3 transition-transform"
              :class="editing && 'rotate-90'"
              :size="14"
            />
          </button>
          <div
            v-if="editing"
            id="cloud-server-editor"
            class="mt-2 flex min-w-0 items-center gap-2 pb-1"
          >
            <AppInput
              id="cloud-server"
              :model-value="session?.server ?? server"
              :aria-label="t('服务器地址')"
              class="settings-input flex-1"
              :readonly="Boolean(session)"
              :disabled="!IS_TAURI || (busy && !session)"
              inputmode="url"
              autocomplete="off"
              autocapitalize="none"
              :spellcheck="false"
              @update:model-value="server = $event"
              @keydown.enter.prevent="canSaveServer && run('saveServer')"
            />
            <AppButton
              v-if="session"
              @click="copyServer"
              >{{ t('复制') }}</AppButton
            >
            <AppButton
              v-else
              :disabled="!canSaveServer"
              @click="run('saveServer')"
            >
              {{ pending === 'saveServer' ? t('处理中…') : t('保存地址') }}
            </AppButton>
          </div>
        </div>
        <div
          v-if="session"
          class="settings-row border-line-soft flex flex-wrap items-center justify-between gap-3 border-t px-4 py-3"
        >
          <div role="status">
            <p>{{ statusLabel }}</p>
            <p
              v-if="lastSyncedAt"
              class="text-txt-3 mt-1 text-[11px]"
            >
              {{ t('上次同步 {time}', { time: formatDateTime(lastSyncedAt) }) }}
            </p>
          </div>
          <AppButton
            variant="primary"
            :disabled="busy"
            @click="run('sync')"
          >
            {{
              pending === 'sync'
                ? t('同步中…')
                : conflict || cloud.status === 'conflict'
                  ? t('重新检查')
                  : t('立即同步')
            }}
          </AppButton>
        </div>
      </section>

      <template v-if="session">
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
