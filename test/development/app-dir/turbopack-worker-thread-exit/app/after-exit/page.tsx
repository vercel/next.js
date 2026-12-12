const data = require('../../after-exit.probe')

export default function Page() {
  return <p>{data.default}</p>
}
