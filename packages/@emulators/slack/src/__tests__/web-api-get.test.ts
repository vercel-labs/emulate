import { describe, expect, it } from "vitest";
import { authHeaders, createSlackTestApp, slackTestBaseUrl as base, slackTestToken } from "./helpers.js";

describe("Slack Web API GET requests", () => {
  it("accepts GET query arguments for methods Slack serves with GET", async () => {
    const { app } = createSlackTestApp();
    const headers = { Authorization: `Bearer ${slackTestToken}` };

    const conversation = await app.request(`${base}/api/conversations.info?channel=C000000001`, {
      method: "GET",
      headers,
    });
    expect(conversation.status).toBe(200);
    const conversationBody = (await conversation.json()) as {
      ok: boolean;
      channel?: { id?: string };
    };
    expect(conversationBody.ok).toBe(true);
    expect(conversationBody.channel?.id).toBe("C000000001");

    const user = await app.request(`${base}/api/users.info?user=U000000001`, {
      method: "GET",
      headers,
    });
    expect(user.status).toBe(200);
    const userBody = (await user.json()) as { ok: boolean; user?: { id?: string } };
    expect(userBody.ok).toBe(true);
    expect(userBody.user?.id).toBe("U000000001");
  });

  it("merges query arguments with a POST body", async () => {
    const { app } = createSlackTestApp();
    const response = await app.request(`${base}/api/conversations.info?channel=C000000001`, {
      method: "POST",
      headers: authHeaders(),
      body: "{}",
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; channel?: { id?: string } };
    expect(body.ok).toBe(true);
    expect(body.channel?.id).toBe("C000000001");
  });

  it("does not accept GET for block-actions simulation", async () => {
    const { app } = createSlackTestApp();
    const response = await app.request(`${base}/_slack/simulate/block-actions`, {
      method: "GET",
      headers: authHeaders(),
    });
    expect(response.status).toBe(404);
  });
});
