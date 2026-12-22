import { useCallback, useEffect, useRef, useState, type UIEvent } from 'react'
import {
  isTimelineAnchorLocked,
  releaseTimelineAnchor,
  TIMELINE_ANCHOR_RELEASED,
} from '../lib/timeline-anchor'

interface UseConversationScrollOptions {
  activeId: string | null
  view: 'chat' | 'trace'
  messageCount: number
  events: unknown[]
  running: boolean
}

export function useConversationScroll({
  activeId,
  view,
  messageCount,
  events,
  running,
}: UseConversationScrollOptions) {
  const conversationRef = useRef<HTMLDivElement | null>(null)
  const conversationContentRef = useRef<HTMLDivElement | null>(null)
  const followBottomRef = useRef(true)
  const followedPositionRef = useRef<{ container: HTMLDivElement; top: number } | null>(null)
  const [showJumpToBottom, setShowJumpToBottom] = useState(false)

  const scrollToBottom = useCallback(() => {
    const container = conversationRef.current
    if (container && !isTimelineAnchorLocked(container) && followBottomRef.current) {
      const previous = container.scrollTop
      container.scrollTop = container.scrollHeight
      if (container.scrollTop !== previous) {
        followedPositionRef.current = { container, top: container.scrollTop }
      }
    }
  }, [])

  useEffect(scrollToBottom, [messageCount, events, running, scrollToBottom])

  useEffect(() => {
    const container = conversationRef.current
    if (!container) return
    let touchStartY: number | null = null

    const pauseAutoFollow = () => {
      if (container.scrollHeight <= container.clientHeight + 4) return
      followBottomRef.current = false
      followedPositionRef.current = null
    }

    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) pauseAutoFollow()
    }

    const onTouchStart = (event: TouchEvent) => {
      touchStartY = event.touches[0]?.clientY ?? null
    }

    const onTouchMove = (event: TouchEvent) => {
      if (touchStartY === null) return
      const currentY = event.touches[0]?.clientY
      if (currentY !== undefined && currentY - touchStartY > 4) {
        pauseAutoFollow()
      }
    }

    const onTouchEnd = () => {
      touchStartY = null
    }

    const onReleased = () => {
      const nearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 64
      followBottomRef.current = nearBottom
      setShowJumpToBottom(!nearBottom)
    }

    container.addEventListener('wheel', onWheel, { passive: true })
    container.addEventListener('touchstart', onTouchStart, { passive: true })
    container.addEventListener('touchmove', onTouchMove, { passive: true })
    container.addEventListener('touchend', onTouchEnd, { passive: true })
    container.addEventListener('touchcancel', onTouchEnd, { passive: true })
    container.addEventListener(TIMELINE_ANCHOR_RELEASED, onReleased)
    return () => {
      container.removeEventListener('wheel', onWheel)
      container.removeEventListener('touchstart', onTouchStart)
      container.removeEventListener('touchmove', onTouchMove)
      container.removeEventListener('touchend', onTouchEnd)
      container.removeEventListener('touchcancel', onTouchEnd)
      container.removeEventListener(TIMELINE_ANCHOR_RELEASED, onReleased)
      releaseTimelineAnchor(container)
    }
  }, [activeId, view])

  useEffect(() => {
    const content = conversationContentRef.current
    if (!content) return
    const container = conversationRef.current
    const onResize = () => {
      const scroller = conversationRef.current
      if (scroller && scroller.scrollHeight <= scroller.clientHeight + 4) {
        followBottomRef.current = true
        setShowJumpToBottom(false)
      }
      scrollToBottom()
    }
    const observer = new ResizeObserver(onResize)
    observer.observe(content)
    if (container) observer.observe(container)
    return () => observer.disconnect()
  }, [activeId, view, messageCount, scrollToBottom])

  const resetScroll = useCallback(() => {
    releaseTimelineAnchor(conversationRef.current)
    followBottomRef.current = true
    setShowJumpToBottom(false)
  }, [])

  const handleConversationScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const container = event.currentTarget
    const followed = followedPositionRef.current
    followedPositionRef.current = null
    if (isTimelineAnchorLocked(container)) return
    // More streamed text can grow the viewport between our scroll and
    // its event. That event still belongs to automatic following.
    if (
      followBottomRef.current &&
      followed?.container === container &&
      followed.top === container.scrollTop
    ) {
      return
    }
    const nearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 64
    followBottomRef.current = nearBottom
    setShowJumpToBottom(!nearBottom)
  }, [])

  const jumpToBottom = useCallback(() => {
    releaseTimelineAnchor(conversationRef.current)
    followBottomRef.current = true
    setShowJumpToBottom(false)
    scrollToBottom()
  }, [scrollToBottom])

  return {
    conversationRef,
    conversationContentRef,
    followBottomRef,
    showJumpToBottom,
    setShowJumpToBottom,
    scrollToBottom,
    resetScroll,
    handleConversationScroll,
    jumpToBottom,
  }
}
