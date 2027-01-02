import styles from './header.module.css'

export default function Header({ id }: { id: string }) {
  return (
    <p id={id} className={`${styles.header} themed`}>
      header
    </p>
  )
}
