// Work authorization rules (#358), with the cases the agent's Python rules are tested with too
// (apps/agent/tests/test_work_authorization.py).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { WORK_AUTHORIZATIONS } from '../src/types.js'
import type { CandidateFit } from '../src/utils/degrees.js'
import { judgeWorkAuthorization, readWorkAuthorization } from '../src/utils/work-authorization.js'

const { order, cases } = JSON.parse(
  readFileSync(new URL('../../../packages/shared/work-authorization-vectors.json', import.meta.url), 'utf8')
) as { order: string[], cases: Array<{ text: string, quote?: string, fits: CandidateFit[] | null }> }

describe('work authorization', () => {
  test('the cases are in the order of the answers', () => {
    assert.deepEqual(order, [...WORK_AUTHORIZATIONS])
  })

  for (const { text, quote = text, fits } of cases) {
    test(`${text}${quote === text ? '' : ` / ${quote}`}`, () => {
      const reading = readWorkAuthorization(text, quote)
      assert.deepEqual(reading && WORK_AUTHORIZATIONS.map((answer) => reading[answer]), fits)
    })
  }

  test('no answer is never a guess', () => {
    for (const text of ['US citizens only', 'No visa sponsorship', 'Visa sponsorship available']) {
      assert.deepEqual(judgeWorkAuthorization(text, text, null), { fit: 'unknown', answerable: true })
    }
    // An answer wouldn't help here
    assert.deepEqual(judgeWorkAuthorization('Background check', 'Background check', null), { fit: 'unknown', answerable: false })
  })
})
