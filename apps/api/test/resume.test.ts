import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { describe, test } from 'node:test'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { NOT_SET_UP } from '../src/controllers/resume.js'
import { runMigrations } from '../src/db/migrations.js'
import { contactLocation } from '../src/resume/contact.js'
import { type ResumeStorage, ResumeTooLargeError } from '../src/resume/storage.js'
import type { ResumeFile, ResumeStatus, ResumeText, ReviewedResume, StructuredResume } from '../src/types.js'
import { makeDocx, makePdf, paragraph, PNG } from './resume-files.js'

await runMigrations()

// The private store, in memory: what the browser "uploaded" is put in `files` by the test
function fakeStorage () {
  const files = new Map<string, Uint8Array>()
  const presigned: Array<{ pathname: string, maxBytes: number }> = []
  const storage: ResumeStorage = {
    async presignUpload (_body, upload) {
      presigned.push(upload)
      return { presignedUrlPayload: { delegationToken: 'd', signature: 's', params: {} } }
    },
    async read (pathname, maxBytes) {
      const bytes = files.get(pathname)
      if (bytes && bytes.byteLength > maxBytes) throw new ResumeTooLargeError('too large')
      return bytes ?? null
    },
    async stream (pathname) {
      const bytes = files.get(pathname)
      return bytes ? new Blob([new Uint8Array(bytes)]).stream() : null
    },
    async list (prefix) {
      return [...files.keys()].filter((pathname) => pathname.startsWith(prefix))
    },
    async remove (pathnames) {
      for (const pathname of pathnames) files.delete(pathname)
    }
  }
  return { storage, files, presigned }
}

const store = fakeStorage()
const limits = { authRateLimit: { limit: 1000, windowMs: 60_000 } }
const app = createApp({ ...limits, resume: { storage: store.storage, rateLimit: { limit: 1000, windowMs: 60_000 } } })
const appWithoutStorage = createApp({ ...limits, resume: { storage: null } })

let users = 0

// A new account's session cookie and id
async function signUp () {
  const res = await request(app).post('/auth/register')
    .send({ email: `resume${++users}@example.com`, password: 'correct horse battery', name: 'Ana Smith' })
  assert.equal(res.status, 201)
  const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? [])
  const cookie = cookies.find((value) => value.startsWith('codehired_session='))!.split(';')[0]
  return { cookie, userId: Number(res.body.user.id) }
}

const newPathname = (userId: number, extension = 'pdf') => `resumes/${userId}/${randomUUID()}.${extension}`

// What the browser does: the file lands in the store, then the API is told about it
async function upload (cookie: string, userId: number, bytes: Uint8Array, fileName = 'Ana Smith CV.pdf') {
  const pathname = newPathname(userId, fileName.endsWith('.docx') ? 'docx' : 'pdf')
  store.files.set(pathname, bytes)
  const res = await request(app).post('/me/resume').set('Cookie', cookie).send({ pathname, fileName })
  return { res, pathname }
}

const RESUME_PDF = makePdf(['Ana Smith', 'Frontend developer: React, TypeScript and Node.js'])

