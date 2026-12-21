"""Tests for interactive session and future-harness picker navigation."""

from types import SimpleNamespace
import unittest
from unittest.mock import patch

from prompt_toolkit.input.defaults import create_pipe_input
from prompt_toolkit.output import DummyOutput

from agentrun_connector import picker


class PickerTests(unittest.TestCase):
    def test_empty_harness_remains_visible_and_selectable_for_future_subscription(self):
        candidate = SimpleNamespace(
            id="claude-sess-1",
            harness="claude",
            project_id="proj-1",
            project_label="demo",
            label="Claude demo",
        )
        with create_pipe_input() as pipe_input:
            real_application = picker.Application

            def headless_application(*args, **kwargs):
                kwargs["input"] = pipe_input
                kwargs["output"] = DummyOutput()
                return real_application(*args, **kwargs)

            # Row 0 is Claude (1 session), Row 1 is Codex (0 sessions).
            # Filter for "codex", open Codex, press End + Space to choose future harness subscription,
            # then Tab to review and Enter to confirm.
            pipe_input.send_text("/codex\r\r\x1b[F \t\r")
            with patch.object(picker, "Application", headless_application):
                result = picker.choose_sessions([candidate])
        self.assertEqual(result, ([], [], ["codex"]))
