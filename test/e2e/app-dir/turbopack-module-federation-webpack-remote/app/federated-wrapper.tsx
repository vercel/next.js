'use client'

// @ts-expect-error -- provided by Module Federation at runtime
import { message } from 'catalog/message'

export default function FederatedWrapper() {
  return <p id="federated-wrapper">{message}</p>
}
