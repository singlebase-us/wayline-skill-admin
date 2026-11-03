import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { AdminAuth } from "../src/auth.js";
import { ADMIN_TOOLS, createProgram } from "../src/commands.js";
import { CredentialStore } from "../src/credentials.js";
import { ApiError, ToolError } from "../src/errors.js";
import { HttpClient, ToolRequest } from "../src/http.js";
import { readTaskGraphVersion, validateExecutionPatch } from "../src/validation.js";

const REQUEST = "20000000-0000-4000-8000-000000000001";
const PROFILE = "30000000-0000-4000-8000-000000000001";
const VERSION = "40000000-0000-4000-8000-000000000001";

test("local argument validation errors stay human-readable", () => {
  const result = spawnSync(process.execPath, [
    "--import",
    "tsx",
    fileURLToPath(new URL("../src/index.ts", import.meta.url)),
    "organization",
    "get",
  ], { encoding: "utf8" });

  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "error: --organization-id is required\n");
});

test("API failures remain structured tool errors", async () => {
  const runtime = fakeRuntime(async () => {
    throw new ApiError(503, "temporarily_unavailable", "try again later", "/organizations", undefined, "server-id");
  });

  await assert.rejects(
    () => createProgram(runtime).parseAsync([
      "node", "wayline-cli-admin", "organization", "get", "--organization-id", REQUEST,
    ]),
    (error) => {
      assert.ok(error instanceof ToolError);
      assert.equal(error.requestId, "server-id");
      assert.deepEqual(error.body, {
        code: "temporarily_unavailable",
        message: "try again later",
        retryable: true,
        details: { path: "/organizations" },
      });
      return true;
    },
  );
});

test("Admin help is hierarchical", () => {
  const output: string[] = [];
  const program = createProgram(fakeRuntime());
  program.configureOutput({ writeOut: (value) => output.push(value), writeErr: (value) => output.push(value) });
  program.exitOverride();
  assert.throws(() => program.parse(["node", "wayline-cli-admin", "--help"]));
  const help = output.join("");
  assert.match(help, /Wayline Admin Agent CLI/);
  assert.match(help, /task-execution/);
  assert.doesNotMatch(help, /task-group/);
});

test("all advertised Admin tools have registered commands", () => {
  const program = createProgram(fakeRuntime());
  for (const tool of ADMIN_TOOLS) {
    if (tool === "capabilities") continue;
    const [group, action] = tool.split(" ");
    const groupCommand = program.commands.find((command) => command.name() === group);
    assert.ok(groupCommand, group);
    assert.ok(groupCommand.commands.some((command) => command.name() === action), tool);
  }
});

test("node comment creation attributes the Developer Profile", async () => {
  let captured: ToolRequest | undefined;
  const runtime = fakeRuntime(async (request) => { captured = request; return { data: { id: "comment" }, requestId: "server-id" }; });
  await captureStdout(() => createProgram(runtime).parseAsync([
    "node", "wayline-cli-admin", "node-comment", "create",
    "--delivery-request-id", REQUEST, "--node-ref", "n_TASK001",
    "--developer-profile-id", PROFILE, "--content", "done",
  ]));
  assert.equal(captured?.path, `/hub/api/v1/admin/delivery-requests/${REQUEST}/task-graph/nodes/n_TASK001/comments`);
  assert.deepEqual(captured?.body, { developer_profile_id: PROFILE, content: "done" });
});

const ORGANIZATION = "10000000-0000-4000-8000-000000000001";

