#!/usr/bin/env python3
"""Python CLI 的离线测试：本地模拟 B 站接口，不接触真实账号。"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional
from urllib import parse

ROOT = Path(__file__).resolve().parent.parent
CLI = ROOT / "bili_unfollow.py"
sys.path.insert(0, str(ROOT))

import bili_unfollow  # noqa: E402


def make_users(count: int, prefix: str = "示例UP") -> List[Dict[str, Any]]:
    users = []
    for i in range(1, count + 1):
        users.append(
            {
                "mid": 20000 + i,
                "attribute": 2,
                "mtime": 1700000000 + i * 60,
                "tag": None,
                "special": 1 if i % 7 == 0 else 0,
                "contract_info": {},
                "uname": f"{prefix}-{i:02d}",
                "face": f"https://i0.hdslb.com/bfs/face/mock-{i}.jpg",
                "sign": f"模拟签名 {i}",
                "official_verify": {"type": -1, "desc": ""},
                "vip": {"vipType": 0, "vipStatus": 0},
            }
        )
    return users


class MockState:
    def __init__(self, **kwargs: Any) -> None:
        self.mid = kwargs.get("mid", 10001)
        self.uname = kwargs.get("uname", "示例账号")
        self.csrf = kwargs.get("csrf", "test-csrf")
        self.sessdata = kwargs.get("sessdata", "test-sessdata")
        self.logged_in = kwargs.get("logged_in", True)
        self.followings: List[Dict[str, Any]] = [
            dict(user) for user in kwargs.get("users", make_users(6))
        ]
        self.risk_after: Optional[int] = kwargs.get("risk_after")
        self.risk_mode = kwargs.get("risk_mode", "json")
        self.force_bad_total: Optional[int] = kwargs.get("force_bad_total")
        self.fail_mids: Dict[int, Dict[str, Any]] = dict(kwargs.get("fail_mids", {}))
        self.unfollowed_returns_400 = kwargs.get("unfollowed_returns_400", False)
        self.modify_success_count = 0
        self.calls: Dict[str, Any] = {
            "nav": 0,
            "followings": 0,
            "modify": 0,
            "relation": 0,
            "modify_forms": [],
            "followings_queries": [],
        }


class MockHandler(BaseHTTPRequestHandler):
    server_version = "MockBili/1.0"

    @property
    def state(self) -> MockState:
        return self.server.mock_state  # type: ignore[attr-defined]

    def log_message(self, fmt: str, *args: Any) -> None:  # noqa: A003
        return

    def _send(self, status: int, body: Any, raw: bool = False) -> None:
        if raw or isinstance(body, str):
            data = body.encode("utf-8")
            content_type = "text/html; charset=utf-8"
        else:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            content_type = "application/json; charset=utf-8"
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _cookie_value(self, name: str) -> str:
        raw = self.headers.get("Cookie", "")
        for part in raw.split(";"):
            if "=" in part:
                key, value = part.split("=", 1)
                if key.strip() == name:
                    return value.strip()
        return ""

    def _auth_error(self) -> bool:
        if not self.state.logged_in:
            self._send(200, {"code": -101, "message": "账号未登录", "ttl": 1})
            return True
        if self._cookie_value("SESSDATA") != self.state.sessdata:
            self._send(200, {"code": -101, "message": "账号未登录", "ttl": 1})
            return True
        return False

    def _risk(self) -> None:
        if self.state.risk_mode == "http429":
            self._send(429, "Too Many Requests", raw=True)
        elif self.state.risk_mode == "http412html":
            self._send(412, "<html><body>Precondition Failed</body></html>", raw=True)
        else:
            self._send(200, {"code": -352, "message": "风控校验失败", "ttl": 1})

    def do_GET(self) -> None:  # noqa: N802
        parsed = parse.urlparse(self.path)
        path = parsed.path
        query = parse.parse_qs(parsed.query, keep_blank_values=True)
        if path == "/x/web-interface/nav":
            self.state.calls["nav"] += 1
            if not self.state.logged_in:
                self._send(200, {"code": -101, "message": "账号未登录", "ttl": 1})
                return
            self._send(
                200,
                {
                    "code": 0,
                    "message": "0",
                    "ttl": 1,
                    "data": {
                        "isLogin": True,
                        "mid": self.state.mid,
                        "uname": self.state.uname,
                        "face": "https://i0.hdslb.com/bfs/face/mock-account.jpg",
                    },
                },
            )
            return
        if path == "/x/relation/followings":
            self.state.calls["followings"] += 1
            self.state.calls["followings_queries"].append(dict(query))
            if self._auth_error():
                return
            pn = max(1, int(query.get("pn", ["1"])[0]))
            ps = max(1, min(50, int(query.get("ps", ["50"])[0])))
            total = (
                self.state.force_bad_total
                if self.state.force_bad_total is not None
                else len(self.state.followings)
            )
            start = (pn - 1) * ps
            self._send(
                200,
                {
                    "code": 0,
                    "message": "0",
                    "ttl": 1,
                    "data": {
                        "list": self.state.followings[start : start + ps],
                        "total": total,
                        "re_version": 0,
                    },
                },
            )
            return
        if path == "/x/relation":
            self.state.calls["relation"] += 1
            if self._auth_error():
                return
            fid = int(query.get("fid", ["0"])[0])
            followed = any(int(user["mid"]) == fid for user in self.state.followings)
            self._send(
                200,
                {
                    "code": 0,
                    "message": "0",
                    "ttl": 1,
                    "data": {
                        "mid": fid,
                        "attribute": 2 if followed else 0,
                        "mtime": 1700000000 if followed else 0,
                        "tag": None,
                        "special": 0,
                    },
                },
            )
            return
        self._send(404, {"code": -404, "message": "mock: unknown path " + path})

    def do_POST(self) -> None:  # noqa: N802
        parsed = parse.urlparse(self.path)
        path = parsed.path
        if path != "/x/relation/modify":
            self._send(404, {"code": -404, "message": "mock: unknown path " + path})
            return
        state = self.state
        state.calls["modify"] += 1
        length = int(self.headers.get("Content-Length", "0") or "0")
        raw = self.rfile.read(length).decode("utf-8", errors="replace")
        form = {key: values[0] for key, values in parse.parse_qs(raw, keep_blank_values=True).items()}
        state.calls["modify_forms"].append(dict(form))
        if self._auth_error():
            return
        if form.get("csrf") != state.csrf:
            self._send(200, {"code": -111, "message": "csrf 校验失败", "ttl": 1})
            return
        if form.get("act") != "2":
            self._send(200, {"code": -400, "message": "请求错误", "ttl": 1})
            return
        try:
            fid = int(form.get("fid", "0"))
        except ValueError:
            fid = 0
        if state.risk_after is not None and state.modify_success_count >= state.risk_after:
            self._risk()
            return
        if fid in state.fail_mids:
            failure = state.fail_mids[fid]
            self._send(
                200,
                {"code": failure["code"], "message": failure["message"], "ttl": 1},
            )
            return
        index = next(
            (i for i, user in enumerate(state.followings) if int(user["mid"]) == fid),
            None,
        )
        if index is None:
            if state.unfollowed_returns_400:
                self._send(200, {"code": -400, "message": "请求错误", "ttl": 1})
            else:
                self._send(200, {"code": 0, "message": "0", "ttl": 1})
            return
        state.followings.pop(index)
        state.modify_success_count += 1
        self._send(200, {"code": 0, "message": "0", "ttl": 1})


class MockServer:
    def __init__(self, **kwargs: Any) -> None:
        self.state = MockState(**kwargs)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), MockHandler)
        self.server.daemon_threads = True
        self.server.mock_state = self.state  # type: ignore[attr-defined]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        host, port = self.server.server_address[:2]
        self.base_url = f"http://{host}:{port}"

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)


COOKIE = "SESSDATA=test-sessdata; bili_jct=test-csrf"


class CliTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory(prefix="bili-unfollow-test-")
        self.state_dir = Path(self.temp.name) / "state"

    def tearDown(self) -> None:
        self.temp.cleanup()

    def start_server(self, **kwargs: Any) -> MockServer:
        server = MockServer(**kwargs)
        self.addCleanup(server.close)
        return server

    def run_cli(
        self,
        server: MockServer,
        *extra: str,
        cookie: Optional[str] = COOKIE,
        timeout: float = 30.0,
    ) -> subprocess.CompletedProcess:
        args = [
            sys.executable,
            str(CLI),
            "--api-base",
            server.base_url,
            "--state-dir",
            str(self.state_dir),
            "--delay",
            "0",
            "--jitter",
            "0",
            "--break-every",
            "0",
            "--break-seconds",
            "0",
            "--page-delay",
            "0",
            "--timeout",
            "5",
        ]
        if cookie is not None:
            args += ["--cookie", cookie]
        args += list(extra)
        env = os.environ.copy()
        env.pop("BILI_COOKIE", None)
        return subprocess.run(
            args,
            cwd=str(ROOT),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            timeout=timeout,
            env=env,
        )

    def state_file(self, mid: int = 10001) -> Path:
        return self.state_dir / f"state-{mid}.json"

    def read_state(self, mid: int = 10001) -> Dict[str, Any]:
        return json.loads(self.state_file(mid).read_text(encoding="utf-8"))

    def backup_files(self) -> List[Path]:
        backups = self.state_dir / "backups"
        if not backups.exists():
            return []
        return sorted(backups.iterdir())


class CookieParsingTests(unittest.TestCase):
    def test_raw_cookie_header(self) -> None:
        cookies = bili_unfollow.parse_cookie_text(
            "Cookie: SESSDATA=abc%2C123; bili_jct=deadbeef; DedeUserID=42; foo=bar=baz"
        )
        self.assertEqual(cookies["SESSDATA"], "abc%2C123")
        self.assertEqual(cookies["bili_jct"], "deadbeef")
        self.assertEqual(cookies["foo"], "bar=baz")

    def test_netscape_cookie_file(self) -> None:
        text = (
            "# Netscape HTTP Cookie File\n"
            "#HttpOnly_.bilibili.com\tTRUE\t/\tTRUE\t2000000000\tSESSDATA\tabc%2C123\n"
            ".bilibili.com\tTRUE\t/\tTRUE\t2000000000\tbili_jct\tdeadbeef\n"
            ".example.com\tTRUE\t/\tTRUE\t2000000000\tother\tignored\n"
        )
        cookies = bili_unfollow.parse_cookie_text(text)
        self.assertEqual(cookies["SESSDATA"], "abc%2C123")
        self.assertEqual(cookies["bili_jct"], "deadbeef")
        self.assertNotIn("other", cookies)

    def test_slim_follower_accepts_name_and_missing_fields(self) -> None:
        item = bili_unfollow.slim_follower({"mid": "7", "name": "旧字段昵称"})
        self.assertEqual(item["mid"], 7)
        self.assertEqual(item["uname"], "旧字段昵称")
        self.assertEqual(item["attribute"], 2)


class PreviewAndExecutionTests(CliTestCase):
    def test_preview_is_read_only_and_writes_backup(self) -> None:
        server = self.start_server(users=make_users(6))
        result = self.run_cli(server)

        self.assertEqual(result.returncode, 0, msg=result.stderr + result.stdout)
        self.assertEqual(server.state.calls["nav"], 1)
        self.assertEqual(server.state.calls["followings"], 1)
        self.assertEqual(server.state.calls["modify"], 0)
        self.assertIn("DRY-RUN", result.stdout)
        self.assertIn("示例UP-01", result.stdout)
        self.assertIn("待处理 6", result.stdout)
        self.assertIn("已读取 6 个关注", result.stdout)

        state = self.read_state()
        self.assertEqual(state["pending"], [user["mid"] for user in make_users(6)])
        self.assertEqual(len(state["followers"]), 6)
        self.assertEqual(state["status"], "ready")

        files = self.backup_files()
        self.assertEqual(len(files), 2)
        json_path = next(path for path in files if path.suffix == ".json")
        csv_path = next(path for path in files if path.suffix == ".csv")
        backup = json.loads(json_path.read_text(encoding="utf-8"))
        self.assertEqual(backup["total"], 6)
        self.assertEqual(backup["followings"][0]["uname"], "示例UP-01")
        self.assertNotIn("test-csrf", json_path.read_text(encoding="utf-8"))
        self.assertNotIn("test-sessdata", json_path.read_text(encoding="utf-8"))
        self.assertTrue(csv_path.read_text(encoding="utf-8-sig").startswith("mid,uname,attribute,"))
        self.assertIn("示例UP-06", csv_path.read_text(encoding="utf-8-sig"))

    def test_yes_unfollows_all_one_by_one(self) -> None:
        server = self.start_server(users=make_users(6))
        result = self.run_cli(server, "--yes")

        self.assertEqual(result.returncode, 0, msg=result.stderr + result.stdout)
        self.assertEqual(server.state.calls["modify"], 6)
        self.assertEqual(server.state.calls["relation"], 0)
        self.assertEqual(len(server.state.followings), 0)
        self.assertEqual(len(server.state.calls["modify_forms"]), 6)
        self.assertEqual(len({form["fid"] for form in server.state.calls["modify_forms"]}), 6)
        for form in server.state.calls["modify_forms"]:
            self.assertEqual(form["act"], "2")
            self.assertEqual(form["re_src"], "11")
            self.assertEqual(form["csrf"], "test-csrf")

        state = self.read_state()
        self.assertEqual(state["status"], "done")
        self.assertEqual(state["pending"], [])
        self.assertEqual(len(state["results"]), 6)
        self.assertTrue(all(r["status"] == "success" for r in state["results"].values()))
        self.assertIn("完成：成功 6 个，失败 0 个", result.stdout)
        self.assertEqual(len(self.backup_files()), 2)

    def test_risk_control_stops_then_resume_continues(self) -> None:
        server = self.start_server(users=make_users(6), risk_after=2)
        first = self.run_cli(server, "--yes")

        self.assertEqual(first.returncode, 2, msg=first.stderr + first.stdout)
        self.assertIn("code -352", first.stdout)
        self.assertEqual(server.state.calls["modify"], 3)
        self.assertEqual(len(server.state.followings), 4)
        state = self.read_state()
        self.assertEqual(state["status"], "blocked")
        self.assertEqual(state["pending"], [user["mid"] for user in make_users(6)[2:]])
        self.assertEqual(len(state["results"]), 2)

        time.sleep(0.15)
        self.assertEqual(server.state.calls["modify"], 3, "停止后不能再发取关请求")

        server.state.risk_after = None
        followings_calls_before = server.state.calls["followings"]
        second = self.run_cli(server, "--yes")

        self.assertEqual(second.returncode, 0, msg=second.stderr + second.stdout)
        self.assertIn("发现上次保存的任务状态", second.stdout)
        self.assertEqual(server.state.calls["followings"], followings_calls_before)
        self.assertEqual(server.state.calls["modify"], 7)
        self.assertEqual(len(server.state.followings), 0)
        state = self.read_state()
        self.assertEqual(state["status"], "done")
        self.assertEqual(len(state["results"]), 6)
        self.assertTrue(all(r["status"] == "success" for r in state["results"].values()))
        self.assertIn("成功 6 个", second.stdout)

    def test_http_429_html_is_risk(self) -> None:
        server = self.start_server(users=make_users(4), risk_after=1, risk_mode="http429")
        result = self.run_cli(server, "--yes")

        self.assertEqual(result.returncode, 2, msg=result.stderr + result.stdout)
        self.assertIn("HTTP 429", result.stdout)
        self.assertEqual(server.state.calls["modify"], 2)
        self.assertEqual(len(server.state.followings), 3)
        state = self.read_state()
        self.assertEqual(state["status"], "blocked")
        self.assertEqual(state["pending"], [user["mid"] for user in make_users(4)[1:]])

    def test_csrf_failure_stops_without_fake_success(self) -> None:
        server = self.start_server(users=make_users(3))
        result = self.run_cli(server, "--yes", cookie="SESSDATA=test-sessdata; bili_jct=wrong")

        self.assertEqual(result.returncode, 2, msg=result.stderr + result.stdout)
        self.assertIn("CSRF", result.stdout)
        self.assertEqual(server.state.calls["modify"], 1)
        self.assertEqual(server.state.calls["relation"], 0)
        self.assertEqual(len(server.state.followings), 3)
        state = self.read_state()
        self.assertEqual(state["status"], "blocked")
        self.assertEqual(state["pending"], [user["mid"] for user in make_users(3)])
        self.assertEqual(state["results"], {})

    def test_incomplete_list_aborts_without_backup_or_modify(self) -> None:
        server = self.start_server(users=make_users(4), force_bad_total=10)
        result = self.run_cli(server, "--yes")

        self.assertEqual(result.returncode, 3, msg=result.stderr + result.stdout)
        self.assertIn("读取不完整", result.stderr)
        self.assertEqual(server.state.calls["modify"], 0)
        self.assertEqual(len(server.state.followings), 4)
        self.assertEqual(self.backup_files(), [])
        self.assertFalse(self.state_file().exists())

    def test_already_unfollowed_400_is_verified_as_success(self) -> None:
        server = self.start_server(users=make_users(4), unfollowed_returns_400=True)
        preview = self.run_cli(server)
        self.assertEqual(preview.returncode, 0, msg=preview.stderr + preview.stdout)
        removed_mid = server.state.followings.pop(0)["mid"]

        result = self.run_cli(server, "--yes")

        self.assertEqual(result.returncode, 0, msg=result.stderr + result.stdout)
        self.assertEqual(server.state.calls["relation"], 1)
        self.assertEqual(server.state.calls["modify"], 4)
        state = self.read_state()
        self.assertEqual(state["status"], "done")
        self.assertEqual(state["results"][str(removed_mid)]["status"], "success")
        self.assertIn("已确认当前未关注", state["results"][str(removed_mid)].get("note", ""))
        self.assertEqual(len(server.state.followings), 0)

    def test_consecutive_failures_pause_and_retry_failed(self) -> None:
        users = make_users(6)
        fail_mids = {
            user["mid"]: {"code": 40061, "message": "用户不存在"} for user in users[:3]
        }
        server = self.start_server(users=users, fail_mids=fail_mids)
        first = self.run_cli(server, "--yes")

        self.assertEqual(first.returncode, 2, msg=first.stderr + first.stdout)
        self.assertEqual(server.state.calls["modify"], 3)
        self.assertIn("连续 3 个账号操作失败", first.stdout)
        state = self.read_state()
        self.assertEqual(state["status"], "blocked")
        self.assertEqual(len(state["pending"]), 3)
        self.assertEqual(
            sum(1 for r in state["results"].values() if r["status"] == "failed"), 3
        )
        failures_dir = self.state_dir / "failures"
        self.assertTrue(failures_dir.exists())
        self.assertEqual(len(list(failures_dir.glob("*.csv"))), 1)

        server.state.fail_mids.clear()
        second = self.run_cli(server, "--yes", "--retry-failed")

        self.assertEqual(second.returncode, 0, msg=second.stderr + second.stdout)
        self.assertIn("已将 3 个失败项重新加入队列", second.stdout)
        self.assertEqual(len(server.state.followings), 0)
        self.assertEqual(server.state.calls["modify"], 9)
        state = self.read_state()
        self.assertEqual(state["status"], "done")
        self.assertEqual(len(state["pending"]), 0)
        self.assertEqual(len(state["results"]), 6)
        self.assertTrue(all(r["status"] == "success" for r in state["results"].values()))

    def test_limit_pauses_and_resume_finishes(self) -> None:
        server = self.start_server(users=make_users(6))
        first = self.run_cli(server, "--yes", "--limit", "2")

        self.assertEqual(first.returncode, 2, msg=first.stderr + first.stdout)
        self.assertIn("本次运行上限", first.stdout)
        self.assertEqual(server.state.calls["modify"], 2)
        state = self.read_state()
        self.assertEqual(state["status"], "paused")
        self.assertEqual(len(state["pending"]), 4)

        second = self.run_cli(server, "--yes")
        self.assertEqual(second.returncode, 0, msg=second.stderr + second.stdout)
        self.assertEqual(server.state.calls["modify"], 6)
        self.assertEqual(len(server.state.followings), 0)
        self.assertEqual(self.read_state()["status"], "done")

    def test_fresh_refetches_list(self) -> None:
        server = self.start_server(users=make_users(3))
        first = self.run_cli(server, "--yes", "--limit", "1")
        self.assertEqual(first.returncode, 2)
        # 模拟在别处又关注了一个新账号。
        server.state.followings.append(dict(make_users(1, prefix="新增UP")[0]))
        third = self.run_cli(server, "--yes")
        self.assertEqual(third.returncode, 0, msg=third.stderr + third.stdout)
        self.assertEqual(len(server.state.followings), 1, "继续旧任务时应只处理旧队列剩余项")
        fresh = self.run_cli(server, "--fresh")
        self.assertEqual(fresh.returncode, 0, msg=fresh.stderr + fresh.stdout)
        self.assertIn("新增UP-01", fresh.stdout)
        state = self.read_state()
        self.assertEqual(len(state["followers"]), 1)
        self.assertEqual(state["pending"], [server.state.followings[0]["mid"]])

    def test_missing_cookie_is_rejected(self) -> None:
        server = self.start_server(users=make_users(2))
        result = self.run_cli(server, cookie=None)
        self.assertEqual(result.returncode, 3)
        self.assertIn("未提供 Cookie", result.stderr)
        self.assertEqual(server.state.calls["nav"], 0)

    def test_cookie_file_with_netscape_format(self) -> None:
        server = self.start_server(users=make_users(2))
        cookie_file = Path(self.temp.name) / "cookies.txt"
        cookie_file.write_text(
            "# Netscape HTTP Cookie File\n"
            "#HttpOnly_.bilibili.com\tTRUE\t/\tTRUE\t2000000000\tSESSDATA\ttest-sessdata\n"
            ".bilibili.com\tTRUE\t/\tTRUE\t2000000000\tbili_jct\ttest-csrf\n",
            encoding="utf-8",
        )
        result = self.run_cli(server, "--cookie-file", str(cookie_file), "--dry-run", cookie=None)
        self.assertEqual(result.returncode, 0, msg=result.stderr + result.stdout)
        self.assertEqual(server.state.calls["nav"], 1)
        self.assertEqual(server.state.calls["followings"], 1)
        self.assertEqual(server.state.calls["modify"], 0)

    def test_dry_run_and_yes_are_mutually_exclusive(self) -> None:
        result = subprocess.run(
            [sys.executable, str(CLI), "--dry-run", "--yes"],
            cwd=str(ROOT),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn("not allowed with argument", result.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
