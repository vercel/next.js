import './globals.css'
import logo from '../images/logo.webp?marker'

export default function Page() {
  return (
    <>
      <div id="queried" className="queried" />
      <div id="plain" className="plain" />
      <img id="js-import" src={logo} alt="" />
    </>
  )
}
