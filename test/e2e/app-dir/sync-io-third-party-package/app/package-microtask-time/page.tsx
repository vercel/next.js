import { readCurrentTimeInMicrotask } from 'external-time'

export default function Page() {
  return readCurrentTimeInMicrotask().then((time) => <p>{time}</p>)
}
