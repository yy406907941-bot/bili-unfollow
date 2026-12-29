#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
bili-unfollow v1.0.1 — 哔哩哔哩关注列表清理工具（Python CLI）

单文件、仅使用 Python 标准库。默认只读预览；加 --yes 才会真正取关。
会先保存备份与任务状态，再逐个调用官方接口 act=2（取关）。
遇到风控（-352 / HTTP 429 等）、登录失效或连续失败会立即停止，进度可续跑。

隐私：不记录、不保存、不上传 Cookie；备份、状态和失败清单只写入本机。
非 B 站官方工具；取关不可撤销，请自行评估风险。

用法示例：
    python3 bili_unfollow.py --cookie-file cookies.txt
    python3 bili_unfollow.py --cookie-file cookies.txt --yes
    python3 bili_unfollow.py --cookie-file cookies.txt --yes --delay 3 --jitter 0.8
    python3 bili_unfollow.py --cookie-file cookies.txt --yes --fresh

退出码：
    0  队列全部完成且无失败（或只读预览完成）
    1  队列处理完成，但有失败项
    2  已暂停 / 遇到风控、网络或登录中断，进度已保存
    3  参数、Cookie 或初始化错误
    130 用户按 Ctrl+C 中断
"""

from __future__ import annotations

import argparse
import csv
import getpass
import json
import os
import random
import re
import sys
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple
from urllib import error, parse, request

__version__ = "1.0.1"

API_BASE = "https://api.bilibili.com"
BROWSER_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)
REFERER = "https://space.bilibili.com/"
ORIGIN = "https://space.bilibili.com"

AUTH_CODES: Dict[int, str] = {
    -101: "登录状态已失效或当前未登录，请先登录 B 站并重新获取 Cookie。",
    -102: "账号已被封停，无法继续操作。",
    -111: "CSRF 校验失败，请重新复制 Cookie 或刷新页面后重试。",
}
RISK_CODES = {-352, -412, -509, -799}
PERMANENT_FAILURE_CODES: Dict[int, str] = {
    22001: "不能对自己进行此操作",
    22002: "因对方隐私设置，无法完成操作",
    22003: "关注失败，请先将对方移出黑名单",
    22008: "黑名单达到上限",
    22009: "已达到关注上限",
    22013: "账号已注销，无法完成操作",
    22014: "已经关注该用户，无法重复关注",
    22120: "重复加入黑名单",
    40061: "用户不存在",
}

EXIT_OK = 0
EXIT_PARTIAL = 1
EXIT_PAUSED = 2
EXIT_FATAL = 3

DEFAULT_DELAY = 3.0
DEFAULT_JITTER = 0.8
DEFAULT_BREAK_EVERY = 50
DEFAULT_BREAK_SECONDS = 45.0
DEFAULT_PAGE_DELAY = 0.45
DEFAULT_TIMEOUT = 20.0
DEFAULT_MAX_CONSECUTIVE_FAILURES = 3


class BiliError(Exception):
    """带分类的接口 / 运行错误。"""

    def __init__(
        self,
        message: str,
        *,
        kind: str = "api",
        code: Optional[int] = None,
        http_status: Optional[int] = None,
    ) -> None:
        super().__init__(message)
        self.kind = kind
        self.code = code
        self.http_status = http_status


@dataclass
class AttemptResult:
    outcome: str  # success | failure | fatal | unfollowed | still-following
    code: Optional[int] = None
    message: str = ""
    note: str = ""
    kind: str = ""
    http_status: Optional[int] = None


# ---------------------------------------------------------------------------
# 通用工具
# ---------------------------------------------------------------------------


def now_utc() -> str:
    return (
        datetime.now(timezone.utc)
        .isoformat(timespec="seconds")
        .replace("+00:00", "Z")
    )


def local_timestamp() -> str:
    return datetime.now().strftime("%Y%m%d-%H%M%S")


def is_risk_response(http_status: int, code: Optional[int]) -> bool:
    return http_status in (403, 412, 429) or code in RISK_CODES


def risk_message(http_status: int, payload: Optional[Dict[str, Any]]) -> str:
    code = payload.get("code") if isinstance(payload, dict) else None
    tags: List[str] = []
    if isinstance(code, int):
        tags.append(f"code {code}")
    if http_status and http_status != 200:
        tags.append(f"HTTP {http_status}")
    joined = " / ".join(tags) if tags else "未知状态"
    return (
        f"触发 B 站风控或请求拦截（{joined}）。已立即停止并保存进度，"
        "不会自动重试；请等待一段时间后再继续。"
    )


def slim_follower(item: Dict[str, Any]) -> Dict[str, Any]:
    mid = int(item["mid"])
    uname = item.get("uname")
    if uname is None:
        uname = item.get("name", "")
    try:
        attribute = int(item.get("attribute", 2))
    except (TypeError, ValueError):
        attribute = 2
    try:
        mtime = int(item.get("mtime", 0) or 0)
    except (TypeError, ValueError):
        mtime = 0
    try:
        special = int(item.get("special", 0) or 0)
    except (TypeError, ValueError):
        special = 0
    return {
        "mid": mid,
        "uname": str(uname or ""),
        "attribute": attribute,
        "mtime": mtime,
        "special": special,
    }


def summarize_state(state: Dict[str, Any]) -> Dict[str, int]:
    success = 0
    failed = 0
    for result in state.get("results", {}).values():
        if result.get("status") == "success":
            success += 1
        elif result.get("status") == "failed":
            failed += 1
    total = len(state.get("followers", []))
    remaining = len(state.get("pending", []))
    return {
        "total": total,
        "success": success,
        "failed": failed,
        "remaining": remaining,
        "processed": success + failed,
    }


def has_failed(state: Optional[Dict[str, Any]]) -> bool:
    if not state:
        return False
    return any(
        isinstance(result, dict) and result.get("status") == "failed"
        for result in state.get("results", {}).values()
    )


def unique_path(directory: Path, stem: str, suffix: str) -> Path:
    candidate = directory / f"{stem}{suffix}"
    n = 2
    while candidate.exists():
        candidate = directory / f"{stem}-{n}{suffix}"
        n += 1
    return candidate


def atomic_write_text(path: Path, text: str, mode: int = 0o600) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = path.with_name(f".{path.name}.tmp-{os.getpid()}")
    tmp.write_text(text, encoding="utf-8")
    try:
        os.chmod(tmp, mode)
    except OSError:
        pass
    os.replace(tmp, path)


def atomic_write_json(path: Path, data: Any, mode: int = 0o600) -> None:
    atomic_write_text(path, json.dumps(data, ensure_ascii=False, indent=2) + "\n", mode=mode)


# ---------------------------------------------------------------------------
# Cookie 解析
# ---------------------------------------------------------------------------


def parse_cookie_text(raw: str) -> Dict[str, str]:
    """解析原始 Cookie 请求头或 Netscape cookies.txt。"""
    text = raw.strip()
    if not text:
        return {}
    cookies: Dict[str, str] = {}
    lines = [line for line in text.splitlines() if line.strip()]
    netscape = (
        text.startswith("# Netscape")
        or text.startswith("# HTTP Cookie File")
        or any(line.startswith("#HttpOnly_") for line in lines)
        or any(len(line.split("\t")) >= 7 for line in lines if not line.startswith("#"))
    )
    if netscape:
        for line in lines:
            if line.startswith("#HttpOnly_"):
                line = line[len("#HttpOnly_") :]
            elif line.startswith("#"):
                continue
            parts = line.split("\t")
            if len(parts) < 7:
                continue
            domain, _flag, _path, _secure, _expiry, name, value = parts[:7]
            if "bilibili.com" not in domain:
                continue
            cookies[name.strip()] = value.strip()
        return cookies

    text = re.sub(r"^\s*cookie\s*:\s*", "", text, flags=re.IGNORECASE)
    for part in re.split(r";\s*|\r?\n", text):
        part = part.strip()
        if not part or "=" not in part:
            continue
        name, value = part.split("=", 1)
        name = name.strip()
        value = value.strip()
        if name:
            cookies[name] = value
    return cookies


def load_cookie_input(args: argparse.Namespace) -> Dict[str, str]:
    text: Optional[str] = None
    if args.cookie_file:
        if args.cookie_file == "-":
            text = sys.stdin.read()
        else:
            cookie_path = Path(args.cookie_file).expanduser()
            try:
                text = cookie_path.read_text(encoding="utf-8")
            except OSError as exc:
                raise BiliError(f"读取 Cookie 文件失败：{exc}", kind="usage") from exc
    elif args.cookie:
        text = args.cookie
    elif os.environ.get("BILI_COOKIE"):
        text = os.environ["BILI_COOKIE"]
    elif sys.stdin.isatty():
        print(
            "未提供 Cookie。请从已登录的 B 站页面复制请求头中的完整 Cookie，粘贴后回车（输入不回显）。",
            file=sys.stderr,
        )
        try:
            text = getpass.getpass("Cookie: ")
        except (EOFError, KeyboardInterrupt) as exc:
            raise BiliError("已取消输入 Cookie。", kind="usage") from exc
    else:
        raise BiliError(
            "未提供 Cookie。请使用 --cookie-file、--cookie，或设置环境变量 BILI_COOKIE；"
            "在交互式终端中直接运行也可按提示粘贴。",
            kind="usage",
        )

    cookies = parse_cookie_text(text or "")
    if not cookies:
        raise BiliError("无法解析 Cookie。请复制完整 Cookie 请求头，或使用 Netscape 格式的 cookies.txt。", kind="usage")
    missing = [name for name in ("SESSDATA", "bili_jct") if not cookies.get(name)]
    if missing:
        raise BiliError(
            "Cookie 缺少必要字段：" + "、".join(missing) + "。"
            "请在已登录的 B 站页面按 F12 → Network，复制任意 api.bilibili.com 请求的完整 Cookie 请求头。",
            kind="usage",
        )
    return cookies


# ---------------------------------------------------------------------------
# B 站 API 客户端
# ---------------------------------------------------------------------------


class BiliClient:
    def __init__(self, api_base: str, cookie_header: str, timeout: float = DEFAULT_TIMEOUT) -> None:
        self.api_base = api_base.rstrip("/")
        self.cookie_header = cookie_header
        self.timeout = timeout

    def raw_request(
        self,
        method: str,
        path: str,
        *,
        params: Optional[Dict[str, Any]] = None,
        form: Optional[Dict[str, Any]] = None,
    ) -> Tuple[int, Dict[str, Any], Optional[int]]:
        url = self.api_base + path
        if params:
            url += "?" + parse.urlencode(params)
        data: Optional[bytes] = None
        headers = {
            "User-Agent": BROWSER_UA,
            "Referer": REFERER,
            "Origin": ORIGIN,
            "Accept": "application/json, text/plain, */*",
            "Cookie": self.cookie_header,
        }
        if form is not None:
            data = parse.urlencode(form).encode("utf-8")
            headers["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8"
        req = request.Request(url, data=data, headers=headers, method=method.upper())
        status = 0
        text = ""
        try:
            with request.urlopen(req, timeout=self.timeout) as resp:
                status = int(resp.getcode() or 0)
                text = resp.read().decode("utf-8", errors="replace")
        except error.HTTPError as exc:
            status = int(exc.code)
            try:
                text = exc.read().decode("utf-8", errors="replace")
            except Exception:
                text = ""
        except (error.URLError, TimeoutError, OSError) as exc:
            reason = getattr(exc, "reason", exc)
            raise BiliError(
                f"网络请求失败：{reason}。请检查网络后重试。",
                kind="network",
            ) from exc

        payload: Optional[Dict[str, Any]] = None
        try:
            parsed = json.loads(text) if text else None
            if isinstance(parsed, dict):
                payload = parsed
        except json.JSONDecodeError:
            if is_risk_response(status, None):
                raise BiliError(risk_message(status, None), kind="risk", http_status=status) from None
            raise BiliError(
                f"接口返回了非 JSON 内容（HTTP {status}），可能被风控或接口已调整。",
                kind="parse",
                http_status=status,
            ) from None

        code: Optional[int] = None
        if isinstance(payload, dict) and isinstance(payload.get("code"), int):
            code = payload["code"]

        if is_risk_response(status, code):
            raise BiliError(
                risk_message(status, payload),
                kind="risk",
                code=code,
                http_status=status,
            )
        if status == 401 or code in AUTH_CODES:
            raise BiliError(
                AUTH_CODES.get(code, "登录状态已失效，请重新登录后再试。"),
                kind="auth",
                code=code,
                http_status=status,
            )
        if status >= 400:
            message = payload.get("message") if isinstance(payload, dict) else ""
            suffix = f"：{message}" if message else ""
            raise BiliError(
                f"接口请求失败（HTTP {status}）{suffix}",
                kind="http",
                code=code,
                http_status=status,
            )
        if payload is None:
            raise BiliError(
                "接口返回内容为空或格式异常，可能被风控或接口已调整。",
                kind="parse",
                http_status=status,
            )
        return status, payload, code

    def request_data(self, method: str, path: str, **kwargs: Any) -> Any:
        status, payload, code = self.raw_request(method, path, **kwargs)
        if code != 0:
            message = payload.get("message") if isinstance(payload, dict) else ""
            raise BiliError(
                f"接口返回错误：{code}（{message or '未知错误'}）",
                kind="api",
                code=code,
                http_status=status,
            )
        return payload.get("data")

    def get_nav(self) -> Dict[str, Any]:
        try:
            data = self.request_data("GET", "/x/web-interface/nav")
        except BiliError as exc:
            if exc.kind == "auth":
                raise BiliError(
                    "当前未登录 B 站，或登录状态已失效。请先登录后重新获取 Cookie。",
                    kind="auth",
                    code=exc.code,
                    http_status=exc.http_status,
                ) from exc
            raise
        if not isinstance(data, dict) or not data.get("isLogin") or not data.get("mid"):
            raise BiliError(
                "当前未登录 B 站，或登录状态已失效。请先登录后重新获取 Cookie。",
                kind="auth",
                code=-101,
            )
        return {
            "mid": int(data["mid"]),
            "uname": str(data.get("uname") or "未命名账号"),
        }

    def fetch_followings(
        self,
        mid: int,
        *,
        page_size: int = 50,
        page_delay: float = DEFAULT_PAGE_DELAY,
    ) -> Tuple[List[Dict[str, Any]], Optional[int]]:
        raw: List[Dict[str, Any]] = []
        seen = set()
        expected: Optional[int] = None
        max_pages = 1000
        pn = 1
        while pn <= max_pages:
            data = self.request_data(
                "GET",
                "/x/relation/followings",
                params={"vmid": mid, "pn": pn, "ps": page_size, "order_type": ""},
            )
            if not isinstance(data, dict) or not isinstance(data.get("list"), list):
                raise BiliError(
                    "关注列表接口返回格式异常（缺少 list），已停止，未做任何修改。",
                    kind="parse",
                )
            if expected is None and data.get("total") is not None:
                try:
                    expected = max(0, int(data["total"]))
                except (TypeError, ValueError):
                    expected = None
            page = data["list"]
            for item in page:
                if not isinstance(item, dict):
                    raise BiliError("关注列表中出现无效的用户数据，已停止，未做任何修改。", kind="parse")
                try:
                    user_mid = int(item["mid"])
                except (KeyError, TypeError, ValueError):
                    raise BiliError(
                        "关注列表中出现无效的用户数据，已停止，未做任何修改。",
                        kind="parse",
                    ) from None
                if user_mid in seen:
                    continue
                seen.add(user_mid)
                raw.append(item)
            if not page:
                break
            if expected is not None and len(raw) >= expected:
                break
            if len(page) < page_size:
                break
            pn += 1
            if pn <= max_pages and page_delay > 0:
                time.sleep(page_delay)
        if expected is not None and len(raw) < expected:
            raise BiliError(
                f"关注列表读取不完整：接口报告 {expected} 个，实际只读取到 {len(raw)} 个。"
                "为避免遗漏，已中止且未做任何修改，请稍后重试。",
                kind="incomplete",
            )
        if not raw and expected is not None and expected > 0:
            raise BiliError(
                f"关注列表为空但接口报告 {expected} 个关注，已中止且未做任何修改。",
                kind="incomplete",
            )
        return raw, expected


def fetch_followings_with_retry(
    client: BiliClient,
    mid: int,
    *,
    attempts: int = 2,
    page_delay: float = DEFAULT_PAGE_DELAY,
) -> Tuple[List[Dict[str, Any]], Optional[int]]:
    last_error: Optional[BiliError] = None
    total_attempts = max(1, attempts)
    for attempt in range(1, total_attempts + 1):
        try:
            return client.fetch_followings(mid, page_delay=page_delay)
        except BiliError as exc:
            last_error = exc
            retryable = exc.kind in ("network", "incomplete", "parse")
            if not retryable or exc.kind in ("risk", "auth") or attempt >= total_attempts:
                raise
            print(
                f"读取列表失败（{exc}），1.5 秒后重试（第 {attempt + 1}/{total_attempts} 次）…",
                file=sys.stderr,
            )
            time.sleep(1.5)
    assert last_error is not None
    raise last_error


# ---------------------------------------------------------------------------
# 取关操作
# ---------------------------------------------------------------------------


def verify_relation(client: BiliClient, mid: int) -> AttemptResult:
    try:
        _status, payload, code = client.raw_request("GET", "/x/relation", params={"fid": mid})
    except BiliError as exc:
        return AttemptResult(
            outcome="fatal",
            kind=exc.kind,
            code=exc.code,
            http_status=exc.http_status,
            message=f"无法确认用户 {mid} 的当前关注状态：{exc}。已停止并保留该用户为待处理。",
        )
    if code != 0:
        return AttemptResult(
            outcome="fatal",
            kind="api",
            code=code,
            message=f"无法确认用户 {mid} 的当前关注状态（关系查询返回 {code}）。已停止并保留该用户为待处理。",
        )
    data = payload.get("data") if isinstance(payload, dict) else None
    try:
        attribute = int(data["attribute"]) if isinstance(data, dict) else None
    except (KeyError, TypeError, ValueError):
        attribute = None
    if attribute in (0, 128):
        return AttemptResult(outcome="unfollowed")
    if attribute in (1, 2, 6):
        return AttemptResult(outcome="still-following")
    return AttemptResult(
        outcome="fatal",
        kind="parse",
        message=f"无法确认用户 {mid} 的当前关注状态（未知关系属性）。已停止并保留为待处理。",
    )


def attempt_unfollow(client: BiliClient, csrf: str, mid: int) -> AttemptResult:
    try:
        _status, payload, code = client.raw_request(
            "POST",
            "/x/relation/modify",
            form={"fid": mid, "act": 2, "re_src": 11, "csrf": csrf},
        )
    except BiliError as exc:
        return AttemptResult(
            outcome="fatal",
            kind=exc.kind,
            code=exc.code,
            http_status=exc.http_status,
            message=str(exc),
        )
    if code == 0:
        return AttemptResult(outcome="success")
    if code in PERMANENT_FAILURE_CODES:
        server_message = ""
        if isinstance(payload, dict) and payload.get("message") not in (None, "", "0"):
            server_message = f"（{payload['message']}）"
        return AttemptResult(
            outcome="failure",
            code=code,
            message=f"{code}：{PERMANENT_FAILURE_CODES[code]}{server_message}",
        )
    # -400 或未知错误：先用只读关系接口确认是否已经不在关注列表。
    verify = verify_relation(client, mid)
    if verify.outcome == "fatal":
        return verify
    if verify.outcome == "unfollowed":
        return AttemptResult(
            outcome="success",
            note="接口返回异常，但已确认当前未关注",
        )
    message = payload.get("message") if isinstance(payload, dict) else ""
    return AttemptResult(
        outcome="failure",
        code=code,
        message=(
            f"取关接口返回 {code if code is not None else '异常'}"
            f"{'（' + str(message) + '）' if message and message != '0' else ''}"
            "，且当前仍为关注状态"
        ),
    )


# ---------------------------------------------------------------------------
# 状态、备份与失败清单
# ---------------------------------------------------------------------------


def state_path(state_dir: Path, mid: int) -> Path:
    return state_dir / f"state-{mid}.json"


def normalize_state(data: Any, mid: int) -> Optional[Dict[str, Any]]:
    if not isinstance(data, dict) or data.get("mid") != mid:
        return None
    followers_raw = data.get("followers")
    if not isinstance(followers_raw, list):
        return None
    followers: List[Dict[str, Any]] = []
    seen = set()
    for raw in followers_raw:
        if not isinstance(raw, dict):
            continue
        try:
            item = slim_follower(raw)
        except (KeyError, TypeError, ValueError):
            continue
        if item["mid"] in seen:
            continue
        seen.add(item["mid"])
        followers.append(item)
    if not followers:
        return None
    by_mid = {item["mid"]: item for item in followers}
    pending: List[int] = []
    pending_seen = set()
    raw_pending = data.get("pending") if isinstance(data.get("pending"), list) else []
    for raw_mid in raw_pending:
        try:
            value = int(raw_mid)
        except (TypeError, ValueError):
            continue
        if value not in by_mid or value in pending_seen:
            continue
        pending_seen.add(value)
        pending.append(value)
    results: Dict[str, Dict[str, Any]] = {}
    raw_results = data.get("results") if isinstance(data.get("results"), dict) else {}
    for key, value in raw_results.items():
        try:
            value_mid = int(key)
        except (TypeError, ValueError):
            continue
        if value_mid not in by_mid or not isinstance(value, dict):
            continue
        if value.get("status") not in ("success", "failed"):
            continue
        if value_mid in pending_seen:
            continue
        item: Dict[str, Any] = {
            "status": value["status"],
            "uname": str(value.get("uname") or by_mid[value_mid]["uname"]),
            "at": str(value.get("at") or ""),
        }
        if value.get("note"):
            item["note"] = str(value["note"])
        if value.get("message"):
            item["message"] = str(value["message"])
        if value.get("code") is not None:
            item["code"] = value["code"]
        results[str(value_mid)] = item
    return {
        "tool": "bili-unfollow",
        "version": 1,
        "mid": mid,
        "uname": str(data.get("uname") or ""),
        "created_at": str(data.get("created_at") or now_utc()),
        "updated_at": str(data.get("updated_at") or now_utc()),
        "status": str(data.get("status") or "paused"),
        "total": len(followers),
        "followers": followers,
        "pending": pending,
        "results": results,
        "last_error": data.get("last_error") if isinstance(data.get("last_error"), dict) else None,
    }


def load_state(state_dir: Path, mid: int) -> Optional[Dict[str, Any]]:
    path = state_path(state_dir, mid)
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    return normalize_state(data, mid)


def save_state(state_dir: Path, state: Dict[str, Any], quiet: bool = False) -> bool:
    state["updated_at"] = now_utc()
    try:
        atomic_write_json(state_path(state_dir, int(state["mid"])), state)
        return True
    except OSError as exc:
        print(
            f"警告：状态保存失败（{exc}）。刷新后可能无法续跑，请保持当前终端运行并考虑手动备份。",
            file=sys.stderr,
        )
        return False


def new_state(mid: int, uname: str, followers: List[Dict[str, Any]]) -> Dict[str, Any]:
    now = now_utc()
    return {
        "tool": "bili-unfollow",
        "version": 1,
        "mid": mid,
        "uname": uname,
        "created_at": now,
        "updated_at": now,
        "status": "ready",
        "total": len(followers),
        "followers": followers,
        "pending": [item["mid"] for item in followers],
        "results": {},
        "last_error": None,
    }


def write_backups(
    state_dir: Path,
    mid: int,
    uname: str,
    followers: Sequence[Dict[str, Any]],
) -> Tuple[Path, Path]:
    backups_dir = state_dir / "backups"
    backups_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    stamp = local_timestamp()
    base = unique_path(backups_dir, f"bili-following-backup-{mid}-{stamp}", ".json")
    json_path = base
    csv_path = base.with_suffix(".csv")
    if csv_path.exists():
        csv_path = unique_path(backups_dir, f"bili-following-backup-{mid}-{stamp}", ".csv")
    ts = now_utc()
    payload = {
        "tool": "bili-unfollow",
        "version": __version__,
        "fetchedAt": ts,
        "exportedAt": ts,
        "account": {"mid": mid, "uname": uname},
        "total": len(followers),
        "note": "本文件为关注列表备份，不含 Cookie、CSRF 或任何登录凭据。",
        "followings": list(followers),
    }
    atomic_write_json(json_path, payload)
    # CSV 使用 UTF-8 BOM，方便 Excel 直接打开中文昵称。
    fields = ["mid", "uname", "attribute", "follow_time", "follow_time_unix", "special", "face", "sign"]
    with csv_path.open("w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.writer(handle, lineterminator="\r\n")
        writer.writerow(fields)
        for user in followers:
            mtime = int(user.get("mtime", 0) or 0)
            follow_time = ""
            if mtime:
                try:
                    follow_time = datetime.fromtimestamp(mtime, timezone.utc).isoformat().replace("+00:00", "Z")
                except (OverflowError, OSError, ValueError):
                    follow_time = ""
            uname_value = user.get("uname")
            if uname_value is None:
                uname_value = user.get("name", "")
            writer.writerow(
                [
                    user.get("mid", ""),
                    uname_value or "",
                    user.get("attribute", ""),
                    follow_time,
                    mtime or "",
                    user.get("special", ""),
                    user.get("face", ""),
                    user.get("sign", ""),
                ]
            )
    try:
        os.chmod(csv_path, 0o600)
    except OSError:
        pass
    return json_path, csv_path


def write_failure_csv(state_dir: Path, state: Dict[str, Any]) -> Optional[Path]:
    failed = [
        (int(key), result)
        for key, result in state.get("results", {}).items()
        if isinstance(result, dict) and result.get("status") == "failed"
    ]
    if not failed:
        return None
    failures_dir = state_dir / "failures"
    failures_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    path = unique_path(failures_dir, f"bili-failed-{state['mid']}-{local_timestamp()}", ".csv")
    with path.open("w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.writer(handle, lineterminator="\r\n")
        writer.writerow(["mid", "uname", "code", "message", "time"])
        for mid, result in failed:
            writer.writerow(
                [
                    mid,
                    result.get("uname", ""),
                    result.get("code", ""),
                    result.get("message", ""),
                    result.get("at", ""),
                ]
            )
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return path


def print_summary(state: Dict[str, Any], state_dir: Path) -> None:
    stats = summarize_state(state)
    print(
        f"汇总：关注总数 {stats['total']}，已取关 {stats['success']}，"
        f"失败 {stats['failed']}，剩余 {stats['remaining']}。"
    )
    print(f"状态文件：{state_path(state_dir, int(state['mid']))}")


def requeue_failed(state: Dict[str, Any]) -> int:
    failed_keys = [
        int(key)
        for key, value in state.get("results", {}).items()
        if isinstance(value, dict) and value.get("status") == "failed"
    ]
    pending_set = set(state["pending"])
    for mid in failed_keys:
        if mid not in pending_set:
            state["pending"].append(mid)
            pending_set.add(mid)
        state["results"].pop(str(mid), None)
    return len(failed_keys)


def print_preview(state: Dict[str, Any]) -> None:
    stats = summarize_state(state)
    print(
        f"当前任务：关注 {stats['total']} 个，已取关 {stats['success']} 个，"
        f"失败 {stats['failed']} 个，待处理 {stats['remaining']} 个。"
    )
    if state.get("last_error"):
        print(f"上次停止原因：{state['last_error'].get('message', '')}")
    if not state["pending"]:
        print("没有待处理的关注。")
        return
    by_mid = {item["mid"]: item for item in state["followers"]}
    print(f"待处理队列（按关注顺序，前 20 个）：")
    for index, mid in enumerate(state["pending"][:20], 1):
        name = by_mid.get(mid, {}).get("uname", "未命名 UP")
        print(f"  {index:>2}. {name}（UID {mid}）")
    if len(state["pending"]) > 20:
        print(f"  … 其余 {len(state['pending']) - 20} 个")


def print_resume_hint(risk: bool = False) -> None:
    if risk:
        print("建议等待数小时并确认账号状态正常后再继续；不要通过缩短间隔或并发来规避风控。")
    print("再次运行同一命令即可从断点继续（不要加 --fresh）。")


# ---------------------------------------------------------------------------
# 执行队列
# ---------------------------------------------------------------------------


def execute_state(
    args: argparse.Namespace,
    state: Dict[str, Any],
    client: BiliClient,
    state_dir: Path,
    csrf: str,
) -> int:
    state["status"] = "running"
    state["last_error"] = None
    save_state(state_dir, state)

    by_mid = {item["mid"]: item for item in state["followers"]}
    total = len(state["followers"])
    processed_this_run = 0
    consecutive_failures = 0
    long_breaks_done = 0
    first_request = True

    while state["pending"]:
        if args.limit is not None and processed_this_run >= args.limit:
            state["status"] = "paused"
            state["last_error"] = {
                "kind": "limit",
                "message": f"已达到本次运行上限 {args.limit} 个。",
            }
            save_state(state_dir, state)
            print(
                f"已达到本次运行上限（{args.limit} 个），剩余 {len(state['pending'])} 个已保存。"
            )
            print_resume_hint()
            return EXIT_PAUSED

        if not first_request:
            wait = args.delay + random.uniform(0, args.jitter)
            if wait > 0:
                print(f"  等待 {wait:.1f} 秒后处理下一个…", flush=True)
                time.sleep(wait)
            if args.break_every > 0 and args.break_seconds > 0 and processed_this_run > 0:
                boundary = processed_this_run // args.break_every
                if boundary > long_breaks_done and processed_this_run % args.break_every == 0:
                    long_breaks_done = boundary
                    print(
                        f"  已连续处理 {processed_this_run} 个，按保护策略休息 "
                        f"{args.break_seconds:g} 秒，避免触发风控…",
                        flush=True,
                    )
                    time.sleep(args.break_seconds)
        first_request = False

        mid = int(state["pending"][0])
        uname = by_mid.get(mid, {}).get("uname", "未命名 UP")
        index = total - len(state["pending"]) + 1
        print(f"[{index}/{total}] 取关 {uname}（UID {mid}）…", end=" ", flush=True)

        result = attempt_unfollow(client, csrf, mid)

        if result.outcome == "fatal":
            state["status"] = "blocked"
            state["last_error"] = {
                "kind": result.kind,
                "message": result.message,
                "code": result.code,
                "http_status": result.http_status,
            }
            save_state(state_dir, state)
            print(f"\n  ✗ {result.message}")
            print(f"已停止，剩余 {len(state['pending'])} 个保留在队列中。")
            failure_path = write_failure_csv(state_dir, state)
            if failure_path:
                print(f"失败清单：{failure_path}")
            print_summary(state, state_dir)
            print_resume_hint(risk=result.kind == "risk")
            return EXIT_PAUSED

        if result.outcome == "success":
            item: Dict[str, Any] = {
                "status": "success",
                "uname": uname,
                "at": now_utc(),
            }
            if result.note:
                item["note"] = result.note
            state["results"][str(mid)] = item
            state["pending"].pop(0)
            consecutive_failures = 0
            processed_this_run += 1
            note_suffix = f"（{result.note}）" if result.note else ""
            print(f"✓ 已取关{note_suffix}")
        else:
            state["results"][str(mid)] = {
                "status": "failed",
                "uname": uname,
                "at": now_utc(),
                "code": result.code,
                "message": result.message,
            }
            state["pending"].pop(0)
            consecutive_failures += 1
            processed_this_run += 1
            print(f"✗ 失败：{result.message}")

        save_state(state_dir, state)

        if (
            consecutive_failures >= args.max_consecutive_failures
            and state["pending"]
        ):
            state["status"] = "blocked"
            state["last_error"] = {
                "kind": "failure-limit",
                "message": (
                    f"连续 {consecutive_failures} 个账号操作失败，已自动暂停。"
                    "请检查失败原因后再继续。"
                ),
            }
            save_state(state_dir, state)
            print(f"\n{state['last_error']['message']}")
            print(f"剩余 {len(state['pending'])} 个保留在队列中。")
            failure_path = write_failure_csv(state_dir, state)
            if failure_path:
                print(f"失败清单：{failure_path}")
            print_summary(state, state_dir)
            print_resume_hint()
            return EXIT_PAUSED

    state["status"] = "done"
    state["last_error"] = None
    save_state(state_dir, state)
    stats = summarize_state(state)
    failure_path = write_failure_csv(state_dir, state)
    print(
        f"\n完成：成功 {stats['success']} 个，失败 {stats['failed']} 个，"
        f"待处理 {stats['remaining']} 个。"
    )
    print(f"状态文件：{state_path(state_dir, int(state['mid']))}")
    if failure_path:
        print(f"失败清单：{failure_path}")
    if stats["failed"] > 0:
        print("可先处理失败原因，然后运行同一命令并加 --retry-failed 重试失败项。")
        return EXIT_PARTIAL
    return EXIT_OK


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def positive_int(value: str) -> int:
    try:
        parsed = int(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("需要正整数") from exc
    if parsed <= 0:
        raise argparse.ArgumentTypeError("需要正整数")
    return parsed


def non_negative_int(value: str) -> int:
    try:
        parsed = int(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("需要非负整数") from exc
    if parsed < 0:
        raise argparse.ArgumentTypeError("需要非负整数")
    return parsed


def non_negative_float(value: str) -> float:
    try:
        parsed = float(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("需要非负数字") from exc
    if parsed < 0 or parsed != parsed:
        raise argparse.ArgumentTypeError("需要非负数字")
    return parsed


def positive_float(value: str) -> float:
    parsed = non_negative_float(value)
    if parsed <= 0:
        raise argparse.ArgumentTypeError("需要正数")
    return parsed


def build_parser() -> argparse.ArgumentParser:
    epilog = """\
