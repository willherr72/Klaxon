import { expect, test } from "vitest";
import { consentPage } from "../convex/model/oauthServerPages";

test("every permission starts ticked except changing deadlines directly, which the owner must choose", () => {
  const html = consentPage({ clientName: "ChatGPT", registeredAt: Date.now(), redirectUri: "https://chatgpt.com/connector_platform_oauth_redirect",
    scopes: ["tasks:read", "tasks:write", "deadlines:write"], handle: "h", request: "r",
    workspaces: [{ publicId: "w", name: "Personal" }] }, { nonce: "n" });
  expect(html).toContain('name="scope" value="tasks:read" checked>');
  expect(html).toContain('name="scope" value="tasks:write" checked>');
  expect(html).toContain('name="scope" value="deadlines:write">');
  expect(html).toContain("with no approval in Klaxon. Klaxon cannot tell whether you asked for a change");
});
