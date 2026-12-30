// Degrees in the fit check (#362): a port of apps/agent/codehired_agent/degrees.py, line by line, so
// the daily digest judges a degree as the fit check does. The rules are explained there. Both read
// packages/shared/degrees.json and are tested against packages/shared/degree-vectors.json: change the
// rules in both and add a case there.
import dictionary from '@codehired/shared/degrees.json' with { type: 'json' }

export type CandidateFit = 'meets' | 'gap' | 'unknown'

// One education entry of the reviewed resume, as the user left it
export interface Degree {
  degree: string
  start: string
  end: string
}

export interface Education {
  // `not_read`: nobody asked for it, or reading it failed
  status: 'reviewed' | 'not_reviewed' | 'no_resume' | 'not_read'
  degrees: readonly Degree[]
}

export const NOT_READ: Education = { status: 'not_read', degrees: [] }

const HIGH_SCHOOL = 0
const BACHELOR = 2
// Groups of fields close enough for "or a related field"
const RELATED_GROUPS: ReadonlySet<string> = new Set(['computing', 'math'])

interface LevelEntry { rank: number, match: string[], exact?: string[], resume?: string[] }
interface FieldEntry { match: string[], exact?: string[], groups: string[], accepts?: string[] }

// Nothing to match is a pattern that never does
const whole = (sources: readonly string[] = [], flags = '') =>
  new RegExp(`(?<![\\w.])(?:${sources.join('|') || '(?!)'})(?!\\w)`, `g${flags}`)

const LEVELS = (dictionary.levels as LevelEntry[]).map(({ rank, match, exact, resume }) => ({
  rank,
  patterns: [whole(match, 'i'), whole(exact)],
  // "MS" and "BA" are also a state and a job title: read alone only on a resume
  onResume: whole(resume)
}))
const FIELDS = Object.entries(dictionary.fields as Record<string, FieldEntry>)
  .map(([name, { match, exact }]) => ({ name, patterns: [whole(match, 'i'), whole(exact)] }))
const GROUPS = new Map(Object.entries(dictionary.fields as Record<string, FieldEntry>).map(([name, { groups }]) => [name, groups]))
const ACCEPTS = new Map(Object.entries(dictionary.fields as Record<string, FieldEntry>).map(([name, { accepts }]) => [name, accepts ?? []]))

// The fields a text names for a degree
interface Fields {
  // Slugs of the dictionary, broad ones too ("engineering", "stem")
  names: Set<string>
  // Everything the text lists, in its own words: "healthcare administration"
  items: Set<string>
  // "or a related field"
  related: boolean
}

const noFields = (): Fields => ({ names: new Set(), items: new Set(), related: false })
const isAny = ({ names, items, related }: Fields) => names.size === 0 && items.size === 0 && !related

// What one finding asks for
export interface Asked {
  // The fields accepted at each level: "Bachelor's or Master's in Computer Science" has two
  levels: Map<number, Fields>
  // "A degree", no level given: a Bachelor's meets it, and nothing is a gap
  noLevel: boolean
  // "Bachelor's and Master's": the lower one is not enough
  both: boolean
}

export const lowestLevel = ({ levels }: Asked) => Math.min(...levels.keys())

