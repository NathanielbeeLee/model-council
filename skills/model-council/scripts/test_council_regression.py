#!/usr/bin/env python3
"""Automated unit & integration regression suite for ModelCouncil council_dispatch.py (v4.0.0)."""
from __future__ import annotations

import contextlib
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import textwrap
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
        with mock.patch.object(cd, "find_codex_bin", return_value="/usr/bin/true"), mock.patch.object(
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
        with mock.patch.object(cd, "find_codex_bin", return_value="/usr/bin/true"), mock.patch.object(
            cd, "AppServerClient", _MidFlightDeleteSharingClient
        ):
            rc_del = cd.cmd_cleanup(del_args)
        self.assertEqual(rc_del, cd.EXIT_ERROR)
        self.assertEqual(del_rpc_calls, ["thread/read"], "thread/delete RPC must never fire if root became shared mid-flight")


if __name__ == "__main__":
    unittest.main()
