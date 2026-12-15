import { useId } from 'react'
import { useTechnologyEntry } from '../hooks/useTechnologyEntry.ts'
import { technologyLabel } from '../utils/format.ts'
import { otherSkillError, PROFILE_LIMITS } from '../utils/profile.ts'
import fieldStyles from './Field.module.css'
import styles from './SkillsInput.module.css'

interface SkillsInputProps {
  label: string
  // The skills' slugs
  value: string[]
  onChange: (skills: string[]) => void
  // Skills the dictionary doesn't have, by name (#181)
  otherValue: string[]
  onOtherChange: (otherSkills: string[]) => void
  error?: string
  hint?: string
}

// Picks skills from the technology dictionary, so each one can match jobs. Type a name and press
// Enter (or pick it from the suggestions); each skill is a chip that removes it. A name the
// dictionary doesn't have becomes another skill: shown on the profile, but it can't match jobs.
export function SkillsInput ({ label, value, onChange, otherValue, onOtherChange, error, hint }: SkillsInputProps) {
  const id = useId()

  const addOther = (name: string) => {
    const problem = otherSkillError(name)
    if (problem) return problem
    if (!otherValue.some((other) => other.toLowerCase() === name.toLowerCase())) onOtherChange([...otherValue, name])
    return null
  }

  const entry = useTechnologyEntry({ value, onChange, max: PROFILE_LIMITS.skills - otherValue.length, onOther: addOther })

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

      {otherValue.length > 0 && (
        <div className={styles.other}>
          <ul className={styles.chips} aria-label='Your other skills'>
            {otherValue.map((name) => (
              <li key={name}>
                <button
                  type='button'
                  className={`${styles.chip} ${styles.otherChip}`}
                  onClick={() => onOtherChange(otherValue.filter((other) => other !== name))}
                  aria-label={`Remove ${name}`}
                >
                  {name}
                  <span aria-hidden='true' className={styles.remove}>×</span>
                </button>
              </li>
            ))}
          </ul>
          <p className={fieldStyles.hint}>Shown on your profile and used by the assistant. Not used to match jobs yet.</p>
        </div>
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

      {entry.otherOffer && !entry.full && !entry.error && (
        <button type='button' className={styles.offer} onClick={() => entry.add(entry.text)}>
          Add “{entry.otherOffer}” as another skill
        </button>
      )}

      {message && (
        <p id={`${id}-message`} className={entry.error || error ? fieldStyles.error : fieldStyles.hint} aria-live='polite'>{message}</p>
      )}
    </div>
  )
}
