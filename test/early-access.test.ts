/**
 * v2.4: early-access tenants. The generator's overlay (new, changed, removed ops; prose ignored),
 * manifest comparison (graduated, withdrawn, added), registry selection, and what the tools show
 * and warn when early_access is on.
 */
import { afterEach, describe, expect, it } from "vitest";
import { buildOverlay, compareManifests, type BuildResult, type ManifestRow } from "../scripts/gen-registry.js";
import { resolveConfig } from "../src/config.js";
import { registryFor } from "../src/registry-select.js";
import type { RegistryEntry, RegistryOperation, ResourceSchemaDoc } from "../src/registry-types.js";
import { json, route, startServer } from "./helpers.js";

type Harness = Awaited<ReturnType<typeof startServer>>;
let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

function op(kind: RegistryOperation["kind"], path: string, extra: Partial<RegistryOperation> = {}): RegistryOperation {
  return {
    kind,
    method: kind === "list" || kind === "get" ? "GET" : kind === "patch" ? "PATCH" : "PUT",
    path,
    apiVersion: 1,
    pathParams: path.includes("{id}") ? ["id"] : [],
    queryParams: [],
    hasBody: kind === "update" || kind === "patch",
    paginated: false,
    summary: `${kind} it`,
    source: `X ${path}`,
    ...extra,
  };
}

function entry(key: string, operations: RegistryOperation[], extra: Partial<RegistryEntry> = {}): RegistryEntry {
  return {
    key,
    displayName: key,
    description: `${key} things`,
    aliases: [],
    toolset: "routing",
    singleton: false,
    idField: "id",
    updateSemantics: "put-full-replace",
    readOnlyFields: [],
    requiredOnCreate: [],
    operations,
    ...extra,
  };
}

function build(entries: RegistryEntry[], bodies: Record<string, Record<string, unknown>> = {}): BuildResult {
  const schemas: Record<string, ResourceSchemaDoc> = {};
  for (const e of entries) {
    schemas[e.key] = {
      key: e.key,
      operations: Object.fromEntries(
        e.operations.map((o) => [
          o.name ? `${o.kind}:${o.name}` : o.kind,
          { method: o.method, path: o.path, summary: o.summary, queryParams: [], ...(bodies[`${e.key} ${o.kind}`] ?? {}) },
        ]),
      ),
    };
  }
  return { entries, schemas, report: { deprecatedSkipped: 0, excluded: [], superseded: [], emptyResources: [] } };
}

const T = "/organization/{orgid}/team";
const Q = "/organization/{orgid}/queue";

describe("buildOverlay", () => {
  const stable = build(
    [
      entry("team", [op("list", T), op("get", `${T}/{id}`), op("update", `${T}/{id}`)]),
      entry("queue", [op("list", Q), op("get", `${Q}/{id}`)]),
      entry("site", [op("list", "/organization/{orgid}/site")]),
      entry("gone", [op("list", "/organization/{orgid}/gone")]),
    ],
    { "team update": { requestBody: { properties: { name: {} } } } },
  );
  const early = build(
    [
      entry("team", [
        op("list", T, { queryParams: [{ name: "include", type: "string", required: false }] }),
        op("get", `${T}/{id}`, { summary: "Get a team (reworded)" }),
        op("update", `${T}/{id}`),
        op("patch", `${T}/{id}`),
      ]),
      // Only prose changed: not an API change.
      entry("queue", [op("list", Q, { summary: "List queues, now with more words" }), op("get", `${Q}/{id}`)], {
        description: "reworded",
      }),
      // One op less on early access.
      entry("site", []),
      entry("brand-new", [op("list", "/organization/{orgid}/brand-new")]),
    ],
    { "team update": { requestBody: { properties: { name: {}, recordingMode: {} } } } },
  );
  const overlay = buildOverlay(stable, early);

  it("keeps only resources that differ, and tags their new and changed ops", () => {
    expect(overlay.entries.map((e) => e.key).sort()).toEqual(["brand-new", "site", "team"]);
    const team = overlay.entries.find((e) => e.key === "team")!;
    expect(team.operations.map((o) => [o.kind, o.earlyAccess])).toEqual([
      ["list", "changed"], // new query param
      ["get", undefined], // summary reworded only
      ["update", "changed"], // body schema gained a field
      ["patch", "new"],
    ]);
    expect(overlay.schemas.team!.operations.update!.requestBody).toEqual({ properties: { name: {}, recordingMode: {} } });
  });

  it("lists removed ops and resources, and the manifest is sorted", () => {
    expect(overlay.removed).toEqual(["gone"]);
    expect(overlay.manifest).toEqual([
      { resource: "brand-new", op: "list", status: "new", source: "X /organization/{orgid}/brand-new" },
      { resource: "gone", op: "*", status: "removed", source: "" },
      { resource: "site", op: "list", status: "removed", source: "X /organization/{orgid}/site" },
      { resource: "team", op: "list", status: "changed", source: `X ${T}` },
      { resource: "team", op: "patch", status: "new", source: `X ${T}/{id}` },
      { resource: "team", op: "update", status: "changed", source: `X ${T}/{id}` },
    ]);
  });

  it("is empty when the two registries match", () => {
    expect(buildOverlay(stable, stable)).toEqual({ entries: [], removed: [], schemas: {}, manifest: [] });
  });
});

