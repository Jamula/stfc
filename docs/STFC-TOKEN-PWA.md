# STFC token-update PWA

The control panel's **STFC token update** tab performs a real STFC email-code
login and updates the private account-token store. It is not the synthetic
prototype. It requires the separately hosted services and configuration below;
this repository change does not provision Azure resources, configure identity,
or deploy containers.

## Request and credential flow

1. The authenticated PWA calls the Static Web Apps Functions gateway. The
   gateway checks `requireOwner` before forwarding any request.
2. The token API Container App starts a login session in the browser-relay
   Container App. The relay launches a fresh, headless Chromium context at the
   fixed STFC store URL. The PWA displays only a live screenshot and accepts
   the one-time email code.
3. The relay returns the captured token only to the token API. The API checks
   its JWT shape and validates it against STFC's non-destructive
   `/offers/gifts?available=true` endpoint used by redemption.
4. The API replaces the named account in private Blob `accounts.json` using an
   ETag condition. A stale write returns a conflict instead of overwriting
   another update. The browser receives only an account name and update time.

The OTP is not persisted by the PWA or written to application logs. Tokens are
not returned to the PWA, cached by the service worker, or logged. The browser
relay has no Blob identity. Azure Blob encryption at rest is provided by
Azure Storage; access control and TLS are still required.

```mermaid
sequenceDiagram
  autonumber
  participant Owner as Owner Browser (PWA)
  participant SWA as SWA Edge + Functions (/api/token-session)
  participant TokenAPI as Token API Container App (pwa-token-api/)
  participant Relay as Browser Relay Container App (pwa-browser/, internal)
  participant STFC as STFC Web Store
  participant Blob as Private Azure Blob (accounts.json)

  Owner->>SWA: POST /api/token-session/start (accountName, email)
  SWA->>SWA: requireOwner(X-MS-CLIENT-PRINCIPAL)
  SWA->>TokenAPI: POST /sessions/start (Bearer PWA_TOKEN_API_KEY)
  TokenAPI->>Relay: POST /sessions/start (Bearer PWA_BROWSER_KEY)
  Relay->>STFC: Launch Chromium & submit email challenge
  Relay-->>TokenAPI: { id, screenshot (PNG base64) }
  TokenAPI-->>SWA: { id, screenshot }
  SWA-->>Owner: Render challenge screenshot (no session secrets)

  Owner->>SWA: POST /api/token-session/verify (id, 6-digit OTP)
  SWA->>TokenAPI: POST /sessions/verify
  TokenAPI->>Relay: POST /sessions/verify (OTP in-memory only)
  Relay->>STFC: Submit OTP & intercept store JWT
  Relay-->>TokenAPI: { accountName, token } (never sent to browser)
  TokenAPI->>STFC: GET /api/v2/offers/gifts?available=true (validate JWT)
  TokenAPI->>Blob: Conditional ETag replace in accounts.json (Managed Identity)
  TokenAPI-->>SWA: { accountName, updatedAt } receipt only
  SWA-->>Owner: Display update timestamp
```

## Azure resources and identities

Provision these resources in an owner-controlled Azure subscription:

- The existing authenticated Static Web App and Functions API.
- A private Blob container holding `accounts.json`. Disable anonymous access.
- A token API Container App with a **system-assigned managed identity** and
  `Storage Blob Data Contributor` scoped to the token container.
- A browser-relay Container App using internal ingress only. It must not have a
  storage identity or public ingress.
- An HTTPS-reachable token API Container App. The SWA Function forwards to it
  only after owner authorization and authenticates with a randomly generated
  shared key.

The relay keeps its single login session in process memory for 10 minutes.
Configure its maximum replica count as **1**; scaling to multiple instances
would route the start and verification requests to different in-memory session
stores. A restart or scale-to-zero event cancels the active login, so
`minReplicas: 0` is not safe until the session state is externalized or a
validated scaling policy preserves the full 10-minute verification window.
Until then, local `npm run recover-auth` is the zero-cost path for a local CLI
only: it updates the local `.env` and does not refresh an expired GitHub secret
or Azure Blob token. Hosted recovery requires an owner-approved update to the
selected token source through the PWA or another explicitly authorized process;
alternatively, obtain owner approval for a warm relay and its charges.
Container Apps, storage, and network usage may have costs; no resources are
created by this implementation.

Set these Container App settings as secrets (never as public app settings):

| Service | Setting | Purpose |
|---|---|---|
| Token API | `PWA_TOKEN_API_KEY` | At least 32 random characters; shared only with the SWA Function |
| Token API | `PWA_BROWSER_KEY` | At least 32 random characters; shared only with the relay |
| Token API | `PWA_BROWSER_URL` | HTTPS URL of the relay's internal ingress |
| Token API | `STFC_TOKEN_STORAGE_ACCOUNT` | Storage account name |
| Token API | `STFC_TOKEN_STORAGE_CONTAINER` | Private token container |
| Token API | `AZURE_TOKEN_BLOB` | Token Blob name; must match the GitHub Actions variable below |
| Browser relay | `PWA_BROWSER_KEY` | Same secret as the token API |

