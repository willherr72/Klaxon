import { cleanup, render, screen } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import * as startup from "@tauri-apps/plugin-autostart";
import { api } from "../api";
import SettingsModal from "./SettingsModal.svelte";

vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "fixture" }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("@tauri-apps/plugin-autostart", () => ({ enable: vi.fn(), disable: vi.fn(), isEnabled: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function openDesktopStartup() {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Windows");
  vi.spyOn(api, "listSettings").mockResolvedValue({});
  vi.spyOn(api, "dataDir").mockResolvedValue("fixture");
  vi.spyOn(api, "snapshotStatus").mockResolvedValue(null);
  vi.spyOn(api, "setSetting").mockResolvedValue(undefined);
  vi.spyOn(api, "setGlobalHotkey").mockResolvedValue(undefined);
  vi.spyOn(api, "setCaptureHotkey").mockResolvedValue(undefined);
  const user = userEvent.setup();
  render(SettingsModal, { open: true, onClose: () => {} });
  await user.click(screen.getByRole("button", { name: /Startup/ }));
  return user;
}

it.each(["rejected", "still enabled"])("keeps a %s startup change pending until the OS confirms it", async failure => {
  vi.mocked(startup.isEnabled).mockReset().mockResolvedValueOnce(true);
  vi.mocked(startup.disable).mockReset();
  if (failure === "rejected") vi.mocked(startup.disable).mockRejectedValueOnce(new Error("test refusal"));
  else vi.mocked(startup.isEnabled).mockResolvedValueOnce(true);
  vi.mocked(startup.isEnabled).mockResolvedValueOnce(false);
  const user = await openDesktopStartup();
  const checkbox = await screen.findByRole("checkbox", { name: /Launch on system startup/ });
  expect((checkbox as HTMLInputElement).checked).toBe(true);
  await user.click(checkbox);
  await user.click(screen.getByRole("button", { name: "Apply" }));
  expect(await screen.findByText(/Could not confirm the startup change/)).toBeTruthy();
  expect(screen.queryByText(/● Saved/)).toBeNull();
  await user.click(screen.getByRole("button", { name: "Apply" }));
  expect(await screen.findByText(/● Saved/)).toBeTruthy();
  expect(startup.disable).toHaveBeenCalledTimes(2);
});

it("leaves an unreadable startup registration alone when saving other settings", async () => {
  vi.mocked(startup.isEnabled).mockReset().mockRejectedValue(new Error("test read refusal"));
  vi.mocked(startup.disable).mockClear();
  vi.mocked(startup.enable).mockClear();
  const user = await openDesktopStartup();
  expect(await screen.findByText(/Could not read the startup setting/)).toBeTruthy();
  expect(screen.queryByRole("checkbox", { name: /Launch on system startup/ })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Apply" }));
  expect(await screen.findByText(/● Saved/)).toBeTruthy();
  expect(startup.disable).not.toHaveBeenCalled();
  expect(startup.enable).not.toHaveBeenCalled();
});

it("lets Android users retry an inbox backup before requesting a restart", async () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Android");
  vi.spyOn(api, "listSettings").mockResolvedValue({});
  vi.spyOn(api, "dataDir").mockResolvedValue("fixture");
  vi.spyOn(api, "deviceIdentity").mockResolvedValue({
    device_id: "fixture", device_name: "fixture phone", sync_enabled: false, iroh_node_id: null,
  });
  vi.spyOn(api, "listPeers").mockResolvedValue([]);
  vi.spyOn(api, "listDiscoveredPeers").mockResolvedValue([]);
  vi.spyOn(api, "snapshotStatus").mockResolvedValue(null);
  vi.spyOn(api, "restoreInboxStatus").mockResolvedValueOnce(null).mockResolvedValue(1024);
  const stage = vi.spyOn(api, "stageRestoreInbox")
    .mockRejectedValueOnce(new Error("Incorrect passphrase"))
    .mockResolvedValue("fixture phone");

  const user = userEvent.setup();
  render(SettingsModal, { open: true, onClose: () => {} });
  await user.click(screen.getByRole("button", { name: /System/ }));
  const openInbox = screen.getByRole("button", { name: "Restore backup…" });
  await user.click(openInbox);
  expect(await screen.findByText(/Open your .klaxonbak file in Files or Drive/)).toBeTruthy();
  expect(screen.queryByPlaceholderText("Backup passphrase")).toBeNull();
  expect(stage).not.toHaveBeenCalled();

  await user.click(openInbox);
  const password = await screen.findByPlaceholderText("Backup passphrase");
  const submit = screen.getByRole("button", { name: "Stage Restore" });
  await user.type(password, "incorrect fixture input");
  await user.click(submit);
  expect(await screen.findByText(/Incorrect passphrase/)).toBeTruthy();
  expect(screen.queryByText(/Restart Klaxon/)).toBeNull();
  await user.clear(password);
  await user.type(password, "correct fixture input");
  await user.click(submit);
  expect(await screen.findByText("Backup from fixture phone staged. Restart Klaxon to finish restoring.")).toBeTruthy();
  expect(stage.mock.calls).toEqual([["incorrect fixture input"], ["correct fixture input"]]);
  expect(screen.queryByPlaceholderText("Backup passphrase")).toBeNull();
  await user.click(openInbox);
  expect((await screen.findByPlaceholderText("Backup passphrase") as HTMLInputElement).value).toBe("");
});
