# Contract — Game-state capture metadata and roster-sync input

## Source boundary

The `/game-state` Discord Worker and handler are capture/transport
components. They may validate and download an attachment from the
allowlisted Discord CDN hosts:

- `cdn.discordapp.com`
- `media.discordapp.net`

The CDN URL is ingest-only. It is never the durable binary source for OCR
or roster synchronization.

New capture binaries belong in private Cloudflare R2. The repository
commits only metadata to `automation-state`:

- `data/discord/game-state/YYYY-MM-DD/manifest.json`
- `data/discord/game-state/YYYY-MM-DD/_index.json`
- `data/discord/game-state/YYYY-MM-DD/HHMMSSmmm-<filename>.lineage.json`

`roster-sync.yml` reads a capture from R2 using
the manifest or lineage `r2_bucket`/`r2_key` fields. It MUST NOT derive
an OCR input from a Discord CDN URL or from repository binary folders.

## Capture selection

Capture selection and account association are explicit operator inputs. The
workflow MUST bind the roster account, UTC-day batch, full `automation-state`
metadata revision, and every selected capture during manual dispatch. It MUST
NOT infer an account or choose screenshots from image content, filenames, or
Discord notes. `roster-sync.yml` and the roster-sync skill enforce the
operator's selection approval and fail closed on conflicting metadata. A
producer-shaped manifest/lineage record that omits account or classification
labels is admitted only when the operator has explicitly approved the full
capture selection and the reconciled source permits that approval path. This
exception binds the review to the selected metadata revision; it never infers
an account from the capture. Unlabeled unsupported/conflicting media still
blocks the batch.

Production capture authorization and evidence remain gated by #158, #241,
and the separately authorized 20-screenshot POC. Contract implementation
does not prove that external prerequisites are satisfied.

Discord guild/channel allowlists remain operational configuration. The
existing monitor allowlist and the `/game-state` guild allowlist are separate
classes; a monitor channel is not automatically a roster-capture channel.
Live guild/channel configuration must not be changed by a reconciliation PR.

## Discord CDN URL

A CDN URL MUST:

- use HTTPS;
- have no credentials or explicit port;
- use exactly `cdn.discordapp.com` or `media.discordapp.net`;
- have no redirects in the Worker or handler.

The exact host/prefix contract is implemented and tested in
`shared/discord-cdn.ts`, the Discord Worker, and the Discord handler.

## Manifest

`manifest.json` has:

```json
{
  "version": 1,
  "bucket": "<effective R2 bucket>",
  "files": [
    {
      "filename": "<stored filename>",
      "r2_bucket": "<R2 bucket>",
      "r2_key": "<YYYY-MM-DD/HHMMSSmmm-stored-filename>",
      "sha256": "<64-character lowercase SHA-256>",
      "size_bytes": 0,
      "content_type": "<MIME type>",
      "captured_at": "<ISO 8601 UTC>",
      "uploader": "<Discord username or user ID>",
      "note": "<sanitized note>",
      "access": "signed-url-required",
      "retention": "owner-decision-pending"
    }
  ]
}
```

The manifest supports legacy documents with no `version` as version 1.
Explicit unsupported versions fail closed. Unknown fields on a supported
manifest are preserved when a new entry is appended.
Persisted historical migration entries may omit legacy Discord fields and a
SHA-256, but newly written capture entries remain strict. The handler
preserves those sparse entries so later captures can still reconcile the same
day.

## Lineage

Each `.lineage.json` companion identifies its Discord source and R2 object:

- `discord_message_id` is a Discord snowflake or `null`;
- `channel_id` and `guild_id` are Discord snowflakes or `null`;
- `uploader` is the Discord user ID or `unknown`;
- `uploader_handle` is the Discord username or user ID fallback;
- `captured_at_utc` is ISO 8601 UTC;
- `sha256` is a 64-character lowercase SHA-256;
- `r2_bucket`/`r2_key` identify the private binary;
- `filename_original`/`filename_stored` preserve source and sanitized names.

## Index

`_index.json` is a lookup aid, not an image source. It contains a `files`
array of capture entries with `filename`, `captured_at`, `uploader`, `note`,
and `size_bytes`.

## Schema validation

Zod mirrors for these contracts live in `src/discord/schemas.ts`. Tests
must accept valid captures and reject malformed CDN URLs, manifest SHA-256
values, lineage IDs, and unsupported manifest versions.
