import {devApi, devBody, type DevScope} from './developer'

export type AttachmentRef = {id: string}
export type Attachment = AttachmentRef & {
  name: string
  kind: 'image' | 'text' | 'document'
  mime_type: string
  size: number
  digest: string
}

export const MAX_ATTACHMENTS = 5
export const MAX_IMAGE_BYTES = 2_000_000
export const MAX_TEXT_BYTES = 1_000_000
export const MAX_TOTAL_BYTES = 5_000_000

export const attachmentRefs = (items: AttachmentRef[]) => items.map(({id}) => ({id}))

function classifyAttachmentFile(file: File): 'image' | 'document' | 'text' {
  if (file.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(file.name)) {
    return 'image'
  }
  if (
    file.type === 'application/pdf' ||
    /officedocument|msword|ms-excel|ms-powerpoint/i.test(file.type) ||
    /\.(pdf|docx?|pptx?|xlsx?|ipynb)$/i.test(file.name)
  ) {
    return 'document'
  }
  return 'text'
}

export function validateAttachmentFiles(files: File[], existingCount = 0) {
  const remaining = Math.max(0, MAX_ATTACHMENTS - existingCount)
  if (remaining === 0) {
    throw Error(`附件已达 ${MAX_ATTACHMENTS} 个上限，请先移除部分附件后再添加。`)
  }
  if (!files.length) {
    throw Error(`请选择 1–${remaining} 个附件`)
  }
  if (files.length > remaining) {
    throw Error(
      existingCount > 0
        ? `当前最多还可添加 ${remaining} 个附件（上限 ${MAX_ATTACHMENTS} 个）。`
        : `一次最多上传 ${MAX_ATTACHMENTS} 个附件。`,
    )
  }
  let totalBytes = 0
  for (const file of files) {
    const kind = classifyAttachmentFile(file)
    if (kind === 'image' && file.size > MAX_IMAGE_BYTES) {
      throw Error(`图片「${file.name}」超过 2 MB 上限`)
    }
    if (kind === 'text' && file.size > MAX_TEXT_BYTES) {
      throw Error(`文本文件「${file.name}」超过 1 MB 上限`)
    }
    if (file.size > MAX_TOTAL_BYTES) {
      throw Error(`文档「${file.name}」超过 5 MB 上限`)
    }
    totalBytes += file.size
  }
  if (totalBytes > MAX_TOTAL_BYTES) {
    throw Error('本次上传附件合计超过 5 MB 上限')
  }
}

export async function uploadAttachments(
  scope: DevScope,
  files: File[],
  existingCount = 0,
): Promise<Attachment[]> {
  validateAttachmentFiles(files, existingCount)
  const data = await Promise.all(
    files.map(async (file) => {
      const encoded = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result).split(',')[1])
        reader.onerror = () => reject(Error('读取附件失败'))
        reader.readAsDataURL(file)
      })
      return {name: file.name, data: encoded}
    }),
  )
  return (await devApi(scope, 'attachments', devBody(scope, {files: data}))).attachments
}
