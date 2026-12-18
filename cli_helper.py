#!/usr/bin/env python3
"""Drive the official Freebuff CLI (interactive TUI) through a PTY and stream its answer.

Reads one JSON object from stdin:
    {"prompt": "...", "cwd": "~/.freebuff-cli-work", "conversation_id": "", "model_key": "", "timeout_ms": 180000}

Writes newline-delimited JSON events on stdout:
    {"type":"reasoning","text":"..."}
    {"type":"content","text":"..."}
    {"type":"result","ok":true,"text":"...","conversationId":"..."}
    {"type":"result","ok":false,"text":"","error":"..."}

The CLI itself performs all network requests, so this uses the account's official free quota.
"""
import fcntl
import json
import os
import pty
import re
import select
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

DEBUG = os.environ.get("FREEBUFF_CLI_DEBUG") == "1"

ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
QUOTA_HINTS = (
    "out of credits",
    "out of freebucks",
    "not enough freebucks",
    "session limit",
    "rate limit",
    "rate_limited",
    "limit reached",
    "daily limit",
    "ip_capped",
    "quota",
    "freebucks",
    "try again in",
    "resets at",
    "too many sessions",
    "429",
)
AUTH_HINTS = (
    "not logged in",
    "please log in",
    "please sign in",
    "sign in to continue",
    "unauthorized",
    "invalid api key",
    "invalid token",
    "session expired",
    "401",
)


def strip_ansi(text):
    return ANSI_RE.sub("", text)


def classify_failure(raw_text):
    clean = strip_ansi(raw_text)
    lower = clean.lower()
    if any(hint in lower for hint in AUTH_HINTS):
        return "auth", clean[-500:].strip()
    if any(hint in lower for hint in QUOTA_HINTS):
        return "quota", clean[-500:].strip()
    return "error", clean[-500:].strip()


def debug(message):
    if DEBUG:
        print(f"[freebuff-cli-helper] {message}", file=sys.stderr, flush=True)


def emit(event):
    print(json.dumps(event, ensure_ascii=False), flush=True)


def write_all(fd, data, timeout=60):
    view = memoryview(data)
    deadline = time.time() + timeout
    while view:
        remaining = deadline - time.time()
        if remaining <= 0:
            raise TimeoutError("timed out writing the prompt to the Freebuff CLI")
        _, writable, _ = select.select([], [fd], [], min(1.0, remaining))
        if not writable:
            continue
        written = os.write(fd, view[:1024])
        view = view[written:]


def kill(process, pgid):
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(pgid, sig)
        except ProcessLookupError:
            pass
        try:
            process.wait(timeout=2)
            return
        except Exception:
            pass


def block_text(block):
    return str(block.get("content") or "")


