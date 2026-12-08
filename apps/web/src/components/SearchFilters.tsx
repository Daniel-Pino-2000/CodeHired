import { useEffect, useId, useRef, useState } from 'react'
import type { ChangeEvent } from 'react'
import type { SourceSummary } from '@codehired/shared/api'
import {
  EMPLOYMENT_TYPES,
  LEVEL_GROUPS,
  LEVELS,
  MAX_TECHNOLOGY_FILTER,
  MIN_SALARIES,
  MORE_FILTER_KEYS,
  POSTED_WITHIN,
  US_STATES,
  WORKPLACES
} from '../config.ts'
import type { FilterKey, Option, OptionGroup, SearchFilterValues } from '../config.ts'
import { useTechnologyEntry } from '../hooks/useTechnologyEntry.ts'
import { joinList, splitList } from '../utils/filterList.ts'
import { technologyLabel } from '../utils/format.ts'
import { MultiSelect } from './MultiSelect.tsx'
import styles from './SearchFilters.module.css'

const TEXT_DEBOUNCE_MS = 300

// "React, TypeScript +3" for a list of technologies, so the box stays narrow
function shortTechnologyLabel (slugs: string[]) {
  if (slugs.length <= 2) return technologyLabel(slugs.join(','))
  return `${technologyLabel(slugs.slice(0, 2).join(','))} +${slugs.length - 2}`
}

type FiltersChange = (changes: Partial<SearchFilterValues>) => void

interface TechnologyFilterProps {
  id: string
  filters: SearchFilterValues
  onChange: FiltersChange
}

// Adds technologies to the filter from the whole dictionary. The picked ones are chips under the
// filters (ActiveFilters); the box's placeholder sums them up.
function TechnologyFilter ({ id, filters, onChange }: TechnologyFilterProps) {
  const picked = splitList(filters.technology)
  const entry = useTechnologyEntry({
    value: picked,
    onChange: (slugs) => onChange({ technology: joinList(slugs) }),
    max: MAX_TECHNOLOGY_FILTER
  })

  const placeholder = entry.full
    ? `${MAX_TECHNOLOGY_FILTER} technologies, the most`
    : picked.length > 0 ? shortTechnologyLabel(picked) : 'Any technology'

  return (
    <div className={styles.technology}>
      <label htmlFor={`${id}-technology`} className='visually-hidden'>Technology</label>
      <input
        {...entry.inputProps}
        id={`${id}-technology`}
        className='input'
        list={`${id}-technology-options`}
        placeholder={placeholder}
        aria-invalid={entry.error ? 'true' : undefined}
        aria-describedby={`${id}-technology-status`}
      />
      <datalist id={`${id}-technology-options`}>
        {entry.suggestions.map(({ slug, label }) => <option key={slug} value={label} />)}
      </datalist>
      <p id={`${id}-technology-status`} className={entry.error ? styles.error : 'visually-hidden'} aria-live='polite'>
        {entry.error ?? (picked.length > 0 ? `Picked: ${technologyLabel(picked.join(','))}` : '')}
      </p>
    </div>
  )
}

interface SelectProps {
  id: string
  name: FilterKey
  label: string
  anyLabel: string
  options: Option[]
  filters: SearchFilterValues
  onChange: FiltersChange
}

