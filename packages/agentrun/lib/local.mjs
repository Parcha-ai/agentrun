// The CLI's hand-written commands, which run as they are given beside the generated table's: cli.mjs runs them, and the
// table's generator (scripts/generate-clients.mjs) reads them so no generated command takes one of their names and the
// skill lists them. A command that calls the API names its routes (`route`), which the skill prints.
import { CLAUDE } from "./claude.mjs";
import { CODEX } from "./codex.mjs";
import { DEPLOY, DEPLOY_DELETE, DEPLOY_ROLLBACK } from "./deploy.mjs";
import { DOCTOR } from "./doctor.mjs";
import { EXPORT } from "./export.mjs";
import { GROK } from "./grok.mjs";
import { MUSE } from "./muse.mjs";
import { HARNESS_CHECK, HARNESS_INSTALL, HARNESS_KEYS, HARNESS_SIGN_IN } from "./harness.mjs";
import { SECRETS, WHOAMI } from "./login.mjs";
import { RACE_SHOW, RACE_START } from "./race.mjs";
import { SHARE, SHARE_DELETE } from "./share.mjs";
import { PANES_LS, PANES_RM } from "./panes.mjs";
import { PI } from "./pi.mjs";
import { OPEN, SERVICE, STOP } from "./service.mjs";
import { SKILL_INSTALL, SKILL_READ } from "./skill.mjs";
import { SLACK } from "./slack.mjs";
import { TEAM_RUN } from "./team.mjs";
import { TEMPLATE_EVAL, TEMPLATE_INSTALL, TEMPLATE_VALIDATE } from "./template.mjs";
import { TOOLS_CATALOG } from "./tools.mjs";

export const LOCAL = [...SECRETS, SKILL_INSTALL, SKILL_READ, TEMPLATE_VALIDATE, TEMPLATE_EVAL, TEMPLATE_INSTALL, EXPORT, SHARE, SHARE_DELETE, HARNESS_INSTALL, HARNESS_SIGN_IN, HARNESS_KEYS, HARNESS_CHECK, ...SERVICE, STOP, OPEN, DOCTOR, DEPLOY, DEPLOY_ROLLBACK, DEPLOY_DELETE, RACE_START, RACE_SHOW, TEAM_RUN, WHOAMI, TOOLS_CATALOG, CODEX, CLAUDE, PI, GROK, MUSE, SLACK, PANES_LS, PANES_RM];
