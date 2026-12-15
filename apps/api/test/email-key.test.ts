import assert from 'node:assert/strict'
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { createClient } from '@libsql/client'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { runMigrations } from '../src/db/migrations.js'
import { emailKey } from '../src/utils/email-domain.js'

await runMigrations()

const PASSWORD = 'correct horse battery'
const app = createApp({ authRateLimit: { limit: 1000, windowMs: 60_000 }, verification: null })

// A Gmail address no other test uses
let count = 0
const newGmail = () => `ana.key${Date.now()}${++count}@gmail.com`

const register = async (email: string) =>
  await request(app).post('/auth/register').send({ email, password: PASSWORD, name: 'Ana' })

describe('emailKey', () => {
  test('drops the dots and the +tag of a Gmail address, and treats googlemail.com as gmail.com', () => {
    assert.equal(emailKey('ana.smith+jobs@gmail.com'), 'anasmith@gmail.com')
    assert.equal(emailKey('a.n.a@googlemail.com'), 'ana@gmail.com')
    assert.equal(emailKey('ana@gmail.com'), 'ana@gmail.com')
  })

  test('leaves every other address as it is', () => {
    assert.equal(emailKey('ana.smith+jobs@example.com'), 'ana.smith+jobs@example.com')
    assert.equal(emailKey('ana.smith@outlook.com'), 'ana.smith@outlook.com')
    // Only the domain itself: a subdomain or a look-alike isn't Gmail
    assert.equal(emailKey('a.na@mail.gmail.com'), 'a.na@mail.gmail.com')
    assert.equal(emailKey('a.na@notgmail.com'), 'a.na@notgmail.com')
  })
})

describe('signing up twice with one Gmail inbox', () => {
  test('turns down the same inbox under another address, and says why', async () => {
    const email = newGmail()
    assert.equal((await register(email)).status, 201)

    const [local] = email.split('@')
    const aliases = [
      `${local.replace('.', '')}@gmail.com`,
      `${local}+jobs@gmail.com`,
      `${local}@googlemail.com`,
      ` ${local.toUpperCase()}+X@GMAIL.com`
    ]
    for (const alias of aliases) {
      const res = await register(alias)
      assert.equal(res.status, 409, alias)
      assert.match(res.body.error, /Gmail ignores dots and anything after \+/)
      assert.equal(res.headers['set-cookie'], undefined)
    }
  })

  test('keeps the plain message for an address that is simply taken', async () => {
    const email = `taken${Date.now()}@example.com`
    await register(email)

    const res = await register(email)
    assert.equal(res.status, 409)
    assert.equal(res.body.error, 'An account with this email already exists')
  })

  test('still lets other providers tell dotted addresses apart', async () => {
    const stamp = Date.now()
    assert.equal((await register(`ana.smith${stamp}@example.com`)).status, 201)
    assert.equal((await register(`anasmith${stamp}@example.com`)).status, 201)
    assert.equal((await register(`anasmith${stamp}+jobs@example.com`)).status, 201)
  })

  test('signs in with the exact address the account was made with', async () => {
    const email = newGmail()
    await register(email)

    const res = await request(app).post('/auth/login').send({ email, password: PASSWORD })
    assert.equal(res.status, 200)
    assert.equal(res.body.user.email, email)
  })
})

describe('the migration for existing accounts', () => {
  test('gives older accounts the same key as sign-up, and keeps accounts that already share one', async () => {
    const client = createClient({ url: ':memory:' })
    const dir = new URL('../src/db/migrations/', import.meta.url)
    const files = (await readdir(dir)).filter((file) => file < '025')
    const earlier = await mkdtemp(join(tmpdir(), 'codehired-migrations-'))
    for (const file of files) await cp(new URL(file, dir), join(earlier, file))
    await runMigrations(client, pathToFileURL(`${earlier}/`))
    const emails = ['a.n.a+x@gmail.com', 'ana@googlemail.com', 'bo.b@example.com', 'c+tag@gmail.com', 'plain@gmail.com']
    for (const email of emails) {
      await client.execute({ sql: "INSERT INTO users (email, name, password_hash) VALUES (?, 'Old', 'x')", args: [email] })
    }
    await runMigrations(client, dir)
    await rm(earlier, { recursive: true })

    const { rows } = await client.execute('SELECT email, email_key FROM users ORDER BY id')
    assert.deepEqual(rows.map((row) => [row.email, row.email_key]), emails.map((email) => [email, emailKey(email)]))
    assert.deepEqual(rows.map((row) => row.email_key), ['ana@gmail.com', 'ana@gmail.com', 'bo.b@example.com', 'c@gmail.com', 'plain@gmail.com'])
    client.close()
  })
})
