import type { RouteContext } from "@emulators/core";
import { getCurrentHistoryId } from "../helpers.js";
import { requireGmailUser } from "../route-helpers.js";
import { getGoogleStore } from "../store.js";

export function profileRoutes({ app, store }: RouteContext): void {
  const gs = getGoogleStore(store);

  app.get("/gmail/v1/users/:userId/profile", (c) => {
    const authEmail = requireGmailUser(c);
    if (authEmail instanceof Response) return authEmail;

    return c.json({
      emailAddress: authEmail,
      historyId: getCurrentHistoryId(gs, authEmail),
    });
  });
}