test("service point reads map to the Admin API", async () => {
  const requests: ToolRequest[] = [];
  const runtime = fakeRuntime(async (request) => { requests.push(request); return { data: {}, requestId: "server-id" }; });
  const run = (...args: string[]) => captureStdout(() => createProgram(runtime).parseAsync(["node", "wayline-cli-admin", "service-point", ...args]));
  await run("account", "--organization-id", ORGANIZATION);
  await run("entries", "--organization-id", ORGANIZATION, "--kind", "task_deduction", "--limit", "5");
  await run("usage", "--delivery-request-id", REQUEST);
  await run("deductions", "--delivery-request-id", REQUEST);
  await run("deductions", "--delivery-request-id", REQUEST, "--node-ref", "n_TASK001");

  assert.ok(requests.every((request) => request.method === "GET"));
  assert.deepEqual(requests.map((request) => request.path), [
    `/hub/api/v1/admin/organizations/${ORGANIZATION}/service-point-account`,
    `/hub/api/v1/admin/organizations/${ORGANIZATION}/service-point-entries`,
    `/hub/api/v1/admin/delivery-requests/${REQUEST}/service-point-usage`,
    `/hub/api/v1/admin/delivery-requests/${REQUEST}/deductions`,
    `/hub/api/v1/admin/delivery-requests/${REQUEST}/task-graph/nodes/n_TASK001/deductions`,
  ]);
  assert.equal(requests[1].query?.get("kind"), "task_deduction");
  assert.equal(requests[1].query?.get("limit"), "5");
});

test("service point writes send the lock version and never a multiplier", async () => {
  const requests: ToolRequest[] = [];
  const runtime = fakeRuntime(async (request) => { requests.push(request); return { data: {}, requestId: "server-id" }; });
  const run = (...args: string[]) => captureStdout(() => createProgram(runtime).parseAsync(["node", "wayline-cli-admin", "service-point", ...args]));
  await run("grant", "--organization-id", ORGANIZATION, "--points", "1800", "--note", " Week 45 ", "--expected-lock-version", "0");
  await run("adjust", "--organization-id", ORGANIZATION, "--points", "-120", "--note", "Over-granted", "--expected-lock-version", "1");
  await run(
    "deduct", "--delivery-request-id", REQUEST, "--node-ref", "n_TASK001",
    "--work-minutes", "60", "--rate-type", "weekend", "--expected-lock-version", "2",
  );

  assert.ok(requests.every((request) => request.method === "POST"));
  assert.equal(requests[0].path, `/hub/api/v1/admin/organizations/${ORGANIZATION}/service-point-entries`);
  assert.deepEqual(requests[0].body, { kind: "grant", points: 1800, note: "Week 45", expected_lock_version: 0 });
  assert.deepEqual(requests[1].body, { kind: "adjustment", points: -120, note: "Over-granted", expected_lock_version: 1 });
  assert.equal(requests[2].path, `/hub/api/v1/admin/delivery-requests/${REQUEST}/task-graph/nodes/n_TASK001/deductions`);
  assert.deepEqual(requests[2].body, { work_minutes: 60, rate_type: "weekend", expected_lock_version: 2 });
});

test("service point writes reject invalid amounts before calling the Hub", async () => {
  let called = false;
  const runtime = fakeRuntime(async () => { called = true; return { data: {}, requestId: "id" }; });
  const cases: Array<[string[], RegExp]> = [
    [["grant", "--organization-id", ORGANIZATION, "--points", "-5", "--note", "x", "--expected-lock-version", "0"], /--points must be a positive integer/],
    [["adjust", "--organization-id", ORGANIZATION, "--points", "0", "--note", "x", "--expected-lock-version", "0"], /--points must be a non-zero integer/],
    [["grant", "--organization-id", ORGANIZATION, "--points", "60", "--expected-lock-version", "0"], /--note is required/],
    [["deduct", "--delivery-request-id", REQUEST, "--node-ref", "n_TASK001", "--work-minutes", "1.5", "--rate-type", "workday", "--expected-lock-version", "0"], /--work-minutes must be a positive integer/],
    [["deduct", "--delivery-request-id", REQUEST, "--node-ref", "n_TASK001", "--work-minutes", "60", "--rate-type", "holiday", "--expected-lock-version", "0"], /--rate-type must be one of: workday, weekend/],
  ];
  for (const [args, message] of cases) {
    await assert.rejects(() => createProgram(runtime).parseAsync(["node", "wayline-cli-admin", "service-point", ...args]), message);
  }
  assert.equal(called, false);
});

