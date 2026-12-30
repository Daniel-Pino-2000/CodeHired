import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { readSalary } from '../src/ingest/salary.js'

const year = (salaryMin: number, salaryMax: number) => ({ salaryMin, salaryMax, readAs: 'year' })
const hour = (low: number, high: number) => ({ salaryMin: Math.round(low * 2080), salaryMax: Math.round(high * 2080), readAs: 'hour' })

// Wordings from real postings, with other companies' names taken out
const cases = (name: string, rows: Array<[string, ReturnType<typeof year> | null]>) =>
  describe(name, () => {
    for (const [text, expected] of rows) test(JSON.stringify(text).slice(0, 110), () => assert.deepEqual(readSalary(text), expected))
  })

cases('a yearly range', [
  ['Pay transparency: $170,000—$200,000 USD', year(170000, 200000)],
  ['The base salary range for this position is $140k - $180k annually.', year(140000, 180000)],
  ['Base Pay Range: $143,104.00 - $164,569.00 per year', year(143104, 164569)],
  ['The pay range is between $152,000 - $230,000 USD as a base salary offering annually.', year(152000, 230000)],
  ['The annual base salary for this role is between $153,000 USD and $214,000 USD, plus benefits.', year(153000, 214000)],
  ['The salary range for this position ranges from $70-86K, depending on experience.', year(70000, 86000)],
  ['The anticipated base salary range for this position is $160K-200K per year.', year(160000, 200000)],
  ['Full-Time Salary Range: $88189 - $149922', year(88189, 149922)],
  ['The estimated annual base salary range is $235,000-300,000.', year(235000, 300000)],
  ['Primary Level Salary Range: $175k–$262.5k / yr', year(175000, 262500)],
  ['The hiring range is US$120,000 to US$150,000.', year(120000, 150000)],
  ['Compensation\n\n$160,000-$220,000\n\nFinal compensation will vary.', year(160000, 220000)],
  ['(ref. code REQ-1: $306,044/year to $336,649/year). Individual pay is determined by skills.', year(306044, 336649)],
  ['Salary range and midpoint:\n$174,000 - $217,500 - $261,000 Annual', year(174000, 261000)],
  ['Our base range is $250,000 - $320,000 + equity + benefits.', year(250000, 320000)],
  ['Pay: $100,000 - $130,000, not inclusive of bonus.', year(100000, 130000)]
])

cases('an hourly range, as a year of 2,080 hours', [
  ['The pay range is $45 to $60 per hour.', hour(45, 60)],
  ['Compensation Range: $40/hr to $44/hr', hour(40, 44)],
  ['The pay range for this position is $43.76 - $61.39/hr.', hour(43.76, 61.39)],
  ['US Hourly Range\n\n$42—$50 USD\n\nThe range is an estimate.', hour(42, 50)],
  ['The hourly range for this position is W2 $ 35--37.50/hr.', hour(35, 37.5)],
  // Both: the yearly one needs no conversion
  ['Pay Range: $29.86-$33.22/hour, an annual pay range of $62,100–$69,000.', year(62100, 69000)]
])

cases('several ranges', [
  ['Austin, TX: $152,000 - $172,000\nChicago, IL: $163,000 - $184,000\nNew York, NY: $185,000 - $203,000', year(152000, 203000)],
  ['Pay Range:\nLevel 1: $125,000.00 - $160,000.00\nLevel 2: $145,000.00 - $195,000.00', year(125000, 195000)],
  ['New York City salary range: $192,000 - $264,000 base salary\nWashington salary range: $$173,000 - $238,000 base salary', year(173000, 264000)],
  // Too far apart to be one job
  ['Director: annual salary of $434,000 - $597,000.\nManager: annual salary of $189,000 - $259,500.', null],
  // Total pay in one place, base and variable pay apart in another
  ['Bay Area: annual salary of $286,000 - $393,000.\nColorado: annual base salary of $190,960 - $262,570. Estimated variable compensation target of $57,040 - $78,430.', null]
])

cases('amounts that are not the pay', [
  ['We raised $50,000,000 - $80,000,000 in funding.', null],
  ['Companies with revenue between $100,000 and $500,000 use our product.', null],
  ['Voted a best place to work among firms of $5MM–$50MM in gross revenue.', null],
  ['You will manage a budget of $200,000 - $400,000.', null],
  ['You will manage accounts of $50K to $100K for our clients.', null],
  ['Sign-on bonus: $20,000 - $40,000.', null],
  ['Annual bonus of $15,000 - $30,000.', null],
  ['401(k) match worth $18,000 - $24,000.', null],
  ['A learning stipend of $15,000 to $20,000 per year.', null],
  ['Equity: $100,000 - $200,000 over four years.', null],
  ['$100,000 - $200,000 in equity', null],
  ['Relocation assistance: $15,000 to $25,000', null],
  ['The range for this role is $220,000 - $331,000 total target cash (inclusive of bonus).', null],
  ['Expected OTE: $250,000 - $300,000', null],
  ['The pay range for this role is $85k- $120k per annum including any bonuses or variable pay.', null],
  ['Fees are $40 to $60 per hour of parking; the salary is competitive.', null]
])

