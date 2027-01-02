import { expect, test } from "vitest";
import { consentPage } from "../convex/model/oauthServerPages";

test("direct deadline edits and answering a Captain both require explicit consent", () => {
  const html = consentPage({ clientName: "ChatGPT", registeredAt: Date.now(), redirectUri: "https://chatgpt.com/connector_platform_oauth_redirect",
    scopes: ["tasks:read", "tasks:write", "deadlines:write", "captains:reply"], handle: "h", request: "r",
    workspaces: [{ publicId: "w", name: "Personal" }] }, { nonce: "n" });
  expect(html).toContain('name="scope" value="tasks:read" checked>');
  expect(html).toContain('name="scope" value="tasks:write" checked>');
  expect(html).toContain('name="scope" value="deadlines:write">');
  expect(html).toContain('name="scope" value="captains:reply">');
  expect(html).toContain("with no approval in Klaxon. Klaxon cannot tell whether you asked for a change");
});