示例：
  # 1) 只读预览（默认）：读取列表、导出备份、显示待取关名单，不做任何修改
  python3 bili_unfollow.py --cookie-file cookies.txt

  # 2) 确认后执行（默认每 3–3.8 秒 1 个，每 50 个休息 45 秒）
  python3 bili_unfollow.py --cookie-file cookies.txt --yes

  # 3) 遇到风控/中断后，重新运行同一命令即可续跑；加 --fresh 才会重新拉列表
  python3 bili_unfollow.py --cookie-file cookies.txt --yes

  # 4) 重试个别失败项（不影响队列中的其他待处理用户）
  python3 bili_unfollow.py --cookie-file cookies.txt --yes --retry-failed

Cookie 获取：
  登录 https://www.bilibili.com → F12 → Network → 刷新页面 → 点开任意
  api.bilibili.com 请求 → Request Headers → 复制整段 Cookie，保存到
  cookies.txt（原始 Cookie 头或 Netscape cookies.txt 均可）。
  也可以直接运行本脚本，在终端按提示粘贴 Cookie（输入不回显）。

安全说明：
  默认只读；仅 --yes 会调用取关接口。工具不会自动重试风控，也不会并发请求。
  遇到 -352 / HTTP 429 等会立即停止，进度保存在 --state-dir 下。
