import route from '../../fixtures/other.route'
import unmapped from '../../fixtures/unmapped.same-map'

export default function Other() {
  return <p>{`${route}:${unmapped}`}</p>
}