describe('/me/resume', () => {
  test('answers 401 without a session', async () => {
    for (const res of [
      await request(app).get('/me/resume'),
      await request(app).post('/me/resume/upload-url').send({}),
      await request(app).post('/me/resume').send({}),
      await request(app).get('/me/resume/file'),
      await request(app).get('/me/resume/text'),
      await request(app).delete('/me/resume')
    ]) assert.equal(res.status, 401)
  })

  test('says uploads are off until the store is set up, and refuses them', async () => {
    const { cookie, userId } = await signUp()

    const status = await request(appWithoutStorage).get('/me/resume').set('Cookie', cookie)
    assert.deepEqual(status.body, { uploadsEnabled: false, maxSizeBytes: 5 * 1024 * 1024, file: null } satisfies ResumeStatus)

    const url = await request(appWithoutStorage).post('/me/resume/upload-url').set('Cookie', cookie)
      .send({ type: 'blob.generate-presigned-url', payload: { pathname: newPathname(userId) } })
    assert.equal(url.status, 503)
    assert.equal(url.body.error, NOT_SET_UP)
    const confirm = await request(appWithoutStorage).post('/me/resume').set('Cookie', cookie)
      .send({ pathname: newPathname(userId), fileName: 'cv.pdf' })
    assert.equal(confirm.status, 503)
  })

  test('presigns an upload only into the user\'s own folder, capped at 5 MB', async () => {
    const { cookie, userId } = await signUp()
    const ask = (body: object) => request(app).post('/me/resume/upload-url').set('Cookie', cookie).send(body)
    const pathname = newPathname(userId, 'docx')

    const res = await ask({ type: 'blob.generate-presigned-url', payload: { pathname, clientPayload: null, multipart: false } })

    assert.equal(res.status, 200)
    assert.ok(res.body.presignedUrlPayload)
    assert.deepEqual(store.presigned.at(-1), { pathname, maxBytes: 5 * 1024 * 1024 })

    for (const body of [
      { type: 'blob.generate-presigned-url', payload: { pathname: newPathname(userId + 1000) } },
      { type: 'blob.generate-presigned-url', payload: { pathname: `resumes/${userId}/cv.exe` } },
      { type: 'blob.generate-presigned-url', payload: { pathname: `resumes/${userId}/../1/${randomUUID()}.pdf` } },
      { type: 'blob.generate-presigned-url', payload: { pathname, multipart: true } },
      { type: 'blob.upload-completed', payload: { pathname } },
      {}
    ]) assert.equal((await ask(body)).status, 400, JSON.stringify(body))
  })

  test('stores an uploaded PDF: its details, its text, and skills to suggest', async () => {
    const { cookie, userId } = await signUp()
    await request(app).put('/me/profile').set('Cookie', cookie).send({ skills: ['react'] })

    const { res } = await upload(cookie, userId, RESUME_PDF)

    assert.equal(res.status, 201)
    const file = res.body as ResumeFile
    assert.deepEqual({ ...file, uploadedAt: undefined }, {
      fileName: 'Ana Smith CV.pdf',
      contentType: 'application/pdf',
      sizeBytes: RESUME_PDF.byteLength,
      uploadedAt: undefined,
      hasText: true,
      suggestedSkills: ['typescript', 'node'],
      reviewedAt: null,
      suggestedLocation: null
    })

    const status = await request(app).get('/me/resume').set('Cookie', cookie)
    assert.deepEqual(status.body, { uploadsEnabled: true, maxSizeBytes: 5 * 1024 * 1024, file })

    const text = await request(app).get('/me/resume/text').set('Cookie', cookie)
    assert.equal(text.status, 200)
    assert.equal(text.headers['cache-control'], 'private, no-store')
    assert.deepEqual(text.body, {
      fileName: 'Ana Smith CV.pdf',
      uploadedAt: file.uploadedAt,
      text: 'Ana Smith\nFrontend developer: React, TypeScript and Node.js',
      truncated: false
    } satisfies ResumeText)
  })

  test('downloads the file only as a private attachment', async () => {
    const { cookie, userId } = await signUp()
    await upload(cookie, userId, RESUME_PDF, 'José CV.pdf')

    const res = await request(app).get('/me/resume/file').set('Cookie', cookie)
      .buffer(true).parse((response, done) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => done(null, Buffer.concat(chunks)))
      })

    assert.equal(res.status, 200)
    assert.equal(res.headers['content-type'], 'application/pdf')
    assert.equal(res.headers['content-disposition'], 'attachment; filename="Jos_ CV.pdf"; filename*=UTF-8\'\'Jos%C3%A9%20CV.pdf')
    assert.equal(res.headers['cache-control'], 'private, no-store')
    assert.equal(res.headers['x-content-type-options'], 'nosniff')
    assert.deepEqual(new Uint8Array(res.body as Buffer), RESUME_PDF)
  })

  test('takes the type from the file, not its name', async () => {
    const { cookie, userId } = await signUp()

    const { res } = await upload(cookie, userId, makeDocx(paragraph('Ana Smith, Python developer')), 'cv.pdf')

    assert.equal(res.status, 201)
    assert.equal(res.body.contentType, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    assert.equal(res.body.fileName, 'cv.docx')
  })

  test('refuses a file that is not a PDF or DOCX, and deletes it', async () => {
    const { cookie, userId } = await signUp()

    const { res, pathname } = await upload(cookie, userId, PNG, 'photo.pdf')

    assert.equal(res.status, 400)
    assert.equal(res.body.error, 'Upload a PDF or a Word (.docx) file')
    assert.equal(store.files.has(pathname), false)
    assert.equal((await request(app).get('/me/resume').set('Cookie', cookie)).body.file, null)
  })

  test('refuses a file over 5 MB, and deletes it', async () => {
    const { cookie, userId } = await signUp()
    const big = new Uint8Array(5 * 1024 * 1024 + 1)
    big.set(RESUME_PDF)

    const { res, pathname } = await upload(cookie, userId, big)

    assert.equal(res.status, 413)
    assert.equal(store.files.has(pathname), false)
  })

  test('answers 404 for an upload that never arrived, and 400 for another user\'s file', async () => {
    const { cookie, userId } = await signUp()
    const confirm = (pathname: string) => request(app).post('/me/resume').set('Cookie', cookie).send({ pathname, fileName: 'cv.pdf' })

    assert.equal((await confirm(newPathname(userId))).status, 404)

    const other = await signUp()
    const { pathname } = await upload(other.cookie, other.userId, RESUME_PDF)
    assert.equal((await confirm(pathname)).status, 400)
    assert.equal(store.files.has(pathname), true)
  })

  test('a new upload replaces the old one and deletes its file', async () => {
    const { cookie, userId } = await signUp()
    const first = await upload(cookie, userId, RESUME_PDF)

    const second = await upload(cookie, userId, makeDocx(paragraph('Ana Smith, Go developer')), 'cv.docx')

    assert.equal(first.res.status, 201)
    assert.equal(second.res.status, 201)
    assert.deepEqual(await store.storage.list(`resumes/${userId}/`), [second.pathname])
    const text = await request(app).get('/me/resume/text').set('Cookie', cookie)
    assert.equal(text.body.text, 'Ana Smith, Go developer')
  })

  test('removing the resume deletes the file and its text, and uploads never confirmed', async () => {
    const { cookie, userId } = await signUp()
    await upload(cookie, userId, RESUME_PDF)
    store.files.set(newPathname(userId), RESUME_PDF)

    const res = await request(app).delete('/me/resume').set('Cookie', cookie)

    assert.equal(res.status, 204)
    assert.deepEqual(await store.storage.list(`resumes/${userId}/`), [])
    assert.equal((await request(app).get('/me/resume').set('Cookie', cookie)).body.file, null)
    assert.equal((await request(app).get('/me/resume/text').set('Cookie', cookie)).status, 404)
    assert.equal((await request(app).get('/me/resume/file').set('Cookie', cookie)).status, 404)
  })

  test('without the store, keeps the row of a file it could not delete', async () => {
    const { cookie, userId } = await signUp()
    const { pathname } = await upload(cookie, userId, RESUME_PDF)

    assert.equal((await request(appWithoutStorage).delete('/me/resume').set('Cookie', cookie)).status, 503)
    assert.notEqual((await request(app).get('/me/resume').set('Cookie', cookie)).body.file, null)
    assert.equal(store.files.has(pathname), true)

    const fresh = await signUp()
    assert.equal((await request(appWithoutStorage).delete('/me/resume').set('Cookie', fresh.cookie)).status, 204)
  })
})

