import { alpha } from '../shared'
import { evaluatedAt } from '../unmodified'

export default function Page() {
  return (
    <div>
      <p id="result">{alpha('x')}</p>
      <p id="evaluatedAt">{evaluatedAt}</p>
    </div>
  )
}