Set these Static Web App Function application settings:

| Setting | Purpose |
|---|---|
| `STFC_PWA_BACKEND_URL` | HTTPS token API ingress URL |
| `STFC_PWA_BACKEND_KEY` | Same secret as token API `PWA_TOKEN_API_KEY` |
| `STFC_OWNER` | Owner's GitHub username; must also be in `STFC_ALLOWED_USERS` |

The token API ingress must be reachable by the SWA Functions service, but its
key must never be sent to the browser. Restrict network access where the hosting
configuration permits, use HTTPS, and do not expose the browser relay.

## GitHub Actions OIDC for workflow reads

`redeem.yml` and `discord-monitor.yml` obtain a Microsoft Entra token using the
pinned `azure/login` action and GitHub OIDC. Configure repository **Actions
variables** (not secrets) as follows:

| Variable | Value |
|---|---|
| `AZURE_CLIENT_ID` | Entra application/client ID with Blob read access |
| `AZURE_TENANT_ID` | Entra tenant ID |
| `AZURE_SUBSCRIPTION_ID` | Azure subscription containing the storage account |
| `AZURE_TOKEN_STORAGE_ACCOUNT` | Storage account name |
| `AZURE_TOKEN_CONTAINER` | Private token container name |
| `AZURE_TOKEN_BLOB` | Blob name, normally `accounts.json` |

Derive the identity IDs from the approved Entra application and subscription.
Derive the storage account, container and blob names from the approved private
store; they must match the token API's `STFC_TOKEN_STORAGE_ACCOUNT`,
`STFC_TOKEN_STORAGE_CONTAINER`, and `AZURE_TOKEN_BLOB` settings. Never put
tokens, access keys or account contents in Actions variables, logs or evidence.

Create a federated credential for the read identity with audience
`api://AzureADTokenExchange` and subject
`repo:Jamula/stfc:ref:refs/heads/main`. Grant it `Storage Blob Data Reader`
scoped to the token container. The scheduled redeemer and manual Discord
monitor download the Blob to a runner temporary file, restrict its permissions,
use `STFC_ACCOUNTS_FILE`, and remove the file after the account list has been
loaded.

For recovery, `redeem.yml` uses the existing `STFC_ACCOUNTS` GitHub secret
only when all six Azure variables are absent or empty. It validates the whole
account list and writes it to the same restricted temporary file, without
changing the secret or dropping accounts. Partial Azure configuration fails
explicitly; malformed values or a configured Azure login or download failure
never trigger fallback. Both workflows check input formats without logging
values. This preflight cannot verify that the identity, federation, container
privacy or Blob permissions actually work; those require authorized live checks.
`discord-monitor.yml` still requires Azure configuration.

| Workflow consumer | Canonical hosted source | Fallback boundary |
|---|---|---|
| `redeem.yml` | Private Azure Blob through GitHub OIDC | `STFC_ACCOUNTS` only when all six Azure variables are absent or empty; fail closed for partial or invalid configuration |
| `discord-monitor.yml` | Private Azure Blob through GitHub OIDC | None; missing, invalid, unauthenticated or unauthorized access stops the run |

### Workflow failure, alert and recovery behavior

- `discord-monitor.yml` fails its preflight when any Azure variable is missing
  or malformed. `redeem.yml` fails on partial or invalid Azure configuration,
  but selects its bounded legacy fallback only when all six Azure variables are
  absent or empty. Both workflows write failure annotations and summaries that
  name only variable names, skip unauthorized token use and never log variable
  or token-file values.
- A configured but rejected OIDC credential or Blob permission fails
  `azure/login` or the download step respectively. GitHub Actions then exposes
  the failed run and skips the token consumer; this is a source-access failure,
  not a successful empty Discord scan. Token-file cleanup still runs.
- A completed monitor run with no new messages is not proof that Azure source
  access works unless that run visibly completed Azure login, token download
  and Discord ingestion. Discord and state-write failures have distinct exit
  and summary signals documented in `docs/DISCORD-BOT-SETUP.md`.
- Recovery requires an approved configuration or identity fix followed by a
  separately authorized manual rerun of `discord-monitor.yml`, or the next
  scheduled/manual `redeem.yml` run. Never add, replace or broaden a fallback
  in response to a partial configuration failure.
- Production acceptance still requires a redacted successful run URL showing
  Azure login, the private Blob read and bounded ingestion for the approved
  channel scope, plus a matching non-empty `automation-state` commit containing
  the expected digest, cursor and candidate/tip state. Record interaction or
  channel identifiers only as authorized; never publish private messages,
  credentials, account tokens or Blob contents. A green run with skipped
  steps, or an empty scan, does not satisfy this evidence requirement.

