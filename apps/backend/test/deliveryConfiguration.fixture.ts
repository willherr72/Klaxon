"use node";

import { internalAction } from "../convex/_generated/server";
import { deliveryConfiguration } from "../convex/model/deliverySecrets";

// Copied only to the disposable backend. Check the same configuration gate as the Node sender.
export const inspect = internalAction({
  args: {},
  handler: () => ({
    enabledHere: process.env.KLAXON_WEB_PUSH_ENABLED === "true",
    available: deliveryConfiguration() !== null,
  }),
});
