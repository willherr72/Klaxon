import { relayTables } from "./model/relayTables";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { alertKeyTables } from "./model/alertKeys";
import { integrationTables } from "./model/integrations";
import { deadlineProposalTables } from "./model/deadlineProposalTables";
import { ledgerTables } from "./model/ledger";
import { oauthServerTables } from "./model/oauthServerTables";
import { planningTables } from "./model/planning";
import { taskTagTables } from "./model/taskTags";
import { workTables } from "./model/work";

const attemptWindow = { resetsAt: v.number(), count: v.number() };

// Public ID uniqueness and same-workspace references are enforced by domain
// transactions. Convex indexes provide lookup paths without enforcing uniqueness.
export default defineSchema({
  accountRecovery: defineTable({
    userId: v.id("users"),
    codeDigest: v.string(),
    lastResetDigest: v.optional(v.string()),
    attempts: v.optional(v.object(attemptWindow)),
  }).index("by_user", ["userId"]),
  registrationAttempts: defineTable(attemptWindow),
  ...workTables,
  ...relayTables,
  ...planningTables,
  ...integrationTables,
  ...ledgerTables,
  ...oauthServerTables,
  ...deadlineProposalTables,
  ...taskTagTables,
  ...alertKeyTables,
});
