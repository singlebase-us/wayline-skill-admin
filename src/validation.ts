import { readFile } from "node:fs/promises";
import { TASK_GRAPH_VERSION_SCHEMA } from "./tool.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NODE_REF = /^n_[A-Z0-9]{6,61}$/;
const EDGE_REF = /^e_[A-Z0-9]{6,61}$/;
const MAX_INPUT_BYTES = 16 << 20;
export const deliveryRequestStatuses = ["planning", "developing", "completed"] as const;
export const organizationStatuses = ["active", "suspended", "archived"] as const;
export const executionStatuses = ["not_started", "designing", "implementing", "completed"] as const;
export const priorities = ["low", "medium", "high", "urgent"] as const;
export const servicePointEntryKinds = ["grant", "adjustment", "task_deduction"] as const;
export const serviceRateTypes = ["workday", "weekend"] as const;
const MAX_SERVICE_POINTS = 2_147_483_647;

export function required(name: string, value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`--${name} is required`);
  return value;
}
export function requiredUUID(name: string, value: unknown): string {
  const result = required(name, value);
  if (!UUID.test(result)) throw new Error(`--${name} must be a UUID`);
  return result;
}
export function optionalUUID(name: string, value: unknown): string | undefined {
  if (value == null || value === "") return undefined;
  return requiredUUID(name, value);
}
export function requiredNodeRef(value: unknown): string {
  const result = required("node-ref", value);
  if (!NODE_REF.test(result)) throw new Error("--node-ref must match ^n_[A-Z0-9]{6,61}$");
  return result;
}
export function enumValue(name: string, value: unknown, allowed: readonly string[]): string {
  const result = required(name, value);
  if (!allowed.includes(result)) throw new Error(`--${name} must be one of: ${allowed.join(", ")}`);
  return result;
}
export function nonNegativeInteger(name: string, value: unknown): number {
  const result = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(result) || result < 0) throw new Error(`--${name} must be a non-negative integer`);
  return result;
}
/** Service point amounts are whole minutes; adjustments may be negative but never zero. */
export function servicePoints(name: string, value: unknown, allowNegative: boolean): number {
  const text = required(name, value).trim();
  const result = /^-?\d+$/.test(text) ? Number(text) : Number.NaN;
  const minimum = allowNegative ? -MAX_SERVICE_POINTS : 1;
  if (!Number.isSafeInteger(result) || result === 0 || result < minimum || result > MAX_SERVICE_POINTS) {
    throw new Error(allowNegative
      ? `--${name} must be a non-zero integer between -${MAX_SERVICE_POINTS} and ${MAX_SERVICE_POINTS}`
      : `--${name} must be a positive integer up to ${MAX_SERVICE_POINTS}`);
  }
  return result;
}
export function pageQuery(options: { limit?: unknown; cursor?: unknown }): URLSearchParams {
  const limit = options.limit == null ? 20 : Number(options.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("--limit must be between 1 and 100");
  const query = new URLSearchParams({ limit: String(limit) });
  if (typeof options.cursor === "string" && options.cursor) query.set("cursor", options.cursor);
  return query;
}
export async function readJSONObject(path: unknown): Promise<Record<string, unknown>> {
  const input = required("input", path);
  const contents = input === "-" ? await readStdin() : await readFile(input);
  if (contents.byteLength > MAX_INPUT_BYTES) throw new Error("--input exceeds 16 MiB");
  let value: unknown;
  try { value = JSON.parse(contents.toString("utf8")); } catch { throw new Error("--input must contain exactly one JSON object"); }
  if (!isObject(value)) throw new Error("--input must contain one JSON object");
  return value;
}
export async function readTaskGraphVersion(path: unknown): Promise<Record<string, unknown>> {
  const payload = await readJSONObject(path);
  onlyFields(payload, ["schema_version", "graph"], "--input");
  if (payload.schema_version !== TASK_GRAPH_VERSION_SCHEMA) throw new Error(`--input schema_version must be ${JSON.stringify(TASK_GRAPH_VERSION_SCHEMA)}`);
  if (!isObject(payload.graph)) throw new Error("--input graph must contain nodes and edges arrays");
  onlyFields(payload.graph, ["nodes", "edges"], "--input graph");
  if (!Array.isArray(payload.graph.nodes)) throw new Error("--input graph.nodes must be an array");
  if (!Array.isArray(payload.graph.edges)) throw new Error("--input graph.edges must be an array");
  if (payload.graph.nodes.length > 2_000 || payload.graph.edges.length > 10_000) throw new Error("--input task graph exceeds node or edge limits");
  const nodeRefs = new Set<string>();
  payload.graph.nodes.forEach((node, index) => {
    const ref = validateNode(node, index);
    if (nodeRefs.has(ref)) throw new Error(`--input graph.nodes[${index}]: duplicate ref ${JSON.stringify(ref)}`);
    nodeRefs.add(ref);
  });
  const edgeRefs = new Set<string>();
  payload.graph.edges.forEach((edge, index) => {
    const ref = validateEdge(edge, index);
    if (edgeRefs.has(ref)) throw new Error(`--input graph.edges[${index}]: duplicate ref ${JSON.stringify(ref)}`);
    edgeRefs.add(ref);
  });
  return payload;
}
export function validateExecutionPatch(body: Record<string, unknown>): Record<string, unknown> {
  const allowed = new Set(["status", "priority", "planned_start_at", "assignee_developer_profile_ids"]);
  for (const field of Object.keys(body)) if (!allowed.has(field)) throw new Error(`unknown field ${JSON.stringify(field)}`);
  if (!Object.keys(body).length) throw new Error("--input must contain at least one execution field");
  if ("status" in body) enumValue("input status", body.status, executionStatuses);
  if ("priority" in body) enumValue("input priority", body.priority, priorities);
  if (body.planned_start_at !== undefined && body.planned_start_at !== null) {
    if (typeof body.planned_start_at !== "string" || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(body.planned_start_at) || Number.isNaN(Date.parse(body.planned_start_at))) {
      throw new Error("--input planned_start_at must be an RFC3339 string with offset or null");
    }
  }
  if ("assignee_developer_profile_ids" in body) {
    const values = body.assignee_developer_profile_ids;
    if (!Array.isArray(values)) throw new Error("--input assignee_developer_profile_ids must be an array");
    if (values.length > 20) throw new Error("--input assignee_developer_profile_ids must contain at most 20 IDs");
    if (values.some((value) => typeof value !== "string" || !UUID.test(value))) throw new Error("--input assignee_developer_profile_ids must contain UUIDs");
    if (new Set(values).size !== values.length) throw new Error("--input assignee_developer_profile_ids must not contain duplicates");
  }
  return body;
}

function validateNode(value: unknown, index: number): string {
  const prefix = `--input graph.nodes[${index}]`;
  if (!isObject(value)) throw new Error(`${prefix}: must be an object`);
  onlyFields(value, ["ref", "type", "attributes"], prefix);
  if (typeof value.ref !== "string" || !NODE_REF.test(value.ref)) throw new Error(`${prefix}: ref must match ^n_[A-Z0-9]{6,61}$`);
  if (value.type !== "task" && value.type !== "summary") throw new Error(`${prefix}: type must be "task" or "summary"`);
  if (!isObject(value.attributes)) throw new Error(`${prefix}: attributes must be an object`);
  if (value.type === "summary") {
    onlyFields(value.attributes, ["title"], `${prefix} attributes`);
    boundedString(value.attributes.title, 255, `${prefix} attributes.title`);
  } else {
    onlyFields(value.attributes, ["title", "description", "estimated_minutes", "estimate_source"], `${prefix} attributes`);
    boundedString(value.attributes.title, 255, `${prefix} attributes.title`);
    boundedString(value.attributes.description, 20_000, `${prefix} attributes.description`);
    const minutes = value.attributes.estimated_minutes;
    if (minutes !== null && (!Number.isInteger(minutes) || (minutes as number) < 0 || (minutes as number) > 2_147_483_647)) throw new Error(`${prefix}: attributes.estimated_minutes must be null or an integer between 0 and 2147483647`);
    if (value.attributes.estimate_source !== null && value.attributes.estimate_source !== "manual" && value.attributes.estimate_source !== "ai") throw new Error(`${prefix}: attributes.estimate_source must be null or one of: manual, ai`);
  }
  return value.ref;
}
function validateEdge(value: unknown, index: number): string {
  const prefix = `--input graph.edges[${index}]`;
  if (!isObject(value)) throw new Error(`${prefix}: must be an object`);
  onlyFields(value, ["ref", "source", "target"], prefix);
  if (typeof value.ref !== "string" || !EDGE_REF.test(value.ref)) throw new Error(`${prefix}: ref must match ^e_[A-Z0-9]{6,61}$`);
  for (const field of ["source", "target"] as const) if (typeof value[field] !== "string" || !NODE_REF.test(value[field])) throw new Error(`${prefix}: ${field} must match ^n_[A-Z0-9]{6,61}$`);
  return value.ref;
}
function onlyFields(value: Record<string, unknown>, fields: string[], prefix: string): void {
  for (const field of fields) if (!(field in value)) throw new Error(`${prefix}: missing required field ${JSON.stringify(field)}`);
  const allowed = new Set(fields);
  for (const field of Object.keys(value)) if (!allowed.has(field)) throw new Error(`${prefix}: unknown field ${JSON.stringify(field)}`);
}
function boundedString(value: unknown, maximum: number, prefix: string): void {
  if (typeof value !== "string") throw new Error(`${prefix} must be a string`);
  if ([...value].length > maximum) throw new Error(`${prefix} must contain at most ${maximum} characters`);
}
function isObject(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
async function readStdin(): Promise<Buffer> {
  const chunks: Buffer[] = []; let total = 0;
  for await (const chunk of process.stdin) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); total += value.length;
    if (total > MAX_INPUT_BYTES) throw new Error("--input exceeds 16 MiB"); chunks.push(value);
  }
  return Buffer.concat(chunks);
}
