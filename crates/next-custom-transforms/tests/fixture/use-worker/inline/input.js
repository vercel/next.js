'use client'

import { useState } from 'react'
import { heavy } from 'heavy-library'
import { format } from './format'
import './styles.css'

const cache = new Map()

function lookup(key) {
  return cache.get(key) ?? heavy(key)
}

export function unrelated() {
  return format('unrelated')
}

export default function Component({ rate, label }) {
  const [result, setResult] = useState(null)

  async function convert(amount, { precision } = {}) {
    'use worker'
    const total = lookup(amount) * rate
    return total.toFixed(precision)
  }

  const describe = async (value) => {
    'use worker'
    return `${label}: ${value}`
  }

  const factorial = async function (n) {
    'use worker'
    return n <= 1 ? 1 : n * (await factorial(n - 1)) * rate
  }

  return (
    <button onClick={async () => setResult(await describe(await convert(1)))}>
      {format(result)}
    </button>
  )
}

export async function outer(scale) {
  'use worker'

  // Everything in here already runs in the worker.
  const inner = async (value) => {
    'use worker'
    return value * scale
  }
  const helpers = {
    async double(value) {
      'use worker'
      return inner(value) * 2
    },
  }
  return helpers.double(lookup(scale))
}
