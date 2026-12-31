// faux-browser.mjs with a browser of several tabs behind it: the sessions are the faux vendor's, and the run's driver is the
// raw-CDP driver on pi-browser's fake Chrome (its test/fixtures/fake-tabs.mjs), so each caller can have a tab of its own.
import { cdpDriver } from "@parcha/pi-browser/driver/cdp";
import { fakeTabs } from "../../../pi-browser/test/fixtures/fake-tabs.mjs";
import faux from "./faux-browser.mjs";

/** The one fake Chrome of this process: the test reads its tabs, and closes it. */
export const chrome = await fakeTabs();

export default function browser(...args) {
  const made = faux(...args);
  const connect = made.computer.connect;
  made.computer.connect = async (ref) => {
    const answer = await connect(ref);
    if (answer.ok) answer.value.cdp = { ...answer.value.cdp, url: chrome.url };
    return answer;
  };
  return { computer: made.computer, driver: cdpDriver() };
}
