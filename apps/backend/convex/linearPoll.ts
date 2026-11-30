"use node";

import { defineAssignedIssuesPoll } from "./model/linearAssignedPoll";
import { linearHttpReader } from "./model/linearHttp";
import { linearOAuthConfig, renewLinearAuthorization } from "./model/linearOAuth";

const send: typeof fetch = (...args) => fetch(...args);
export const pollAssignedIssues = defineAssignedIssuesPoll(linearHttpReader(request => send(request)),
  (refreshToken, accountId) => renewLinearAuthorization(send, linearOAuthConfig(), refreshToken, accountId));
