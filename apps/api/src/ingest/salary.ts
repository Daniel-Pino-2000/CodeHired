// Reads the pay a posting states in its text, for the jobs whose source gives none (#360). Rules
// only, no model. A wrong salary is worse than none, so everything in doubt reads as nothing: only
// a range of two dollar amounts counts, and only when the words around it don't make it something
// else (a bonus, on-target earnings, funding, a budget) or another country's pay.
import { usdYearlySalary } from './normalize.js'

// Change it with any change to the rules below: the next import then reads the stored jobs again
// and corrects what the old rules read (see reread.ts)
export const SALARY_RULES = 'salary-1'

// What the posting's amounts were per
export type PayPeriod = 'year' | 'hour'

export interface ReadSalary {
  // Yearly US dollars, like every salary in `jobs`
  salaryMin: number
  salaryMax: number
  readAs: PayPeriod
}

// 40 hours, 52 weeks: the usual way to compare an hourly rate with a yearly salary
export const HOURS_PER_YEAR = 2080

const MIN_YEARLY = 15_000
const MIN_HOURLY = 7
const MAX_HOURLY = 400
// Wider than this, one hourly range says nothing ("$15 to $150 per hour, by project")
const MAX_HOURLY_RATIO = 2.5
// Ranges for several places or levels become one, from the lowest to the highest. Further apart
// than this they can't be the same job.
const MAX_COMBINED_RATIO = 2.5

// "120,000", "120,000.00", "120000", "146.9" (K), "45.50". "204,00" is a typo: no number at all.
const NUMBER = String.raw`(?:\d{1,3}(?:,\d{3})+|\d{1,7})(?:\.\d{1,2})?`
// Not in the middle of a longer number, not millions, not a percentage, not "$100+"
const NUMBER_END = String.raw`(?![\d%+]|[.,]\d|\s?(?:[mb]|mm|bn|million|billion|trillion)\b)`
const PERIOD = String.raw`(?:\s?(?:\/|per\b|an?\b)\s?(?:per\s)?(?:hour|hr|h|year|yr|annum|month|mo|week|wk|day)\b\.?|\s(?:hourly|annually|yearly|monthly|weekly|daily)\b)`
const DASH = String.raw`(?:[-‐-―−~]{1,2}|\bto\b|\band\b|\bthrough\b)`
const amount = (dollar: string) => String.raw`${dollar}\s?(${NUMBER})\s?(k(?![a-z]))?${NUMBER_END}`

const RANGE = new RegExp(
  String.raw`(?<!\w)(?:(US|USD|CA|CAD|C|AU|A|NZ|HK|S|SG|MX|R)\s?)?${amount(String.raw`\$`)}` +
  String.raw`(\s?USD\b)?(${PERIOD})?\s*(${DASH})\s*` +
  String.raw`(?:(?:US|USD)\s?)?${amount(String.raw`\$?`)}` +
  // A third amount: "$174,000 - $217,500 - $261,000" is minimum, midpoint and maximum
  String.raw`(?:\s*[-‐-―−]\s*${amount(String.raw`\$`)})?`,
  'gi'
)

// What an amount is, by the last of these words before it. Each list's longer phrases come first,
// so "total compensation" is not read as "compensation".
const NOT_PAY = [
  String.raw`on[- ]?target(?:[- ]earnings?)?`, 'ote', String.raw`(?:total|target|variable|incentive|annual|cash)(?: \w+)? (?:cash|bonus|incentives?)`,
  String.raw`total (?:\w+ ){0,2}(?:compensation|comp|rewards?|earnings|package)`, String.raw`(?:variable|incentive|equity) (?:pay|compensation)`,
  String.raw`(?:sign(?:ing)?|retention|referral|relocation)[- ](?:on|bonus|package|assistance)`,
  'bonus(?:es)?', 'commissions?', 'equity', 'rsus?', 'stock', 'shares?', 'options', 'grants?', String.raw`401\s?\(?k\)?`,
  'stipends?', 'reimburse(?:ment|d|s)?', 'allowances?', 'budgets?', 'tuition', 'scholarships?', 'insurance', 'coverage',
  'deductibles?', 'hsa', 'fsa', 'premiums?', 'differential', 'per diem', 'benefits? (?:value|worth)',
  'revenues?', 'arr', 'acv', 'funding', 'funded', 'raised', 'valuations?', 'invest(?:ed|ments?|ing)', 'series [a-f]', 'sales', 'deals?',
  'contracts? (?:value|worth)', 'loans?', 'savings', 'saved', 'saving', 'spend(?:ing)?', 'costs?', 'fees?', 'fines?', 'prices?', 'pricing', 'priced',
  'customers?', 'transactions?', 'assets', 'portfolios?', 'projects? (?:value|worth|size)', 'prizes?', 'awards?', 'donat(?:e|ed|ions?)'
].join('|')
const PAY = [
  'salar(?:y|ies)', 'pay', 'paid', 'compensation', 'comp', 'wages?', 'rates?', 'remuneration', 'earn', 'hiring range', 'base', 'hourly', 'annual(?:ly|ized)?'
].join('|')
const KIND = new RegExp(String.raw`\b(?:(${NOT_PAY})|(${PAY}))\b`, 'gi')

