/**
 * Generates src/registry/ from the spec snapshots in apireference/openapi/*.json (see
 * scripts/fetch-spec.ts) and scripts/registry-overrides.ts. Offline and deterministic.
 *
 *   npm run gen:registry             write src/registry/
 *   npm run gen:registry -- --check  exit 1 if src/registry/ is out of date
 *
 * Two registries are built: stable (apireference/openapi/*.json) and early access (the
 * early-access/ snapshots, plus stable sections that have no early-access twin). Stable is written
 * in full; early access only as an overlay of the resources that differ (src/registry/early-access/),
 * with a manifest of every new, changed and removed operation. An operation graduates when the
 * stable spec catches up: it then drops out of the overlay on the next generation.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type {
  HttpMethod,
  OpKind,
  QueryParam,
  RegistryEntry,
  RegistryOperation,
  ResourceSchemaDoc,
  UpdateSemantics,
} from "../src/registry-types.js";
import { channelOf, SECTIONS, specFile, type Channel, type SpecFile, type SpecOperation } from "./fetch-spec.js";
import { ALWAYS_READ_ONLY, FIXED_PATH_PARAMS, RESOURCES, type ResourceOverride } from "./registry-overrides.js";

const ROOT = resolve(import.meta.dirname, "..");
export const REGISTRY_DIR = join(ROOT, "src", "registry");

/**
 * Path prefixes the client knows how to fill. Spec paths are normalised onto these:
 * `{orgId}` becomes `{orgid}` and fixed placeholders (FIXED_PATH_PARAMS) become literals.
 * `/v1` is the Webex API (webexapis.com), whose snapshot paths get the section's basePath.
 */
export const PATH_PREFIXES = ["/organization/{orgid}", `/{orgid}/project/${FIXED_PATH_PARAMS.projectId}`, "/v1"];

const KIND_ORDER: OpKind[] = [
  "list",
  "get",
  "create",
  "update",
  "patch",
  "delete",
  "bulkSave",
  "bulkPatch",
  "references",
  "view",
  "action",
];

interface Classified {
  kind: OpKind;
  name?: string;
}

export interface BuildResult {
  entries: RegistryEntry[];
  schemas: Record<string, ResourceSchemaDoc>;
  report: { deprecatedSkipped: number; excluded: string[]; superseded: string[]; emptyResources: string[] };
}

/**
 * Rewrites a spec path into the registry form: `{orgId}` → `{orgid}`, fixed placeholders become
 * literals, and the resource's own id placeholder (e.g. `{flowId}`) becomes `{id}`.
 */
export function normalisePath(path: string, idParam?: string): string {
  let out = path.replace("{orgId}", "{orgid}");
  for (const [name, value] of Object.entries(FIXED_PATH_PARAMS)) out = out.replaceAll(`{${name}}`, value);
  if (idParam) out = out.replaceAll(`{${idParam}}`, "{id}");
  return out;
}

/**
 * Splits a registry path into segments after its prefix, removing /vN segments. Colon verbs
 * become their own segment: `flows/{id}:export` → `flows`, `{id}`, `export`.
 */
export function parsePath(path: string): { segments: string[]; version: number } {
  const prefix = PATH_PREFIXES.find((p) => path === p || path.startsWith(`${p}/`));
  if (!prefix) throw new Error(`unexpected path: ${path}`);
  let version = 1;
  const segments: string[] = [];
  for (const seg of path.slice(prefix.length).split("/").filter(Boolean)) {
    const m = /^v(\d+)$/.exec(seg);
    if (m) version = Math.max(version, Number(m[1]));
    else segments.push(...seg.split(":").filter(Boolean));
  }
  return { segments, version };
}

const isPlaceholder = (s: string) => s.startsWith("{") && s.endsWith("}");

