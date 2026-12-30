import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { inspect } from 'node:util'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { db } from '../src/db/database.js'
import { runMigrations } from '../src/db/migrations.js'
import { ProfileModel } from '../src/models/profile.js'
import { WORK_AUTHORIZATIONS } from '../src/types.js'
import type { Profile } from '../src/types.js'

await runMigrations()
// Every test registers its own users
const app = createApp({ authRateLimit: { limit: 1000, windowMs: 60_000 } })

let users = 0

// A new account's `codehired_session=<token>` cookie, to send as a Cookie header
async function signUp () {
  const res = await request(app).post('/auth/register')
    .send({ email: `candidate${++users}@example.com`, password: 'correct horse battery', name: 'Ana Smith' })
  assert.equal(res.status, 201)
  const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? [])
  return cookies.find((cookie) => cookie.startsWith('codehired_session='))!.split(';')[0]
}

const get = (cookie: string) => request(app).get('/me/profile').set('Cookie', cookie)
const put = (cookie: string, body: object) => request(app).put('/me/profile').set('Cookie', cookie).send(body)

const FULL = {
  headline: '  Frontend developer  ',
  location: 'Austin, TX',
  bio: 'I build accessible web apps.',
  skills: ['React', 'typescript', 'react', 'node'],
  otherSkills: [' Figma ', 'figma', 'Zendesk', 'golang'],
  yearsOfExperience: 4,
  workAuthorization: 'permanent_resident',
  desiredLevels: ['junior', 'intern', 'junior'],
  desiredWorkplaces: ['remote', 'hybrid'],
  links: {
    github: 'https://github.com/ana',
    linkedin: 'https://www.linkedin.com/in/ana',
    portfolio: 'https://ana.dev'
  },
  resumeUrl: 'https://drive.google.com/file/d/abc/view'
}

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/

