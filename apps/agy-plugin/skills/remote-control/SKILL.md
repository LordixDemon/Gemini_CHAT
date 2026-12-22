---
name: remote-control
description: Opens and manages Antigravity Remote Control (QR code pairing, 6-digit PIN, LAN and Cloudflare Edge mobile sessions, remote PreToolUse approvals, and LAN Peer Federation to view and control chats on another machine on the local network as if they were local). Activate when the user asks for remote control, mobile app pairing, QR code, `/rc`, or controlling/reading chats on another PC over LAN.
---

# Antigravity Remote Control (`/remote-control`)

When the user asks to pair a phone, open Remote Control, inspect connected mobile devices, configure Cloudflare Edge, OR control chats on another machine over LAN:

1. Check `~/.gemini/antigravity-remote/bridge-runtime.json` to see if the local Bridge is already running (if not, the `antigravity-remote/control-pane` sidecar or MCP server starts it automatically).
2. Surface the sidecar UI pill so the user can view the live QR code, pair LAN peers, or use the built-in **Remote Chat Cockpit** directly in the auxiliary pane:
   `[Remote Control](sidecar://antigravity-remote/control-pane/)`
3. When the user wants **you (the agent)** to interact directly with another machine's chats on the local network, use the bundled `antigravity-remote-lan` MCP server tools:
   - `lan_discover_machines` / `lan_pair_machine` / `lan_remove_machine` — discover & pair LAN peers by 6-digit PIN or QR URL.
   - `remote_list_sessions` / `remote_get_session` / `remote_read_artifact` — inspect remote chats, markdown artifacts, and visually view images from remote sessions.
   - `remote_send_message` / `remote_new_chat` / `remote_stop_session` / `remote_set_model` — drive remote chats seamlessly as if they were local.
   - `remote_approvals_and_questions` / `remote_workspace_and_terminal` — approve remote PreToolUse requests, answer remote `ask_question` prompts, inspect Git diffs, and run commands.
4. Remind the user that paired LAN peer chats also appear transparently in the **Antigravity Remote Flutter App**, **Web PWA**, and over **Cloudflare Edge**.

