import type { ConsoleService, ConsoleVariable } from "./types";

const JSON_HEADERS = { "Content-Type": "application/json" };

function json(body: unknown): string {
  return JSON.stringify(body, null, 2);
}

const variables: ConsoleVariable[] = [
  {
    name: "ticket_id",
    label: "Ticket id",
    hint: "Filled in when you run Send a push notification. Used to fetch the delivery receipt.",
  },
];

/** Expo Push Service requests for the request console: push send, receipts, control routes, and inbox. */
export const expo: ConsoleService = {
  name: "expo",
  label: "Expo Push",
  description: "Expo Push Service for sending notifications, checking tickets and receipts, and injecting failures.",
  variables,
  groups: [
    {
      title: "Push",
      presets: [
        {
          label: "Send a push notification",
          description: "Sends a notification to the seeded device and captures its ticket id.",
          method: "POST",
          path: "/--/api/v2/push/send",
          headers: JSON_HEADERS,
          body: json({
            to: "ExponentPushToken[test-device]",
            title: "Build ready",
            body: "Your preview deployment finished.",
          }),
          captures: { ticket_id: "data.id" },
        },
        {
          label: "Fetch delivery receipts",
          description: "Looks up the receipt for the captured ticket id.",
          method: "POST",
          path: "/--/api/v2/push/getReceipts",
          headers: JSON_HEADERS,
          body: json({ ids: ["{{ticket_id}}"] }),
        },
      ],
    },
    {
      title: "Control and inbox",
      presets: [
        {
          label: "List sent messages",
          description: "Returns every accepted or refused message recorded by the emulator.",
          method: "GET",
          path: "/_expo/messages",
        },
        {
          label: "List failure rules",
          description: "Shows the active injectable failure rules.",
          method: "GET",
          path: "/_expo/rules",
        },
        {
          label: "Inbox page",
          description: "Renders the Expo Push inbox HTML view.",
          method: "GET",
          path: "/inbox",
        },
      ],
    },
  ],
};
