import { useId, useState, type ReactNode } from 'react'
import {
  addOwnLine,
  baseText,
  chooseSuggestion,
  draftCounts,
  inResume,
  isChanged,
  lineOrigin,
  removeLine,
  setLineText,
  wordDiff,
  type DraftEntry,
  type DraftLine,
  type ResumeDraft
} from '../utils/resumeDraft.ts'
import styles from './ResumeEditor.module.css'

const MAX_LINE = 600

// The line's words, with what changed from `other` marked: removed words on the "before" side,
// added ones on the "after" side
function Marked ({ before, after, side }: { before: string, after: string, side: 'before' | 'after' }) {
  const parts = wordDiff(before, after).filter((part) => part.change === 'same' || part.change === (side === 'before' ? 'removed' : 'added'))
  return (
    <>
      {parts.map((part, index) => {
        if (part.change === 'same') return <span key={index}>{part.text}</span>
        return side === 'before'
          ? <del key={index} className={styles.removedWords}>{part.text}</del>
          : <ins key={index} className={styles.addedWords}>{part.text}</ins>
      })}
    </>
  )
}

function Badge ({ tone, children }: { tone: 'checked' | 'yours' | 'muted', children: ReactNode }) {
  return <span className={`${styles.badge} ${styles[tone]}`}>{children}</span>
}

interface RowProps {
  line: DraftLine
  editing: boolean
  // What the right side is called: "Tailored", "Strengthened"
  label: string
  renderSources: (ids: string[]) => ReactNode
  onEdit: (editing: boolean) => void
  onChange: (update: (draft: ResumeDraft) => ResumeDraft) => void
}

function Row ({ line, editing, label, renderSources, onEdit, onChange }: RowProps) {
  const origin = lineOrigin(line)
  const shown = inResume(line)
  const { suggestion } = line
  const isNew = line.original === null
  const editId = useId()

  let status: ReactNode = null
  if (line.removed) status = <Badge tone='muted'>Removed by you</Badge>
  else if (origin === 'yours') status = <Badge tone='yours'>Your line, not checked</Badge>
  else if (origin === 'edited') status = <Badge tone='yours'>Your edit, not checked</Badge>
  else if (origin === 'suggested') {
    status = <Badge tone='checked'>{suggestion?.kind === 'add' ? 'New line, checked' : suggestion?.kind === 'skills' ? 'Skills list, checked' : 'Reworded, checked'}</Badge>
  } else if (suggestion && !line.useSuggestion) status = <Badge tone='muted'>Suggestion not used</Badge>

  return (
    <li className={`${styles.row} ${shown ? '' : styles.out}`}>
      <div className={styles.before}>
        <span className='visually-hidden'>Your resume: </span>
        {isNew
          ? <span className={styles.none}>{origin === 'yours' ? 'Not in your resume' : 'New line'}</span>
          : <Marked before={line.original ?? ''} after={shown ? line.text : ''} side='before' />}
      </div>
      <div className={styles.after}>
        <span className='visually-hidden'>{label}: </span>
        {editing
          ? (
            <div className={styles.edit}>
              <label htmlFor={editId} className='visually-hidden'>Edit this line</label>
              <textarea
                id={editId}
                rows={2}
                maxLength={MAX_LINE}
                value={line.text}
                // The field opens when the user asks to edit or adds a line
                autoFocus
                onChange={(event) => onChange((draft) => setLineText(draft, line.key, event.target.value))}
              />
              <button type='button' className='button button-secondary' onClick={() => onEdit(false)}>Done</button>
            </div>
            )
          : shown
            ? <p className={styles.text}><Marked before={line.original ?? ''} after={line.text} side='after' /></p>
            : <p className={styles.none}>Not in the download</p>}
        <div className={styles.meta}>
          {status}
          {suggestion && line.useSuggestion && !line.removed && suggestion.why && <span className={styles.why}>{suggestion.why}</span>}
        </div>
        {suggestion && line.useSuggestion && !line.removed && renderSources(suggestion.sources)}
        <div className={styles.actions}>
          {!line.removed && !editing && shown && (
            <button type='button' className={styles.action} onClick={() => onEdit(true)}>Edit</button>
          )}
          {origin === 'edited' && !editing && (
            <button type='button' className={styles.action} onClick={() => onChange((draft) => setLineText(draft, line.key, baseText(line)))}>
              Undo my edit
            </button>
          )}
          {suggestion && !line.removed && (
            line.useSuggestion
              ? (
                <button type='button' className={styles.action} onClick={() => onChange((draft) => chooseSuggestion(draft, line.key, false))}>
                  {isNew ? "Don't add it" : 'Keep my original'}
                </button>
                )
              : (
                <button type='button' className={styles.action} onClick={() => onChange((draft) => chooseSuggestion(draft, line.key, true))}>
                  {isNew ? 'Add it' : 'Use the suggestion'}
                </button>
                )
          )}
          {!editing && (line.removed
            ? <button type='button' className={styles.action} onClick={() => onChange((draft) => removeLine(draft, line.key, false))}>Put it back</button>
            : (shown || origin === 'yours') && (
              <button type='button' className={styles.action} onClick={() => onChange((draft) => removeLine(draft, line.key))}>Remove</button>
              ))}
        </div>
      </div>
    </li>
  )
}

