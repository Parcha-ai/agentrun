package main

// probe-workspace DIR: whether this host lets the runner's user give a pane's CLI a root of its own with DIR at
// /workspace, the way a pane would see its workspace instead of the runner's folder: in a child, a user namespace that
// maps the runner's uid and gid to themselves and a mount namespace in it, a tmpfs root, DIR bound at its /workspace,
// pivot_root into it and its working folder /workspace. It says "workspace namespace: yes", or "no (STEP: ERRNO)" for
// the first step the host refused. It changes nothing a pane runs with: no pane starts in such a root yet. The mounts
// live in the child's namespace and end with it; the root's folder on the host is removed after.

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

// workspaceProbeLine is the child's answer on its stdout, the one line the parent reads.
const workspaceProbeLine = "workspace-namespace: "

func cmdProbeWorkspace(args []string, stdout, stderr io.Writer) int {
	if len(args) != 1 || !filepath.IsAbs(args[0]) {
		say(stderr, "usage: agentrun-jail probe-workspace DIR (an absolute folder)")
		return exitUsage
	}
	if info, err := os.Stat(args[0]); err != nil || !info.IsDir() {
		say(stderr, "probe-workspace: %s is not a folder", args[0])
		return exitUsage
	}
	self, err := os.Executable()
	if err != nil {
		say(stdout, "workspace namespace: no (executable: %s)", errnoName(err))
		return 0
	}
	root, err := os.MkdirTemp("", "agentrun-workspace-probe-")
	if err != nil {
		say(stdout, "workspace namespace: no (root folder: %s)", errnoName(err))
		return 0
	}
	defer os.RemoveAll(root)
	uid, gid := os.Getuid(), os.Getgid()
	cmd := exec.Command(self, "probe-workspace-child", args[0], root)
	cmd.Env = []string{}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Cloneflags:                 syscall.CLONE_NEWUSER | syscall.CLONE_NEWNS,
		UidMappings:                []syscall.SysProcIDMap{{ContainerID: uid, HostID: uid, Size: 1}},
		GidMappings:                []syscall.SysProcIDMap{{ContainerID: gid, HostID: gid, Size: 1}},
		GidMappingsEnableSetgroups: false,
		Pdeathsig:                  syscall.SIGKILL,
	}
	out, err := cmd.Output()
	answer := ""
	for _, line := range strings.Split(string(out), "\n") {
		if strings.HasPrefix(line, workspaceProbeLine) {
			answer = strings.TrimPrefix(line, workspaceProbeLine)
		}
	}
	switch {
	case answer != "":
		say(stdout, "workspace namespace: %s", answer)
	case err != nil:
		// The child never ran its steps: the namespaces themselves were refused (clone, or the id maps).
		say(stdout, "workspace namespace: no (user and mount namespace: %s)", errnoName(err))
	default:
		say(stdout, "workspace namespace: no (the child said nothing)")
	}
	return 0
}

// cmdProbeWorkspaceChild runs in the new namespaces: each step, the first refusal said with its step's name.
func cmdProbeWorkspaceChild(args []string, stdout, stderr io.Writer) int {
	if len(args) != 2 {
		return exitUsage
	}
	dir, root := args[0], args[1]
	no := func(step string, err error) int {
		fmt.Fprintf(stdout, "%sno (%s: %s)\n", workspaceProbeLine, step, errnoName(err))
		return 0
	}
	if err := syscall.Mount("", "/", "", syscall.MS_REC|syscall.MS_PRIVATE, ""); err != nil {
		return no("private mounts", err)
	}
	if err := syscall.Mount("tmpfs", root, "tmpfs", syscall.MS_NOSUID|syscall.MS_NODEV, "size=1m,mode=0700"); err != nil {
		return no("tmpfs root", err)
	}
	for _, name := range []string{"workspace", "old"} {
		if err := os.Mkdir(filepath.Join(root, name), 0o700); err != nil {
			return no("root folders", err)
		}
	}
	if err := syscall.Mount(dir, filepath.Join(root, "workspace"), "", syscall.MS_BIND|syscall.MS_REC, ""); err != nil {
		return no("bind at /workspace", err)
	}
	if err := syscall.PivotRoot(root, filepath.Join(root, "old")); err != nil {
		return no("pivot_root", err)
	}
	if err := syscall.Chdir("/workspace"); err != nil {
		return no("chdir /workspace", err)
	}
	if err := syscall.Unmount("/old", syscall.MNT_DETACH); err != nil {
		return no("detach the old root", err)
	}
	cwd, err := os.Getwd()
	if err != nil {
		return no("getcwd", err)
	}
	if cwd != "/workspace" {
		fmt.Fprintf(stdout, "%sno (getcwd: %s)\n", workspaceProbeLine, cwd)
		return 0
	}
	fmt.Fprintf(stdout, "%syes\n", workspaceProbeLine)
	return 0
}
