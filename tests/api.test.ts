import { beforeEach, describe, expect, it, vi } from "vitest";
import { requestUrl } from "obsidian";
import { ApiError, ReelReplyApi, toApiError } from "../src/api";

const mockRequest = vi.mocked(requestUrl);

function respond(status: number, body: unknown) {
	mockRequest.mockResolvedValueOnce({ status, text: body === undefined ? "" : JSON.stringify(body) } as never);
}

beforeEach(() => {
	mockRequest.mockReset();
});

describe("ReelReplyApi", () => {
	it("connects without auth and reads the token and limits", async () => {
		respond(200, { token: "tok", limits: { max_notes: 500, max_chars: 20000 } });
		const api = new ReelReplyApi("https://reelreply.ai/");
		await expect(api.connect(" abcd-efgh ", "My Vault")).resolves.toEqual({
			token: "tok",
			limits: { max_notes: 500, max_chars: 20000 },
		});
		const call = mockRequest.mock.calls[0][0] as unknown as Record<string, unknown>;
		expect(call.url).toBe("https://reelreply.ai/api/v1/context/obsidian/connect");
		expect(call.method).toBe("POST");
		expect(JSON.parse(call.body as string)).toEqual({ code: "ABCD-EFGH", vault: "My Vault" });
		expect((call.headers as Record<string, string>).Authorization).toBeUndefined();
		expect(call.throw).toBe(false);
	});

	it("falls back to default limits when the server leaves them out", async () => {
		respond(200, { token: "tok" });
		const result = await new ReelReplyApi("https://reelreply.ai").connect("x", "v");
		expect(result.limits).toEqual({ max_notes: 500, max_chars: 20000 });
	});

	it("pushes notes and deletes paths with the bearer token", async () => {
		respond(200, { saved: 1, skipped: [{ path: "b.md", reason: "private" }] });
		respond(200, { deleted: 2 });
		const api = new ReelReplyApi("https://reelreply.ai", "secret");
		const note = { path: "a.md", title: "a", content: "A", updated_at: "2026-01-01T00:00:00.000Z" };
		await expect(api.pushNotes([note])).resolves.toEqual({ saved: 1, skipped: [{ path: "b.md", reason: "private" }] });
		await expect(api.deleteNotes(["x.md", "y.md"])).resolves.toEqual({ deleted: 2 });

		const [push, del] = mockRequest.mock.calls.map((c) => c[0] as unknown as Record<string, unknown>);
		expect(push.url).toBe("https://reelreply.ai/api/v1/context/obsidian/items");
		expect(JSON.parse(push.body as string)).toEqual({ notes: [note] });
		expect((push.headers as Record<string, string>).Authorization).toBe("Bearer secret");
		expect(del.method).toBe("DELETE");
		expect(JSON.parse(del.body as string)).toEqual({ paths: ["x.md", "y.md"] });
	});

	it("maps 401 to unauthorized and 404 to feature_off", async () => {
		respond(401, { message: "Unauthenticated." });
		respond(404, { message: "Not Found" });
		const api = new ReelReplyApi("https://reelreply.ai", "t");
		await expect(api.pushNotes([])).rejects.toMatchObject({ kind: "unauthorized", status: 401 });
		await expect(api.deleteNotes([])).rejects.toMatchObject({ kind: "feature_off", status: 404 });
	});

	it("reports network failures", async () => {
		mockRequest.mockRejectedValueOnce(new Error("offline"));
		await expect(new ReelReplyApi("https://reelreply.ai", "t").status()).rejects.toMatchObject({ kind: "network" });
	});

	it("refuses plain http for non-local hosts and calls without a token", async () => {
		expect(() => new ReelReplyApi("http://reelreply.ai")).toThrow(ApiError);
		await expect(new ReelReplyApi("https://reelreply.ai").pushNotes([])).rejects.toMatchObject({ kind: "unauthorized" });
		expect(mockRequest).not.toHaveBeenCalled();
	});
});

describe("toApiError", () => {
	it("classifies statuses", () => {
		expect(toApiError(403, { code: "plan_limit" }).kind).toBe("plan_limit");
		expect(toApiError(422, { message: "Invalid code." })).toMatchObject({ kind: "invalid", message: "Invalid code." });
		expect(toApiError(429, {}).kind).toBe("rate_limited");
		expect(toApiError(503, null).kind).toBe("server");
	});
});
