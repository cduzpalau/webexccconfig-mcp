/**
 * Picks the registry for the tenant's channel. Stable tenants get the stable registry. Early-access
 * tenants (config early_access: true) get stable with the generated early-access overlay applied:
 * resources that differ there are replaced by their early-access versions (ops tagged
 * earlyAccess), resources early-access tenants lack are dropped, and early-access-only ones added.
 */
import { EARLY_ACCESS_SPEC_DATE, REMOVED_EA, RESOURCES_EA, SCHEMA_LOADERS_EA } from "./registry/early-access/index.js";
import { RESOURCES, SCHEMA_LOADERS } from "./registry/index.js";
import type { RegistryEntry, ResourceSchemaDoc } from "./registry-types.js";

export type SchemaLoaders = Record<string, () => Promise<{ default: ResourceSchemaDoc }>>;

export interface SelectedRegistry {
  entries: readonly RegistryEntry[];
  schemas: SchemaLoaders;
  /** Early-access spec date, when the early-access registry is in use. */
  earlyAccessSpecDate?: string;
}

export function registryFor(earlyAccess: boolean): SelectedRegistry {
  if (!earlyAccess) return { entries: RESOURCES, schemas: SCHEMA_LOADERS };
  const replaced = new Map(RESOURCES_EA.map((e) => [e.key, e]));
  const removed = new Set(REMOVED_EA);
  const entries = RESOURCES.filter((e) => !removed.has(e.key)).map((e) => replaced.get(e.key) ?? e);
  for (const e of RESOURCES_EA) if (!RESOURCES.some((s) => s.key === e.key)) entries.push(e);
  entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { entries, schemas: { ...SCHEMA_LOADERS, ...SCHEMA_LOADERS_EA }, earlyAccessSpecDate: EARLY_ACCESS_SPEC_DATE };
}
