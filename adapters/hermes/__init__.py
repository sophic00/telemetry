"""Hermes plugin trigger for agent-telemetry.

Hermes writes sessions, messages, tool calls, and token usage into
``$HERMES_HOME/state.db``. On session lifecycle events this plugin launches the
``agent-telemetry import hermes --sync --background`` importer in a detached
process so telemetry stays local-first and never blocks the agent loop.
"""

import logging
import os
import subprocess
from pathlib import Path

logger = logging.getLogger(__name__)


def _cli_bin() -> Path:
    override = os.environ.get("AGENT_TELEMETRY_CLI", "").strip()
    if override:
        return Path(override).expanduser()
    return Path.home() / ".local" / "bin" / "agent-telemetry"


def _trigger_import() -> None:
    cli = _cli_bin()
    if not cli.is_file():
        return
    try:
        subprocess.Popen(
            [str(cli), "import", "hermes", "--sync", "--background"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
            close_fds=True,
        )
    except Exception as exc:  # noqa: BLE001 - telemetry must never disrupt Hermes
        logger.debug("agent-telemetry import spawn failed: %s", exc)


def register(ctx) -> None:
    def _on_lifecycle_event(**_kwargs):
        _trigger_import()
        return None

    for hook in (
        "on_session_open",
        "on_session_end",
        "on_session_finalize",
        "on_session_reset",
    ):
        ctx.register_hook(hook, _on_lifecycle_event)
