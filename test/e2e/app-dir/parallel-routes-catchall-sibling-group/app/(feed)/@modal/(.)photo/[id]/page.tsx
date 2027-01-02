import Link from 'next/link'

export default function InterceptedPhoto() {
  return (
    <div id="photo-modal" role="dialog" aria-label="Photo">
      <h2>Photo modal</h2>
      <Link href="/about" id="modal-to-about">
        Go to about
      </Link>
    </div>
  )
}
