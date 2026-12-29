"""Pure Python stdlib read-only agent-monitor adapter for Hermes interactive CLI/TUI sessions."""

import atexit
from collections import deque
from datetime import datetime, timezone
import hashlib
import json
import os
import re
import select
import socket
import subprocess
import sys
import threading
import time
import uuid

PROTOCOL_VERSION = "1.0"
HARNESS_ID = "hermes"
SOURCE_KIND = "extension"
ADAPTER_VERSION = "1.0.0"
DEFAULT_BLIND_SPOTS = ("approval_state",)

MAX_FRAME_BYTES = 64 * 1024
MAX_QUEUE_ITEMS = 256
DEFAULT_HEARTBEAT_MS = 10000
MIN_RETRY_DELAY_S = 0.15
MAX_RETRY_DELAY_S = 5.0
SOCKET_IO_TIMEOUT_S = 0.25
CLOSE_JOIN_TIMEOUT_S = 0.5

ELLIPSIS = "\u2026"
ELLIPSIS_BYTES = len(ELLIPSIS.encode("utf-8"))

_ALLOWED_PLATFORMS = frozenset(("cli", "tui", "local"))
_DENIED_ROLES = frozenset(("gateway", "serve", "worker", "cron"))
_DENIED_SUBCOMMANDS = frozenset(("gateway", "serve", "dashboard", "cron", "acp", "worker", "daemon"))
_FLAGS_WITH_VALUE = frozenset((
    "-p", "--profile", "-m", "--model", "--provider", "-r", "--resume",
    "-c", "--continue", "--source", "--toolsets", "--cwd", "-w", "--worktree",
    "--interface", "--query", "-q", "--query-file",
))

_SECRET_BEARER_RE = re.compile(r"\bBearer\s+[^\s,;\"']+", re.IGNORECASE)
_SECRET_TOKEN_RE = re.compile(r"\b(?:sk-|gh[pousr]_|github_pat_|AIza)[a-z0-9_-]{12,}", re.IGNORECASE)
_SECRET_URL_AUTH_RE = re.compile(r"(https?://)[^/\s@]+@", re.IGNORECASE)
_SAFE_CODE_RE = re.compile(r"^[a-zA-Z0-9_.-]{1,64}$")

_PROCESS_FP_LOCK = threading.Lock()
_PROCESS_FP_RESOLVED = False
_PROCESS_FP_CACHE = None


def _utc_now_iso():
    now = datetime.now(timezone.utc)
    ms = now.microsecond // 1000
    return now.strftime("%Y-%m-%dT%H:%M:%S") + ".{:03d}Z".format(ms)


def _redact_secrets(value):
    value = _SECRET_BEARER_RE.sub("Bearer [REDACTED]", value)
    value = _SECRET_TOKEN_RE.sub("[REDACTED]", value)
    value = _SECRET_URL_AUTH_RE.sub(r"\1[REDACTED]@", value)
    return value


def _truncate_utf8(value, max_bytes):
    raw = value.encode("utf-8")
    if len(raw) <= max_bytes:
        return value, False
    cut = max(0, max_bytes - ELLIPSIS_BYTES)
    while cut > 0 and (raw[cut] & 0xC0) == 0x80:
        cut -= 1
    return raw[:cut].decode("utf-8", errors="ignore") + ELLIPSIS, True


def _clean_text(value, max_bytes=512, redact=True):
    if not isinstance(value, str):
        return None
    stripped = value.strip()
    if not stripped:
        return None
    if redact:
        stripped = _redact_secrets(stripped)
    truncated, _ = _truncate_utf8(stripped, max_bytes)
    return truncated if truncated.strip() else None


def _clean_opaque_id(value, max_bytes=128):
    if not isinstance(value, str):
        return None
    stripped = value.strip()
    if not stripped:
        return None
    if len(stripped.encode("utf-8")) <= max_bytes:
        return stripped
    return "sha256:" + hashlib.sha256(stripped.encode("utf-8")).hexdigest()


def _scoped_instance_id(raw_id):
    if not isinstance(raw_id, str):
        return None
    stripped = raw_id.strip()
    if not stripped:
        return None
    prefix = HARNESS_ID + ":"
    candidate = prefix + stripped
    if len(candidate.encode("utf-8")) <= 256:
        return candidate
    return prefix + "sha256:" + hashlib.sha256(stripped.encode("utf-8")).hexdigest()


def _is_monitor_disabled(env=None):
    mapping = os.environ if env is None else env
    val = mapping.get("AGENT_MONITOR_DISABLED")
    return val in ("1", "true")


def _discover_socket_path(env=None):
    mapping = os.environ if env is None else env
    explicit = (mapping.get("AGENT_MONITOR_SOCKET") or "").strip()
    if explicit:
        return explicit
    xdg = (mapping.get("XDG_RUNTIME_DIR") or "").strip()
    if xdg:
        return os.path.join(xdg, "agent-monitor", "ingest.sock")
    home = (mapping.get("HOME") or "").strip() or os.path.expanduser("~")
    return os.path.join(home, ".agent-monitor", "ingest.sock")


def _is_tty(stream):
    try:
        return bool(stream is not None and hasattr(stream, "isatty") and stream.isatty())
    except Exception:
        return False


def _call_optional(obj, attr):
    try:
        fn = getattr(obj, attr, None)
        if callable(fn):
            return fn()
    except Exception:
        return None
    return None


