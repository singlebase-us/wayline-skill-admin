import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { Command } from "commander";
import { AdminAuth } from "./auth.js";
import { buildInfo } from "./build.js";
import { checkTaskGraph } from "./graph-check.js";
import { HttpClient } from "./http.js";
import { TASK_GRAPH_VERSION_SCHEMA, ToolInvocation } from "./tool.js";
import {
  deliveryRequestStatuses,
  enumValue,
  nonNegativeInteger,
  optionalUUID,
  organizationStatuses,
  pageQuery,
  readJSONObject,
  readTaskGraphVersion,
  required,
  requiredNodeRef,
  requiredUUID,
  validateExecutionPatch,
  servicePointEntryKinds,
  serviceRateTypes,
  servicePoints,
} from "./validation.js";

const PREFIX = "/hub/api/v1/admin";
export const ADMIN_TOOLS = [
  "capabilities",
  "organization list", "organization get",
  "delivery-request list", "delivery-request get", "delivery-request context",
  "delivery-request update-content", "delivery-request set-status",
  "developer-profile list", "developer-profile get",
  "version list", "version get", "version diff", "version check", "version submit", "version restore",
  "change list", "change get", "change submit", "change approve",
  "change request-changes", "change replace-candidate", "change withdraw",
  "task-graph get", "task-execution get", "task-execution update",
  "node-comment list", "node-comment create",
  "service-point account", "service-point entries", "service-point usage", "service-point deductions",
  "service-point grant", "service-point adjust", "service-point deduct",
] as const;

type Options = Record<string, unknown>;
export interface Runtime { client: HttpClient; auth: AdminAuth }

export function createProgram(runtime: Runtime): Command {
  const program = new Command();
  program.name("wayline-cli-admin").version(buildInfo.version)
    .description("Wayline Admin Agent CLI — authenticate as an Admin User and operate delivery workflows and execution state")
    .showHelpAfterError().configureHelp({ helpWidth: 100 });
  registerAuth(program, runtime.auth);
  program.command("capabilities").description("Show the CLI version, API base URL, schemas, and supported Admin Agent tools")
    .action(toolAction(runtime, async (_options, invocation) => invocation.localSuccess({
      binary: "wayline-cli-admin", version: buildInfo.version, api_base_url: buildInfo.apiURL,
      result_schema: "wayline-cli-result/v1", task_graph_schema: TASK_GRAPH_VERSION_SCHEMA, tools: ADMIN_TOOLS,
    })));
  registerOrganization(program, runtime);
  registerDeliveryRequest(program, runtime);
  registerDeveloperProfile(program, runtime);
  registerVersion(program, runtime);
  registerChange(program, runtime);
  registerTaskGraph(program, runtime);
  registerTaskExecution(program, runtime);
  registerNodeComment(program, runtime);
  registerServicePoint(program, runtime);
  return program;
}

function registerAuth(program: Command, auth: AdminAuth): void {
  const group = program.command("auth").description("Authenticate and manage the local Admin CLI session");
  group.command("login").description("Authenticate as an Admin User")
    .option("--email <email>", "Admin User email (required)")
    .action(async (options: { email?: string }) => {
      const credential = await auth.login(required("email", options.email));
      process.stdout.write(`Authenticated as Admin User ${credential.username} <${credential.email}>.\n`);
    });
  group.command("status").description("Show the current Admin authentication status").action(async () => {
    const credential = await auth.status();
    process.stdout.write(`Authenticated as Admin User ${credential.username} <${credential.email}>. Refresh token expires at ${credential.refresh_expires_at}.\n`);
  });
  group.command("logout").description("Revoke the current Admin session and remove local credentials").action(async () => {
    const result = await auth.logout();
    process.stdout.write(result === "already" ? "Already logged out.\n" : result === "removed"
      ? "Session was already expired or revoked; local credentials removed.\n" : "Logged out.\n");
  });
}

