import { useEffect, useRef, useState } from 'react'
import type { Option } from '../config.ts'
import { joinList, splitList } from '../utils/filterList.ts'
import styles from './MultiSelect.module.css'

interface MultiSelectProps {
  id: string
  label: string
  // What the button reads with nothing picked: "Any level"
  anyLabel: string
  options: Option[]
  // The picked values, comma-separated as the URL holds them ('' for none)
  value: string
  onChange: (value: string) => void
}

// "Junior", or "Junior +1" when several are picked
function summary (options: Option[], picked: string[], anyLabel: string) {
  const labels = options.filter((option) => picked.includes(option.value)).map((option) => option.label)
  if (labels.length === 0) return anyLabel
  return labels.length === 1 ? labels[0] : `${labels[0]} +${labels.length - 1}`
}

// A filter that takes several values: a button that opens a list of checkboxes. Values are kept in
// the options' order. Closes on Escape, or on a click or focus elsewhere.
export function MultiSelect ({ id, label, anyLabel, options, value, onChange }: MultiSelectProps) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const picked = splitList(value).filter((item) => options.some((option) => option.value === item))
  const shown = summary(options, picked, anyLabel)

  useEffect(() => {
    if (!open) return

    const isOutside = (target: EventTarget | null) => !(target instanceof Node && rootRef.current?.contains(target))
    const handlePointerDown = (event: PointerEvent) => { if (isOutside(event.target)) setOpen(false) }
    const handleFocusIn = (event: FocusEvent) => { if (isOutside(event.target)) setOpen(false) }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      buttonRef.current?.focus()
    }

    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('focusin', handleFocusIn)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('focusin', handleFocusIn)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [open])

  const toggle = (item: string, checked: boolean) => {
    const next = checked ? [...picked, item] : picked.filter((current) => current !== item)
    onChange(joinList(options.map((option) => option.value).filter((optionValue) => next.includes(optionValue))))
  }

  return (
    <div className={styles.multiSelect} ref={rootRef}>
      <button
        ref={buttonRef}
        id={id}
        type='button'
        className={`select ${styles.trigger}`}
        aria-expanded={open}
        aria-controls={`${id}-options`}
        onClick={() => setOpen((current) => !current)}
        aria-label={`${label}: ${shown}${picked.length > 1 ? `, ${picked.length} picked` : ''}`}
      >
        <span className={styles.summary}>{shown}</span>
      </button>

      {open && (
        <fieldset id={`${id}-options`} className={styles.panel}>
          <legend className='visually-hidden'>{label}</legend>
          {options.map((option) => (
            <label key={option.value} className={styles.option}>
              <input
                type='checkbox'
                value={option.value}
                checked={picked.includes(option.value)}
                onChange={(event) => toggle(option.value, event.target.checked)}
              />
              {option.label}
            </label>
          ))}
        </fieldset>
      )}
    </div>
  )
}
