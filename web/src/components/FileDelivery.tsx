import { createContext, useContext, useState } from 'react'
import { ChevronRight, Download, ExternalLink, FileCode2, FileDiff, FileText, Image as ImageIcon } from 'lucide-react'
import type { FileDelivery as Delivery } from '../types'
import type { FileReference } from '../lib/file-reference'
import type { DevScope } from '../lib/developer'
import '../file-delivery.css'

const isImagePath = (path: string) => /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i.test(path)

export const FileDeliveryContext = createContext<{
  open: (file: FileReference) => void
  files: Delivery['files']
  disabled: boolean
  scope?: DevScope
  basePath?: string
} | null>(null)

const sizeLabel = (bytes: number) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / (1024 * 1024)).toFixed(1)} MB`

export function FileDelivery({
  delivery,
}: {
  delivery?: Delivery | null
  scope?: DevScope
  runId?: string
  hasChecks?: boolean
  probeBlockers?: boolean
}) {
  const context = useContext(FileDeliveryContext)
  const [expanded, setExpanded] = useState(false)
  const [allChanges, setAllChanges] = useState(false)

  if (!delivery || !context) return null
  const hasFiles = delivery.files.length > 0
  const hasChanges = delivery.changes.length > 0
  if (!hasFiles && !hasChanges) return null

  const files = expanded ? delivery.files : delivery.files.slice(0, 4)
  const changes = allChanges ? delivery.changes : delivery.changes.slice(0, 5)
  const textChanges = delivery.changes.filter((change) => change.diff !== undefined)
  const added = textChanges.reduce((n, f) => n + (f.additions || 0), 0)
  const removed = textChanges.reduce((n, f) => n + (f.deletions || 0), 0)

  return (
    <div className="chat-file-delivery">
      {hasFiles ? (
        <section aria-label="本轮交付文件" className="delivery-files">
          <header>
            <FileText size={15} />
            <strong>生成文件 · {delivery.files.length}</strong>
          </header>
          <ul>
            {files.map((file) => (
              <li key={file.path}>
                <button
                  type="button"
                  className="delivery-file-open"
                  disabled={context.disabled}
                  title={file.path}
                  onClick={() => context.open({ path: file.path })}
                >
                  {isImagePath(file.path) ? <ImageIcon size={16} /> : <FileText size={16} />}
                  <span>
                    <strong>{file.name}</strong>
                    <small>
                      {file.path} · {sizeLabel(file.size)}
                    </small>
                  </span>
                </button>
                <button
                  type="button"
                  className="delivery-file-download"
                  aria-label={`下载 ${file.name}`}
                  title="下载文件"
                  disabled={context.disabled}
                  onClick={() => context.open({ path: file.path, download: true })}
                >
                  <Download size={15} />
                </button>
              </li>
            ))}
          </ul>
          {delivery.files.length > 4 ? (
            <button type="button" className="delivery-more" onClick={() => setExpanded(!expanded)}>
              {expanded ? '收起' : `展开其余 ${delivery.files.length - 4} 个文件`}
            </button>
          ) : null}
        </section>
      ) : null}

      {hasChanges ? (
        <details open className="delivery-changes" aria-label="本轮文件变更">
          <summary>
            <span className="delivery-change-icon">
              <FileDiff size={16} />
            </span>
            <span className="delivery-change-title">
              <strong>已编辑 {delivery.changes.length} 个文件</strong>
              {textChanges.length ? (
                <span className="delivery-change-summary-counts">
                  <b className="delivery-added">+{added}</b>{' '}
                  <b className="delivery-removed">−{removed}</b>
                </span>
              ) : null}
            </span>
            <ChevronRight size={14} className="delivery-changes-chevron" />
          </summary>
          {changes.map((change) => (
            <article key={change.path}>
              <details className="delivery-change-file">
                <summary>
                  <FileCode2 size={14} className="delivery-change-file-icon" />
                  <span className="delivery-change-file-path" title={change.path}>
                    {change.path}
                  </span>
                  {change.kind === 'created' ? (
                    <span className="delivery-kind-tag delivery-kind-tag--created">新增</span>
                  ) : change.kind === 'deleted' ? (
                    <span className="delivery-kind-tag delivery-kind-tag--deleted">删除</span>
                  ) : null}
                  {change.diff !== undefined ? (
                    <span className="delivery-change-counts">
                      <b className="delivery-added">+{change.additions ?? 0}</b>{' '}
                      <b className="delivery-removed">−{change.deletions ?? 0}</b>
                    </span>
                  ) : null}
                  <ChevronRight size={13} className="delivery-change-file-chevron" />
                </summary>
                <div className="delivery-change-content">
                  {change.kind !== 'deleted' ? (
                    <header>
                      <button
                        type="button"
                        className="delivery-open-inline"
                        disabled={context.disabled}
                        onClick={() => context.open({ path: change.path })}
                      >
                        <ExternalLink size={12} />
                        打开文件
                      </button>
                    </header>
                  ) : null}
                  {change.diff !== undefined ? (
                    <pre aria-label={`${change.path} 本轮差异`}>{change.diff}</pre>
                  ) : (
                    <p>二进制文件或内容超出差异展示范围。</p>
                  )}
                </div>
              </details>
            </article>
          ))}
          {delivery.changes.length > 5 ? (
            <button
              type="button"
              className="delivery-more"
              onClick={() => setAllChanges(!allChanges)}
            >
              {allChanges ? '收起变更列表' : `展开其余 ${delivery.changes.length - 5} 个文件`}
            </button>
          ) : null}
        </details>
      ) : null}
    </div>
  )
}