"""
    parser = argparse.ArgumentParser(
        prog="bili_unfollow.py",
        description=(
            "bili-unfollow v"
            + __version__
            + " · 哔哩哔哩关注列表清理工具（非官方）。先备份、再确认、限速逐个取关；"
            "支持风控硬停与断点续跑。"
        ),
        epilog=epilog,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--version", action="version", version=f"bili-unfollow {__version__}")
    source = parser.add_mutually_exclusive_group()
    source.add_argument(
        "--cookie",
        help="直接传入 Cookie 请求头（会进入 shell 历史，建议改用 --cookie-file 或在终端按提示粘贴）",
    )
    source.add_argument(
        "--cookie-file",
        help="Cookie 文件路径：原始 Cookie 请求头，或 Netscape 格式 cookies.txt；传 - 表示从标准输入读取",
    )
    parser.add_argument(
        "--state-dir",
        default=".bili-unfollow",
        help="任务状态、备份和失败清单的本地目录（默认：./.bili-unfollow）",
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--dry-run",
        action="store_true",
        help="只读预览：读取列表并导出备份，不取关（未指定 --yes 时的默认行为）",
    )
    mode.add_argument(
        "--yes",
        action="store_true",
        help="确认实际执行取关（请先看预览、核对账号和备份）",
    )
    parser.add_argument(
        "--fresh",
        action="store_true",
        help="忽略已保存的未完成任务，重新读取关注列表（已成功的取关不会恢复）",
    )
    parser.add_argument(
        "--retry-failed",
        action="store_true",
        help="把失败项重新放入队列（可单独使用，也可与 --fresh 同用）",
    )
    parser.add_argument(
        "--limit",
        type=positive_int,
        default=None,
        help="本次最多处理 N 个；剩余进度保留，下次继续",
    )
    parser.add_argument(
        "--delay",
        type=non_negative_float,
        default=DEFAULT_DELAY,
        help=f"每个取关之间的基础间隔秒数（默认 {DEFAULT_DELAY}，不建议低于 2 秒）",
    )
    parser.add_argument(
        "--jitter",
        type=non_negative_float,
        default=DEFAULT_JITTER,
        help=f"随机附加间隔上限秒数（默认 {DEFAULT_JITTER}，实际间隔为 delay ~ delay+jitter）",
    )
    parser.add_argument(
        "--break-every",
        type=non_negative_int,
        default=DEFAULT_BREAK_EVERY,
        help=f"每处理 N 个额外休息一次；0 表示关闭（默认 {DEFAULT_BREAK_EVERY}）",
    )
    parser.add_argument(
        "--break-seconds",
        type=non_negative_float,
        default=DEFAULT_BREAK_SECONDS,
        help=f"批次休息秒数（默认 {DEFAULT_BREAK_SECONDS}）",
    )
    parser.add_argument(
        "--page-delay",
        type=non_negative_float,
        default=DEFAULT_PAGE_DELAY,
        help=f"分页读取关注列表的间隔秒数（默认 {DEFAULT_PAGE_DELAY}）",
    )
    parser.add_argument(
        "--timeout",
        type=positive_float,
        default=DEFAULT_TIMEOUT,
        help=f"单次 HTTP 请求超时秒数（默认 {DEFAULT_TIMEOUT}）",
    )
    parser.add_argument(
        "--max-consecutive-failures",
        type=positive_int,
        default=DEFAULT_MAX_CONSECUTIVE_FAILURES,
        help=f"连续失败多少个后自动暂停（默认 {DEFAULT_MAX_CONSECUTIVE_FAILURES}）",
    )
    parser.add_argument(
        "--api-base",
        default=API_BASE,
        help="API 基地址（高级/测试用，默认 https://api.bilibili.com）",
    )
    return parser


def run(args: argparse.Namespace) -> int:
    state_dir = Path(args.state_dir).expanduser().resolve()
    print(f"bili-unfollow v{__version__} · B 站关注清理（非官方工具）")
    cookies = load_cookie_input(args)
    cookie_header = "; ".join(f"{key}={value}" for key, value in cookies.items())
    csrf = cookies["bili_jct"]
    client = BiliClient(args.api_base, cookie_header, timeout=args.timeout)

    nav = client.get_nav()
    mid = int(nav["mid"])
    uname = str(nav["uname"])
    print(f"账号：{uname}（UID {mid}）")
    print(f"状态目录：{state_dir}")

    state = load_state(state_dir, mid)
    retry_requested = bool(args.retry_failed)
    saved_usable = bool(
        state
        and (
            state["pending"]
            or (retry_requested and has_failed(state))
        )
    )
    if state is not None and args.fresh:
        if state["pending"] or has_failed(state):
            print("--fresh：将忽略已保存的未完成任务，重新读取关注列表（已成功的取关不会恢复）。")
        state = None
    elif state is not None and not saved_usable:
        state = None

    if state is None:
        print("正在读取关注列表…", flush=True)
        raw, _expected = fetch_followings_with_retry(
            client,
            mid,
            attempts=2,
            page_delay=args.page_delay,
        )
        if not raw:
            print("当前关注列表为空，无需取关。")
            return EXIT_OK
        json_path, csv_path = write_backups(state_dir, mid, uname, raw)
        print(f"已读取 {len(raw)} 个关注。")
        print(f"备份 JSON：{json_path}")
        print(f"备份 CSV ：{csv_path}")
        followers = []
        for item in raw:
            try:
                followers.append(slim_follower(item))
            except (KeyError, TypeError, ValueError) as exc:
                raise BiliError(
                    "关注列表中出现无效用户数据，已停止且未做任何修改。", kind="parse"
                ) from exc
        state = new_state(mid, uname, followers)
        save_state(state_dir, state)
    else:
        print("发现上次保存的任务状态，将在此基础上继续（加 --fresh 可重新读取列表）。")

    if retry_requested:
        requeued = requeue_failed(state)
        if requeued:
            state["status"] = "paused"
            save_state(state_dir, state)
            print(f"已将 {requeued} 个失败项重新加入队列。")

    if args.dry_run or not args.yes:
        print_preview(state)
        if state["pending"]:
            print(
                "DRY-RUN：未修改任何关注。确认账号、备份和名单后，加 --yes 执行取关。"
            )
        return EXIT_OK

    if not state["pending"]:
        print("没有待处理的关注。")
        print_summary(state, state_dir)
        return EXIT_PARTIAL if has_failed(state) else EXIT_OK

    stats = summarize_state(state)
    print(
        f"任务进度：已取关 {stats['success']}，失败 {stats['failed']}，"
        f"待处理 {stats['remaining']} / 共 {stats['total']}。"
    )
    if args.delay < 1.0:
        print(
            "提示：当前 --delay 小于 1 秒，仅建议用于测试；真实账号请使用默认或更保守的间隔。",
            file=sys.stderr,
        )
    print(
        f"开始取关：间隔 {args.delay:g}–{args.delay + args.jitter:g} 秒"
        + (
            f"，每 {args.break_every} 个休息 {args.break_seconds:g} 秒"
            if args.break_every > 0 and args.break_seconds > 0
            else ""
        )
        + "。按 Ctrl+C 可安全暂停并保存进度。"
    )

    try:
        return execute_state(args, state, client, state_dir, csrf)
    except KeyboardInterrupt:
        state["status"] = "paused"
        state["last_error"] = {"kind": "interrupted", "message": "用户按 Ctrl+C 暂停。"}
        save_state(state_dir, state, quiet=True)
        print("\n收到 Ctrl+C，已暂停并保存进度。剩余 " + str(len(state["pending"])) + " 个待处理。")
        print_resume_hint()
        return 130


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)
    try:
        return run(args)
    except BiliError as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return EXIT_FATAL
    except KeyboardInterrupt:
        print("\n已取消。", file=sys.stderr)
        return 130


if __name__ == "__main__":
    sys.exit(main())
