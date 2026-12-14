# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Print one concise stdout error before redeem exit 1 so infrastructure
  failures are visible in the workflow log, not only the step summary.
  The line omits tokens, account identifiers, and gift payloads.

### Documentation

- Document the current product version freeze at `0.1.0` pending verified
  STFC MVP acceptance and a separate owner-approved release decision.
- Describe the root package, lockfile and changelog version contract,
  independently versioned components, historical tags and controlled
  release procedure in `docs/VERSIONING.md`.
- Clarify owner-gated manual release dispatch on reviewed `main` and add
  regression assertions for the `0.1.0` baseline, exact package/lockfile
  consistency and dated changelog entries.

## [0.1.0] - 2026-11-08

### Changed

- Set the root package metadata to `0.1.0` for the requested stable release.
  The existing `v1.0.0` release remains unchanged.

## [1.0.0] - 2026-06-26

Initial tagged release of the STFC gift redeemer.

### Added

- Scheduled, headless redemption of Star Trek Fleet Command web-store gifts and
  promo codes, runnable as a GitHub Action (`run-all` orchestrator).
- Per-account orchestration that validates each JWT, claims every claimable
  gift, redeems every active promo code, and classifies each outcome.
- Exit-code contract surfaced to CI: `0` for ok/partial success, `1` for
  infrastructure errors, and `2` when every account token is expired
  ("secret rotation needed" alarm).
- Dead promo-code cache (`data/promo-code-dead.json`) so known-invalid codes are
  skipped on subsequent runs.
- Auto-appended redeem history (`docs/redeem-history.md`) recording every
  successful claim.
- Weekly token refresh workflow that re-captures the store JWT via Playwright
  and updates the `STFC_ACCOUNTS` secret.
- Additional skills: `check-auth`, `list-gifts`, `claim-gifts`, `redeem-codes`,
  `discord-monitor`, `roster`, `optimize-crew`, `progression`, and `telemetry`.

[0.1.0]: https://github.com/Jamula/stfc/releases/tag/v0.1.0
[1.0.0]: https://github.com/Jamula/stfc/releases/tag/v1.0.0