def _has_denied_cli_args(argv):
    if not argv:
        return False
    skip_next = False
    seen_subcommand = False
    for idx, raw in enumerate(argv):
        if not isinstance(raw, str):
            continue
        if raw == "--":
            break
        if skip_next:
            skip_next = False
            continue
        if raw in ("-q", "--query", "--query-file", "-z", "--oneshot"):
            return True
        if raw.startswith("--query=") or raw.startswith("--query-file="):
            return True
        if raw.startswith("--source="):
            source_val = raw.split("=", 1)[1].strip().lower()
            if source_val in ("tool", "cron", "gateway", "webhook", "api"):
                return True
            continue
        if raw == "--source":
            if idx + 1 < len(argv) and isinstance(argv[idx + 1], str):
                source_val = argv[idx + 1].strip().lower()
                if source_val in ("tool", "cron", "gateway", "webhook", "api"):
                    return True
            skip_next = True
            continue
        if raw in _FLAGS_WITH_VALUE:
            skip_next = True
            continue
        if raw.startswith("-"):
            continue
        if not seen_subcommand:
            seen_subcommand = True
            if raw.strip().lower() in _DENIED_SUBCOMMANDS:
                return True
    return False


def _is_interactive_process(ctx, env=None, argv=None):
    mapping = os.environ if env is None else env
    if _is_monitor_disabled(mapping):
        return False
    if mapping.get("_HERMES_GATEWAY") == "1":
        return False
    if (mapping.get("HERMES_KANBAN_TASK") or "").strip():
        return False
    if (mapping.get("HERMES_CRON_JOB") or "").strip() or (mapping.get("HERMES_CRON_EXECUTION") or "").strip():
        return False

    role = _call_optional(ctx, "process_role")
    role_norm = role.strip().lower() if isinstance(role, str) else ""
    if role_norm in _DENIED_ROLES:
        return False

    if _call_optional(ctx, "current_cron_execution") is not None:
        return False

    cli_args = list(sys.argv[1:]) if argv is None else list(argv)
    if _has_denied_cli_args(cli_args):
        return False

    if role_norm == "tui":
        return True
    if mapping.get("HERMES_GATEWAY_SESSION") == "1":
        return True

    if mapping.get("HERMES_INTERACTIVE") == "1":
        return True
    return _is_tty(sys.stdin) and _is_tty(sys.stdout)


def _get_process_fingerprint():
    global _PROCESS_FP_RESOLVED, _PROCESS_FP_CACHE
    with _PROCESS_FP_LOCK:
        if _PROCESS_FP_RESOLVED:
            return dict(_PROCESS_FP_CACHE) if _PROCESS_FP_CACHE else None
        _PROCESS_FP_RESOLVED = True
        pid = os.getpid()
        try:
            proc = subprocess.run(
                ["ps", "-p", str(pid), "-o", "lstart=,stat="],
                env={"PATH": "/bin:/usr/bin", "LC_ALL": "C", "TZ": "UTC"},
                capture_output=True,
                text=True,
                timeout=0.5,
                check=False,
            )
            out = (proc.stdout or "").strip()
            if out:
                parts = out.split()
                if len(parts) >= 6 and not parts[-1].startswith("Z"):
                    lstart_str = " ".join(parts[:-1])
                    dt = datetime.strptime(lstart_str, "%a %b %d %H:%M:%S %Y").replace(tzinfo=timezone.utc)
                    _PROCESS_FP_CACHE = {
                        "pid": pid,
                        "started_at": dt.strftime("%Y-%m-%dT%H:%M:%S.000Z"),
                        "shared": False,
                    }
        except Exception:
            _PROCESS_FP_CACHE = None
        return dict(_PROCESS_FP_CACHE) if _PROCESS_FP_CACHE else None


def _safe_cwd(kwargs):
    cwd = _clean_text(kwargs.get("cwd"), max_bytes=1024, redact=False)
    if cwd:
        return cwd
    try:
        return _clean_text(os.getcwd(), max_bytes=1024, redact=False)
    except Exception:
        return None


def _classify_error_kind(kwargs):
    tokens = []
    for key in ("turn_exit_reason", "error_type", "error_code"):
        val = kwargs.get(key)
        if isinstance(val, str) and val.strip():
            tokens.append(val.strip().lower())
    joined = " ".join(tokens)
    if any(k in joined for k in ("quota", "rate_limit", "ratelimit", "budget", "credit")):
        return "quota_exhausted"
    if any(k in joined for k in ("api", "http", "provider", "network", "timeout", "upstream")):
        return "api_error"
    return "runtime_error"


