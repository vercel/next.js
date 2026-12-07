import {
  Describe,
  Explode,
  ExplodeLater,
  Greet,
  Refuse,
  RefuseLater,
  Sleep,
} from '../greet/greet.go'

export default async function Page() {
  // Pages on the runtime can't read the request yet, so the tests restart the server
  // with GO_CALL to make a failing call.
  if (process.env.GO_CALL === 'panic') {
    return <p>{Explode('the gopher tripped')}</p>
  }
  if (process.env.GO_CALL === 'error') {
    return <p>{Refuse('not today')}</p>
  }
  if (process.env.GO_CALL === 'caller-error') {
    return <p>{Greet()}</p>
  }
  if (process.env.GO_CALL === 'async-panic') {
    return <p>{await ExplodeLater('the gopher tripped later')}</p>
  }
  if (process.env.GO_CALL === 'async-error') {
    return <p>{await RefuseLater('not today')}</p>
  }
  // The timer is due before Sleep starts, so it fires first only if Sleep leaves the
  // JS thread free while it runs.
  const order: string[] = []
  const timer = new Promise((resolve) => setTimeout(resolve, 0)).then(() => {
    order.push('timer')
  })
  await Promise.all([
    Sleep(100).then(() => {
      order.push('Sleep')
    }),
    timer,
  ])
  return (
    <>
      <p id="greeting">{Greet('Andrew')}</p>
      <p id="person">{JSON.stringify(Describe('Andrew'))}</p>
      <p id="order">{order.join(', ')}</p>
    </>
  )
}
