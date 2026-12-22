import { Fragment } from 'react'
import { FileText, Package, Sparkles } from 'lucide-react'

export type PluginReference = {id: string; name: string}

const COMMON_ENV_VARS = new Set([
  'PATH', 'HOME', 'USER', 'SHELL', 'PWD', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'TERM', 'XDG_CONFIG_HOME',
])

const EXTENSIONLESS_ROOT_FILES = new Set([
  'makefile',
  'gnumakefile',
  'dockerfile',
  'containerfile',
  'readme',
  'license',
  'licence',
  'changelog',
  'contributing',
  'authors',
  'notice',
  'codeowners',
  'gemfile',
  'rakefile',
  'procfile',
  'justfile',
  'brewfile',
  'vagrantfile',
  'jenkinsfile',
  'taskfile',
  'earthfile',
  'caddyfile',
])

export function pluginPrompt(prompt: string, plugins: PluginReference[]) {
  const mentions = plugins.map(p => `[${p.name.replace(/[\\\[\]]/g, '\\$&').replace(/\s+/g, ' ')}](plugin://${p.id})`)
  return prompt + (mentions.length ? '\n\n使用插件：' + mentions.join(' ') : '')
}

// Render plugin, skill ($name), and file (@path) references as compact inline badges.
export function UserMessageContent({content}: {content: string}) {
  const pattern =
    /\[((?:\\.|[^\]\\\n])+)\]\(plugin:\/\/([a-z][a-z0-9-]{0,59})\)|(?<=^|[^A-Za-z0-9_.-])\$([A-Za-z][A-Za-z0-9_:-]{0,79})(?=$|[^A-Za-z0-9_:-])|(?<=^|[^A-Za-z0-9_.-])@([\p{L}\p{N}_.~+/-]+)(?=$|\s|[，。！？、,;:)\]）】》>])/gu
  const matches = [...content.matchAll(pattern)]
  let start = 0
  const parts = matches.map(match => {
    const index = match.index ?? 0
    const [full, pluginLabel, pluginId, skillName, filePath] = match
    if (skillName && COMMON_ENV_VARS.has(skillName.toUpperCase())) return null
    if (filePath) {
      const hasPathSepOrExt = /[\p{L}\p{N}_.~+-]*[/.][\p{L}\p{N}_.~+-]+/u.test(filePath)
      const isKnownRoot = EXTENSIONLESS_ROOT_FILES.has(filePath.toLowerCase())
      if (!hasPathSepOrExt && !isKnownRoot) return null
    }
    const text = content.slice(start, index)
    start = index + full.length
    if (pluginId) {
      return (
        <Fragment key={index}>
          {text}
          <span className="plugin-mention" title={`插件：${pluginId}`}>
            <Package size={14}/>{pluginLabel.replace(/\\([\\\[\]])/g, '$1')}
          </span>
        </Fragment>
      )
    }
    if (skillName) {
      return (
        <Fragment key={index}>
          {text}
          <span className="skill-mention" title={`技能：${skillName}`}>
            <Sparkles size={13}/>{skillName}
          </span>
        </Fragment>
      )
    }
    if (filePath) {
      return (
        <Fragment key={index}>
          {text}
          <span className="file-mention" title={`文件：${filePath}`}>
            <FileText size={13}/>{filePath}
          </span>
        </Fragment>
      )
    }
    return null
  })
  return <>{parts}{content.slice(start)}</>
}