test("version restore submits a historical version source to the Admin offline entry", async () => {
  let captured: ToolRequest | undefined;
  const runtime = fakeRuntime(async (request) => { captured = request; return { data: { id: VERSION }, requestId: "server-id" }; });
  await captureStdout(() => createProgram(runtime).parseAsync([
    "node", "wayline-cli-admin", "version", "restore", "--delivery-request-id", REQUEST,
    "--version-id", VERSION, "--expected-current-version-id", PROFILE,
  ]));
  assert.equal(captured?.path, `/hub/api/v1/admin/delivery-requests/${REQUEST}/version-submissions`);
  assert.deepEqual(captured?.body, { expected_current_version_id: PROFILE, source: { type: "version", version_id: VERSION } });
});

test("task execution reads accept an optional version projection", async () => {
  const requests: ToolRequest[] = [];
  const runtime = fakeRuntime(async (request) => {
    requests.push(request);
    return { data: { nodes: [] }, requestId: "server-id" };
  });
  await captureStdout(() => createProgram(runtime).parseAsync([
    "node", "wayline-cli-admin", "task-execution", "get", "--delivery-request-id", REQUEST,
  ]));
  await captureStdout(() => createProgram(runtime).parseAsync([
    "node", "wayline-cli-admin", "task-execution", "get", "--delivery-request-id", REQUEST,
    "--version-id", VERSION,
  ]));
  assert.equal(requests[0].path, `/hub/api/v1/admin/delivery-requests/${REQUEST}/task-execution`);
  assert.equal(requests[0].query?.get("version_id"), null);
  assert.equal(requests[1].query?.get("version_id"), VERSION);
});

test("Admin credentials use a separate private file", async () => {
  const root = await mkdtemp(join(tmpdir(), "wayline-admin-test-"));
  const store = new CredentialStore(root);
  await store.set("https://api.example", { refresh_token: "refresh" });
  const [name] = await (await import("node:fs/promises")).readdir(join(root, "credentials"));
  assert.match(name, /^admin-[0-9a-f]{16}\.json$/);
  assert.equal((await stat(join(root, "credentials", name))).mode & 0o777, 0o600);
  assert.doesNotMatch(await readFile(join(root, "credentials", name), "utf8"), /api\.example/);
});

test("Admin access refresh runs after one third of access lifetime", async () => {
  const root = await mkdtemp(join(tmpdir(), "wayline-admin-refresh-"));
  const store = new CredentialStore(root);
  const now = new Date("2026-10-22T00:06:00.000Z");
  await store.set("https://api.example", {
    refresh_token: "refresh", access_token: "old-access",
    access_obtained_at: "2026-10-22T00:00:00.000Z", access_expires_at: "2026-10-22T00:15:00.000Z",
    refresh_expires_at: "2026-11-22T00:00:00.000Z",
  });
  const client = { request: async () => ({ access_token: "new-access", token_type: "Bearer", expires_in: 900 }) } as unknown as HttpClient;
  const auth = new AdminAuth(client, "https://api.example", store, () => now, async () => "password");
  const access = await auth.accessForOperation(true);
  assert.equal(access.credential.access_token, "old-access");
  await access.refresh;
  assert.equal((await store.get("https://api.example")).access_token, "new-access");
});

test("Admin credential refresh lock serializes concurrent processes", async () => {
  const root = await mkdtemp(join(tmpdir(), "wayline-admin-lock-"));
  const store = new CredentialStore(root);
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const order: string[] = [];
  const first = store.withLock("https://api.example", async () => { order.push("first-enter"); await blocked; order.push("first-exit"); });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = store.withLock("https://api.example", async () => { order.push("second-enter"); });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(order, ["first-enter"]);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["first-enter", "first-exit", "second-enter"]);
});

