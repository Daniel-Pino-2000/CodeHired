import { useEffect, useId, useState } from 'react'
import type { ChangeEvent, FormEvent } from 'react'
import { Link, useLocation } from 'react-router'
import type { Profile } from '@codehired/shared/api'
import { Field } from '../components/Field.tsx'
import { ResumeUpload } from '../components/ResumeUpload.tsx'
import fieldStyles from '../components/Field.module.css'
import { SkillsInput } from '../components/SkillsInput.tsx'
import { LEVELS, WORK_AUTHORIZATIONS, WORKPLACES } from '../config.ts'
import type { Option } from '../config.ts'
import { errorStatus } from '../services/api.ts'
import { useAuthStore } from '../store/authStore.ts'
import { useProfileStore } from '../store/profileStore.ts'
import { apiFieldErrors } from '../utils/auth.ts'
import { levelLabel, technologyLabel, workplaceLabel } from '../utils/format.ts'
import {
  experienceLabel,
  jobsForYouFilters,
  jobsForYouPath,
  PROFILE_LIMITS,
  profileLinks,
  toFormValues,
  toRequestBody,
  validateProfile
} from '../utils/profile.ts'
import type { ProfileErrors, ProfileField, ProfileFormValues } from '../utils/profile.ts'
import styles from './Profile.module.css'

const initials = (name: string) => name.trim().split(/\s+/).slice(0, 2).map((word) => word[0]).join('').toUpperCase()

