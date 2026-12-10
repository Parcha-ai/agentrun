import { describe, expect, it } from "vitest";
import frame from "../public/artifact-frame.html?raw";
import page from "../../../packages/serve/src/page.ts?raw";

// The frame page carries its own policy: served by Vite (dev, preview) or anything else that sends no header, a run's page
// is held as the served console holds it.
describe("artifact-frame.html", () => {
  const meta = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(frame)?.[1];
  const header = /export const ARTIFACT_FRAME_CSP = "([^"]+)"/.exec(page)?.[1];

  it("holds the server's frame policy in a meta tag, all but frame-ancestors (which a meta tag cannot carry)", () => {
    expect(header).toBeDefined();
    expect(meta).toBe(header!.split("; ").filter((d) => !d.startsWith("frame-ancestors")).join("; "));
  });

  it("frames the run's page with nothing allowed: the page runs no script (no policy holds a script's WebRTC)", () => {
    expect(frame).toContain('frame.setAttribute("sandbox", "");');
    expect(frame).not.toMatch(/frame\.setAttribute\("sandbox", "[^"]+"\)/);
  });

  it("puts the policy before the script that frames the run's page", () => {
    expect(frame.indexOf("Content-Security-Policy")).toBeGreaterThan(-1);
    expect(frame.indexOf("Content-Security-Policy")).toBeLessThan(frame.indexOf("<script"));
  });
});
