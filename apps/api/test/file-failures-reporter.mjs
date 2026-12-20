// A second test reporter (#274): when a test file fails while all its tests pass, the spec
// reporter only prints 'test failed' at the end. The cause is in an `ℹ Error: …` line hundreds of
// lines up (async work that failed after a test ended), or nowhere (the process crashed). This
// reporter prints the file's exit code and its error diagnostics next to each other at the end.
import { relative } from 'node:path'

const where = (file) => (file ? relative(process.cwd(), file) : 'a test file')

export default async function * fileFailures (source) {
  const diagnostics = new Map()
  const failures = []

  for await (const { type, data } of source) {
    if (type === 'test:diagnostic' && /^(Error|Warning)\b/.test(data.message)) {
      const key = where(data.file)
      diagnostics.set(key, [...(diagnostics.get(key) ?? []), data.message])
    }
    // The file itself failed (its process exited with an error), not one of its tests
    const error = data?.details?.error
    if (type === 'test:fail' && error?.failureType === 'testCodeFailure' && ('exitCode' in error || 'signal' in error)) {
      failures.push({ file: where(data.file ?? data.name), exitCode: error.exitCode, signal: error.signal })
    }
  }

  for (const { file, exitCode, signal } of failures) {
    yield `\n${file} failed after its tests: exit code ${exitCode}${signal ? `, signal ${signal}` : ''}\n`
    const messages = diagnostics.get(file) ?? []
    yield messages.length > 0
      ? messages.map((message) => `  ${message}\n`).join('')
      : '  It printed no error: the process crashed or was killed (look for stderr lines from it above)\n'
  }
}
