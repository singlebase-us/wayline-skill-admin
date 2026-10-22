import { arch, platform } from "node:os";
import { createInterface } from "node:readline/promises";
import { Credential, CredentialStore } from "./credentials.js";
import { CredentialsNotFoundError, isInvalidCredential } from "./errors.js";
import { HttpClient } from "./http.js";

interface AdminUser { id: string; username: string; email: string }
interface Authentication {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  refresh_expires_in: number;
  user: AdminUser;
}
interface AccessToken { access_token: string; token_type: string; expires_in: number }
export interface AccessContext { credential: Credential; refresh: Promise<void> }

export class AdminAuth {
  constructor(
    readonly client: HttpClient,
    readonly apiURL: string,
    readonly store = new CredentialStore(),
    private readonly now: () => Date = () => new Date(),
    private readonly passwordReader: () => Promise<string> = readPassword,
  ) {}

  async login(email: string): Promise<Credential> {
    try {
      await this.store.get(this.apiURL);
      throw new Error("already authenticated; run wayline-cli-admin auth logout before logging in again");
    } catch (error) {
      if (!(error instanceof CredentialsNotFoundError)) throw error;
    }
    const password = await this.passwordReader();
    const authentication = await this.client.request<Authentication>("POST", "/user/api/v1/admin/login", "", {
      email: email.trim(), password,
    });
    if (!authentication.access_token || !authentication.refresh_token || authentication.token_type !== "Bearer" ||
      authentication.expires_in <= 0 || authentication.refresh_expires_in <= 0 || !authentication.user?.id) {
      throw new Error("Wayline API returned an invalid Admin authentication");
    }
    const now = this.now();
    const credential: Credential = {
      refresh_token: authentication.refresh_token,
      access_token: authentication.access_token,
      access_obtained_at: now.toISOString(),
      access_expires_at: new Date(now.getTime() + authentication.expires_in * 1_000).toISOString(),
      refresh_expires_at: new Date(now.getTime() + authentication.refresh_expires_in * 1_000).toISOString(),
      subject_id: authentication.user.id,
      username: authentication.user.username,
      email: authentication.user.email,
    };
    try {
      await this.store.set(this.apiURL, credential);
    } catch (error) {
      await this.remoteLogout(authentication.access_token, authentication.refresh_token).catch(() => undefined);
      throw new Error(`store login credentials (remote token was revoked): ${message(error)}`);
    }
    return credential;
  }

  async status(): Promise<Credential> {
    let access: AccessContext;
    try { access = await this.accessForOperation(true); }
    catch (error) {
      if (error instanceof CredentialsNotFoundError) throw new Error("not authenticated; run wayline-cli-admin auth login --email EMAIL");
      throw error;
    }
    try {
      await access.refresh;
    } catch (error) {
      process.stderr.write(`warning: could not refresh Admin Access Token: ${message(error)}\n`);
    }
    return access.credential;
  }

  async logout(): Promise<"already" | "removed" | "revoked"> {
    let access: AccessContext;
    try { access = await this.accessForOperation(false); }
    catch (error) {
      if (error instanceof CredentialsNotFoundError) return "already";
      throw error;
    }
    await access.refresh;
    try {
      await this.remoteLogout(access.credential.access_token ?? "", access.credential.refresh_token);
    } catch (error) {
      if (!isInvalidCredential(error)) throw error;
      await this.store.delete(this.apiURL);
      return "removed";
    }
    await this.store.delete(this.apiURL);
    return "revoked";
  }

  async accessForOperation(allowBackgroundRefresh: boolean): Promise<AccessContext> {
    let credential = await this.store.get(this.apiURL);
    const now = this.now();
    if (!accessUsable(credential, now)) {
      credential = await this.refreshAccess(credential);
      return { credential, refresh: Promise.resolve() };
    }
    const obtained = Date.parse(credential.access_obtained_at ?? "");
    const expires = Date.parse(credential.access_expires_at ?? "");
    const shouldRefresh = Number.isFinite(obtained) && Number.isFinite(expires) && expires > obtained &&
      now.getTime() - obtained >= (expires - obtained) / 3;
    if (!allowBackgroundRefresh || !shouldRefresh || !refreshMayBeValid(credential, now)) {
      return { credential, refresh: Promise.resolve() };
    }
    return { credential, refresh: this.refreshAccess(credential).then(() => undefined) };
  }

  private async refreshAccess(previous: Credential): Promise<Credential> {
    return this.store.withLock(this.apiURL, async () => {
      let credential = await this.store.get(this.apiURL);
      const now = this.now();
      if (credential.access_token !== previous.access_token && accessUsable(credential, now)) return credential;
      if (!refreshMayBeValid(credential, now)) {
        await this.store.delete(this.apiURL);
        throw new Error("Admin session expired; run wayline-cli-admin auth login again");
      }
      let access: AccessToken;
      try {
        access = await this.client.request<AccessToken>("POST", "/user/api/v1/admin/token/refresh", "", {
          refresh_token: credential.refresh_token,
        });
      } catch (error) {
        if (isInvalidCredential(error)) {
          await this.store.delete(this.apiURL);
          throw new Error("Admin session expired or revoked; run wayline-cli-admin auth login again");
        }
        throw error;
      }
      if (!access.access_token || access.token_type !== "Bearer" || access.expires_in <= 0) {
        throw new Error("Wayline API returned an invalid Access Token");
      }
      const refreshedAt = this.now();
      credential = {
        ...credential,
        access_token: access.access_token,
        access_obtained_at: refreshedAt.toISOString(),
        access_expires_at: new Date(refreshedAt.getTime() + access.expires_in * 1_000).toISOString(),
      };
      await this.store.set(this.apiURL, credential);
      return credential;
    });
  }

  private async remoteLogout(accessToken: string, refreshToken: string): Promise<void> {
    await this.client.request("POST", "/user/api/v1/admin/logout", accessToken, { refresh_token: refreshToken });
  }
}

export function userAgent(version: string): string {
  return `wayline-cli-admin/${version} (${platform()}/${arch()})`;
}

function accessUsable(credential: Credential, now: Date): boolean {
  const obtained = Date.parse(credential.access_obtained_at ?? "");
  const expires = Date.parse(credential.access_expires_at ?? "");
  return !!credential.access_token && Number.isFinite(obtained) && Number.isFinite(expires) && expires > obtained && now.getTime() < expires;
}
function refreshMayBeValid(credential: Credential, now: Date): boolean {
  if (!credential.refresh_expires_at) return true;
  const expires = Date.parse(credential.refresh_expires_at);
  return !Number.isFinite(expires) || now.getTime() < expires;
}

async function readPassword(): Promise<string> {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== "function") {
    const prompt = createInterface({ input: process.stdin, output: process.stderr });
    try { return await prompt.question("Password: "); } finally { prompt.close(); }
  }
  process.stderr.write("Password: ");
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");
  let value = "";
  try {
    for await (const chunk of process.stdin) {
      for (const character of String(chunk)) {
        if (character === "\r" || character === "\n") {
          process.stderr.write("\n");
          return value;
        }
        if (character === "\u0003") throw new Error("password input cancelled");
        if (character === "\u007f" || character === "\b") value = value.slice(0, -1);
        else value += character;
      }
    }
    return value;
  } finally {
    process.stdin.setRawMode(false);
    process.stdin.pause();
  }
}
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