/** Longest-prefix match of segments against override bases; `{x}` in a base matches any placeholder. */
export function matchResource(
  segments: string[],
  overrides: ResourceOverride[],
): { override: ResourceOverride; rest: string[] } | undefined {
  let best: { override: ResourceOverride; rest: string[]; len: number } | undefined;
  for (const o of overrides) {
    const base = o.base.split("/");
    if (base.length > segments.length) continue;
    const ok = base.every((b, i) => (isPlaceholder(b) ? isPlaceholder(segments[i]!) : b === segments[i]));
    if (ok && (!best || base.length > best.len)) best = { override: o, rest: segments.slice(base.length), len: base.length };
  }
  return best && { override: best.override, rest: best.rest };
}

/** Maps the path remainder after the resource base to an op kind; undefined means never exposed. */
export function classify(method: HttpMethod, rest: string[]): Classified | undefined {
  const [first, second] = rest;
  if (rest.length === 0) {
    if (method === "GET") return { kind: "list" };
    if (method === "POST") return { kind: "create" };
    if (method === "DELETE") return undefined; // collection-level delete-all: never exposed
  }
  if (rest.length === 1 && first === "{id}") {
    const kinds: Partial<Record<HttpMethod, OpKind>> = { GET: "get", PUT: "update", PATCH: "patch", DELETE: "delete" };
    if (kinds[method]) return { kind: kinds[method]! };
  }
  if (rest.length === 1 && first === "bulk") {
    if (method === "POST") return { kind: "bulkSave" };
    if (method === "PATCH") return { kind: "bulkPatch" };
  }
  if (rest.length === 1 && first === "bulk-export") return undefined; // bulk export is not exposed
  if (rest.length === 2 && first === "{id}" && second === "incoming-references" && method === "GET") {
    return { kind: "references" };
  }
  if (rest.length === 1 && first === "purge-inactive-entities" && method === "POST") {
    return { kind: "action", name: "purge-inactive" };
  }
  const name = rest
    .filter((s) => !isPlaceholder(s))
    .join("-")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase();
  if (!name) throw new Error(`cannot name ${method} …/${rest.join("/")}`);
  return { kind: method === "GET" ? "view" : "action", name };
}

