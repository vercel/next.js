import styles from './shared.module.css'

export default function Shared({ id }: { id: string }) {
  return (
    <p id={id} className={styles.shared}>
      shared
    </p>
  )
}
