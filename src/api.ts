import { requestUrl } from "obsidian";
import { DEFAULT_LIMITS, Limits, NotePayload, normalizeBaseUrl } from "./logic";

export type ApiErrorKind =
	| "unauthorized" // 401: token revoked or never valid
	| "feature_off" // 404: context sources are off for this account or server
	| "plan_limit" // 403 plan_limit
	| "invalid" // 422: e.g. a wrong or expired connect code
	| "rate_limited" // 429
	| "server" // 5xx
	| "network"; // no response at all

export class ApiError extends Error {
	constructor(
		public readonly kind: ApiErrorKind,
		message: string,
		public readonly status: number | null = null,
		public readonly code: string | null = null,
	) {
		super(message);
		this.name = "ApiError";
	}
}

export interface ConnectResponse {
	token: string;
	limits: Limits;
}

export interface PushResponse {
	saved: number;
	skipped: Array<{ path: string; reason: string }>;
}

function readLimits(raw: unknown): Limits {
	const limits = (raw ?? {}) as Partial<Limits>;
	const notes = Number(limits.max_notes);
	const chars = Number(limits.max_chars);
	return {
		max_notes: Number.isFinite(notes) && notes > 0 ? notes : DEFAULT_LIMITS.max_notes,
		max_chars: Number.isFinite(chars) && chars > 0 ? chars : DEFAULT_LIMITS.max_chars,
	};
}

/** Maps an HTTP status and error body to an ApiError. Exported for tests. */
export function toApiError(status: number, body: unknown): ApiError {
	const data = (body && typeof body === "object" ? body : {}) as { message?: unknown; code?: unknown };
	const message = typeof data.message === "string" ? data.message : "";
	const code = typeof data.code === "string" ? data.code : null;
	if (status === 401) {
		return new ApiError("unauthorized", "ReelReply no longer recognises this vault. Paste a new connect code to reconnect.", status, code);
	}
	if (status === 404) {
		return new ApiError("feature_off", "Context sources aren't switched on for your ReelReply account yet.", status, code);
	}
	if (status === 403 && code === "plan_limit") {
		return new ApiError("plan_limit", "Sharing notes needs ReelReply Pro or Team.", status, code);
	}
	if (status === 422) {
		return new ApiError("invalid", message || "ReelReply didn't accept that request.", status, code);
	}
	if (status === 429) {
		return new ApiError("rate_limited", "Too many requests. Try again in a minute.", status, code);
	}
	if (status >= 500) {
		return new ApiError("server", "ReelReply is having trouble right now. We'll try again later.", status, code);
	}
	return new ApiError("server", message || `ReelReply returned an error (${status}).`, status, code);
}

export class ReelReplyApi {
	private readonly baseUrl: string;

	constructor(baseUrl: string, private readonly token: string | null = null) {
		const normalized = normalizeBaseUrl(baseUrl);
		if (!normalized) throw new ApiError("invalid", "The ReelReply address must start with https://.");
		this.baseUrl = normalized;
	}

	private async request<T>(method: string, path: string, body?: unknown, auth = true): Promise<T> {
		const headers: Record<string, string> = { Accept: "application/json" };
		if (body !== undefined) headers["Content-Type"] = "application/json";
		if (auth) {
			if (!this.token) throw new ApiError("unauthorized", "This vault isn't connected to ReelReply.");
			headers.Authorization = `Bearer ${this.token}`;
		}

		let response;
		try {
			response = await requestUrl({
				url: `${this.baseUrl}${path}`,
				method,
				headers,
				body: body === undefined ? undefined : JSON.stringify(body),
				throw: false,
			});
		} catch {
			throw new ApiError("network", "Couldn't reach ReelReply. Check your connection and try again.");
		}

		let json: unknown = null;
		try {
			json = response.text ? JSON.parse(response.text) : null;
		} catch {
			json = null;
		}

		if (response.status < 200 || response.status >= 300) {
			throw toApiError(response.status, json);
		}
		return json as T;
	}

	async connect(code: string, vault: string): Promise<ConnectResponse> {
		const data = await this.request<{ token?: unknown; limits?: unknown }>(
			"POST",
			"/api/v1/context/obsidian/connect",
			{ code: code.trim().toUpperCase(), vault },
			false,
		);
		if (!data || typeof data.token !== "string" || data.token === "") {
			throw new ApiError("server", "ReelReply didn't send back a token. Try a new connect code.");
		}
		return { token: data.token, limits: readLimits(data.limits) };
	}

	async status(): Promise<{ connected: boolean; item_count: number; limits: Limits }> {
		const data = await this.request<{ connected?: boolean; item_count?: number; limits?: unknown }>(
			"GET",
			"/api/v1/context/obsidian/status",
		);
		return {
			connected: Boolean(data?.connected),
			item_count: Number(data?.item_count ?? 0),
			limits: readLimits(data?.limits),
		};
	}

	async pushNotes(notes: NotePayload[]): Promise<PushResponse> {
		const data = await this.request<Partial<PushResponse>>("POST", "/api/v1/context/obsidian/items", { notes });
		return {
			saved: Number(data?.saved ?? notes.length),
			skipped: Array.isArray(data?.skipped) ? data!.skipped : [],
		};
	}

	async deleteNotes(paths: string[]): Promise<{ deleted: number }> {
		const data = await this.request<{ deleted?: number }>("DELETE", "/api/v1/context/obsidian/items", { paths });
		return { deleted: Number(data?.deleted ?? paths.length) };
	}
}
