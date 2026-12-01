import type { Editor } from '@tiptap/core'
import { Extension } from '@tiptap/core'

import { hasModalOpen } from '../composables/useModalKeyboard'
import { isCalloutShortcut } from '../utils/callout'
import { isDividerShortcut } from '../utils/divider'
import { docToText } from '../utils/editor-text'
import { inlineMarksToHtml } from '../utils/inline-marks'

const EnterAsBlockExtension = Extension.create({
  name: 'enterAsBlock',

  addKeyboardShortcuts() {
    return {
      Enter: ({ editor }) => {
        if (hasModalOpen()) return false

        // 空段落输入 `---` 后回车：整段转分割线，光标交给其后的新空段落
        if (isDividerShortcut(docToText(editor.state.doc))) {
          editor.view.dom.dispatchEvent(new CustomEvent('enter-as-block', {
            bubbles: true,
            detail: { type: 'toDivider' }
          }))
          return true
        }

        editor.view.dom.dispatchEvent(new CustomEvent('enter-as-block', {
          bubbles: true,
          detail: { type: 'split', pos: editor.state.selection.from }
        }))
        return true
      },

      // 空段落输入 `---` 后空格：同上，且这个空格本身不落到文档里
      Space: ({ editor }) => {
        if (hasModalOpen()) return false
        const text = docToText(editor.state.doc)
        if (isDividerShortcut(text)) {
          editor.view.dom.dispatchEvent(new CustomEvent('enter-as-block', {
            bubbles: true,
            detail: { type: 'toDivider' }
          }))
          return true
        }
        // 空段落输入 `|` 后空格：块转高亮（ADR-0063），`|` 与空格都不落库
        if (isCalloutShortcut(text)) {
          editor.view.dom.dispatchEvent(new CustomEvent('enter-as-block', {
            bubbles: true,
            detail: { type: 'toCallout' }
          }))
          return true
        }
        return false
      },

      'Shift-Enter': ({ editor }) => {
        return editor.commands.setHardBreak()
      },

      Backspace: ({ editor }) => {
        // 检查是否有斜杠命令菜单或其他模态框打开
        if (hasModalOpen()) return false

        const { $from, from, to} = editor.state.selection
        // 落库口径（含 hardBreak 的 `\n`）：用 getText 会把「只有硬换行」的块判成空块
        // 而走删除分支，段内换行的块在行首退格就被整块删掉。
        const content = docToText(editor.state.doc)

        if (content.length === 0 || ($from.parentOffset === 0 && from === to)) {
          // 先尝试删除 between 属性（无论内容是否为空）
          const deleteEvent = new CustomEvent('delete-between-property', {
            bubbles: true,
            cancelable: true,
            detail: {}
          })
          editor.view.dom.dispatchEvent(deleteEvent)

          // 如果事件被取消，说明成功删除了属性，不执行其他操作
          if (deleteEvent.defaultPrevented) {
            return true
          }

          // 如果内容为空，执行 delete，否则执行 merge
          if (content.length === 0) {
            editor.view.dom.dispatchEvent(new CustomEvent('enter-as-block', {
              bubbles: true,
              detail: { type: 'delete' }
            }))
          } else {
            editor.view.dom.dispatchEvent(new CustomEvent('enter-as-block', {
              bubbles: true,
              detail: { type: 'merge' }
            }))
          }
          return true
        }
        return false
      },

      // Delete 在行尾：若下方紧邻无文本编辑态叶块（image / divider），交给块侧
      // 把它置为块选区（不合并文本、不直删）。用 cancelable 事件让块侧决定是否接管
      // ——不是这两类块时保持原生 no-op。
      Delete: ({ editor }) => {
        if (hasModalOpen()) return false
        const { $from, empty } = editor.state.selection
        if (!empty || $from.parentOffset < $from.parent.content.size) return false
        const event = new CustomEvent('delete-next-block', { bubbles: true, cancelable: true })
        editor.view.dom.dispatchEvent(event)
        return event.defaultPrevented
      },

      Tab: ({ editor }) => {
        if (hasModalOpen()) return false

        editor.view.dom.dispatchEvent(new CustomEvent('enter-as-block', {
          bubbles: true,
          detail: { type: 'indent' }
        }))
        return true
      },

      'Shift-Tab': ({ editor }) => {
        if (hasModalOpen()) return false

        editor.view.dom.dispatchEvent(new CustomEvent('enter-as-block', {
          bubbles: true,
          detail: { type: 'outdent' }
        }))
        return true
      },

      ArrowUp: ({ editor }) => {
        if (hasModalOpen()) return false

        // 词处理器模型：光标在块的首行（而非仅 offset 0）时向上跨块。
        // 单行块任意列按 ArrowUp 都应上移（修复「B 末尾按 ArrowUp 只回到 B 开头」）。
        if (editor.view.endOfTextblock('up')) {
          const x = editor.view.coordsAtPos(editor.state.selection.head).left
          editor.view.dom.dispatchEvent(new CustomEvent('enter-as-block', {
            bubbles: true,
            detail: { type: 'moveUp', x }
          }))
          return true
        }
        return false
      },

      ArrowDown: ({ editor }) => {
        if (hasModalOpen()) return false

        // 词处理器模型：光标在块的末行（而非仅 offset === size）时向下跨块。
        if (editor.view.endOfTextblock('down')) {
          const x = editor.view.coordsAtPos(editor.state.selection.head).left
          editor.view.dom.dispatchEvent(new CustomEvent('enter-as-block', {
            bubbles: true,
            detail: { type: 'moveDown', x }
          }))
          return true
        }
        return false
      },
      ArrowLeft: ({editor}) => {
        if (hasModalOpen()) return false

         if (editor.view.endOfTextblock('left')) {
          const x = editor.view.coordsAtPos(editor.state.selection.head).left
          editor.view.dom.dispatchEvent(new CustomEvent('enter-as-block', {
            bubbles: true,
            detail: { type: 'moveLeft', x }
          }))
          return true
        }
        return false
      },
      ArrowRight: ({editor}) => {
        if (hasModalOpen()) return false

         if (editor.view.endOfTextblock('right')) {
          const x = editor.view.coordsAtPos(editor.state.selection.head).left
          editor.view.dom.dispatchEvent(new CustomEvent('enter-as-block', {
            bubbles: true,
            detail: { type: 'moveRight', x }
          }))
          return true
        }
        return false
      },

      Escape: ({ editor }) => {
        if (hasModalOpen()) return false

        editor.view.dom.dispatchEvent(new CustomEvent('enter-as-block', {
          bubbles: true,
          detail: { type: 'exitEdit' }
        }))
        return true
      },

      'Mod-s': ({ editor }) => {
        // 保存快捷键不受模态层影响
        editor.view.dom.dispatchEvent(new CustomEvent('enter-as-block', {
          bubbles: true,
          detail: { type: 'save' }
        }))
        return true
      },

      'Mod-1': ({ editor }) => {
        if (hasModalOpen()) return false
        applyHeading(editor, 1)
        return true
      },

      'Mod-2': ({ editor }) => {
        if (hasModalOpen()) return false
        applyHeading(editor, 2)
        return true
      },

      'Mod-3': ({ editor }) => {
        if (hasModalOpen()) return false
        applyHeading(editor, 3)
        return true
      },

      'Mod-4': ({ editor }) => {
        if (hasModalOpen()) return false
        applyHeading(editor, 4)
        return true
      },

      'Mod-5': ({ editor }) => {
        if (hasModalOpen()) return false
        applyHeading(editor, 5)
        return true
      },

      'Mod-6': ({ editor }) => {
        if (hasModalOpen()) return false
        applyHeading(editor, 6)
        return true
      },
    }
  }
})

function applyHeading(editor: Editor, level: number) {
  // 落库口径（含 hardBreak 的 `\n`）；setContent 收到字符串时按 HTML 解析，
  // 所以换行与 `<` 都要先过 inlineMarksToHtml（`\n` → `<br>` + 转义），否则一按 Mod-1 就丢换行。
  const content = docToText(editor.state.doc)
  const headingPrefix = '#'.repeat(level) + ' '

  const headingMatch = content.match(/^#{1,6}\s+/)
  const next = headingMatch
    ? content.replace(/^#{1,6}\s+/, headingPrefix)
    : headingPrefix + content
  editor.chain().setContent(inlineMarksToHtml(next, [])).focus().run()
}

export default EnterAsBlockExtension
