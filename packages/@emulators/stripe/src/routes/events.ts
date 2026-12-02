import type { RouteContext } from "@emulators/core";
import { getStripeStore } from "../store.js";
import { stripeError } from "../helpers.js";

export function eventRoutes({ app, store }: RouteContext): void {
  const ss = getStripeStore(store);

  app.get("/v1/events/:id", (c) => {
    const event = ss.events.findOneBy("stripe_id", c.req.param("id"));
    if (!event) {
      return stripeError(
        c,
        404,
        "invalid_request_error",
        `No such event: '${c.req.param("id")}'`,
        "resource_missing",
      );
    }
    return c.json(event.payload);
  });
}
