package execrun

import (
	"testing"
	"time"
)

// SetStartReportWait shortens the guard's time to answer for this test.
func SetStartReportWait(t *testing.T, wait time.Duration) {
	was := startReportWait
	startReportWait = wait
	t.Cleanup(func() { startReportWait = was })
}

// SetStartHooks runs admitted in Start once it is let in, and started once its program runs, for the test's duration.
func SetStartHooks(t *testing.T, admitted, started func(p Program)) {
	afterAdmit, afterStarted = admitted, started
	t.Cleanup(func() { afterAdmit, afterStarted = nil, nil })
}

// SetEndHooks runs began in EndAll once it refuses new starts, and termed once it has sent every guard SIGTERM, for the
// test's duration; after the test, starts are let in again.
func SetEndHooks(t *testing.T, began, termed func()) {
	endingBegan, guardsTermed = began, termed
	t.Cleanup(func() {
		endingBegan, guardsTermed = nil, nil
		admission.Lock()
		admission.closed = false
		admission.Unlock()
	})
}

// SetGuardHooks runs forked in Start right after a guard's fork, with the registry's lock held, and reaping in follow
// right before it reaps the guard, for the test's duration.
func SetGuardHooks(t *testing.T, forked, reaping func(guardPid int)) {
	afterGuardFork, beforeGuardWait = forked, reaping
	t.Cleanup(func() { afterGuardFork, beforeGuardWait = nil, nil })
}

// SetImageEnvPath has every program's environment read the image's declared env from path, for the test's duration.
func SetImageEnvPath(t *testing.T, path string) {
	was := imageEnvPath
	imageEnvPath = path
	t.Cleanup(func() { imageEnvPath = was })
}

// SetLocaleDir points the locale lookup at the test's installed locales.
func SetLocaleDir(t *testing.T, dir string) {
	was := localeDir
	localeDir = dir
	t.Cleanup(func() { localeDir = was })
}

// SetGuardArgs has Start add what args returns for p to the guard's argv, after GuardCommand, for the test's duration.
func SetGuardArgs(t *testing.T, args func(p Program) []string) {
	guardArgs = args
	t.Cleanup(func() { guardArgs = nil })
}
