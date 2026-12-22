import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdapterRuntime, type PersistenceAdapter } from "@emulators/core";
import { DEFAULT_ACCOUNT_SID, DEFAULT_PHONE_NUMBER, twilioPlugin } from "../index.js";
import { formBody, formHeaders } from "./helpers.js";

function memoryPersistence() {
  let stored: string | null = null;
  let saves = 0;
  return {
    adapter: {
      async load() {
        return stored;
      },
      async save(data: string) {
        saves++;
        stored = data;
      },
    } satisfies PersistenceAdapter,
    get stored() {
      return stored;
    },
    get saves() {
      return saves;
    },
  };
}

function createRuntime(persistence: PersistenceAdapter) {
  return createAdapterRuntime(
    { services: { twilio: { emulator: { plugin: twilioPlugin } } }, persistence },
    (mount, service) => `${mount}/${service}`,
  );
}

const messagePath = (sid: string) => [
  "twilio",
  "2010-04-01",
  "Accounts",
  DEFAULT_ACCOUNT_SID,
  "Messages",
  `${sid}.json`,
];

describe("Twilio adapter persistence", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("saves status deliveries that complete after their status request was saved, without a later request or close", async () => {
    const persistence = memoryPersistence();
    let releaseDeliveries = () => {};
    const released = new Promise<void>((resolve) => {
      releaseDeliveries = resolve;
    });
    // Status callbacks wait until the request saves are stored, so they land after the snapshot
    // that covered the status request.
    const fetchMock = vi.fn(async () => {
      await released;
      return new Response("ok", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = createRuntime(persistence.adapter);
    const created = await first.handle(
      new Request(`http://localhost:3000/emulate/twilio/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages.json`, {
        method: "POST",
        headers: formHeaders(),
        body: formBody({
          To: "+15550001111",
          From: DEFAULT_PHONE_NUMBER,
          Body: "Persisted status",
          StatusCallback: "https://receiver.test/status",
        }),
      }),
      ["twilio", "2010-04-01", "Accounts", DEFAULT_ACCOUNT_SID, "Messages.json"],
      "/emulate",
    );
    expect(created.status).toBe(201);
    const { sid } = (await created.json()) as { sid: string };

    const updated = await first.handle(
      new Request(
        `http://localhost:3000/emulate/twilio/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages/${sid}.json`,
        {
          method: "POST",
          headers: formHeaders(),
          body: formBody({ Status: "sent" }),
        },
      ),
      messagePath(sid),
      "/emulate",
    );
    expect(updated.status).toBe(200);

    // Wait for the update's save, then let both deliveries reach the receiver and record.
    await vi.waitFor(() => expect(persistence.saves).toBe(3));
    releaseDeliveries();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    // The settled deliveries are saved without another request or close().
    type Snapshot = {
      store: {
        collections: Record<string, { items: Array<{ sid?: string; status?: string; event?: string }> }>;
      };
    };
    await vi.waitFor(() => {
      const snapshot = JSON.parse(persistence.stored!) as Snapshot;
      expect(snapshot.store.collections["twilio:twilio.webhook_deliveries"].items.map((item) => item.event)).toEqual([
        "message.queued",
        "message.sent",
      ]);
    });
    const snapshot = JSON.parse(persistence.stored!) as Snapshot;
    expect(snapshot.store.collections["twilio:twilio.messages"].items.find((item) => item.sid === sid)?.status).toBe(
      "sent",
    );

    // A cold start that never saw the first runtime close restores both the status and the delivery records.
    const second = createRuntime(persistence.adapter);
    try {
      const read = await second.handle(
        new Request(
          `http://localhost:3000/emulate/twilio/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages/${sid}.json`,
          {
            headers: { Authorization: formHeaders().Authorization },
          },
        ),
        messagePath(sid),
        "/emulate",
      );
      expect(read.status).toBe(200);
      expect(((await read.json()) as { status: string }).status).toBe("sent");
    } finally {
      await second.close();
      await first.close();
    }
  });
});