// The same, right after the range: "$150,000 - $200,000 OTE", "(inclusive of bonus)". A bonus on
// top ("+ equity", "plus bonus") starts with something else.
const NOT_PAY_AFTER = new RegExp(
  String.raw`^[\s(*,]*(?:in |of |as )?(?:an? )?(?:(?:annual|yearly|estimated|target|potential) )*(?:on[- ]?target|ote\b|total\b|sign(?:ing)?[- ]|bonus|commission|equity|rsu|stock|inclusive\b|includ(?:es|ing) (?!benefits)|budget|revenue|funding|arr\b|acv\b|deals?\b|stipend|reimburse)`,
  'i'
)
const HOURLY_AFTER = /^[\s(*]*(?:USD\b)?[\s(*]*(?:(?:\/|per|an?|each|every)\s*(?:hour|hr|h)\b|hourly\b)/i
const YEARLY_AFTER = /^[\s(*]*(?:USD\b)?[\s(,*]*(?:(?:\/|per|an?)\s*(?:per\s)?(?:year|yr|annum)\b|annual(?:ly|ized)?\b|yearly\b|p\.?a\b)/i
// Weekly, monthly and daily pay is not converted: it goes with short contracts
const OTHER_PERIOD = /\b(?:month(?:ly)?|week(?:ly)?|daily|biweekly|semester|quarter(?:ly)?)\b|\/\s?(?:mo|wk|day)\b|\bper (?:day|diem|project|task|session)\b/i
const OTHER_PERIOD_AFTER = /^[\s(*]*(?:USD\b)?[\s(,*]*(?:(?:\/|per|an?|each|every)\s*)?(?:months?|mo|weeks?|wk|day|monthly|weekly|daily|biweekly|project|task|session)\b/i

// Other dollars and currencies next to the range, or a place that pays in them before it
const FOREIGN_CODE = /\b(?:CAD|CDN|AUD|NZD|SGD|HKD|MXN|GBP|EUR|INR|BRL|CHF|PLN|canadian|australian)\b|[€£₹]/i
const FOREIGN_PLACE = /\b(?:canada|toronto|ontario|vancouver|british columbia|montr[eé]al|qu[eé]bec|calgary|alberta|ottawa|waterloo|australia|sydney|melbourne|new zealand|auckland|singapore|hong kong|mexico(?! city, mo)|brazil|india|london|united kingdom|uk|ireland|dublin|germany|berlin|poland|spain|france|paris|netherlands|israel|japan|tokyo)\b/i

interface Range {
  low: number
  high: number
  period: PayPeriod
}

// "$204,00" or "$218,9003": a digit is missing or too many. The rest of the posting may read well,
// but the lowest or highest amount could be this one.
const MISTYPED = /\$\s?\d{1,3},(?:\d{1,2}|\d{4,})(?![\d,])/
// Base and variable pay given apart for one place, and perhaps together for another: ranges that
// can't be combined
const VARIABLE_PAY = /\bvariable (?:pay|compensation)\b[^$\n]{0,40}\$/i
// Less than a full week, so a year at the hourly rate is not what the job pays
const FEW_HOURS = /\b(?:[5-9]|[12]\d)(?:\s?(?:[-–—]|to)\s?\d\d)?\+?\s?(?:hours|hrs)\s?(?:\/|per\b|an?\b|each\b)\s?(?:week|wk)\b|\bpart[- ]time\b/i

const toNumber = (digits: string, thousands: boolean) => Number(digits.replaceAll(',', '')) * (thousands ? 1000 : 1)

// The words that say what the range is: its own line up to it, from the last sentence end or the
// amount before it. A line that starts with the amount is under its heading, the line above.
function wordsBefore (text: string, index: number) {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1
  const line = text.slice(Math.max(lineStart, index - 240), index)
  const sentence = line.split(/(?<=[a-z)\d%][.!?;])\s+(?=[A-Z])/).at(-1) ?? ''
  if (/[a-z]{3}/i.test(sentence)) return sentence
  const above = text.slice(Math.max(0, lineStart - 200), lineStart).trimEnd()
  return `${above.slice(above.lastIndexOf('\n') + 1)} ${sentence}`
}

// With no word of either kind before it: a label ("Seattle, WA:", "Zone A –"), an amount at the start
// of its line, or a sentence about the job. "Managing accounts of $50K to $100K" is none of them.
const LABELLED = /(?:^|[:(\-–—•*●])\s*$|\b(?:range[sd]?|position|role|job|hires?|level)\b/i

const lastKind = (words: string) => {
  const last = [...words.matchAll(KIND)].at(-1)
  return last ? (last[1] ? 'not pay' : 'pay') : null
}

function readRange (text: string, match: RegExpExecArray, cut: boolean): Range | null {
  const [whole, prefix, firstDigits, firstK, , firstPeriod = '', joiner, secondDigits, secondK, thirdDigits, thirdK] = match
  const end = match.index + whole.length
  const after = text.slice(end, end + 60)
  // A source that shortens its texts may have cut the amount itself, or the words that say what it is
  if (/^\s*(?:…|\.\.)/.test(after) || (cut && after.trim().length < 20)) return null
  if (prefix && !/^usd?$/i.test(prefix)) return null

  const before = wordsBefore(text, match.index)
  if (/^and$/i.test(joiner) && !/\b(?:between|from|ranges?)\b[^$]*$/i.test(before)) return null
  const next = after.split('\n')[0]
  if (FOREIGN_CODE.test(before.slice(-12)) || FOREIGN_CODE.test(next.slice(0, 14))) return null
  const saysUsd = /\bUSD?\b/i.test(whole) || /^[\s(]*USD?\b/.test(next)
  // "for Canada" may come after it too
  if (!saysUsd && (FOREIGN_PLACE.test(before) || FOREIGN_PLACE.test(next.split(/[.;$]/)[0].slice(0, 40)))) return null

  const thousands = Boolean(secondK ?? thirdK)
  // "$70-86K": the K stands for both
  const low = toNumber(firstDigits, Boolean(firstK) || (thousands && Number(firstDigits.replaceAll(',', '')) < 1000))
  const high = thirdDigits ? toNumber(thirdDigits, Boolean(thirdK)) : toNumber(secondDigits, Boolean(secondK))
  if (low >= high) return null

  const kind = lastKind(before)
  if (kind === 'not pay' || NOT_PAY_AFTER.test(next.replace(YEARLY_AFTER, '').replace(HOURLY_AFTER, ''))) return null
  if (kind === null && !LABELLED.test(text.slice(text.lastIndexOf('\n', match.index - 1) + 1, match.index)) &&
    !/^\s*USD?\b/.test(next) && !YEARLY_AFTER.test(next) && !HOURLY_AFTER.test(next)) return null
  if (OTHER_PERIOD_AFTER.test(next) || OTHER_PERIOD.test(firstPeriod)) return null

  const hourlyUnit = /h(?:ou)?r|\bh\b/i.test(firstPeriod) || HOURLY_AFTER.test(next)
  if (low >= MIN_YEARLY) {
    // "The monthly range is $16,000 to $18,000" says so before the amounts
    if (hourlyUnit || (low < 40_000 && !YEARLY_AFTER.test(next) && OTHER_PERIOD.test(before))) return null
    return { low, high, period: 'year' }
  }
  const hourly = hourlyUnit || (/\bhour(?:ly)?\b/i.test(before) && !YEARLY_AFTER.test(next))
  if (!hourly || low < MIN_HOURLY || high > MAX_HOURLY || high > low * MAX_HOURLY_RATIO) return null
  return { low, high, period: 'hour' }
}

// The pay range the text states, or null. `cut`: the text is from a source that shortens it.
// `partTime`: an hourly rate is left out, since a full year of it is not the job's pay.
export function readSalary (description: string, { cut = false, partTime = false }: { cut?: boolean, partTime?: boolean } = {}): ReadSalary | null {
  // Every kind of space is a space
  const text = description.replace(/[^\S\n]/g, ' ')
  if (MISTYPED.test(text)) return null
  const ranges = [...text.matchAll(RANGE)].map((match) => readRange(text, match, cut)).filter((range) => range !== null)
  // A posting that gives both says the same twice: the yearly one needs no conversion
  const yearly = ranges.filter(({ period }) => period === 'year')
  const used = yearly.length > 0 ? yearly : ranges
  if (used.length === 0) return null

  const low = Math.min(...used.map((range) => range.low))
  const high = Math.max(...used.map((range) => range.high))
  if (used.some((range) => range.low !== low || range.high !== high) && high > low * MAX_COMBINED_RATIO) return null

  if (used.length > 1 && VARIABLE_PAY.test(text)) return null
  const readAs = used[0].period
  if (readAs === 'hour' && (partTime || FEW_HOURS.test(text))) return null
  const factor = readAs === 'hour' ? HOURS_PER_YEAR : 1
  const { salaryMin, salaryMax } = usdYearlySalary(low * factor, high * factor)
  return salaryMin !== null && salaryMax !== null ? { salaryMin, salaryMax, readAs } : null
}
