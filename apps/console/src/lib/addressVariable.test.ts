import { describe, it } from "vitest";
import { checkAddressVariable, checkClientAddress } from "../../wording";

describe("the name of a server's address", () => {
  it("is the one AgentRun's client reads", () => checkClientAddress());
  it("is never AGENTRUN_URL, wherever the server, the console or a guide says or reads it", () => checkAddressVariable());
});
