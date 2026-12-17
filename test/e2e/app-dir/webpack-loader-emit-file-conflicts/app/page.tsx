import first from '../fixtures/first.first'
import second from '../fixtures/second.second'
import Client from './client'
import route from '../fixtures/page.route'
import sameMapA from '../fixtures/a.same-map'
import sameMapB from '../fixtures/b.same-map'
import name from '../fixtures/emit.name'
import imported from '../fixtures/import.importer'

export default function Page() {
  return (
    <>
      <p>{`${first}:${second}`}</p>
      <span>{route}</span>
      <span>{`${sameMapA}:${sameMapB}`}</span>
      <span>{name}</span>
      <span>{imported}</span>
      <Client />
    </>
  )
}
