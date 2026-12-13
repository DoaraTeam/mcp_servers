import json
import os
import sys
import uuid
from typing import Any

_IPC_OUT = sys.__stdout__
_IPC_IN = sys.stdin


def _get_nonce() -> str:
    nonce = os.environ.get("PTC_IPC_NONCE", "").strip()
    if not nonce:
        raise RuntimeError(
            "IPC bridge chưa được bật cho lần chạy này (hãy truyền enableIpc=true khi gọi run_python)."
        )
    return nonce


def call_tool(tool: str, args: dict[str, Any] | None = None) -> Any:
    """Gọi 1 tool CHỈ ĐỌC (readOnlyHint=true) thông qua Host IPC Bridge trong chế độ --network=none."""
    nonce = _get_nonce()
    req_id = uuid.uuid4().hex[:12]
    payload = json.dumps({"id": req_id, "tool": tool, "args": args or {}}, ensure_ascii=False)
    _IPC_OUT.write(f"@PTC_REQ:{nonce}:{payload}\n")
    _IPC_OUT.flush()

    expected_prefix = f"@PTC_RES:{nonce}:"
    while True:
        line = _IPC_IN.readline()
        if not line:
            raise RuntimeError(f"IPC pipe đã đóng trước khi nhận phản hồi cho {tool}")
        if not line.startswith(expected_prefix):
            continue
        res = json.loads(line[len(expected_prefix):])
        if res.get("id") != req_id:
            continue
        if not res.get("ok"):
            raise RuntimeError(res.get("error") or f"IPC call {tool} thất bại")
        spilled = res.get("spilledToFile")
        if spilled:
            with open(spilled, "r", encoding="utf-8") as fh:
                raw_text = fh.read()
        else:
            raw_text = res.get("text", "")
        try:
            return json.loads(raw_text)
        except Exception:
            return raw_text


def sheets_get_structure(spreadsheet_id: str, sheet_name: str | None = None) -> dict[str, Any]:
    args: dict[str, Any] = {"spreadsheetId": spreadsheet_id}
    if sheet_name:
        args["sheetName"] = sheet_name
    return call_tool("google_sheets.get_sheet_structure", args)


def sheets_read_range(spreadsheet_id: str, a1_range: str) -> list[list[Any]]:
    return call_tool("google_sheets.read_sheet_values", {"spreadsheetId": spreadsheet_id, "range": a1_range})


def sql_read_query(query: str) -> Any:
    return call_tool("sql_server.execute_read_only_query", {"query": query})


def _resolve_turn_id(turn_id: str | None) -> str:
    resolved = (turn_id or os.environ.get("PTC_TURN_ID", "")).strip()
    if not resolved:
        raise ValueError("Thiếu turn_id (và biến môi trường PTC_TURN_ID không được thiết lập).")
    return resolved


def drive_list_files(query: str | None = None, max_results: int = 20) -> list[dict[str, Any]]:
    args: dict[str, Any] = {"maxResults": max_results}
    if query:
        args["query"] = query
    return call_tool("google_drive.list_drive_files", args)


def drive_download_to_turn(
    file_id: str,
    turn_id: str | None = None,
    filename: str | None = None,
) -> dict[str, Any]:
    args: dict[str, Any] = {"fileId": file_id, "turnId": _resolve_turn_id(turn_id)}
    if filename:
        args["filename"] = filename
    return call_tool("google_drive.download_drive_file_to_artifacts", args)


def gmail_list_emails(query: str | None = None, max_results: int = 10) -> list[dict[str, Any]]:
    args: dict[str, Any] = {"maxResults": max_results}
    if query:
        args["query"] = query
    return call_tool("google_mail.list_emails", args)


def gmail_read_email(message_id: str) -> str:
    return call_tool("google_mail.read_email", {"messageId": message_id})


def gmail_download_attachment_to_turn(
    message_id: str,
    attachment_id: str | None = None,
    turn_id: str | None = None,
    filename: str | None = None,
) -> dict[str, Any]:
    args: dict[str, Any] = {
        "messageId": message_id,
        "turnId": _resolve_turn_id(turn_id),
    }
    if attachment_id:
        args["attachmentId"] = attachment_id
    if filename:
        args["filename"] = filename
    return call_tool("google_mail.download_email_attachment_to_artifacts", args)
