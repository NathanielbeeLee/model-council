#!/usr/bin/env python3
"""Automated unit & integration regression suite for ModelCouncil council_dispatch.py (v4.0.0)."""
from __future__ import annotations

import contextlib
import io
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))
import council_dispatch as cd  # noqa: E402


class CodexDispatchV23Tests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.td = Path(self.tmp.name)
        self._orig_data = (
            cd.DATA_DIR,
            cd.HISTORY_FILE,
            cd.HISTORY_LOCK_FILE,
            cd.ACTIVE_TURN_FILE,
            cd.QUOTA_CACHE_FILE,
            cd.SETTINGS_FILE,
            cd.LOCK_FILE,
        )
        cd.DATA_DIR = self.td
        cd.HISTORY_FILE = self.td / "history.jsonl"
        cd.HISTORY_LOCK_FILE = self.td / "history.lock"
        cd.ACTIVE_TURN_FILE = self.td / "active-turn.json"
        cd.QUOTA_CACHE_FILE = self.td / "quota-cache.json"
        cd.SETTINGS_FILE = self.td / "settings.json"
        cd.LOCK_FILE = self.td / "dispatch.lock"
        self._orig_agy_conv = os.environ.pop("ANTIGRAVITY_CONVERSATION_ID", None)

    def tearDown(self) -> None:
        if self._orig_agy_conv is not None:
            os.environ["ANTIGRAVITY_CONVERSATION_ID"] = self._orig_agy_conv
        else:
            os.environ.pop("ANTIGRAVITY_CONVERSATION_ID", None)
        (
            cd.DATA_DIR,
            cd.HISTORY_FILE,
            cd.HISTORY_LOCK_FILE,
            cd.ACTIVE_TURN_FILE,
            cd.QUOTA_CACHE_FILE,
            cd.SETTINGS_FILE,
            cd.LOCK_FILE,
        ) = self._orig_data
        self.tmp.cleanup()

    def _subproc_env(self, **extra: str) -> dict[str, str]:
        env = {
            k: v
            for k, v in os.environ.items()
            if k
            not in (
                "MODEL_COUNCIL_CALLER_MODEL",
                "MODEL_COUNCIL_CALLER_EFFORT",
                "CODEX_ORCHESTRATOR_CALLER_MODEL",
                "CODEX_ORCHESTRATOR_CALLER_EFFORT",
                "ANTIGRAVITY_CONVERSATION_ID",
                "ANTIGRAVITY_LS_ADDRESS",
                "ANTIGRAVITY_CSRF_TOKEN",
            )
        }
        env["MODEL_COUNCIL_DATA_DIR"] = str(self.td)
        env["CODEX_ORCHESTRATOR_DATA_DIR"] = str(self.td)
        env["PYTHONUTF8"] = "1"
        env["PYTHONIOENCODING"] = "utf-8"
        env.update(extra)
        return env

    def test_dual_lock_allows_conclude_while_dispatch_lock_held(self) -> None:
        """Long dispatch holding dispatch.lock must NOT block conclude on another session."""
        cd.append_history_record(
            {
                "dispatch_id": "did-1",
                "mode": "discuss",
                "status": "ok",
                "session_id": "sid-1",
                "root_session_id": "sid-1",
                "title": "[研讨] 议题1",
                "title_explicit": True,
                "prompt": "hello",
                "response": "world",
            }
        )
        # Hold dispatch.lock in this process while running conclude in a subprocess!
        lock_fd = os.open(str(cd.LOCK_FILE), os.O_CREAT | os.O_RDWR, 0o600)
        self.assertTrue(cd._try_acquire_os_lock(lock_fd))
        try:
            env = self._subproc_env(CODEX_CLI_PATH=sys.executable)
            res = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT_DIR / "council_dispatch.py"),
                    "conclude",
                    "--session",
                    "sid-1",
                    "--expected-dispatch-id",
                    "did-1",
                    "--lock-timeout",
                    "2.0",
                    "跨会话立刻落槌成功",
                ],
                env=env,
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=8,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertIn("status=ok", res.stdout)

            # Meanwhile `quota --refresh --lock-timeout 0.3` returns EXIT_LOCK_BUSY (11) rapidly even on CI without Codex!
            res_q = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT_DIR / "council_dispatch.py"),
                    "quota",
                    "--refresh",
                    "--lock-timeout",
                    "0.3",
                ],
                env=env,
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=8,
            )
            self.assertEqual(res_q.returncode, cd.EXIT_LOCK_BUSY, res_q.stdout + res_q.stderr)
            self.assertIn("status=busy", res_q.stdout)
        finally:
            cd._release_os_lock(lock_fd)
            os.close(lock_fd)

    def test_stale_conclusion_and_same_session_active_debate_rejected(self) -> None:
        """conclude --expected-dispatch-id rejects stale D1 after D2 completed on same SID."""
        cd.append_history_record(
            {
                "dispatch_id": "did-1",
                "mode": "discuss",
                "status": "ok",
                "session_id": "sid-same",
                "root_session_id": "sid-same",
                "title": "[研讨] 同一会话",
                "prompt": "r1",
                "response": "a1",
            }
        )
        cd.append_history_record(
            {
                "dispatch_id": "did-2",
                "mode": "resume",
                "status": "ok",
                "session_id": "sid-same",
                "root_session_id": "sid-same",
                "title": "[研讨] 同一会话",
                "prompt": "r2",
                "response": "a2",
            }
        )
        env = self._subproc_env()
        stale = subprocess.run(
            [
                sys.executable,
                str(SCRIPT_DIR / "council_dispatch.py"),
                "conclude",
                "--session",
                "sid-same",
                "--expected-dispatch-id",
                "did-1",
                "基于D1的过期结论",
            ],
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
        )
        self.assertEqual(stale.returncode, cd.EXIT_USAGE)
        self.assertIn("stale_conclusion", stale.stderr)

        # If an active read-only discussion turn is currently running on sid-same, reject concluding
        cd.write_active_turn(
            {
                "dispatch_id": "did-3",
                "pid": os.getpid(),
                "mode": "resume",
                "sandbox": "read-only",
                "session_id": "sid-same",
                "root_session_id": "sid-same",
            }
        )
        busy_c = subprocess.run(
            [
                sys.executable,
                str(SCRIPT_DIR / "council_dispatch.py"),
                "conclude",
                "--session",
                "sid-same",
                "--expected-dispatch-id",
                "did-2",
                "在D3讨论期间落槌",
            ],
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
        )
        self.assertEqual(busy_c.returncode, cd.EXIT_LOCK_BUSY)
        self.assertIn("session_busy_discussing", busy_c.stderr)
        cd.clear_active_turn("did-3")

        fresh = subprocess.run(
            [
                sys.executable,
                str(SCRIPT_DIR / "council_dispatch.py"),
                "conclude",
                "--session",
                "sid-same",
                "--expected-dispatch-id",
                "did-2",
                "基于D2的新结论",
            ],
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
        )
        self.assertEqual(fresh.returncode, 0, fresh.stderr)

    def test_history_io_error_never_overwrites_existing_history_and_preserves_u2028(self) -> None:
        """Read failure on existing HISTORY_FILE must abort replace; U+2028 must stay single record."""
        cd.append_history_record(
            {
                "dispatch_id": "d-u2028",
                "mode": "discuss",
                "status": "ok",
                "session_id": "s-u2028",
                "prompt": "line1\u2028line2\u2029line3",
                "response": "ok\u2028done",
            }
        )
        cd.append_history_record(
            {
                "dispatch_id": "d-second",
                "mode": "resume",
                "status": "ok",
                "session_id": "s-u2028",
                "prompt": "p2",
                "response": "r2",
            }
        )
        raw_lines = [x for x in cd.HISTORY_FILE.read_text(encoding="utf-8").split("\n") if x.strip()]
        self.assertEqual(len(raw_lines), 2)
        self.assertIn("\u2028", json.loads(raw_lines[0])["prompt"])

        # Simulate I/O read failure on HISTORY_FILE -> must NOT replace existing 2 records!
        before_bytes = cd.HISTORY_FILE.read_bytes()
        with mock.patch.object(Path, "read_text", side_effect=OSError("simulated EIO")):
            archived = cd.append_history_record({"mode": "discuss", "session_id": "s-new", "prompt": "x", "response": "y"})
        self.assertFalse(archived)
        self.assertEqual(cd.HISTORY_FILE.read_bytes(), before_bytes)

    def test_title_redaction_happens_before_truncation_and_429_regex(self) -> None:
        secret_prompt = 'api_key="super_long_secret_value_1234567890_abcdef_ghijkl" check module'
        title = cd.default_title_for_mode("discuss", secret_prompt)
        self.assertNotIn("super_long", title)
        self.assertIn("***REDACTED***", title)

        csrf_leak = "env ANTIGRAVITY_CSRF_TOKEN=raw_csrf_val_999 ANTIGRAVITY_SIDECAR_UI_TOKEN='ui_tok_888'"
        redacted_csrf = cd.redact(csrf_leak)
        self.assertNotIn("raw_csrf_val_999", redacted_csrf)
        self.assertNotIn("ui_tok_888", redacted_csrf)

        self.assertFalse(cd.looks_like_rate_limit_error("failed at line 4291 in parser.py"))
        self.assertTrue(cd.looks_like_rate_limit_error("HTTP 429 Too Many Requests"))
        self.assertTrue(cd.looks_like_hard_quota_exhaustion("error: usageLimitExceeded"))

    def test_multi_bucket_quota_isolation_and_alias_projection(self) -> None:
        acc_resp = {"result": {"account": {"type": "chatgpt", "email": "u@example.com", "planType": "team"}}}
        rl_resp = {
            "result": {
                "ordinaryUsageAllowed": True,
                "rateLimits": {"limitId": "codex", "primary": {"usedPercent": 15, "windowDurationMins": 300}},
                "rateLimitsByLimitId": {
                    "codex": {"limitId": "codex", "primary": {"usedPercent": 15, "windowDurationMins": 300}},
                    "spark_bucket": {
                        "limitId": "spark_bucket",
                        "normalModelSlug": "gpt-6.3-astra",
                        "primary": {"usedPercent": 100, "windowDurationMins": 60},
                    },
                },
            }
        }
        snap = cd.evaluate_quota_snapshot(acc_resp, rl_resp, target_model="auto-astra", direct_clean=True)
        self.assertTrue(snap["exhausted"])
        self.assertEqual(snap["bucket_id"], "spark_bucket")
        cd.save_quota_cache(snap)

        # Default `quota` without -m must project `codex` bucket (15%, NOT exhausted!)
        def_snap = cd.load_quota_cache(target_model=None)
        self.assertIsNotNone(def_snap)
        assert def_snap is not None
        self.assertFalse(def_snap["exhausted"])
        self.assertEqual(def_snap["primary_used_percent"], 15)

        # Future-version alias (e.g. gpt-6.4-astra) must survive cache projection via resolved_aliases!
        catalog_v64 = [{"id": "gpt-6.4-astra", "supportedReasoningEfforts": [{"reasoningEffort": "high"}]}]
        rl_resp["result"]["rateLimitsByLimitId"]["spark_bucket"]["normalModelSlug"] = "gpt-6.4-astra"
        snap64 = cd.evaluate_quota_snapshot(
            acc_resp, rl_resp, target_model="auto-astra", catalog_items=catalog_v64, direct_clean=True
        )
        cd.save_quota_cache(snap64)
        proj64 = cd.load_quota_cache(target_model="auto-astra")
        assert proj64 is not None
        self.assertEqual(proj64["target_model"], "gpt-6.4-astra")
        self.assertTrue(proj64["exhausted"])

        # Quota-exhausted pre-flight record without verified workdir must not pollute session ancestry workdir
        cd.append_history_record(
            {
                "mode": "discuss",
                "status": "ok",
                "session_id": "sid-wd",
                "root_session_id": "sid-wd",
                "workdir": "/verified/project",
                "prompt": "p",
                "response": "r",
            }
        )
        cd.append_history_record(
            {
                "mode": "resume",
                "status": "quota_exhausted",
                "session_id": "sid-wd",
                "root_session_id": "sid-wd",
                "workdir": "/wrong/caller/dir",
                "workdir_verified": False,
                "prompt": "p2",
                "response": "",
            }
        )
        meta_wd = cd.lookup_session_history_meta("sid-wd")
        self.assertEqual(meta_wd.get("workdir"), "/verified/project")

    def test_context_file_sanitization_and_cleanup_remove_local(self) -> None:
        doc = self.td / "spec.md"
        doc.write_text("需求说明：api_key='secret123456'，支持导出报表\n", encoding="utf-8")
        env_secret = self.td / ".env"
        env_secret.write_text("DB_PASS=123\n", encoding="utf-8")
        bin_file = self.td / "bad.bin"
        bin_file.write_bytes(b"abc\x00def")

        with self.assertRaises(ValueError):
            cd.load_and_sanitize_context_files([str(env_secret)])
        with self.assertRaises(ValueError):
            cd.load_and_sanitize_context_files([str(bin_file)])

        appendix, metas = cd.load_and_sanitize_context_files([str(doc)])
        self.assertIn("***REDACTED***", appendix)
        self.assertNotIn("secret123456", appendix)
        self.assertEqual(metas[0]["name"], "spec.md")

        cd.append_history_record(
            {
                "dispatch_id": "d-cln",
                "mode": "discuss",
                "status": "ok",
                "session_id": "01a26999-1111-7222-8333-444455556666",
                "root_session_id": "01a26999-1111-7222-8333-444455556666",
                "title": "[方案研讨] 清理测试",
                "prompt": "p",
                "response": "r",
            }
        )
        parser = cd.build_parser()
        args_rm = parser.parse_args(
            ["cleanup", "--session", "01a26999-1111-7222-8333-444455556666", "--action", "remove_local"]
        )
        self.assertEqual(cd.cmd_cleanup(args_rm), 0)
        self.assertEqual(cd.lookup_session_history_meta("01a26999-1111-7222-8333-444455556666"), {})

    def test_review_routing_non_git_and_path_bounds(self) -> None:
        non_git = self.td / "plain_proj"
        non_git.mkdir()
        (non_git / "app.py").write_text("print('ok')\n", encoding="utf-8")
        (non_git / ".data").mkdir()
        (non_git / ".data" / "history.jsonl").write_text("{}\n", encoding="utf-8")
        outside = self.td / "outside.txt"
        outside.write_text("secret\n", encoding="utf-8")

        # Relative `../` escape and protected `.data/` path must always be rejected on every OS
        rels_rel, err_rel = cd.validate_review_paths(non_git, ["../outside.txt"])
        self.assertIsNone(rels_rel)
        self.assertIn("escapes workspace root", err_rel)

        rels_prot, err_prot = cd.validate_review_paths(non_git, [".data/history.jsonl"])
        self.assertIsNone(rels_prot)
        self.assertIn("protected", err_prot)
        with self.assertRaises(ValueError):
            cd.load_and_sanitize_context_files([str(non_git / ".data" / "history.jsonl")])

        # Symlink escape check (skip gracefully only if Windows runner lacks SeCreateSymbolicLinkPrivilege)
        symlink_created = False
        try:
            (non_git / "escape_link").symlink_to(outside)
            symlink_created = True
        except OSError as exc:
            if getattr(exc, "winerror", None) != 1314:
                raise
        if symlink_created:
            rels, err = cd.validate_review_paths(non_git, ["escape_link"])
            self.assertIsNone(rels)
            self.assertIn("escapes workspace root", err)

        # Explicit --uncommitted in non-Git dir must fail with EXIT_USAGE instead of silently widening
        parser = cd.build_parser()
        args_bad = parser.parse_args(["review", "-C", str(non_git), "--uncommitted"])
        self.assertEqual(cd.cmd_review(args_bad), cd.EXIT_USAGE)

        # Implicit review in non-Git dir must build file-level prompt excluding .data/
        captured: dict[str, str] = {}

        def fake_dispatch(args, mode_label, prompt_text, sandbox, **kwargs):
            captured["prompt"] = prompt_text
            captured["sandbox"] = sandbox
            return 0

        with mock.patch.object(cd, "dispatch_turn", side_effect=fake_dispatch):
            args_ok = parser.parse_args(["review", "-C", str(non_git)])
            self.assertEqual(cd.cmd_review(args_ok), 0)
            self.assertIn("不是 Git 仓库", captured["prompt"])
            self.assertIn("`.data/`", captured["prompt"])
            self.assertEqual(captured["sandbox"], "read-only")

    def test_fake_app_server_stderr_flood_turnid_review_priority_and_write_no_retry(self) -> None:
        """End-to-end subprocess test against a synthetic mock codex binary."""
        fake_codex = self.td / "fake_codex.py"
        state_marker = self.td / "turn_starts.count"
        fake_codex.write_text(
            textwrap.dedent(
                f"""\
                #!/usr/bin/env python3
                import json, os, sys
                if "--version" in sys.argv:
                    print("codex-cli 0.177.1")
                    sys.exit(0)
                # Flood 1.2 MiB to stderr to verify parent drains stderr without pipe deadlock!
                sys.stderr.write("STDERR_FLOOD_" * 95000 + "\\n")
                sys.stderr.flush()

                cnt_file = {str(state_marker)!r}
                mode = os.environ.get("FAKE_CODEX_SCENARIO", "review_priority")

                for raw in sys.stdin:
                    msg = json.loads(raw)
                    mid = msg.get("id")
                    method = msg.get("method")
                    if method == "initialize":
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"userAgent": "fake"}}}}), flush=True)
                    elif method == "account/read":
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"account": {{"type": "chatgpt", "email": "test@example.com", "planType": "team"}}}}}}), flush=True)
                    elif method == "account/rateLimits/read":
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"ordinaryUsageAllowed": True, "rateLimits": {{"limitId": "codex", "primary": {{"usedPercent": 12}}}}, "rateLimitsByLimitId": {{"codex": {{"limitId": "codex", "primary": {{"usedPercent": 12}}}}}}}}}}), flush=True)
                    elif method == "model/list":
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"data": [{{"id": "gpt-6.3-astra", "supportedReasoningEfforts": [{{"reasoningEffort": "high"}}]}}]}}}}), flush=True)
                    elif method == "thread/start":
                        # Emit a server-initiated callback request with matching id to verify client doesn't confuse it!
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "method": "item/tool/call", "params": {{}}}}), flush=True)
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"thread": {{"id": "tid-100"}}}}}}), flush=True)
                    elif method == "thread/name/set":
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{}}}}), flush=True)
                    elif method in ("turn/start", "review/start"):
                        n = int(open(cnt_file).read()) + 1 if os.path.exists(cnt_file) else 1
                        open(cnt_file, "w").write(str(n))
                        if mode == "write_429_midturn":
                            print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"turn": {{"id": "turn-w1"}}}}}}), flush=True)
                            print(json.dumps({{"jsonrpc": "2.0", "method": "turn/completed", "params": {{"threadId": "tid-100", "turn": {{"id": "turn-w1", "status": "failed", "error": {{"message": "HTTP 429 rate_limit_reached after partial edit"}}}}}}}}), flush=True)
                        else:
                            # Emit pre-response notification + missing-turnId noise + wrong-turn noise + commentary + exitedReviewMode!
                            print(json.dumps({{"jsonrpc": "2.0", "method": "item/completed", "params": {{"threadId": "tid-100", "turnId": "turn-r1", "item": {{"type": "agentMessage", "phase": "commentary", "text": "正在检查代码进度…"}}}}}}), flush=True)
                            print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"turn": {{"id": "turn-r1"}}}}}}), flush=True)
                            print(json.dumps({{"jsonrpc": "2.0", "method": "turn/completed", "params": {{"threadId": "tid-100", "turn": {{"status": "completed"}}}}}}), flush=True)
                            print(json.dumps({{"jsonrpc": "2.0", "method": "turn/completed", "params": {{"threadId": "tid-100", "turn": {{"id": "turn-OTHER", "status": "completed"}}}}}}), flush=True)
                            print(json.dumps({{"jsonrpc": "2.0", "method": "item/completed", "params": {{"threadId": "tid-100", "turnId": "turn-r1", "item": {{"type": "exitedReviewMode", "review": "FINAL_REVIEW_REPORT_OK"}}}}}}), flush=True)
                            print(json.dumps({{"jsonrpc": "2.0", "method": "turn/completed", "params": {{"threadId": "tid-100", "turn": {{"id": "turn-r1", "status": "completed"}}}}}}), flush=True)
                """
            ),
            encoding="utf-8",
        )
        proj = self.td / "git_proj"
        proj.mkdir()
        subprocess.run(["git", "-C", str(proj), "init", "-q"], check=True)

        # Scenario 1: Review priority + 1.2MB stderr flood + wrong turnId ignored + server request ignored
        env1 = self._subproc_env(
            CODEX_CLI_PATH=str(fake_codex),
            FAKE_CODEX_SCENARIO="review_priority",
        )
        # Send a 180KB prompt over stdin ("-") simultaneously with 1.2MB stderr flood (avoids Linux 128KB argv limit!)
        big_prompt = "请重点检查并发边界：" + ("A" * 180000)
        r1 = subprocess.run(
            [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "review", "-C", str(proj), "-"],
            input=big_prompt,
            env=env1,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=20,
        )
        self.assertEqual(r1.returncode, 0, r1.stderr)
        self.assertIn("FINAL_REVIEW_REPORT_OK", r1.stdout)
        self.assertNotIn("正在检查代码进度", r1.stdout)
        self.assertFalse(cd.ACTIVE_TURN_FILE.exists())

        # Scenario 2: Write-mode mid-turn 429 must execute turn/start AT MOST ONCE (zero replay!)
        state_marker.unlink(missing_ok=True)
        env2 = self._subproc_env(
            CODEX_CLI_PATH=str(fake_codex),
            FAKE_CODEX_SCENARIO="write_429_midturn",
        )
        r2 = subprocess.run(
            [
                sys.executable,
                str(SCRIPT_DIR / "council_dispatch.py"),
                "run",
                "-C",
                str(proj),
                "-s",
                "workspace-write",
                "modify files",
            ],
            env=env2,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=20,
        )
        self.assertEqual(r2.returncode, cd.EXIT_ERROR)
        self.assertEqual(int(state_marker.read_text()), 1, "Write-mode turn must NOT auto-replay!")

    def test_v30_model_strategy_routing_and_missing_63_fallback(self) -> None:
        efforts = [{"reasoningEffort": "low"}, {"reasoningEffort": "medium"}, {"reasoningEffort": "high"}]
        # 1. Account WITHOUT gpt-6.3-astra falls back smoothly to gpt-6.2-sol
        no_63_catalog = [
            {"id": "gpt-6.2-sol", "supportedReasoningEfforts": efforts, "isDefault": True},
            {"id": "gpt-6-luna", "supportedReasoningEfforts": efforts},
        ]
        m1, e1 = cd.select_model_and_effort_for_turn(
            requested_model=None,
            requested_effort=None,
            mode_label="discuss",
            sandbox="read-only",
            has_images=False,
            catalog_items=no_63_catalog,
            settings={"strategy": "auto", "fixed_model": "", "secondary_model": "", "default_effort": ""},
        )
        self.assertEqual((m1, e1), ("gpt-6.2-sol", "high"))

        # Even explicit `auto-astra` cascades cleanly when 6.3-astra is absent!
        m1_alias, _ = cd.select_model_and_effort_for_turn(
            requested_model="auto-astra",
            requested_effort=None,
            mode_label="discuss",
            sandbox="read-only",
            has_images=False,
            catalog_items=no_63_catalog,
            settings=cd.DEFAULT_SETTINGS,
        )
        self.assertEqual(m1_alias, "gpt-6.2-sol")

        # 2. Balanced strategy uses flagship for discuss/review, secondary for run/write-resume
        full_catalog = [
            {"id": "gpt-6.3-astra", "supportedReasoningEfforts": efforts, "isDefault": True},
            {"id": "gpt-6.2-sol", "supportedReasoningEfforts": efforts},
            {"id": "gpt-6.1-terra", "supportedReasoningEfforts": efforts},
        ]
        bal_cfg = {"strategy": "balanced", "fixed_model": "", "secondary_model": "", "default_effort": ""}
        m_deb, e_deb = cd.select_model_and_effort_for_turn(
            None, None, "discuss", "read-only", False, full_catalog, bal_cfg
        )
        m_run, e_run = cd.select_model_and_effort_for_turn(
            None, None, "run", "workspace-write", False, full_catalog, bal_cfg
        )
        self.assertEqual((m_deb, e_deb), ("gpt-6.3-astra", "high"))
        self.assertEqual((m_run, e_run), ("gpt-6.2-sol", "medium"))

        # 3. Fixed strategy locks to chosen model, and errors clearly if unavailable on account
        fix_cfg = {"strategy": "fixed", "fixed_model": "gpt-6.1-terra", "secondary_model": "", "default_effort": "low"}
        m_fix, e_fix = cd.select_model_and_effort_for_turn(
            None, None, "discuss", "read-only", False, full_catalog, fix_cfg
        )
        self.assertEqual((m_fix, e_fix), ("gpt-6.1-terra", "low"))

        # Explicit CLI -m overrides fixed settings
        m_cli, e_cli = cd.select_model_and_effort_for_turn(
            "gpt-6.2-sol", "high", "discuss", "read-only", False, full_catalog, fix_cfg
        )
        self.assertEqual((m_cli, e_cli), ("gpt-6.2-sol", "high"))

        with self.assertRaises(ValueError):
            cd.select_model_and_effort_for_turn(
                None, None, "discuss", "read-only", False, no_63_catalog, fix_cfg
            )

    def test_v30_caller_gemini_sqlite_detection_and_lifecycle_priority(self) -> None:
        app_dir = self.td / "agy_appdata"
        convs_dir = app_dir / "conversations"
        convs_dir.mkdir(parents=True)
        cid = "12345678-1234-4123-8123-123456789abc"
        db_file = convs_dir / f"{cid}.db"
        with contextlib.closing(sqlite3.connect(str(db_file))) as conn:
            conn.execute("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)")
            blob = (b"\x00" * 400) + b"\xaa\x01\x17Gemini 4 Neon (Medium)\x00"
            conn.execute("INSERT INTO gen_metadata (idx, data) VALUES (1, ?)", (blob,))
            conn.commit()

        with mock.patch.dict(
            os.environ,
            {
                "ANTIGRAVITY_APP_DATA_DIR": str(app_dir),
                "MODEL_COUNCIL_CALLER_MODEL": "",
                "CODEX_ORCHESTRATOR_CALLER_MODEL": "",
            },
            clear=False,
        ):
            cm, ce = cd.detect_caller_gemini_model(cid)
        self.assertEqual((cm, ce), ("Gemini 4 Neon", "medium"))

        # Verify manual archive cannot be silently undone by background agy_sync unarchive OR hide
        sid = "local-thread-no-rpc"
        cd.append_history_record(
            {
                "dispatch_id": "d1",
                "mode": "discuss",
                "status": "ok",
                "session_id": sid,
                "root_session_id": sid,
                "title": "[研讨] 归档优先级",
                "prompt": "p",
                "response": "r",
            }
        )
        fake_codex = self.td / "noop_codex.py"
        fake_codex.write_text("#!/usr/bin/env python3\nprint('0.177.1')\n", encoding="utf-8")
        parser = cd.build_parser()
        with mock.patch.dict(os.environ, {"CODEX_CLI_PATH": str(fake_codex)}, clear=False):
            r_man = cd.cmd_cleanup(
                parser.parse_args(["cleanup", "--session", sid, "--action", "archive", "--source", "manual"])
            )
            self.assertEqual(r_man, 0)
            for auto_act in ("unarchive", "hide", "unhide"):
                r_sync = cd.cmd_cleanup(
                    parser.parse_args(["cleanup", "--session", sid, "--action", auto_act, "--source", "agy_sync"])
                )
                self.assertEqual(r_sync, 0)
            with cd.history_file_lock(timeout_sec=5.0):
                _, recs = cd._read_history_records_locked()
            _, _, _, _, cur_lc, cur_src = cd._collect_root_group_records(recs, sid)
            self.assertEqual((cur_lc, cur_src), ("archived", "manual"))

    def test_v30_idle_watchdog_aborts_frozen_stream_rapidly(self) -> None:
        stalled_codex = self.td / "stalled_codex.py"
        stalled_codex.write_text(
            textwrap.dedent(
                """\
                #!/usr/bin/env python3
                import json, sys, time
                if "--version" in sys.argv:
                    print("0.177.1")
                    sys.exit(0)
                for raw in sys.stdin:
                    msg = json.loads(raw)
                    mid = msg.get("id")
                    method = msg.get("method")
                    if method == "initialize":
                        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {}}), flush=True)
                    elif method == "account/read":
                        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"account": {"type": "chatgpt", "email": "u@example.com", "planType": "team"}}}), flush=True)
                    elif method == "account/rateLimits/read":
                        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"ordinaryUsageAllowed": True, "rateLimits": {"limitId": "codex", "primary": {"usedPercent": 5}}}}), flush=True)
                    elif method == "model/list":
                        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"data": [{"id": "gpt-6.2-sol", "supportedReasoningEfforts": [{"reasoningEffort": "medium"}]}]}}), flush=True)
                    elif method == "thread/start":
                        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"thread": {"id": "tid-stall"}}}), flush=True)
                    elif method == "thread/name/set":
                        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {}}), flush=True)
                    elif method == "turn/start":
                        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"turn": {"id": "turn-s1"}}}), flush=True)
                        # Frozen turn emitting only unrelated global notifications and same-thread events lacking turnId:
                        # neither may reset the progress watchdog
                        for _ in range(50):
                            print(json.dumps({"jsonrpc": "2.0", "method": "account/rateLimits/updated", "params": {"rateLimits": {"limitId": "codex", "primary": {"usedPercent": 5}}}}), flush=True)
                            print(json.dumps({"jsonrpc": "2.0", "method": "item/started", "params": {"threadId": "tid-stall", "item": {"type": "reasoning"}}}), flush=True)
                            time.sleep(0.2)
                    elif method == "turn/interrupt":
                        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {}}), flush=True)
                """
            ),
            encoding="utf-8",
        )
        env = self._subproc_env(CODEX_CLI_PATH=str(stalled_codex))
        res = subprocess.run(
            [
                sys.executable,
                str(SCRIPT_DIR / "council_dispatch.py"),
                "discuss",
                "-C",
                str(self.td),
                "--idle-timeout",
                "0.6",
                "--timeout",
                "30",
                "detect stall fast",
            ],
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=15,
        )
        self.assertEqual(res.returncode, cd.EXIT_ERROR)
        self.assertIn("turn_status=timeout", res.stdout)
        self.assertIn("stalled with no events", res.stdout)
        self.assertIn("resume_hint:", res.stdout)
        self.assertIn("--session tid-stall", res.stdout)
        self.assertFalse(cd.ACTIVE_TURN_FILE.exists())

    def test_v40_one_time_legacy_data_migration_does_not_resurrect_after_delete(self) -> None:
        plugins_root = self.td / "plugins"
        old_data = plugins_root / "codex-orchestrator" / ".data"
        new_root = plugins_root / "model-council"
        new_data = new_root / ".data"
        old_data.mkdir(parents=True)
        new_root.mkdir(parents=True)
        (old_data / "history.jsonl").write_text('{"session_id":"legacy-1"}\n', encoding="utf-8")
        (old_data / "settings.json").write_text(
            '{"strategy":"balanced","secondary_model":"gpt-6.2-sol","auto_sync_lifecycle":true}\n',
            encoding="utf-8",
        )
        (old_data / "active-turn.json").write_text('{"pid":999999}\n', encoding="utf-8")

        with mock.patch.object(cd, "_EXPLICIT_DATA_DIR_ENV", ""), mock.patch.object(
            cd, "PLUGIN_ROOT", new_root
        ), mock.patch.object(cd, "DATA_DIR", new_data), mock.patch.object(
            cd, "SETTINGS_FILE", new_data / "settings.json"
        ):
            # Failed copy must NOT write completion marker
            with mock.patch("shutil.copy2", side_effect=OSError("disk transient")):
                cd.ensure_data_dir()
                self.assertFalse((new_data / ".migrated_from_codex_orchestrator").exists())

            # Calling save_settings BEFORE ensure_data_dir must migrate existing settings first rather than clobbering!
            saved = cd.save_settings({"default_effort": "medium"})
            self.assertEqual(saved["strategy"], "balanced")
            self.assertEqual(saved["secondary_model"], "gpt-6.2-sol")
            self.assertEqual(saved["default_effort"], "medium")
            self.assertTrue((new_data / "history.jsonl").is_file())
            self.assertFalse((new_data / "active-turn.json").exists())
            self.assertTrue((new_data / ".migrated_from_codex_orchestrator").is_file())

            # User later clears local history -> marker prevents resurrection!
            (new_data / "history.jsonl").unlink()
            cd.ensure_data_dir()
            self.assertFalse((new_data / "history.jsonl").exists())

    def test_v44_per_conversation_lock_active_turn_and_cross_conv_session_guard(self) -> None:
        conv_a = "aaaaaaaa-1111-4111-8111-111111111111"
        conv_b = "bbbbbbbb-2222-4222-8222-222222222222"

        # 1. Per-conversation locks do NOT block each other across two concurrent conversations!
        with cd.serial_dispatch_lock(timeout_sec=1.0, dispatch_id="da", phase="discuss", agy_conv_id=conv_a):
            with cd.serial_dispatch_lock(timeout_sec=0.5, dispatch_id="db", phase="discuss", agy_conv_id=conv_b):
                cd.write_active_turn({"dispatch_id": "da", "pid": os.getpid(), "agy_conversation_id": conv_a, "state": "reasoning"})
                cd.write_active_turn({"dispatch_id": "db", "pid": os.getpid(), "agy_conversation_id": conv_b, "state": "responding"})
                self.assertEqual(cd.read_live_active_turn(conv_a)["dispatch_id"], "da")
                self.assertEqual(cd.read_live_active_turn(conv_b)["dispatch_id"], "db")
                self.assertEqual(len(cd.list_all_live_active_turns()), 2)

        cd.clear_active_turn("da", agy_conv_id=conv_a)
        self.assertIsNone(cd.read_live_active_turn(conv_a))
        self.assertEqual(cd.read_live_active_turn(conv_b)["dispatch_id"], "db")
        cd.clear_active_turn("db", agy_conv_id=conv_b)
        self.assertIsNone(cd.read_live_active_turn(conv_b))

        # 2. Cross-conversation conclude / resume is rejected, while manual terminal conclude (empty env) inherits conv_a!
        cd.append_history_record(
            {
                "dispatch_id": "did-conv-a",
                "mode": "discuss",
                "status": "ok",
                "session_id": "01a26a00-0000-7000-8000-000000000001",
                "root_session_id": "01a26a00-0000-7000-8000-000000000001",
                "agy_conversation_id": conv_a,
                "title": "[研讨] A 专属议题",
                "title_explicit": True,
                "prompt": "p",
                "response": "r",
            }
        )
        cross_res = subprocess.run(
            [
                sys.executable,
                str(SCRIPT_DIR / "council_dispatch.py"),
                "conclude",
                "--session",
                "01a26a00-0000-7000-8000-000000000001",
                "试图从会话 B 落槌会话 A 的议题",
            ],
            env=self._subproc_env(ANTIGRAVITY_CONVERSATION_ID=conv_b),
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(cross_res.returncode, cd.EXIT_USAGE)
        self.assertIn("another Antigravity conversation", cross_res.stderr)

        inherit_res = subprocess.run(
            [
                sys.executable,
                str(SCRIPT_DIR / "council_dispatch.py"),
                "conclude",
                "--session",
                "01a26a00-0000-7000-8000-000000000001",
                "手动终端无环境变量落槌自动继承 conv_a",
            ],
            env=self._subproc_env(),
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(inherit_res.returncode, 0, inherit_res.stderr)
        _, recs = cd._read_history_records_locked()
        self.assertEqual(recs[-1]["agy_conversation_id"], conv_a)

        # 3. Cross-conversation `cleanup --action remove_local` is rejected!
        cross_rm = subprocess.run(
            [
                sys.executable,
                str(SCRIPT_DIR / "council_dispatch.py"),
                "cleanup",
                "--session",
                "01a26a00-0000-7000-8000-000000000001",
                "--action",
                "remove_local",
                "--conversation",
                conv_b,
            ],
            env=self._subproc_env(),
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(cross_rm.returncode, cd.EXIT_USAGE)
        self.assertIn("another Antigravity conversation", cross_rm.stderr)

        # 4. Scoped `cleanup --action archive` persists `agy_conversation_id` on lifecycle record, and refuses shared roots without --force-shared!
        local_sid = "local-conv-scoped-thread"
        cd.append_history_record(
            {
                "dispatch_id": "d-local-scoped",
                "mode": "discuss",
                "status": "ok",
                "session_id": local_sid,
                "root_session_id": local_sid,
                "agy_conversation_id": conv_a,
                "title": "[研讨] 本地会话归档标识持久化",
                "prompt": "p",
                "response": "r",
            }
        )
        ok_arch = subprocess.run(
            [
                sys.executable,
                str(SCRIPT_DIR / "council_dispatch.py"),
                "cleanup",
                "--session",
                local_sid,
                "--action",
                "archive",
                "--source",
                "agy_sync",
                "--conversation",
                conv_a,
            ],
            env=self._subproc_env(),
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(ok_arch.returncode, 0, ok_arch.stderr)
        _, recs_after_arch = cd._read_history_records_locked()
        self.assertEqual(recs_after_arch[-1]["mode"], "lifecycle")
        self.assertEqual(recs_after_arch[-1]["agy_conversation_id"], conv_a)

        # Now if conv_b also shares `local_sid`, scoped agy_sync cleanup for conv_a refuses to mutate the shared root!
        cd.append_history_record(
            {
                "dispatch_id": "d-local-shared-b",
                "mode": "resume",
                "status": "ok",
                "session_id": local_sid,
                "root_session_id": local_sid,
                "agy_conversation_id": conv_b,
                "title": "[研讨] 共享后拒绝单边自动隐藏",
                "prompt": "p2",
                "response": "r2",
            }
        )
        shared_hide = subprocess.run(
            [
                sys.executable,
                str(SCRIPT_DIR / "council_dispatch.py"),
                "cleanup",
                "--session",
                local_sid,
                "--action",
                "hide",
                "--source",
                "agy_sync",
                "--conversation",
                conv_a,
            ],
            env=self._subproc_env(),
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(shared_hide.returncode, cd.EXIT_USAGE)
        self.assertIn("shared across multiple conversations", shared_hide.stderr)

        # 5. Unowned legacy history rejects conversation-scoped `--conversation` cleanup (never binds legacy thread to conv_b)!
        legacy_sid = "legacy-no-conv-thread"
        cd.append_history_record(
            {
                "dispatch_id": "d-legacy-unowned",
                "mode": "discuss",
                "status": "ok",
                "session_id": legacy_sid,
                "root_session_id": legacy_sid,
                "title": "[研讨] 旧版无会话 ID 议题",
                "prompt": "legacy p",
                "response": "legacy r",
            }
        )
        claim_unowned = subprocess.run(
            [
                sys.executable,
                str(SCRIPT_DIR / "council_dispatch.py"),
                "cleanup",
                "--session",
                legacy_sid,
                "--action",
                "archive",
                "--conversation",
                conv_b,
            ],
            env=self._subproc_env(),
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(claim_unowned.returncode, cd.EXIT_USAGE)
        self.assertIn("another Antigravity conversation", claim_unowned.stderr)

        # 6. Mid-flight UUID thread race: if a single-conversation UUID root becomes shared during `thread/read`,
        # `cmd_cleanup` must re-verify ownership under `history_file_lock` BEFORE sending `thread/archive` RPC!
        uuid_sid = "01a26a00-0000-7000-8000-000000000099"
        cd.append_history_record(
            {
                "dispatch_id": "d-uuid-race-a",
                "mode": "discuss",
                "status": "ok",
                "session_id": uuid_sid,
                "root_session_id": uuid_sid,
                "agy_conversation_id": conv_a,
                "title": "[研讨] UUID 在途共享竞态核验",
                "prompt": "p",
                "response": "r",
            }
        )
        rpc_calls: list[str] = []

        class _MidFlightSharingClient:
            def __init__(self, _bin: str) -> None:
                pass

            def __enter__(self) -> "_MidFlightSharingClient":
                return self

            def __exit__(self, *_exc: object) -> None:
                return None

            def call(self, method: str, params: dict, timeout_sec: float = 6.0) -> dict:
                rpc_calls.append(method)
                if method == "thread/read":
                    # Simulate another conversation sharing this root right during `thread/read`!
                    cd.append_history_record(
                        {
                            "dispatch_id": "d-uuid-race-b",
                            "mode": "resume",
                            "status": "ok",
                            "session_id": uuid_sid,
                            "root_session_id": uuid_sid,
                            "agy_conversation_id": conv_b,
                            "title": "[研讨] 在途并入会话 B",
                            "prompt": "p2",
                            "response": "r2",
                        }
                    )
                    return {"result": {"thread": {"id": params["threadId"], "status": {"type": "idle"}}}}
                return {"result": {}}

        race_args = cd.build_parser().parse_args(
            [
                "cleanup",
                "--session",
                uuid_sid,
                "--action",
                "archive",
                "--source",
                "agy_sync",
                "--conversation",
                conv_a,
            ]
        )
        with mock.patch.object(cd, "find_codex_bin", return_value=sys.executable), mock.patch.object(
            cd, "AppServerClient", _MidFlightSharingClient
        ):
            rc = cd.cmd_cleanup(race_args)
        self.assertEqual(rc, cd.EXIT_USAGE)
        self.assertEqual(rpc_calls, ["thread/read"], "thread/archive RPC must never fire if ownership changed mid-flight")

        # Also verify unscoped `delete_both --confirm-delete` without --conversation refuses if root became shared during `thread/read`!
        uuid_del_sid = "01a26a00-0000-7000-8000-000000000098"
        cd.append_history_record(
            {
                "dispatch_id": "d-uuid-del-a",
                "mode": "discuss",
                "status": "ok",
                "session_id": uuid_del_sid,
                "root_session_id": uuid_del_sid,
                "agy_conversation_id": conv_a,
                "title": "[研讨] delete_both 在途共享保护",
                "prompt": "p",
                "response": "r",
            }
        )
        del_rpc_calls: list[str] = []

        class _MidFlightDeleteSharingClient(_MidFlightSharingClient):
            def call(self, method: str, params: dict, timeout_sec: float = 6.0) -> dict:
                del_rpc_calls.append(method)
                if method == "thread/read":
                    cd.append_history_record(
                        {
                            "dispatch_id": "d-uuid-del-b",
                            "mode": "resume",
                            "status": "ok",
                            "session_id": uuid_del_sid,
                            "root_session_id": uuid_del_sid,
                            "agy_conversation_id": conv_b,
                            "title": "[研讨] delete_both 期间并入会话 B",
                            "prompt": "p2",
                            "response": "r2",
                        }
                    )
                    return {"result": {"thread": {"id": params["threadId"], "status": {"type": "idle"}}}}
                return {"result": {}}

        del_args = cd.build_parser().parse_args(
            ["cleanup", "--session", uuid_del_sid, "--action", "delete_both", "--confirm-delete"]
        )
        with mock.patch.object(cd, "find_codex_bin", return_value=sys.executable), mock.patch.object(
            cd, "AppServerClient", _MidFlightDeleteSharingClient
        ):
            rc_del = cd.cmd_cleanup(del_args)
        self.assertEqual(rc_del, cd.EXIT_ERROR)
        self.assertEqual(del_rpc_calls, ["thread/read"], "thread/delete RPC must never fire if root became shared mid-flight")

    def test_v45_r01_scoped_untracked_resume_guard_and_prompt_file_safety(self) -> None:
        conv_a = "aaaaaaaa-1111-4111-8111-111111111111"
        conv_b = "bbbbbbbb-2222-4222-8222-222222222222"
        unknown_sid = "01a26a00-1111-7111-8111-999999999999"
        owned_b_sid = "01a26a00-2222-7222-8222-999999999999"

        cd.append_history_record(
            {
                "dispatch_id": "d-owned-b",
                "mode": "discuss",
                "status": "ok",
                "session_id": owned_b_sid,
                "root_session_id": owned_b_sid,
                "agy_conversation_id": conv_b,
                "title": "[研讨] B 会话专属",
                "prompt": "p",
                "response": "r",
            }
        )

        # R01-a: Scoped resume on unknown/evicted thread is rejected before spawning Codex
        res_untracked = subprocess.run(
            [
                sys.executable,
                str(SCRIPT_DIR / "council_dispatch.py"),
                "resume",
                "--session",
                unknown_sid,
                "follow up",
            ],
            env=self._subproc_env(ANTIGRAVITY_CONVERSATION_ID=conv_a, CODEX_CLI_PATH=sys.executable),
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(res_untracked.returncode, cd.EXIT_USAGE)
        self.assertIn("untracked or unowned", res_untracked.stderr)

        # R01-b: Even with --allow-untracked-resume, hijacking another conversation's session is strictly forbidden!
        res_hijack = subprocess.run(
            [
                sys.executable,
                str(SCRIPT_DIR / "council_dispatch.py"),
                "resume",
                "--session",
                owned_b_sid,
                "--allow-untracked-resume",
                "attempt cross-conv hijack",
            ],
            env=self._subproc_env(ANTIGRAVITY_CONVERSATION_ID=conv_a, CODEX_CLI_PATH=sys.executable),
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(res_hijack.returncode, cd.EXIT_USAGE)
        self.assertIn("another Antigravity conversation", res_hijack.stderr)

        # Safe --prompt-file rejects sensitive credential files and symlinks
        env_file = self.td / ".env.production"
        env_file.write_text("SECRET=123\n", encoding="utf-8")
        parser = cd.build_parser()
        with self.assertRaises(ValueError):
            cd.read_raw_body(parser.parse_args(["discuss", "--prompt-file", str(env_file)]))

        # Mutually exclusive --with-mcp and --with-docs-mcp rejected with EXIT_USAGE
        res_mcp_conflict = subprocess.run(
            [
                sys.executable,
                str(SCRIPT_DIR / "council_dispatch.py"),
                "discuss",
                "-C",
                str(self.td),
                "--with-mcp",
                "--with-docs-mcp",
                "hello",
            ],
            env=self._subproc_env(CODEX_CLI_PATH=sys.executable),
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(res_mcp_conflict.returncode, cd.EXIT_USAGE)
        self.assertIn("mutually exclusive", res_mcp_conflict.stderr)

    def test_v45_r02_r07_o1_fast_append_orphan_pruning_root_cap_and_torn_tail_repair(self) -> None:
        now = 1_800_000_000.0
        old_ts = now - (31 * 86400)

        # 1. Seed initial history -> triggers initial compaction + creates history-meta.json
        with mock.patch("time.time", return_value=now - 100):
            self.assertTrue(
                cd.append_history_record(
                    {
                        "dispatch_id": "d-fast-1",
                        "mode": "discuss",
                        "status": "ok",
                        "session_id": "sid-fast",
                        "root_session_id": "sid-fast",
                        "prompt": "p1",
                        "response": "r1",
                    }
                )
            )
            self.assertTrue((self.td / "history-meta.json").is_file())

            # Second append within compaction budget uses O(1) fast-append (compacted == False) without calling _atomic_write_bytes on HISTORY_FILE!
            with mock.patch.object(cd, "_atomic_write_bytes", wraps=cd._atomic_write_bytes) as spy_atomic:
                compacted = cd._append_history_record_locked(
                    {
                        "dispatch_id": "d-fast-2",
                        "mode": "resume",
                        "status": "ok",
                        "session_id": "sid-fast",
                        "root_session_id": "sid-fast",
                        "prompt": "p2",
                        "response": "r2",
                    }
                )
            self.assertFalse(compacted, "Healthy append within budget must use O(1) fast append")
            self.assertEqual(spy_atomic.call_count, 0)

        # 2. Simulate torn trailing half-line (missing '\n' and invalid JSON) + expired dialogue + orphan conclude/lifecycle
        expired_and_orphans = [
            json.dumps({"ts": old_ts, "dispatch_id": "d-old", "mode": "discuss", "status": "ok", "session_id": "s-exp", "root_session_id": "s-exp"}),
            json.dumps({"ts": now - 50, "dispatch_id": "c-orphan", "based_on_dispatch_id": "d-old", "mode": "conclude", "verdict": "agreed", "session_id": "s-exp", "root_session_id": "s-exp", "response": "orphan"}),
            json.dumps({"ts": now - 40, "dispatch_id": "lc-orphan", "mode": "lifecycle", "lifecycle_action": "archived", "session_id": "s-exp", "root_session_id": "s-exp"}),
        ]
        # Append valid lines + torn half-line without trailing newline -> forces safe compaction & repair!
        with open(cd.HISTORY_FILE, "ab") as fh:
            fh.write(("\n".join(expired_and_orphans) + "\n" + '{"ts": 123, "broken_half_line').encode("utf-8"))

        with mock.patch("time.time", return_value=now):
            self.assertTrue(
                cd._append_history_record_locked(
                    {
                        "dispatch_id": "d-repaired",
                        "mode": "discuss",
                        "status": "ok",
                        "session_id": "sid-repaired",
                        "root_session_id": "sid-repaired",
                        "prompt": "ok",
                        "response": "ok",
                    }
                )
            )
            _, clean_recs = cd._read_history_records_locked(now_ts=now)

        dids = {r.get("dispatch_id") for r in clean_recs}
        self.assertIn("d-fast-1", dids)
        self.assertIn("d-fast-2", dids)
        self.assertIn("d-repaired", dids)
        self.assertNotIn("d-old", dids)
        self.assertNotIn("c-orphan", dids, "Orphan conclude without surviving dialogue must be pruned")
        self.assertNotIn("lc-orphan", dids, "Orphan lifecycle without surviving dialogue must be pruned")

        # 3. Root-whole soft cap eviction preserves `live_roots` and `pending_user` roots while evicting oldest completed roots atomically
        cap_pairs: list[tuple[str, dict]] = []
        for idx_r in range(5):
            r_name = f"root-{idx_r}"
            d_obj = {
                "ts": now - 500 + idx_r * 10,
                "dispatch_id": f"did-{idx_r}",
                "mode": "discuss",
                "status": "ok",
                "session_id": r_name,
                "root_session_id": r_name,
                "prompt": "p",
                "response": "r",
            }
            cap_pairs.append((json.dumps(d_obj), d_obj))
            if idx_r == 1:
                c_pending = {
                    "ts": now - 495 + idx_r * 10,
                    "dispatch_id": f"con-{idx_r}",
                    "based_on_dispatch_id": f"did-{idx_r}",
                    "mode": "conclude",
                    "verdict": "pending_user",
                    "status": "ok",
                    "session_id": r_name,
                    "root_session_id": r_name,
                    "response": "need user choice",
                }
                cap_pairs.append((json.dumps(c_pending), c_pending))

        _, kept_objs = cd._prune_orphan_and_excess_history(
            cap_pairs,
            ref_ts=now,
            max_roots=3,
            live_roots={"root-0"},
        )
        kept_roots = {o["root_session_id"] for o in kept_objs}
        # root-0 is protected (live), root-1 is protected (pending_user), root-4 is newest -> root-2 and root-3 evicted cleanly!
        self.assertEqual(kept_roots, {"root-0", "root-1", "root-4"})

    def test_v45_r04_r06_single_connection_batch_cleanup_and_partial_busy_isolation(self) -> None:
        conv_a = "aaaaaaaa-1111-4111-8111-111111111111"
        s1 = "01a26a00-0001-7000-8000-000000000001"
        s2 = "01a26a00-0002-7000-8000-000000000002"
        s3 = "01a26a00-0003-7000-8000-000000000003"
        for sid in (s1, s2, s3):
            cd.append_history_record(
                {
                    "dispatch_id": f"d-{sid[-1]}",
                    "mode": "discuss",
                    "status": "ok",
                    "session_id": sid,
                    "root_session_id": sid,
                    "agy_conversation_id": conv_a,
                    "title": f"[研讨] 批量议题 {sid[-1]}",
                    "prompt": "p",
                    "response": "r",
                }
            )

        client_inits = 0
        archived_rpcs: list[str] = []

        class _BatchMockClient:
            def __init__(self, _bin: str) -> None:
                nonlocal client_inits
                client_inits += 1

            def __enter__(self) -> "_BatchMockClient":
                return self

            def __exit__(self, *_exc: object) -> None:
                return None

            def call(self, method: str, params: dict, timeout_sec: float = 6.0) -> dict:
                tid = params["threadId"]
                if method == "thread/read":
                    # s2 is active in Codex Desktop -> must skip s2 with remote_active WITHOUT aborting s3!
                    st_type = "active" if tid == s2 else "idle"
                    return {"result": {"thread": {"id": tid, "status": {"type": st_type}}}}
                if method == "thread/archive":
                    archived_rpcs.append(tid)
                    return {"result": {}}
                return {"result": {}}

        parser = cd.build_parser()
        # Destructive action rejects batch >1 sessions
        bad_batch = parser.parse_args(
            ["cleanup", "--session", s1, "--session", s2, "--action", "remove_local"]
        )
        self.assertEqual(cd.cmd_cleanup(bad_batch), cd.EXIT_USAGE)

        batch_args = parser.parse_args(
            [
                "cleanup",
                "--session",
                s1,
                "--session",
                s2,
                "--session",
                s3,
                "--action",
                "archive",
                "--source",
                "manual",
                "--conversation",
                conv_a,
                "--json",
            ]
        )
        out_buf: list[str] = []
        with mock.patch.object(cd, "find_codex_bin", return_value=sys.executable), mock.patch.object(
            cd, "AppServerClient", _BatchMockClient
        ), mock.patch("builtins.print", side_effect=lambda *a, **kw: out_buf.append(" ".join(str(x) for x in a)) if kw.get("file") is not sys.stderr else None):
            rc = cd.cmd_cleanup(batch_args)

        self.assertEqual(rc, cd.EXIT_LOCK_BUSY)
        self.assertEqual(client_inits, 1, "Batch cleanup must reuse a SINGLE AppServerClient connection")
        self.assertEqual(archived_rpcs, [s1, s3], "s1 and s3 must archive cleanly while active s2 is skipped")
        summary = json.loads(out_buf[-1])
        self.assertEqual([r["status"] for r in summary["results"]], ["ok", "remote_active", "ok"])

    def test_v45_r08_quota_auth_sig_prevents_stale_account_cache_overwrite(self) -> None:
        fake_codex_home = self.td / "codex_home"
        fake_codex_home.mkdir()
        auth_file = fake_codex_home / "auth.json"
        auth_file.write_text('{"token":"acct_A"}\n', encoding="utf-8")

        with mock.patch.dict(os.environ, {"CODEX_HOME": str(fake_codex_home)}, clear=False):
            sig_a = cd.compute_codex_auth_sig()
            self.assertNotEqual(sig_a, "missing")
            acc_a = {"result": {"account": {"type": "chatgpt", "email": "a@example.com", "planType": "team"}}}
            acc_b = {"result": {"account": {"type": "chatgpt", "email": "b@example.com", "planType": "plus"}}}
            rl_ok = {"result": {"ordinaryUsageAllowed": True, "rateLimits": {"limitId": "codex", "primary": {"usedPercent": 22}}}}

            snap_a = cd.evaluate_quota_snapshot(acc_a, rl_ok, direct_clean=True, auth_sig=sig_a)
            cd.save_quota_cache(snap_a, expected_auth_sig=sig_a)
            self.assertEqual(cd.load_quota_cache()["account_email"], "a@example.com")

            # User switches ~/.codex/auth.json to Account B while a long task from Account A is still running!
            auth_file.write_text('{"token":"acct_B_longer_payload"}\n', encoding="utf-8")
            sig_b = cd.compute_codex_auth_sig()
            self.assertNotEqual(sig_a, sig_b)

            # Old Account A cache is immediately invalidated by auth_sig mismatch
            self.assertIsNone(cd.load_quota_cache())

            # Account B refreshes and writes fresh cache
            snap_b = cd.evaluate_quota_snapshot(acc_b, rl_ok, direct_clean=True, auth_sig=sig_b)
            cd.save_quota_cache(snap_b, expected_auth_sig=sig_b)

            # Now Account A's finishing turn tries to save its stale post-turn quota snapshot -> MUST NOT overwrite Account B!
            stale_a = cd.evaluate_quota_snapshot(
                acc_a, rl_ok, direct_clean=True, checked_at=snap_b["checked_at"] + 50, auth_sig=sig_a
            )
            cd.save_quota_cache(stale_a, expected_auth_sig=sig_a)

            loaded_after = cd.load_quota_cache()
            assert loaded_after is not None
            self.assertEqual(loaded_after["account_email"], "b@example.com")
            self.assertEqual(loaded_after["auth_sig"], sig_b)

    def test_v45_r09_r10_r11_r12_delta_cancel_commentary_guard_post_rl_and_mcp_pgid(self) -> None:
        # R12-a: TOML MCP server discovery handles bare, double-quoted, and single-quoted server names on Python 3.9+
        cfg_toml = self.td / "custom_config.toml"
        cfg_toml.write_text(
            textwrap.dedent(
                """\
                model_provider = "openai"
                [mcp_servers.my_custom_db]
                command = "npx"
                [mcp_servers."company.internal/search"]
                command = "node"
                [mcp_servers.'single-quoted-mcp'.env]
                KEY = "1"
                [mcp_servers.context7]
                command = "npx"
                """
            ),
            encoding="utf-8",
        )
        discovered = cd.discover_configured_mcp_servers(cfg_toml)
        self.assertIn("my_custom_db", discovered)
        self.assertIn("company.internal/search", discovered)
        self.assertIn("single-quoted-mcp", discovered)
        self.assertEqual(
            cd.format_toml_mcp_disable_arg("company.internal/search"),
            'mcp_servers."company.internal/search".enabled=false',
        )

        # Synthetic Codex binary covering:
        # 1) commentary_only -> R10 incomplete_commentary_only_output
        # 2) fail_and_broken_rl -> R11 account/rateLimits/read exception after failure still saves history & resume_hint
        # 3) stream_coop_cancel -> R09 streaming deltas + cooperative cancel-<did>.req + R12 child process group cleanup
        child_pid_file = self.td / "grandchild.pid"
        fake_codex = self.td / "v45_codex.py"
        fake_codex.write_text(
            textwrap.dedent(
                f"""\
                #!/usr/bin/env python3
                import json, os, subprocess, sys, time
                if "--version" in sys.argv:
                    print("0.177.1")
                    sys.exit(0)
                scenario = os.environ.get("V45_SCENARIO", "commentary_only")
                if scenario == "stream_coop_cancel":
                    # Spawn a sleeping grandchild in the same process group to verify AppServerClient.close() reaps process group!
                    gc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
                    open({str(child_pid_file)!r}, "w").write(str(gc.pid))

                for raw in sys.stdin:
                    msg = json.loads(raw)
                    mid = msg.get("id")
                    method = msg.get("method")
                    if method == "initialize":
                        time.sleep(0.08)
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{}}}}), flush=True)
                    elif method == "account/read":
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"account": {{"type": "chatgpt", "email": "u@example.com", "planType": "team"}}}}}}), flush=True)
                    elif method == "account/rateLimits/read":
                        if scenario == "fail_and_broken_rl" and os.environ.get("RL_CALL_COUNT") == "1":
                            sys.exit(1)  # Crash mid-RPC during post-failure rateLimits probe!
                        os.environ["RL_CALL_COUNT"] = "1"
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"ordinaryUsageAllowed": True, "rateLimits": {{"limitId": "codex", "primary": {{"usedPercent": 8}}}}}}}}), flush=True)
                    elif method == "model/list":
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"data": [{{"id": "gpt-6.3-astra", "supportedReasoningEfforts": [{{"reasoningEffort": "high"}}]}}]}}}}), flush=True)
                    elif method == "thread/start":
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"thread": {{"id": "01a26a00-7777-7777-8777-777777777777"}}}}}}), flush=True)
                    elif method == "thread/name/set":
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{}}}}), flush=True)
                    elif method == "turn/interrupt":
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{}}}}), flush=True)
                    elif method == "turn/start":
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"turn": {{"id": "turn-45"}}}}}}), flush=True)
                        if scenario == "commentary_only":
                            print(json.dumps({{"jsonrpc": "2.0", "method": "item/completed", "params": {{"threadId": "01a26a00-7777-7777-8777-777777777777", "turnId": "turn-45", "item": {{"id": "i1", "type": "agentMessage", "phase": "commentary", "text": "正在先读目录结构…"}}}}}}), flush=True)
                            print(json.dumps({{"jsonrpc": "2.0", "method": "turn/completed", "params": {{"threadId": "01a26a00-7777-7777-8777-777777777777", "turn": {{"id": "turn-45", "status": "completed"}}}}}}), flush=True)
                        elif scenario == "fail_and_broken_rl":
                            print(json.dumps({{"jsonrpc": "2.0", "method": "turn/completed", "params": {{"threadId": "01a26a00-7777-7777-8777-777777777777", "turn": {{"id": "turn-45", "status": "failed", "error": {{"message": "upstream stream reset"}}}}}}}}), flush=True)
                        elif scenario == "stream_coop_cancel":
                            print(json.dumps({{"jsonrpc": "2.0", "method": "item/agentMessage/delta", "params": {{"threadId": "01a26a00-7777-7777-8777-777777777777", "turnId": "turn-45", "itemId": "i-stream", "delta": "流式第一段："}}}}), flush=True)
                            print(json.dumps({{"jsonrpc": "2.0", "method": "item/agentMessage/delta", "params": {{"threadId": "01a26a00-7777-7777-8777-777777777777", "turnId": "turn-45", "itemId": "i-stream", "delta": "已定位锁竞争根因。"}}}}), flush=True)
                            time.sleep(15)
                """
            ),
            encoding="utf-8",
        )

        # R10: Commentary-only completed turn MUST return EXIT_ERROR with incomplete_commentary_only_output & resume_hint
        r10 = subprocess.run(
            [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "discuss", "-C", str(self.td), "check"],
            env=self._subproc_env(CODEX_CLI_PATH=str(fake_codex), V45_SCENARIO="commentary_only"),
            capture_output=True,
            text=True,
            timeout=15,
        )
        self.assertEqual(r10.returncode, cd.EXIT_ERROR, r10.stdout + r10.stderr)
        self.assertIn("incomplete_commentary_only_output", r10.stdout)
        self.assertIn("history_saved: true", r10.stdout)
        self.assertIn("resume_hint:", r10.stdout)
        self.assertIn("正在先读目录结构", r10.stdout)

        # R11: Broken post-failure rateLimits/read must NOT crash before saving history & printing resume_hint
        r11 = subprocess.run(
            [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "discuss", "-C", str(self.td), "check2"],
            env=self._subproc_env(CODEX_CLI_PATH=str(fake_codex), V45_SCENARIO="fail_and_broken_rl"),
            capture_output=True,
            text=True,
            timeout=15,
        )
        self.assertEqual(r11.returncode, cd.EXIT_ERROR, r11.stdout + r11.stderr)
        self.assertIn("upstream stream reset", r11.stdout)
        self.assertIn("history_saved: true", r11.stdout)
        self.assertIn("resume_hint:", r11.stdout)

        # R09 + R12-b: Streaming deltas + cooperative cancel-<dispatch_id>.req saves streamed partial text & kills process group grandchild!
        import time as time_mod

        proc_cancel = subprocess.Popen(
            [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "discuss", "-C", str(self.td), "stream test"],
            env=self._subproc_env(CODEX_CLI_PATH=str(fake_codex), V45_SCENARIO="stream_coop_cancel"),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
        )
        try:
            live_did = ""
            t_wait0 = time_mod.monotonic()
            while time_mod.monotonic() - t_wait0 < 8.0:
                live_obj = cd.read_live_active_turn()
                if live_obj and "已定位锁竞争根因" in str(live_obj.get("partial_response") or ""):
                    live_did = str(live_obj["dispatch_id"])
                    break
                time_mod.sleep(0.1)
            self.assertTrue(bool(live_did), "Streaming deltas must update active turn partial_response live")

            # Request cooperative cancel via cancel-<did>.req marker
            cancel_marker = cd.cancel_request_file_for_dispatch(live_did)
            cancel_marker.write_text("cancel\n", encoding="utf-8")
            out_c, err_c = proc_cancel.communicate(timeout=10)
        finally:
            if proc_cancel.poll() is None:
                proc_cancel.kill()
                with contextlib.suppress(Exception):
                    proc_cancel.communicate(timeout=2)
        self.assertEqual(proc_cancel.returncode, 130, out_c + err_c)
        self.assertIn("status=interrupted", out_c)
        self.assertIn("history_saved: true", out_c)
        self.assertIn("resume_hint:", out_c)
        self.assertFalse(cancel_marker.exists(), "clear_active_turn must clean up cancel-<did>.req marker")

        with cd.history_file_lock(timeout_sec=5.0):
            _, recs_c = cd._read_history_records_locked()
        last_rec = recs_c[-1]
        self.assertEqual(last_rec["status"], "interrupted")
        self.assertIn("流式第一段：已定位锁竞争根因。", last_rec["response"])

        if child_pid_file.is_file():
            gc_pid = int(child_pid_file.read_text().strip())
            for _ in range(15):
                if not cd.is_pid_alive(gc_pid):
                    break
                time_mod.sleep(0.1)
            self.assertFalse(cd.is_pid_alive(gc_pid), "Process-group teardown must leave zero orphan grandchildren")

    def test_v45_post_review_p0_p1_hardening_edges(self) -> None:
        import time as time_mod

        now_ts = time_mod.time()
        conv_a = "11111111-1111-4111-8111-111111111111"
        conv_b = "22222222-2222-4222-8222-222222222222"
        expired_root = "01a26b00-0000-7000-8000-000000000001"
        surviving_child = "01a26b00-0000-7000-8000-000000000002"
        live_only_sid = "01a26b00-0000-7000-8000-000000000003"
        untracked_sid = "01a26b00-0000-7000-8000-000000000004"

        # 1) P0-01: Expired root record missing, only derived child surviving under conv_b -> conv_a --allow-untracked-resume MUST reject!
        cd.append_history_record(
            {
                "ts": now_ts - 120.0,
                "dispatch_id": "d-child-b",
                "mode": "resume",
                "status": "ok",
                "session_id": surviving_child,
                "parent_session_id": expired_root,
                "root_session_id": expired_root,
                "agy_conversation_id": conv_b,
                "title": "[研讨] B 的派生线程",
                "prompt": "p",
                "response": "r",
            }
        )
        meta_exp = cd.lookup_session_history_meta(expired_root)
        self.assertTrue(meta_exp.get("exists"))
        self.assertEqual(meta_exp.get("agy_conversation_id"), conv_b)

        p_res = cd.build_parser()
        args_hijack_expired = p_res.parse_args(
            ["resume", "--session", expired_root, "--allow-untracked-resume", "-C", str(self.td), "try hijack"]
        )
        with mock.patch.dict(os.environ, {"ANTIGRAVITY_CONVERSATION_ID": conv_a}, clear=False), mock.patch.object(
            cd, "find_codex_bin", return_value="/bin/echo"
        ):
            rc_exp = cd.cmd_resume(args_hijack_expired)
        self.assertEqual(rc_exp, cd.EXIT_USAGE, "Expired root with surviving conv_b child must reject conv_a resume")

        # Live in-flight turn in conv_b (AND unscoped live turn from another live PID) rejects conv_a --allow-untracked-resume!
        sleeper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(15)"])
        try:
            for live_conv in (conv_b, ""):
                cd.write_active_turn(
                    {
                        "dispatch_id": "live-other-turn",
                        "pid": sleeper.pid,
                        "mode": "discuss",
                        "state": "responding",
                        "session_id": live_only_sid,
                        "root_session_id": live_only_sid,
                        "agy_conversation_id": live_conv,
                        "started_at": now_ts - 5.0,
                    }
                )
                try:
                    args_hijack_live = p_res.parse_args(
                        ["resume", "--session", live_only_sid, "--allow-untracked-resume", "-C", str(self.td), "try live hijack"]
                    )
                    with mock.patch.dict(os.environ, {"ANTIGRAVITY_CONVERSATION_ID": conv_a}, clear=False), mock.patch.object(
                        cd, "find_codex_bin", return_value="/bin/echo"
                    ):
                        rc_live = cd.cmd_resume(args_hijack_live)
                    self.assertEqual(rc_live, cd.EXIT_USAGE, f"Live turn (conv={live_conv!r}) must reject conv_a claim")
                finally:
                    cd.clear_active_turn("live-other-turn", live_conv)
        finally:
            sleeper.terminate()
            with contextlib.suppress(Exception):
                sleeper.wait(timeout=3)

        # Round-2 P0-01: If initial strict write_active_turn fails with OSError, resume MUST exit EXIT_ERROR with ZERO AppServerClient instantiations!
        rpc_created = 0

        class _NeverStartClient:
            def __init__(self, *_a: object, **_kw: object) -> None:
                nonlocal rpc_created
                rpc_created += 1

        args_claim_io_fail = p_res.parse_args(
            ["resume", "--session", untracked_sid, "--allow-untracked-resume", "-C", str(self.td), "claim io fail"]
        )
        with mock.patch.dict(os.environ, {"ANTIGRAVITY_CONVERSATION_ID": conv_a}, clear=False), mock.patch.object(
            cd, "find_codex_bin", return_value="/bin/echo"
        ), mock.patch.object(cd, "AppServerClient", _NeverStartClient), mock.patch.object(
            cd, "_atomic_write_bytes", side_effect=OSError("simulated ENOSPC during active claim")
        ):
            rc_io = cd.cmd_resume(args_claim_io_fail)
        self.assertEqual(rc_io, cd.EXIT_ERROR)
        self.assertEqual(rpc_created, 0, "Failed active-turn claim must abort before starting AppServerClient")

        # 2) P1-01, P1-02 & Round-2 P1-03 / P2-02:
        #    - Shared-root (root, conv_a) pending_user survives BOTH conv_b resume AND legacy unscoped resume on conv_b's derived SID / ambiguous SID!
        #    - append_history_record safely normalizes ts=None and ts=10**25 without TypeError/OverflowError!
        self.assertTrue(
            cd.append_history_record(
                {
                    "ts": None,
                    "dispatch_id": "d-null-ts",
                    "mode": "discuss",
                    "status": "ok",
                    "session_id": "sid-null-ts",
                    "root_session_id": "sid-null-ts",
                    "agy_conversation_id": conv_a,
                    "prompt": "p",
                    "response": "r",
                }
            )
        )
        self.assertTrue(
            cd.append_history_record(
                {
                    "ts": 10**25,
                    "dispatch_id": "d-huge-ts",
                    "mode": "discuss",
                    "status": "ok",
                    "session_id": "sid-huge-ts",
                    "root_session_id": "sid-huge-ts",
                    "agy_conversation_id": conv_a,
                    "prompt": "p",
                    "response": "r",
                }
            )
        )
        prune_pairs = [(json.dumps(obj), obj) for obj in [
            # Malformed timestamps (None, bool, string, huge)
            {"ts": None, "dispatch_id": "bad1", "mode": "discuss", "status": "ok", "session_id": "r-bad-ts", "root_session_id": "r-bad-ts"},
            {"ts": "not-a-number", "dispatch_id": "bad2", "mode": "discuss", "status": "ok", "session_id": "r-bad-ts2", "root_session_id": "r-bad-ts2"},
            {"ts": True, "dispatch_id": "bad3", "mode": "discuss", "status": "ok", "session_id": "r-bad-ts3", "root_session_id": "r-bad-ts3"},
            # Oldest root: shared between conv_a (pending_user) and conv_b derived SID + legacy unscoped resume on conv_b derived SID AND unknown SID!
            {"ts": now_ts - 5000, "dispatch_id": "sh-d1", "mode": "discuss", "status": "ok", "session_id": "r-shared-pend", "root_session_id": "r-shared-pend", "agy_conversation_id": conv_a},
            {"ts": now_ts - 4900, "dispatch_id": "sh-c1", "mode": "conclude", "verdict": "pending_user", "status": "ok", "session_id": "r-shared-pend", "root_session_id": "r-shared-pend", "agy_conversation_id": conv_a},
            {"ts": now_ts - 4850, "dispatch_id": "sh-b0", "mode": "resume", "status": "ok", "session_id": "sid-b-branch", "parent_session_id": "r-shared-pend", "root_session_id": "r-shared-pend", "agy_conversation_id": conv_b},
            {"ts": now_ts - 4800, "dispatch_id": "sh-b-legacy", "mode": "resume", "status": "ok", "session_id": "sid-b-branch", "root_session_id": "r-shared-pend"},
            {"ts": now_ts - 4750, "dispatch_id": "sh-unowned-legacy", "mode": "resume", "status": "ok", "session_id": "sid-unowned-branch", "root_session_id": "r-shared-pend"},
            # Two more protected roots so max_roots=2 is already exceeded by protected roots alone!
            {"ts": now_ts - 3000, "dispatch_id": "p2-d", "mode": "discuss", "status": "ok", "session_id": "r-prot-2", "root_session_id": "r-prot-2", "agy_conversation_id": conv_a},
            {"ts": now_ts - 2900, "dispatch_id": "p2-c", "mode": "conclude", "verdict": "pending_user", "status": "ok", "session_id": "r-prot-2", "root_session_id": "r-prot-2", "agy_conversation_id": conv_a},
            # Evictable settled old root
            {"ts": now_ts - 2000, "dispatch_id": "ev-d", "mode": "discuss", "status": "ok", "session_id": "r-evict-me", "root_session_id": "r-evict-me", "agy_conversation_id": conv_a},
            # Brand-new record protected via protected_roots={"r-brand-new"}
            {"ts": now_ts - 1, "dispatch_id": "new-d", "mode": "discuss", "status": "ok", "session_id": "r-brand-new", "root_session_id": "r-brand-new", "agy_conversation_id": conv_a},
        ]]
        kept_pruned, _ = cd._prune_orphan_and_excess_history(
            prune_pairs,
            ref_ts=now_ts,
            max_roots=2,
            protected_roots={"r-brand-new"},
        )
        kept_roots = {json.loads(ln).get("root_session_id") for ln in kept_pruned}
        self.assertIn("r-shared-pend", kept_roots, "Legacy unscoped resume must never clear conv_a pending_user protection")
        self.assertIn("r-prot-2", kept_roots)
        self.assertIn("r-brand-new", kept_roots, "Newly appended root must survive compaction even when max_roots protected")
        self.assertNotIn("r-evict-me", kept_roots)

        # 3) P1-03, P1-04 & P2-03: Unscoped mixed-conv batch rejection, 0 RPCs under history.lock, --only-settled guard, and partial JSON output on RPC TimeoutError
        sid_a1 = "01a26b00-1111-7000-8000-000000000011"
        sid_a2 = "01a26b00-1111-7000-8000-000000000012"
        sid_a3 = "01a26b00-1111-7000-8000-000000000013"
        for s_id, v_state in ((sid_a1, "agreed"), (sid_a2, "pending_user"), (sid_a3, "compromise")):
            cd.append_history_record(
                {
                    "ts": now_ts,
                    "dispatch_id": f"d-{s_id[-2:]}",
                    "mode": "discuss",
                    "status": "ok",
                    "session_id": s_id,
                    "root_session_id": s_id,
                    "agy_conversation_id": conv_a,
                    "title": f"Topic {s_id[-2:]}",
                    "prompt": "p",
                    "response": "r",
                }
            )
            cd.append_history_record(
                {
                    "ts": now_ts + 1,
                    "dispatch_id": f"c-{s_id[-2:]}",
                    "based_on_dispatch_id": f"d-{s_id[-2:]}",
                    "mode": "conclude",
                    "verdict": v_state,
                    "status": "ok",
                    "session_id": s_id,
                    "root_session_id": s_id,
                    "agy_conversation_id": conv_a,
                    "response": "summary",
                }
            )

        # Unscoped batch mixing conv_a (sid_a1) and conv_b (surviving_child) MUST return EXIT_USAGE
        args_mixed = p_res.parse_args(
            ["cleanup", "--session", sid_a1, "--session", surviving_child, "--action", "archive", "--source", "agy_sync", "--json"]
        )
        self.assertEqual(cd.cmd_cleanup(args_mixed), cd.EXIT_USAGE)

        # Scoped batch with --only-settled where sid_a1 succeeds, sid_a2 is skipped (pending_user != settled), and sid_a3 hits RPC TimeoutError!
        # Also verify history.lock is NOT held during ANY RPC call!
        rpc_lock_free_checks: list[bool] = []

        class LockCheckingTimeoutClient:
            def __init__(self, _bin: str) -> None:
                pass

            def __enter__(self) -> "LockCheckingTimeoutClient":
                return self

            def __exit__(self, *_exc: object) -> None:
                return None

            def call(self, method: str, params: dict, timeout_sec: float = 6.0) -> dict:
                # Attempt non-blocking history_file_lock inside RPC to prove cmd_cleanup released history.lock before RPC!
                with cd.history_file_lock(timeout_sec=0.05):
                    rpc_lock_free_checks.append(True)
                tid = params.get("threadId")
                if tid == sid_a3 and method == "thread/archive":
                    raise TimeoutError("simulated slow remote archive timeout")
                if method == "thread/read":
                    return {"result": {"thread": {"id": tid, "status": {"type": "idle"}}}}
                return {"result": {}}

        import io
        buf_json = io.StringIO()
        args_partial = p_res.parse_args(
            [
                "cleanup",
                "--session",
                sid_a1,
                "--session",
                sid_a2,
                "--session",
                sid_a3,
                "--action",
                "archive",
                "--only-settled",
                "--conversation",
                conv_a,
                "--json",
            ]
        )
        with mock.patch.object(cd, "find_codex_bin", return_value="/bin/echo"), mock.patch.object(
            cd, "AppServerClient", LockCheckingTimeoutClient
        ), contextlib.redirect_stdout(buf_json):
            rc_part = cd.cmd_cleanup(args_partial)
        self.assertEqual(rc_part, cd.EXIT_LOCK_BUSY)
        self.assertTrue(len(rpc_lock_free_checks) >= 3, "Every RPC must execute outside history.lock")
        parsed_part = json.loads(buf_json.getvalue().strip().splitlines()[-1])
        by_sid = {r["session_id"]: r for r in parsed_part["results"]}
        self.assertTrue(by_sid[sid_a1]["ok"])
        self.assertEqual(by_sid[sid_a2]["status"], "not_settled")
        self.assertEqual(by_sid[sid_a3]["status"], "rpc_timeout")

        # Round-2 P1-04, P1-05 & P2-01:
        # - `resume -s workspace-write --phase 执行磋商` reopens debate -> `--only-settled` MUST skip (`not_settled`)
        # - Non-dict `thread` in `thread/read` (`{"result": {"thread": "bad"}}`) MUST NOT raise AttributeError and still emits `--json`
        # - Concurrent `cmd_conclude` while `cmd_cleanup` holds per-root cleanup marker during Step 3 RPC MUST return EXIT_LOCK_BUSY
        sid_reconsult = "01a26b00-1111-7000-8000-000000000014"
        sid_baddict = "01a26b00-1111-7000-8000-000000000015"
        sid_conc_guard = "01a26b00-1111-7000-8000-000000000016"
        for s_id in (sid_reconsult, sid_baddict, sid_conc_guard):
            cd.append_history_record(
                {
                    "ts": now_ts,
                    "dispatch_id": f"d-{s_id[-2:]}",
                    "mode": "discuss",
                    "status": "ok",
                    "session_id": s_id,
                    "root_session_id": s_id,
                    "agy_conversation_id": conv_a,
                    "title": f"Topic {s_id[-2:]}",
                    "prompt": "p",
                    "response": "r",
                }
            )
            cd.append_history_record(
                {
                    "ts": now_ts + 1,
                    "dispatch_id": f"c-{s_id[-2:]}",
                    "based_on_dispatch_id": f"d-{s_id[-2:]}",
                    "mode": "conclude",
                    "verdict": "agreed",
                    "status": "ok",
                    "session_id": s_id,
                    "root_session_id": s_id,
                    "agy_conversation_id": conv_a,
                    "response": "agreed",
                }
            )
        # Re-open debate on sid_reconsult via write-mode `执行磋商`
        cd.append_history_record(
            {
                "ts": now_ts + 2,
                "dispatch_id": "d-reconsult-14",
                "mode": "resume",
                "phase": "执行磋商",
                "sandbox": "workspace-write",
                "status": "ok",
                "session_id": sid_reconsult,
                "root_session_id": sid_reconsult,
                "agy_conversation_id": conv_a,
                "title": "Topic 14",
                "prompt": "reconsult",
                "response": "reopened",
            }
        )

        concurrent_conclude_rc: list[int] = []

        class _MidRpcConcludeAndBadDictClient:
            def __init__(self, _bin: str) -> None:
                pass

            def __enter__(self) -> "_MidRpcConcludeAndBadDictClient":
                return self

            def __exit__(self, *_exc: object) -> None:
                return None

            def call(self, method: str, params: dict, timeout_sec: float = 6.0) -> dict:
                tid = params.get("threadId")
                if tid == sid_baddict and method == "thread/read":
                    return {"result": {"thread": "malformed-string-thread"}}
                if tid == sid_conc_guard and method == "thread/archive":
                    # Spawn another process attempting `conclude` on sid_conc_guard mid-archive RPC!
                    r_con = subprocess.run(
                        [
                            sys.executable,
                            str(SCRIPT_DIR / "council_dispatch.py"),
                            "conclude",
                            "--session",
                            sid_conc_guard,
                            "--verdict",
                            "pending_user",
                            "try mutate verdict mid-archive",
                        ],
                        env=self._env,
                        capture_output=True,
                        text=True,
                        timeout=10,
                    )
                    concurrent_conclude_rc.append(r_con.returncode)
                if method == "thread/read":
                    return {"result": {"thread": {"id": tid, "status": {"type": "idle"}}}}
                return {"result": {}}

        _MidRpcConcludeAndBadDictClient._env = self._subproc_env(ANTIGRAVITY_CONVERSATION_ID=conv_a)
        buf_r2 = io.StringIO()
        args_r2 = p_res.parse_args(
            [
                "cleanup",
                "--session",
                sid_reconsult,
                "--session",
                sid_baddict,
                "--session",
                sid_conc_guard,
                "--action",
                "archive",
                "--only-settled",
                "--conversation",
                conv_a,
                "--json",
            ]
        )
        with mock.patch.object(cd, "find_codex_bin", return_value="/bin/echo"), mock.patch.object(
            cd, "AppServerClient", _MidRpcConcludeAndBadDictClient
        ), contextlib.redirect_stdout(buf_r2):
            rc_r2 = cd.cmd_cleanup(args_r2)
        self.assertEqual(rc_r2, cd.EXIT_ERROR)
        parsed_r2 = json.loads(buf_r2.getvalue().strip().splitlines()[-1])
        by_sid_r2 = {r["session_id"]: r for r in parsed_r2["results"]}
        self.assertEqual(by_sid_r2[sid_reconsult]["status"], "not_settled", "Write-mode 执行磋商 must reopen debate in Python too")
        self.assertEqual(by_sid_r2[sid_baddict]["status"], "empty_thread_status", "Non-dict thread must fail gracefully with JSON")
        self.assertTrue(by_sid_r2[sid_conc_guard]["ok"])
        self.assertEqual(concurrent_conclude_rc, [cd.EXIT_LOCK_BUSY], "Concurrent conclude during archive RPC must return EXIT_LOCK_BUSY")

        # 4) P1-07, P2-04 & P1-10: Unclosed streaming secret redaction, spaced TOML MCP section header, and POSIX FIFO non-blocking guard
        partial_leak = '配置检查: api_key = "super_secret_unclosed_value'
        redacted_partial = cd.redact_streaming_partial(partial_leak)
        self.assertNotIn("super_secret_unclosed_value", redacted_partial)
        self.assertIn("***REDACTED***", redacted_partial)

        partial_pem = "key:\n-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgw"
        self.assertNotIn("MIIEvgIBADAN", cd.redact_streaming_partial(partial_pem))

        spaced_toml = self.td / "spaced_mcp.toml"
        spaced_toml.write_text('[ mcp_servers . "spaced-server" ]\ncommand = "node"\n', encoding="utf-8")
        self.assertIn("spaced-server", cd.discover_configured_mcp_servers(spaced_toml))

        if os.name != "nt" and hasattr(os, "mkfifo"):
            fifo_p = self.td / "writerless.fifo"
            os.mkfifo(fifo_p)
            import time as t_fifo
            t_f0 = t_fifo.monotonic()
            with self.assertRaises(ValueError) as fifo_ctx:
                cd._read_safe_utf8_file(str(fifo_p), "--prompt-file", max_bytes=65536)
            self.assertLess(t_fifo.monotonic() - t_f0, 1.0, "Writerless FIFO must fail non-blockingly")
            self.assertIn("regular file", str(fifo_ctx.exception))

        # 5) P1-06 & P1-08: Retry output reset + duplicate item/completed dedup + init-window auth.json switch skips stale quota cache write
        auth_home = self.td / "codex_init_race"
        auth_home.mkdir(parents=True, exist_ok=True)
        auth_json_p = auth_home / "auth.json"
        auth_json_p.write_text('{"acct":"A"}\n', encoding="utf-8")

        race_codex = self.td / "race_codex.py"
        race_codex.write_text(
            textwrap.dedent(
                f"""\
                #!/usr/bin/env python3
                import json, os, sys
                if "--version" in sys.argv:
                    print("0.177.1")
                    sys.exit(0)
                turn_calls = 0
                for raw in sys.stdin:
                    msg = json.loads(raw)
                    mid = msg.get("id")
                    method = msg.get("method")
                    if method == "initialize":
                        # User switches auth.json to Account B mid-initialization while this AppServer stays bound to Account A!
                        open({str(auth_json_p)!r}, "w").write('{{"acct":"B_switched_during_init"}}\\n')
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{}}}}), flush=True)
                    elif method == "account/read":
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"account": {{"type": "chatgpt", "email": "staleA@example.com", "planType": "team"}}}}}}), flush=True)
                    elif method == "account/rateLimits/read":
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"ordinaryUsageAllowed": True, "rateLimits": {{"limitId": "codex", "primary": {{"usedPercent": 11}}}}}}}}), flush=True)
                    elif method == "model/list":
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"data": [{{"id": "gpt-6.3-astra", "supportedReasoningEfforts": [{{"reasoningEffort": "high"}}]}}]}}}}), flush=True)
                    elif method == "thread/start":
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"thread": {{"id": "01a26b00-8888-7888-8888-888888888888"}}}}}}), flush=True)
                    elif method == "thread/name/set":
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{}}}}), flush=True)
                    elif method == "turn/start":
                        turn_calls += 1
                        t_id = f"turn-r{{turn_calls}}"
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"turn": {{"id": t_id}}}}}}), flush=True)
                        if turn_calls == 1:
                            print(json.dumps({{"jsonrpc": "2.0", "method": "item/completed", "params": {{"threadId": "01a26b00-8888-7888-8888-888888888888", "turnId": t_id, "item": {{"id": "old1", "type": "agentMessage", "text": "STALE_RETRY_1_OUTPUT"}}}}}}), flush=True)
                            print(json.dumps({{"jsonrpc": "2.0", "method": "turn/completed", "params": {{"threadId": "01a26b00-8888-7888-8888-888888888888", "turn": {{"id": t_id, "status": "failed", "error": {{"message": "429 Too Many Requests, retry-after: 0"}}}}}}}}), flush=True)
                        else:
                            print(json.dumps({{"jsonrpc": "2.0", "method": "item/completed", "params": {{"threadId": "01a26b00-8888-7888-8888-888888888888", "turnId": t_id, "item": {{"id": "dup-final", "type": "agentMessage", "text": "CLEAN_FINAL_ANSWER"}}}}}}), flush=True)
                            print(json.dumps({{"jsonrpc": "2.0", "method": "item/completed", "params": {{"threadId": "01a26b00-8888-7888-8888-888888888888", "turnId": t_id, "item": {{"id": "dup-final", "type": "agentMessage", "text": "CLEAN_FINAL_ANSWER"}}}}}}), flush=True)
                            print(json.dumps({{"jsonrpc": "2.0", "method": "turn/completed", "params": {{"threadId": "01a26b00-8888-7888-8888-888888888888", "turn": {{"id": t_id, "status": "completed"}}}}}}), flush=True)
                """
            ),
            encoding="utf-8",
        )
        if cd.QUOTA_CACHE_FILE.exists():
            cd.QUOTA_CACHE_FILE.unlink()
        r_race = subprocess.run(
            [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "discuss", "-C", str(self.td), "retry & init race"],
            env=self._subproc_env(CODEX_CLI_PATH=str(race_codex), CODEX_HOME=str(auth_home)),
            capture_output=True,
            text=True,
            timeout=20,
        )
        self.assertEqual(r_race.returncode, cd.EXIT_OK, r_race.stdout + r_race.stderr)
        self.assertNotIn("STALE_RETRY_1_OUTPUT", r_race.stdout, "Failed retry attempt output must be cleared before retry")
        self.assertEqual(r_race.stdout.count("CLEAN_FINAL_ANSWER"), 1, "Duplicate item/completed events must be deduplicated")
        self.assertFalse(
            cd.QUOTA_CACHE_FILE.exists(),
            "Account A quota must NOT be cached when auth.json switched to Account B during AppServer init",
        )

        # 6) Round-2 P1-01: Mid-turn EOF / crash after streaming unclosed secret MUST redact secret in BOTH stdout AND history.jsonl!
        eof_secret_codex = self.td / "eof_secret_codex.py"
        eof_secret_codex.write_text(
            textwrap.dedent(
                """\
                #!/usr/bin/env python3
                import json, sys
                if "--version" in sys.argv:
                    print("0.177.1")
                    sys.exit(0)
                for raw in sys.stdin:
                    msg = json.loads(raw)
                    mid = msg.get("id")
                    method = msg.get("method")
                    if method in ("initialize", "thread/name/set"):
                        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {}}), flush=True)
                    elif method == "account/read":
                        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"account": {"type": "chatgpt", "email": "u@example.com", "planType": "team"}}}), flush=True)
                    elif method == "account/rateLimits/read":
                        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"ordinaryUsageAllowed": True, "rateLimits": {"limitId": "codex", "primary": {"usedPercent": 5}}}}), flush=True)
                    elif method == "model/list":
                        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"data": [{"id": "gpt-6.3-astra", "supportedReasoningEfforts": [{"reasoningEffort": "high"}]}]}}), flush=True)
                    elif method == "thread/start":
                        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"thread": {"id": "01a26b00-9999-7999-8999-999999999999"}}}), flush=True)
                    elif method == "turn/start":
                        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"turn": {"id": "turn-eof"}}}), flush=True)
                        print(json.dumps({"jsonrpc": "2.0", "method": "item/agentMessage/delta", "params": {"threadId": "01a26b00-9999-7999-8999-999999999999", "turnId": "turn-eof", "itemId": "i-leak", "delta": '配置片段: api_key = "HALF_STREAMED_EOF_SECRET_9911'}}), flush=True)
                        sys.exit(1)
                """
            ),
            encoding="utf-8",
        )
        r_eof = subprocess.run(
            [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "discuss", "-C", str(self.td), "eof secret check"],
            env=self._subproc_env(CODEX_CLI_PATH=str(eof_secret_codex)),
            capture_output=True,
            text=True,
            timeout=15,
        )
        self.assertEqual(r_eof.returncode, cd.EXIT_ERROR)
        self.assertNotIn("HALF_STREAMED_EOF_SECRET_9911", r_eof.stdout, "Mid-turn EOF stdout must never leak unclosed secret")
        self.assertIn("***REDACTED***", r_eof.stdout)
        raw_hist_after_eof = cd.HISTORY_FILE.read_text(encoding="utf-8")
        self.assertNotIn("HALF_STREAMED_EOF_SECRET_9911", raw_hist_after_eof, "Mid-turn EOF history.jsonl must never leak unclosed secret")

        # 7) Round-3 P1-04 & P1-06:
        #    - ENOSPC on `_write_root_cleanup_marker` MUST abort BEFORE issuing any `thread/archive` RPC!
        #    - Dead-PID `recover-<did>.json` snapshot MUST be automatically folded into `history.jsonl` on next locked read!
        archive_rpcs_on_marker_fail: list[str] = []

        class _MarkerFailCheckClient:
            def __init__(self, _bin: str) -> None:
                pass

            def __enter__(self) -> "_MarkerFailCheckClient":
                return self

            def __exit__(self, *_exc: object) -> None:
                return None

            def call(self, method: str, params: dict, timeout_sec: float = 6.0) -> dict:
                tid = str(params.get("threadId") or "")
                if method == "thread/archive":
                    archive_rpcs_on_marker_fail.append(tid)
                return {"result": {"thread": {"id": tid, "status": {"type": "idle"}}}}

        sid_mk_fail = "01a26b00-1111-7000-8000-000000000017"
        cd.append_history_record(
            {
                "ts": now_ts,
                "dispatch_id": "d-mk-17",
                "mode": "discuss",
                "status": "ok",
                "session_id": sid_mk_fail,
                "root_session_id": sid_mk_fail,
                "agy_conversation_id": conv_a,
                "title": "Marker Fail Topic",
                "prompt": "p",
                "response": "r",
            }
        )
        orig_atomic = cd._atomic_write_bytes

        def _fail_only_cleanup_marker(target: Path, data: bytes, prefix: str = ".tmp-") -> None:
            if prefix == ".cleanup-mk-":
                raise OSError("simulated ENOSPC on cleanup marker")
            return orig_atomic(target, data, prefix=prefix)

        buf_mk = io.StringIO()
        args_mk = p_res.parse_args(
            ["cleanup", "--session", sid_mk_fail, "--action", "archive", "--conversation", conv_a, "--json"]
        )
        with mock.patch.object(cd, "find_codex_bin", return_value="/bin/echo"), mock.patch.object(
            cd, "AppServerClient", _MarkerFailCheckClient
        ), mock.patch.object(cd, "_atomic_write_bytes", side_effect=_fail_only_cleanup_marker), contextlib.redirect_stdout(buf_mk):
            rc_mk = cd.cmd_cleanup(args_mk)
        self.assertEqual(rc_mk, cd.EXIT_ERROR)
        self.assertEqual(archive_rpcs_on_marker_fail, [], "Cleanup marker write failure must block remote thread/archive RPC")

        # Recovery journal replay when interrupted process was killed BEFORE history.jsonl ever existed!
        # Also verify cross-conversation `resume --allow-untracked-resume` from conv_b is rejected even when history.jsonl is missing!
        if cd.HISTORY_FILE.exists():
            cd.HISTORY_FILE.unlink()
        sid_rec_journal = "01a26b00-1111-7000-8000-000000000018"
        snap_file = cd._recovery_snapshot_path("rec-did-18")
        snap_file.write_text(
            json.dumps(
                {
                    "pid": 99999991,  # non-existent dead PID
                    "ts": now_ts,
                    "record": {
                        "ts": now_ts,
                        "dispatch_id": "rec-did-18",
                        "mode": "discuss",
                        "status": "interrupted",
                        "turn_started": True,
                        "session_id": sid_rec_journal,
                        "root_session_id": sid_rec_journal,
                        "agy_conversation_id": conv_a,
                        "title": "[研讨] 强杀恢复快照",
                        "prompt": "p",
                        "response": "已恢复的部分流式内容",
                        "error": "interrupted_by_signal",
                    },
                },
                ensure_ascii=False,
            )
            + "\n",
            encoding="utf-8",
        )
        self.assertFalse(cd.HISTORY_FILE.exists(), "Test precondition: history.jsonl does not exist yet")
        args_hijack_rec = p_res.parse_args(
            ["resume", "--session", sid_rec_journal, "--allow-untracked-resume", "-C", str(self.td), "hijack first-turn snap"]
        )
        with mock.patch.dict(os.environ, {"ANTIGRAVITY_CONVERSATION_ID": conv_b}, clear=False), mock.patch.object(
            cd, "find_codex_bin", return_value="/bin/echo"
        ):
            rc_rec_hijack = cd.cmd_resume(args_hijack_rec)
        self.assertEqual(
            rc_rec_hijack,
            cd.EXIT_USAGE,
            "Cross-conv resume must see recover-*.json ownership even when history.jsonl did not exist beforehand",
        )
        meta_rec = cd.lookup_session_history_meta(sid_rec_journal)
        self.assertTrue(meta_rec.get("exists"), "Dead-PID recovery snapshot must fold into history automatically")
        self.assertEqual(meta_rec.get("agy_conversation_id"), conv_a)
        self.assertFalse(snap_file.exists(), "Folded recovery snapshot must be unlinked cleanly")
        self.assertIn("rec-did-18", cd.HISTORY_FILE.read_text(encoding="utf-8"))

    def test_v46_retry_wait_show_quota_recovery_and_transient_network_retry(self) -> None:
        conv_a = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        conv_b = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
        log_file = self.td / "v46_rpc_log.jsonl"
        fake_codex = self.td / "fake_codex_v46.py"
        fake_codex.write_text(
            textwrap.dedent(
                f"""\
                #!/usr/bin/env python3
                import json, os, sys, time
                if "--version" in sys.argv:
                    print("0.177.1")
                    sys.exit(0)
                scenario = os.environ.get("V46_SCENARIO", "ok")
                log_path = {str(log_file)!r}
                turn_calls = 0

                def rec(method, params):
                    with open(log_path, "a", encoding="utf-8") as fh:
                        fh.write(json.dumps({{"scenario": scenario, "method": method, "params": params}}, ensure_ascii=False) + "\\n")

                for raw in sys.stdin:
                    msg = json.loads(raw)
                    mid = msg.get("id")
                    method = msg.get("method")
                    params = msg.get("params") or {{}}
                    if method in ("initialize", "thread/name/set"):
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{}}}}), flush=True)
                    elif method == "account/read":
                        email = "acctB@example.com" if scenario in ("acct_b_ok", "same_acct_recovered_b") else "acctA@example.com"
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"account": {{"type": "chatgpt", "email": email, "planType": "team"}}}}}}), flush=True)
                    elif method == "account/rateLimits/read":
                        used = 100 if scenario == "preflight_exhausted" else 12
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"ordinaryUsageAllowed": used < 100, "rateLimits": {{"limitId": "codex", "primary": {{"usedPercent": used}}}}}}}}), flush=True)
                    elif method == "model/list":
                        if scenario == "acct_b_ok":
                            models = [{{"id": "gpt-6.2-sol", "isDefault": True, "supportedReasoningEfforts": [{{"reasoningEffort": "high"}}]}}]
                        else:
                            models = [
                                {{"id": "gpt-6.3-astra", "isDefault": True, "supportedReasoningEfforts": [{{"reasoningEffort": "high"}}]}},
                                {{"id": "gpt-6.2-sol", "supportedReasoningEfforts": [{{"reasoningEffort": "high"}}]}},
                            ]
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"data": models}}}}), flush=True)
                    elif method == "thread/read":
                        rec(method, params)
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"thread": {{"id": params.get("threadId"), "cwd": {str(self.td)!r}}}}}}}), flush=True)
                    elif method == "thread/start":
                        rec(method, params)
                        if scenario == "thread_start_error":
                            print(json.dumps({{"jsonrpc": "2.0", "id": mid, "error": {{"code": -32000, "message": "temporary upstream 503"}}}}), flush=True)
                        else:
                            tid = "01a26c00-0000-7000-8000-000000000002" if scenario == "acct_b_ok" else "01a26c00-0000-7000-8000-000000000001"
                            print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"thread": {{"id": tid}}}}}}), flush=True)
                    elif method == "thread/resume":
                        rec(method, params)
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"thread": {{"id": params.get("threadId")}}}}}}), flush=True)
                    elif method == "turn/start":
                        turn_calls += 1
                        rec(method, params)
                        tid = params.get("threadId")
                        turn_id = f"turn-{{turn_calls}}"
                        print(json.dumps({{"jsonrpc": "2.0", "id": mid, "result": {{"turn": {{"id": turn_id}}}}}}), flush=True)
                        if scenario == "midturn_quota":
                            print(json.dumps({{"jsonrpc": "2.0", "method": "item/agentMessage/delta", "params": {{"threadId": tid, "turnId": turn_id, "itemId": "i1", "delta": "部分检查进展"}}}}), flush=True)
                            print(json.dumps({{"jsonrpc": "2.0", "method": "turn/completed", "params": {{"threadId": tid, "turn": {{"id": turn_id, "status": "failed", "error": {{"message": "Your workspace is out of credits.", "codexErrorInfo": "usageLimitExceeded"}}}}}}}}), flush=True)
                        elif scenario == "transient_net_then_ok":
                            if turn_calls == 1:
                                print(json.dumps({{"jsonrpc": "2.0", "method": "item/agentMessage/delta", "params": {{"threadId": tid, "turnId": turn_id, "itemId": "i1", "delta": "初步分析"}}}}), flush=True)
                                print(json.dumps({{"jsonrpc": "2.0", "method": "turn/completed", "params": {{"threadId": tid, "turn": {{"id": turn_id, "status": "failed", "error": {{"message": "503 Service Unavailable: stream disconnected"}}}}}}}}), flush=True)
                            else:
                                print(json.dumps({{"jsonrpc": "2.0", "method": "item/completed", "params": {{"threadId": tid, "turnId": turn_id, "item": {{"id": "i2", "type": "agentMessage", "text": "TRANSIENT_RECOVERY_OK"}}}}}}), flush=True)
                                print(json.dumps({{"jsonrpc": "2.0", "method": "turn/completed", "params": {{"threadId": tid, "turn": {{"id": turn_id, "status": "completed"}}}}}}), flush=True)
                        elif scenario == "slow_for_wait":
                            time.sleep(1.5)
                            print(json.dumps({{"jsonrpc": "2.0", "method": "item/completed", "params": {{"threadId": tid, "turnId": turn_id, "item": {{"id": "iw", "type": "agentMessage", "text": "WAIT_COLLECTED_RESULT_OK"}}}}}}), flush=True)
                            print(json.dumps({{"jsonrpc": "2.0", "method": "turn/completed", "params": {{"threadId": tid, "turn": {{"id": turn_id, "status": "completed"}}}}}}), flush=True)
                        else:
                            print(json.dumps({{"jsonrpc": "2.0", "method": "item/completed", "params": {{"threadId": tid, "turnId": turn_id, "item": {{"id": "if", "type": "agentMessage", "text": f"RETRY_COMPLETED_{{scenario}}"}}}}}}), flush=True)
                            print(json.dumps({{"jsonrpc": "2.0", "method": "turn/completed", "params": {{"threadId": tid, "turn": {{"id": turn_id, "status": "completed"}}}}}}), flush=True)
                """
            ),
            encoding="utf-8",
        )

        # 1) Same-account quota recovery: --prev-account with SAME fp MUST return EXIT_OK when exhausted=False!
        env_q_ex = self._subproc_env(CODEX_CLI_PATH=str(fake_codex), V46_SCENARIO="preflight_exhausted", ANTIGRAVITY_CONVERSATION_ID=conv_a)
        rq_ex = subprocess.run(
            [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "quota", "--refresh"],
            env=env_q_ex, capture_output=True, text=True, encoding="utf-8", timeout=15,
        )
        self.assertEqual(rq_ex.returncode, cd.EXIT_QUOTA_EXHAUSTED, rq_ex.stdout + rq_ex.stderr)
        m_fp = re.search(r"^account_fp:\s*(\S+)", rq_ex.stdout, re.MULTILINE)
        self.assertIsNotNone(m_fp)
        acct_a_fp = m_fp.group(1)

        env_q_same_ok = self._subproc_env(CODEX_CLI_PATH=str(fake_codex), V46_SCENARIO="ok", ANTIGRAVITY_CONVERSATION_ID=conv_a)
        rq_rec = subprocess.run(
            [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "quota", "--refresh", "--prev-account", acct_a_fp],
            env=env_q_same_ok, capture_output=True, text=True, encoding="utf-8", timeout=15,
        )
        self.assertEqual(rq_rec.returncode, cd.EXIT_OK, rq_rec.stdout + rq_rec.stderr)
        self.assertIn("account_switched: false", rq_rec.stdout)
        self.assertIn("can_continue_gpt: true", rq_rec.stdout)

        # 2) Pre-flight quota block -> no-duplicate retry when still exhausted -> Account B retry with model fallback & same root_session_id!
        r_blk = subprocess.run(
            [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "discuss", "-C", str(self.td), "-m", "gpt-6.3-astra", "--title", "[设计] 断点重试", "请审查状态机"],
            env=env_q_ex, capture_output=True, text=True, encoding="utf-8", timeout=15,
        )
        self.assertEqual(r_blk.returncode, cd.EXIT_QUOTA_EXHAUSTED, r_blk.stdout + r_blk.stderr)
        self.assertIn("history_saved: true", r_blk.stdout)
        self.assertIn("retry_hint:", r_blk.stdout)
        blk_did = re.search(r"^dispatch_id:\s*(\S+)", r_blk.stdout, re.MULTILINE).group(1)
        blk_root = re.search(r"^root_session_id:\s*(\S+)", r_blk.stdout, re.MULTILINE).group(1)
        hist_count_before = len([l for l in cd.HISTORY_FILE.read_text(encoding="utf-8").splitlines() if l.strip()])

        # Retry while STILL exhausted with --no-record-preflight-quota must exit 10 WITHOUT duplicating history row
        r_still_ex = subprocess.run(
            [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "retry", "--dispatch-id", blk_did, "--conversation", conv_a, "--initiated-by", "board_retry", "--no-record-preflight-quota"],
            env=env_q_ex, capture_output=True, text=True, encoding="utf-8", timeout=15,
        )
        self.assertEqual(r_still_ex.returncode, cd.EXIT_QUOTA_EXHAUSTED, r_still_ex.stdout + r_still_ex.stderr)
        hist_count_after_ex = len([l for l in cd.HISTORY_FILE.read_text(encoding="utf-8").splitlines() if l.strip()])
        self.assertEqual(hist_count_after_ex, hist_count_before, "--no-record-preflight-quota must not spam duplicate rows")

        # Cross-conversation retry must be rejected
        r_cross = subprocess.run(
            [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "retry", "--dispatch-id", blk_did, "--conversation", conv_b],
            env=self._subproc_env(CODEX_CLI_PATH=str(fake_codex), V46_SCENARIO="acct_b_ok", ANTIGRAVITY_CONVERSATION_ID=conv_b),
            capture_output=True, text=True, encoding="utf-8", timeout=15,
        )
        self.assertEqual(r_cross.returncode, cd.EXIT_USAGE)

        # Switch to Account B (lacks gpt-6.3-astra -> gracefully falls back to gpt-6.2-sol) and retry!
        env_b_ok = self._subproc_env(CODEX_CLI_PATH=str(fake_codex), V46_SCENARIO="acct_b_ok", ANTIGRAVITY_CONVERSATION_ID=conv_a)
        r_ret_b = subprocess.run(
            [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "retry", "--dispatch-id", blk_did, "--conversation", conv_a, "--initiated-by", "board_retry"],
            env=env_b_ok, capture_output=True, text=True, encoding="utf-8", timeout=15,
        )
        self.assertEqual(r_ret_b.returncode, cd.EXIT_OK, r_ret_b.stdout + r_ret_b.stderr)
        self.assertIn(f"root_session_id: {blk_root}", r_ret_b.stdout, "Retried Round 1 must stay grouped under original root_session_id")
        self.assertIn(f"retried_from_dispatch_id: {blk_did}", r_ret_b.stdout)
        self.assertIn("model: gpt-6.2-sol", r_ret_b.stdout)
        self.assertIn("RETRY_COMPLETED_acct_b_ok", r_ret_b.stdout)

        # Retrying already-superseded blk_did must be rejected
        r_dup = subprocess.run(
            [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "retry", "--dispatch-id", blk_did, "--conversation", conv_a],
            env=env_b_ok, capture_output=True, text=True, encoding="utf-8", timeout=15,
        )
        self.assertEqual(r_dup.returncode, cd.EXIT_USAGE)

        # 3) Mid-turn quota exhaustion on real UUID -> retry resumes SAME thread UUID!
        r_mid = subprocess.run(
            [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "discuss", "-C", str(self.td), "检查跨代恢复"],
            env=self._subproc_env(CODEX_CLI_PATH=str(fake_codex), V46_SCENARIO="midturn_quota", ANTIGRAVITY_CONVERSATION_ID=conv_a),
            capture_output=True, text=True, encoding="utf-8", timeout=15,
        )
        self.assertEqual(r_mid.returncode, cd.EXIT_QUOTA_EXHAUSTED, r_mid.stdout + r_mid.stderr)
        mid_did = re.search(r"^dispatch_id:\s*(\S+)", r_mid.stdout, re.MULTILINE).group(1)
        mid_sid = re.search(r"^session_id:\s*(\S+)", r_mid.stdout, re.MULTILINE).group(1)
        log_file.unlink(missing_ok=True)
        r_mid_ret = subprocess.run(
            [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "retry", "--dispatch-id", mid_did, "--conversation", conv_a],
            env=env_b_ok, capture_output=True, text=True, encoding="utf-8", timeout=15,
        )
        self.assertEqual(r_mid_ret.returncode, cd.EXIT_OK, r_mid_ret.stdout + r_mid_ret.stderr)
        rpcs = [json.loads(l) for l in log_file.read_text(encoding="utf-8").splitlines() if l.strip()]
        resumed = [x for x in rpcs if x["method"] == "thread/resume"]
        self.assertEqual(len(resumed), 1)
        self.assertEqual(resumed[0]["params"]["threadId"], mid_sid, "Mid-turn retry must resume the exact same Codex thread")
        new_mid_did = re.search(r"^dispatch_id:\s*(\S+)", r_mid_ret.stdout, re.MULTILINE).group(1)

        # `show` returns full response for owner conv and rejects cross-conv
        r_show = subprocess.run(
            [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "show", "--dispatch-id", new_mid_did],
            env=env_b_ok, capture_output=True, text=True, encoding="utf-8", timeout=10,
        )
        self.assertEqual(r_show.returncode, cd.EXIT_OK)
        self.assertIn("RETRY_COMPLETED_acct_b_ok", r_show.stdout)
        r_show_cross = subprocess.run(
            [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "show", "--dispatch-id", new_mid_did],
            env=self._subproc_env(CODEX_CLI_PATH=str(fake_codex), ANTIGRAVITY_CONVERSATION_ID=conv_b),
            capture_output=True, text=True, encoding="utf-8", timeout=10,
        )
        self.assertEqual(r_show_cross.returncode, cd.EXIT_USAGE)

        # 4) Write-mode started failed turn requires --allow-write-retry
        r_w_fail = subprocess.run(
            [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "run", "-C", str(self.td), "-s", "workspace-write", "修改模块 A"],
            env=self._subproc_env(CODEX_CLI_PATH=str(fake_codex), V46_SCENARIO="midturn_quota", ANTIGRAVITY_CONVERSATION_ID=conv_a),
            capture_output=True, text=True, encoding="utf-8", timeout=15,
        )
        self.assertEqual(r_w_fail.returncode, cd.EXIT_QUOTA_EXHAUSTED)
        w_did = re.search(r"^dispatch_id:\s*(\S+)", r_w_fail.stdout, re.MULTILINE).group(1)
        r_w_blocked = subprocess.run(
            [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "retry", "--dispatch-id", w_did, "--conversation", conv_a],
            env=env_b_ok, capture_output=True, text=True, encoding="utf-8", timeout=15,
        )
        self.assertEqual(r_w_blocked.returncode, cd.EXIT_USAGE)
        self.assertIn("write_retry_confirm_required", r_w_blocked.stderr)
        r_w_ok = subprocess.run(
            [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "retry", "--dispatch-id", w_did, "--conversation", conv_a, "--allow-write-retry"],
            env=env_b_ok, capture_output=True, text=True, encoding="utf-8", timeout=15,
        )
        self.assertEqual(r_w_ok.returncode, cd.EXIT_OK, r_w_ok.stdout + r_w_ok.stderr)

        # 5) Pre-turn thread/start error is recorded in history with retry_hint & transient 503 auto-retries on read-only
        r_pre_err = subprocess.run(
            [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "discuss", "-C", str(self.td), "测试前置失败落盘"],
            env=self._subproc_env(CODEX_CLI_PATH=str(fake_codex), V46_SCENARIO="thread_start_error", ANTIGRAVITY_CONVERSATION_ID=conv_a),
            capture_output=True, text=True, encoding="utf-8", timeout=15,
        )
        self.assertEqual(r_pre_err.returncode, cd.EXIT_ERROR)
        self.assertIn("history_saved: true", r_pre_err.stdout)
        self.assertIn("retry_hint:", r_pre_err.stdout)

        r_net_ok = subprocess.run(
            [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "discuss", "-C", str(self.td), "测试网络瞬断自动续接"],
            env=self._subproc_env(CODEX_CLI_PATH=str(fake_codex), V46_SCENARIO="transient_net_then_ok", ANTIGRAVITY_CONVERSATION_ID=conv_a),
            capture_output=True, text=True, encoding="utf-8", timeout=20,
        )
        self.assertEqual(r_net_ok.returncode, cd.EXIT_OK, r_net_ok.stdout + r_net_ok.stderr)
        self.assertIn("TRANSIENT_RECOVERY_OK", r_net_ok.stdout)

        # 6) Concurrent `quota` busy active info + `wait` collects completed result
        env_slow = self._subproc_env(CODEX_CLI_PATH=str(fake_codex), V46_SCENARIO="slow_for_wait", ANTIGRAVITY_CONVERSATION_ID=conv_a)
        p_slow = subprocess.Popen(
            [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "discuss", "-C", str(self.td), "慢速任务"],
            env=env_slow, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8",
        )
        try:
            active_file = cd.active_file_for_conversation(conv_a)
            for _ in range(40):
                if active_file.is_file():
                    break
                time.sleep(0.05)
            self.assertTrue(active_file.is_file(), "Active turn file should exist while slow turn is running")
            rq_busy = subprocess.run(
                [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "quota", "--refresh", "--lock-timeout", "0.2"],
                env=env_slow, capture_output=True, text=True, encoding="utf-8", timeout=10,
            )
            self.assertEqual(rq_busy.returncode, cd.EXIT_LOCK_BUSY)
            self.assertIn("active_dispatch_id:", rq_busy.stdout)
            self.assertIn("wait_hint:", rq_busy.stdout)
            act_did = re.search(r"^active_dispatch_id:\s*(\S+)", rq_busy.stdout, re.MULTILINE).group(1)

            r_wait = subprocess.run(
                [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "wait", "--dispatch-id", act_did, "--timeout", "15"],
                env=env_slow, capture_output=True, text=True, encoding="utf-8", timeout=15,
            )
            self.assertEqual(r_wait.returncode, cd.EXIT_OK, r_wait.stdout + r_wait.stderr)
            self.assertIn("WAIT_COLLECTED_RESULT_OK", r_wait.stdout)
        finally:
            p_slow.communicate(timeout=10)

    def test_v47_per_account_concurrency_queue_bump_bypass_and_account_isolation(self) -> None:
        conv_a = "11111111-4700-4111-8111-111111111111"
        conv_b = "22222222-4700-4222-8222-222222222222"
        conv_c = "33333333-4700-4333-8333-333333333333"

        codex_home = self.td / "v47_codex_home"
        codex_home.mkdir(parents=True, exist_ok=True)
        auth_file = codex_home / "auth.json"
        auth_file.write_text('{"account":"acct_a"}\n', encoding="utf-8")

        gates_dir = self.td / "v47_gates"
        gates_dir.mkdir(parents=True, exist_ok=True)

        fake_codex = self.td / "fake_codex_v47.py"
        fake_codex.write_text(
            textwrap.dedent(
                """\
                #!/usr/bin/env python3
                import json, os, sys, time
                from pathlib import Path

                if len(sys.argv) >= 2 and sys.argv[1] == "--version":
                    print("codex-cli 0.177.1")
                    sys.exit(0)

                def read_active_acct():
                    override = os.environ.get("V47_FORCE_ACCT", "").strip()
                    if override:
                        return override
                    ch = os.environ.get("CODEX_HOME", "")
                    if ch:
                        af = Path(ch) / "auth.json"
                        if af.is_file():
                            try:
                                return str(json.loads(af.read_text(encoding="utf-8")).get("account") or "acct_a")
                            except Exception:
                                pass
                    return "acct_a"

                def send(obj):
                    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\\n")
                    sys.stdout.flush()

                gate_path = os.environ.get("V47_WAIT_GATE", "").strip()
                tseq = 1
                for raw in sys.stdin:
                    raw = raw.strip()
                    if not raw:
                        continue
                    msg = json.loads(raw)
                    mid = msg.get("id")
                    meth = msg.get("method")
                    params = msg.get("params") or {}
                    if mid is None:
                        continue
                    acct = read_active_acct()
                    if meth == "initialize":
                        send({"id": mid, "result": {"serverInfo": {"name": "fake-v47"}}})
                    elif meth == "account/read":
                        email = "a@example.com" if acct == "acct_a" else "b@example.com"
                        send({"id": mid, "result": {"account": {"email": email, "planType": "team"}}})
                    elif meth == "account/rateLimits/read":
                        send({
                            "id": mid,
                            "result": {
                                "ordinaryUsageAllowed": True,
                                "rateLimits": {
                                    "limitId": "codex",
                                    "primary": {"usedPercent": 10, "windowDurationMins": 300, "resetsAt": int(time.time()) + 3600},
                                    "secondary": {"usedPercent": 10, "windowDurationMins": 10080, "resetsAt": int(time.time()) + 86400},
                                },
                            },
                        })
                    elif meth == "model/list":
                        send({"id": mid, "result": {"data": [{"id": "gpt-6.3-astra", "supportedReasoningEfforts": ["high"]}]}})
                    elif meth == "thread/start":
                        tid = f"01a27000-0000-7000-8000-{os.getpid() % 100000:05d}{tseq:07d}"
                        tseq += 1
                        send({"id": mid, "result": {"thread": {"id": tid}}})
                    elif meth == "thread/name/set":
                        send({"id": mid, "result": {}})
                    elif meth == "turn/start":
                        tid = params["threadId"]
                        send({"id": mid, "result": {"turn": {"id": "turn-1"}}})
                        if gate_path:
                            gp = Path(gate_path)
                            deadline = time.time() + 18.0
                            while not gp.exists() and time.time() < deadline:
                                time.sleep(0.05)
                        send({"method": "item/completed", "params": {"threadId": tid, "turnId": "turn-1", "item": {"type": "agentMessage", "phase": "final_answer", "text": f"DONE_ON_{acct}"}}})
                        send({"method": "turn/completed", "params": {"threadId": tid, "turn": {"id": "turn-1", "status": "completed"}}})
                    else:
                        send({"id": mid, "result": {}})
                """
            ),
            encoding="utf-8",
        )

        def wait_active_state(conv_id: str, pred, timeout_s: float = 10.0) -> dict[str, Any]:
            af = cd.active_file_for_conversation(conv_id)
            deadline = time.monotonic() + timeout_s
            last = None
            while time.monotonic() < deadline:
                if af.is_file():
                    try:
                        obj = json.loads(af.read_text(encoding="utf-8"))
                        last = obj
                        if pred(obj):
                            return obj
                    except Exception:
                        pass
                time.sleep(0.05)
            self.fail(f"Timed out waiting for active state on {conv_id}; last={last}")

        def spawn_turn(conv_id: str, prompt: str, *, gate: Path | None = None, force_acct: str = "", extra_args: list[str] | None = None):
            env = self._subproc_env(
                CODEX_CLI_PATH=str(fake_codex),
                CODEX_HOME=str(codex_home),
                ANTIGRAVITY_CONVERSATION_ID=conv_id,
            )
            if gate is not None:
                env["V47_WAIT_GATE"] = str(gate)
            if force_acct:
                env["V47_FORCE_ACCT"] = force_acct
            cmd = [
                sys.executable,
                str(SCRIPT_DIR / "council_dispatch.py"),
                "discuss",
                "-C",
                str(self.td),
                *(extra_args or []),
                prompt,
            ]
            return subprocess.Popen(cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8")

        # 0) Default settings check
        s0 = cd.load_settings()
        self.assertEqual(s0["default_account_concurrency"], 1)
        self.assertEqual(s0["account_concurrency"], {})

        # 1) Same account serial queueing (default=1) + Different account isolation (Account B runs in parallel!)
        gate1 = gates_dir / "gate1.go"
        p1 = spawn_turn(conv_a, "Turn 1 on acct_a", gate=gate1)
        try:
            a1 = wait_active_state(conv_a, lambda o: o.get("state") == "reasoning")
            fp_a = str(a1.get("account_fp") or "")
            self.assertTrue(fp_a)

            p2 = spawn_turn(conv_b, "Turn 2 queued on acct_a")
            try:
                a2 = wait_active_state(conv_b, lambda o: o.get("state") == "queued")
                self.assertEqual(a2.get("queue_account_fp"), fp_a)
                self.assertEqual(a2.get("queue_limit"), 1)
                self.assertEqual(a2.get("queue_active_count"), 1)

                # Account B must NOT be blocked while Account A is 1/1 + 1 queued!
                p_b_iso = spawn_turn(conv_c, "Turn 3 parallel on acct_b", force_acct="acct_b")
                out_b, err_b = p_b_iso.communicate(timeout=12)
                self.assertEqual(p_b_iso.returncode, cd.EXIT_OK, out_b + err_b)
                self.assertIn("DONE_ON_acct_b", out_b)

                # Release Turn 1 -> Turn 2 must automatically dequeue and succeed!
                gate1.write_text("go\n", encoding="utf-8")
                out1, err1 = p1.communicate(timeout=12)
                self.assertEqual(p1.returncode, cd.EXIT_OK, out1 + err1)
                out2, err2 = p2.communicate(timeout=12)
                self.assertEqual(p2.returncode, cd.EXIT_OK, out2 + err2)
                self.assertIn("DONE_ON_acct_a", out2)
                self.assertIn("queue_wait_sec:", out2)
            finally:
                if p2.poll() is None:
                    p2.kill()
                    p2.communicate(timeout=5)
        finally:
            gate1.write_text("go\n", encoding="utf-8")
            if p1.poll() is None:
                p1.kill()
                p1.communicate(timeout=5)

        # 2) Bump-and-start (`settings --bump-account-concurrency <fp_a>`) wakes queued turn while Turn 4 is still running!
        gate4 = gates_dir / "gate4.go"
        p4 = spawn_turn(conv_a, "Turn 4 holds slot 0", gate=gate4)
        try:
            wait_active_state(conv_a, lambda o: o.get("state") == "reasoning")
            p5 = spawn_turn(conv_b, "Turn 5 queued then bumped")
            try:
                wait_active_state(conv_b, lambda o: o.get("state") == "queued")
                r_bump = subprocess.run(
                    [
                        sys.executable,
                        str(SCRIPT_DIR / "council_dispatch.py"),
                        "settings",
                        "--bump-account-concurrency",
                        fp_a,
                        "--min-limit",
                        "2",
                    ],
                    env=self._subproc_env(),
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    timeout=10,
                )
                self.assertEqual(r_bump.returncode, cd.EXIT_OK, r_bump.stdout + r_bump.stderr)
                bump_json = json.loads(r_bump.stdout.strip())
                self.assertEqual(bump_json["bumped_limit"], 2)
                self.assertEqual(cd.load_settings()["account_concurrency"].get(fp_a), 2)

                # Turn 5 must finish while Turn 4 is STILL held by gate4!
                out5, err5 = p5.communicate(timeout=12)
                self.assertEqual(p5.returncode, cd.EXIT_OK, out5 + err5)
                self.assertIn("DONE_ON_acct_a", out5)
                self.assertIsNone(p4.poll(), "Turn 4 must still be running when bumped Turn 5 finishes")
            finally:
                if p5.poll() is None:
                    p5.kill()
                    p5.communicate(timeout=5)
        finally:
            gate4.write_text("go\n", encoding="utf-8")
            p4.communicate(timeout=12)

        # Reset fp_a back to default (0 clears override -> limit = 1)
        r_reset = subprocess.run(
            [
                sys.executable,
                str(SCRIPT_DIR / "council_dispatch.py"),
                "settings",
                "--account-fp",
                fp_a,
                "--account-concurrency",
                "0",
            ],
            env=self._subproc_env(),
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=10,
        )
        self.assertEqual(r_reset.returncode, cd.EXIT_OK, r_reset.stdout + r_reset.stderr)
        self.assertNotIn(fp_a, cd.load_settings()["account_concurrency"])

        # 3) One-time bypass (`bypass-<did>.req`) starts Turn 7 without raising saved limit, AND Turn 7 occupies a slot so Turn 8 waits!
        gate6 = gates_dir / "gate6.go"
        gate7 = gates_dir / "gate7.go"
        p6 = spawn_turn(conv_a, "Turn 6 holds slot 0", gate=gate6)
        try:
            wait_active_state(conv_a, lambda o: o.get("state") == "reasoning")
            p7 = spawn_turn(conv_b, "Turn 7 one-time bypass", gate=gate7)
            try:
                a7 = wait_active_state(conv_b, lambda o: o.get("state") == "queued")
                did7 = str(a7["dispatch_id"])
                cd.bypass_request_file_for_dispatch(did7).write_text("1\n", encoding="utf-8")
                wait_active_state(conv_b, lambda o: o.get("state") == "reasoning")
                self.assertEqual(cd.get_account_concurrency_limit(cd.load_settings(), fp_a), 1, "bypass_once must NOT alter saved limit")

                p8 = spawn_turn(conv_c, "Turn 8 waits for both Turn 6 and bypassed Turn 7")
                try:
                    a8 = wait_active_state(conv_c, lambda o: o.get("state") == "queued")
                    self.assertEqual(a8.get("queue_active_count"), 2)
                    self.assertEqual(a8.get("queue_limit"), 1)

                    # Release Turn 6 ONLY -> Turn 8 must STILL stay queued because bypassed Turn 7 holds slot-1 (1 >= 1)
                    gate6.write_text("go\n", encoding="utf-8")
                    p6.communicate(timeout=12)
                    time.sleep(0.8)
                    a8_after6 = json.loads(cd.active_file_for_conversation(conv_c).read_text(encoding="utf-8"))
                    self.assertEqual(a8_after6.get("state"), "queued", "Turn 8 must still wait while bypassed Turn 7 holds a slot")
                    self.assertEqual(a8_after6.get("queue_active_count"), 1)

                    # Release Turn 7 -> Turn 8 automatically wakes and completes!
                    gate7.write_text("go\n", encoding="utf-8")
                    p7.communicate(timeout=12)
                    out8, err8 = p8.communicate(timeout=12)
                    self.assertEqual(p8.returncode, cd.EXIT_OK, out8 + err8)
                    self.assertIn("DONE_ON_acct_a", out8)
                finally:
                    if p8.poll() is None:
                        p8.kill()
                        p8.communicate(timeout=5)
            finally:
                gate7.write_text("go\n", encoding="utf-8")
                if p7.poll() is None:
                    p7.kill()
                    p7.communicate(timeout=5)
        finally:
            gate6.write_text("go\n", encoding="utf-8")
            if p6.poll() is None:
                p6.kill()
                p6.communicate(timeout=5)

        # 4) --queue-timeout 0 fast-fail, cooperative cancel while queued, and auth.json switch wakeup!
        gate9 = gates_dir / "gate9.go"
        p9 = spawn_turn(conv_a, "Turn 9 holds acct_a", gate=gate9)
        try:
            wait_active_state(conv_a, lambda o: o.get("state") == "reasoning")

            # --queue-timeout 0 exits 11 immediately
            p_qt0 = spawn_turn(conv_b, "Turn 10 immediate queue timeout", extra_args=["--queue-timeout", "0"])
            out10, err10 = p_qt0.communicate(timeout=12)
            self.assertEqual(p_qt0.returncode, cd.EXIT_LOCK_BUSY, out10 + err10)
            self.assertIn("history_saved: true", out10)

            # Cooperative cancel while queued exits 130 cleanly
            p11 = spawn_turn(conv_b, "Turn 11 cancel while queued")
            try:
                a11 = wait_active_state(conv_b, lambda o: o.get("state") == "queued")
                cd.cancel_request_file_for_dispatch(str(a11["dispatch_id"])).write_text("1\n", encoding="utf-8")
                out11, err11 = p11.communicate(timeout=12)
                self.assertEqual(p11.returncode, 130, out11 + err11)
            finally:
                if p11.poll() is None:
                    p11.kill()
                    p11.communicate(timeout=5)

            # Account switch while queued wakes Turn 12 onto acct_b immediately while Turn 9 is still running on acct_a!
            p12 = spawn_turn(conv_c, "Turn 12 wakes on account switch")
            try:
                wait_active_state(conv_c, lambda o: o.get("state") == "queued")
                time.sleep(0.05)
                auth_file.write_text('{"account":"acct_b","switched":true}\n', encoding="utf-8")
                out12, err12 = p12.communicate(timeout=12)
                self.assertEqual(p12.returncode, cd.EXIT_OK, out12 + err12)
                self.assertIn("DONE_ON_acct_b", out12)
                self.assertIsNone(p9.poll(), "Turn 9 on acct_a must still be running when Turn 12 finishes on acct_b")
            finally:
                if p12.poll() is None:
                    p12.kill()
                    p12.communicate(timeout=5)
        finally:
            gate9.write_text("go\n", encoding="utf-8")
            p9.communicate(timeout=12)

    def test_v471_p1_hardening_write_safety_targeted_bump_ceiling_and_wait(self) -> None:
        conv_1 = "11111111-4711-4111-8111-111111111111"
        conv_2 = "22222222-4711-4222-8222-222222222222"
        conv_3 = "33333333-4711-4333-8333-333333333333"
        codex_home = self.td / "v471_codex_home"
        codex_home.mkdir(parents=True, exist_ok=True)
        auth_file = codex_home / "auth.json"
        auth_file.write_text('{"account":"acct_a"}\n', encoding="utf-8")

        real_repo = self.td / "v471_real_repo"
        real_repo.mkdir(parents=True, exist_ok=True)
        stale_cwd = self.td / "v471_stale_cwd"
        stale_cwd.mkdir(parents=True, exist_ok=True)
        gates_dir = self.td / "v471_gates"
        gates_dir.mkdir(parents=True, exist_ok=True)
        rpc_log = self.td / "v471_rpc_log.jsonl"

        fake_codex = self.td / "fake_codex_v471.py"
        fake_codex.write_text(
            textwrap.dedent(
                f"""\
                #!/usr/bin/env python3
                import json, os, sys, time
                from pathlib import Path

                if len(sys.argv) >= 2 and sys.argv[1] == "--version":
                    print("codex-cli 0.177.1")
                    sys.exit(0)

                scenario = os.environ.get("V471_SCENARIO", "ok").strip()
                gate_path = os.environ.get("V471_WAIT_GATE", "").strip()
                log_path = {str(rpc_log)!r}
                real_repo = {str(real_repo)!r}

                def rec(method, params):
                    with open(log_path, "a", encoding="utf-8") as fh:
                        fh.write(json.dumps({{"scenario": scenario, "method": method, "params": params}}, ensure_ascii=False) + "\\n")

                def read_acct():
                    ch = os.environ.get("CODEX_HOME", "")
                    if ch:
                        af = Path(ch) / "auth.json"
                        if af.is_file():
                            try:
                                return str(json.loads(af.read_text(encoding="utf-8")).get("account") or "acct_a")
                            except Exception:
                                pass
                    return "acct_a"

                def send(obj):
                    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\\n")
                    sys.stdout.flush()

                tseq = 1
                for raw in sys.stdin:
                    raw = raw.strip()
                    if not raw:
                        continue
                    msg = json.loads(raw)
                    mid = msg.get("id")
                    meth = msg.get("method")
                    params = msg.get("params") or {{}}
                    if mid is None:
                        continue
                    acct = read_acct()
                    if meth == "initialize":
                        send({{"id": mid, "result": {{"serverInfo": {{"name": "fake-v471"}}}}}})
                    elif meth == "account/read":
                        email = "a@example.com" if acct == "acct_a" else "b@example.com"
                        send({{"id": mid, "result": {{"account": {{"email": email, "planType": "team"}}}}}})
                    elif meth == "account/rateLimits/read":
                        used = 100 if scenario == "preflight_exhausted" else 10
                        send({{
                            "id": mid,
                            "result": {{
                                "ordinaryUsageAllowed": used < 100,
                                "rateLimits": {{
                                    "limitId": "codex",
                                    "primary": {{"usedPercent": used, "windowDurationMins": 300, "resetsAt": int(time.time()) + 3600}},
                                    "secondary": {{"usedPercent": 10, "windowDurationMins": 10080, "resetsAt": int(time.time()) + 86400}},
                                }},
                            }},
                        }})
                    elif meth == "model/list":
                        send({{"id": mid, "result": {{"data": [{{"id": "gpt-6.3-astra", "supportedReasoningEfforts": ["high"]}}]}}}})
                    elif meth == "thread/start":
                        rec(meth, params)
                        tid = f"01a27100-0000-7000-8000-{{os.getpid() % 100000:05d}}{{tseq:07d}}"
                        tseq += 1
                        send({{"id": mid, "result": {{"thread": {{"id": tid}}}}}})
                    elif meth == "thread/read":
                        rec(meth, params)
                        cwd_val = "" if scenario == "no_thread_cwd" else real_repo
                        send({{"id": mid, "result": {{"thread": {{"id": params.get("threadId"), "cwd": cwd_val}}}}}})
                    elif meth == "thread/resume":
                        rec(meth, params)
                        send({{"id": mid, "result": {{"thread": {{"id": params.get("threadId")}}}}}})
                    elif meth == "thread/name/set":
                        send({{"id": mid, "result": {{}}}})
                    elif meth == "turn/start":
                        rec(meth, params)
                        if scenario == "drop_on_turn_start":
                            sys.exit(0)
                        if scenario == "truncated_json_on_turn_start":
                            sys.stdout.write('{{"id": ' + str(mid) + ', "result": {{"turn": ')
                            sys.stdout.flush()
                            sys.exit(0)
                        tid = params["threadId"]
                        send({{"id": mid, "result": {{"turn": {{"id": "turn-1"}}}}}})
                        if gate_path:
                            gp = Path(gate_path)
                            deadline = time.time() + 18.0
                            while not gp.exists() and time.time() < deadline:
                                time.sleep(0.05)
                        send({{"method": "item/completed", "params": {{"threadId": tid, "turnId": "turn-1", "item": {{"type": "agentMessage", "phase": "final_answer", "text": f"V471_OK_{{acct}}"}}}}}})
                        send({{"method": "turn/completed", "params": {{"threadId": tid, "turn": {{"id": "turn-1", "status": "completed"}}}}}})
                    else:
                        send({{"id": mid, "result": {{}}}})
                """
            ),
            encoding="utf-8",
        )

        def run_cli(argv: list[str], *, conv: str = conv_1, scenario: str = "ok", cwd: Path | None = None):
            env = self._subproc_env(
                CODEX_CLI_PATH=str(fake_codex),
                CODEX_HOME=str(codex_home),
                ANTIGRAVITY_CONVERSATION_ID=conv,
                V471_SCENARIO=scenario,
            )
            return subprocess.run(
                [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), *argv],
                cwd=str(cwd or self.td),
                env=env,
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=15,
            )

        # 1) P1-01: workspace-write turn/start transport drop -> start_uncertain=True & write_retry_risk=True
        #    AND retry chain D1 (uncertain write) -> D2 (pre-flight quota fail) -> D3 still inherits write_retry_risk!
        r_d1 = run_cli(["run", "-C", str(real_repo), "-s", "workspace-write", "修改关键配置"], scenario="drop_on_turn_start")
        self.assertNotEqual(r_d1.returncode, cd.EXIT_OK, r_d1.stdout + r_d1.stderr)
        self.assertIn("history_saved: true", r_d1.stdout)
        self.assertIn("--allow-write-retry", r_d1.stdout, "Uncertain turn/start retry_hint must include --allow-write-retry")
        d1_did = re.search(r"^dispatch_id:\s*(\S+)", r_d1.stdout, re.MULTILINE).group(1)

        recs_1 = [json.loads(l) for l in cd.HISTORY_FILE.read_text(encoding="utf-8").splitlines() if l.strip()]
        rec_d1 = next(r for r in recs_1 if r.get("dispatch_id") == d1_did)
        self.assertFalse(rec_d1.get("turn_started"))
        self.assertTrue(rec_d1.get("start_uncertain"))
        self.assertTrue(rec_d1.get("write_retry_risk"))

        r_d1_blocked = run_cli(["retry", "--dispatch-id", d1_did, "--conversation", conv_1], scenario="ok")
        self.assertEqual(r_d1_blocked.returncode, cd.EXIT_USAGE)
        self.assertIn("write_retry_confirm_required", r_d1_blocked.stderr)

        # Retry D1 with --allow-write-retry, fail at pre-flight quota -> D2 must STILL inherit write_retry_risk=True!
        r_d2 = run_cli(
            ["retry", "--dispatch-id", d1_did, "--conversation", conv_1, "--allow-write-retry"],
            scenario="preflight_exhausted",
        )
        self.assertEqual(r_d2.returncode, cd.EXIT_QUOTA_EXHAUSTED, r_d2.stdout + r_d2.stderr)
        self.assertIn("--allow-write-retry", r_d2.stdout, "Inherited write_retry_risk must preserve --allow-write-retry in hint")
        d2_did = re.search(r"^dispatch_id:\s*(\S+)", r_d2.stdout, re.MULTILINE).group(1)
        recs_2 = [json.loads(l) for l in cd.HISTORY_FILE.read_text(encoding="utf-8").splitlines() if l.strip()]
        rec_d2 = next(r for r in recs_2 if r.get("dispatch_id") == d2_did)
        self.assertFalse(rec_d2.get("turn_started"))
        self.assertFalse(rec_d2.get("start_uncertain"))
        self.assertTrue(rec_d2.get("write_retry_risk"), "D2 must inherit write_retry_risk from D1")

        # Retrying D2 without --allow-write-retry MUST still be blocked!
        r_d2_blocked = run_cli(["retry", "--dispatch-id", d2_did, "--conversation", conv_1], scenario="ok")
        self.assertEqual(r_d2_blocked.returncode, cd.EXIT_USAGE)
        self.assertIn("write_retry_confirm_required", r_d2_blocked.stderr)

        # Retrying D2 with --allow-write-retry succeeds AND injects cautious workspace-check prefix into prompt!
        rpc_log.unlink(missing_ok=True)
        r_d3 = run_cli(["retry", "--dispatch-id", d2_did, "--conversation", conv_1, "--allow-write-retry"], scenario="ok")
        self.assertEqual(r_d3.returncode, cd.EXIT_OK, r_d3.stdout + r_d3.stderr)
        rpcs_d3 = [json.loads(l) for l in rpc_log.read_text(encoding="utf-8").splitlines() if l.strip()]
        turn_starts_d3 = [x for x in rpcs_d3 if x["method"] == "turn/start"]
        self.assertEqual(len(turn_starts_d3), 1)
        sent_text_d3 = json.dumps(turn_starts_d3[0]["params"], ensure_ascii=False)
        self.assertIn("工作区", sent_text_d3, "Inherited write-risk retry must include workspace check warning in prompt")

        # 2) P1-02: resume pre-turn failure without -C does NOT poison workdir; deleted stale cwd does NOT block retry;
        #    legacy poisoned resume record is untrusted; fresh write retry without trusted workdir is refused!
        r_wd_ok = run_cli(["discuss", "-C", str(real_repo), "建立目录基线"], scenario="ok")
        self.assertEqual(r_wd_ok.returncode, cd.EXIT_OK, r_wd_ok.stdout + r_wd_ok.stderr)
        tid_wd = re.search(r"^session_id:\s*(\S+)", r_wd_ok.stdout, re.MULTILINE).group(1)

        r_res_pre = run_cli(
            ["resume", "--session", tid_wd, "续接但额度满"],
            scenario="preflight_exhausted",
            cwd=stale_cwd,
        )
        self.assertEqual(r_res_pre.returncode, cd.EXIT_QUOTA_EXHAUSTED, r_res_pre.stdout + r_res_pre.stderr)
        res_pre_did = re.search(r"^dispatch_id:\s*(\S+)", r_res_pre.stdout, re.MULTILINE).group(1)
        recs_wd = [json.loads(l) for l in cd.HISTORY_FILE.read_text(encoding="utf-8").splitlines() if l.strip()]
        rec_res_pre = next(r for r in recs_wd if r.get("dispatch_id") == res_pre_did)
        self.assertEqual(
            rec_res_pre.get("workdir"),
            str(real_repo.resolve()),
            "Tracked resume pre-turn failure must inherit history workdir (real_repo), never caller stale_cwd",
        )
        self.assertEqual(rec_res_pre.get("workdir_source"), "history")

        # Untracked resume without -C failing at pre-flight must record empty workdir + workdir_verified=False!
        untracked_sid = "01a27100-dddd-7000-8000-000000000055"
        r_res_untr = run_cli(
            ["resume", "--session", untracked_sid, "--allow-untracked-resume", "未跟踪续接但额度满"],
            scenario="preflight_exhausted",
            cwd=stale_cwd,
        )
        self.assertEqual(r_res_untr.returncode, cd.EXIT_QUOTA_EXHAUSTED, r_res_untr.stdout + r_res_untr.stderr)
        res_untr_did = re.search(r"^dispatch_id:\s*(\S+)", r_res_untr.stdout, re.MULTILINE).group(1)
        recs_wd2 = [json.loads(l) for l in cd.HISTORY_FILE.read_text(encoding="utf-8").splitlines() if l.strip()]
        rec_res_untr = next(r for r in recs_wd2 if r.get("dispatch_id") == res_untr_did)
        self.assertEqual(rec_res_untr.get("workdir"), "", "Unverified resume pre-turn failure must not record caller stale_cwd")
        self.assertFalse(rec_res_untr.get("workdir_verified"))

        # Remove stale_cwd completely; retrying BOTH res_pre_did and res_untr_did must still reach thread/read & succeed!
        shutil.rmtree(stale_cwd)
        rpc_log.unlink(missing_ok=True)
        r_res_ret = run_cli(["retry", "--dispatch-id", res_pre_did, "--conversation", conv_1], scenario="ok")
        self.assertEqual(r_res_ret.returncode, cd.EXIT_OK, r_res_ret.stdout + r_res_ret.stderr)
        r_res_untr_ret = run_cli(["retry", "--dispatch-id", res_untr_did, "--conversation", conv_1], scenario="ok")
        self.assertEqual(r_res_untr_ret.returncode, cd.EXIT_OK, r_res_untr_ret.stdout + r_res_untr_ret.stderr)
        rpcs_wd = [json.loads(l) for l in rpc_log.read_text(encoding="utf-8").splitlines() if l.strip()]
        self.assertTrue(any(x["method"] == "thread/read" for x in rpcs_wd))

        # Legacy poisoned failed resume record (no workdir_source, workdir_verified=True) is NOT trusted
        legacy_poison_resume = {
            "mode": "resume",
            "status": "quota_exhausted",
            "workdir": str(self.td / "nonexistent_dir_xyz"),
            "workdir_verified": True,
        }
        self.assertFalse(cd._record_has_trusted_workdir(legacy_poison_resume))

        # Fresh write-mode record without trusted workdir must refuse retry
        cd.append_history_record(
            {
                "ts": time.time(),
                "dispatch_id": "did-untrusted-write-wd",
                "mode": "run",
                "phase": "编码协同",
                "status": "quota_exhausted",
                "turn_started": False,
                "session_id": "quota-blocked-untrustedwd",
                "root_session_id": "quota-blocked-untrustedwd",
                "agy_conversation_id": conv_1,
                "sandbox": "workspace-write",
                "workdir": "",
                "workdir_verified": False,
                "prompt": "write something",
                "response": "",
            }
        )
        r_untrusted_w = run_cli(["retry", "--dispatch-id", "did-untrusted-write-wd", "--conversation", conv_1], scenario="ok")
        self.assertEqual(r_untrusted_w.returncode, cd.EXIT_USAGE)
        self.assertIn("could not verify original workspace directory", r_untrusted_w.stderr)

        # 3) P1-03: Post-lock retry idempotency (already_superseded) & superseded_by_write_risk
        # Append a failed turn F1 on a fresh root
        cd.append_history_record(
            {
                "ts": time.time() - 5,
                "dispatch_id": "did-race-f1",
                "mode": "discuss",
                "phase": "立论对撞",
                "status": "timeout",
                "turn_started": False,
                "session_id": "01a27100-aaaa-7000-8000-000000000099",
                "root_session_id": "01a27100-aaaa-7000-8000-000000000099",
                "agy_conversation_id": conv_2,
                "sandbox": "read-only",
                "workdir": str(real_repo),
                "workdir_verified": True,
                "workdir_source": "explicit",
                "prompt": "race test",
                "response": "",
            }
        )
        rpc_log.unlink(missing_ok=True)
        # Hold conv_2 serial lock while spawning retry so pre-lock check passes, THEN write ok record before releasing lock!
        with cd.serial_dispatch_lock(timeout_sec=5.0, dispatch_id="holder", phase="test", agy_conv_id=conv_2):
            p_race = subprocess.Popen(
                [
                    sys.executable,
                    str(SCRIPT_DIR / "council_dispatch.py"),
                    "retry",
                    "--dispatch-id",
                    "did-race-f1",
                    "--conversation",
                    conv_2,
                    "--lock-timeout",
                    "6",
                ],
                cwd=str(self.td),
                env=self._subproc_env(
                    CODEX_CLI_PATH=str(fake_codex),
                    CODEX_HOME=str(codex_home),
                    ANTIGRAVITY_CONVERSATION_ID=conv_2,
                    V471_SCENARIO="ok",
                ),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
            )
            time.sleep(0.45)  # allow subprocess to pass pre-lock check and block on serial_dispatch_lock
            cd.append_history_record(
                {
                    "ts": time.time(),
                    "dispatch_id": "did-race-ok-winner",
                    "mode": "resume",
                    "phase": "立论对撞",
                    "status": "ok",
                    "turn_started": True,
                    "session_id": "01a27100-aaaa-7000-8000-000000000099",
                    "root_session_id": "01a27100-aaaa-7000-8000-000000000099",
                    "agy_conversation_id": conv_2,
                    "sandbox": "read-only",
                    "workdir": str(real_repo),
                    "workdir_verified": True,
                    "workdir_source": "explicit",
                    "prompt": "race test",
                    "response": "already done",
                }
            )
        out_race, err_race = p_race.communicate(timeout=12)
        self.assertEqual(p_race.returncode, cd.EXIT_USAGE, out_race + err_race)
        self.assertIn("status=already_superseded", out_race)
        self.assertIn("superseded_by_dispatch_id: did-race-ok-winner", out_race)
        self.assertFalse(rpc_log.exists(), "Post-lock superseded retry must abort BEFORE invoking Codex")

        # superseded_by_write_risk: retrying older pre-flight write failure after a later started write failure is blocked
        cd.append_history_record(
            {
                "ts": time.time() - 4,
                "dispatch_id": "did-wr-old",
                "mode": "run",
                "phase": "编码协同",
                "status": "quota_exhausted",
                "turn_started": False,
                "write_retry_risk": False,
                "session_id": "01a27100-bbbb-7000-8000-000000000088",
                "root_session_id": "01a27100-bbbb-7000-8000-000000000088",
                "agy_conversation_id": conv_2,
                "sandbox": "workspace-write",
                "workdir": str(real_repo),
                "workdir_verified": True,
                "workdir_source": "explicit",
                "prompt": "edit x",
                "response": "",
            }
        )
        cd.append_history_record(
            {
                "ts": time.time() - 2,
                "dispatch_id": "did-wr-later",
                "mode": "resume",
                "phase": "编码协同",
                "status": "timeout",
                "turn_started": True,
                "write_retry_risk": True,
                "retried_from_dispatch_id": "did-wr-old",
                "session_id": "01a27100-bbbb-7000-8000-000000000088",
                "root_session_id": "01a27100-bbbb-7000-8000-000000000088",
                "agy_conversation_id": conv_2,
                "sandbox": "workspace-write",
                "workdir": str(real_repo),
                "workdir_verified": True,
                "workdir_source": "explicit",
                "prompt": "edit x",
                "response": "",
            }
        )
        r_sup_wr = run_cli(["retry", "--dispatch-id", "did-wr-old", "--conversation", conv_2], conv=conv_2)
        self.assertEqual(r_sup_wr.returncode, cd.EXIT_USAGE)
        self.assertIn("write_retry_confirm_required", r_sup_wr.stderr)
        self.assertIn("did-wr-later", r_sup_wr.stderr)

        # 4) P1-04 + P1-05 + P1-07: 3-conv targeted bump_and_start JSON .req (NO slot stealing to Conv 2!),
        #    slot_acquired & queue_protocol=2 assertions, and reason: queue_timeout emission!
        def wait_active(cid: str, pred, timeout_s: float = 10.0) -> dict[str, Any]:
            af = cd.active_file_for_conversation(cid)
            deadline = time.monotonic() + timeout_s
            last = None
            while time.monotonic() < deadline:
                if af.is_file():
                    try:
                        obj = json.loads(af.read_text(encoding="utf-8"))
                        last = obj
                        if pred(obj):
                            return obj
                    except Exception:
                        pass
                time.sleep(0.05)
            self.fail(f"Timed out waiting for active state on {cid}; last={last}")

        def spawn_v471(cid: str, prompt: str, *, gate: Path | None = None, extra: list[str] | None = None):
            env = self._subproc_env(
                CODEX_CLI_PATH=str(fake_codex),
                CODEX_HOME=str(codex_home),
                ANTIGRAVITY_CONVERSATION_ID=cid,
                V471_SCENARIO="ok",
            )
            if gate is not None:
                env["V471_WAIT_GATE"] = str(gate)
            return subprocess.Popen(
                [sys.executable, str(SCRIPT_DIR / "council_dispatch.py"), "discuss", "-C", str(real_repo), *(extra or []), prompt],
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
            )

        gate1 = gates_dir / "g1.go"
        gate3 = gates_dir / "g3.go"
        p1 = spawn_v471(conv_1, "Conv 1 holds slot 0", gate=gate1)
        try:
            a1 = wait_active(conv_1, lambda o: o.get("state") == "reasoning")
            self.assertIs(a1.get("slot_acquired"), True)
            self.assertEqual(a1.get("queue_protocol"), 2)
            fp_a = str(a1.get("account_fp") or "")
            self.assertTrue(fp_a)

            # Fast-fail queue timeout emits `reason: queue_timeout`
            r_qto = run_cli(
                ["discuss", "-C", str(real_repo), "--queue-timeout", "0", "fast queue timeout"],
                conv=conv_2,
            )
            self.assertEqual(r_qto.returncode, cd.EXIT_LOCK_BUSY, r_qto.stdout + r_qto.stderr)
            self.assertIn("reason: queue_timeout", r_qto.stdout)

            p2 = spawn_v471(conv_2, "Conv 2 queued first (must NOT steal Conv 3's bump!)")
            p3 = spawn_v471(conv_3, "Conv 3 targeted bump_and_start", gate=gate3)
            try:
                a2 = wait_active(conv_2, lambda o: o.get("state") == "queued")
                a3 = wait_active(conv_3, lambda o: o.get("state") == "queued")
                self.assertIs(a2.get("slot_acquired"), False)
                self.assertIs(a3.get("slot_acquired"), False)
                self.assertEqual(a3.get("queue_protocol"), 2)
                did3 = str(a3["dispatch_id"])

                # Send targeted JSON bump_and_start specifically to Conv 3!
                req_path = cd.bypass_request_file_for_dispatch(did3)
                req_path.write_text(
                    json.dumps(
                        {"action": "bump_and_start", "account_fp": fp_a, "dispatch_id": did3, "ts": int(time.time() * 1000)}
                    )
                    + "\n",
                    encoding="utf-8",
                )
                a3_run = wait_active(conv_3, lambda o: o.get("state") == "reasoning")
                self.assertIs(a3_run.get("slot_acquired"), True)
                self.assertEqual(
                    cd.get_account_concurrency_limit(cd.load_settings(), fp_a),
                    2,
                    "Targeted bump_and_start must atomically bump limit from 1 -> 2 inside gate",
                )
                # Give Conv 2 several poll ticks: Conv 2 MUST remain queued (2/2)!
                time.sleep(0.7)
                a2_still = json.loads(cd.active_file_for_conversation(conv_2).read_text(encoding="utf-8"))
                self.assertEqual(a2_still.get("state"), "queued", "Conv 2 must NOT steal the slot bumped for Conv 3")
                self.assertEqual(a2_still.get("queue_active_count"), 2)
                self.assertEqual(a2_still.get("queue_limit"), 2)

                # Release Conv 3 -> Conv 2 automatically wakes up and completes!
                gate3.write_text("go\n", encoding="utf-8")
                out3, err3 = p3.communicate(timeout=12)
                self.assertEqual(p3.returncode, cd.EXIT_OK, out3 + err3)
                out2, err2 = p2.communicate(timeout=12)
                self.assertEqual(p2.returncode, cd.EXIT_OK, out2 + err2)
                self.assertIn("V471_OK_acct_a", out2)
            finally:
                gate3.write_text("go\n", encoding="utf-8")
                for proc in (p2, p3):
                    if proc.poll() is None:
                        proc.kill()
                        proc.communicate(timeout=5)
        finally:
            gate1.write_text("go\n", encoding="utf-8")
            p1.communicate(timeout=12)

        # 5) P1-06 & P1-04 unit checks: hard 6-slot ceiling (no lockless 7th handle, no settings mutation)
        #    AND concurrent manual settings raise (1 -> 4) is NOT downgraded by bump_and_start!
        fp_ceil = "fp_v471_ceil"
        cd.save_settings({"set_account_concurrency": (fp_ceil, 4)})
        slot0, _, _, _ = cd.try_acquire_account_slot(fp_ceil, "d-s0")
        self.assertIsNotNone(slot0)
        try:
            # With limit already manually raised to 4, bump_and_start when 1 slot is occupied must NOT downgrade 4 -> 2!
            slot1, act1, lim1, rsn1 = cd.try_acquire_account_slot(
                fp_ceil, "d-s1", action="bump_and_start"
            )
            self.assertIsNotNone(slot1)
            self.assertEqual(lim1, 4, "bump_and_start must NEVER downgrade an existing higher limit")
            self.assertEqual(cd.get_account_concurrency_limit(cd.load_settings(), fp_ceil), 4)
            # Occupy remaining 4 slots (total 6/6) via bypass_once
            held_slots = [slot0, slot1]
            try:
                for idx in range(2, 6):
                    sh, _, _, _ = cd.try_acquire_account_slot(
                        fp_ceil, f"d-s{idx}", action="bypass_once"
                    )
                    self.assertIsNotNone(sh)
                    self.assertIsInstance(sh.get("fd"), int, "Every acquired slot must hold a real OS file lock")
                    held_slots.append(sh)
                # 7th slot MUST be rejected with ceiling_full for BOTH bypass_once and bump_and_start!
                s7_byp, act7_byp, _, rsn7_byp = cd.try_acquire_account_slot(
                    fp_ceil, "d-s7-byp", action="bypass_once"
                )
                self.assertIsNone(s7_byp)
                self.assertEqual(act7_byp, 6)
                self.assertEqual(rsn7_byp, "ceiling_full")

                s7_bmp, act7_bmp, _, rsn7_bmp = cd.try_acquire_account_slot(
                    fp_ceil, "d-s7-bmp", action="bump_and_start"
                )
                self.assertIsNone(s7_bmp)
                self.assertEqual(act7_bmp, 6)
                self.assertEqual(rsn7_bmp, "ceiling_full")
                self.assertEqual(
                    cd.get_account_concurrency_limit(cd.load_settings(), fp_ceil),
                    4,
                    "ceiling_full bump_and_start must not mutate saved settings",
                )
            finally:
                for sh in held_slots[1:]:
                    cd.release_account_slot(sh)
        finally:
            cd.release_account_slot(slot0)

        # 6) P2: cmd_wait locks first observed tracked_did and excludes queued wait from default execution budget
        wait_conv = "44444444-4711-4444-8444-444444444444"
        wait_af = cd.active_file_for_conversation(wait_conv)
        wait_af.parent.mkdir(parents=True, exist_ok=True)
        wait_af.write_text(
            json.dumps(
                {
                    "dispatch_id": "did-wait-tracked",
                    "pid": os.getpid(),
                    "mode": "discuss",
                    "state": "queued",
                    "sandbox": "read-only",
                    "agy_conversation_id": wait_conv,
                    "started_at": time.time() - 5,
                    "updated_at": time.time(),
                }
            ),
            encoding="utf-8",
        )
        # Simulate queued -> running -> completed transition in a background thread
        def _finish_wait_turn():
            time.sleep(0.25)
            wait_af.write_text(
                json.dumps(
                    {
                        "dispatch_id": "did-wait-tracked",
                        "pid": os.getpid(),
                        "mode": "discuss",
                        "state": "reasoning",
                        "sandbox": "read-only",
                        "agy_conversation_id": wait_conv,
                        "started_at": time.time(),
                        "updated_at": time.time(),
                    }
                ),
                encoding="utf-8",
            )
            time.sleep(0.25)
            cd.append_history_record(
                {
                    "ts": time.time(),
                    "dispatch_id": "did-wait-tracked",
                    "mode": "discuss",
                    "phase": "立论对撞",
                    "status": "ok",
                    "turn_started": True,
                    "session_id": "01a27100-cccc-7000-8000-000000000077",
                    "root_session_id": "01a27100-cccc-7000-8000-000000000077",
                    "agy_conversation_id": wait_conv,
                    "sandbox": "read-only",
                    "prompt": "wait test",
                    "response": "WAIT_TRACKED_OK",
                }
            )
            try:
                wait_af.unlink()
            except OSError:
                pass

        t_wait = threading.Thread(target=_finish_wait_turn, daemon=True)
        t_wait.start()
        try:
            # No --dispatch-id and no --timeout: cmd_wait locks onto did-wait-tracked and uses default budget excluding queued time
            r_wait_auto = run_cli(["wait", "--conversation", wait_conv], conv=wait_conv)
            self.assertEqual(r_wait_auto.returncode, cd.EXIT_OK, r_wait_auto.stdout + r_wait_auto.stderr)
            self.assertIn("dispatch_id: did-wait-tracked", r_wait_auto.stdout)
            self.assertIn("WAIT_TRACKED_OK", r_wait_auto.stdout)
        finally:
            t_wait.join(timeout=5)
            wait_af.unlink(missing_ok=True)

        # 7) Post-review P0-01/P0-02, P1-01..P1-04 & P2-01..P2-03 regressions
        # P0-01: Legacy v4.7.0 retry chain (started write timeout -> legacy quota_exhausted) must require --allow-write-retry!
        leg_sid = "01a27100-eeee-7000-8000-000000000011"
        cd.append_history_record(
            {
                "ts": time.time() - 20,
                "dispatch_id": "did-p01-leg1",
                "mode": "run",
                "phase": "编码协同",
                "status": "timeout",
                "turn_started": True,
                "session_id": leg_sid,
                "root_session_id": leg_sid,
                "agy_conversation_id": conv_1,
                "sandbox": "workspace-write",
                "workdir": str(real_repo),
                "workdir_verified": True,
                "prompt": "legacy write edit",
                "response": "",
                "error": "timeout",
            }
        )
        cd.append_history_record(
            {
                "ts": time.time() - 10,
                "dispatch_id": "did-p01-leg2",
                "mode": "resume",
                "phase": "编码协同",
                "status": "quota_exhausted",
                "turn_started": False,
                "retried_from_dispatch_id": "did-p01-leg1",
                "session_id": leg_sid,
                "root_session_id": leg_sid,
                "agy_conversation_id": conv_1,
                "sandbox": "workspace-write",
                "workdir": str(real_repo),
                "workdir_verified": True,
                "prompt": "legacy write edit",
                "response": "",
                "error": "usageLimitExceeded",
            }
        )
        r_p01_blk = run_cli(["retry", "--dispatch-id", "did-p01-leg2", "--conversation", conv_1], scenario="ok")
        self.assertEqual(r_p01_blk.returncode, cd.EXIT_USAGE)
        self.assertIn("write_retry_confirm_required", r_p01_blk.stderr)
        rpc_log.unlink(missing_ok=True)
        r_p01_ok = run_cli(["retry", "--dispatch-id", "did-p01-leg2", "--conversation", conv_1, "--allow-write-retry"], scenario="ok")
        self.assertEqual(r_p01_ok.returncode, cd.EXIT_OK, r_p01_ok.stdout + r_p01_ok.stderr)
        p01_rpcs = [json.loads(l) for l in rpc_log.read_text(encoding="utf-8").splitlines() if l.strip()]
        p01_ts = [x for x in p01_rpcs if x["method"] == "turn/start"]
        self.assertEqual(len(p01_ts), 1)
        self.assertIn("工作区", json.dumps(p01_ts[0]["params"], ensure_ascii=False))

        # P0-02a: Truncated JSON on turn/start is caught as start_uncertain=True, write_retry_risk=True
        r_trunc = run_cli(
            ["run", "-C", str(real_repo), "-s", "workspace-write", "截断JSON写入"],
            scenario="truncated_json_on_turn_start",
        )
        self.assertNotEqual(r_trunc.returncode, cd.EXIT_OK)
        self.assertIn("--allow-write-retry", r_trunc.stdout)
        trunc_did = re.search(r"^dispatch_id:\s*(\S+)", r_trunc.stdout, re.MULTILINE).group(1)
        recs_tr = [json.loads(l) for l in cd.HISTORY_FILE.read_text(encoding="utf-8").splitlines() if l.strip()]
        rec_tr = next(r for r in recs_tr if r.get("dispatch_id") == trunc_did)
        self.assertTrue(rec_tr.get("start_uncertain"))
        self.assertTrue(rec_tr.get("write_retry_risk"))
        r_trunc_blk = run_cli(["retry", "--dispatch-id", trunc_did, "--conversation", conv_1], scenario="ok")
        self.assertEqual(r_trunc_blk.returncode, cd.EXIT_USAGE)
        self.assertIn("write_retry_confirm_required", r_trunc_blk.stderr)

        # P0-02b: Write retry completes turn/start but append_history_record fails -> detached recover-*.json blocks replay of D1!
        p02_sid = "01a27100-eeee-7000-8000-000000000022"
        cd.append_history_record(
            {
                "ts": time.time() - 5,
                "dispatch_id": "did-p02-unstarted",
                "mode": "run",
                "phase": "编码协同",
                "status": "quota_exhausted",
                "turn_started": False,
                "start_uncertain": False,
                "write_retry_risk": False,
                "session_id": p02_sid,
                "root_session_id": p02_sid,
                "agy_conversation_id": conv_1,
                "sandbox": "workspace-write",
                "workdir": str(real_repo),
                "workdir_verified": True,
                "workdir_source": "explicit",
                "prompt": "do write once",
                "response": "",
            }
        )
        p_cli = cd.build_parser()
        args_p02 = p_cli.parse_args(["retry", "--dispatch-id", "did-p02-unstarted", "--conversation", conv_1])
        with mock.patch.dict(
            os.environ,
            {
                "CODEX_CLI_PATH": str(fake_codex),
                "CODEX_HOME": str(codex_home),
                "ANTIGRAVITY_CONVERSATION_ID": conv_1,
                "V471_SCENARIO": "ok",
            },
            clear=False,
        ), mock.patch.object(cd, "append_history_record", return_value=False):
            buf_p02 = io.StringIO()
            with contextlib.redirect_stdout(buf_p02):
                rc_p02 = cd.cmd_retry(args_p02)
        self.assertEqual(rc_p02, cd.EXIT_OK, buf_p02.getvalue())
        self.assertIn("history_saved: false", buf_p02.getvalue())
        # Now retrying did-p02-unstarted MUST hit already_superseded via the detached recovery snapshot!
        r_p02_replay = run_cli(["retry", "--dispatch-id", "did-p02-unstarted", "--conversation", conv_1], scenario="ok")
        self.assertEqual(r_p02_replay.returncode, cd.EXIT_USAGE)
        self.assertIn("status=already_superseded", r_p02_replay.stdout)
        # And even with --force alone, P1-01 requires --allow-write-retry because the later completed turn was writable!
        r_p02_force = run_cli(["retry", "--dispatch-id", "did-p02-unstarted", "--conversation", conv_1, "--force"], scenario="ok")
        self.assertEqual(r_p02_force.returncode, cd.EXIT_USAGE)
        self.assertIn("write_retry_confirm_required", r_p02_force.stderr)

        # P1-01: Concurrent retry of already-risky D1 after later write-active D2 MUST reject D1 even with --allow-write-retry!
        p11_sid = "01a27100-eeee-7000-8000-000000000033"
        cd.append_history_record(
            {
                "ts": time.time() - 8,
                "dispatch_id": "did-p11-d1",
                "mode": "run",
                "phase": "编码协同",
                "status": "timeout",
                "turn_started": True,
                "write_retry_risk": True,
                "session_id": p11_sid,
                "root_session_id": p11_sid,
                "agy_conversation_id": conv_2,
                "sandbox": "workspace-write",
                "workdir": str(real_repo),
                "workdir_verified": True,
                "workdir_source": "explicit",
                "prompt": "edit 1",
                "response": "",
            }
        )
        cd.append_history_record(
            {
                "ts": time.time() - 4,
                "dispatch_id": "did-p11-d2",
                "mode": "resume",
                "phase": "编码协同",
                "status": "timeout",
                "turn_started": True,
                "write_retry_risk": True,
                "retried_from_dispatch_id": "did-p11-d1",
                "session_id": p11_sid,
                "root_session_id": p11_sid,
                "agy_conversation_id": conv_2,
                "sandbox": "workspace-write",
                "workdir": str(real_repo),
                "workdir_verified": True,
                "workdir_source": "explicit",
                "prompt": "edit 1",
                "response": "",
            }
        )
        r_p11 = run_cli(
            ["retry", "--dispatch-id", "did-p11-d1", "--conversation", conv_2, "--allow-write-retry"],
            conv=conv_2,
        )
        self.assertEqual(r_p11.returncode, cd.EXIT_USAGE)
        self.assertIn("did-p11-d2", r_p11.stderr)

        # P1-02: mode="at_least" inside save_settings never double-bumps 4 -> 5 even if gate initially saw 1!
        fp_p12 = "fp_p12_race"
        cd.save_settings({"set_account_concurrency": (fp_p12, 4)})
        res_p12 = cd.save_settings(
            {"bump_account_concurrency": {"account_fp": fp_p12, "min_limit": 2, "mode": "at_least"}}
        )
        self.assertEqual(cd.get_account_concurrency_limit(res_p12, fp_p12), 4)
        self.assertEqual(cd.get_account_concurrency_limit(cd.load_settings(), fp_p12), 4)

        # P1-03: Account switch at gate aborts bump_and_start without modifying Account A settings!
        fp_p13 = "fp_p13_switch"
        cd.save_settings({"set_account_concurrency": (fp_p13, 1)})
        slot_p13_0, _, _, _ = cd.try_acquire_account_slot(fp_p13, "d-p13-0")
        self.assertIsNotNone(slot_p13_0)
        try:
            with mock.patch.object(cd, "compute_codex_auth_sig", return_value="new-auth-sig-B"):
                s_sw, _, _, rsn_sw = cd.try_acquire_account_slot(
                    fp_p13, "d-p13-1", action="bump_and_start", expected_auth_sig="old-auth-sig-A"
                )
            self.assertIsNone(s_sw)
            self.assertEqual(rsn_sw, "auth_switched")
            self.assertEqual(
                cd.get_account_concurrency_limit(cd.load_settings(), fp_p13),
                1,
                "P1-03: account switch at gate must NOT mutate old account settings",
            )
        finally:
            cd.release_account_slot(slot_p13_0)

        # P1-04: Unverified read-only resume succeeding does NOT poison workdir_verified for future write resumes!
        unver_sid = "01a27100-eeee-7000-8000-000000000044"
        r_ro_unver = run_cli(
            ["resume", "--session", unver_sid, "--allow-untracked-resume", "只读无目录续接"],
            scenario="no_thread_cwd",
        )
        self.assertEqual(r_ro_unver.returncode, cd.EXIT_OK, r_ro_unver.stdout + r_ro_unver.stderr)
        ro_unver_did = re.search(r"^dispatch_id:\s*(\S+)", r_ro_unver.stdout, re.MULTILINE).group(1)
        recs_u4 = [json.loads(l) for l in cd.HISTORY_FILE.read_text(encoding="utf-8").splitlines() if l.strip()]
        rec_u4 = next(r for r in recs_u4 if r.get("dispatch_id") == ro_unver_did)
        self.assertIs(rec_u4.get("workdir_verified"), False)
        self.assertFalse(cd._record_has_trusted_workdir(rec_u4))
        # Subsequent write-mode resume without -C must STILL be refused!
        r_w_after_ro = run_cli(
            ["resume", "--session", unver_sid, "-s", "workspace-write", "随后尝试写入"],
            scenario="no_thread_cwd",
        )
        self.assertEqual(r_w_after_ro.returncode, cd.EXIT_ERROR)
        self.assertIn("could not verify original workspace directory", r_w_after_ro.stderr)

        # P2-02: Missing image attachment on workspace-write fails with start_uncertain=False & write_retry_risk=False
        rpc_log.unlink(missing_ok=True)
        r_img_miss = run_cli(
            ["run", "-C", str(real_repo), "-s", "workspace-write", "--image", str(self.td / "no_such_img.png"), "带缺失图片"],
            scenario="ok",
        )
        self.assertNotEqual(r_img_miss.returncode, cd.EXIT_OK)
        img_did = re.search(r"^dispatch_id:\s*(\S+)", r_img_miss.stdout, re.MULTILINE).group(1)
        recs_img = [json.loads(l) for l in cd.HISTORY_FILE.read_text(encoding="utf-8").splitlines() if l.strip()]
        rec_img = next(r for r in recs_img if r.get("dispatch_id") == img_did)
        self.assertFalse(rec_img.get("start_uncertain"))
        self.assertFalse(rec_img.get("write_retry_risk"))
        if rpc_log.exists():
            img_rpcs = [json.loads(l) for l in rpc_log.read_text(encoding="utf-8").splitlines() if l.strip()]
            self.assertFalse(any(x["method"] == "turn/start" for x in img_rpcs))

        # P2-03: Unscoped find_live_active_turn_by_dispatch_id finds target even when another active file sorts earlier!
        act_dir = cd.DATA_DIR / "active"
        act_dir.mkdir(parents=True, exist_ok=True)
        af_early = act_dir / "turn-0000000000000001.json"
        af_late = act_dir / "turn-ffffffffffffffff.json"
        af_early.write_text(
            json.dumps({"dispatch_id": "did-sort-early", "pid": os.getpid(), "state": "reasoning"}),
            encoding="utf-8",
        )
        af_late.write_text(
            json.dumps({"dispatch_id": "did-sort-late", "pid": os.getpid(), "state": "reasoning"}),
            encoding="utf-8",
        )
        try:
            found_late = cd.find_live_active_turn_by_dispatch_id("did-sort-late", agy_conv_id=None)
            self.assertIsNotNone(found_late)
            self.assertEqual(found_late.get("dispatch_id"), "did-sort-late")
        finally:
            af_early.unlink(missing_ok=True)
            af_late.unlink(missing_ok=True)

        # 8) Round 2 review edge regressions:
        # P0-01 R2: legacy quota_exhausted with missing_turn_id_in_start_response + child quota retry BOTH require confirm!
        mt_sid = "01a27100-ffff-7000-8000-000000000066"
        cd.append_history_record(
            {
                "ts": time.time() - 6,
                "dispatch_id": "did-mt-1",
                "mode": "run",
                "phase": "编码协同",
                "status": "quota_exhausted",
                "turn_started": False,
                "session_id": mt_sid,
                "root_session_id": mt_sid,
                "agy_conversation_id": conv_1,
                "sandbox": "workspace-write",
                "workdir": str(real_repo),
                "workdir_verified": True,
                "prompt": "edit missing tid",
                "response": "",
                "error": "missing_turn_id_in_start_response",
            }
        )
        cd.append_history_record(
            {
                "ts": time.time() - 3,
                "dispatch_id": "did-mt-2",
                "mode": "resume",
                "phase": "编码协同",
                "status": "quota_exhausted",
                "turn_started": False,
                "retried_from_dispatch_id": "did-mt-1",
                "session_id": mt_sid,
                "root_session_id": mt_sid,
                "agy_conversation_id": conv_1,
                "sandbox": "workspace-write",
                "workdir": str(real_repo),
                "workdir_verified": True,
                "prompt": "edit missing tid",
                "response": "",
                "error": "usageLimitExceeded",
            }
        )
        r_mt_1 = run_cli(["retry", "--dispatch-id", "did-mt-1", "--conversation", conv_1], scenario="ok")
        self.assertEqual(r_mt_1.returncode, cd.EXIT_USAGE)
        self.assertIn("write_retry_confirm_required", r_mt_1.stderr)
        r_mt_2 = run_cli(["retry", "--dispatch-id", "did-mt-2", "--conversation", conv_1], scenario="ok")
        self.assertEqual(r_mt_2.returncode, cd.EXIT_USAGE)
        self.assertIn("write_retry_confirm_required", r_mt_2.stderr)

        # P0-02 R2: Double write failure leaving original guard snapshot with STILL-ALIVE (e.g. unreaped zombie) PID
        # MUST be reclaimed under serial_dispatch_lock and block replay of original unstarted D1!
        z_sid = "01a27100-ffff-7000-8000-000000000077"
        cd.append_history_record(
            {
                "ts": time.time() - 5,
                "dispatch_id": "did-z-orig",
                "mode": "run",
                "phase": "编码协同",
                "status": "quota_exhausted",
                "turn_started": False,
                "start_uncertain": False,
                "write_retry_risk": False,
                "session_id": z_sid,
                "root_session_id": z_sid,
                "agy_conversation_id": conv_3,
                "sandbox": "workspace-write",
                "workdir": str(real_repo),
                "workdir_verified": True,
                "workdir_source": "explicit",
                "prompt": "write zombie test",
                "response": "",
            }
        )
        # Spawn a real short child process and DO NOT wait() on it yet -> genuine unreaped zombie PID while retry runs!
        z_proc = subprocess.Popen([sys.executable, "-c", "import sys; sys.exit(0)"])
        try:
            time.sleep(0.15)  # child exits and becomes an unreaped zombie (os.kill(pid, 0) still succeeds on POSIX!)
            z_snap = cd._recovery_snapshot_path("did-z-guard")
            z_snap.write_text(
                json.dumps(
                    {
                        "pid": z_proc.pid,
                        "ts": time.time(),
                        "record": {
                            "ts": time.time(),
                            "dispatch_id": "did-z-guard",
                            "mode": "resume",
                            "phase": "编码协同",
                            "status": "error",
                            "turn_started": False,
                            "start_uncertain": True,
                            "write_retry_risk": True,
                            "retried_from_dispatch_id": "did-z-orig",
                            "session_id": z_sid,
                            "root_session_id": z_sid,
                            "agy_conversation_id": conv_3,
                            "sandbox": "workspace-write",
                            "workdir": str(real_repo),
                            "workdir_verified": True,
                            "workdir_source": "explicit",
                            "prompt": "write zombie test",
                            "response": "",
                            "error": "write_turn_unconfirmed_outcome",
                        },
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            rpc_log.unlink(missing_ok=True)
            r_z_blk = run_cli(["retry", "--dispatch-id", "did-z-orig", "--conversation", conv_3], conv=conv_3, scenario="ok")
            self.assertEqual(r_z_blk.returncode, cd.EXIT_USAGE, r_z_blk.stdout + r_z_blk.stderr)
            self.assertIn("did-z-guard", r_z_blk.stderr)
            self.assertFalse(rpc_log.exists(), "Zombie guard snapshot reclaimed under serial lock must abort before Codex RPC")
        finally:
            z_proc.wait(timeout=5)
            cd._recovery_snapshot_path("did-z-guard").unlink(missing_ok=True)

        # P1-03 R2: Auth switch occurring while waiting on settings_file_lock must raise AuthSwitchedError and NOT mutate settings!
        fp_p13_r2 = "fp_p13_r2_lock"
        cd.save_settings({"set_account_concurrency": (fp_p13_r2, 1)})
        slot_r2_0, _, _, _ = cd.try_acquire_account_slot(fp_p13_r2, "d-r2-0")
        self.assertIsNotNone(slot_r2_0)
        try:
            # Simulate auth changing AFTER the two gate checks and RIGHT when save_settings acquires settings_file_lock!
            sig_seq = iter(["sig-A", "sig-A", "sig-B"])
            with mock.patch.object(cd, "compute_codex_auth_sig", side_effect=lambda: next(sig_seq, "sig-B")):
                s_r2, _, _, rsn_r2 = cd.try_acquire_account_slot(
                    fp_p13_r2, "d-r2-1", action="bump_and_start", expected_auth_sig="sig-A"
                )
            self.assertIsNone(s_r2)
            self.assertEqual(rsn_r2, "auth_switched")
            self.assertEqual(
                cd.get_account_concurrency_limit(cd.load_settings(), fp_p13_r2),
                1,
                "P1-03 R2: auth switch while waiting on settings.lock must NOT modify old account limit",
            )
        finally:
            cd.release_account_slot(slot_r2_0)


if __name__ == "__main__":
    unittest.main()
