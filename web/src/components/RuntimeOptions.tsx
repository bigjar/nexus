import { useEffect, useState } from 'react'
import type { RunOptions } from '../types'
import { MemorySwitch, SettingsRow } from './LocalMemory'

export function RuntimeOptions({
  value,
  onChange,
  running,
  bound,
  projectless,
}: {
  value: RunOptions
  onChange: (value: RunOptions) => void
  running: boolean
  bound: boolean
  projectless?: boolean
  embedded?: boolean
}) {
  const [budgetDraft, setBudgetDraft] = useState(() =>
    value.budget_tokens == null ? '' : String(value.budget_tokens),
  )

  useEffect(() => {
    setBudgetDraft(value.budget_tokens == null ? '' : String(value.budget_tokens))
  }, [value.budget_tokens])

  const commitBudget = () => {
    const parsed = Math.floor(Number(budgetDraft))
    const clamped = Number.isFinite(parsed) && parsed >= 1000 ? parsed : 1000
    setBudgetDraft(String(clamped))
    if (value.budget_tokens !== clamped) onChange({ ...value, budget_tokens: clamped })
  }

  return (
    <div className="runtime-options settings-row-group">
      {!projectless ? (
        <SettingsRow
          label="执行目录"
          description={
            bound
              ? '当前对话已绑定工作目录，切换请新建聊天'
              : '独立 Git 工作目录从已提交版本开始，便于隔离改动'
          }
        >
          <select
            className="settings-select"
            aria-label="执行位置"
            disabled={running || bound}
            value={value.isolation}
            onChange={(e) =>
              onChange({ ...value, isolation: e.target.value as RunOptions['isolation'] })
            }
          >
            <option value="shared">当前项目</option>
            <option value="worktree">独立 Git 工作目录</option>
          </select>
        </SettingsRow>
      ) : null}

      <SettingsRow
        label="完成前审查"
        description="任务结束前自动复核变更与结果（会增加少量模型用量）"
      >
        <MemorySwitch
          label="完成前审查"
          checked={value.review}
          disabled={running}
          onChange={(review) => onChange({ ...value, review })}
        />
      </SettingsRow>

      <SettingsRow
        label="单次任务 Token 上限"
        description="默认不限额，可随时手动停止任务"
      >
        <select
          className="settings-select"
          style={{ width: 140 }}
          aria-label="任务累计 token 预算"
          disabled={running}
          value={value.budget_tokens == null ? 'unlimited' : 'limited'}
          onChange={(e) =>
            onChange({
              ...value,
              budget_tokens: e.target.value === 'unlimited' ? null : 120000,
            })
          }
        >
          <option value="unlimited">不限额</option>
          <option value="limited">自定义上限</option>
        </select>
      </SettingsRow>

      {value.budget_tokens != null ? (
        <SettingsRow label="累计 Token 上限" description="至少 1000 tokens">
          <input
            className="settings-input"
            style={{ width: 140 }}
            aria-label="累计 token 上限"
            type="number"
            min={1000}
            step={1000}
            disabled={running}
            value={budgetDraft}
            onChange={(e) => setBudgetDraft(e.target.value)}
            onBlur={commitBudget}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commitBudget()
              }
            }}
          />
        </SettingsRow>
      ) : null}
    </div>
  )
}