export function buildRegistry(spec: SpecFile, overrides: ResourceOverride[] = RESOURCES): BuildResult {
  const keys = new Set<string>();
  for (const o of overrides) {
    if (keys.has(o.key)) throw new Error(`duplicate override key ${o.key}`);
    keys.add(o.key);
  }

  type Candidate = { op: RegistryOperation; src: SpecOperation; schemaKey: string };
  const byResource = new Map<string, Map<string, Candidate>>();
  const report: BuildResult["report"] = { deprecatedSkipped: 0, excluded: [], superseded: [], emptyResources: [] };
  const problems: string[] = [];

  const idParams = [...new Set(overrides.map((o) => o.idParam).filter((p): p is string => !!p))];
  for (const [sourceKey, src] of Object.entries(spec.operations)) {
    const op = src.operation;
    if (op.deprecated) {
      report.deprecatedSkipped++;
      continue;
    }
    const method = op.method as HttpMethod;
    // Match on a path with every known id placeholder normalised, then renormalise for the match.
    const { segments } = parsePath(normalisePath(op.path, idParams.find((p) => op.path.includes(`{${p}}`))));
    const match = matchResource(segments, overrides);
    if (!match) {
      problems.push(`no resource for ${sourceKey}`);
      continue;
    }
    if (match.override.operations && !match.override.operations.includes(sourceKey)) {
      report.excluded.push(sourceKey);
      continue;
    }
    const apiPath = normalisePath(op.path, match.override.idParam);
    const { version } = parsePath(apiPath);
    const classified = classify(method, match.rest);
    if (!classified) {
      report.excluded.push(sourceKey);
      continue;
    }
    const name = classified.name
      ? (match.override.nameBySource?.[sourceKey] ?? match.override.rename?.[classified.name] ?? classified.name)
      : undefined;
    const schemaKey = name ? `${classified.kind}:${name}` : classified.kind;
    const registryOp = toRegistryOperation(spec, sourceKey, src, classified.kind, name, version, apiPath, match.override);

    const ops = byResource.get(match.override.key) ?? new Map<string, Candidate>();
    byResource.set(match.override.key, ops);
    const existing = ops.get(schemaKey);
    if (existing && existing.op.apiVersion === version) {
      problems.push(`${match.override.key}: ${schemaKey} defined twice at v${version} (${existing.op.source}, ${sourceKey})`);
      continue;
    }
    if (!existing || version > existing.op.apiVersion) {
      if (existing) report.superseded.push(existing.op.source);
      ops.set(schemaKey, { op: registryOp, src, schemaKey });
    } else {
      report.superseded.push(sourceKey);
    }
  }
  for (const o of overrides) {
    for (const source of o.operations ?? []) {
      if (!spec.operations[source]) problems.push(`${o.key}: allowlisted operation not in spec: ${source}`);
    }
  }
  if (problems.length) throw new Error(`registry generation failed:\n  ${problems.join("\n  ")}`);

  const entries: RegistryEntry[] = [];
  const schemas: Record<string, ResourceSchemaDoc> = {};
  for (const o of [...overrides].sort((a, b) => cmp(a.key, b.key))) {
    const ops = byResource.get(o.key);
    if (!ops?.size) {
      report.emptyResources.push(o.key);
      continue;
    }
    const candidates = [...ops.values()].sort(
      (a, b) => KIND_ORDER.indexOf(a.op.kind) - KIND_ORDER.indexOf(b.op.kind) || cmp(a.op.name ?? "", b.op.name ?? ""),
    );
    const find = (kind: OpKind) => candidates.find((c) => c.op.kind === kind && !c.op.name);
    const get = find("get");
    const create = find("create");
    const update = find("update");
    const patch = find("patch");

    const updateSemantics: UpdateSemantics =
      update && patch ? "put-and-patch" : patch ? "patch-partial" : update ? "put-full-replace" : "none";
    const readOnly = new Set(ALWAYS_READ_ONLY);
    for (const schema of [get && responseSchema(spec, get.src), create && bodySchema(create.src), update && bodySchema(update.src)]) {
      for (const [prop, def] of Object.entries(propertiesOf(schema))) if (isObject(def) && def.readOnly === true) readOnly.add(prop);
    }
    if (o.readOnlyFromBody) {
      // Fields the record has but the PUT body does not take (e.g. created, status).
      if (!get || !update) throw new Error(`${o.key}: readOnlyFromBody needs get and update operations`);
      const writable = new Set(Object.keys(propertiesOf(bodySchema(update.src))));
      for (const prop of Object.keys(propertiesOf(responseSchema(spec, get.src)))) if (!writable.has(prop)) readOnly.add(prop);
    }
    const createSchema = create ? bodySchema(create.src) : undefined;
    const required = isObject(createSchema) && Array.isArray(createSchema.required) ? createSchema.required.map(String) : [];
    const anySrc = candidates[0]!.src;

    entries.push({
      key: o.key,
      displayName: o.displayName,
      description: o.description ?? apiDescription(spec.apis[anySrc.apiTitle] ?? ""),
      aliases: o.aliases ?? [],
      toolset: o.toolset,
      singleton: o.singleton ?? false,
      idField: "id",
      ...(o.parent ? { parent: o.parent } : {}),
      updateSemantics,
      readOnlyFields: [...readOnly].sort(cmp),
      requiredOnCreate: required,
      ...(o.volatileFields ? { volatileFields: o.volatileFields } : {}),
      ...(o.nameRefs ? { nameRefs: o.nameRefs } : {}),
      ...(o.createLookup ? { createLookup: o.createLookup } : {}),
      ...(o.createWarnings ? { createWarnings: o.createWarnings } : {}),
      operations: candidates.map((c) => c.op),
    });
    schemas[o.key] = {
      key: o.key,
      operations: Object.fromEntries(
        candidates.map((c) => {
          const op = c.src.operation;
          const description = op.description ? cleanText(op.description) : undefined;
          return [
            c.schemaKey,
            {
              method: c.op.method,
              path: c.op.path,
              summary: c.op.summary,
              ...(description && description !== c.op.summary ? { description } : {}),
              queryParams: queryParams(c.src, true),
              ...(c.op.hasBody ? { requestBody: cleanSchema(bodySchema(c.src)) } : {}),
              ...(responseSchema(spec, c.src) !== undefined ? { response: cleanSchema(responseSchema(spec, c.src)) } : {}),
            },
          ];
        }),
      ),
    };
  }
  report.excluded.sort(cmp);
  report.superseded.sort(cmp);
  return { entries, schemas, report };
}