describe("compareManifests", () => {
  const row = (resource: string, op: string, status: ManifestRow["status"]): ManifestRow => ({ resource, op, status, source: "" });

  it("reports graduated, withdrawn and added operations", () => {
    const stableNow = build([entry("team", [op("list", T), op("patch", `${T}/{id}`)])]);
    const prev = [row("team", "patch", "new"), row("team", "list", "changed"), row("queue", "view:x", "new")];
    const next = [row("user", "view:desktop-login", "new")];
    expect(compareManifests(prev, next, stableNow)).toEqual({
      graduated: [row("team", "patch", "new"), row("team", "list", "changed")],
      withdrawn: [row("queue", "view:x", "new")],
      added: [row("user", "view:desktop-login", "new")],
    });
  });

  it("does not call a changed op that is still in early access graduated", () => {
    const stableNow = build([entry("team", [op("list", T)])]);
    const same = [row("team", "list", "changed")];
    expect(compareManifests(same, same, stableNow)).toEqual({ graduated: [], withdrawn: [], added: [] });
  });
});

describe("registryFor", () => {
  it("stable has no early-access ops; early access applies the overlay", () => {
    const stable = registryFor(false);
    expect(stable.entries.flatMap((e) => e.operations).some((o) => o.earlyAccess)).toBe(false);
    expect(stable.earlyAccessSpecDate).toBeUndefined();
    expect(stable.entries.find((e) => e.key === "entry-point")!.operations.some((o) => o.kind === "patch")).toBe(false);

    const early = registryFor(true);
    expect(early.entries).toHaveLength(stable.entries.length);
    expect(early.earlyAccessSpecDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const ep = early.entries.find((e) => e.key === "entry-point")!;
    expect(ep.operations.find((o) => o.kind === "patch")).toMatchObject({ method: "PATCH", earlyAccess: "new" });
    expect(ep.updateSemantics).toBe("put-and-patch");
    const user = early.entries.find((e) => e.key === "user")!;
    expect(user.operations.find((o) => o.name === "by-ci-user-id-desktop-login")?.earlyAccess).toBe("new");
    // Untouched resources are the stable objects themselves.
    expect(early.entries.find((e) => e.key === "skill")).toBe(stable.entries.find((e) => e.key === "skill"));
  });
});

describe("config", () => {
  const base = { region: "us1", org_id: "o" };
  it("is off by default, and reads early_access or WXCC_EARLY_ACCESS", () => {
    expect(resolveConfig(base, { env: {} }).earlyAccess).toBe(false);
    expect(resolveConfig({ ...base, early_access: true }, { env: {} }).earlyAccess).toBe(true);
    expect(resolveConfig(base, { env: { WXCC_EARLY_ACCESS: "1" } }).earlyAccess).toBe(true);
    expect(resolveConfig({ ...base, early_access: false }, { env: { WXCC_EARLY_ACCESS: "1" } }).earlyAccess).toBe(false);
    expect(() => resolveConfig(base, { env: { WXCC_EARLY_ACCESS: "yes" } })).toThrow("WXCC_EARLY_ACCESS must be 1, 0, true or false");
  });
});

describe("tools on an early-access tenant", () => {
  const ea = { mode: "read-write" as const, early_access: true, defer_to_official: [] };
  const ep = { id: "e1", name: "Main", version: 3, channelType: "telephony" };

  it("marks early-access ops in list-resource-types and describe-resource", async () => {
    h = await startServer({ config: ea });
    const types = (await h.call("wxcc-ext-list-resource-types", {})).json();
    expect(types.channel).toBe("early-access");
    const epType = types.resources.find((r: { key: string }) => r.key === "entry-point");
    expect(epType.earlyAccess).toContain("patch (new)");
    expect(epType.ops).toContain("patch");
    expect(types.resources.find((r: { key: string }) => r.key === "skill").earlyAccess).toBeUndefined();

    const desc = (await h.call("wxcc-ext-describe-resource", { resource: "entry-point" })).json();
    expect(desc.operations.find((o: { op: string }) => o.op === "patch")).toMatchObject({ earlyAccess: "new" });
    expect(desc.earlyAccessSpec).toMatch(/^early-access definitions from the beta portal, \d{4}-\d{2}-\d{2}$/);
  });

  it("updates through the early-access PATCH, with a warning, and logs the channel", async () => {
    let sent: { method?: string; body?: unknown } = {};
    h = await startServer({
      config: ea,
      routes: [
        route("GET", "/entry-point/e1", () => json(200, ep)),
        route("PATCH", "/entry-point/e1", (_u, init) => {
          sent = { method: init.method, body: JSON.parse(String(init.body)) };
          return json(200, { ...ep, name: "Main 2", version: 4 });
        }),
      ],
    });
    const args = { resource: "entry-point", id: "e1", changes: { name: "Main 2" } };
    const dry = (await h.call("wxcc-ext-update", args)).json();
    expect(dry.summary).toBe('update entry-point e1 "Main" (PATCH)');
    expect(dry.warnings[0]).toBe(
      "early-access API (new on early-access tenants): it can change without notice; review the request against describe-resource",
    );
    const res = await h.call("wxcc-ext-update", { ...args, confirm: dry.confirm });
    expect(res.isError, res.text).toBe(false);
    expect(sent).toEqual({ method: "PATCH", body: { name: "Main 2" } });
    const apply = h.logLines().find((l) => l.phase === "apply")!;
    expect(apply).toMatchObject({ channel: "early-access", earlyAccess: "new", op: "patch" });
    expect(h.logLines().every((l) => l.channel === "early-access")).toBe(true);
  });

  it("adds a hint to errors from early-access ops", async () => {
    h = await startServer({
      config: ea,
      routes: [route("GET", "/entry-point/e1", () => json(400, { error: { message: [{ description: "unknown field" }] } }))],
    });
    const res = await h.call("wxcc-ext-get", { resource: "entry-point", id: "e1" });
    expect(res.text).toBe(
      "bad request: unknown field (early-access API: the tenant may not have this feature yet, or the spec moved; " +
        "refresh with npm run fetch:spec -- --channel early-access)",
    );
  });

  it("adds no hint when the API gives its own reason (403)", async () => {
    h = await startServer({
      config: ea,
      routes: [
        route("GET", "/v2/user/by-ci-user-id/c1/desktop-login", () =>
          json(403, { error: { key: "403", reason: "User is not eligible for Desktop login." } }),
        ),
      ],
    });
    const res = await h.call("wxcc-ext-get", { resource: "user", id: "c1", view: "by-ci-user-id-desktop-login" });
    expect(res.text).toBe("forbidden: User is not eligible for Desktop login.");
  });

  it("on a stable tenant the same update merges and PUTs, with no early-access warning", async () => {
    h = await startServer({ config: { mode: "read-write", defer_to_official: [] }, routes: [route("GET", "/entry-point/e1", () => json(200, ep))] });
    const dry = (await h.call("wxcc-ext-update", { resource: "entry-point", id: "e1", changes: { name: "Main 2" } })).json();
    expect(dry.summary).toBe('update entry-point e1 "Main" (read, merge, PUT)');
    expect(JSON.stringify(dry.warnings ?? [])).not.toContain("early-access");
    expect(h.logLines().some((l) => "channel" in l)).toBe(false);
  });
});
