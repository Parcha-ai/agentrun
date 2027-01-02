import type { RunLaunch } from "../src/run-launch.js";

// A worker must respect these bounds or its start must be refused. Classify any new launch field here
// so it cannot silently bypass the checks in team-rows.ts and trigger-targets.ts.
type MustHold =
  | "features" | "repo" | "maxCostUsd" | "limits" | "raises" | "subagents" | "ceilingUsd" | "hostCap"
  | "toolsLeftOut" | "toolQuotas" | "toolSettings" | "browserSends";
// `egress` has one value, "open", which only widens. A narrower value would be a limit, so it would move to MustHold.
type NoLimit =
  | "packedFolder"
  | "deviceAnswers" | "toldAnswers" | "heldUsageDigest" | "hostScope" | "turnRates" | "initialTurnId" | "mediaProgram"
  | "sdk" | "cli_learning" | "native" | "input" | "operatorSystem" | "title" | "place" | "harness" | "model"
  | "effort" | "onModelKeySpent" | "ownKey" | "capPricing" | "github" | "modelAccess" | "modelAccessMoved"
  | "modelAccessMoves" | "revisionMoves" | "subagentsDefault" | "subagentsOffered" | "plane" | "defaultTools"
  | "approvers" | "documents" | "boxAllow" | "boxAllowSet" | "egress" | "unreadEgress" | "existingComputer"
  | "filesFromRun" | "heldNetwork" | "files" | "filesPlaced" | "sourceProject" | "learning" | "workflowFirst"
  | "replay" | "audit" | "trigger" | "caller" | "inputOrigin" | "followUp" | "archilDisk" | "hold" | "pane"
  | "paneName" | "paneMcpPin" | "paneDiskRegion" | "personDay" | "oneFileSystem" | "oneFileSystemUnread"
  // Extra time for this run alone. A worker starts without its lead's grant.
  | "commandSeconds"
  // What a lead may start and hold open: a worker starts nobody.
  | "teamBounds"
  // Named project folder (inherited by workers in trigger-targets.ts) and mission metadata on the lead.
  | "project" | "mission";

type Classified<Field extends MustHold | NoLimit> = Field;
export type TeamLaunchFields = Classified<keyof RunLaunch>;