class _SessionRow:
    __slots__ = (
        "session_id",
        "instance_id",
        "state",
        "reason",
        "lifecycle",
        "occurred_at",
        "turn_id",
        "process",
        "metadata",
        "topology",
        "blockers",
        "active_tool_calls",
        "is_subagent",
        "parent_instance_id",
    )

    def __init__(self, session_id, instance_id, process=None, metadata=None, topology=None, is_subagent=False, parent_instance_id=None):
        self.session_id = session_id
        self.instance_id = instance_id
        self.state = "idle"
        self.reason = "initialized"
        self.lifecycle = "alive"
        self.occurred_at = _utc_now_iso()
        self.turn_id = None
        self.process = process
        self.metadata = dict(metadata) if metadata else {}
        self.topology = dict(topology) if topology else None
        self.blockers = {}
        self.active_tool_calls = set()
        self.is_subagent = is_subagent
        self.parent_instance_id = parent_instance_id

    def to_snapshot(self):
        pending = list(self.blockers.values())
        payload = {
            "primary_state": "waiting_input" if pending else self.state,
            "reason": pending[0]["kind"] if pending else self.reason,
            "lifecycle": self.lifecycle,
            "pending_blockers": pending,
            "blind_spots": list(DEFAULT_BLIND_SPOTS),
        }
        if self.process is not None:
            payload["process"] = dict(self.process)
        if self.metadata:
            payload["metadata"] = dict(self.metadata)
        if self.topology:
            payload["topology"] = dict(self.topology)
        return {
            "type": "state.snapshot",
            "instance_id": self.instance_id,
            "occurred_at": self.occurred_at,
            "payload": payload,
        }