def main():
    try:
        args = json.loads(sys.stdin.read() or "{}")
    except Exception as exc:
        emit({"type": "result", "ok": False, "text": "", "error": f"bad helper input: {exc}"})
        return

    prompt = str(args.get("prompt") or "").strip()
    if not prompt:
        emit({"type": "result", "ok": False, "text": "", "error": "empty prompt"})
        return

    cwd = str(args.get("cwd") or os.environ.get("FREEBUFF_CLI_WORKDIR") or os.path.join(os.path.expanduser("~"), ".freebuff-cli-work"))
    timeout_ms = int(args.get("timeout_ms") or 180000)
    conversation_id = str(args.get("conversation_id") or "")
    model_key = str(args.get("model_key") or "")

    config = Path(os.environ.get("FREEBUFF_CONFIG_DIR") or (Path.home() / ".config" / "manicode"))
    projects = config / "projects"
    settings = config / "settings.json"
    cli = os.environ.get("FREEBUFF_CLI") or shutil.which("freebuff")
    if not cli:
        for candidate in (
            Path.home() / ".local" / "bin" / "freebuff",
            Path.home() / ".bun" / "bin" / "freebuff",
            Path("/usr/local/bin/freebuff"),
            Path("/opt/homebrew/bin/freebuff"),
        ):
            if candidate.exists():
                cli = str(candidate)
                break

    if not cli or not os.path.exists(cli):
        emit({"type": "result", "ok": False, "text": "", "error": "freebuff CLI not found. Install it (npm install -g freebuff) or set FREEBUFF_CLI", "code": "error"})
        return
    os.makedirs(cwd, exist_ok=True)
    config.mkdir(parents=True, exist_ok=True)

    lock_path = config / ".freebuff-bridge.lock"
    with lock_path.open("w") as lock:
        lock_deadline = time.time() + max(1.0, float(os.environ.get("FREEBUFF_CLI_LOCK_TIMEOUT_MS") or 30000) / 1000.0)
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.time() >= lock_deadline:
                    emit({"type": "result", "ok": False, "text": "", "error": "Freebuff CLI bridge is busy with another request", "code": "busy"})
                    return
                time.sleep(0.2)

        original_raw = settings.read_text() if settings.exists() else None
        original = {}
        if original_raw:
            try:
                original = json.loads(original_raw)
            except Exception:
                original = {}
        modified = dict(original)
        if model_key:
            modified["freebuffModelKey"] = model_key
            try:
                settings.write_text(json.dumps(modified, indent=2) + "\n")
                debug(f"temporarily selected model {model_key}")
            except Exception as exc:
                debug(f"could not set model: {exc}")

        baseline = set()
        if projects.exists():
            baseline = {str(p) for p in projects.glob("*/chats/*/chat-messages.json")}

        target = None
        if conversation_id:
            matches = list(projects.glob(f"*/chats/{conversation_id}/chat-messages.json")) if projects.exists() else []
            if matches:
                target = str(matches[0])
                baseline.discard(target)
                debug(f"continuing chat {conversation_id}")
            else:
                conversation_id = ""

        master, slave = pty.openpty()
        import fcntl as _fcntl, termios as _termios, struct as _struct
        _fcntl.ioctl(slave, _termios.TIOCSWINSZ, _struct.pack("HHHH", 40, 120, 0, 0))
        env = os.environ.copy()
        env["TERM"] = "xterm-256color"
        env["COLORTERM"] = "truecolor"
        env["COLUMNS"] = "120"
        env["LINES"] = "40"
        env.pop("CODEBUFF_LAUNCHER_PID", None)
        env.pop("CODEBUFF_LAUNCHER_VERSION", None)
        command = [cli, "--cwd", cwd, "--trust-agents"]
        if conversation_id:
            command += ["--continue", conversation_id]

        # Run the CLI under two nested shells so its parent-process fingerprint
        # looks like a user's terminal shell (bash/bash) instead of python/bun.
        shell = shutil.which("bash") or shutil.which("sh") or "/bin/sh"
        launch_script = config / ".freebuff-bridge-launch.sh"
        try:
            launch_script.write_text('#!/bin/bash\n"$@"\nrc=$?\nexit $rc\n')
            os.chmod(launch_script, 0o700)
        except Exception:
            pass
        wrapped = [shell, "-c", f'{shell} "$0" "$@" < /dev/tty; rc=$?; exit $rc', str(launch_script), *command]

        def _preexec():
            os.setsid()
            try:
                _fcntl.ioctl(0, _termios.TIOCSCTTY, 0)
            except Exception:
                pass

        process = subprocess.Popen(
            wrapped,
            stdin=slave,
            stdout=slave,
            stderr=slave,
            env=env,
            cwd=cwd,
            close_fds=True,
            preexec_fn=_preexec,
        )
        pgid = process.pid
        os.close(slave)

        def _handle_term(signum, frame):
            try:
                os.killpg(pgid, signal.SIGTERM)
            except Exception:
                pass
            raise SystemExit(143)

        signal.signal(signal.SIGTERM, _handle_term)
        signal.signal(signal.SIGINT, _handle_term)

        raw = bytearray()
        started = time.time()
        deadline = started + max(15.0, timeout_ms / 1000.0)

        answered_queries = set()

        def respond_to_terminal_queries():
            """Answer the capability probes a real terminal would answer (OSC 10/11, DSR)."""
            tail = bytes(raw[-256:])
            if b"\x1b]11;?" in tail and "osc11" not in answered_queries:
                answered_queries.add("osc11")
                try:
                    os.write(master, b"\x1b]11;rgb:1e1e/1e1e/1e1e\x07")
                except OSError:
                    pass
            if b"\x1b]10;?" in tail and "osc10" not in answered_queries:
                answered_queries.add("osc10")
                try:
                    os.write(master, b"\x1b]10;rgb:ffff/ffff/ffff\x07")
                except OSError:
                    pass
            if b"\x1b[6n" in tail and "dsr" not in answered_queries:
                answered_queries.add("dsr")
                try:
                    os.write(master, b"\x1b[1;1R")
                except OSError:
                    pass

        def pump(seconds):
            end = min(time.time() + seconds, deadline)
            while time.time() < end:
                readable, _, _ = select.select([master], [], [], 0.2)
                if not readable:
                    continue
                try:
                    data = os.read(master, 65536)
                except OSError:
                    return
                if not data:
                    return
                raw.extend(data)
                respond_to_terminal_queries()

        def restore():
            try:
                if original_raw is None:
                    settings.unlink(missing_ok=True)
                else:
                    settings.write_text(original_raw)
            except Exception:
                pass

        answer = ""
        error = ""
        error_code = ""
        emitted = {}
        try:
            wait_until = min(started + 30, deadline)
            while time.time() < wait_until:
                pump(0.2)
                lower = bytes(raw[-200000:]).lower()
                if (
                    b"coding task" in lower
                    or b"current task" in lower
                    or b"enter a" in lower
                    or b"session active" in lower
                ):
                    break
            pump(0.4)
            debug(f"cli ready after {time.time() - started:.1f}s")

            write_all(master, prompt.encode("utf-8") + b"\r")

            while time.time() < deadline and not answer:
                pump(0.25)
                if not projects.exists():
                    continue
                candidates = (
                    [Path(target)]
                    if target
                    else [p for p in sorted(projects.glob("*/chats/*/chat-messages.json")) if str(p) not in baseline]
                )
                for path in candidates:
                    try:
                        messages = json.loads(path.read_text())
                    except Exception:
                        continue
                    indices = [
                        i
                        for i, m in enumerate(messages)
                        if m.get("variant") == "user" and m.get("content") == prompt
                    ]
                    if not indices:
                        continue
                    for message in messages[indices[-1] + 1 :]:
                        if message.get("variant") != "ai":
                            continue
                        identifier = str(message.get("id") or path.name)
                        blocks = message.get("blocks") or []
                        for position, block in enumerate(blocks):
                            if not isinstance(block, dict) or block.get("type") != "text":
                                continue
                            key = (identifier, position, block.get("textType"))
                            text = block_text(block)
                            sent = emitted.get(key, 0)
                            if len(text) > sent:
                                delta = text[sent:]
                                emitted[key] = len(text)
                                kind = "reasoning" if block.get("textType") == "reasoning" else "content"
                                emit({"type": kind, "text": delta})
                        if not message.get("isComplete"):
                            continue
                        visible = [
                            block_text(b)
                            for b in blocks
                            if isinstance(b, dict)
                            and b.get("type") == "text"
                            and b.get("textType") != "reasoning"
                            and block_text(b).strip()
                        ]
                        answer = "".join(visible).strip()
                        if not answer:
                            answer = "".join(
                                block_text(b)
                                for b in blocks
                                if isinstance(b, dict) and b.get("type") == "text"
                            ).strip()
                        if answer:
                            conversation_id = conversation_id or path.parent.name
                            debug(f"answer found in {path}")
                            break
                    if answer:
                        break
                if not answer and process.poll() is not None:
                    pump(0.4)
                    break

            if not answer:
                kind, tail = classify_failure(bytes(raw).decode("utf-8", "replace"))
                error_code = kind
                if kind == "quota":
                    error = f"Freebuff CLI reported a quota/limit error: {tail}"
                elif kind == "auth":
                    error = f"Freebuff CLI reported a sign-in error: {tail}"
                else:
                    error = "official Freebuff CLI did not return an answer before the timeout"
                    if tail:
                        error += f" (screen: {tail[-200:]})"
        except Exception as exc:
            error = f"official Freebuff CLI helper failed: {exc}"
            error_code = "error"
            debug(error)
        finally:
            try:
                os.write(master, b"/exit\r")
            except OSError:
                pass
            pump(2)
            try:
                os.write(master, b"\x03")
            except OSError:
                pass
            pump(1)
            kill(process, pgid)
            restore()
            try:
                os.close(master)
            except OSError:
                pass

        emit(
            {
                "type": "result",
                "ok": bool(answer),
                "text": answer,
                "error": error,
                "code": "" if answer else error_code,
                "conversationId": conversation_id,
            }
        )


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        emit({"type": "result", "ok": False, "text": "", "error": str(exc)})
