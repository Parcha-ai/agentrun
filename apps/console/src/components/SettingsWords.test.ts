import { describe, it } from "vitest";
import { checkSettingsWords } from "../../wording";
import { KEY_GROUPS } from "./KeysPage";
import { SETTINGS_PAGES } from "./Settings";

describe("Settings → X", () => {
  it("names a Settings tab or a keys page group, wherever the server or the console says it", () => {
    checkSettingsWords([...SETTINGS_PAGES, ...KEY_GROUPS]);
  });
});
