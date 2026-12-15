import { useState } from 'react'
import type { ChangeEvent, KeyboardEvent } from 'react'
import { TECHNOLOGY_ALIASES, TECHNOLOGY_LABELS } from '../config.ts'
import { findSkill } from '../utils/profile.ts'

// Every technology jobs are tagged with, by name
export const TECHNOLOGY_OPTIONS = Object.entries(TECHNOLOGY_LABELS)
  .map(([slug, label]) => ({ slug, label }))
  .toSorted((a, b) => a.label.localeCompare(b.label))

interface TechnologyEntryOptions {
  // The picked technologies' slugs
  value: string[]
  onChange: (slugs: string[]) => void
  max: number
  // Takes a name the dictionary doesn't have (#181) and answers why it can't be added, or null
  // once it is. Without it such a name is an error: the search can only filter by technologies.
  onOther?: (name: string) => string | null
}

const match = (typed: string) => findSkill(typed, TECHNOLOGY_LABELS, TECHNOLOGY_ALIASES)

// A text box that picks technologies from the dictionary: type a name and press Enter, or pick a
// suggestion from a <datalist> of `suggestions`. Shared by the profile's skills and the search's
// technology filter.
export function useTechnologyEntry ({ value, onChange, max, onOther }: TechnologyEntryOptions) {
  const [text, setText] = useState('')
  const [error, setError] = useState<string | null>(null)

  const full = value.length >= max

  const add = (typed: string) => {
    const slug = match(typed)
    if (!slug) {
      const name = typed.trim()
      const problem = !name ? null : onOther ? onOther(name) : `"${name}" isn't in the list. Pick one of the suggestions.`
      setError(problem)
      if (name && !problem) setText('')
      return
    }
    if (!value.includes(slug) && !full) onChange([...value, slug])
    setText('')
    setError(null)
  }

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    const typed = event.target.value
    setText(typed)
    setError(null)
    // Picking a suggestion fires an input event that isn't typing (no inputType, or a
    // replacement): add it right away. Typing "Java" must not add Java before "JavaScript".
    const { inputType } = event.nativeEvent as Partial<InputEvent>
    if ((inputType === undefined || inputType === 'insertReplacementText') && match(typed)) add(typed)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      // Enter adds the technology instead of submitting the whole form
      event.preventDefault()
      add(text)
    } else if (event.key === 'Backspace' && text === '' && value.length > 0) {
      onChange(value.slice(0, -1))
    }
  }

  // A full name left in the box still counts, so leaving the box doesn't drop it
  const handleBlur = () => {
    if (match(text)) add(text)
  }

  const remove = (slug: string) => onChange(value.filter((picked) => picked !== slug))

  const suggestions = TECHNOLOGY_OPTIONS.filter(({ slug }) => !value.includes(slug))

  // A name no technology matches or starts like, offered as another skill: typing "Jav" still
  // points at the suggestions, "Figma" doesn't
  const typed = text.trim()
  const lowered = typed.toLowerCase()
  const otherOffer = onOther && typed && !match(typed) && !TECHNOLOGY_OPTIONS.some(({ label }) => label.toLowerCase().startsWith(lowered))
    ? typed
    : null

  return {
    text,
    error,
    full,
    add,
    remove,
    suggestions,
    otherOffer,
    inputProps: { value: text, disabled: full, autoComplete: 'off', onChange: handleChange, onKeyDown: handleKeyDown, onBlur: handleBlur }
  }
}
