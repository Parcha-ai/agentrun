package daemon

import "testing"

// SetAfterHalfClose runs fn in the bridge right after it half-closes the connection, for the test's duration.
func SetAfterHalfClose(t *testing.T, fn func()) {
	afterHalfClose = fn
	t.Cleanup(func() { afterHalfClose = nil })
}

// SweepAll is what a holder's take does about orphans.
var SweepAll = sweepAll

// BecomeChild and StatusChild are the children of the Become tests, and NoNewPrivsChild the child of
// TestNoNewPrivsHoldsOnEveryThread, run from TestMain.
var (
	BecomeChild     = becomeChild
	StatusChild     = statusChild
	NoNewPrivsChild = noNewPrivsChild
)
