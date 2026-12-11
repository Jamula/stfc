# Privacy Audit

This is the repository-local privacy audit for [issue #401](https://github.com/Jamula/stfc/issues/401).
It contains no personal names, personal email addresses, tokens, or raw secret values.

## Current status

- The repository is public.
- Repository visibility and rulesets remain unchanged.
- Automation-state redemption activity is explicitly eligible for publication after review.
- The issue and release gate remain blocked until the unresolved identity/context findings are privately classified and any authorized remediation is verified.

## Remediation already safe to apply

- Remove or prevent agent session-history files under `.squad/agents/*/history.md`.
- Remove or prevent legacy `agents/*/history.md` files used by historical branch layouts.
- Keep the history gate in both pre-commit and PR artifact-hygiene checks.
- Keep this audit repeatable through `npm run audit:privacy`.
- Keep public branch/tag/HEAD agent-history scanning fail-closed for every tip.
- Keep changed-file and staged agent-history scanning fail-closed; stale branches and obsolete historical tags are removed rather than replaced by broad exceptions.
- Keep `package.json` and both `.squad/agents/*/history.md` and legacy `agents/*/history.md` layouts inside the artifact scanner.
- Keep all operational tokens and account data outside public source and state branches.
- Retain the `automation-state` branch for reviewed redemption history only.

## Historical evidence

The read-only GitHub audits recorded:

- 281 previously advertised refs containing 2,671 commits and 5,502 blobs in the 2026-11-15 snapshot.
- The known agent-history path at tip in two stale non-default branches and one historical tag.
- Stale branch candidates: `copilot/refresh-template-repo` and `copilot/update-redeem-gifts-workflow`.
- Historical tag candidate: `v1.0.0`.
- One owner-approved address wherever it appears; surrounding personal names and identifying context remain separate and unresolved.
- Two additional author identities and three additional committer identities remain unclassified.
- Six additional non-reserved email-pattern candidates remain unclassified.
- Automation-state review found timestamps, gift names, account labels, and stable pseudonyms; the owner decision permits their retention after review.

These findings are evidence of a release gate, not authorization to rewrite, delete, or force-update Git history.

## Fresh local snapshot

A 2026-12-10 read-only snapshot refreshed heads, tags, pull refs, and notes into a
dedicated local audit namespace without replacing local tags. It found:

- 29 remote branch heads, 1 tag, 329 pull refs, and 1 notes ref.
- 3,051 reachable commits, 19,866 reachable objects, and 6,726 blob versions.
- 75 refs carrying an agent-history path at tip: the public `squad-state` branch
  plus 74 GitHub-managed pull refs. The current `v0.1.0` tag does not carry one.
- 359 refs whose reachable history contains a guarded agent-history path.
- 3 distinct non-noreply author identities and 3 distinct non-noreply
  committer identities. The owner-approved address remains approved only for the
  scope already recorded in #401; the other identities require private
  classification.
- 814 blob email-pattern matches, including 430 matches from 27 distinct
  non-reserved candidate values. Candidate status is not proof of exposure, and
  surrounding names or identifying context are still outside the pattern result.
- Credential-shaped findings are reported only as counts. Reachable commit and
  annotated-tag payloads now receive the same JWT, GitHub-token, AWS-key, and
  private-key heuristic coverage as blobs.
- The `automation-state` branch is present with 62 history rows and stable
  pseudonym metadata; owner decisions already permit reviewed retention.

The previous `copilot/refresh-template-repo`,
`copilot/update-redeem-gifts-workflow`, and `v1.0.0` refs are no longer in the
current public inventory. That inventory change does not clear GitHub-managed
pull refs, cached views, forks, or historical objects reachable from other refs.

## Owner actions remaining

1. Privately classify the remaining current author/committer identities and
   non-reserved content candidates. Do not paste values into issue comments,
   logs, or review evidence.
2. Decide the exact disposition of `refs/heads/squad-state`: delete it if
   expendable, or explicitly authorize a scoped history rewrite if it must
   remain. The current branch tip contains seven guarded agent-history paths.
3. Decide which of the 74 affected GitHub-managed pull refs may require PR
   closure, support-assisted dereferencing/deletion, or cached-view cleanup.
   Those refs cannot be safely rewritten through a repository-local fetch/push.
4. Refresh the complete object graph and rerun this audit after every
   authorized external change; keep the issue open until verification passes.

The current guard fetches branch, tag, pull, and notes refs into isolated audit
namespaces and checks both `.squad/agents/*/history.md` and legacy
`agents/*/history.md` paths. All public branch, tag, and checkout tips fail
closed; pull-ref verification remains inventory-only because server-side
PR/cache disposition is outside repository-local authority.

## Repeatable checks

```bash
npm run audit:privacy
node scripts/check-artifact-hygiene.ts --staged
npm test
npm run typecheck
```

The privacy audit prints counts and classifications only. It must not print personal values or matched content.
