// The run actions, one list for every driver's and one for those an actions-only driver takes beside them: the type test
// holds them to RunAction's and MoveAction's ops, run_actions.test.mjs to the contracts'.
export const RUN_ACTION_OPS = /** @type {const} */ (["goto", "click", "hover", "fill", "type", "press", "select"]);
export const MOVE_ACTION_OPS = /** @type {const} */ (["scroll", "wait", "back"]);
