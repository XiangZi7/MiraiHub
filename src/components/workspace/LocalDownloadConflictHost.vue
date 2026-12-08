<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import FileConflictDialog from '@/components/workspace/FileConflictDialog.vue'
import { useLocalDownloadBatch } from '@/composables/useLocalDownloadBatch'

const { t } = useI18n()
const { conflict, always, decide } = useLocalDownloadBatch()
</script>

<template>
  <FileConflictDialog
    v-model:always="always"
    :open="Boolean(conflict)"
    :file-name="conflict?.name ?? ''"
    :directory="conflict?.directory"
    :remaining="conflict?.remaining ?? 0"
    :allow-overwrite="conflict?.allowOverwrite ?? false"
    :overwrite-label="t('覆盖')"
    :cancel-label="t('files.cancelBatch')"
    local
    allow-rename
    @overwrite="decide('overwrite')"
    @rename="decide('rename')"
    @skip="decide('skip')"
    @cancel="decide('cancel')"
  />
</template>