interface ResumeEditorProps {
  draft: ResumeDraft
  onChange: (draft: ResumeDraft) => void
  renderSources: (ids: string[]) => ReactNode
  // What the right side is called
  label?: string
}

// The full rewritten resume (#135) side by side with the resume it came from: every change marked
// word by word and linked to its sources, each one undoable, every line editable in place, and
// lines of the user's own added. What the right side shows is what downloads.
export function ResumeEditor ({ draft, onChange, renderSources, label = 'Tailored' }: ResumeEditorProps) {
  const [editing, setEditing] = useState<string | null>(null)
  const [changesOnly, setChangesOnly] = useState(false)
  const counts = draftCounts(draft)

  const update = (change: (current: ResumeDraft) => ResumeDraft) => onChange(change(draft))

  function addLine (entry: DraftEntry) {
    const [next, key] = addOwnLine(draft, entry.key)
    onChange(next)
    setEditing(key)
    setChangesOnly(false)
  }

  const visible = (entry: DraftEntry) => entry.lines.filter((line) => !changesOnly || isChanged(line) || line.key === editing)

  return (
    <div className={styles.editor}>
      <div className={styles.toolbar}>
        <p className={styles.counts}>
          {counts.suggested} {counts.suggested === 1 ? 'checked change' : 'checked changes'} in place
          {counts.yours > 0 && `, ${counts.yours} ${counts.yours === 1 ? 'line' : 'lines'} of your own`}
        </p>
        <label className={styles.toggle}>
          <input type='checkbox' checked={changesOnly} onChange={(event) => setChangesOnly(event.target.checked)} />
          Show changes only
        </label>
      </div>
      <div className={styles.columns} aria-hidden='true'>
        <span>Your resume</span>
        <span>{label}</span>
      </div>
      {draft.sections.map((section) => {
        const entries = section.entries.filter((entry) => !changesOnly || visible(entry).length > 0)
        if (entries.length === 0) return null
        return (
          <section key={section.key} className={styles.section}>
            {section.title && <h4 className={styles.sectionTitle}>{section.title}</h4>}
            {entries.map((entry) => (
              <div key={entry.key} className={styles.entry}>
                {entry.heading && <p className={styles.heading}>{entry.heading}</p>}
                <ul className={styles.rows}>
                  {visible(entry).map((line) => (
                    <Row
                      key={line.key}
                      line={line}
                      editing={editing === line.key}
                      label={label}
                      renderSources={renderSources}
                      onEdit={(open) => setEditing(open ? line.key : null)}
                      onChange={update}
                    />
                  ))}
                </ul>
                {!changesOnly && section.key !== 'skills' && (
                  <button type='button' className={styles.addLine} onClick={() => addLine(entry)}>
                    + Add a line{entry.heading ? ` under ${entry.heading.split(' | ')[0]}` : section.title ? ` to ${section.title}` : ''}
                  </button>
                )}
              </div>
            ))}
          </section>
        )
      })}
    </div>
  )
}
