// The reverse of the order in `/_app`, which already loaded both.
import Button from '../components/button'
import Header from '../components/header'

export default function Page() {
  return (
    <>
      <Button id="page-button" />
      <Header id="page-header" />
    </>
  )
}
