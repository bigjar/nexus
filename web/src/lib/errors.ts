/** Normalize thrown errors into clean user-facing strings without redundant "Error: " prefixes. */
export function formatError(err: unknown, fallback = '操作失败，请稍后重试。'): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : String(err ?? '')
  const cleaned = raw.replace(/^(?:Error:\s*)+/i, '').trim()
  return cleaned || fallback
}
