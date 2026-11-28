<script setup lang="ts">
/**
 * DividerRender - 分割线块的唯一界面（无编辑态）
 *
 * 纯视觉章节断点：content 恒为空，不承载文字、标签或字段。
 * 点击不激活编辑器、不进块选区；删除走入口菜单的通用「删除」项。
 */
withDefaults(defineProps<{
  blockId: string
  content: string
  showPlaceholder?: boolean
  blockFormat?: Record<string, unknown>
  fieldValues?: Record<string, unknown>
}>(), {
  showPlaceholder: false,
  blockFormat: undefined,
  fieldValues: undefined,
})
</script>

<template>
  <div
    class="divider-render"
    role="separator"
    aria-orientation="horizontal"
    :data-block-id="blockId"
  />
</template>
