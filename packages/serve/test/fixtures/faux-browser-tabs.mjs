// faux-browser.mjs with a browser of several tabs behind it: the sessions are the faux vendor's, and the run's driver is the
// raw-CDP driver on pi-browser's fake Chrome (its test/fixtures/fake-tabs.mjs), so each caller can have a tab of its own.
import { cdpDriver } from "@parcha/pi-browser/driver/cdp";
import { fakeTabs } from "../../../pi-browser/test/fixtures/fake-tabs.mjs";
import faux from "./faux-browser.mjs";

/** The latest session's Chrome, so the test can inspect its tabs. */
export let chrome;

export default function browser(...args) {
  const made = faux(...args);
  const browsers = new Map();
  const { create, connect, release } = made.computer;
  made.computer.create = async (...args) => {
    const answer = await create(...args);
    if (answer.ok) {
      chrome = await fakeTabs();
      browsers.set(answer.value.id, chrome);
    }
    return answer;
  };
  made.computer.connect = async (ref) => {
    const answer = await connect(ref);
    if (answer.ok) answer.value.cdp = { ...answer.value.cdp, url: browsers.get(ref.id).url };
    return answer;
  };
  made.computer.release = async (ref) => {
    const answer = await release(ref);
    if (answer.ok) {
      await browsers.get(ref.id)?.close_server();
      browsers.delete(ref.id);
    }
    return answer;
  };
  return { computer: made.computer, driver: cdpDriver() };
}
