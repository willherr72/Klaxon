import { mount } from "svelte";
import SettingsModal from "../../../src/lib/components/SettingsModal.svelte";

mount(SettingsModal, {
  target: document.querySelector("#settings"),
  props: { open: true, onClose() {} },
});
