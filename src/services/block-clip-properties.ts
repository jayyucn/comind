/**
 * 复制路径的 properties 解析器：Block 的内联 property 快照 + fieldValue store 的实时缓存。
 *
 * 为什么单独成文件：复制时（`copyToClipboard`）和按 id 回库重取时（`resolveClipRefs`）
 * 都要把同一块属性渲染成剪贴板载荷里的 `properties` 记录。两处各写一遍解码逻辑必然会漂移
 * （一处改了 codec、另一处忘改 → 复制出来的属性类型对不上），所以抽成一份。
 */
import type { Block } from '../types/block'
import type { FieldValue } from '../types/field-value'
import { decodeFieldValueData } from '../utils/field-value-codec'

/** 能给出「某 block 的 field values」的最小接口（fieldValue store 的实现即满足） */
export interface BlockFieldValueSource {
  getBlockFieldValues: (blockId: string) => FieldValue[]
}

export type ClipboardPropsRecord = Record<string, { value: string; type: string }>

/**
 * block → 载荷里的 properties 记录。
 *
 * 取值优先级：fieldValue store 的实时缓存 → block 上的 `properties` 快照（DB 读回时只有这份）。
 * 都没有返回 null（载荷里显式写 null 而不是 `{}`，粘贴侧靠它区分「无属性」和「空属性」）。
 */
export function propsRecordOf(
  block: Block,
  source: BlockFieldValueSource,
): ClipboardPropsRecord | null {
  let props: FieldValue[] = source.getBlockFieldValues(block.id)
  if (props.length === 0 && block.properties && block.properties.length > 0) {
    props = block.properties
  }
  if (props.length === 0) return null

  const record: ClipboardPropsRecord = {}
  for (const p of props) {
    const value = decodeFieldValueData(p.value_json, p.value_type)
    record[p.key] = {
      value: typeof value === 'string' ? value : JSON.stringify(value),
      type: p.value_type,
    }
  }
  return record
}
