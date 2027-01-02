export function Component() {
  function notAsync() {
    'use worker'
  }

  const arrow = () => {
    'use worker'
  }

  const object = {
    async method() {
      'use worker'
    },
  }

  return [notAsync, arrow, object]
}
