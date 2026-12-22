import { createContext } from 'react'

export type BrowserPaneTab = {
  id: string
  title: string
  url: string
  active: boolean
}

export type BrowserPaneController = {
  open: boolean
  title: string
  url: string
  loading: boolean
  tabs: BrowserPaneTab[]
  canAct: boolean
  select: (id: string) => void
  close: (id: string) => void
}

export const BrowserPaneContext = createContext<((controller: BrowserPaneController | null) => void) | null>(null)
