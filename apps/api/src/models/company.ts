import type { InStatement, Row } from '@libsql/client'
import { db } from '../db/database.js'
import { createShortWriter, type ShortWriter } from '../db/short-writes.js'
import type { Company as KnownCompany } from '../ingest/companies.js'
import { fingerprintCompany } from '../ingest/dedupe.js'
import type { Company, CompanyFilters, Paginated } from '../types.js'
import { LISTED } from './listed.js'

// "acme widgets" → "acme-widgets". The key only holds lowercase letters, digits and single
// spaces, so two keys never give the same slug.
const slugFromKey = (key: string) => key.replaceAll(' ', '-')

function toCompany (row: Row): Company {
  return {
    id: Number(row.id),
    name: String(row.name),
    slug: String(row.slug),
    website: row.website as string | null,
    logoUrl: row.logo_url as string | null,
    ats: row.ats as string | null,
    openJobs: Number(row.open_jobs ?? 0)
  }
}

// Open jobs per company, counted the same way GET /jobs lists them. The "+" keeps SQLite off
// idx_jobs_company_id: that index gives the companies in order, but each job must then be read from
// the table, all over the file. idx_jobs_listed answers alone (#415).
const OPEN_JOBS = `
  SELECT company_id, COUNT(*) AS open_jobs
  FROM jobs
  WHERE +company_id IS NOT NULL AND ${LISTED.join(' AND ')}
  GROUP BY +company_id
`

export class CompanyModel {
  // The companies whose boards CodeHired reads: their name and website win over what a job says
  static async syncKnown (companies: readonly KnownCompany[], writer: ShortWriter = createShortWriter()) {
    const statements: InStatement[] = []
    const seen = new Set<string>()
    for (const company of companies) {
      const key = fingerprintCompany(company.name)
      // One company on two ATS platforms is one row
      if (!key || seen.has(key)) continue
      seen.add(key)
      statements.push({
        sql: `
          INSERT INTO companies (name, slug, name_key, website, ats)
          VALUES (@name, @slug, @key, @website, @ats)
          ON CONFLICT (name_key) DO UPDATE SET
            name = excluded.name, website = excluded.website, ats = excluded.ats
        `,
        args: { name: company.name, slug: slugFromKey(key), key, website: company.website, ats: company.ats }
      })
    }
    await writer.write('known companies', statements)
  }

  // Gives every job without a company one: the company with the same normalized name, created on
  // the way when it is new. Run after jobs are written (ingestion, seed). Returns the jobs linked.
  //
  // The jobs are read before anything is locked, and each is then found by its id. An UPDATE per
  // company that looks for its jobs reads every unlinked one again, for each company, while it holds
  // the database: fine for a few new jobs, seconds after new boards bring thousands (#401).
  static async linkJobs (writer: ShortWriter = createShortWriter()): Promise<number> {
    const { rows } = await db.execute('SELECT id, company FROM jobs WHERE company_id IS NULL')
    const companies = new Map<string, InStatement>()
    const links: InStatement[] = []
    for (const row of rows) {
      const name = String(row.company)
      const key = fingerprintCompany(name)
      // A name made only of a legal suffix ("LLC") names no company
      if (!key) continue
      if (!companies.has(key)) {
        companies.set(key, {
          sql: 'INSERT INTO companies (name, slug, name_key) VALUES (?, ?, ?) ON CONFLICT (name_key) DO NOTHING',
          args: [name, slugFromKey(key), key]
        })
      }
      links.push({
        // Only while the job still names the company that was read
        sql: 'UPDATE jobs SET company_id = (SELECT id FROM companies WHERE name_key = ?) WHERE id = ? AND company_id IS NULL AND company = ?',
        args: [key, row.id, name]
      })
    }
    await writer.write('new companies', [...companies.values()])
    const linked = await writer.write('link jobs to companies', links)
    return linked.reduce((total, count) => total + count, 0)
  }

  // Companies with open jobs, the most open jobs first
  static async getAll ({ limit, offset }: CompanyFilters): Promise<Paginated<Company>> {
    const [countResult, pageResult] = await db.batch([
      { sql: `SELECT COUNT(*) AS total FROM (${OPEN_JOBS})`, args: [] },
      {
        sql: `
          SELECT companies.*, counts.open_jobs
          FROM companies JOIN (${OPEN_JOBS}) AS counts ON counts.company_id = companies.id
          ORDER BY counts.open_jobs DESC, companies.name, companies.id
          LIMIT ? OFFSET ?
        `,
        args: [limit, offset]
      }
    ], 'read')

    return {
      data: pageResult.rows.map(toCompany),
      total: Number(countResult.rows[0].total),
      limit,
      offset
    }
  }

  // Any company, with or without open jobs (an old link to a company that stopped hiring still works)
  static async getBySlug (slug: string): Promise<Company | undefined> {
    const { rows: [row] } = await db.execute({
      sql: `
        SELECT companies.*, COALESCE(counts.open_jobs, 0) AS open_jobs
        FROM companies LEFT JOIN (${OPEN_JOBS}) AS counts ON counts.company_id = companies.id
        WHERE companies.slug = ?
      `,
      args: [slug]
    })
    return row ? toCompany(row) : undefined
  }
}