describe('/me/profile', () => {
  test('answers 401 without a session', async () => {
    assert.equal((await request(app).get('/me/profile')).status, 401)
    assert.equal((await request(app).put('/me/profile').send(FULL)).status, 401)
  })

  test('is empty before the first save', async () => {
    const res = await get(await signUp())

    assert.equal(res.status, 200)
    assert.deepEqual(res.body, {
      headline: null,
      location: null,
      bio: '',
      skills: [],
      otherSkills: [],
      yearsOfExperience: null,
      workAuthorization: null,
      desiredLevels: [],
      desiredWorkplaces: [],
      links: { github: null, linkedin: null, portfolio: null },
      resumeUrl: null,
      updatedAt: null
    })
  })

  test('saves the whole profile, trimmed, with skills lowercased once each and levels in order', async () => {
    const cookie = await signUp()

    const res = await put(cookie, FULL)

    assert.equal(res.status, 200)
    const profile = res.body as Profile
    assert.match(profile.updatedAt!, TIMESTAMP)
    assert.deepEqual({ ...profile, updatedAt: undefined }, {
      ...FULL,
      headline: 'Frontend developer',
      // A name the dictionary knows moves to the matched skills
      skills: ['react', 'typescript', 'node', 'go'],
      otherSkills: ['Figma', 'Zendesk'],
      desiredLevels: ['intern', 'junior'],
      updatedAt: undefined
    })
    assert.deepEqual((await get(cookie)).body, profile)
  })

  test('replaces it whole: fields left out or blank are cleared', async () => {
    const cookie = await signUp()
    await put(cookie, FULL)

    const res = await put(cookie, { headline: 'Backend developer', location: '', links: { github: '' }, yearsOfExperience: '' })

    assert.equal(res.status, 200)
    const profile = res.body as Profile
    assert.equal(profile.headline, 'Backend developer')
    assert.equal(profile.location, null)
    assert.equal(profile.bio, '')
    assert.deepEqual(profile.skills, [])
    assert.equal(profile.yearsOfExperience, null)
    assert.equal(profile.workAuthorization, null)
    assert.deepEqual(profile.desiredLevels, [])
    assert.deepEqual(profile.desiredWorkplaces, [])
    assert.deepEqual(profile.links, { github: null, linkedin: null, portfolio: null })
    assert.equal(profile.resumeUrl, null)
  })

  test('keeps each user to their own profile', async () => {
    const ana = await signUp()
    const ben = await signUp()
    await put(ana, FULL)

    assert.equal((await get(ben)).body.headline, null)
  })

  for (const [name, body, field] of [
    ['a skill outside the technology list', { skills: ['react', 'cobol-on-rails'] }, 'skills'],
    ['more than 20 skills', { skills: Array.from({ length: 21 }, () => 'react') }, 'skills'],
    ['another skill over 40 characters', { otherSkills: ['x'.repeat(41)] }, 'otherSkills'],
    ['another skill with symbols', { otherSkills: ['Figma <script>'] }, 'otherSkills'],
    ['a blank other skill', { otherSkills: ['  '] }, 'otherSkills'],
    ['more than 20 skills counting both lists', {
      skills: ['react', 'node'],
      otherSkills: Array.from({ length: 19 }, (_, index) => `Tool ${index}`)
    }, 'otherSkills'],
    ['an unknown level', { desiredLevels: ['junior', 'principal'] }, 'desiredLevels'],
    ['an unknown work authorization', { workAuthorization: 'martian' }, 'workAuthorization'],
    ['an unknown workplace', { desiredWorkplaces: ['moon'] }, 'desiredWorkplaces'],
    ['a single level instead of a list', { desiredLevels: 'junior' }, 'desiredLevels'],
    ['negative years of experience', { yearsOfExperience: -1 }, 'yearsOfExperience'],
    ['fractional years of experience', { yearsOfExperience: 2.5 }, 'yearsOfExperience'],
    ['a javascript: resume link', { resumeUrl: 'javascript:alert(1)' }, 'resumeUrl'],
    ['a GitHub link to another site', { links: { github: 'https://gitlab.com/ana' } }, 'links.github'],
    ['a LinkedIn link to another site', { links: { linkedin: 'https://linkedin.com.evil.example/in/ana' } }, 'links.linkedin'],
    ['a headline over 120 characters', { headline: 'x'.repeat(121) }, 'headline']
  ] as const) {
    test(`answers 400 for ${name}, naming the field`, async () => {
      const res = await put(await signUp(), body)

      assert.equal(res.status, 400)
      assert.ok(res.body.details[field]?.length, JSON.stringify(res.body.details))
    })
  }

  test('accepts LinkedIn country subdomains and plain http links', async () => {
    const res = await put(await signUp(), {
      links: { linkedin: 'https://uk.linkedin.com/in/ana', portfolio: 'http://ana.example' }
    })

    assert.equal(res.status, 200)
    assert.equal(res.body.links.linkedin, 'https://uk.linkedin.com/in/ana')
  })

  test('work authorization is optional, and blank clears it (#358)', async () => {
    const cookie = await signUp()
    assert.equal((await put(cookie, { ...FULL, workAuthorization: undefined })).body.workAuthorization, null)
    for (const answer of WORK_AUTHORIZATIONS) {
      assert.equal((await put(cookie, { ...FULL, workAuthorization: answer })).body.workAuthorization, answer)
    }
    for (const cleared of ['', null]) {
      await put(cookie, FULL)
      assert.equal((await put(cookie, { ...FULL, workAuthorization: cleared })).body.workAuthorization, null)
      assert.equal((await get(cookie)).body.workAuthorization, null)
    }
  })

  // A deploy can answer before the migration has run, and a preview uses a database without it
  test('before migration 030, a profile without work authorization saves, and one with it fails (#358)', async (t) => {
    const cookie = await signUp()
    await db.execute('ALTER TABLE profiles RENAME COLUMN work_authorization TO not_yet')
    t.after(() => db.execute('ALTER TABLE profiles RENAME COLUMN not_yet TO work_authorization'))
    const logged = t.mock.method(console, 'error', () => {})

    const saved = await put(cookie, { ...FULL, workAuthorization: '' })
    assert.equal(saved.status, 200)
    assert.equal(saved.body.location, 'Austin, TX')
    assert.equal((await get(cookie)).body.workAuthorization, null)

    assert.equal((await put(cookie, FULL)).status, 500)
    // The log says what failed, never what the user answered
    assert.equal(logged.mock.callCount(), 1)
    assert.doesNotMatch(inspect(logged.mock.calls[0].arguments, { depth: null, showHidden: true }), /permanent_resident/)
  })

  test('is deleted with its user', async () => {
    const cookie = await signUp()
    await put(cookie, FULL)
    const { rows: [user] } = await db.execute({ sql: 'SELECT id FROM users WHERE email = ?', args: [`candidate${users}@example.com`] })

    await db.execute({ sql: 'DELETE FROM users WHERE id = ?', args: [user.id] })

    const { rows } = await db.execute({ sql: 'SELECT 1 FROM profiles WHERE user_id = ?', args: [user.id] })
    assert.equal(rows.length, 0)
  })
})

describe('ProfileModel.otherSkillCounts', () => {
  test('counts the profiles listing each other skill, any case, leaving out rare ones', async () => {
    await db.execute('DELETE FROM profiles')
    for (const otherSkills of [['Figma', 'Unity'], ['figma', 'Zendesk'], ['FIGMA', 'Unity'], ['Zendesk']]) {
      assert.equal((await put(await signUp(), { otherSkills })).status, 200)
    }
    await put(await signUp(), { otherSkills: ['Only Mine'] })

    assert.deepEqual(await ProfileModel.otherSkillCounts(), [
      { name: 'FIGMA', profiles: 3 },
      { name: 'Unity', profiles: 2 },
      { name: 'Zendesk', profiles: 2 }
    ])
    assert.equal((await ProfileModel.otherSkillCounts({ minProfiles: 1 })).length, 4)
    assert.equal((await ProfileModel.otherSkillCounts({ limit: 1 })).length, 1)
  })
})
