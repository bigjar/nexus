import { Component, type ErrorInfo, type ReactNode } from 'react'
import { formatError } from '../lib/errors'

type Props = {
  children: ReactNode
  label?: string
  compact?: boolean
  onReset?: () => void
}

type State = {
  error: Error | null
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[ErrorBoundary:${this.props.label || 'app'}]`, error, info.componentStack)
  }

  private reset = () => {
    this.setState({ error: null })
    this.props.onReset?.()
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    const message = formatError(error, '界面渲染出现异常。')
    if (this.props.compact) {
      return (
        <div className="nexus-error-boundary nexus-error-boundary--compact" role="alert">
          <strong>{this.props.label ? `${this.props.label}加载异常` : '组件渲染异常'}</strong>
          <p>{message}</p>
          <div className="nexus-error-boundary-actions">
            <button type="button" onClick={this.reset}>
              重试加载
            </button>
          </div>
        </div>
      )
    }
    return (
      <div className="nexus-error-boundary" role="alert">
        <div className="nexus-error-boundary-card">
          <h2>{this.props.label ? `${this.props.label}发生异常` : 'Nexus 界面遇到未预期错误'}</h2>
          <p>{message}</p>
          <div className="nexus-error-boundary-actions">
            <button type="button" onClick={this.reset}>
              尝试恢复
            </button>
            <button type="button" onClick={() => window.location.reload()}>
              重新加载页面
            </button>
          </div>
        </div>
      </div>
    )
  }
}
