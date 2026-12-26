import styles from './button.module.css'

export default function Button({
  id,
  className = '',
}: {
  id: string
  className?: string
}) {
  return (
    <button id={id} className={`${styles.button} themed ${className}`}>
      button
    </button>
  )
}
