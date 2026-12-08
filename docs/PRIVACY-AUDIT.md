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
- Keep public branch/tag agent-history scanning fail-closed for every ref.
- Keep changed-file and staged agent-history scanning fail-closed; stale branches and obsolete historical tags are removed rather than replaced by broad exceptions.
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

A 2026-12-06 local snapshot of the refreshed remote-tracking and local ref graph found:

- 36 remote branch heads and 2 tags.
- 4,534 reachable commits and 19,320 reachable objects.
- 3 refs carrying `.squad/agents/*/history.md` at tip: `copilot/refresh-template-repo`, `copilot/update-redeem-gifts-workflow`, and `v1.0.0`.
- 5,991 blob versions scanned, with 653 email-pattern matches. Candidate classification remains bounded; distinct non-reserved candidate values and surrounding context still require private review.
- 3 distinct non-noreply author identities and 3 distinct non-noreply committer identities across the reconciled local graph.
- JWT-, GitHub-token-, AWS-key-, and private-key markers were observed only as heuristics and require context review; the audit does not print matched values.
- The `automation-state` branch is present and retains stable pseudonym and redemption-state metadata; owner decisions already permit reviewed retention.

## Owner actions remaining

1. Privately classify the remaining author/committer identities and the six non-reserved content candidates.
2. Verify that stale branch/tag refs and GitHub pull refs no longer retain the removed agent-history paths.
3. If historical commit objects remain reachable through other refs, decide whether a targeted rewrite is explicitly authorized.
4. Refresh the reachable object graph and rerun this audit after remediation.

The current guard fetches branch, tag, and pull refs and checks both `.squad/agents/*/history.md` and legacy `agents/*/history.md` paths. Pull-ref verification is inventory-only in this PR; server-side PR/cache purge remains outside repository-local authority.

## Repeatable checks

```bash
npm run audit:privacy
node scripts/check-artifact-hygiene.ts --staged
npm test
npm run typecheck
```

The privacy audit prints counts and classifications only. It must not print personal values or matched content.