type FieldChange = (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => void

interface CheckboxGroupProps<T extends string> {
  label: string
  options: Option<T>[]
  value: T[]
  hint: string
  onChange: (value: T[]) => void
}

// A labelled group of checkboxes; none checked means any. The picked values stay in the options'
// order, the same order the API keeps them in.
function CheckboxGroup<T extends string> ({ label, options, value, hint, onChange }: CheckboxGroupProps<T>) {
  const hintId = useId()
  const toggle = (option: T, checked: boolean) => {
    onChange(options.map((item) => item.value).filter((item) => (item === option ? checked : value.includes(item))))
  }
  return (
    <fieldset className={`${fieldStyles.field} ${styles.choices}`} aria-describedby={hintId}>
      <legend className={fieldStyles.label}>{label}</legend>
      <div className={styles.choiceList}>
        {options.map((option) => (
          <label key={option.value} className={styles.choice}>
            <input type='checkbox' checked={value.includes(option.value)} onChange={(event) => toggle(option.value, event.target.checked)} />
            {option.label}
          </label>
        ))}
      </div>
      <p id={hintId} className={fieldStyles.hint}>{hint}</p>
    </fieldset>
  )
}

const WORK_AUTHORIZATION_CHOICES = [{ value: '', label: 'Prefer not to say' }, ...WORK_AUTHORIZATIONS] as const

// Optional (#358). Only the user's own fit checks and digest use the answer, so the preview below,
// which shows the profile as others would read it, leaves it out.
function WorkAuthorizationField ({ value, onChange, error }: { value: string, onChange: FieldChange, error?: string }) {
  const id = useId()
  return (
    <fieldset
      id='work-authorization'
      className={`${fieldStyles.field} ${styles.choices}`}
      aria-describedby={error ? `${id}-hint ${id}-error` : `${id}-hint`}
    >
      <legend className={fieldStyles.label}>Work authorization in the US (optional)</legend>
      <div className={styles.choiceList}>
        {WORK_AUTHORIZATION_CHOICES.map((option) => (
          <label key={option.value} className={styles.choice}>
            <input type='radio' name='workAuthorization' value={option.value} checked={value === option.value} onChange={onChange} />
            {option.label}
          </label>
        ))}
      </div>
      <p id={`${id}-hint`} className={fieldStyles.hint}>
        Many postings ask for citizenship or don't sponsor visas: your fit checks and daily jobs compare your answer with
        them. Employers don't see it, and it's never sent to the AI.
      </p>
      {error && <p id={`${id}-error`} className={fieldStyles.error}>{error}</p>}
    </fieldset>
  )
}

// A fit check links to the field it needs (#358): `/profile#work-authorization`
const LINKED_FIELDS = ['location', 'work-authorization']

function useFocusLinkedField () {
  const { hash } = useLocation()
  useEffect(() => {
    const id = hash.slice(1)
    if (!LINKED_FIELDS.includes(id)) return
    const field = document.getElementById(id)
    // In a group of choices, the one picked
    const input = field?.matches('input') ? field : field?.querySelector<HTMLInputElement>('input:checked')
    input?.focus({ preventScroll: true })
    field?.scrollIntoView({ block: 'center' })
  }, [hash])
}

// How the profile reads, from what the form holds now. Links that aren't valid yet are left out,
// so nothing but a web link ever becomes an href.
function ProfilePreview ({ name, values, errors }: { name: string, values: ProfileFormValues, errors: ProfileErrors }) {
  const draft = toRequestBody(values)
  const years = Number.isInteger(draft.yearsOfExperience) && !errors.yearsOfExperience ? draft.yearsOfExperience : null
  const links = profileLinks({
    links: {
      github: errors['links.github'] ? null : draft.links.github,
      linkedin: errors['links.linkedin'] ? null : draft.links.linkedin,
      portfolio: errors['links.portfolio'] ? null : draft.links.portfolio
    },
    resumeUrl: errors.resumeUrl ? null : draft.resumeUrl
  })
  const facts = [draft.location, experienceLabel(years)].filter(Boolean)
  const lookingFor = [...draft.desiredLevels.map(levelLabel), ...draft.desiredWorkplaces.map(workplaceLabel)]
  const isEmpty = !draft.headline && facts.length === 0 && !draft.bio && draft.skills.length === 0 && draft.otherSkills.length === 0 && lookingFor.length === 0 && links.length === 0

  return (
    <article className={styles.preview} aria-labelledby='profile-preview-title'>
      <p className={styles.previewLabel} id='profile-preview-title'>Preview</p>

      <header className={styles.who}>
        <span className={styles.avatar} aria-hidden='true'>{initials(name) || '?'}</span>
        <div>
          <h2 className={styles.name}>{name}</h2>
          {draft.headline && <p className={styles.headline}>{draft.headline}</p>}
        </div>
      </header>

      {facts.length > 0 && <p className={styles.facts}>{facts.join(' · ')}</p>}
      {draft.bio && <p className={styles.about}>{draft.bio}</p>}

      {(draft.skills.length > 0 || draft.otherSkills.length > 0) && (
        <ul className={styles.tags} aria-label='Skills'>
          {draft.skills.map((slug) => <li key={slug} className='tag tag-brand'>{technologyLabel(slug)}</li>)}
          {draft.otherSkills.map((name) => <li key={`other-${name}`} className='tag'>{name}</li>)}
        </ul>
      )}

      {lookingFor.length > 0 && (
        <p className={styles.lookingFor}>
          <span>Looking for</span>
          {lookingFor.map((label) => <span key={label} className='tag'>{label}</span>)}
        </p>
      )}

      {links.length > 0 && (
        <ul className={styles.links}>
          {links.map(({ label, url }) => (
            <li key={label}><a href={url} target='_blank' rel='noopener noreferrer'>{label} ↗</a></li>
          ))}
        </ul>
      )}

      {isEmpty && <p className={styles.empty}>Fill in the form and your profile shows up here.</p>}
    </article>
  )
}

function ProfileForm ({ profile, name, userId }: { profile: Profile, name: string, userId: number }) {
  const id = useId()
  const save = useProfileStore((state) => state.save)
  const [values, setValues] = useState(() => toFormValues(profile))
  const [errors, setErrors] = useState<ProfileErrors>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [saved, setSaved] = useState<Profile | null>(null)
  useFocusLinkedField()

  const setValue = (field: ProfileField, value: string | string[]) => {
    setValues((current) => ({ ...current, [field]: value }))
    if (errors[field]) setErrors((current) => ({ ...current, [field]: undefined }))
    setSaved(null)
  }
  // Every field is named after its value
  const handleChange: FieldChange = (event) => setValue(event.target.name as ProfileField, event.target.value)

  // Only the problems with what is typed now: the preview leaves out links that aren't valid yet
  const liveErrors = validateProfile(values)

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setErrors(liveErrors)
    setFormError(null)
    setSaved(null)
    if (Object.keys(liveErrors).length > 0) return

    setSubmitting(true)
    try {
      const profile = await save(toRequestBody(values))
      setValues(toFormValues(profile))
      setSaved(profile)
    } catch (error) {
      const fieldErrors = apiFieldErrors(error)
      setErrors(fieldErrors)
      // A signed-out user is sent to the login page: nothing to show here
      if (errorStatus(error) !== 401 && Object.keys(fieldErrors).length === 0) setFormError("Couldn't save your profile. Try again.")
    } finally {
      setSubmitting(false)
    }
  }

  // Skills found in the uploaded resume join the list, up to its limit
  const addSkills = (slugs: string[]) => setValue('skills', [...new Set([...values.skills, ...slugs])].slice(0, PROFILE_LIMITS.skills - values.otherSkills.length))

  const fieldProps = (field: Exclude<ProfileField, 'skills' | 'otherSkills'>) => ({ name: field, value: values[field], onChange: handleChange, error: errors[field] })

  return (
    <div className={styles.layout}>
      <form className={styles.form} onSubmit={handleSubmit} noValidate>
        {formError && <p role='alert' className={styles.formError}>{formError}</p>}

        <fieldset className={styles.section}>
          <legend>About you</legend>
          <Field label='Headline' placeholder='Frontend developer who loves accessible UIs' maxLength={PROFILE_LIMITS.headline} {...fieldProps('headline')} />
          <div className={styles.grid}>
            <Field id='location' label='Location' placeholder='Austin, TX' maxLength={PROFILE_LIMITS.location} autoComplete='address-level2' {...fieldProps('location')} />
            <Field label='Years of experience' type='number' inputMode='numeric' min={0} max={PROFILE_LIMITS.yearsOfExperience} step={1} {...fieldProps('yearsOfExperience')} />
          </div>
          <WorkAuthorizationField value={values.workAuthorization} onChange={handleChange} error={errors.workAuthorization} />
          <div className={fieldStyles.field}>
            <label htmlFor={`${id}-bio`} className={fieldStyles.label}>About</label>
            <textarea
              id={`${id}-bio`}
              name='bio'
              className={`input ${styles.bio}`}
              rows={4}
              maxLength={PROFILE_LIMITS.bio}
              placeholder='What you build, what you want to work on next'
              value={values.bio}
              onChange={handleChange}
              aria-invalid={errors.bio ? 'true' : undefined}
            />
            {errors.bio && <p className={fieldStyles.error}>{errors.bio}</p>}
          </div>
        </fieldset>

        <fieldset className={styles.section}>
          <legend>Skills</legend>
          <SkillsInput
            label='Technologies you work with'
            value={values.skills}
            onChange={(skills) => setValue('skills', skills)}
            otherValue={values.otherSkills}
            onOtherChange={(otherSkills) => setValue('otherSkills', otherSkills)}
            error={errors.skills ?? errors.otherSkills}
            hint={`Up to ${PROFILE_LIMITS.skills}. "Jobs for you" shows jobs that use any of them. Not in the list? Add it as another skill.`}
          />
        </fieldset>

        <fieldset className={styles.section}>
          <legend>What you're looking for</legend>
          <CheckboxGroup
            label='Level'
            options={LEVELS}
            value={values.desiredLevels}
            onChange={(levels) => setValue('desiredLevels', levels)}
            hint='Pick every level you would take. None picked means any level.'
          />
          <CheckboxGroup
            label='Workplace'
            options={WORKPLACES}
            value={values.desiredWorkplaces}
            onChange={(workplaces) => setValue('desiredWorkplaces', workplaces)}
            hint='None picked means any workplace.'
          />
        </fieldset>

        <fieldset className={styles.section}>
          <legend>Links and resume</legend>
          <ResumeUpload
            userId={userId}
            onAddSkills={addSkills}
            hasLocation={values.location.trim() !== ''}
            onAddLocation={(location) => setValue('location', location)}
          />
          <div className={styles.grid}>
            <Field label='GitHub' type='url' inputMode='url' placeholder='https://github.com/you' maxLength={PROFILE_LIMITS.url} {...fieldProps('links.github')} />
            <Field label='LinkedIn' type='url' inputMode='url' placeholder='https://www.linkedin.com/in/you' maxLength={PROFILE_LIMITS.url} {...fieldProps('links.linkedin')} />
            <Field label='Portfolio' type='url' inputMode='url' placeholder='https://' maxLength={PROFILE_LIMITS.url} {...fieldProps('links.portfolio')} />
            <Field
              label='Resume link'
              type='url'
              inputMode='url'
              placeholder='https://'
              maxLength={PROFILE_LIMITS.url}
              hint='Or a link anyone can open, like a shared Google Drive or Dropbox file'
              {...fieldProps('resumeUrl')}
            />
          </div>
        </fieldset>

        <div className={styles.actions}>
          <button type='submit' className='button button-primary' disabled={submitting} aria-busy={submitting}>
            {submitting ? 'Saving…' : 'Save profile'}
          </button>
          <p className={styles.saved} aria-live='polite'>
            {saved && (
              <>
                Profile saved.{' '}
                {jobsForYouFilters(saved) && <Link to={jobsForYouPath(saved)}>See jobs for you →</Link>}
              </>
            )}
          </p>
        </div>
      </form>

      <ProfilePreview name={name} values={values} errors={liveErrors} />
    </div>
  )
}

// The signed-in user's candidate profile: a form, and a preview of how it reads. Behind
// ProtectedRoute, so `user` is always set here.
export default function ProfilePage () {
  const user = useAuthStore((state) => state.user)
  const profile = useProfileStore((state) => state.profile)
  const status = useProfileStore((state) => state.status)
  const load = useProfileStore((state) => state.load)

  return (
    <section className={`container ${styles.page}`}>
      <title>Your profile · CodeHired</title>

      <header className={styles.header}>
        <h1>Your profile</h1>
        <p className={styles.subtitle}>Your skills and what you're looking for pick the jobs on your home page.</p>
      </header>

      {/* The form starts from the saved profile, so it waits for it */}
      {(status === 'idle' || status === 'loading') && <div className={styles.loading} aria-busy='true' aria-label='Loading your profile' />}
      {status === 'error' && (
        <div role='alert' className={styles.loadError}>
          <p>Couldn't load your profile.</p>
          <button type='button' className='button button-primary' onClick={load}>Try again</button>
        </div>
      )}
      {status === 'ready' && profile && user && <ProfileForm profile={profile} name={user.name} userId={user.id} />}
    </section>
  )
}