// "BSCS", "MSEE"
const JOINED = /\b([BM]S)(CS|EE|IT)\b/g
const DEGREE_WORD = /(?<!high )(?<!some )(?<!greater )(?<!certain )\bdegrees?\b(?! of (?!science|arts))/gi
// Where the words about a degree's field end: a sentence, "with 5 years...", "or equivalent
// practical experience"
const FIELD_ENDS = /[.;•]|\bwith\b|\bplus\b|\bin lieu\b|(?:\b(?:and|or)\b|[,(+&])\s*(?:(?!(?:and|or|plus|with)\b)[\w'+/-]+ ){0,5}?(?:experience|years?|yrs?)\b/i
const PLACE = '(?:fields?|disciplines?|areas?|subjects?|majors?|degrees?|stud(?:y|ies)|programs?)'
const RELATED = new RegExp(
  String.raw`\b(?:related|relevant|similar|comparable|allied)\b(?: [\w-]+){0,2}? ${PLACE}\b` +
    String.raw`|\bequivalent ${PLACE}\b|\b(?:closely )?related\b`,
  'gi'
)
// Words around a degree that name no field. Any other word left over is a field these rules don't
// know, so the degree stays to be checked
const NOISE = new RegExp(
  String.raw`\b(?:a|an|the|of|in|from|or|and|at|any|is|are|be|to|as|for|has|have|having|hold|holding|must|we` +
    '|you|your|our|least|minimum|required?|requires|requirements?|requiring|preferred|preferably' +
    '|strongly|highly|desired|desirable|mandatory|needed|complete|completed|completion|earned' +
    '|obtained|accredited|university|college|institution|school|gpa|qualifications?' +
    '|level|higher|above|greater|better|more|advanced|foreign|equivalent|equivalents|equivalency' +
    "|relevant|similar|other|another|some|bachelors?|bachelor's|deg|masters?|master's|degrees?|diploma" +
    '|fields?|disciplines?|areas?|subjects?|majors?|majoring|study|studies|concentration|program' +
    '|programs|professional|practical|work|experience|years?|four|two|only|honou?rs|hons|cum|laude' +
    '|magna|summa|us|both|either|option|pursuing|currently|enrolled|recently|working|towards?' +
    String.raw`|successful|possession|candidates?|s)\b|[^\w\s]|\b\d[\w]*`,
  'gi'
)
const BETWEEN_ITEMS = /[,/;()&]|\bor\b|\band\b/i
const PREFERRED = /\b(?:preferred|a plus|desired|desirable|nice to have|bonus|an advantage|ideal)\b/i
const PREFERRED_BEFORE = /\b(?:preferably|ideally|preferred|prefer)\b:?(?: an?)?\s*$/i
// Only a connector between two levels: "Bachelor's or Master's", "BS/MS", "BS, MS or PhD"
const ONLY_JOINS = /^[\s,/(]*(?:(?:degrees?|or|and|and\/or)[\s,/(]*)*(?:an? )?\s*$/i
const LISTED = /^\s*(?:,|\/|&|\bor\b|\band\b)*\s*(?:(?:or|and) )?(?:an? )?$/i
const ENDS_WITH_AND = /(?<!\/)\band (?:an? )?\s*$/i
// "or equivalent", "or equivalent practical experience", "in lieu of a degree", "or 8 years of..."
// A "foreign equivalent" is another degree, not experience. Also words that offer the degree as one
// way among others: "or a Master's degree...", "we will also accept a Master's"
const EXPERIENCE_INSTEAD = new RegExp(
  String.raw`\bor (?:(?!foreign\b)[\w-]+ ){0,3}?equivalen(?:t|cy)\b(?! ${PLACE}\b)` +
    String.raw`|\bequivalent (?:[\w/-]+ ){0,4}experience\b|\bin (?:lieu|place) of\b` +
    String.raw`|\bor (?!more\b)(?:(?!(?:and|or|with|plus|${PLACE})\b)[\w'+/-]+ ){0,6}experience\b` +
    String.raw`|\b(?:alternative|alternatively|commensurate|substitutes?|welcome|can satisfy)\b` +
    String.raw`|\balso (?:accept|be (?:accepted|considered))|^or\b`,
  'i'
)
const STUDYING = /\b(?:pursuing|enrolled|working towards?|studying|in progress|current students?)\b/i
const YEARS = /\b\d{1,2}\s*\+?\s*(?:-\s*\d{1,2}\s*\+?\s*)?(?:years?|yrs?)\b/i
const OR_JUST_BEFORE = /\bor (?:(?!(?:and|or|with|plus|related|similar|relevant|comparable|equivalent)\b)[\w'+-]+ ){0,4}$/i

const words = (text: string) => text.split(/\s+/).filter(Boolean)

const clean = (text: string) =>
  words(text.replace(/[‘’]/g, "'").replace(/[–—\u2010\u2011]/g, '-')).join(' ').replace(JOINED, '$1 $2')

interface Span { start: number, end: number }
// `rank` null: "a degree"
interface Mention extends Span { rank: number | null }

const spans = (text: string, regex: RegExp): Span[] =>
  [...text.matchAll(regex)].map((match) => ({ start: match.index, end: match.index + match[0].length }))

// In order, and of two that overlap the longer one
function apart<T extends Span> (found: T[]): T[] {
  const kept: T[] = []
  for (const span of found.sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (kept.length === 0 || span.start >= kept[kept.length - 1].end) kept.push(span)
  }
  return kept
}

// The degree levels a text names, in order, or the word "degree" when it names none
function mentionsIn (text: string, resume = false): Mention[] {
  const found = LEVELS.flatMap(({ rank, patterns, onResume }) =>
    [...patterns, ...(resume ? [onResume] : [])].flatMap((regex) => spans(text, regex).map((span) => ({ ...span, rank }))))
  const kept: Mention[] = apart(found)
  return kept.length > 0 ? kept : spans(text, DEGREE_WORD).map((span) => ({ ...span, rank: null }))
}

const fieldSpans = (text: string) =>
  apart(FIELDS.flatMap(({ name, patterns }) => patterns.flatMap((regex) => spans(text, regex).map((span) => ({ ...span, name })))))

const withoutNoise = (text: string) => words(text.replace(NOISE, ' ')).join(' ')

// The fields listed in the words after (or before) a degree
function fieldsIn (text: string): Fields {
  const rest = text.replace(RELATED, ' , ')
  return {
    names: new Set(fieldSpans(rest).map(({ name }) => name)),
    items: new Set(rest.split(BETWEEN_ITEMS).map((item) => withoutNoise(item).toLowerCase()).filter(Boolean)),
    related: spans(text, RELATED).length > 0
  }
}

// The field right before a degree: "Computer Science or Engineering degree", "nursing degree"
function fieldsBefore (before: string, level: boolean): Fields {
  const text = before.split(/[.;:]/).at(-1)!.trimEnd()
  let start = text.length
  const related = spans(text, RELATED).at(-1)
  if (related?.end === start) start = related.start
  for (const span of fieldSpans(text).reverse()) {
    // The first one ends right at the degree; the ones before it are listed with it
    const between = text.slice(span.end, start)
    if ((start === text.length && between.trim() !== '') || !LISTED.test(between)) break
    start = span.start
  }
  if (start < text.length) return fieldsIn(text.slice(start))
  // "A nursing degree": a field these rules don't know. "Requires a Bachelor's" names none
  const word = text.split(' ').at(-1)!
  return level || withoutNoise(word) === '' ? noFields() : { ...noFields(), items: new Set([word.toLowerCase()]) }
}

// Adds the fields one more alternative accepts at a level. One that names none ("Bachelor's
// degree", beside "Bachelor's in Computer Science") is the same degree told shorter
function add (levels: Map<number, Fields>, rank: number, named: Fields) {
  const fields = levels.get(rank) ?? noFields()
  for (const name of named.names) fields.names.add(name)
  for (const item of named.items) fields.items.add(item)
  fields.related ||= named.related
  levels.set(rank, fields)
}

// The degree a text asks for, or null when it asks for none
export function readAsked (raw: string): Asked | null {
  const text = clean(raw)
  const found = mentionsIn(text)
  if (found.length === 0) return null
  let mentions = found.map((mention, n) => ({ ...mention, until: found[n + 1]?.start ?? text.length }))
  // "Bachelor's required, Master's preferred" asks for the Bachelor's
  const needed = mentions.filter(({ start, end, until }) =>
    !PREFERRED.test(text.slice(end, until)) && !PREFERRED_BEFORE.test(text.slice(0, start)))
  if (needed.length > 0) mentions = needed

  let both = false
  const parts = mentions.map(({ start, end, until, rank }, n) => {
    const after = text.slice(end, until)
    const cut = after.search(FIELD_ENDS)
    if (n + 1 < mentions.length && ENDS_WITH_AND.test(after)) both = true
    const named = fieldsIn(cut === -1 ? after : after.slice(0, cut))
    return isAny(named) ? fieldsBefore(text.slice(n > 0 ? mentions[n - 1].end : 0, start), rank !== null) : named
  })
  // "Bachelor's or Master's in Computer Science": the field belongs to both
  for (let n = parts.length - 2; n >= 0; n--) {
    if (isAny(parts[n]) && ONLY_JOINS.test(text.slice(mentions[n].end, mentions[n + 1].start))) parts[n] = parts[n + 1]
  }
  // "Bachelor's in Computer Science, or a Master's"
  for (let n = 1; n < parts.length; n++) {
    if (isAny(parts[n])) parts[n] = parts[n - 1]
  }

  let levels = new Map<number, Fields>()
  mentions.forEach(({ rank }, n) => { add(levels, rank ?? BACHELOR, parts[n]) })
  if (both) {
    const highest = Math.max(...levels.keys())
    levels = new Map([[highest, levels.get(highest)!]])
  }
  return { levels, noLevel: mentions.every(({ rank }) => rank === null), both }
}

const JUDGED: ReadonlySet<string> = new Set(['experience', 'required_skill', 'nice_to_have_skill', 'other'])

// The degree a finding asks for: by the requirement's own words, and by its quote for the level or
// the field they leave out. Null when it is about something else
export function askedBy (category: string, requirement: string, quote: string): Asked | null {
  if (!JUDGED.has(category)) return null
  const asked = readAsked(requirement)
  const quoted = readAsked(quote)
  if (!asked) {
    // "Computer Science", quoting "Bachelor's Degree Computer Science"
    const text = clean(requirement)
    const named = fieldsIn(text)
    const onlyFields = named.related || (fieldSpans(text).length > 0 && hasOnlyFields(text))
    if (category !== 'experience' || !quoted || !onlyFields) return null
    return { levels: new Map([[lowestLevel(quoted), named]]), noLevel: quoted.noLevel, both: quoted.both }
  }
  if (!quoted) return asked
  if (asked.noLevel && !quoted.noLevel) {
    const named = asked.levels.get(BACHELOR)!
    if (isAny(named)) return quoted
    return { levels: new Map([[lowestLevel(quoted), named]]), noLevel: false, both: quoted.both }
  }
  for (const [rank, named] of asked.levels) {
    if (isAny(named) && quoted.levels.has(rank)) asked.levels.set(rank, quoted.levels.get(rank)!)
  }
  return asked
}

function hasOnlyFields (text: string): boolean {
  let rest = text.replace(RELATED, ' ')
  for (const { start, end } of fieldSpans(rest).reverse()) rest = `${rest.slice(0, start)} ${rest.slice(end)}`
  return withoutNoise(rest) === ''
}

// Whether experience will do in place of the degree: "or equivalent experience"
export const experienceInstead = (text: string) => EXPERIENCE_INSTEAD.test(clean(text))

// Whether the posting wants people still working on the degree: "currently pursuing a Bachelor's"
export const isForStudents = (text: string) => STUDYING.test(clean(text))

// Whether the years asked for and the degree are a choice ("Bachelor's degree or 5+ years"), not
// both needed ("Bachelor's degree and 5+ years")
export function eitherYearsOrDegree (raw: string): boolean {
  const text = clean(raw)
  const years = YEARS.exec(text)
  const degree = mentionsIn(text)[0]
  if (!years || !degree) return false
  const between = degree.start < years.index
    ? text.slice(degree.end, years.index)
    : text.slice(years.index + years[0].length, degree.start)
  return OR_JUST_BEFORE.test(`${between.trimEnd()} `)
}

// --- The resume's side ---

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const SEASONS: Record<string, number> = { spring: 5, summer: 8, fall: 12, autumn: 12, winter: 12 }
const ENDS_ON = new RegExp(
  String.raw`(?:\b(?<word>jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|spring|summer|fall|autumn|winter)` +
    String.raw`[a-z]*\.?,?\s*(?:\d{1,2},?\s+)?|\b(?<number>0?[1-9]|1[0-2])\s*[/.-]\s*)?` +
    String.raw`(?:\b(?<year>(?:19|20)\d\d)|'(?<short>\d\d))\b(?:-(?<iso>0[1-9]|1[0-2])\b)?`,
  'gi'
)
const NOT_FINISHED = new RegExp(
  String.raw`\b(?:present|current(?:ly)?|now|ongoing|today|in progress|expected|anticipated|pursuing` +
    '|candidate|incomplete|unfinished|(?:not|never) (?:completed?|finished)|did not|dropped out' +
    '|withdrew|left|coursework|credits? (?:completed|earned|towards?)|courses? towards?' +
    String.raw`|some college|studying|student|to date|tbd)\b`,
  'i'
)
const EXPECTED = /^(?:expected|anticipated|est\.?|estimated)(?: graduation)?(?: in)?:?\s*/i
const MINOR = /[,;(|]?\s*(?:with (?:an? )?)?\bminors?\b.*$/i
// Entries of an education section that are no degree
const NOT_A_DEGREE = /\b(?:certificat\w*|bootcamp|boot camp|nanodegree|courses?|diploma|training|workshop)\b/i

interface Held {
  // Null: no level these rules can read
  rank: number | null
  fields: Fields
  finished: boolean
  text: string
}

interface YearMonth { year: number, month: number | null }

// The last year a text gives, with its month when it has one
function lastDate (text: string): YearMonth | null {
  const last = [...text.matchAll(ENDS_ON)].at(-1)?.groups
  if (!last) return null
  const year = last.year ? Number(last.year) : 2000 + Number(last.short)
  if (last.word) {
    const word = last.word.toLowerCase()
    return { year, month: SEASONS[word] ?? MONTHS.indexOf(word) + 1 }
  }
  const number = last.number ?? last.iso
  return { year, month: number ? Number(number) : null }
}

// Whether a date is still to come. This month counts; a year alone only from the next one
const isLater = ({ year, month }: YearMonth, today: { year: number, month: number }) =>
  year > today.year || (year === today.year && month !== null && month >= today.month)

// One education entry; null for a course or a certificate, which is no degree
function readHeld (entry: Degree, now: Date): Held | null {
  const today = { year: now.getUTCFullYear(), month: now.getUTCMonth() + 1 }
  const text = clean(entry.degree)
  const start = clean(entry.start)
  const end = clean(entry.end)
  const degree = text.replace(MINOR, '')
  const mentions = mentionsIn(degree, true)
  if (mentions.length === 0 && NOT_A_DEGREE.test(text)) return null
  const ranks = mentions.flatMap(({ rank }) => rank ?? [])
  let rest = degree
  for (const mention of [...mentions].reverse()) rest = `${rest.slice(0, mention.start)} , ${rest.slice(mention.end)}`
  // The date inside "BSc Computer Science (2019)" is the end when the entry gives none
  const ends = lastDate(end) ?? (end ? null : lastDate(text))

  let note = ''
  let finished = true
  if (NOT_FINISHED.test(`${text} | ${end}`) || (ends && isLater(ends, today))) {
    finished = false
    const when = lastDate(end) ? end.replace(EXPECTED, '') : ''
    note = `, in progress${when ? `, ends ${when}` : ''}`
    // "Expected May 2025", long past: the words the user left are all there is to say
    if (ends && !isLater(ends, today)) note = NOT_FINISHED.test(end) ? `, ${end}` : ''
  } else if (ends?.year === today.year && ends.month === null) {
    // "2022 - 2026" during 2026: students write their dates this way too
    finished = false
    note = end ? `, ends ${end}` : ''
  } else if (ends === null && start) {
    finished = false
    note = ', no end date'
  }
  return { rank: ranks.length > 0 ? Math.max(...ranks) : null, fields: fieldsIn(rest), finished, text: `${text}${note}` }
}

function isRightField (held: Fields, asked: Fields): boolean {
  if (isAny(asked) || [...held.items].some((item) => asked.items.has(item))) return true
  return [...held.names].some((name) => {
    const groups = GROUPS.get(name)!
    if (asked.names.has(name) || [...asked.names].some((other) => ACCEPTS.get(other)!.some((group) => groups.includes(group)))) return true
    if (!asked.related) return false
    return [...asked.names].some((other) => GROUPS.get(other)!.some((group) => RELATED_GROUPS.has(group) && groups.includes(group))) ||
      // "Engineering or a related field", with no kind of engineering named
      (asked.names.has('engineering') && groups.includes('computing'))
  })
}

export interface Answer {
  fit: CandidateFit
  // What was compared, from the resume; null when there is no reviewed resume to compare
  text: string | null
}

export const NO_DEGREE_LISTED = 'no degree listed'

// The degrees of the reviewed resume against one asked for. `studying`: the posting is for people
// still working on it ("currently pursuing a Bachelor's")
export function judgeDegree (asked: Asked, education: Education, now: Date, studying: boolean): Answer {
  if (education.status !== 'reviewed') return { fit: 'unknown', text: null }
  const held = education.degrees.flatMap((entry) => readHeld(entry, now) ?? [])
  if (held.length === 0) return { fit: 'unknown', text: NO_DEGREE_LISTED }
  // "Bachelor's and 5 years, or a high school diploma and 8": the diploma asks for more years, so
  // it neither meets the requirement alone nor leaves a gap
  const college = [...asked.levels].filter(([rank]) => rank > HIGH_SCHOOL)
  const levels = college.length > 0 ? college : [...asked.levels]

  const met = held.find(({ rank, fields, finished }) => {
    if (rank === null) return false
    if (college.length === 0 && rank > HIGH_SCHOOL) return true
    return finished !== studying && levels.some(([level, named]) => rank >= level && isRightField(fields, named))
  })
  if (met) return { fit: 'meets', text: met.text }
  const text = [...new Set(held.map((one) => one.text).filter(Boolean))].slice(0, 3).join('; ') || NO_DEGREE_LISTED
  const lowest = lowestLevel(asked)
  const tooLow = held.every(({ rank }) => rank !== null && rank < lowest)
  return { fit: tooLow && !(asked.noLevel || asked.both || studying) ? 'gap' : 'unknown', text }
}

// Several findings about one degree as one: any of them is enough
export function joinAsked (asked: readonly Asked[]): Asked {
  if (asked.length === 1) return asked[0]
  const levels = new Map<number, Fields>()
  for (const one of asked) for (const [rank, named] of one.levels) add(levels, rank, named)
  return { levels, noLevel: asked.every(({ noLevel }) => noLevel), both: asked.some(({ both }) => both) }
}

// "Bachelor's degree in Computer Science, Engineering or Related Field", from the findings' own words
export function joinText (all: readonly string[]): string {
  const once = all.filter((text, n) => all.findIndex((other) => other.toLowerCase() === text.toLowerCase()) === n)
  const texts = once.filter((text) => !once.some((other) => other !== text && other.toLowerCase().includes(text.toLowerCase())))
  const split = texts.map(words)
  let shared = 0
  while (texts.length > 1 && split.every((one) => one.length > shared + 1 && one[shared].toLowerCase() === split[0][shared].toLowerCase())) shared++
  const rests = split.map((one) => one.slice(shared).join(' '))
  const listed = rests.length === 1 ? rests[0] : `${rests.slice(0, -1).join(', ')} or ${rests.at(-1)}`
  return [...split[0].slice(0, shared), listed].join(' ')
}

// --- To earn after being hired ---

const TO_EARN = /\b(?:certif\w*|credentials?|licen[sc]\w*|accreditation)\b/gi
const SPAN = String.raw`(?:\w+[ -]){0,3}?(?:days?|weeks?|months?|years?)`
const OF_HIRE = `${SPAN} (?:of|after|from|following) (?:the |your |their )?(?:date of )?` +
  '(?:employment|hir(?:e|ing)|start(?:ing)?|joining|onboarding)'
const AFTER_HIRE = new RegExp(
  String.raw`\bwithin (?:the |your |their )?(?:first ${SPAN}|${OF_HIRE})\b` +
    String.raw`|\b(?:after|once) (?:being |you are |you're )?hired?\b` +
    String.raw`|\b(?:obtain|obtained|earn|earned|acquire|acquired|achieve|complete|completed|get|pass)\b` +
    String.raw` (?:[\w+-]+ ){0,6}?within (?!(?:the )?(?:last|past)\b)${SPAN}\b`,
  'i'
)
// Between the certification and the time: something else is asked for now
const ANOTHER = /[;,.]|\b(?:and|or|but|required|must|current|active)\b/i

// A qualification that isn't called a certification (#395), right before a time that names the
// hiring: "Cogito Fundamentals", "obtain required formal training". Only the wordings seen in real
// postings: anything else to do by then (a clearance, a move) is still a requirement
const WITHIN_OF_HIRE = new RegExp(String.raw`\bwithin (?:the |your |their )?${OF_HIRE}\b(?: date\b)?`, 'gi')
const NAMED_COURSE = /\b(?:[A-Z][\w+#-]* ){1,4}Fundamentals\s*$/
const TRAINING = /\b(?:obtain|complete) (?:(?!(?:to|and|or)\b)[a-z-]+ ){0,4}training\s*$/i
const WORD = /[\w+#-]+/g
const AROUND = new Set(['a', 'an', 'be', 'candidate', 'ability', 'able', 'employee', 'must', 'selectee', 'the', 'to'])

// Whether a finding is a certification, a named course or a training to earn once hired ("within
// the first year of employment"), not one to have now
export function isAfterHire (category: string, rawRequirement: string, rawQuote: string): boolean {
  if (!JUDGED.has(category)) return false
  const requirement = clean(rawRequirement)
  const quote = clean(rawQuote)
  return isCertifiedLater(requirement, quote) || isTrainedLater(requirement, quote)
}

// A named course or a training, when the requirement asks for that and nothing else
function isTrainedLater (requirement: string, quote: string): boolean {
  const asked = (requirement.replace(WITHIN_OF_HIRE, ' ').toLowerCase().match(WORD) ?? []).filter((word) => !AROUND.has(word))
  return [requirement, quote].some((text) => [...text.matchAll(WITHIN_OF_HIRE)].some((time) => {
    const before = text.slice(0, time.index)
    const found = NAMED_COURSE.exec(before) ?? TRAINING.exec(before)
    const words: string[] = found?.[0].toLowerCase().match(WORD) ?? []
    return words.length > 0 && asked.includes(words.at(-1)!) && asked.every((word) => words.includes(word))
  }))
}

function isCertifiedLater (requirement: string, quote: string): boolean {
  if (spans(`${requirement} ${quote}`, TO_EARN).length === 0) return false
  if (AFTER_HIRE.test(requirement)) return true
  const time = quote.search(AFTER_HIRE)
  if (time === -1) return false
  // "Security+ now, and CISSP within six months": the time belongs to the words right before it
  const before = quote.slice(0, time).toLowerCase()
  const names = (requirement.toLowerCase().match(/[\w+#-]{2,}/g) ?? []).filter((word) => spans(word, TO_EARN).length === 0)
  const spots = names.filter((word) => before.includes(word)).map((word) => before.lastIndexOf(word) + word.length)
  if (spots.length === 0) return spans(before, TO_EARN).length < 2
  return !ANOTHER.test(before.slice(Math.max(...spots)))
}