function registerOrganization(program: Command, runtime: Runtime): void {
  const group = program.command("organization").description("Read organizations from the Admin view");
  withPage(group.command("list").description("List organizations"))
    .option("--status <status>", "Filter: active / suspended / archived")
    .option("--owner-hub-user-id <uuid>", "Filter by owner Hub User UUID")
    .action(toolAction(runtime, async (options, invocation) => {
      const query = pageQuery(options);
      if (options.status != null) query.set("status", enumValue("status", options.status, organizationStatuses));
      const owner = optionalUUID("owner-hub-user-id", options.ownerHubUserId);
      if (owner) query.set("owner_hub_user_id", owner);
      await invocation.call({ method: "GET", path: `${PREFIX}/organizations`, query });
    }));
  group.command("get").description("Get one organization")
    .option("--organization-id <uuid>", "Organization UUID (required)")
    .action(toolAction(runtime, async (options, invocation) => invocation.call({
      method: "GET", path: `${PREFIX}/organizations/${segment(requiredUUID("organization-id", options.organizationId))}`,
    })));
}

function registerDeliveryRequest(program: Command, runtime: Runtime): void {
  const group = program.command("delivery-request").description("Read and manage delivery requests from the Admin view");
  withPage(group.command("list").description("List delivery requests"))
    .option("--delivery-request-id <uuid>", "Filter by delivery request UUID")
    .option("--organization-id <uuid>", "Filter by organization UUID")
    .option("--user-id <uuid>", "Filter by Hub User UUID")
    .option("--task-group-id <uuid>", "Filter by task group UUID")
    .option("--status <status>", "Filter: planning / developing / completed")
    .action(toolAction(runtime, async (options, invocation) => {
      const query = pageQuery(options);
      for (const [flag, key, value] of [
        ["delivery-request-id", "id", options.deliveryRequestId],
        ["organization-id", "organization_id", options.organizationId],
        ["user-id", "user_id", options.userId],
        ["task-group-id", "task_group_id", options.taskGroupId],
      ] as const) {
        const validated = optionalUUID(flag, value);
        if (validated) query.set(key, validated);
      }
      if (options.status != null) query.set("status", enumValue("status", options.status, deliveryRequestStatuses));
      await invocation.call({ method: "GET", path: `${PREFIX}/delivery-requests`, query });
    }));
  requestOption(group.command("get").description("Get one delivery request"))
    .action(toolAction(runtime, async (options, invocation) => invocation.call({ method: "GET", path: requestPath(options) })));
  requestOption(group.command("context").description("Get the consistent Admin Agent analysis context for one delivery request"))
    .action(toolAction(runtime, async (options, invocation) => invocation.call({ method: "GET", path: `${requestPath(options)}/context` })));
  requestOption(group.command("update-content").description("Update a delivery request title or description with optimistic concurrency"))
    .option("--expected-lock-version <n>", "Expected delivery request lock version (required)")
    .option("--title <text>", "New title").option("--description <text>", "New description")
    .action(toolAction(runtime, async (options, invocation) => {
      if (options.title == null && options.description == null) throw new Error("--title or --description is required");
      const body: Record<string, unknown> = { expected_lock_version: nonNegativeInteger("expected-lock-version", options.expectedLockVersion) };
      if (options.title != null) body.title = required("title", options.title).trim();
      if (options.description != null) body.description = options.description;
      await invocation.call({ method: "PATCH", path: `${requestPath(options)}/content`, body });
    }));
  requestOption(group.command("set-status").description("Set delivery request status with optimistic concurrency"))
    .option("--expected-lock-version <n>", "Expected delivery request lock version (required)")
    .option("--status <status>", "New status: planning / developing / completed (required)")
    .action(toolAction(runtime, async (options, invocation) => invocation.call({
      method: "PATCH", path: requestPath(options), body: {
        status: enumValue("status", options.status, deliveryRequestStatuses),
        expected_lock_version: nonNegativeInteger("expected-lock-version", options.expectedLockVersion),
      },
    })));
}