function toRegistryOperation(
  spec: SpecFile,
  source: string,
  src: SpecOperation,
  kind: OpKind,
  name: string | undefined,
  apiVersion: number,
  path: string,
  override: ResourceOverride,
): RegistryOperation {
  const op = src.operation;
  const body = bodySchema(src);
  const qp = queryParams(src, false).map((p) => (override.queryEnums?.[p.name] ? { ...p, enum: override.queryEnums[p.name] } : p));
  // Webex lists page with a cursor in the Link header; the cursor goes back as a query param.
  const cursor = kind === "list" && hasLinkHeader(spec, src) && !qp.some((p) => p.name === "cursor");
  if (cursor) qp.push({ name: "cursor", type: "string", required: false });
  const opKey = name ? `${kind}:${name}` : kind;
  const sendDefaults = override.sendDefaults?.[opKey];
  for (const param of Object.keys(sendDefaults ?? {})) {
    if (!qp.some((p) => p.name === param)) throw new Error(`${override.key} ${opKey}: sendDefaults names unknown query param ${param}`);
  }
  const timeoutMs = override.timeoutMs?.[opKey];
  return {
    kind,
    ...(name ? { name } : {}),
    method: op.method as HttpMethod,
    path,
    apiVersion,
    pathParams: [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!).filter((p) => p !== "orgid"),
    queryParams: qp,
    ...(sendDefaults ? { sendDefaults } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
    hasBody: body !== undefined,
    ...(body !== undefined ? { bodyEncoding: hasBinary(body) ? "multipart" : "json" } : {}),
    ...(hasBinary(body) ? { multipartParts: multipartParts(source, body) } : {}),
    paginated: cursor || (qp.some((p) => p.name === "page") && qp.some((p) => p.name === "pageSize" || p.name === "size")),
    summary: cleanText(op.summary ?? src.title),
    source,
  } as RegistryOperation;
}

type Param = { name: string; in: string; required?: boolean; description?: string; schema?: Record<string, unknown> };

/** A query param named *DTO carrying an object schema is a springdoc artefact for the JSON body. */
function isDtoQueryParam(p: Param): boolean {
  return p.in === "query" && /DTO$/.test(p.name) && p.schema?.type === "object";
}

function queryParams(src: SpecOperation, withDescriptions: boolean): Array<QueryParam & { description?: string }> {
  const params = (src.operation.parameters ?? []) as Param[];
  return params
    .filter((p) => p.in === "query" && !isDtoQueryParam(p))
    .map((p) => {
      const s = p.schema ?? {};
      const type: QueryParam["type"] =
        s.type === "integer" ? "integer" : s.type === "boolean" ? "boolean" : s.type === "array" ? "string[]" : "string";
      const description = withDescriptions && p.description ? truncate(cleanText(p.description), 400) : undefined;
      return {
        name: p.name,
        type,
        required: p.required === true,
        ...(s.default !== undefined ? { default: String(s.default) } : {}),
        ...(Array.isArray(s.enum) ? { enum: s.enum.map(String) } : {}),
        ...(description ? { description } : {}),
      };
    });
}

function bodySchema(src: SpecOperation): unknown {
  const content = src.operation.requestBody?.content as Record<string, { schema?: unknown }> | undefined;
  const fromContent = content?.["application/json"]?.schema ?? content?.["multipart/form-data"]?.schema;
  if (fromContent !== undefined) return fromContent;
  const dto = ((src.operation.parameters ?? []) as Param[]).find(isDtoQueryParam);
  return dto?.schema;
}

function responseSchema(spec: SpecFile, src: SpecOperation): unknown {
  for (const code of ["200", "201", "207"]) {
    let r = src.operation.responses[code] as Record<string, unknown> | undefined;
    if (!r) continue;
    if (typeof r.$shared === "string") r = spec.sharedResponses[r.$shared] as Record<string, unknown> | undefined;
    const content = r?.content as Record<string, { schema?: unknown }> | undefined;
    if (!content) continue;
    const first = Object.values(content)[0];
    if (first?.schema !== undefined) return first.schema;
  }
  return undefined;
}

function hasLinkHeader(spec: SpecFile, src: SpecOperation): boolean {
  let r = src.operation.responses["200"] as Record<string, unknown> | undefined;
  if (r && typeof r.$shared === "string") r = spec.sharedResponses[r.$shared] as Record<string, unknown> | undefined;
  return isObject(r?.headers) && Object.keys(r.headers).some((h) => h.toLowerCase() === "link");
}

function propertiesOf(schema: unknown): Record<string, unknown> {
  return isObject(schema) && isObject(schema.properties) ? schema.properties : {};
}

function hasBinary(schema: unknown): boolean {
  if (!isObject(schema)) return false;
  return Object.values(propertiesOf(schema)).some((p) => isObject(p) && p.type === "string" && p.format === "binary");
}

/** A multipart body must be exactly one binary part plus one object part with the record's fields. */
function multipartParts(source: string, schema: unknown): { file: string; json: string } {
  const props = Object.entries(propertiesOf(schema));
  const files = props.filter(([, p]) => isObject(p) && p.type === "string" && p.format === "binary").map(([k]) => k);
  const json = props.filter(([, p]) => isObject(p) && p.type === "object").map(([k]) => k);
  if (files.length !== 1 || json.length !== 1) {
    throw new Error(`${source}: expected one binary and one object part, got files=[${files}] json=[${json}]`);
  }
  return { file: files[0]!, json: json[0]! };
}

/** Removes generator-irrelevant keys and turns HTML descriptions into plain text. */
function cleanSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(cleanSchema);
  if (!isObject(schema)) return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === "$$ref") continue;
    out[k] = k === "description" && typeof v === "string" ? cleanText(v) : cleanSchema(v);
  }
  return out;
}