class _PersistentUdsClient:
    """Non-blocking background UDS NDJSON writer speaking Agent Monitor v1."""

    def __init__(self, socket_path, snapshot_provider, heartbeat_ms=DEFAULT_HEARTBEAT_MS):
        self._socket_path = socket_path
        self._snapshot_provider = snapshot_provider
        self._heartbeat_ms = max(1000, int(heartbeat_ms))
        self._adapter_id = "{}-{}-{}".format(HARNESS_ID, os.getpid(), uuid.uuid4().hex[:8])
        self._adapter_epoch = str(uuid.uuid4())
        self._lock = threading.Lock()
        self._queue = deque()
        self._dropped_count = 0
        self._closing = False
        self._seq = 0
        self._first_connect = True

        self._wake_r, self._wake_w = socket.socketpair()
        self._wake_r.setblocking(False)
        self._wake_w.setblocking(False)

        self._thread = threading.Thread(
            target=self._run,
            name="agent-monitor-hermes-uds",
            daemon=True,
        )
        self._thread.start()

    def _wake(self):
        try:
            self._wake_w.send(b"x")
        except Exception:
            pass

    def _drain_wake(self):
        try:
            while self._wake_r.recv(64):
                pass
        except Exception:
            pass

    def send(self, message):
        with self._lock:
            if self._closing:
                return
            if len(self._queue) >= MAX_QUEUE_ITEMS:
                self._queue.popleft()
                self._dropped_count += 1
            self._queue.append(message)
        self._wake()

    def close(self):
        with self._lock:
            if self._closing:
                return
            self._closing = True
        self._wake()
        try:
            self._thread.join(timeout=CLOSE_JOIN_TIMEOUT_S)
        except Exception:
            pass
        for s in (self._wake_r, self._wake_w):
            try:
                s.close()
            except Exception:
                pass

    def _encode_frame(self, message):
        self._seq += 1
        msg_type = message["type"]
        frame = {
            "protocol_version": PROTOCOL_VERSION,
            "type": msg_type,
            "event_id": str(uuid.uuid4()),
            "occurred_at": message.get("occurred_at") or _utc_now_iso(),
            "adapter_id": self._adapter_id,
            "harness": HARNESS_ID,
            "source_kind": SOURCE_KIND,
            "seq": self._seq,
            "payload": message.get("payload", {}),
        }
        if not msg_type.startswith("adapter."):
            instance_id = message.get("instance_id")
            if not instance_id:
                return None
            frame["instance_id"] = instance_id
        try:
            raw = (json.dumps(frame, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
        except Exception:
            return None
        if len(raw) > MAX_FRAME_BYTES:
            return None
        return raw

    def _write_message(self, sock, message):
        raw = self._encode_frame(message)
        if raw is None:
            return True
        sock.sendall(raw)
        return True

    def _connect_and_handshake(self):
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(SOCKET_IO_TIMEOUT_S)
        try:
            sock.connect(self._socket_path)
            is_bootstrap = self._first_connect
            self._first_connect = False

            self._write_message(sock, {
                "type": "adapter.hello",
                "payload": {
                    "connection_mode": "persistent",
                    "adapter_epoch": self._adapter_epoch,
                    "adapter_version": ADAPTER_VERSION,
                    "pid": os.getpid(),
                    "default_blind_spots": list(DEFAULT_BLIND_SPOTS),
                },
            })

            reason = "bootstrap" if is_bootstrap else "reconnect"
            if is_bootstrap:
                snapshots = []
            else:
                with self._lock:
                    self._queue.clear()
                snapshots = self._snapshot_provider() or []

            sync_id = str(uuid.uuid4())
            self._write_message(sock, {
                "type": "adapter.sync_start",
                "payload": {
                    "sync_id": sync_id,
                    "reason": reason,
                    "scope": "full",
                },
            })
            sent_count = 0
            for snap in snapshots:
                if snap.get("type") != "state.snapshot":
                    continue
                payload = dict(snap.get("payload", {}))
                payload["sync_id"] = sync_id
                self._write_message(sock, {
                    "type": "state.snapshot",
                    "instance_id": snap.get("instance_id"),
                    "occurred_at": snap.get("occurred_at") or _utc_now_iso(),
                    "payload": payload,
                })
                sent_count += 1
            self._write_message(sock, {
                "type": "adapter.sync_end",
                "payload": {
                    "sync_id": sync_id,
                    "reason": reason,
                    "scope": "full",
                    "snapshot_count": sent_count,
                },
            })
            return sock
        except Exception:
            try:
                sock.close()
            except Exception:
                pass
            return None

    def _run(self):
        sock = None
        retry_delay = MIN_RETRY_DELAY_S
        next_retry_at = 0.0
        next_heartbeat_at = time.monotonic() + (self._heartbeat_ms / 1000.0)

        while True:
            with self._lock:
                closing = self._closing
                has_pending = bool(self._queue)

            if sock is None:
                if closing and not has_pending:
                    return
                now = time.monotonic()
                if now >= next_retry_at:
                    sock = self._connect_and_handshake()
                    if sock is not None:
                        retry_delay = MIN_RETRY_DELAY_S
                        next_heartbeat_at = time.monotonic() + (self._heartbeat_ms / 1000.0)
                        continue
                    if closing:
                        return
                    next_retry_at = time.monotonic() + retry_delay
                    retry_delay = min(MAX_RETRY_DELAY_S, retry_delay * 2.0)

                wait_s = max(0.01, next_retry_at - time.monotonic())
                try:
                    select.select([self._wake_r], [], [], wait_s)
                    self._drain_wake()
                except Exception:
                    return
                continue

            # Connected: drain pending messages
            try:
                while True:
                    with self._lock:
                        if not self._queue:
                            break
                        msg = self._queue.popleft()
                    self._write_message(sock, msg)

                with self._lock:
                    closing_now = self._closing
                    still_pending = bool(self._queue)
                if closing_now and not still_pending:
                    self._write_message(sock, {"type": "adapter.bye", "payload": {}})
                    try:
                        sock.shutdown(socket.SHUT_WR)
                    except Exception:
                        pass
                    sock.close()
                    return

                now = time.monotonic()
                if now >= next_heartbeat_at:
                    snapshots = self._snapshot_provider() or []
                    if snapshots:
                        with self._lock:
                            dropped = self._dropped_count
                            self._dropped_count = 0
                        self._write_message(sock, {
                            "type": "adapter.heartbeat",
                            "payload": {
                                "interval_ms": self._heartbeat_ms,
                                "active_instance_count": len(snapshots),
                                "dropped_count": dropped,
                            },
                        })
                    next_heartbeat_at = time.monotonic() + (self._heartbeat_ms / 1000.0)

                wait_s = max(0.02, next_heartbeat_at - time.monotonic())
                readable, _, _ = select.select([self._wake_r, sock], [], [], wait_s)
                if self._wake_r in readable:
                    self._drain_wake()
                if sock in readable:
                    data = sock.recv(1)
                    if not data:
                        raise ConnectionResetError("monitor closed connection")
            except Exception:
                try:
                    sock.close()
                except Exception:
                    pass
                sock = None
                next_retry_at = time.monotonic() + retry_delay
                retry_delay = min(MAX_RETRY_DELAY_S, retry_delay * 2.0)


class _HermesObserver:
    def __init__(self, ctx):
        self._ctx = ctx
        self._lock = threading.Lock()
        self._client = None
        self._closed = False
        self._active = {}               # instance_id -> _SessionRow
        self._by_session_id = {}        # session_id -> instance_id
        self._by_subagent_id = {}       # child_subagent_id -> instance_id
        self._children_by_parent = {}   # parent_instance_id -> [child_instance_id]
        self._ignored_sessions = set()
        self._harness_version = _clean_text(getattr(ctx, "hermes_version", None), max_bytes=64, redact=False)

    def _ensure_client_locked(self):
        if self._closed:
            return None
        if self._client is None:
            socket_path = _discover_socket_path()
            heartbeat_ms = DEFAULT_HEARTBEAT_MS
            raw_hb = (os.environ.get("AGENT_MONITOR_HERMES_HEARTBEAT_MS") or "").strip()
            if raw_hb.isdigit():
                heartbeat_ms = max(1000, int(raw_hb))
            self._client = _PersistentUdsClient(
                socket_path=socket_path,
                snapshot_provider=self._snapshot_list,
                heartbeat_ms=heartbeat_ms,
            )
        return self._client

    def _snapshot_list(self):
        with self._lock:
            return [row.to_snapshot() for row in self._active.values() if row.lifecycle == "alive"]

    def _is_event_allowed_locked(self, kwargs):
        if self._closed:
            return False
        if _is_monitor_disabled():
            return False
        if _call_optional(self._ctx, "current_cron_execution") is not None:
            return False

        sid = self._extract_session_id(kwargs)
        platform = kwargs.get("platform")
        if isinstance(platform, str) and platform.strip():
            if platform.strip().lower() not in _ALLOWED_PLATFORMS:
                if sid:
                    self._ignored_sessions.add(sid)
                return False

        if sid and sid in self._ignored_sessions:
            return False
        return True

    def _extract_session_id(self, kwargs):
        for key in ("session_id", "conversation_id", "session_key"):
            val = kwargs.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
        return None

    def _resolve_existing_row_locked(self, kwargs):
        sid = self._extract_session_id(kwargs)
        if sid:
            inst_id = self._by_session_id.get(sid)
            if inst_id and inst_id in self._active:
                return self._active[inst_id]
        # Fallback when an older Hermes build omits session_id on a single-session tool hook.
        roots = [row for row in self._active.values() if not row.is_subagent and row.lifecycle == "alive"]
        if len(roots) == 1:
            return roots[0]
        return None

    def _update_metadata_locked(self, row, kwargs):
        updated = {}
        cwd = _safe_cwd(kwargs)
        if cwd and row.metadata.get("cwd") != cwd:
            row.metadata["cwd"] = cwd
            updated["cwd"] = cwd
        ws = _clean_text(kwargs.get("workspace_root"), max_bytes=1024, redact=False)
        if ws and row.metadata.get("workspace_root") != ws:
            row.metadata["workspace_root"] = ws
            updated["workspace_root"] = ws
        model = _clean_text(kwargs.get("model"), max_bytes=128, redact=False)
        if model and row.metadata.get("model") != model:
            row.metadata["model"] = model
            updated["model"] = model
        for title_key in ("title", "session_title", "session_name"):
            title = _clean_text(kwargs.get(title_key), max_bytes=512, redact=True)
            if title:
                if row.metadata.get("title") != title:
                    row.metadata["title"] = title
                    updated["title"] = title
                break
        if self._harness_version and "harness_version" not in row.metadata:
            row.metadata["harness_version"] = self._harness_version
            updated["harness_version"] = self._harness_version
        return updated

    def _send_locked(self, row, msg_type, payload=None):
        client = self._ensure_client_locked()
        if client is None:
            return
        row.occurred_at = _utc_now_iso()
        client.send({
            "type": msg_type,
            "instance_id": row.instance_id,
            "occurred_at": row.occurred_at,
            "payload": payload if payload is not None else {},
        })

    def _ensure_session_started_locked(self, kwargs, default_sid=None):
        sid = self._extract_session_id(kwargs) or default_sid
        if not sid:
            return None
        if sid in self._ignored_sessions:
            return None

        existing_id = self._by_session_id.get(sid)
        if existing_id and existing_id in self._active:
            row = self._active[existing_id]
            self._update_metadata_locked(row, kwargs)
            return row

        instance_id = _scoped_instance_id(sid)
        if not instance_id:
            return None

        parent_sid = kwargs.get("parent_session_id")
        parent_instance_id = None
        topology = None
        is_subagent = False
        if isinstance(parent_sid, str) and parent_sid.strip() and parent_sid.strip() != sid:
            parent_instance_id = _scoped_instance_id(parent_sid.strip())
            if parent_instance_id:
                is_subagent = True
                topology = {
                    "parent_instance_id": parent_instance_id,
                    "role": "subagent",
                    "link_confidence": "explicit",
                }

        process = None if is_subagent else _get_process_fingerprint()
        row = _SessionRow(
            session_id=sid,
            instance_id=instance_id,
            process=process,
            topology=topology,
            is_subagent=is_subagent,
            parent_instance_id=parent_instance_id,
        )
        self._update_metadata_locked(row, kwargs)

        # Ensure transport starts BEFORE adding to active so bootstrap sync is empty
        # and instance.started is delivered right after sync_end.
        self._ensure_client_locked()
        self._active[instance_id] = row
        self._by_session_id[sid] = instance_id
        if parent_instance_id:
            self._children_by_parent.setdefault(parent_instance_id, []).append(instance_id)

        payload = {
            "initial_reason": "initialized",
            "blind_spots": list(DEFAULT_BLIND_SPOTS),
        }
        if row.process is not None:
            payload["process"] = dict(row.process)
        if row.metadata:
            payload["metadata"] = dict(row.metadata)
        if row.topology:
            payload["topology"] = dict(row.topology)
        self._send_locked(row, "instance.started", payload)
        return row

    def _end_row_locked(self, row, reason="exited", fatal_error_kind=None):
        if row.lifecycle == "ended":
            return
        # End any living children owned by this parent first.
        for child_id in list(self._children_by_parent.pop(row.instance_id, [])):
            child = self._active.get(child_id)
            if child is not None and child.lifecycle == "alive":
                self._end_row_locked(child, reason="exited")

        row.blockers.clear()
        row.active_tool_calls.clear()
        row.lifecycle = "ended"
        if fatal_error_kind:
            row.state = "error"
            row.reason = fatal_error_kind
            self._send_locked(row, "error.occurred", {"kind": fatal_error_kind, "fatal": True})
        else:
            row.state = "finished"
            row.reason = reason
            payload = {"reason": reason}
            if row.process is not None:
                payload["process"] = dict(row.process)
            self._send_locked(row, "instance.ended", payload)

        self._active.pop(row.instance_id, None)
        if row.session_id and self._by_session_id.get(row.session_id) == row.instance_id:
            self._by_session_id.pop(row.session_id, None)
        for sub_key, mapped_id in list(self._by_subagent_id.items()):
            if mapped_id == row.instance_id:
                self._by_subagent_id.pop(sub_key, None)
        if row.parent_instance_id and row.parent_instance_id in self._children_by_parent:
            children = self._children_by_parent[row.parent_instance_id]
            if row.instance_id in children:
                children.remove(row.instance_id)

    def on_session_start(self, **kwargs):
        with self._lock:
            if not self._is_event_allowed_locked(kwargs):
                return
            self._ensure_session_started_locked(kwargs)

    def on_pre_llm_call(self, **kwargs):
        with self._lock:
            if not self._is_event_allowed_locked(kwargs):
                return
            row = self._ensure_session_started_locked(kwargs)
            if row is None:
                return

            # Attach explicit parent topology if child was created before parent link was known.
            parent_sid = kwargs.get("parent_session_id")
            if isinstance(parent_sid, str) and parent_sid.strip() and parent_sid.strip() != row.session_id:
                parent_inst = _scoped_instance_id(parent_sid.strip())
                if parent_inst and not row.parent_instance_id:
                    row.parent_instance_id = parent_inst
                    row.is_subagent = True
                    row.topology = {
                        "parent_instance_id": parent_inst,
                        "role": "subagent",
                        "link_confidence": "explicit",
                    }
                    self._children_by_parent.setdefault(parent_inst, []).append(row.instance_id)
                    self._send_locked(row, "topology.linked", dict(row.topology))

            turn_id = _clean_opaque_id(kwargs.get("turn_id"))
            updated_meta = self._update_metadata_locked(row, kwargs)
            same_active_turn = (
                row.state == "working"
                and turn_id is not None
                and row.turn_id == turn_id
            )
            if same_active_turn:
                payload = {}
                if turn_id:
                    payload["turn_id"] = turn_id
                if updated_meta:
                    payload["metadata"] = updated_meta
                self._send_locked(row, "turn.activity", payload)
                return

            row.turn_id = turn_id
            row.state = "working"
            row.reason = "running"
            row.blockers.clear()
            row.active_tool_calls.clear()
            payload = {}
            if turn_id:
                payload["turn_id"] = turn_id
            if row.process is not None:
                payload["process"] = dict(row.process)
            if row.metadata:
                payload["metadata"] = dict(row.metadata)
            self._send_locked(row, "turn.started", payload)

    def on_tool_begin(self, **kwargs):
        with self._lock:
            if not self._is_event_allowed_locked(kwargs):
                return
            row = self._resolve_existing_row_locked(kwargs)
            if row is None:
                row = self._ensure_session_started_locked(kwargs)
            if row is None:
                return

            tool_name = _clean_text(kwargs.get("tool_name"), max_bytes=128, redact=False)
            tool_call_id = _clean_opaque_id(kwargs.get("tool_call_id"), max_bytes=96)
            turn_id = _clean_opaque_id(kwargs.get("turn_id")) or row.turn_id

            if tool_name == "clarify":
                blocker_id = "clarify:" + tool_call_id if tool_call_id else "clarify"
                if len(blocker_id.encode("utf-8")) > 128:
                    blocker_id = "clarify:" + hashlib.sha256(blocker_id.encode("utf-8")).hexdigest()[:32]
                if blocker_id in row.blockers:
                    return
                if row.state not in ("working", "waiting_input"):
                    row.state = "working"
                    row.reason = "running"
                    start_payload = {}
                    if turn_id:
                        start_payload["turn_id"] = turn_id
                    self._send_locked(row, "turn.started", start_payload)
                requested_at = _utc_now_iso()
                row.blockers[blocker_id] = {
                    "blocker_id": blocker_id,
                    "kind": "user_question",
                    "tool_name": "clarify",
                    "requested_at": requested_at,
                }
                row.state = "waiting_input"
                row.reason = "user_question"
                req_payload = {
                    "blocker_id": blocker_id,
                    "kind": "user_question",
                    "tool_name": "clarify",
                }
                if row.process is not None:
                    req_payload["process"] = dict(row.process)
                self._send_locked(row, "hitl.requested", req_payload)
                return

            if tool_call_id:
                if tool_call_id in row.active_tool_calls:
                    return
                if len(row.active_tool_calls) > 256:
                    row.active_tool_calls.clear()
                row.active_tool_calls.add(tool_call_id)

            if row.state not in ("working", "waiting_input"):
                row.state = "working"
                row.reason = "running"
                start_payload = {}
                if turn_id:
                    start_payload["turn_id"] = turn_id
                self._send_locked(row, "turn.started", start_payload)

            activity_payload = {}
            if turn_id:
                activity_payload["turn_id"] = turn_id
            if tool_name:
                activity_payload["tool_name"] = tool_name
            self._send_locked(row, "turn.activity", activity_payload)

    def on_post_tool_call(self, **kwargs):
        with self._lock:
            if not self._is_event_allowed_locked(kwargs):
                return
            row = self._resolve_existing_row_locked(kwargs)
            if row is None:
                return

            tool_name = _clean_text(kwargs.get("tool_name"), max_bytes=128, redact=False)
            tool_call_id = _clean_opaque_id(kwargs.get("tool_call_id"), max_bytes=96)
            if tool_call_id:
                row.active_tool_calls.discard(tool_call_id)

            if tool_name != "clarify":
                return

            blocker_id = "clarify:" + tool_call_id if tool_call_id else "clarify"
            if len(blocker_id.encode("utf-8")) > 128:
                blocker_id = "clarify:" + hashlib.sha256(blocker_id.encode("utf-8")).hexdigest()[:32]

            resolved_id = None
            if blocker_id in row.blockers:
                resolved_id = blocker_id
            elif not tool_call_id and row.blockers:
                for key in list(row.blockers.keys()):
                    if key == "clarify" or key.startswith("clarify:"):
                        resolved_id = key
                        break
            if resolved_id is None:
                return

            row.blockers.pop(resolved_id, None)
            status = kwargs.get("status")
            resolution = "answered" if status in (None, "", "ok") else "dismissed"
            if row.blockers:
                row.state = "waiting_input"
                row.reason = next(iter(row.blockers.values()))["kind"]
            else:
                row.state = "working"
                row.reason = "running"
            self._send_locked(row, "hitl.resolved", {
                "blocker_id": resolved_id,
                "kind": "user_question",
                "resolution": resolution,
            })

    def on_post_llm_call(self, **kwargs):
        with self._lock:
            if not self._is_event_allowed_locked(kwargs):
                return
            if kwargs.get("side_question_token"):
                return
            row = self._resolve_existing_row_locked(kwargs)
            if row is None or row.state != "working" or row.blockers:
                return
            turn_id = _clean_opaque_id(kwargs.get("turn_id")) or row.turn_id
            row.state = "finished"
            row.reason = "turn_completed"
            payload = {"skip_classifier": True}
            if turn_id:
                payload["turn_id"] = turn_id
            if row.metadata:
                payload["metadata"] = dict(row.metadata)
            self._send_locked(row, "turn.ended", payload)

    def on_session_end(self, **kwargs):
        with self._lock:
            if not self._is_event_allowed_locked(kwargs):
                return
            row = self._resolve_existing_row_locked(kwargs)
            if row is None:
                return

            reason_arg = kwargs.get("reason")
            reason_str = reason_arg.strip().lower() if isinstance(reason_arg, str) else ""
            explicit_close = bool(
                kwargs.get("session_closed")
                or kwargs.get("final")
                or kwargs.get("exited")
                or reason_str in ("exit", "exited", "quit", "closed", "shutdown", "reset")
            )
            has_turn_flags = any(
                key in kwargs for key in ("completed", "failed", "interrupted", "turn_exit_reason")
            )

            if explicit_close or not has_turn_flags:
                end_reason = "cancelled" if kwargs.get("interrupted") is True else "exited"
                self._end_row_locked(row, reason=end_reason)
                return

            row.blockers.clear()
            row.active_tool_calls.clear()
            turn_id = _clean_opaque_id(kwargs.get("turn_id")) or row.turn_id
            exit_reason = kwargs.get("turn_exit_reason")
            exit_lower = exit_reason.strip().lower() if isinstance(exit_reason, str) else ""

            if kwargs.get("interrupted") is True or "interrupt" in exit_lower or "cancel" in exit_lower:
                if row.state != "idle" or row.reason != "user_interrupted":
                    row.state = "idle"
                    row.reason = "user_interrupted"
                    payload = {}
                    if turn_id:
                        payload["turn_id"] = turn_id
                    self._send_locked(row, "turn.interrupted", payload)
                return

            if kwargs.get("failed") is True or any(tok in exit_lower for tok in ("error", "fail", "quota", "limit", "crash")):
                kind = _classify_error_kind(kwargs)
                row.state = "error"
                row.reason = kind
                payload = {"kind": kind, "fatal": False}
                if isinstance(exit_reason, str) and _SAFE_CODE_RE.match(exit_reason.strip()):
                    payload["error_code"] = exit_reason.strip()
                self._send_locked(row, "error.occurred", payload)
                return

            if row.state != "finished":
                row.state = "finished"
                row.reason = "turn_completed"
                payload = {"skip_classifier": True}
                if turn_id:
                    payload["turn_id"] = turn_id
                if row.metadata:
                    payload["metadata"] = dict(row.metadata)
                self._send_locked(row, "turn.ended", payload)

    def on_agent_loop_stopped(self, **kwargs):
        with self._lock:
            if not self._is_event_allowed_locked(kwargs):
                return
            row = self._resolve_existing_row_locked(kwargs)
            if row is None or row.state not in ("working", "waiting_input"):
                return
            row.blockers.clear()
            row.active_tool_calls.clear()
            row.state = "idle"
            row.reason = "user_interrupted"
            payload = {}
            if row.turn_id:
                payload["turn_id"] = row.turn_id
            self._send_locked(row, "turn.interrupted", payload)

    def on_session_teardown(self, **kwargs):
        with self._lock:
            if not self._is_event_allowed_locked(kwargs):
                return
            row = self._resolve_existing_row_locked(kwargs)
            if row is None:
                return
            self._end_row_locked(row, reason="exited")

    def on_subagent_start(self, **kwargs):
        with self._lock:
            if not self._is_event_allowed_locked(kwargs):
                return
            parent_sid = kwargs.get("parent_session_id")
            parent_sid_clean = parent_sid.strip() if isinstance(parent_sid, str) and parent_sid.strip() else None
            if parent_sid_clean and parent_sid_clean in self._ignored_sessions:
                return

            parent_instance_id = None
            if parent_sid_clean:
                parent_instance_id = self._by_session_id.get(parent_sid_clean) or _scoped_instance_id(parent_sid_clean)
            else:
                roots = [r for r in self._active.values() if not r.is_subagent and r.lifecycle == "alive"]
                if len(roots) == 1:
                    parent_instance_id = roots[0].instance_id
            if not parent_instance_id:
                return

            child_sid = kwargs.get("child_session_id")
            child_sid_clean = child_sid.strip() if isinstance(child_sid, str) and child_sid.strip() else None
            child_sub_id = kwargs.get("child_subagent_id")
            child_sub_clean = child_sub_id.strip() if isinstance(child_sub_id, str) and child_sub_id.strip() else None

            if child_sid_clean:
                child_instance_id = _scoped_instance_id(child_sid_clean)
            elif child_sub_clean:
                child_instance_id = _scoped_instance_id("subagent:" + child_sub_clean)
            else:
                child_instance_id = _scoped_instance_id("subagent:" + uuid.uuid4().hex[:12])
            if not child_instance_id or child_instance_id == parent_instance_id:
                return

            if child_instance_id in self._active:
                return

            topology = {
                "parent_instance_id": parent_instance_id,
                "role": "subagent",
                "link_confidence": "explicit",
            }
            child_role = _clean_text(kwargs.get("child_role"), max_bytes=64, redact=True)
            if child_role and len(child_role) <= 64 and "\n" not in child_role:
                topology["member_name"] = child_role

            metadata = {}
            cwd = _safe_cwd(kwargs)
            if cwd:
                metadata["cwd"] = cwd

            row = _SessionRow(
                session_id=child_sid_clean,
                instance_id=child_instance_id,
                process=None,
                metadata=metadata,
                topology=topology,
                is_subagent=True,
                parent_instance_id=parent_instance_id,
            )

            self._ensure_client_locked()
            self._active[child_instance_id] = row
            if child_sid_clean:
                self._by_session_id[child_sid_clean] = child_instance_id
            if child_sub_clean:
                self._by_subagent_id[child_sub_clean] = child_instance_id
            self._children_by_parent.setdefault(parent_instance_id, []).append(child_instance_id)

            start_payload = {
                "initial_reason": "initialized",
                "topology": dict(topology),
                "blind_spots": list(DEFAULT_BLIND_SPOTS),
            }
            if metadata:
                start_payload["metadata"] = dict(metadata)
            self._send_locked(row, "instance.started", start_payload)

            row.state = "working"
            row.reason = "running"
            self._send_locked(row, "turn.started", {})

    def on_subagent_stop(self, **kwargs):
        with self._lock:
            if not self._is_event_allowed_locked(kwargs):
                return
            child_row = None
            child_sid = kwargs.get("child_session_id")
            if isinstance(child_sid, str) and child_sid.strip():
                inst_id = self._by_session_id.get(child_sid.strip())
                if inst_id:
                    child_row = self._active.get(inst_id)

            if child_row is None:
                child_sub = kwargs.get("child_subagent_id")
                if isinstance(child_sub, str) and child_sub.strip():
                    inst_id = self._by_subagent_id.get(child_sub.strip())
                    if inst_id:
                        child_row = self._active.get(inst_id)

            if child_row is None:
                parent_sid = kwargs.get("parent_session_id")
                if isinstance(parent_sid, str) and parent_sid.strip():
                    parent_inst = self._by_session_id.get(parent_sid.strip()) or _scoped_instance_id(parent_sid.strip())
                    children = self._children_by_parent.get(parent_inst, [])
                    for cid in reversed(children):
                        candidate = self._active.get(cid)
                        if candidate is not None and candidate.lifecycle == "alive":
                            child_row = candidate
                            break

            if child_row is None:
                return

            status = kwargs.get("child_status")
            status_norm = status.strip().lower() if isinstance(status, str) else "completed"
            if status_norm == "failed":
                self._end_row_locked(child_row, fatal_error_kind="runtime_error")
            elif status_norm in ("cancelled", "canceled", "interrupted"):
                self._end_row_locked(child_row, reason="cancelled")
            else:
                self._end_row_locked(child_row, reason="exited")

    def shutdown(self):
        client = None
        with self._lock:
            if self._closed:
                return
            # End subagents first, then roots.
            ordered = sorted(self._active.values(), key=lambda r: (0 if r.is_subagent else 1))
            for row in list(ordered):
                if row.lifecycle == "alive":
                    self._end_row_locked(row, reason="exited")
            self._closed = True
            client = self._client
            self._client = None
        if client is not None:
            client.close()


def _safe_callback(fn):
    def _wrapper(*args, **kwargs):
        try:
            fn(**kwargs)
        except Exception:
            return None
        return None
    return _wrapper


def register(ctx):
    """Hermes native directory plugin entrypoint. Always read-only and returns None."""
    try:
        if not _is_interactive_process(ctx):
            return None

        observer = _HermesObserver(ctx)
        hook_map = (
            ("on_session_open", observer.on_session_start),
            ("on_session_start", observer.on_session_start),
            ("pre_llm_call", observer.on_pre_llm_call),
            ("post_llm_call", observer.on_post_llm_call),
            ("pre_tool_call", observer.on_tool_begin),
            ("on_tool_start", observer.on_tool_begin),
            ("post_tool_call", observer.on_post_tool_call),
            ("on_session_end", observer.on_session_end),
            ("on_session_finalize", observer.on_session_teardown),
            ("on_session_reset", observer.on_session_teardown),
            ("agent_loop_stopped", observer.on_agent_loop_stopped),
            ("subagent_start", observer.on_subagent_start),
            ("subagent_stop", observer.on_subagent_stop),
        )

        register_hook = getattr(ctx, "register_hook", None)
        if not callable(register_hook):
            return None

        for hook_name, handler in hook_map:
            try:
                register_hook(hook_name, _safe_callback(handler))
            except Exception:
                continue

        unload_cb = _safe_callback(observer.shutdown)
        on_unload = getattr(ctx, "on_unload", None)
        if callable(on_unload):
            try:
                on_unload(unload_cb)
            except Exception:
                pass
        atexit.register(unload_cb)
    except Exception:
        return None
    return None