function registerDeveloperProfile(program: Command, runtime: Runtime): void {
  const group = program.command("developer-profile").description("Read developer profiles");
  withPage(group.command("list").description("List developer profiles"))
    .option("--query <text>", "Search by name")
    .action(toolAction(runtime, async (options, invocation) => {
      const query = pageQuery(options);
      if (typeof options.query === "string" && options.query.trim()) query.set("q", options.query.trim());
      await invocation.call({ method: "GET", path: `${PREFIX}/developer-profiles`, query });
    }));
  group.command("get").description("Get one developer profile")
    .option("--developer-profile-id <uuid>", "Developer profile UUID (required)")
    .action(toolAction(runtime, async (options, invocation) => invocation.call({
      method: "GET", path: `${PREFIX}/developer-profiles/${segment(requiredUUID("developer-profile-id", options.developerProfileId))}`,
    })));
}

function registerVersion(program: Command, runtime: Runtime): void {
  const group = program.command("version").description("Read, compare, submit, and restore immutable task graph versions")
    .action(() => { process.stdout.write(`wayline-cli-admin ${buildInfo.version}\n`); });
  withPage(requestOption(group.command("list").description("List versions")))
    .action(toolAction(runtime, async (options, invocation) => invocation.call({ method: "GET", path: `${requestPath(options)}/versions`, query: pageQuery(options) })));
  requestOption(group.command("get").description("Get one version"))
    .option("--version-id <uuid>", "Version UUID (required)")
    .option("--output <file>", "Write version_payload to this file as editable task-graph-version/v1 JSON and omit it from stdout")
    .action(toolAction(runtime, async (options, invocation) => {
      const output = options.output == null ? undefined : required("output", options.output);
      await invocation.call({ method: "GET", path: `${requestPath(options)}/versions/${segment(requiredUUID("version-id", options.versionId))}` },
        output === undefined ? undefined : async (data) => {
          const { version_payload: payload, ...version } = data as Record<string, unknown>;
          await writeFile(output, `${JSON.stringify(payload, null, 2)}\n`);
          return { ...version, payload_file: output };
        });
    }));
  requestOption(group.command("diff").description("Compare two versions"))
    .option("--before-version-id <uuid>", "Baseline version UUID (required)")
    .option("--after-version-id <uuid>", "Target version UUID (required)")
    .action(toolAction(runtime, async (options, invocation) => invocation.call({
      method: "GET", path: `${requestPath(options)}/version-diff`, query: new URLSearchParams({
        before: requiredUUID("before-version-id", options.beforeVersionId), after: requiredUUID("after-version-id", options.afterVersionId),
      }),
    })));
  group.command("check").description("Check a task-graph-version/v1 file locally against the publication and edge authoring rules")
    .option("--input <file|->", "task-graph-version/v1 JSON file, or - for stdin (max 16 MiB) (required)")
    .action(toolAction(runtime, async (options, invocation) => {
      invocation.localSuccess(checkTaskGraph(await readTaskGraphVersion(options.input)));
    }));
  requestOption(group.command("submit").description("Submit a complete task-graph-version/v1 snapshot without an edit lease"))
    .option("--expected-current-version-id <uuid>", "Current version UUID observed before offline work (required)")
    .option("--input <file|->", "task-graph-version/v1 JSON file, or - for stdin (max 16 MiB) (required)")
    .option("--name <text>", "Optional version name").option("--description <text>", "Optional version description")
    .action(toolAction(runtime, async (options, invocation) => {
      const payload = await readTaskGraphVersion(options.input);
      const check = checkTaskGraph(payload);
      for (const finding of check.errors) invocation.warnings.push(`${finding.code} (blocks approval): ${finding.message}`);
      for (const finding of check.warnings) invocation.warnings.push(`${finding.code}: ${finding.message}`);
      await submitVersion(options, invocation, { type: "payload", payload });
    }));
  requestOption(group.command("restore").description("Create a new current version from a historical version without an edit lease"))
    .option("--version-id <uuid>", "Historical version UUID (required)")
    .option("--expected-current-version-id <uuid>", "Current version UUID observed before restore (required)")
    .option("--name <text>", "Optional version name").option("--description <text>", "Optional version description")
    .action(toolAction(runtime, async (options, invocation) => submitVersion(options, invocation, {
      type: "version", version_id: requiredUUID("version-id", options.versionId),
    })));
}

