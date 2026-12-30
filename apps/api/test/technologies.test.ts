import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import dictionary from '@codehired/shared/technologies.json' with { type: 'json' }
import { SEED_JOBS } from '../src/db/seed-data.js'
import { contentHash, refineWorkplace } from '../src/ingest/normalize.js'
import { enrichJob } from '../src/ingest/runner.js'
import { normalizedJobSchema } from '../src/ingest/schema.js'
import { normalizeFixtureJob } from '../src/ingest/sources/fixture.js'
import { findTechnology, TECHNOLOGY_SLUGS, tagTechnologies, technologyMentions } from '../src/ingest/technologies.js'

describe('tagTechnologies', () => {
  test('finds the technologies a text mentions, in order of first mention', () => {
    assert.deepEqual(
      tagTechnologies('We use TypeScript and React on the front end, Node.js and PostgreSQL behind it, all on AWS with Kubernetes.'),
      ['typescript', 'react', 'node', 'postgresql', 'aws', 'kubernetes']
    )
  })

  test('matches whole names only', () => {
    assert.deepEqual(tagTechnologies('JavaScript experience'), ['javascript'], 'Java is not JavaScript')
    assert.deepEqual(tagTechnologies('PostgreSQL and NoSQL stores'), ['postgresql'], 'SQL inside other names does not count')
    assert.deepEqual(tagTechnologies('React Native apps'), ['react-native'])
    assert.deepEqual(tagTechnologies('C++ and C# services, ASP.NET'), ['c++', 'c#', '.net'])
    assert.deepEqual(tagTechnologies('Node.js, Next.js'), ['node', 'next.js'])
    assert.deepEqual(tagTechnologies('React-based UI'), ['react'])
  })

  test('names that are also words only count with their capitalization or context', () => {
    assert.deepEqual(tagTechnologies('Go to market with a swift, rusty spark of joy'), [])
    assert.deepEqual(tagTechnologies('Services in Go, Rust and Swift'), ['go', 'rust', 'swift'])
    assert.deepEqual(tagTechnologies('Experience with Golang'), ['go'])
    assert.deepEqual(tagTechnologies('Our Spring 2027 internship'), [])
    assert.deepEqual(tagTechnologies('Java with Spring Boot'), ['java', 'spring'])
  })

  test('Go is tagged at the end of a requirement or sentence (#253), and still not as a word', () => {
    for (const text of ['Python or Go', 'experience with Go.', 'Go; Kubernetes', 'Languages: Go: expert', 'Skills\nGo\nRust', 'Python, Go', 'Go or Rust', 'Go\r\nAWS']) {
      assert.ok(tagTechnologies(text).includes('go'), text)
    }
    for (const text of ['go-to-market', 'Go live', 'Go to market', "Let's go", "Let's go.", 'Go-getter', 'Go.js', 'Go far']) {
      assert.ok(!tagTechnologies(text).includes('go'), text)
    }
  })

  test('.NET is tagged in any case (#372), and web addresses and the word "net" are not', () => {
    for (const text of ['.Net Senior Architect', 'ASP.Net', 'asp.net', 'C#/.Net', 'Java, .net, Python', '(.Net and React)', 'DotNet pipelines', '.NET 8']) {
      assert.ok(tagTechnologies(text).includes('.net'), text)
    }
    for (const text of ['example.net', 'https://jobs.example.net/en_US/careers', 'jobs@example.net', 'EXAMPLE.NET', 'net revenue', 'high net worth', 'a net 30 invoice', '.network', '.netrc']) {
      assert.ok(!tagTechnologies(text).includes('.net'), text)
    }
  })

  test('.NET joined to C# or VB, "Dot Net" and "C#/. Net" are .NET (#380)', () => {
    for (const text of ['C#.NET', 'c#.net', 'Senior C#.Net Developer', '(C#.NET, SQL)', 'C#/. Net']) {
      assert.deepEqual(tagTechnologies(text).slice(0, 2), ['c#', '.net'], text)
      assert.deepEqual(technologyMentions(text).slice(0, 2).map(({ slug }) => slug), ['c#', '.net'], text)
    }
    for (const text of ['VB.Net', 'VB.NET, SQL', 'Dot Net developer', 'dot net']) {
      assert.ok(tagTechnologies(text).includes('.net'), text)
    }
    for (const text of ['Vb.network', 'https://vb.example.net', 'myvb.net', 'https://www.vb.net/jobs', 'jobs@vb.net', 'abc#.net', 'page#.net', 'polka dot network', 'the dot. Net pay', 'pay/. Net 30', 'C++.net', 'F.net']) {
      assert.ok(!tagTechnologies(text).includes('.net'), text)
    }
  })
})