/** Plain-text group description without the shared authentication boilerplate. */
function apiDescription(html: string): string {
  const text = cleanText(html).split(/Authentication\s*&\s*Authorization:/)[0]!.trim();
  return truncate(text, 500);
}

export function cleanText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/(p|li|ul|ol)>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const HEADER = "// GENERATED by scripts/gen-registry.ts from apireference/openapi/*.json. Do not edit.\n";

/** Renders the registry as files keyed by path relative to src/registry/. */
export function render(result: BuildResult): Map<string, string> {
  const files = new Map<string, string>();
  const loaders = result.entries
    .map((e) => `  ${JSON.stringify(e.key)}: () => import(${JSON.stringify(`./schemas/${e.key}.js`)}),`)
    .join("\n");
  files.set(
    "index.ts",
    `${HEADER}import type { RegistryEntry, ResourceSchemaDoc } from "../registry-types.js";\n\n` +
      `export const RESOURCES: readonly RegistryEntry[] = ${JSON.stringify(result.entries, null, 2)};\n\n` +
      `/** Lazy loaders for full schemas, used by describe_resource. */\n` +
      `export const SCHEMA_LOADERS: Record<string, () => Promise<{ default: ResourceSchemaDoc }>> = {\n${loaders}\n};\n`,
  );
  for (const [key, doc] of Object.entries(result.schemas)) {
    files.set(
      `schemas/${key}.ts`,
      `${HEADER}import type { ResourceSchemaDoc } from "../../registry-types.js";\n\n` +
        `const doc: ResourceSchemaDoc = ${JSON.stringify(doc, null, 2)};\n\nexport default doc;\n`,
    );
  }
  return files;
}