async function submitVersion(options: Options, invocation: ToolInvocation, source: Record<string, unknown>): Promise<void> {
  const body: Record<string, unknown> = {
    expected_current_version_id: requiredUUID("expected-current-version-id", options.expectedCurrentVersionId), source,
  };
  if (options.name != null) body.name = options.name;
  if (options.description != null) body.description = options.description;
  await invocation.call({ method: "POST", path: `${requestPath(options)}/version-submissions`, headers: { "Idempotency-Key": randomUUID() }, body });
}

function registerChange(program: Command, runtime: Runtime): void {
  const group = program.command("change").description("Submit and operate the two-party approval workflow");
  withPage(requestOption(group.command("list").description("List approval changes")))
    .action(toolAction(runtime, async (options, invocation) => invocation.call({ method: "GET", path: `${requestPath(options)}/changes`, query: pageQuery(options) })));
  requestOption(group.command("get").description("Get one approval change")).option("--change-id <uuid>", "Change UUID (required)")
    .action(toolAction(runtime, async (options, invocation) => invocation.call({ method: "GET", path: changePath(options) })));
  requestOption(group.command("submit").description("Submit an existing version as an approval candidate"))
    .option("--candidate-version-id <uuid>", "Candidate version UUID (required)")
    .option("--expected-published-version-id <uuid>", "Published version UUID observed before submission (required)")
    .action(toolAction(runtime, async (options, invocation) => invocation.call({ method: "POST", path: `${requestPath(options)}/changes`, body: {
      candidate_version_id: requiredUUID("candidate-version-id", options.candidateVersionId),
      expected_published_version_id: requiredUUID("expected-published-version-id", options.expectedPublishedVersionId),
    } })));
  changeCommand(group, runtime, "approve", "Approve the exact current candidate", (options) => ({ action: "confirm", candidate_version_id: requiredUUID("candidate-version-id", options.candidateVersionId) }), (command) => command.option("--candidate-version-id <uuid>", "Exact candidate version UUID (required)"));
  changeCommand(group, runtime, "request-changes", "Reject the candidate and request changes", (options) => ({ action: "request_changes", feedback: required("feedback", options.feedback).trim() }), (command) => command.option("--feedback <text>", "Required feedback (required)"));
  changeCommand(group, runtime, "replace-candidate", "Replace the candidate and clear previous approvals", (options) => ({ action: "replace_candidate", candidate_version_id: requiredUUID("candidate-version-id", options.candidateVersionId) }), (command) => command.option("--candidate-version-id <uuid>", "New candidate version UUID (required)"));
  changeCommand(group, runtime, "withdraw", "Withdraw an open approval change", () => ({ action: "withdraw" }));
}

function changeCommand(group: Command, runtime: Runtime, name: string, description: string, body: (options: Options) => Record<string, unknown>, configure: (command: Command) => Command = (command) => command): void {
  let command = requestOption(group.command(name).description(description))
    .option("--change-id <uuid>", "Change UUID (required)")
    .option("--expected-lock-version <n>", "Expected change lock version (required)");
  command = configure(command);
  command.action(toolAction(runtime, async (options, invocation) => invocation.call({
    method: "POST", path: `${changePath(options)}/commands`,
    body: { expected_lock_version: nonNegativeInteger("expected-lock-version", options.expectedLockVersion), ...body(options) },
  })));
}

function registerTaskGraph(program: Command, runtime: Runtime): void {
  const group = program.command("task-graph").description("Read the published task graph");
  requestOption(group.command("get").description("Get the published task graph"))
    .action(toolAction(runtime, async (options, invocation) => invocation.call({ method: "GET", path: `${requestPath(options)}/task-graph` })));
}