describe('/me/resume/facts', () => {
  const kubernetes = { question: 'The posting requires Kubernetes. Have you used it? Where?', answer: 'At Acme I ran our staging cluster on Kubernetes.' }

  test('answers 401 without a session', async () => {
    assert.equal((await request(app).get('/me/resume/facts')).status, 401)
    assert.equal((await request(app).put('/me/resume/facts/kubernetes').send(kubernetes)).status, 401)
    assert.equal((await request(app).delete('/me/resume/facts/kubernetes')).status, 401)
  })

  test('saves, replaces, lists and deletes the answers, each user only their own', async () => {
    const { cookie } = await signUp()
    const other = await signUp()

    const saved = await request(app).put('/me/resume/facts/kubernetes').set('Cookie', cookie).send(kubernetes)
    assert.equal(saved.status, 200)
    assert.equal(saved.body.answer, kubernetes.answer)
    await request(app).put('/me/resume/facts/req-0123456789ab').set('Cookie', cookie)
      .send({ question: 'Payments experience?', answer: 'Built refunds at Shopco.' })
    const replaced = await request(app).put('/me/resume/facts/kubernetes').set('Cookie', cookie)
      .send({ ...kubernetes, answer: '  Two years on EKS.  ' })
    assert.equal(replaced.body.answer, 'Two years on EKS.')

    const list = await request(app).get('/me/resume/facts').set('Cookie', cookie)
    assert.equal(list.headers['cache-control'], 'private, no-store')
    assert.deepEqual(list.body.facts.map((f: { topic: string }) => f.topic).sort(), ['kubernetes', 'req-0123456789ab'])
    assert.deepEqual((await request(app).get('/me/resume/facts').set('Cookie', other.cookie)).body.facts, [])

    assert.equal((await request(app).delete('/me/resume/facts/kubernetes').set('Cookie', other.cookie)).status, 404)
    assert.equal((await request(app).delete('/me/resume/facts/kubernetes').set('Cookie', cookie)).status, 204)
    assert.equal((await request(app).get('/me/resume/facts').set('Cookie', cookie)).body.facts.length, 1)
  })

  test('refuses a bad topic or an empty answer', async () => {
    const { cookie } = await signUp()
    for (const [topic, body] of [
      ['../profile', kubernetes],
      ['Kubernetes', kubernetes],
      ['kubernetes', { ...kubernetes, answer: '   ' }],
      ['kubernetes', { question: kubernetes.question }],
      ['kubernetes', { ...kubernetes, answer: 'x'.repeat(1001) }]
    ] as const) {
      const res = await request(app).put(`/me/resume/facts/${encodeURIComponent(topic)}`).set('Cookie', cookie).send(body)
      assert.equal(res.status, 400, topic)
    }
  })
})