/** Renders the early-access overlay under early-access/, relative to src/registry/. */
export function renderOverlay(overlay: Overlay, fetchedAt: string): Map<string, string> {
  const files = new Map<string, string>();
  const loaders = overlay.entries
    .map((e) => `  ${JSON.stringify(e.key)}: () => import(${JSON.stringify(`./schemas/${e.key}.js`)}),`)
    .join("\n");
  files.set(
    "early-access/index.ts",
    `${HEADER}import type { RegistryEntry, ResourceSchemaDoc } from "../../registry-types.js";\n\n` +
      `/** Date of the early-access spec snapshot. */\n` +
      `export const EARLY_ACCESS_SPEC_DATE = ${JSON.stringify(fetchedAt)};\n\n` +
      `/** Early-access versions of resources that differ from stable (ops tagged earlyAccess). */\n` +
      `export const RESOURCES_EA: readonly RegistryEntry[] = ${JSON.stringify(overlay.entries, null, 2)};\n\n` +
      `/** Stable resources that early-access tenants do not have. */\n` +
      `export const REMOVED_EA: readonly string[] = ${JSON.stringify(overlay.removed)};\n\n` +
      `export const SCHEMA_LOADERS_EA: Record<string, () => Promise<{ default: ResourceSchemaDoc }>> = {\n${loaders}\n};\n`,
  );
  files.set("early-access/manifest.json", JSON.stringify(overlay.manifest, null, 1) + "\n");
  for (const [key, doc] of Object.entries(overlay.schemas)) {
    files.set(
      `early-access/schemas/${key}.ts`,
      `${HEADER}import type { ResourceSchemaDoc } from "../../../registry-types.js";\n\n` +
        `const doc: ResourceSchemaDoc = ${JSON.stringify(doc, null, 2)};\n\nexport default doc;\n`,
    );
  }
  return files;
}

function listExisting(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && !e.name.startsWith("."))
    .map((e) => relative(dir, join(e.parentPath, e.name)));
}

/** Returns the relative paths whose content differs from (or is missing in / extra on) disk. */
export function diffAgainstDisk(files: Map<string, string>, dir = REGISTRY_DIR): string[] {
  const stale: string[] = [];
  for (const [rel, content] of files) {
    const p = join(dir, rel);
    if (!existsSync(p) || readFileSync(p, "utf8") !== content) stale.push(rel);
  }
  for (const rel of listExisting(dir)) if (!files.has(rel)) stale.push(rel);
  return stale.sort(cmp);
}

/**
 * Loads one snapshot, or all of one channel merged into one. Early access uses each section's
 * early-access snapshot where there is one, and the stable snapshot otherwise (webex-admin).
 */
export function loadSpec(path?: string, channel: Channel = "stable"): SpecFile {
  if (path) return JSON.parse(readFileSync(path, "utf8")) as SpecFile;
  const stable = SECTIONS.filter((s) => channelOf(s) === "stable");
  return mergeSpecs(
    stable.map((s) => {
      const twin = channel === "early-access" && SECTIONS.find((e) => e.name === s.name && channelOf(e) === "early-access");
      const file = twin ? specFile(s.name, "early-access") : specFile(s.name);
      return withBasePath(JSON.parse(readFileSync(file, "utf8")) as SpecFile, s.basePath);
    }),
  );
}

export type EarlyAccessStatus = "new" | "changed" | "removed";

/** One manifest row: how an operation (or a whole resource, op "*") differs on early-access tenants. */
export interface ManifestRow {
  resource: string;
  op: string;
  status: EarlyAccessStatus;
  source: string;
}

export interface Overlay {
  /** Early-access versions of resources that differ from stable, or exist only there. */
  entries: RegistryEntry[];
  /** Stable resources early-access tenants do not have. */
  removed: string[];
  schemas: Record<string, ResourceSchemaDoc>;
  manifest: ManifestRow[];
}

const TEXT_KEYS = new Set(["description", "summary", "title", "example", "examples", "displayName"]);

/** JSON without prose: wording changes on the beta portal are not API changes. */
function shape(value: unknown): string {
  return JSON.stringify(value, (k, v) => (TEXT_KEYS.has(k) ? undefined : v));
}

const opKey = (o: RegistryOperation) => (o.name ? `${o.kind}:${o.name}` : o.kind);