function registerTaskExecution(program: Command, runtime: Runtime): void {
  const group = program.command("task-execution").description("Read and update task execution state");
  requestOption(group.command("get").description("Get task execution state"))
    .option("--version-id <uuid>", "Project only the nodes of this graph version (default: current version)")
    .action(toolAction(runtime, async (options, invocation) => {
      const query = new URLSearchParams();
      const versionID = optionalUUID("version-id", options.versionId);
      if (versionID) query.set("version_id", versionID);
      await invocation.call({
        method: "GET",
        path: `${requestPath(options)}/task-execution`,
        query,
      });
    }));
  requestOption(group.command("update").description("Update one task node execution state with optimistic concurrency"))
    .option("--node-ref <ref>", "Task node ref matching n_[A-Z0-9]{6,61} (required)")
    .option("--expected-lock-version <n>", "Expected node execution lock version (required)")
    .option("--input <file|->", "Execution patch JSON file, or - for stdin (max 16 MiB) (required)")
    .action(toolAction(runtime, async (options, invocation) => {
      const body = validateExecutionPatch(await readJSONObject(options.input));
      body.expected_lock_version = nonNegativeInteger("expected-lock-version", options.expectedLockVersion);
      await invocation.call({ method: "PATCH", path: `${requestPath(options)}/task-execution/nodes/${segment(requiredNodeRef(options.nodeRef))}`, body });
    }));
}

function registerNodeComment(program: Command, runtime: Runtime): void {
  const group = program.command("node-comment").description("Read and create task node execution comments");
  withPage(requestOption(group.command("list").description("List comments for a published task node")))
    .option("--node-ref <ref>", "Task node ref matching n_[A-Z0-9]{6,61} (required)")
    .action(toolAction(runtime, async (options, invocation) => invocation.call({
      method: "GET", path: commentPath(options), query: pageQuery(options),
    })));
  requestOption(group.command("create").description("Create a comment attributed to a Developer Profile"))
    .option("--node-ref <ref>", "Task node ref matching n_[A-Z0-9]{6,61} (required)")
    .option("--developer-profile-id <uuid>", "Comment author Developer Profile UUID (required)")
    .option("--content <text>", "Comment content (required)")
    .action(toolAction(runtime, async (options, invocation) => invocation.call({ method: "POST", path: commentPath(options), body: {
      developer_profile_id: requiredUUID("developer-profile-id", options.developerProfileId), content: required("content", options.content).trim(),
    } })));
}

