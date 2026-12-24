import { readAuthToken } from "./auth";
import { Config, discoverDaemonPort } from "./config";

/**
 * Client for the NeuroSkill app's local API.  Extracts the repeated
 * fetch+auth+timeout pattern so every feature doesn't re-implement it.
 */
export class DaemonClient {
  private _token?: string;
  /** Called when the app refuses the token even after re-reading it. */
  onUnauthorized?: () => void;

  constructor(
    private readonly config: Config,
    token?: string,
  ) {
    this._token = token;
  }

  setToken(token: string | undefined): void {
    this._token = token;
  }

  /** POST JSON to a daemon endpoint.  Returns null on any failure. */
  async post<T>(path: string, body?: Record<string, unknown>): Promise<T | null> {
    return this._fetch<T>(path, body);
  }

  /** GET a daemon endpoint.  Returns null on any failure. */
  async get<T>(path: string): Promise<T | null> {
    return this._fetch<T>(path);
  }

  /** PATCH a daemon endpoint.  Returns null on any failure. */
  async patch<T>(path: string, body: Record<string, unknown>): Promise<T | null> {
    return this._fetch<T>(path, body, "PATCH");
  }

  /** POST JSON and return the raw response (for streams); the token is
   *  re-read and the request retried once on a 401, as for the others. */
  async stream(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
    const send = async () => {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (this._token) headers["Authorization"] = `Bearer ${this._token}`;
      return fetch(`${await this.baseUrl()}${path}`, { method: "POST", headers, body: JSON.stringify(body), signal });
    };
    let resp = await send();
    if (resp.status === 401) {
      const fresh = readAuthToken();
      if (fresh && fresh !== this._token) {
        this._token = fresh;
        resp = await send();
      }
      if (resp.status === 401) this.onUnauthorized?.();
    }
    return resp;
  }

  /** Build the base URL (re-discovers port each call if needed). */
  async baseUrl(): Promise<string> {
    const port = await discoverDaemonPort(this.config);
    return `http://${this.config.daemonHost}:${port}/v1`;
  }

  private async _fetch<T>(
    path: string,
    body?: Record<string, unknown>,
    method?: "POST" | "PATCH",
  ): Promise<T | null> {
    try {
      let resp = await this._send(path, body, method);
      if (resp.status === 401) {
        // The app writes a new token when it starts; pick it up and try once more.
        const fresh = readAuthToken();
        if (fresh && fresh !== this._token) {
          this._token = fresh;
          resp = await this._send(path, body, method);
        }
        if (resp.status === 401) this.onUnauthorized?.();
      }
      if (!resp.ok) return null;
      return (await resp.json()) as T;
    } catch {
      return null;
    }
  }

  private async _send(path: string, body?: Record<string, unknown>, method?: "POST" | "PATCH"): Promise<Response> {
    const base = await this.baseUrl();
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this._token) headers["Authorization"] = `Bearer ${this._token}`;
    return body
      ? fetch(`${base}${path}`, {
          method: method ?? "POST",
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(3000),
        })
      : fetch(`${base}${path}`, { headers, signal: AbortSignal.timeout(3000) });
  }
}
