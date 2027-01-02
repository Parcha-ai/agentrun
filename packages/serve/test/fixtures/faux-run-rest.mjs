// The model of run-rest.test.mjs: a first message that says `Calls [...]` is the team tool's model (faux-team.mjs), and
// every other run's is the usual faux model (faux-model.mjs).
import team from "./faux-team.mjs";
import reply, { personOf, personText } from "./faux-model.mjs";

export default (context, faux) => (/^Calls \[/m.test(personText(personOf(context)[0])) ? team(context, faux) : reply(context, faux));
