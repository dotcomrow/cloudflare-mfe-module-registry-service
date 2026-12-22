import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";

const require = createRequire(import.meta.url);
const build = mkdtempSync(join(tmpdir(), "mfe-promotion-test-"));
after(() => rmSync(build, { recursive: true, force: true }));
execFileSync(process.execPath, [
  require.resolve("typescript/bin/tsc"),
  "--module", "commonjs", "--moduleResolution", "node",
  "--outDir", build, "--noEmit", "false",
], { stdio: "inherit" });
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const origin = "https://registry.production.example";
const actor = "fixture-operator";
const keys = { v1: publicKey.export({ type: "spki", format: "pem" }) };

function signedGrant(requestId, resource, overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "suncoast-operation+jwt", kid: "v1" };
  const claims = {
    iss: "suncoast:graphql:operations",
    aud: "suncoast:mfe-registry:production",
    sub: actor,
    jti: requestId,
    iat: now,
    exp: now + 60,
    operation: "platform.registry.mfe.promote-production",
    resource,
    ...overrides,
  };
  const input = [header, claims].map((value) => Buffer.from(JSON.stringify(value)).toString("base64url")).join(".");
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`;
}

function release(version) {
  return { module_key: "test.registry", module_version: version, source_channel: "preview", target_channel: "prod" };
}

async function fixture(t) {
  const workerFile = require.resolve(join(build, "index.js"));
  const registryFile = require.resolve(join(build, "registry.js"));
  delete require.cache[workerFile];
  delete require.cache[registryFile];
  const { default: worker } = require(workerFile);
  const { ensureRegistrySchema } = require(registryFile);
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const db = {
    prepare(query) {
      return {
        bind: (...values) => ({
          first: async () => sqlite.prepare(query).get(...values) ?? null,
          run: () => sqlite.prepare(query).run(...values),
        }),
        run: () => sqlite.prepare(query).run(),
      };
    },
    batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((statement) => statement.run());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
  await ensureRegistrySchema(db);
  const seed = sqlite.prepare(`
    INSERT INTO module_versions (
      module_key, module_version, channel, bundle_url, manifest_url, published_at,
      release_json, definition_ref_json, seed_ref_json, definition_json, seed_json,
      checksums_json, source_payload_json, screenshots_json, integrations_json,
      parameters_json, created_at, updated_at
    ) VALUES (
      'test.registry', ?, 'preview', 'https://assets.example/bundle.js',
      'https://assets.example/manifest.json', '2026-01-01', '{}', '{}', '{}', '{}',
      '{}', '{}', '{}', '[]', '[]', '[]', '2026-01-01', '2026-01-01'
    )
  `);
  seed.run("1.0.0");
  seed.run("2.0.0");
  const env = {
    REGISTRY_DB: db,
    PRODUCTION_REGISTRY_PROMOTION_ORIGIN: origin,
    PRODUCTION_REGISTRY_PROMOTION_KEYS: JSON.stringify(keys),
    PUBLISH_VALIDATION_STRICT: "false",
  };
  return {
    sqlite,
    promote(requestId, resource, grant, requestActor = actor) {
      return worker.fetch(new Request(`${origin}/v1/internal-production/modules/promote`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${grant}`,
          "Content-Type": "application/json",
          "X-Idempotency-Key": requestId,
          "X-Suncoast-Registry-Actor": requestActor,
        },
        body: JSON.stringify(resource),
      }), env);
    },
  };
}

test("production grants bind the user, destination, release, expiry and operation ID", async (t) => {
  const { sqlite, promote } = await fixture(t);
  const id = randomUUID();
  const resource = release("1.0.0");
  const valid = signedGrant(id, resource);
  const expired = signedGrant(id, resource, { exp: 1 });
  const wrongAudience = signedGrant(id, resource, { aud: "suncoast:mfe-registry:preview" });
  assert.equal((await promote(id, release("2.0.0"), valid)).status, 403);
  assert.equal((await promote(randomUUID(), resource, valid)).status, 403);
  assert.equal((await promote(id, resource, valid, "someone-else")).status, 403);
  assert.equal((await promote(id, resource, expired)).status, 403);
  assert.equal((await promote(id, resource, wrongAudience)).status, 403);
  assert.equal(sqlite.prepare("SELECT count(*) AS count FROM publish_events").get().count, 0);
});

test("queued promotion commits its receipt and release together and prevents stale replay", async (t) => {
  const { sqlite, promote } = await fixture(t);
  const id = randomUUID();
  const resource = release("1.0.0");
  const grant = signedGrant(id, resource);
  sqlite.exec(`
    CREATE TABLE writes(count INTEGER);
    INSERT INTO writes VALUES (0);
    CREATE TRIGGER count_publish AFTER INSERT ON publish_events
    BEGIN UPDATE writes SET count = count + 1; END;
  `);
  const duplicates = await Promise.all([promote(id, resource, grant), promote(id, resource, grant)]);
  assert.deepEqual(duplicates.map((response) => response.status), [200, 200]);
  assert.equal(sqlite.prepare("SELECT count FROM writes").get().count, 1);

  const newerId = randomUUID();
  const newer = release("2.0.0");
  const newerGrant = signedGrant(newerId, newer);
  sqlite.exec(`
    CREATE TRIGGER reject_newer BEFORE INSERT ON module_versions
    WHEN NEW.channel = 'prod' AND NEW.module_version = '2.0.0'
    BEGIN SELECT RAISE(ABORT, 'simulated registry write failure'); END;
  `);
  assert.equal((await promote(newerId, newer, newerGrant)).status, 500);
  assert.equal(sqlite.prepare("SELECT count FROM writes").get().count, 1);
  sqlite.exec("DROP TRIGGER reject_newer");
  assert.equal((await promote(newerId, newer, newerGrant)).status, 200);
  assert.equal((await promote(id, resource, grant)).status, 200);
  assert.equal(sqlite.prepare("SELECT count FROM writes").get().count, 2);
  const module = sqlite.prepare("SELECT latest_version_prod FROM modules WHERE module_key = 'test.registry'").get();
  assert.equal(module.latest_version_prod, "2.0.0");
});