describe('analyst tools (#228)', () => {
  test('finds the tools analyst postings ask for', () => {
    assert.deepEqual(
      tagTechnologies('Build dashboards in Tableau and Looker Studio, model data with SQL, and track work in Jira.'),
      ['tableau', 'looker', 'sql', 'jira']
    )
    assert.deepEqual(
      tagTechnologies('Business systems analyst for our Salesforce, ServiceNow, SAP S/4HANA and Workday HCM rollout.'),
      ['salesforce', 'servicenow', 'sap', 'workday']
    )
    assert.deepEqual(tagTechnologies('LookML models, JIRA tickets, SFDC, Service Now'), ['looker', 'jira', 'salesforce', 'servicenow'])
  })

  test('Excel is the spreadsheet, not the verb or "excellent"', () => {
    for (const text of [
      'You will excel at problem solving',
      'Excel at analysis and Excel in a fast-paced team',
      'Excel with ambiguity',
      'An excellent communicator with excellence in mind',
      'Candidates who excel when the stakes are high'
    ]) assert.deepEqual(tagTechnologies(text), [], text)
    for (const text of [
      'Advanced Excel, SQL and Power BI',
      'Proficient in Microsoft Excel',
      'MS Excel and PowerPoint',
      'Excel/VBA macros',
      'Advanced Excel with VBA',
      'Strong skills in excel spreadsheets and formulas',
      'Pivot tables in Excel.'
    ]) assert.ok(tagTechnologies(text).includes('excel'), text)
  })

  test('names that are also words only count with their capitalization', () => {
    assert.deepEqual(tagTechnologies('Collect the sap, work a long workday, a tableau of faces, a good-looker, jira'), ['jira'])
    assert.deepEqual(tagTechnologies('Looker is a tool; SAP is another; Workday too'), ['looker', 'sap', 'workday'])
    assert.deepEqual(tagTechnologies('SAPPHIRE and SAPLING'), [])
  })

  test('typed skills find them in any case, as the profile does', () => {
    assert.equal(findTechnology('tableau'), 'tableau')
    assert.equal(findTechnology('excel'), 'excel')
    assert.equal(findTechnology('Microsoft Excel'), 'excel')
    assert.equal(findTechnology('Service Now'), 'servicenow')
    assert.equal(findTechnology('sap'), 'sap')
    assert.equal(findTechnology('JIRA'), 'jira')
    assert.equal(findTechnology('Looker Studio'), 'looker')
    assert.equal(findTechnology('salesforce.com'), 'salesforce')
  })

  test('an analyst posting is tagged with its tools, and a stored job changes hash so the next run re-tags it', () => {
    const job = normalizedJobSchema.parse(normalizeFixtureJob({
      id: 'a1',
      title: 'Business Systems Analyst',
      company: 'Analyst Co',
      url: 'https://jobs.example.com/a1',
      location: { city: 'Austin', state: 'TX', country: 'US' },
      tags: [],
      description_html: '<p>Configure ServiceNow and Salesforce, report in Tableau and Excel, and manage the backlog in Jira. You will excel at partnering with the business.</p>'
    }))
    assert.deepEqual(enrichJob(job).technologies, ['servicenow', 'salesforce', 'tableau', 'excel', 'jira'])
    assert.notEqual(contentHash(enrichJob(job)), contentHash(job))
  })
})