test('takes the base pay next to amounts that are not', () => {
  assert.deepEqual(readSalary('Sigma raised $80M. The pay range is between $156,364 - $279,957/annually, with an expected On Target Earnings (OTE) between $172,000 - $306,000/annually (including bonus).'), year(156364, 279957))
  assert.deepEqual(readSalary('Total Target Cash Earnings Opportunity: $130,640 - $235,750\nNational Base Pay Range: $113,600 - $205,000'), year(113600, 205000))
})

cases('other currencies and countries', [
  ['The salary range is $221,209 - $256,433 CAD + equity.', null],
  ['Base salary: CA$276,050 – CA$441,650', null],
  ['The salary for this role is £45,000 - £50,000.', null],
  ['For Toronto based applicants the salary range is $150,000 - $180,000.', null],
  ['Pay in Sydney: A$150,000 - A$180,000', null],
  ['Annual Base Salary\n$113,645 - $191,000 for the US and $106,675 - $138,050 for Canada.', year(113645, 191000)],
  ['United States: $197,650 – $318,450 base\nCanada: CA$276,050 – CA$441,650 base', year(197650, 318450)]
])

cases('other periods, and rates that do not make a year', [
  ['The monthly salary range for this position is $6,500 to $10,500.', null],
  ['The salary range is $15,500 - $17,500/month.', null],
  ['The monthly salary range is $16,000 to $18,000.', null],
  ['Pay: $1,500 - $2,000 per week', null],
  // Hourly or in thousands? The posting does not say
  ['US Pay Range\n\n$60—$63 USD', null],
  ['Earn hourly rates from $50 to $100+, with higher pay on select projects.', null],
  ['Projects are paid hourly, $15 to $150 per hour.', null],
  ['Rate: $100–$200/hour. 20-40 hrs/week.', null],
  ['Part-time role paying $45 - $60 per hour.', null]
])

cases('one-sided, single and mistyped amounts', [
  ['Salary: up to $150K', null],
  ['Pay: From $100,000.00 per year', null],
  ['The starting salary for this position is $228,497.', null],
  // The other amount could be the lowest: a wrong range is worse than none
  ['Base pay (CA, NY): $230,000 - $290,000\nBase pay (all other states): $204,00 - $264,000', null],
  ['Salary: $180,000 - $120,000', null],
  ['Salary: $20,000 - $200,000', null]
])

describe('a text its source cut short', () => {
  const cut = (text: string) => readSalary(text, { cut: true })

  test('never reads a range at the cut', () => {
    assert.equal(cut('Data Engineer. Salary: $120,000 - $150'), null)
    assert.equal(cut('Data Engineer. Salary: $120,000 - $150,000'), null)
    assert.equal(cut('Data Engineer. Salary: $120,000 - $150,000 per…'), null)
    assert.equal(cut('Data Engineer. Pay: $45 - $6'), null)
    // Marked as cut, whatever the source
    assert.equal(readSalary('Data Engineer. Salary: $120,000 - $150,000…'), null)
    assert.equal(readSalary('Data Engineer. Salary: $120,000 - $150,000...'), null)
  })

  test('reads a range with text after it', () => {
    assert.deepEqual(cut('Data Engineer. Salary: $120,000 - $150,000 Employment type: full-time. Our client is…'), year(120000, 150000))
  })

  test('a whole text may end with its range', () => {
    assert.deepEqual(readSalary('Salary: $120,000 - $150,000'), year(120000, 150000))
  })
})

test('no hourly rate for a part-time job, but its yearly salary', () => {
  assert.equal(readSalary('Pay: $45 - $60 per hour', { partTime: true }), null)
  assert.deepEqual(readSalary('Pay: $60,000 - $70,000 a year', { partTime: true }), year(60000, 70000))
})

test('a long description with many amounts is read quickly', () => {
  const text = 'We raised $50 million and grew 100% to $1,000,000 in sales. - $ 1 - 2 '.repeat(2000)
  const started = performance.now()
  readSalary(text)
  assert.ok(performance.now() - started < 1000)
})