describe('/me/resume/structured', () => {
  const RESUME: StructuredResume = {
    name: 'Ana Smith',
    headline: 'Frontend developer',
    summary: [{ id: 'b1', text: 'Frontend developer who cares about accessibility.' }],
    experience: [{
      id: 'r1',
      title: 'Frontend Developer',
      company: 'Initech',
      location: '',
      start: '2021',
      end: 'Present',
      bullets: [{ id: 'b2', text: 'Built the design system in React and TypeScript' }]
    }],
    education: [{ id: 'e1', school: 'State University', degree: 'BSc Computer Science', start: '', end: '2020', details: [] }],
    skills: ['React', 'TypeScript', 'Node.js', 'Testing (Vitest, Playwright, Testing Library, axe, Storybook, Lighthouse)'],
    sections: [{
      id: 's1',
      heading: 'Projects',
      items: [{ id: 'b3', text: 'Date picker | React', title: true }, { id: 'b4', text: 'An open-source date picker' }]
    }]
  }

  const save = (cookie: string, body: object) => request(app).put('/me/resume/structured').set('Cookie', cookie).send(body)

  test('answers 401 without a session', async () => {
    assert.equal((await request(app).get('/me/resume/structured')).status, 401)
    assert.equal((await request(app).put('/me/resume/structured').send({})).status, 401)
  })

  test('saves the reviewed structure for the uploaded file, each user only their own', async () => {
    const { cookie, userId } = await signUp()
    const other = await signUp()
    const { res } = await upload(cookie, userId, RESUME_PDF)
    const { uploadedAt } = res.body as ResumeFile
    assert.equal((await request(app).get('/me/resume/structured').set('Cookie', cookie)).status, 404)

    const saved = await save(cookie, { uploadedAt, resume: { ...RESUME, name: '  Ana Smith  ' } })

    assert.equal(saved.status, 200)
    const body = saved.body as ReviewedResume
    assert.deepEqual(body.resume, RESUME)
    assert.equal(body.uploadedAt, uploadedAt)
    const read = await request(app).get('/me/resume/structured').set('Cookie', cookie)
    assert.equal(read.headers['cache-control'], 'private, no-store')
    assert.deepEqual(read.body, body)
    assert.equal((await request(app).get('/me/resume').set('Cookie', cookie)).body.file.reviewedAt, body.reviewedAt)
    assert.equal((await request(app).get('/me/resume/structured').set('Cookie', other.cookie)).status, 404)
  })

  test("suggests the resume's location once it is reviewed, while the profile has none (#358)", async () => {
    const { cookie, userId } = await signUp()
    const cv = makeDocx(paragraph('Ana Smith') + paragraph('12 Main St, Austin, TX 78701 | ana@example.com') + paragraph('Experience') + paragraph('Initech, Denver, CO'))
    const { res } = await upload(cookie, userId, cv)
    const suggested = async () => (await request(app).get('/me/resume').set('Cookie', cookie)).body.file.suggestedLocation
    assert.equal(await suggested(), null)

    await save(cookie, { uploadedAt: res.body.uploadedAt, resume: RESUME })
    assert.equal(await suggested(), 'Austin, TX')
    // Only suggested: the profile stays as the user left it until they accept
    assert.equal((await request(app).get('/me/profile').set('Cookie', cookie)).body.location, null)

    await request(app).put('/me/profile').set('Cookie', cookie).send({ location: 'Miami, FL' })
    assert.equal(await suggested(), null)
  })

  test('reads a location only from the contact lines', () => {
    const cases: Array<[string, string | null]> = [
      ['Ana Smith\nMiami, FL 305-555-0100 ana@example.com', 'Miami, FL'],
      ['Ana Smith Austin, Texas\nana@example.com', 'Austin, Texas'],
      ['Ana Smith\nana@example.com • Salt Lake City, UT • github.com/ana', 'Salt Lake City, UT'],
      // Moving, or two homes: the user knows which
      ['Ana Smith\nMiami, FL | Denver, CO', null],
      ['Ana Smith\nBerlin, Germany', null],
      ['Ana Smith\nWork Experience\nInitech, Denver, CO', null],
      ['', null]
    ]
    for (const [text, location] of cases) assert.equal(contactLocation(text, 'Ana Smith'), location, text)
  })

  test('keeps the order of the parts, and a resume with none stays without one (#331)', async () => {
    const { cookie, userId } = await signUp()
    const { res } = await upload(cookie, userId, RESUME_PDF)
    const { uploadedAt } = res.body as ResumeFile
    const order = ['s1', 'experience', 'summary', 'education', 'skills']

    assert.equal((await save(cookie, { uploadedAt, resume: { ...RESUME, order } })).status, 200)
    const read = () => request(app).get('/me/resume/structured').set('Cookie', cookie)
    assert.deepEqual((await read()).body.resume, { ...RESUME, order })

    assert.equal((await save(cookie, { uploadedAt, resume: RESUME })).status, 200)
    assert.equal('order' in (await read()).body.resume, false)
  })

  test('refuses a structure read from a file that was replaced, and a new upload drops the old one', async () => {
    const { cookie, userId } = await signUp()
    assert.equal((await save(cookie, { uploadedAt: '2026-01-01T00:00:00Z', resume: RESUME })).status, 409)
    const first = await upload(cookie, userId, RESUME_PDF)
    assert.equal((await save(cookie, { uploadedAt: first.res.body.uploadedAt, resume: RESUME })).status, 200)

    const changed = await save(cookie, { uploadedAt: '2020-01-01T00:00:00Z', resume: RESUME })
    assert.equal(changed.status, 409)
    assert.match(changed.body.error, /changed since/)

    const second = await upload(cookie, userId, makeDocx(paragraph('Ana Smith, Go developer')), 'cv.docx')
    assert.equal(second.res.body.reviewedAt, null)
    assert.equal((await request(app).get('/me/resume/structured').set('Cookie', cookie)).status, 404)
  })

  test('removing the resume removes its structure', async () => {
    const { cookie, userId } = await signUp()
    const { res } = await upload(cookie, userId, RESUME_PDF)
    await save(cookie, { uploadedAt: res.body.uploadedAt, resume: RESUME })

    assert.equal((await request(app).delete('/me/resume').set('Cookie', cookie)).status, 204)
    await upload(cookie, userId, RESUME_PDF)

    assert.equal((await request(app).get('/me/resume/structured').set('Cookie', cookie)).status, 404)
  })

  test('refuses a structure that breaks the rules', async () => {
    const { cookie, userId } = await signUp()
    const { res } = await upload(cookie, userId, RESUME_PDF)
    const { uploadedAt } = res.body as ResumeFile
    const role = RESUME.experience[0]
    for (const [label, resume] of [
      ['no title or company', { ...RESUME, experience: [{ ...role, title: ' ', company: '' }] }],
      ['an empty bullet', { ...RESUME, experience: [{ ...role, bullets: [{ id: 'b2', text: '  ' }] }] }],
      ['a repeated id', { ...RESUME, summary: [{ id: 'b2', text: 'Again' }] }],
      ['a bad id', { ...RESUME, summary: [{ id: 'B-1', text: 'Hello' }] }],
      ['a section with no heading', { ...RESUME, sections: [{ id: 's1', heading: '', items: [{ id: 'b3', text: 'x' }] }] }],
      ['a long skill', { ...RESUME, skills: ['x'.repeat(121)] }],
      ['no skills list', { ...RESUME, skills: undefined }],
      ['an order without a section', { ...RESUME, order: ['summary', 'experience', 'education', 'skills'] }],
      ['an order with a part twice', { ...RESUME, order: ['s1', 's1', 'experience', 'education', 'skills'] }],
      ['an order with a section too many', { ...RESUME, order: ['summary', 'experience', 'education', 'skills', 's1', 's2'] }],
      ['an order that is no list', { ...RESUME, order: 'summary' }]
    ] as const) {
      const answer = await save(cookie, { uploadedAt, resume })
      assert.equal(answer.status, 400, label)
    }
    const repeated = await save(cookie, { uploadedAt, resume: { ...RESUME, summary: [{ id: 'b2', text: 'Again' }] } })
    assert.match(repeated.body.error, /its own id/)
  })
})
