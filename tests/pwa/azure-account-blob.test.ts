import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { TokenAccountStoreError } from "../../shared/token-accounts.js";
import {
  AzureConditionalAccountBlob,
  getTokenBlobName,
} from "../../pwa-token-api/src/azure-account-blob.js";

function blobClient(overrides: Record<string, unknown> = {}) {
  return {
    download: async () => ({ etag: '"etag-1"', readableStreamBody: Readable.from([Buffer.from("{\"a\":1}")]) }),
    uploadData: async () => {},
    ...overrides,
  };
}

describe("Azure conditional account blob", () => {
  it("uses the configured blob name or the accounts default", () => {
    assert.equal(getTokenBlobName({ AZURE_TOKEN_BLOB: "production-token-store.json" }), "production-token-store.json");
    assert.equal(getTokenBlobName({ AZURE_TOKEN_BLOB: "" }), "accounts.json");
    assert.equal(getTokenBlobName({}), "accounts.json");
  });

  it("rejects incomplete storage configuration and builds a client from valid names", () => {
    const previous = {
      account: process.env.STFC_TOKEN_STORAGE_ACCOUNT,
      container: process.env.STFC_TOKEN_STORAGE_CONTAINER,
      blob: process.env.AZURE_TOKEN_BLOB,
    };
    try {
      delete process.env.STFC_TOKEN_STORAGE_ACCOUNT;
      delete process.env.STFC_TOKEN_STORAGE_CONTAINER;
      assert.throws(() => AzureConditionalAccountBlob.fromEnvironment(), /Token storage configuration is invalid/);

      process.env.STFC_TOKEN_STORAGE_ACCOUNT = "AB";
      process.env.STFC_TOKEN_STORAGE_CONTAINER = "tokens";
      assert.throws(() => AzureConditionalAccountBlob.fromEnvironment(), /invalid/);

      process.env.STFC_TOKEN_STORAGE_ACCOUNT = "stfctokens";
      process.env.STFC_TOKEN_STORAGE_CONTAINER = "Bad_Container";
      assert.throws(() => AzureConditionalAccountBlob.fromEnvironment(), /invalid/);

      process.env.STFC_TOKEN_STORAGE_CONTAINER = "token-store";
      process.env.AZURE_TOKEN_BLOB = "accounts.json";
      const client = AzureConditionalAccountBlob.fromEnvironment();
      assert.equal(client instanceof AzureConditionalAccountBlob, true);
    } finally {
      for (const [key, value] of Object.entries({
        STFC_TOKEN_STORAGE_ACCOUNT: previous.account,
        STFC_TOKEN_STORAGE_CONTAINER: previous.container,
        AZURE_TOKEN_BLOB: previous.blob,
      })) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("reads buffer and string chunks and maps download failures", async () => {
    const ok = new AzureConditionalAccountBlob(blobClient({
      download: async () => ({
        etag: '"etag-1"',
        readableStreamBody: Readable.from([Buffer.from("hel"), "lo"]),
      }),
    }) as never);
    assert.deepEqual(await ok.read(), { content: "hello", etag: '"etag-1"' });

    const missingStream = new AzureConditionalAccountBlob(blobClient({
      download: async () => ({ etag: '"etag-1"' }),
    }) as never);
    await assert.rejects(missingStream.read(), (error: unknown) =>
      error instanceof TokenAccountStoreError && error.status === 503 && /unavailable/.test(error.message));

    const missingEtag = new AzureConditionalAccountBlob(blobClient({
      download: async () => ({ etag: "", readableStreamBody: Readable.from(["{}"]) }),
    }) as never);
    await assert.rejects(missingEtag.read(), /unavailable/);

    const notFound = new AzureConditionalAccountBlob(blobClient({
      download: async () => {
        const error = new Error("missing") as Error & { statusCode?: number };
        error.statusCode = 404;
        throw error;
      },
    }) as never);
    await assert.rejects(notFound.read(), /has not been initialized/);

    const other = new AzureConditionalAccountBlob(blobClient({
      download: async () => {
        throw { statusCode: 500 };
      },
    }) as never);
    await assert.rejects(other.read(), /could not be read/);

    const notABlobError = new AzureConditionalAccountBlob(blobClient({
      download: async () => { throw "offline"; },
    }) as never);
    await assert.rejects(notABlobError.read(), /could not be read/);
  });

  it("writes only when the etag still matches", async () => {
    const uploads: unknown[] = [];
    const client = new AzureConditionalAccountBlob(blobClient({
      uploadData: async (data: Buffer, options: unknown) => {
        uploads.push({ text: data.toString("utf8"), options });
      },
    }) as never);
    await assert.rejects(client.writeIfMatch("{}", ""), /unavailable/);
    await client.writeIfMatch("{\"name\":\"main\"}", '"etag-1"');
    assert.deepEqual(uploads, [{
      text: "{\"name\":\"main\"}",
      options: {
        conditions: { ifMatch: '"etag-1"' },
        blobHTTPHeaders: { blobContentType: "application/json; charset=utf-8" },
      },
    }]);

    const conflict = new AzureConditionalAccountBlob(blobClient({
      uploadData: async () => {
        const error = new Error("precondition") as Error & { statusCode?: number };
        error.statusCode = 412;
        throw error;
      },
    }) as never);
    await assert.rejects(conflict.writeIfMatch("{}", '"etag-1"'), (error: unknown) =>
      error instanceof TokenAccountStoreError && error.status === 409);

    const failed = new AzureConditionalAccountBlob(blobClient({
      uploadData: async () => { throw new Error("timeout"); },
    }) as never);
    await assert.rejects(failed.writeIfMatch("{}", '"etag-1"'), /could not be updated/);
  });
});
