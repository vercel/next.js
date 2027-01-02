// @ts-check
const fs = require('fs/promises')
const os = require('os')
const path = require('path')
const { promisify } = require('util')
const { Octokit } = require('octokit')
const { exec: execOriginal } = require('child_process')
const {
  createSignedCommit,
  upsertBranchRef,
} = require('./github-utils/signed-commit')

const exec = promisify(execOriginal)

const {
  RELEASE_GITHUB_TOKEN = '',
  RELEASE_GITHUB_APP_SLUG = '',
  RELEASE_GITHUB_APP_USER_ID = '',
  SCRIPT = '',
  BRANCH_NAME = 'unknown',
  PR_TITLE = 'Automated update',
  PR_BODY = '',
} = process.env

if (!RELEASE_GITHUB_TOKEN) {
  console.log('missing RELEASE_GITHUB_TOKEN env')
  process.exit(1)
}
if (!RELEASE_GITHUB_APP_SLUG) {
  console.log('missing RELEASE_GITHUB_APP_SLUG env')
  process.exit(1)
}
if (!RELEASE_GITHUB_APP_USER_ID) {
  console.log('missing RELEASE_GITHUB_APP_USER_ID env')
  process.exit(1)
}
if (!SCRIPT) {
  console.log('missing SCRIPT env')
  process.exit(1)
}

const REPO_OWNER = 'vercel'
const REPO_NAME = 'next.js'
// GitHub rejects PR bodies longer than 65536 characters.
const MAX_PR_BODY_LENGTH = 65_000

/**
 * Create a temp file path that SCRIPT may write extra PR-body Markdown to. It
 * lives outside the repository so `git add -A` never commits it. Optional:
 * returns `null` if the temp directory cannot be created.
 */
async function createSummaryFile() {
  try {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'automated-update-'))
    return { dir, file: path.join(dir, 'pr-body-summary.md') }
  } catch (err) {
    console.warn('Could not create PR body summary file:', err)
    return null
  }
}

/**
 * Read and delete the summary file. Never throws.
 * @param {{ dir: string, file: string } | null} summaryFile
 */
async function readSummaryFile(summaryFile) {
  if (!summaryFile) return ''
  const summary = await fs.readFile(summaryFile.file, 'utf8').catch(() => '')
  await fs.rm(summaryFile.dir, { recursive: true, force: true }).catch(() => {})
  return summary.trim()
}

/**
 * Append the summary to PR_BODY, falling back to a link to the job summary
 * when the result would be too long for GitHub.
 * @param {string} summary
 */
function getPullRequestBody(summary) {
  if (!summary) return PR_BODY
  const body = `${PR_BODY}\n\n${summary}\n`
  if (body.length <= MAX_PR_BODY_LENGTH) return body
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env
  const runLink =
    GITHUB_SERVER_URL && GITHUB_REPOSITORY && GITHUB_RUN_ID
      ? `[workflow run summary](${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID})`
      : 'workflow run summary'
  return `${PR_BODY}\n\nThe update summary is too long for the PR description. See the ${runLink}.\n`
}

async function main() {
  const octokit = new Octokit({ auth: RELEASE_GITHUB_TOKEN })
  const branchName = `update/${BRANCH_NAME}-${Date.now()}`
  const botUserName = `${RELEASE_GITHUB_APP_SLUG}[bot]`
  const botUserEmail = `${RELEASE_GITHUB_APP_USER_ID}+${RELEASE_GITHUB_APP_SLUG}[bot]@users.noreply.github.com`

  const summaryFile = await createSummaryFile()

  await exec(`node ${SCRIPT}`, {
    env: summaryFile
      ? { ...process.env, AUTOMATED_UPDATE_SUMMARY_FILE: summaryFile.file }
      : process.env,
  })
  const summary = await readSummaryFile(summaryFile)

  const statusResult = await exec(`git status --porcelain`)
  if (!statusResult.stdout.trim()) {
    console.log('No files changed skipping.')
    return
  }

  const pullRequestBody = getPullRequestBody(summary)

  await exec(`git config user.name "${botUserName}"`)
  await exec(`git config user.email "${botUserEmail}"`)
  await exec(`git checkout -b ${branchName}`)
  await exec(`git add -A`)
  await exec(`git commit --message ${branchName}`)

  // Branch protection requires signed commits, so push the local commit to
  // the remote as a GitHub-signed commit via the REST API instead of
  // running `git push` (which would push an unsigned commit). The branch
  // name is unique per run, so this always creates a fresh ref.
  const baseSha = (await exec(`git rev-parse HEAD~1`)).stdout.trim()
  const localCommitSha = (await exec(`git rev-parse HEAD`)).stdout.trim()

  const signedCommit = await createSignedCommit({
    token: RELEASE_GITHUB_TOKEN,
    owner: REPO_OWNER,
    repo: REPO_NAME,
    baseSha,
    localCommitSha,
    message: branchName,
  })

  await upsertBranchRef({
    token: RELEASE_GITHUB_TOKEN,
    owner: REPO_OWNER,
    repo: REPO_NAME,
    branch: branchName,
    sha: signedCommit.sha,
  })

  const { data: pullRequests } = await octokit.rest.pulls.list({
    owner: REPO_OWNER,
    repo: REPO_NAME,
    state: 'open',
    sort: 'created',
    direction: 'desc',
    per_page: 100,
  })

  const pullRequest = await octokit.rest.pulls.create({
    owner: REPO_OWNER,
    repo: REPO_NAME,
    head: branchName,
    base: 'canary',
    title: PR_TITLE,
    body: pullRequestBody,
  })

  await octokit.rest.issues.addLabels({
    owner: REPO_OWNER,
    repo: REPO_NAME,
    issue_number: pullRequest.data.number,
    labels: ['run-react-18-tests'],
  })

  console.log('Created pull request', pullRequest.url)

  const previousPullRequests = pullRequests.filter(({ title, user }) => {
    return title.includes(PR_TITLE) && user.login === botUserName
  })

  if (previousPullRequests.length) {
    for await (const previousPullRequest of previousPullRequests) {
      console.log(
        `Closing previous pull request: ${previousPullRequest.html_url}`
      )

      await octokit.rest.pulls.update({
        owner: REPO_OWNER,
        repo: REPO_NAME,
        pull_number: previousPullRequest.number,
        state: 'closed',
      })
    }
  }
}

main().catch((err) => {
  console.error(err)
  // Ensure the process exists with a non-zero exit code so that the workflow fails
  process.exit(1)
})