/**
 * Compares the early-access registry with stable, ignoring prose. Ops of an early-access entry are
 * tagged `earlyAccess: "new"` (no stable op of that kind/name) or `"changed"` (path, params, body
 * or response schema differ); unchanged ops of a changed resource stay untagged.
 */
export function buildOverlay(stable: BuildResult, early: BuildResult): Overlay {
  const stableByKey = new Map(stable.entries.map((e) => [e.key, e]));
  const earlyKeys = new Set(early.entries.map((e) => e.key));
  const overlay: Overlay = { entries: [], removed: [], schemas: {}, manifest: [] };

  for (const entry of early.entries) {
    const base = stableByKey.get(entry.key);
    const doc = early.schemas[entry.key]!;
    const baseDoc = base ? stable.schemas[entry.key] : undefined;
    let differs = !base;
    const ops = entry.operations.map((op) => {
      const key = opKey(op);
      const before = base?.operations.find((o) => opKey(o) === key);
      let status: "new" | "changed" | undefined;
      if (!before) status = "new";
      else if (shape(op) !== shape(before) || shape(doc.operations[key]) !== shape(baseDoc?.operations[key])) status = "changed";
      if (!status) return op;
      differs = true;
      overlay.manifest.push({ resource: entry.key, op: key, status, source: op.source });
      return { ...op, earlyAccess: status };
    });
    for (const before of base?.operations ?? []) {
      if (!entry.operations.some((o) => opKey(o) === opKey(before))) {
        differs = true;
        overlay.manifest.push({ resource: entry.key, op: opKey(before), status: "removed", source: before.source });
      }
    }
    const { operations: _a, ...meta } = entry;
    const { operations: _b, ...baseMeta } = base ?? { operations: [] };
    if (base && shape(meta) !== shape(baseMeta)) differs = true;
    if (!differs) continue;
    overlay.entries.push({ ...entry, operations: ops });
    overlay.schemas[entry.key] = doc;
  }
  for (const e of stable.entries) {
    if (earlyKeys.has(e.key)) continue;
    overlay.removed.push(e.key);
    overlay.manifest.push({ resource: e.key, op: "*", status: "removed", source: "" });
  }
  overlay.manifest.sort((a, b) => cmp(a.resource, b.resource) || cmp(a.op, b.op));
  overlay.removed.sort(cmp);
  return overlay;
}

/** Compares two manifests: what graduated (or was withdrawn) and what is new since the last run. */
export function compareManifests(
  prev: ManifestRow[],
  next: ManifestRow[],
  stable: BuildResult,
): { graduated: ManifestRow[]; withdrawn: ManifestRow[]; added: ManifestRow[] } {
  const id = (r: ManifestRow) => `${r.resource} ${r.op} ${r.status}`;
  const nextIds = new Set(next.map(id));
  const prevIds = new Set(prev.map(id));
  const inStable = (r: ManifestRow) => stable.entries.some((e) => e.key === r.resource && e.operations.some((o) => opKey(o) === r.op));
  const gone = prev.filter((r) => !nextIds.has(id(r)) && r.status !== "removed");
  return {
    // Left the overlay and stable now has it: released to every tenant.
    graduated: gone.filter(inStable),
    // A new early-access op that neither channel has any more: the feature was withdrawn.
    withdrawn: gone.filter((r) => r.status === "new" && !inStable(r) && !next.some((n) => n.resource === r.resource && n.op === r.op)),
    added: next.filter((r) => !prevIds.has(id(r))),
  };
}

/** Prefixes every operation path (and key) with the section's basePath, e.g. /people → /v1/people. */
export function withBasePath(spec: SpecFile, basePath: string | undefined): SpecFile {
  if (!basePath) return spec;
  const operations: SpecFile["operations"] = {};
  for (const o of Object.values(spec.operations)) {
    const path = `${basePath}${o.operation.path}`;
    operations[`${o.operation.method} ${path}`] = { ...o, operation: { ...o.operation, path } };
  }
  return { ...spec, operations };
}

