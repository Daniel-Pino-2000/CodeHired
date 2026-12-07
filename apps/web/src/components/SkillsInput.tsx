import { useId } from 'react'
import { useTechnologyEntry } from '../hooks/useTechnologyEntry.ts'
import { technologyLabel } from '../utils/format.ts'
import { PROFILE_LIMITS } from '../utils/profile.ts'
import fieldStyles from './Field.module.css'
import styles from './SkillsInput.module.css'

interface SkillsInputProps {
  label: string
  // The skills' slugs
  value: string[]
  onChange: (skills: string[]) => void
  error?: string
  hint?: string
}

// Picks skills from the technology dictionary, so each one can match jobs. Type a name and press
// Enter (or pick it from the suggestions); each skill is a chip that removes it.
export function SkillsInput ({ label, value, onChange, error, hint }: SkillsInputProps) {
  const id = useId()
  const entry = useTechnologyEntry({ value, onChange, max: PROFILE_LIMITS.skills })

  const message = entry.error ?? error ?? hint

  return (
    <div className={fieldStyles.field}>
      <label htmlFor={`${id}-input`} className={fieldStyles.label}>{label}</label>

      {value.length > 0 && (
        <ul className={styles.chips} aria-label='Your skills'>
          {value.map((slug) => (
            <li key={slug}>
              <button type='button' className={styles.chip} onClick={() => entry.remove(slug)} aria-label={`Remove ${technologyLabel(slug)}`}>
                {technologyLabel(slug)}
                <span aria-hidden='true' className={styles.remove}>×</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className={styles.row}>
        <input
          {...entry.inputProps}
          id={`${id}-input`}
          className='input'
          list={`${id}-options`}
          placeholder={entry.full ? `That's ${PROFILE_LIMITS.skills}, the most a profile lists` : 'React, Python, AWS…'}
          aria-invalid={entry.error || error ? 'true' : undefined}
          aria-describedby={message ? `${id}-message` : undefined}
        />
        <button type='button' className='button button-secondary' onClick={() => entry.add(entry.text)} disabled={entry.full || !entry.text.trim()}>Add</button>
      </div>
      <datalist id={`${id}-options`}>
        {entry.suggestions.map(({ slug, label: name }) => <option key={slug} value={name} />)}
      </datalist>

      {message && (
        <p id={`${id}-message`} className={entry.error || error ? fieldStyles.error : fieldStyles.hint} aria-live='polite'>{message}</p>
      )}
    </div>
  )
}
