import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";

export async function requireCachedNsis() {
  // Tauri CLI 2.11.0 downloads missing tools and replaces a mismatched plugin.
  // Check its cache inputs before the bundler can attempt either operation.
  const nsis = join(process.env.LOCALAPPDATA, "tauri", "NSIS");
  const plugin = "Plugins/x86-unicode/additional/nsis_tauri_utils.dll";
  for (const path of [
    "makensis.exe", "Bin/makensis.exe", "Stubs/lzma-x86-unicode", "Stubs/lzma_solid-x86-unicode",
    "Include/MUI2.nsh", "Include/FileFunc.nsh", "Include/x64.nsh", "Include/nsDialogs.nsh",
    "Include/WinMessages.nsh", "Include/Win/COM.nsh", "Include/Win/Propkey.nsh",
    "Include/Win/RestartManager.nsh", plugin,
  ]) {
    await access(join(nsis, path));
  }
  const digest = createHash("sha1").update(await readFile(join(nsis, plugin))).digest("hex");
  if (digest !== "75197fee3c6a814fe035788d1c34ead39349b860") {
    throw new Error("The cached NSIS plugin must match Tauri CLI 2.11.0");
  }
}
