import { appendFileSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { classifyValidationScope } from './validation-scope.mjs'

const git = (args) => execFileSync('git', ['-c', 'core.quotepath=false', ...args], { encoding: 'utf8' }).trim()
const splitLines = (value) => value ? value.split(/\r?\n/).filter(Boolean) : []
const before = process.env.GITHUB_EVENT_BEFORE
const hasPushBase = process.env.GITHUB_EVENT_NAME === 'push'
  && /^[a-f0-9]{40}$/.test(before ?? '')
  && !/^0+$/.test(before)
  && spawnSync('git', ['cat-file', '-e', `${before}^{commit}`], { stdio: 'ignore' }).status === 0

const changedFiles = () => {
  if (process.env.GITHUB_EVENT_NAME === 'workflow_dispatch') return []
  if (process.env.GITHUB_BASE_REF) {
    const mergeBase = git(['merge-base', 'HEAD', `origin/${process.env.GITHUB_BASE_REF}`])
    return splitLines(git(['diff', '--name-only', `${mergeBase}...HEAD`]))
  }
  if (hasPushBase) {
    return splitLines(git(['diff', '--name-only', `${before}..HEAD`]))
  }
  return []
}

const scope = classifyValidationScope(changedFiles(), {
  forceFull: process.env.GITHUB_EVENT_NAME === 'workflow_dispatch'
    || (process.env.GITHUB_EVENT_NAME === 'push' && !hasPushBase),
})
const outputs = ['full', 'web', 'rust', 'thumbnail', 'desktop', 'nix']
  .map((key) => `${key}=${scope[key]}`)
  .join('\n')

if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${outputs}\n`, 'utf8')
console.log(`CI 验证范围：web=${scope.web}, rust=${scope.rust}, thumbnail=${scope.thumbnail}, desktop=${scope.desktop}, nix=${scope.nix}`)
for (const file of scope.files) console.log(`- ${file}`)