test("execution patch rejects duplicate Developer Profiles", () => {
  assert.throws(() => validateExecutionPatch({ assignee_developer_profile_ids: [PROFILE, PROFILE] }), /duplicates/);
});

test("version check and submit report graph findings without blocking submission", async () => {
  const root = await mkdtemp(join(tmpdir(), "wayline-admin-check-test-"));
  const input = join(root, "version.json");
  await writeFile(input, JSON.stringify(shortcutGraph()));
  const checked = JSON.parse(await captureStdout(() => createProgram(fakeRuntime(async () => assert.fail("check must stay local"))).parseAsync([
    "node", "wayline-cli-admin", "version", "check", "--input", input,
  ])));
  assert.equal(checked.data.publishable, true);
  assert.deepEqual(checked.data.warnings.map((finding: { refs: string[] }) => finding.refs), [["e_SHORTCUT"]]);
  let submitted = false;
  const output = JSON.parse(await captureStdout(() => createProgram(fakeRuntime(async () => { submitted = true; return { data: { id: VERSION }, requestId: "server-id" }; })).parseAsync([
    "node", "wayline-cli-admin", "version", "submit", "--delivery-request-id", REQUEST,
    "--expected-current-version-id", VERSION, "--input", input,
  ])));
  assert.equal(submitted, true);
  assert.match(output.meta.warnings[0], /^redundant_edge: edge e_SHORTCUT links n_STAGE001 directly to the summary/);
});

test("version get --output writes an editable payload file and keeps it out of stdout", async () => {
  const file = join(await mkdtemp(join(tmpdir(), "wayline-admin-get-test-")), "version.json");
  const payload = shortcutGraph();
  const output = JSON.parse(await captureStdout(() => createProgram(fakeRuntime(async () => ({
    data: { id: VERSION, version_payload: payload }, requestId: "server-id",
  }))).parseAsync([
    "node", "wayline-cli-admin", "version", "get", "--delivery-request-id", REQUEST, "--version-id", VERSION, "--output", file,
  ])));
  assert.deepEqual(output.data, { id: VERSION, payload_file: file });
  assert.deepEqual(await readTaskGraphVersion(file), payload);
});

function shortcutGraph() {
  const task = (ref: string) => ({ ref, type: "task", attributes: { title: ref, description: "D", estimated_minutes: 60, estimate_source: "ai" } });
  return {
    schema_version: "task-graph-version/v1",
    graph: {
      nodes: [task("n_STAGE001"), task("n_STAGE002"), { ref: "n_SUMMARY1", type: "summary", attributes: { title: "Goal" } }],
      edges: [
        { ref: "e_STAGE001", source: "n_STAGE001", target: "n_STAGE002" },
        { ref: "e_STAGE002", source: "n_STAGE002", target: "n_SUMMARY1" },
        { ref: "e_SHORTCUT", source: "n_STAGE001", target: "n_SUMMARY1" },
      ],
    },
  };
}

function fakeRuntime(callTool: (request: ToolRequest) => Promise<{ data: unknown; requestId: string }> = async () => ({ data: {}, requestId: "id" })) {
  return {
    client: { callTool } as unknown as HttpClient,
    auth: { accessForOperation: async () => ({ credential: { refresh_token: "r", access_token: "a" }, refresh: Promise.resolve() }) } as unknown as AdminAuth,
  };
}
async function captureStdout(operation: () => Promise<unknown>): Promise<string> {
  const original = process.stdout.write.bind(process.stdout); let value = "";
  process.stdout.write = ((chunk: string | Uint8Array) => { value += chunk.toString(); return true; }) as typeof process.stdout.write;
  try { await operation(); } finally { process.stdout.write = original; }
  return value.trim();
}
