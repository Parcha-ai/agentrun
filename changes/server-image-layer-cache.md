---
packages: @parcha/agentrun-serve
kind: feature
---
The server image (`packages/serve/docker/Dockerfile`) rebuilds only the stages whose inputs changed, and a source edit replaces only the image's last, small layers. Before, any edit reinstalled every package, rebuilt every binary and replaced one layer that held the whole tree. The image holds the same files with the same modes, owners and shared inodes as before, less its test files.
- `pnpm install` runs on the lockfiles, the workspace settings and each package's `package.json` alone, which `docker/build-inputs.mjs` cuts from the context. A source edit installs nothing again.
- The console, the computer daemon, phoned and `agentrun-runas` each build in a stage of their own, from their own inputs. An edit to the console leaves the workspace's build cached, and an edit elsewhere leaves the console's.
- The image's `node_modules` is a layer of its own (about 800 MB), laid before the built packages. A source edit keeps it and replaces about 110 MB of layers, in place of one layer of about 950 MB.
- Test files (`*.test.mjs`, `*.test.ts`, `*.test.tsx`) and the console's e2e flows are no longer in the build context, so an edit to tests alone reuses every layer, and they are no longer under `/opt/agentrun` in the image. Test fixtures stay, since build code may import them. The console's own test files stay in the context too: its build type-checks them and its stylesheet is made from them, so an edit to one rebuilds the console's stage alone.
- Go's build cache and npm's cache (for `AGENTRUN_BAKE_HARNESSES`) are BuildKit cache mounts, kept outside every layer. They speed a rebuild only on a builder that keeps them. pnpm's store is not one: on a cache mount pnpm copies each file where it would link it, and the image grows by about 230 MB.