// A labelled <select> whose first option means "not set"
function Select ({ id, name, label, anyLabel, options, filters, onChange }: SelectProps) {
  return (
    <>
      <label htmlFor={`${id}-${name}`} className='visually-hidden'>{label}</label>
      <select
        id={`${id}-${name}`}
        className='select'
        name={name}
        value={filters[name]}
        onChange={(event) => onChange({ [name]: event.target.value })}
      >
        <option value=''>{anyLabel}</option>
        {options.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
      </select>
    </>
  )
}

// A filter that takes several values (LIST_FILTER_KEYS): jobs with any of the picked ones
function ListSelect ({ id, name, label, anyLabel, options, groups, filters, onChange }: SelectProps & { groups?: OptionGroup[] }) {
  return (
    <MultiSelect
      id={`${id}-${name}`}
      label={label}
      anyLabel={anyLabel}
      options={options}
      groups={groups}
      value={filters[name]}
      onChange={(value) => onChange({ [name]: value })}
    />
  )
}

interface SearchFiltersProps {
  filters: SearchFilterValues
  sources: SourceSummary[]
  onChange: FiltersChange
}

export function SearchFilters ({ filters, sources, onChange }: SearchFiltersProps) {
  const id = useId()
  const debounceRef = useRef<ReturnType<typeof setTimeout>>(undefined)
  const [moreOpen, setMoreOpen] = useState(false)

  // The text box updates instantly, but only tells the parent after the user stops typing.
  // If the filter changes from outside (e.g. removing its chip), sync the box during render.
  const [text, setText] = useState(filters.text)
  const [previousText, setPreviousText] = useState(filters.text)
  if (filters.text !== previousText) {
    setPreviousText(filters.text)
    setText(filters.text)
  }

  // Text typed but not yet sent to the parent, if any
  const pendingRef = useRef<string | null>(null)

  // On unmount the URL already belongs to the next page, so pending text is dropped there; leaving
  // the box (blur, which comes before a click on a job) or pressing Enter sends it right away
  useEffect(() => () => clearTimeout(debounceRef.current), [])

  const flushText = () => {
    clearTimeout(debounceRef.current)
    if (pendingRef.current === null) return
    const value = pendingRef.current
    pendingRef.current = null
    onChange({ text: value })
  }

  const handleTextChange = (event: ChangeEvent<HTMLInputElement>) => {
    const value = event.target.value
    setText(value)
    pendingRef.current = value
    clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(flushText, TEXT_DEBOUNCE_MS)
  }

  const moreCount = MORE_FILTER_KEYS.filter((key) => filters[key]).length
  const sourceOptions = sources.map(({ id: value, name: label }) => ({ value, label }))
  const selectProps = { id, filters, onChange }

  return (
    <form className={styles.filters} role='search' onSubmit={(event) => { event.preventDefault(); flushText() }}>
      <div className={styles.main}>
        <div className={styles.textField}>
          <label htmlFor={`${id}-text`} className='visually-hidden'>Search jobs</label>
          <input
            id={`${id}-text`}
            className='input'
            type='search'
            name='text'
            placeholder='Job title, company or keyword'
            autoComplete='off'
            value={text}
            onChange={handleTextChange}
            onBlur={flushText}
          />
        </div>

        <TechnologyFilter {...selectProps} />
        <ListSelect {...selectProps} name='level' label='Experience level' anyLabel='Any level' options={LEVELS} groups={LEVEL_GROUPS} />
        <ListSelect {...selectProps} name='workplace' label='Workplace' anyLabel='Any workplace' options={WORKPLACES} />

        {/* Only shown on small screens, where the other filters start collapsed */}
        <button
          type='button'
          className={`button button-secondary ${styles.toggle}`}
          aria-expanded={moreOpen}
          aria-controls={`${id}-more`}
          onClick={() => setMoreOpen(!moreOpen)}
        >
          {moreOpen ? 'Fewer filters' : 'More filters'}
          {moreCount > 0 && (
            <span className={styles.count}>
              {moreCount}<span className='visually-hidden'> active</span>
            </span>
          )}
        </button>
      </div>

      <div id={`${id}-more`} className={`${styles.more} ${moreOpen ? styles.open : ''}`}>
        <Select {...selectProps} name='postedWithin' label='Date posted' anyLabel='Any date' options={POSTED_WITHIN} />
        <Select {...selectProps} name='state' label='US state' anyLabel='Any state' options={US_STATES} />
        <ListSelect {...selectProps} name='employmentType' label='Contract' anyLabel='Any contract' options={EMPLOYMENT_TYPES} />
        <Select {...selectProps} name='minSalary' label='Minimum salary' anyLabel='Any salary' options={MIN_SALARIES} />
        <Select {...selectProps} name='source' label='Source' anyLabel='Any source' options={sourceOptions} />

        <label className={styles.checkbox}>
          <input
            type='checkbox'
            name='hasSalary'
            checked={filters.hasSalary === 'true'}
            onChange={(event) => onChange({ hasSalary: event.target.checked ? 'true' : '' })}
          />
          Salary shown
        </label>
      </div>
    </form>
  )
}
