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
- Keep PR proposed-tree and every public branch/tag/HEAD agent-history scan
  fail-closed; do not exempt historical or newly created refs.
- Keep changed-file and staged agent-history scanning fail-closed; stale branches and obsolete historical tags are removed rather than replaced by broad exceptions.
- Keep `package.json`, lockfiles, PWA subprojects, and both modern and legacy
  agent-history layouts inside the artifact scanner.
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

The repeatable audit now fetches into a dedicated `refs/stfc-privacy-audit/origin/*`
namespace, so it cannot prune or overwrite developer-local branches and tags.
It reconciles branch, tag, pull, and notes refs separately, includes the checked
out PR tree, and fails incomplete when history is shallow or a tag cannot be
peeled to a commit. Run `npm run audit:privacy` for the current counts and
candidate classifications; the command reports counts only and no matched
values.

The 2026-12-12 audit inventory found 29 branch heads, 342 pull refs, one tag,
one notes ref, 3,108 reachable commits, 20,373 reachable objects, and 6,911
blob versions. `main`, `HEAD`, and the tag contain no agent-history path at
tip. The existing public `squad-state` branch still contains legacy
`agents/*/history.md` state at tip, and 74 GitHub-managed pull refs carry a
guarded path at their audited tips. Agent-history paths also remain reachable
in historical content. The strict guard therefore fails intentionally until
the owner authorizes a deletion, scoped rewrite, or other explicit external
disposition for that branch.

The current heuristic report found three distinct non-noreply author
identities across 613 records and three distinct non-noreply committer
identities across 174 records. It also found 27 distinct non-reserved
email-pattern candidates across 486 matches. These are candidate counts, not
confirmed personal data, and they supersede earlier fixed counts as reachable
history entered the inventory. Blob heuristics found four JWT-shaped matches,
three GitHub-token-shaped matches, three AWS-key-shaped matches, and 24
private-key markers; all require contextual review before any secret claim or
clearance. No matched values are printed.

The `automation-state` branch remains present. It contains 62
redemption-history rows and one stable SHA-256 account pseudonym in the
companion state. The owner has conditionally allowed that activity to be
retained for publication only after the remaining privacy checks are resolved;
this is not current clearance of the branch contents and does not clear
unrelated identities or content candidates.

## Owner actions remaining

1. Privately classify the remaining author/committer identities and the 27 distinct non-reserved content candidates in the current bounded heuristic report, including the prior six-candidate subset. Pattern matches require context; do not paste values into issues or CI.
2. Decide whether `squad-state` is an obsolete mutable-state branch to delete, a branch whose tip must be cleaned, or a branch that may retain this private mutable state with an explicit publication boundary. No exception is assumed here.
3. Decide the separate disposition of the 74 affected GitHub-managed pull
   refs, including whether PR closure and support-assisted dereferencing,
   deletion, or cached-view cleanup is acceptable. These refs cannot be
   rewritten through a repository-local fetch/push.
4. Verify stale branch/tag and GitHub pull refs no longer retain removed agent-history paths after the authorized disposition.
5. If historical commit objects remain reachable through other refs, decide whether a targeted rewrite is explicitly authorized.
6. Refresh the reachable object graph and rerun this strict audit after
   remediation. Keep PR enforcement strict throughout; no exception or
   publication boundary is assumed.

The current guard fetches branch, tag, pull, and notes refs and checks both
`.squad/agents/*/history.md` and legacy `agents/*/history.md` paths. Pull refs
remain inventory-only because server-side PR/cache purge is outside
repository-local authority. The PR workflow and
`--fail-on-agent-history` fail on every non-pull branch, tag, and checkout tip.

## Repeatable checks

```bash
npm run audit:privacy
node scripts/check-artifact-hygiene.ts --staged
node scripts/check-personal-data.ts --refresh-public-refs --fail-on-agent-history --ref-summary-only
npm test
npm run typecheck
```

The privacy audit prints counts and classifications only. It must not print personal values or matched content.
