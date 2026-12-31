'use client'

export default function Page() {
  function notAsync() {
    'use worker'
    return 1
  }

  const helpers = {
    async method() {
      'use worker'
      return 2
    },
  }

  return (
    <button onClick={() => console.log(notAsync(), helpers.method())}>
      run
    </button>
  )
}
