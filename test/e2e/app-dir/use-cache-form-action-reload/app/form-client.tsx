'use client'

import { useState } from 'react'
import { useFormStatus } from 'react-dom'
import type { ActionState } from './state'

function SubmitButton() {
  const { pending } = useFormStatus()
  return (
    <button id="submit-cached" data-pending={String(pending)}>
      Call cached function
    </button>
  )
}

export function FormClient(props: {
  action: (formData: FormData) => Promise<void>
  state: ActionState
  title: string
}) {
  const [submissions, setSubmissions] = useState(0)

  return (
    <form
      action={props.action}
      onSubmit={() => setSubmissions((value) => value + 1)}
    >
      <h1>{props.title}</h1>
      <p>
        <input name="message" defaultValue="hello" />
      </p>
      <p>
        <SubmitButton />
      </p>
      <p>
        Submission count: <output id="submission-count">{submissions}</output>
        <br />
        Execution count:{' '}
        <output id="execution-count">{props.state.executionCount}</output>
        <br />
        Result: <output id="result">{props.state.result}</output>
        <br />
        Entries:{' '}
        <output id="entries">{JSON.stringify(props.state.entries)}</output>
      </p>
    </form>
  )
}