/** Merges snapshots; operation keys ("METHOD path") must be unique across them. */
export function mergeSpecs(specs: SpecFile[]): SpecFile {
  const merged: SpecFile = {
    _source: { url: "", fetchedAt: "", section: "", operationCount: 0 },
    apis: {},
    sharedResponses: {},
    operations: {},
  };
  for (const s of specs) {
    for (const key of Object.keys(s.operations)) {
      if (merged.operations[key]) throw new Error(`operation ${key} appears in more than one spec file`);
    }
    Object.assign(merged.apis, s.apis);
    Object.assign(merged.sharedResponses, s.sharedResponses);
    Object.assign(merged.operations, s.operations);
    merged._source.operationCount += s._source.operationCount;
  }
  return merged;
}

/** Builds both registries from the committed snapshots and renders every file of src/registry/. */
export function generate(): { result: BuildResult; overlay: Overlay; eaDate: string; files: Map<string, string> } {
  const result = buildRegistry(loadSpec());
  const overlay = buildOverlay(result, buildRegistry(loadSpec(undefined, "early-access")));
  const eaDate = (JSON.parse(readFileSync(specFile("configuration", "early-access"), "utf8")) as SpecFile)._source.fetchedAt;
  return { result, overlay, eaDate, files: new Map([...render(result), ...renderOverlay(overlay, eaDate)]) };
}

function main(): void {
  const check = process.argv.includes("--check");
  const allowWithdrawn = process.argv.includes("--allow-withdrawn");
  const { result, overlay, eaDate, files } = generate();
  const manifestPath = join(REGISTRY_DIR, "early-access", "manifest.json");
  const prevManifest = existsSync(manifestPath) ? (JSON.parse(readFileSync(manifestPath, "utf8")) as ManifestRow[]) : [];
  const changes = compareManifests(prevManifest, overlay.manifest, result);
  const stale = diffAgainstDisk(files);
  if (check) {
    if (stale.length) {
      console.error(`src/registry is out of date (${stale.length} file(s)): run npm run gen:registry`);
      process.exit(1);
    }
    console.log("src/registry is up to date");
    return;
  }
  if (changes.withdrawn.length && !allowWithdrawn) {
    console.error(
      `early-access operations withdrawn (in neither spec any more):\n  ${changes.withdrawn.map((r) => `${r.resource} ${r.op}`).join("\n  ")}` +
        "\ncheck the beta portal, then rerun with -- --allow-withdrawn to drop them",
    );
    process.exit(1);
  }
  for (const rel of listExisting(REGISTRY_DIR)) if (!files.has(rel)) rmSync(join(REGISTRY_DIR, rel));
  for (const [rel, content] of files) {
    const p = join(REGISTRY_DIR, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
  const opCount = result.entries.reduce((n, e) => n + e.operations.length, 0);
  console.log(
    `wrote ${files.size} files: ${result.entries.length} resources, ${opCount} operations` +
      `\n  skipped ${result.report.deprecatedSkipped} deprecated ops` +
      `\n  superseded by a newer version: ${result.report.superseded.length}` +
      `\n  excluded (never exposed): ${result.report.excluded.length ? result.report.excluded.join(", ") : "none"}` +
      (result.report.emptyResources.length ? `\n  resources with no live ops: ${result.report.emptyResources.join(", ")}` : ""),
  );
  const count = (status: EarlyAccessStatus) => overlay.manifest.filter((r) => r.status === status).length;
  const list = (rows: ManifestRow[]) => rows.map((r) => `${r.resource} ${r.op} (${r.status})`).join(", ") || "none";
  console.log(
    `early access (spec ${eaDate}): ${overlay.entries.length} resources differ; ` +
      `${count("new")} new, ${count("changed")} changed, ${count("removed")} removed operations` +
      `\n  graduated to stable since the last generation: ${list(changes.graduated)}` +
      `\n  new in early access since the last generation: ${list(changes.added)}` +
      (changes.withdrawn.length ? `\n  withdrawn (dropped): ${list(changes.withdrawn)}` : ""),
  );
}

if (import.meta.url === `file://${process.argv[1]}`) main();
