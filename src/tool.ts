import { randomUUID } from "node:crypto";
import { AdminAuth } from "./auth.js";
import { ApiError, CredentialsNotFoundError, ToolError } from "./errors.js";
import { HttpClient, ToolRequest } from "./http.js";

export const RESULT_SCHEMA = "wayline-cli-result/v1";
export const TASK_GRAPH_VERSION_SCHEMA = "task-graph-version/v1";

export function writeJSON(value: unknown, stream: NodeJS.WritableStream = process.stdout): void {
  stream.write(`${JSON.stringify(value)}\n`);
}
export function writeToolError(error: ToolError): void {
  writeJSON({ schema: RESULT_SCHEMA, ok: false, error: error.body, meta: { request_id: error.requestId, warnings: [] } }, process.stderr);
}

export class ToolInvocation {
  readonly id = randomUUID();
  readonly warnings: string[] = [];
  constructor(readonly client: HttpClient, readonly auth: AdminAuth) {}
  localSuccess(data: unknown): void { this.success(data, this.id); }
  failure(code: string, message: string, retryable = false, details?: Record<string, unknown>): ToolError {
    return new ToolError({ code, message, retryable, ...(details ? { details } : {}) }, this.id);
  }
  wrap(error: unknown): ToolError {
    if (error instanceof ToolError) return error;
    if (error instanceof CredentialsNotFoundError) return this.failure("not_authenticated", "run auth login before using business tools");
    if (error instanceof ApiError) {
      const details = { ...(error.details ?? {}), ...(error.path ? { path: error.path } : {}) };
      const code = error.code || "api_error";
      return new ToolError({
        code, message: error.apiMessage,
        retryable: error.status === 429 || error.status >= 500 || error.status === 409 && (code.includes("conflict") || code.includes("stale")),
        ...(Object.keys(details).length ? { details } : {}),
      }, error.requestId || this.id);
    }
    return this.failure("transport_error", message(error), true);
  }
  async call(request: ToolRequest, select: (data: unknown) => unknown | Promise<unknown> = (data) => data): Promise<void> {
    let access;
    try { access = await this.auth.accessForOperation(true); } catch (error) { throw this.wrap(error); }
    request.accessToken = access.credential.access_token;
    request.headers = { ...(request.headers ?? {}), "X-Request-ID": this.id };
    const [operation, refresh] = await Promise.allSettled([this.client.callTool(request), access.refresh]);
    if (operation.status === "rejected") throw this.wrap(operation.reason);
    if (refresh.status === "rejected") this.warnings.push(`could not refresh Admin Access Token: ${message(refresh.reason)}`);
    this.success(await select(operation.value.data), operation.value.requestId || this.id);
  }
  private success(data: unknown, requestId: string): void {
    writeJSON({ schema: RESULT_SCHEMA, ok: true, data, meta: { request_id: requestId, warnings: this.warnings } });
  }
}
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