This fallback does not refresh expired tokens. Without a current complete
account backup, do not replace `STFC_ACCOUNTS` with a single refreshed account.
Dead-token creation and automatic-resolution comments record whether the run
selected Azure Blob through OIDC or the legacy secret fallback. A successful
legacy-fallback run is not evidence that Azure identity, federation, Blob
authorization, or the canonical store's contents work.
The local capture helper requires that backup and independently verified
account identity; enter login credentials and OTP only in the official browser.

### Recovery without a complete account backup

The reviewed recovery workflow references a separate one-time secret named
`STFC_ACCOUNT_REFRESH_B730B692755DB84B6154BEEE6D6C95D9743127B4D7EB13607EF8274AC048CF2A`.
After independent review, integration, and explicit approval for that name,
`node scripts/refresh-account.ts --publish` can create it from a private
interactive terminal. Enter credentials and the OTP only in the official browser.
The helper checks `/auth/me` and the non-redeeming gift list and pipes the token
to `gh secret set`; it does not read `.env`, print the token, or alter the
baseline or existing overrides. `--verify-only` checks a login without saving it.
Capture fails closed if a login attempt is failed, tokenless, ambiguous, or still
unresolved when the browser closes. A promo POST whose successful response body
cannot be read is reported as unknown and is never replayed.

The previous secret,
`STFC_ACCOUNT_REFRESH_61690F065F04521CBA2CAE742A6BEC0DB2606A8E38A2FF74AEA5E1CB58D4E854`,
remains available as a fallback and for accounts not covered by the new secret.
The workflows validate each snapshot and let a later valid override supersede
an earlier one for the same account. An invalid later snapshot never displaces
a verified earlier snapshot or the baseline inventory.

The name was randomly generated with 256 bits of entropy; independent accidental
collisions are extremely unlikely, not impossible. GitHub does not provide
create-only or compare-and-swap secret updates. The helper checks the name before
and after login but cannot prevent another writer from creating or replacing it
between the final check and write. The name is visible in the repository. Use
this procedure only if the user approves the operational assumption that no other
writer will use this exact name; it is not protection against a malicious writer.
An isolated conditional-write credential store provides stronger protection; the
existing Azure token store must first be available and its use authorized.

Both legacy redemption and the manual **Check recovery authentication** workflow
verify the fresh token's live `/auth/me` account identity and require exactly one
matching `accountId` claim in the existing inventory. Identity and gift-list
probes share the production client's bounded safe-GET retry policy, including
transient response-body read failures; malformed JSON and schema mismatches are
not retried. Both require the final response to be HTTP 200, non-redirected, and
valid under the applicable production response schema.
Scheduled redemption applies each override only after these checks in the same
step that writes its temporary inventory. If a candidate fails, it reports a
warning and rejects that candidate while preserving prior verified overrides
and the baseline tokens for the remaining accounts.

The manual check uses that same effective inventory: the fresh recovery
override must be accepted, then every effective account must pass authentication
and gift-list checks. A rejected older override is reported separately and may
remain non-fatal when the fresh override succeeds and the resulting inventory
passes validation. A rejected fresh override fails the check. Existing JWT
claims are used only to match the trusted secret inventory, not as proof of live
authentication.
Tokens whose claims use a different identity field are unsupported and must not
be guessed. All other accounts are preserved.

The merge exists only in the workflow's snapshot: the baseline secret is never
overwritten, so concurrent baseline updates are not lost. The shared workflow
lock serializes recovery checks and redemption, but does not lock secret writers.
Retain an existing override until that credential is
safely incorporated into the canonical store. Deleting it earlier reactivates
the baseline credential. Retain the new override by the same rule; future
refreshes need a newly reviewed name and must not overwrite it. These workflows must be integrated through the
authorized repository process before dispatch; running the auth check does not
authorize live redemption.

The one-time migration workflow uses a separate identity:

- Set `AZURE_MIGRATION_CLIENT_ID` to its client ID.
- Give it a federated credential with the same audience and `main` subject.
- Grant `Storage Blob Data Contributor` scoped to the token container.
- Run **Migrate token store** manually from `main`. It validates the legacy
  `STFC_ACCOUNTS` secret and refuses to overwrite an existing Blob.
- After successful migration and verification, delete the legacy GitHub secret.

Do not grant write access to the GitHub Actions reader identity. The PWA's managed
identity is separate from both GitHub identities.

## Build and verification

From the repository root, build both images with the Node 26 version from the
root `.nvmrc`:

```bash
docker build --build-arg NODE_VERSION=26 -f pwa-token-api/Dockerfile -t stfc-token-api .
docker build --build-arg NODE_VERSION=26 -f pwa-browser/Dockerfile -t stfc-browser-relay .
```

Deploy these images only through the owner's approved Azure process, then
configure the settings above. Do not test with a real STFC login until the
owner has reviewed the target resources, identity scopes, ingress and cost.
Provider compatibility is not verified by automated tests; successful token
capture and endpoint acceptance can only be confirmed during an explicitly
authorized real login.

For local CLI token capture, continue to use `npm run capture-token`; it writes
to local `.env` and does not update the hosted Blob.
