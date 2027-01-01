// Per-run command notes. The run's purge and deletion remove all three.
export const commandResultKey = (id: string) => "command_result:" + id;
export const computerReasonsKey = (id: string) => "computer_reasons:" + id;
export const missedCopyKey = (id: string) => "command_copy_missing:" + id;
