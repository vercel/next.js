'use client'
import type React from 'react'
import { Component, startTransition, use, useContext, useEffect } from 'react'
import { AppRouterContext } from '../../shared/lib/app-router-context.shared-runtime'
import {
  type RedirectType,
  isRedirectError,
  getRedirectTypeFromError,
  getURLFromRedirectError,
} from './redirect-error'
import { unresolvedThenable } from './unresolved-thenable'

interface RedirectBoundaryProps {
  isActive: boolean
  children: React.ReactNode
}

function HandleRedirect({
  redirect,
  reset,
  redirectType,
}: {
  redirect: string
  redirectType: RedirectType
  reset: () => void
}) {
  const router = useContext(AppRouterContext)

  useEffect(() => {
    if (!router) {
      return
    }
    startTransition(() => {
      router[redirectType](redirect, {})
      reset()
    })
  }, [redirect, redirectType, reset, router])

  return null
}

function SuspendForever(): React.ReactNode {
  use(unresolvedThenable)
  return null
}

interface RedirectBoundaryState {
  redirect: string | null
  redirectType: RedirectType | null
  handledRedirect: boolean
}

export class RedirectErrorBoundary extends Component<
  RedirectBoundaryProps,
  RedirectBoundaryState
> {
  constructor(props: RedirectBoundaryProps) {
    super(props)
    this.state = { redirect: null, redirectType: null, handledRedirect: false }
  }

  static getDerivedStateFromError(error: unknown) {
    if (isRedirectError(error)) {
      if ('handled' in error) {
        return { redirect: null, redirectType: null, handledRedirect: true }
      }
      return {
        redirect: getURLFromRedirectError(error),
        redirectType: getRedirectTypeFromError(error),
      }
    }
    throw error
  }

  static getDerivedStateFromProps(
    props: RedirectBoundaryProps,
    state: RedirectBoundaryState
  ): Partial<RedirectBoundaryState> | null {
    return state.handledRedirect && props.isActive
      ? { handledRedirect: false }
      : null
  }

  // Explicit type is needed to avoid the generated `.d.ts` having a wide return type that could be specific to the `@types/react` version.
  render(): React.ReactNode {
    const { redirect, redirectType, handledRedirect } = this.state
    if (redirect !== null && redirectType !== null) {
      return (
        <HandleRedirect
          redirect={redirect}
          redirectType={redirectType}
          reset={() => this.setState({ redirect: null })}
        />
      )
    }

    if (handledRedirect) {
      return <SuspendForever />
    }

    return this.props.children
  }
}

export { RedirectErrorBoundary as RedirectBoundary }
