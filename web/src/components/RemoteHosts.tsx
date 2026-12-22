import {NexusTasks} from './NexusTasks'
import {WechatChannel} from './WechatChannel'
import '../remote-hosts.css'

export function RemoteHosts() {
  return (
    <div className="settings-sections">
      {window.workbenchDesktop ? <NexusTasks /> : null}
      <WechatChannel />
    </div>
  )
}
