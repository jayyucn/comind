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
  setupBlock() {
    return {
      // 点击不激活编辑器、不进块选区：纯装饰不承载焦点（设计树 #11）
      onContentMousedown: () => true,
      onContentClick: () => true,
      onContentMouseup: () => true,
    }
  },
}

register(dividerHandler)
