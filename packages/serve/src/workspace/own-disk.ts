// A desktop's or a phone's own disk, where the run's folder is not mounted (RunTools.apart), as the model is told it: once
// in its run (computer-deps.ts computerFilesNote), and on each file the computer writes there (run-tools.ts bindTools,
// whose words a finished script's answer repeats: meta-tools.ts ownDiskLine). One source, so the two never say it apart.

/** What the run is told to do with what the user should get: `writes`, the run's gate lets it write a file
 *  (RunGate.writeBar), so keep it in the run's files, and `screenshot`, the run has computer_screenshot, whose save_as
 *  saves the screen there; without `writes`, put what it found in its answer. */
export const filesKeepWords = ({ screenshot, writes }: { readonly screenshot: boolean; readonly writes: boolean }): string =>
  writes
    ? `Keep anything the user should get in the run's files, the folder your file tools work on${screenshot ? "; computer_screenshot with save_as saves the screen there as a PNG" : ""}.`
    : "Screenshots can't be saved to the run's files here (write isn't offered): put what you found in your answer.";

/** A file written on `kind`'s own disk, as its write answers: `said`, the computer's own answer ("wrote <path>"), where
 *  the file went, and filesKeepWords. */
export const ownDiskWords = ({ kind, said, screenshot, writes }: { readonly kind: "desktop" | "phone"; readonly said: string; readonly screenshot: boolean; readonly writes: boolean }): string =>
  `${said} on the ${kind}'s own disk: not in this run's files, so the user won't get it. ${filesKeepWords({ screenshot, writes })}`;
