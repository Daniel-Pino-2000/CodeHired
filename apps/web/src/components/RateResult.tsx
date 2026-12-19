import { useState } from 'react'
import { recordRating, type FeedbackTarget, type Rating, type RatingReason } from '../services/feedback.ts'
import styles from './RateResult.module.css'

// A thumb, pointing up, or down when flipped
function Thumb ({ down = false }: { down?: boolean }) {
  return (
    <svg viewBox='0 0 24 24' width='16' height='16' aria-hidden='true' className={down ? styles.down : undefined}>
      <path
        d='M7 10v11H3V10h4Zm2 11h8.3a2 2 0 0 0 2-1.6l1.4-7A2 2 0 0 0 18.7 10H14l.8-4.3A2 2 0 0 0 12.9 3h-.4L9 9.5V21Z'
        fill='none'
        stroke='currentColor'
        strokeWidth='1.8'
        strokeLinejoin='round'
      />
    </svg>
  )
}

const REASONS: { value: RatingReason, label: string }[] = [
  { value: 'invented', label: 'Invented something' },
  { value: 'generic', label: 'Too generic' },
  { value: 'tone', label: 'Wrong tone' }
]

// "Was this useful?": a thumb up or down on a result, and for a thumb down one optional reason
// (#234). Sent anonymously, as the choice only; pressing a thumb again takes it back.
export function RateResult ({ target, question = 'Was this useful?' }: { target: FeedbackTarget, question?: string }) {
  const [rating, setRating] = useState<Rating | null>(null)
  const [reason, setReason] = useState<RatingReason | null>(null)

  function rate (next: Rating | null, nextReason: RatingReason | null) {
    setRating(next)
    setReason(nextReason)
    recordRating(target, next, nextReason)
  }

  return (
    <div className={styles.rate}>
      <div className={styles.row} role='group' aria-label={question}>
        <span className={styles.question}>{question}</span>
        <button type='button' className={styles.thumb} aria-pressed={rating === 'up'} onClick={() => rate(rating === 'up' ? null : 'up', null)}>
          <Thumb /> Yes
        </button>
        <button type='button' className={styles.thumb} aria-pressed={rating === 'down'} onClick={() => rate(rating === 'down' ? null : 'down', null)}>
          <Thumb down /> No
        </button>
        {rating !== null && <span className={styles.thanks} role='status'>Thanks. Only your choice is sent, without your name.</span>}
      </div>
      {rating === 'down' && (
        <div className={styles.row} role='group' aria-label='What was wrong? (optional)'>
          <span className={styles.question}>What was wrong?</span>
          {REASONS.map(({ value, label }) => (
            <button
              key={value}
              type='button'
              className={styles.chip}
              aria-pressed={reason === value}
              onClick={() => rate('down', reason === value ? null : value)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