function registerServicePoint(program: Command, runtime: Runtime): void {
  const group = program.command("service-point")
    .description("Read and change an organization's service points (1 point = 1 minute); writes cannot be reversed");
  organizationOption(group.command("account").description("Read an organization's balance and current lock version"))
    .action(toolAction(runtime, async (options, invocation) => invocation.call({ method: "GET", path: `${organizationPath(options)}/service-point-account` })));
  withPage(organizationOption(group.command("entries").description("List an organization's service point ledger, newest first")))
    .option("--kind <kind>", "Filter: grant / adjustment / task_deduction")
    .action(toolAction(runtime, async (options, invocation) => {
      const query = pageQuery(options);
      if (options.kind != null) query.set("kind", enumValue("kind", options.kind, servicePointEntryKinds));
      await invocation.call({ method: "GET", path: `${organizationPath(options)}/service-point-entries`, query });
    }));
  requestOption(group.command("usage").description("Read each published task's estimate, deducted, and remaining minutes with the account lock version"))
    .action(toolAction(runtime, async (options, invocation) => invocation.call({ method: "GET", path: `${requestPath(options)}/service-point-usage` })));
  withPage(requestOption(group.command("deductions").description("List task deductions of a delivery request, newest first")))
    .option("--node-ref <ref>", "Only this task node, including nodes removed from the published graph")
    .action(toolAction(runtime, async (options, invocation) => {
      const node = options.nodeRef == null ? "" : `/task-graph/nodes/${segment(requiredNodeRef(options.nodeRef))}`;
      await invocation.call({ method: "GET", path: `${requestPath(options)}${node}/deductions`, query: pageQuery(options) });
    }));
  manualEntryCommand(group, runtime, "grant", "Add points to an organization (also used to compensate a mistaken deduction)", false);
  manualEntryCommand(group, runtime, "adjust", "Correct an organization's balance up or down; the balance can never go negative", true);
  requestOption(group.command("deduct").description("Deduct work minutes from one published task node; the server applies the rate multiplier"))
    .option("--node-ref <ref>", "Task node ref matching n_[A-Z0-9]{6,61} (required)")
    .option("--work-minutes <n>", "Actual work minutes Y; cumulative Y may not exceed the node estimate (required)")
    .option("--rate-type <type>", "workday (x1.0) or weekend (x1.5) (required)")
    .option("--note <text>", "Optional note")
    .option("--expected-lock-version <n>", "Account lock version from service-point usage or account (required)")
    .action(toolAction(runtime, async (options, invocation) => {
      const body: Record<string, unknown> = {
        work_minutes: servicePoints("work-minutes", options.workMinutes, false),
        rate_type: enumValue("rate-type", options.rateType, serviceRateTypes),
        expected_lock_version: nonNegativeInteger("expected-lock-version", options.expectedLockVersion),
      };
      if (options.note != null) body.note = String(options.note).trim();
      await invocation.call({
        method: "POST",
        path: `${requestPath(options)}/task-graph/nodes/${segment(requiredNodeRef(options.nodeRef))}/deductions`,
        body,
      });
    }));
}

function manualEntryCommand(group: Command, runtime: Runtime, name: "grant" | "adjust", description: string, allowNegative: boolean): void {
  organizationOption(group.command(name).description(description))
    .option("--points <n>", allowNegative ? "Non-zero points; negative reduces the balance (required)" : "Positive points to add (required)")
    .option("--note <text>", "Reason recorded on the ledger entry (required)")
    .option("--expected-lock-version <n>", "Account lock version from service-point account (required)")
    .action(toolAction(runtime, async (options, invocation) => invocation.call({
      method: "POST", path: `${organizationPath(options)}/service-point-entries`, body: {
        kind: name === "grant" ? "grant" : "adjustment",
        points: servicePoints("points", options.points, allowNegative),
        note: required("note", options.note).trim(),
        expected_lock_version: nonNegativeInteger("expected-lock-version", options.expectedLockVersion),
      },
    })));
}

function toolAction(runtime: Runtime, action: (options: Options, invocation: ToolInvocation) => Promise<void>): (options: Options) => Promise<void> {
  return async (options) => {
    const invocation = new ToolInvocation(runtime.client, runtime.auth);
    await action(options, invocation);
  };
}
function withPage(command: Command): Command { return command.option("--limit <n>", "Page size: 1-100 (default: 20)", "20").option("--cursor <cursor>", "Opaque cursor returned by the previous page"); }
function organizationOption(command: Command): Command { return command.option("--organization-id <uuid>", "Organization UUID (required)"); }
function organizationPath(options: Options): string { return `${PREFIX}/organizations/${segment(requiredUUID("organization-id", options.organizationId))}`; }
function requestOption(command: Command): Command { return command.option("--delivery-request-id <uuid>", "Delivery request UUID (required)"); }
function requestPath(options: Options): string { return `${PREFIX}/delivery-requests/${segment(requiredUUID("delivery-request-id", options.deliveryRequestId))}`; }
function changePath(options: Options): string { return `${requestPath(options)}/changes/${segment(requiredUUID("change-id", options.changeId))}`; }
function commentPath(options: Options): string { return `${requestPath(options)}/task-graph/nodes/${segment(requiredNodeRef(options.nodeRef))}/comments`; }
function segment(value: string): string { return encodeURIComponent(value); }
