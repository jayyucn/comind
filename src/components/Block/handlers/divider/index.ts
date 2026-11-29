import { Minus } from 'lucide-vue-next'

import { useBlockRegistry } from '../../../../composables/useBlockRegistry'
import type { BlockTypeHandler } from '../../../../types/block-type'
import DividerRender from './DividerRender.vue'

const { register } = useBlockRegistry()

const dividerHandler: BlockTypeHandler = {
  type: 'divider',
  label: 'Divider',
  entryIcon: Minus,
  entryLabel: '分割线',
  // 无编辑态：editor/render 共用同一个组件（照 ADR-0037 image 块先例）
  editorComponent: DividerRender,
  renderComponent: DividerRender,
  // 点击语义归 DividerRender 自身（块选区 / 边缘落光标），外壳默认的
  // mousedown/click 链路对它不适用 —— 组件内 stopPropagation 即可，
  // 不再用「钩子返回 true」把事件吞掉（那样连块选区也一起没了）。
}

register(dividerHandler)
