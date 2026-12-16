import { useAiStatusStore } from '../store/aiStatusStore.ts'
import styles from './AiPausedNotice.module.css'

// Shown in place of an AI feature while the AI features are paused (#220): one short message and
// no buttons that would only fail. `compact` for a line inside other text (profile, recommendations).
export function AiPausedNotice ({ compact = false }: { compact?: boolean }) {
  const message = useAiStatusStore((state) => state.message)
  return (
    <p className={compact ? styles.compact : styles.notice}>
      <span className={styles.badge} aria-hidden='true'>AI</span>
      {message}
    </p>
  )
}
