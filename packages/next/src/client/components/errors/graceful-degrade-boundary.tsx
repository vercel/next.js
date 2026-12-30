'use client'

import { Component, createRef, type ReactNode } from 'react'

export class GracefulDegradeBoundary extends Component<
  { children: ReactNode },
  { hasError: boolean }
> {
  private rootHtml = ''
  private htmlAttributes: [string, string][] = []
  private htmlRef = createRef<HTMLHtmlElement>()

  state = { hasError: false }

  static getDerivedStateFromError() {
    return { hasError: true }
  }

  componentDidMount() {
    const htmlNode = this.htmlRef.current
    if (this.state.hasError && htmlNode) {
      for (const [key, value] of this.htmlAttributes) {
        htmlNode.setAttribute(key, value)
      }
    }
  }

  render() {
    if (typeof window !== 'undefined' && !this.rootHtml) {
      const root = document.documentElement
      this.rootHtml = root.innerHTML
      this.htmlAttributes = Array.from(root.attributes, (a) => [
        a.name,
        a.value,
      ])
    }

    if (this.state.hasError) {
      return (
        <html
          ref={this.htmlRef}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{ __html: this.rootHtml }}
        />
      )
    }

    return this.props.children
  }
}

export default GracefulDegradeBoundary