describe('findTechnology', () => {
  test('knows a typed skill by its slug, label or an alias, in any case', () => {
    assert.equal(findTechnology('react'), 'react')
    assert.equal(findTechnology('  React.js '), 'react')
    assert.equal(findTechnology('reactjs'), 'react')
    assert.equal(findTechnology('React Native'), 'react-native')
    assert.equal(findTechnology('node.js'), 'node')
    assert.equal(findTechnology('NodeJS'), 'node')
    assert.equal(findTechnology('golang'), 'go')
    assert.equal(findTechnology('go'), 'go')
    assert.equal(findTechnology('C++'), 'c++')
  })

  test('is null for names the dictionary does not have', () => {
    assert.equal(findTechnology('Terraform and more'), null)
    assert.equal(findTechnology('Figma'), null)
    assert.equal(findTechnology('Java Script'), null)
    assert.equal(findTechnology('   '), null)
  })
})

describe('the technology dictionary', () => {
  test('every entry has a label and patterns that compile', () => {
    for (const [slug, entry] of Object.entries(dictionary as Record<string, { label: string, match: string[] }>)) {
      assert.ok(entry.label.trim(), `${slug} has a label`)
      assert.ok(entry.match.length > 0, `${slug} has patterns`)
      for (const pattern of entry.match) assert.doesNotThrow(() => new RegExp(pattern), `${slug}: ${pattern}`)
    }
  })

  test('covers every technology the seed jobs use, so the web app has a label for each', () => {
    const missing = [...new Set(SEED_JOBS.flatMap((job) => job.technologies))].filter((slug) => !TECHNOLOGY_SLUGS.has(slug))
    assert.deepEqual(missing, [])
  })
})

describe('enrichJob', () => {
  const base = normalizedJobSchema.parse(normalizeFixtureJob({
    id: 'e1',
    title: 'Backend Engineer (Go)',
    company: 'Enrich Co',
    url: 'https://jobs.example.com/e1',
    location: { city: 'Austin', state: 'TX', country: 'US' },
    tags: ['Kafka'],
    description_html: '<p>This is a hybrid role, three days a week in the office. You will write Go services backed by PostgreSQL.</p>'
  }))

  test('adds the technologies of the title and description after the ones the source gave', () => {
    assert.deepEqual(enrichJob(base).technologies, ['kafka', 'go', 'postgresql'])
  })

  test('marks an on-site job hybrid when the description says the role is', () => {
    assert.equal(base.workplace, 'onsite')
    assert.equal(enrichJob(base).workplace, 'hybrid')
  })

  test('makes every internship intern level, and every intern-level job an internship (#108)', () => {
    const internship = enrichJob({ ...base, level: 'junior', employmentType: 'internship' })
    assert.deepEqual([internship.level, internship.employmentType], ['intern', 'internship'])
    const intern = enrichJob({ ...base, level: 'intern', employmentType: 'full-time' })
    assert.deepEqual([intern.level, intern.employmentType], ['intern', 'internship'])
    const other = enrichJob({ ...base, level: 'junior', employmentType: 'full-time' })
    assert.deepEqual([other.level, other.employmentType], ['junior', 'full-time'])
  })
})

test('refineWorkplace needs a statement about the role, and never makes a job remote', () => {
  assert.equal(refineWorkplace('onsite', 'We are a hybrid company with offices in three cities.'), 'onsite')
  assert.equal(refineWorkplace('onsite', 'Hybrid schedule: 2 days per week in the office.'), 'hybrid')
  assert.equal(refineWorkplace('onsite', 'This role is fully remote.'), 'onsite')
  assert.equal(refineWorkplace('remote', 'Hybrid role'), 'remote')
})
