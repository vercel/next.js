# Contributing to Next.js

- Read about our [Commitment to Open Source](https://vercel.com/oss).
- Before jumping into a PR be sure to search [existing PRs](https://github.com/vercel/next.js/pulls) or [issues](https://github.com/vercel/next.js/issues) for an open or closed item that relates to your submission.

## What to contribute

Start with the issue tracker; the [`good first issue`](https://github.com/vercel/next.js/labels/good%20first%20issue) or [Documentation](https://github.com/vercel/next.js/labels/Documentation) labels are a good entry point, but any [open issue](https://github.com/vercel/next.js/issues) works.

You do not need permission to work on an issue. For new **features**, open a [discussion](https://github.com/vercel/next.js/discussions/new?category=ideas) and get the proposal accepted first.

## Trivial changes

Every pull request has to be reviewed by a maintainer. Automation helps, but it does not eliminate that: someone still has to read the change and decide it is correct. Reviewer attention is the scarcest resource the project has. Trivial PRs such as typo fixes, formatting, or code style changes are likely to be closed. For the Next.js documentation (under `docs/`) we are more open to such changes; see the [Docs Contribution Guide](https://nextjs.org/docs/community/contribution-guide) for more information.

## Walkthrough video

[Watch a walkthrough video on how to contribute to Next.js.](https://www.youtube.com/watch?v=cuoNzXFLitc)

## Signed commits

This repository requires [verified commit signatures](https://docs.github.com/en/authentication/managing-commit-signature-verification/about-commit-signature-verification) on protected branches.

Before contributing, [configure Git to sign your commits with a GitHub-verified GPG, SSH, or S/MIME key](https://docs.github.com/en/authentication/managing-commit-signature-verification/telling-git-about-your-signing-key). Unsigned commits will be rejected by the repository rules and will need to be rewritten as signed commits before they can be merged.

> [!NOTE]
> If signing commits with SSH, Git may require an `allowedSignersFile` to be configured for local signature verification. See [GitLab's documentation on verifying SSH-signed commits locally](https://docs.gitlab.com/user/project/repository/signed_commits/ssh/#verify-commits-locally) for an example.

If a pull request includes unsigned commits, re-sign the commits and force-push the branch. Make sure the signing key is added to your GitHub account and that your commits appear as `Verified`.

A `Signed-off-by` line in the commit message is not enough to satisfy this requirement.

## Repository

- [Triaging](./contributing/repository/triaging.md)
- [Linting](./contributing/repository/linting.md)
- [Release Channels and Publishing](./contributing/repository/release-channels-publishing.md)
- [Pull Request Descriptions](./contributing/repository/pull-request-descriptions.md)

## Documentation

- [Adding Documentation](./contributing/docs/adding-documentation.md)

## Core

- [Developing](./contributing/core/developing.md)
- [Building](./contributing/core/building.md)
- [Testing](./contributing/core/testing.md)
- [Adding Error Links](./contributing/core/adding-error-links.md)
- [Adding a new feature](./contributing/core/adding-features.md)
- [Developing Using Local App](./contributing/core/developing-using-local-app.md)

<!-- - [Using the VS Code Debugger](./contributing/core/vscode-debugger.md) -->

## Turbopack

- [Tracing](./contributing/turbopack/tracing.md)
