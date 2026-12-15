// The tests rewrite this page to import `../early.css` or `../late.css`.
export default function Page() {
  return <p className="early-root late-root">shared</p>
}
