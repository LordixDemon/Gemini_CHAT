#!/usr/bin/env node
/**
 * Antigravity Remote LAN MCP Server (JSON-RPC 2.0 over stdio, zero external deps).
 * Lets the Antigravity agent discover and pair with other Antigravity machines on the LAN
 * and control any remote chat (read steps/images/artifacts, send prompts, start Turbo chats,
 * switch models, stop, approve PreToolUse gates, answer questions, inspect Git & run commands)
 * exactly as if that chat were running locally on this machine.
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const bundledBridge = join(__dirname, '..', 'sidecars', 'control-pane', 'bridge-bundle.mjs');
const devBridge = join(__dirname, '..', '..', '..', 'packages', 'bridge-core', 'src', 'index.mjs');

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = {
  name: 'antigravity-remote-lan',
  version: '1.0.0',
};

export const MCP_TOOLS = [
  {
    name: 'lan_discover_machines',
    description:
      'Scan the local network (UDP beacon) for other Antigravity machines and list all currently paired LAN peer machines with their live online status, workspaces, models, and session counts.',
    inputSchema: {
      type: 'object',
      properties: {
        timeoutMs: {
          type: 'number',
          description: 'Discovery scan timeout in milliseconds (default 1100).',
        },
      },
    },
  },
  {
    name: 'lan_pair_machine',
    description:
      'Securely pair this machine with another Antigravity machine on the local network using either a 6-digit PIN + LAN URL (e.g. http://192.168.1.50:7443) or a copied QR pairing URL/JSON.',
    inputSchema: {
      type: 'object',
      properties: {
        lanUrl: {
          type: 'string',
          description: 'LAN address of the remote machine (e.g. http://192.168.1.50:7443).',
        },
        pin: {
          type: 'string',
          description: 'One-time 6-digit PIN shown in Remote Control on the remote machine.',
        },
        pairingInput: {
          type: 'string',
          description: 'Optional full QR pairing URL or JSON copied from the remote machine.',
        },
        deviceToken: {
          type: 'string',
          description: 'Optional existing device token if already paired.',
        },
      },
    },
  },
  {
    name: 'lan_remove_machine',
    description: 'Disconnect and remove a paired LAN peer machine by peerId.',
    inputSchema: {
      type: 'object',
      required: ['peerId'],
      properties: {
        peerId: { type: 'string', description: 'The peerId (machineId) of the LAN peer to remove.' },
      },
    },
  },
  {
    name: 'remote_list_sessions',
    description:
      'List Antigravity chat sessions across this machine and all connected LAN peer machines. Remote sessions carry virtual IDs `peer:<peerId>:<convId>` and `hostName` so every other remote_* tool works transparently.',
    inputSchema: {
      type: 'object',
      properties: {
        peerId: {
          type: 'string',
          description: 'Optional peerId or hostName filter (or "local" for this machine only).',
        },
        limit: {
          type: 'number',
          description: 'Maximum number of sessions to return (default 40).',
        },
      },
    },
  },
  {
    name: 'remote_get_session',
    description:
      'Read full transcript steps (prompts, replies, thinking, tool calls, generated images/media), artifacts list, and subagents of any local or LAN remote chat.',
    inputSchema: {
      type: 'object',
      required: ['conversationId'],
      properties: {
        conversationId: {
          type: 'string',
          description: 'Conversation ID (local UUID or federated `peer:<peerId>:<uuid>`).',
        },
        maxSteps: {
          type: 'number',
          description: 'Maximum number of recent visible steps to return (default 100).',
        },
      },
    },
  },
  {
    name: 'remote_send_message',
    description:
      'Send a prompt/instruction into an existing local or LAN remote Antigravity chat, as if typed directly on that machine.',
    inputSchema: {
      type: 'object',
      required: ['conversationId', 'prompt'],
      properties: {
        conversationId: {
          type: 'string',
          description: 'Target conversation ID (local UUID or federated `peer:<peerId>:<uuid>`).',
        },
        prompt: {
          type: 'string',
          description: 'Prompt text to send to the chat.',
        },
        workspace: {
          type: 'string',
          description: 'Optional workspace path override on the target machine.',
        },
      },
    },
  },
  {
    name: 'remote_new_chat',
    description:
      'Start a brand new Antigravity chat (in Turbo mode by default) on a connected LAN machine or locally.',
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      properties: {
        prompt: {
          type: 'string',
          description: 'Initial prompt for the new chat.',
        },
        peerId: {
          type: 'string',
          description: 'Target LAN machine peerId (omit to create on this machine).',
        },
        workspace: {
          type: 'string',
          description: 'Optional target workspace path on that machine.',
        },
        model: {
          type: 'string',
          description: 'Optional model ID to use.',
        },
        turbo: {
          type: 'boolean',
          description: 'Auto-approve tools in this new chat (default true).',
        },
      },
    },
  },
  {
    name: 'remote_stop_session',
    description: 'Stop an active generation, command, or pending approval on a local or LAN remote chat.',
    inputSchema: {
      type: 'object',
      required: ['conversationId'],
      properties: {
        conversationId: {
          type: 'string',
          description: 'Conversation ID (local UUID or federated `peer:<peerId>:<uuid>`).',
        },
      },
    },
  },
  {
    name: 'remote_set_model',
    description:
      'List available models on a machine or switch the active model / reasoning tier for a local or LAN remote chat.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'set'],
          description: '"list" to fetch available models, "set" to switch model (default "set" if model is provided).',
        },
        peerId: {
          type: 'string',
          description: 'Optional LAN peerId when listing models.',
        },
        conversationId: {
          type: 'string',
          description: 'Target conversation ID (local or `peer:<peerId>:<uuid>`) when switching model.',
        },
        model: {
          type: 'string',
          description: 'Model ID to select.',
        },
      },
    },
  },
  {
    name: 'remote_read_artifact',
    description:
      'Read a Markdown artifact (e.g. implementation_plan.md, walkthrough.md) OR inspect an image file from a local or LAN remote chat. Images are returned as native MCP image blocks so you can visually view them.',
    inputSchema: {
      type: 'object',
      required: ['conversationId', 'fileNameOrPath'],
      properties: {
        conversationId: {
          type: 'string',
          description: 'Conversation ID (local UUID or `peer:<peerId>:<uuid>`).',
        },
        fileNameOrPath: {
          type: 'string',
          description: 'Artifact file name (e.g. walkthrough.md, preview.png) or full image path.',
        },
      },
    },
  },
  {
    name: 'remote_approvals_and_questions',
    description:
      'Inspect pending PreToolUse approvals & agent questions across local and LAN machines, approve/deny tool calls, or submit answers to interactive ask_question prompts.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'approve', 'approve_session', 'deny', 'answer_question', 'forward_question'],
          description: 'Action to perform.',
        },
        id: {
          type: 'string',
          description: 'Approval or question ID (supports federated `peer:<peerId>:<id>`).',
        },
        reason: {
          type: 'string',
          description: 'Optional reason when denying an approval.',
        },
        answers: {
          type: 'array',
          items: { type: 'string' },
          description: 'Selected answers array when action is "answer_question".',
        },
        formattedText: {
          type: 'string',
          description: 'Optional formatted answer text when action is "answer_question".',
        },
      },
    },
  },
  {
    name: 'remote_workspace_and_terminal',
    description:
      'Inspect workspaces, Git status, Git file diff, search workspace files, or execute a terminal command on a connected LAN machine (or locally).',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['workspaces', 'git_status', 'git_diff', 'search_files', 'exec'],
          description: 'Workspace or terminal action.',
        },
        peerId: {
          type: 'string',
          description: 'Target LAN peerId (optional if conversationId is federated; omit for local machine).',
        },
        conversationId: {
          type: 'string',
          description: 'Optional federated conversationId to infer target peerId automatically.',
        },
        workspace: { type: 'string', description: 'Optional workspace path on the target machine.' },
        path: { type: 'string', description: 'Relative file path (for git_diff).' },
        query: { type: 'string', description: 'Search query (for search_files).' },
        command: { type: 'string', description: 'Shell command to execute (for exec).' },
      },
    },
  },
  {
    name: 'remote_read_file',
    description:
      'Read a text file (with line windowing and sensitive-file protection) on a specified LAN peer machine or explicitly "local".',
    inputSchema: {
      type: 'object',
      required: ['peer', 'path'],
      properties: {
        peer: {
          type: 'string',
          description: 'Target LAN machine name or peerId (or "local" for this machine).',
        },
        peerId: {
          type: 'string',
          description: 'Optional alias for target LAN peerId.',
        },
        path: {
          type: 'string',
          description: 'File path relative to workspace or absolute path inside an authorized workspace.',
        },
        workspace: {
          type: 'string',
          description: 'Optional workspace path override on the target machine.',
        },
        startLine: {
          type: 'number',
          description: '1-based start line (default 1).',
        },
        endLine: {
          type: 'number',
          description: '1-based end line inclusive (0 or omitted for default window of 400 lines, max 1000).',
        },
      },
    },
  },
  {
    name: 'remote_search_files',
    description:
      'Search files and directories inside a workspace on a specified LAN peer machine or explicitly "local".',
    inputSchema: {
      type: 'object',
      required: ['peer', 'query'],
      properties: {
        peer: {
          type: 'string',
          description: 'Target LAN machine name or peerId (or "local" for this machine).',
        },
        peerId: {
          type: 'string',
          description: 'Optional alias for target LAN peerId.',
        },
        query: {
          type: 'string',
          description: 'Substring search query for file or directory names.',
        },
        workspace: {
          type: 'string',
          description: 'Optional workspace path override on the target machine.',
        },
        limit: {
          type: 'number',
          description: 'Maximum results to return (default 25, max 50).',
        },
      },
    },
  },
  {
    name: 'remote_git_status_diff',
    description:
      'Inspect Git status, a single file diff, or the full workspace unified Git diff patch on a specified LAN peer machine or explicitly "local".',
    inputSchema: {
      type: 'object',
      required: ['peer', 'mode'],
      properties: {
        peer: {
          type: 'string',
          description: 'Target LAN machine name or peerId (or "local" for this machine).',
        },
        peerId: {
          type: 'string',
          description: 'Optional alias for target LAN peerId.',
        },
        mode: {
          type: 'string',
          enum: ['status', 'diff', 'patch'],
          description: '"status" for branch/file list, "diff" for a single file diff, "patch" for full git diff HEAD patch.',
        },
        filePath: {
          type: 'string',
          description: 'Relative file path when mode is "diff".',
        },
        workspace: {
          type: 'string',
          description: 'Optional workspace path override on the target machine.',
        },
      },
    },
  },
  {
    name: 'remote_exec',
    description:
      'Execute a shell command with bounded timeout on a specified LAN peer machine or explicitly "local".',
    inputSchema: {
      type: 'object',
      required: ['peer', 'command'],
      properties: {
        peer: {
          type: 'string',
          description: 'Target LAN machine name or peerId (or "local" for this machine).',
        },
        peerId: {
          type: 'string',
          description: 'Optional alias for target LAN peerId.',
        },
        command: {
          type: 'string',
          description: 'Shell command to execute.',
        },
        workspace: {
          type: 'string',
          description: 'Optional workspace path override on the target machine.',
        },
        timeoutMs: {
          type: 'number',
          description: 'Command timeout in milliseconds (1000..60000, default 25000).',
        },
      },
    },
  },
  {
    name: 'remote_handoff_session',
    description:
      'Hand off a session context (summary brief, optional Markdown artifacts, Git patch, and images) to a new Turbo chat on another LAN machine or locally.',
    inputSchema: {
      type: 'object',
      required: ['sourceConversationId'],
      properties: {
        sourceConversationId: {
          type: 'string',
          description: 'Source conversation ID (local UUID or federated `peer:<peerId>:<uuid>`).',
        },
        targetPeer: {
          type: 'string',
          description: 'Optional target LAN machine name or peerId (omit or "local" for this machine).',
        },
        targetPeerId: {
          type: 'string',
          description: 'Optional alias for target LAN peerId.',
        },
        targetWorkspace: {
          type: 'string',
          description: 'Optional workspace path on the target machine.',
        },
        includeSummary: {
          type: 'boolean',
          description: 'Include structured transcript handoff summary (default true).',
        },
        artifactFileNames: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of Markdown artifact file names to transfer (max 10).',
        },
        includeGitPatch: {
          type: 'boolean',
          description: 'Attach full workspace git diff as handoff_changes.patch (default false).',
        },
        imagePaths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of image paths to transfer (max 5).',
        },
        extraPrompt: {
          type: 'string',
          description: 'Optional follow-up instruction appended to the handoff prompt.',
        },
        model: {
          type: 'string',
          description: 'Optional model ID for the target chat.',
        },
        turbo: {
          type: 'boolean',
          description: 'Start the target chat in Turbo auto-approve mode (default true).',
        },
      },
    },
  },
];

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|heic|heif|svg)(?:[?#].*)?$/i;

function textResult(data, isError = false) {
  return {
    isError,
    content: [
      {
        type: 'text',
        text: typeof data === 'string' ? data : JSON.stringify(data, null, 2),
      },
    ],
  };
}

/**
 * Fail-closed LAN peer resolver: matches exact `peerId` or case-insensitive `machineName`.
 * Never falls back silently to local host when a non-empty unknown peer is supplied.
 */
export async function resolvePeerTarget(client, peerOrPeerId) {
  const raw = String(peerOrPeerId ?? '').trim();
  if (!raw || raw.toLowerCase() === 'local') {
    return { ok: true, peerId: '' };
  }
  let peers = [];
  if (typeof client?.listPeers === 'function') {
    const res = await client.listPeers();
    peers = Array.isArray(res?.peers) ? res.peers : Array.isArray(res) ? res : [];
  } else {
    const res = await client.callRpc('peers.list', {});
    peers = Array.isArray(res?.payload?.peers) ? res.payload.peers : [];
  }
  const exact = peers.find((p) => String(p?.peerId || '') === raw);
  if (exact) return { ok: true, peerId: exact.peerId, peer: exact };
  const lower = raw.toLowerCase();
  const byName = peers.find((p) => String(p?.machineName || '').trim().toLowerCase() === lower);
  if (byName) return { ok: true, peerId: byName.peerId, peer: byName };
  return { ok: false, error: `Unknown LAN peer "${raw}"` };
}

/**
 * Creates a testable MCP JSON-RPC 2.0 request handler backed by `getClient()`.
 * @param {() => Promise<import('../../../packages/bridge-core/src/index.mjs').BridgeIpcClient>} getClient
 */
export function createMcpServerHandler(getClient) {
  async function handleToolCall(name, args = {}) {
    const client = await getClient();

    switch (name) {
      case 'lan_discover_machines': {
        const res = await client.discoverPeers({ timeoutMs: args.timeoutMs || 1100 });
        return textResult(res);
      }

      case 'lan_pair_machine': {
        const res = await client.pairPeer({
          lanUrl: args.lanUrl || '',
          pin: args.pin || '',
          pairingInput: args.pairingInput || '',
          deviceToken: args.deviceToken || '',
        });
        return textResult(
          { ok: Boolean(res.ok), peer: res.peer || null, error: res.error || undefined, peers: res.peers || [] },
          !res.ok,
        );
      }

      case 'lan_remove_machine': {
        const res = await client.removePeer(args.peerId);
        return textResult({ ok: Boolean(res.ok), peers: res.peers || [] }, !res.ok);
      }

      case 'remote_list_sessions': {
        const res = await client.callRpc('sessions.list', {});
        let sessions = res.payload?.sessions || [];
        const filter = String(args.peerId || '').trim().toLowerCase();
        if (filter === 'local') {
          sessions = sessions.filter((s) => !s.isRemotePeer);
        } else if (filter) {
          sessions = sessions.filter(
            (s) =>
              String(s.hostId || '').toLowerCase() === filter ||
              String(s.hostName || '').toLowerCase().includes(filter),
          );
        }
        const limit = Math.max(1, Math.min(200, Number(args.limit) || 40));
        return textResult({
          count: sessions.slice(0, limit).length,
          sessions: sessions.slice(0, limit).map((s) => ({
            conversationId: s.id,
            hostName: s.isRemotePeer ? s.hostName : 'local',
            hostId: s.hostId || 'local',
            isRemotePeer: Boolean(s.isRemotePeer),
            title: s.title,
            status: s.status,
            model: s.model || '',
            workspaceName: s.workspaceName || '',
            workspaceHint: s.workspaceHint || '',
            lastActivity: s.lastActivity || '',
            artifactCount: s.artifactCount || 0,
            updatedAt: s.updatedAt || '',
          })),
        });
      }

      case 'remote_get_session': {
        const res = await client.callRpc('session.detail', {
          conversationId: args.conversationId,
          maxSteps: Number(args.maxSteps) || 100,
        });
        if (!res.ok) return textResult(res.payload || { error: 'Failed to load session' }, true);
        return textResult(res.payload?.detail || null);
      }

      case 'remote_send_message': {
        const res = await client.callRpc(
          'chat.send',
          {
            conversationId: args.conversationId,
            prompt: args.prompt,
            ...(args.workspace ? { workspace: args.workspace } : {}),
          },
          'Antigravity MCP Agent',
        );
        return textResult(res.payload || res, !res.ok);
      }

      case 'remote_new_chat': {
        const res = await client.callRpc(
          'chat.new',
          {
            prompt: args.prompt,
            ...(args.peerId ? { peerId: args.peerId } : {}),
            ...(args.workspace ? { workspace: args.workspace } : {}),
            ...(args.model ? { model: args.model } : {}),
            turbo: args.turbo !== false,
          },
          'Antigravity MCP Agent',
        );
        return textResult(res.payload || res, !res.ok);
      }

      case 'remote_stop_session': {
        const res = await client.callRpc(
          'chat.stop',
          { conversationId: args.conversationId },
          'Antigravity MCP Agent',
        );
        return textResult(res.payload || res, !res.ok);
      }

      case 'remote_set_model': {
        const action = args.action || (args.model ? 'set' : 'list');
        if (action === 'list') {
          const res = await client.callRpc('models.list', {
            ...(args.peerId ? { peerId: args.peerId } : {}),
            ...(args.conversationId ? { conversationId: args.conversationId } : {}),
          });
          return textResult(res.payload || res, !res.ok);
        }
        const res = await client.callRpc('session.set_model', {
          ...(args.peerId ? { peerId: args.peerId } : {}),
          conversationId: args.conversationId || '',
          model: args.model || '',
        });
        return textResult(res.payload || res, !res.ok);
      }

      case 'remote_read_artifact': {
        const target = String(args.fileNameOrPath || '').trim();
        if (IMAGE_EXT_RE.test(target)) {
          const img = await client.fetchImage({
            path: target,
            conversationId: args.conversationId || '',
          });
          if (!img.ok) {
            return textResult({ ok: false, error: img.error || 'Image unavailable' }, true);
          }
          if (img.mimeType === 'image/svg+xml') {
            return textResult(img.buffer.toString('utf-8'));
          }
          return {
            isError: false,
            content: [
              {
                type: 'text',
                text: `Loaded image ${target} (${img.mimeType}, ${img.buffer.length} bytes)`,
              },
              {
                type: 'image',
                data: img.buffer.toString('base64'),
                mimeType: img.mimeType,
              },
            ],
          };
        }
        const res = await client.callRpc('session.artifact', {
          conversationId: args.conversationId,
          fileName: target,
        });
        if (!res.ok || !res.payload?.artifact) {
          return textResult({ ok: false, error: 'Artifact not found or unreadable' }, true);
        }
        return textResult(res.payload.artifact.content || '');
      }

      case 'remote_approvals_and_questions': {
        const act = args.action;
        if (act === 'list') {
          const status = await client.getControlStatus();
          return textResult({
            pendingApprovals: status.pendingApprovals || [],
            pendingQuestions: status.pendingQuestions || [],
          });
        }
        if (act === 'approve' || act === 'approve_session' || act === 'deny') {
          const decision = act === 'approve' ? 'allow' : act === 'approve_session' ? 'allow_session' : 'deny';
          const res = await client.callRpc(
            'approval.decide',
            { id: args.id, decision, ...(args.reason ? { reason: args.reason } : {}) },
            'Antigravity MCP Agent',
          );
          return textResult(res.payload || res, !res.ok);
        }
        if (act === 'answer_question') {
          const res = await client.callRpc(
            'question.answer',
            {
              id: args.id,
              answers: Array.isArray(args.answers) ? args.answers : [],
              ...(args.formattedText ? { formattedText: args.formattedText } : {}),
            },
            'Antigravity MCP Agent',
          );
          return textResult(res.payload || res, !res.ok);
        }
        if (act === 'forward_question') {
          const res = await client.callRpc(
            'question.forward_desktop',
            { id: args.id },
            'Antigravity MCP Agent',
          );
          return textResult(res.payload || res, !res.ok);
        }
        return textResult({ error: `Unknown action: ${act}` }, true);
      }

      case 'remote_workspace_and_terminal': {
        const target = {
          ...(args.peerId ? { peerId: args.peerId } : {}),
          ...(args.conversationId ? { conversationId: args.conversationId } : {}),
          ...(args.workspace ? { workspace: args.workspace } : {}),
        };
        let res;
        if (args.action === 'workspaces') {
          res = await client.callRpc('workspaces.list', target);
        } else if (args.action === 'git_status') {
          res = await client.callRpc('workspace.status', target);
        } else if (args.action === 'git_diff') {
          res = await client.callRpc('workspace.diff', { ...target, path: args.path || '' });
        } else if (args.action === 'search_files') {
          res = await client.callRpc('workspace.search_files', { ...target, query: args.query || '' });
        } else if (args.action === 'exec') {
          res = await client.callRpc('terminal.exec', { ...target, command: args.command || '' });
        } else {
          return textResult({ error: `Unknown action: ${args.action}` }, true);
        }
        return textResult(res.payload || res, !res.ok);
      }

      case 'remote_read_file': {
        const rawPeer = String(args.peer ?? args.peerId ?? '').trim();
        if (!rawPeer) {
          return textResult(
            { ok: false, error: 'Target "peer" (machine name, peerId, or "local") is required' },
            true,
          );
        }
        const resolved = await resolvePeerTarget(client, rawPeer);
        if (!resolved.ok) return textResult({ ok: false, error: resolved.error }, true);
        const res = await client.callRpc(
          'workspace.read_file',
          {
            ...(resolved.peerId ? { peerId: resolved.peerId } : {}),
            path: args.path || '',
            ...(args.workspace ? { workspace: args.workspace } : {}),
            ...(args.startLine !== undefined ? { startLine: args.startLine } : {}),
            ...(args.endLine !== undefined ? { endLine: args.endLine } : {}),
          },
          'Antigravity MCP Agent',
        );
        return textResult(res.payload || res, !res.ok || res.payload?.ok === false);
      }

      case 'remote_search_files': {
        const rawPeer = String(args.peer ?? args.peerId ?? '').trim();
        if (!rawPeer) {
          return textResult(
            { ok: false, error: 'Target "peer" (machine name, peerId, or "local") is required' },
            true,
          );
        }
        const resolved = await resolvePeerTarget(client, rawPeer);
        if (!resolved.ok) return textResult({ ok: false, error: resolved.error }, true);
        const res = await client.callRpc(
          'workspace.search_files',
          {
            ...(resolved.peerId ? { peerId: resolved.peerId } : {}),
            query: args.query || '',
            ...(args.workspace ? { workspace: args.workspace } : {}),
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
          },
          'Antigravity MCP Agent',
        );
        return textResult(res.payload || res, !res.ok);
      }

      case 'remote_git_status_diff': {
        const rawPeer = String(args.peer ?? args.peerId ?? '').trim();
        if (!rawPeer) {
          return textResult(
            { ok: false, error: 'Target "peer" (machine name, peerId, or "local") is required' },
            true,
          );
        }
        const resolved = await resolvePeerTarget(client, rawPeer);
        if (!resolved.ok) return textResult({ ok: false, error: resolved.error }, true);
        const target = {
          ...(resolved.peerId ? { peerId: resolved.peerId } : {}),
          ...(args.workspace ? { workspace: args.workspace } : {}),
        };
        const mode = String(args.mode || '').trim();
        let res;
        if (mode === 'status') {
          res = await client.callRpc('workspace.status', target, 'Antigravity MCP Agent');
        } else if (mode === 'diff') {
          res = await client.callRpc(
            'workspace.diff',
            { ...target, path: args.filePath || '' },
            'Antigravity MCP Agent',
          );
        } else if (mode === 'patch') {
          res = await client.callRpc('workspace.patch', target, 'Antigravity MCP Agent');
        } else {
          return textResult({ ok: false, error: `Unknown mode: ${mode}` }, true);
        }
        return textResult(res.payload || res, !res.ok || res.payload?.ok === false);
      }

      case 'remote_exec': {
        const rawPeer = String(args.peer ?? args.peerId ?? '').trim();
        if (!rawPeer) {
          return textResult(
            { ok: false, error: 'Target "peer" (machine name, peerId, or "local") is required' },
            true,
          );
        }
        const resolved = await resolvePeerTarget(client, rawPeer);
        if (!resolved.ok) return textResult({ ok: false, error: resolved.error }, true);
        const res = await client.callRpc(
          'terminal.exec',
          {
            ...(resolved.peerId ? { peerId: resolved.peerId } : {}),
            command: args.command || '',
            ...(args.workspace ? { workspace: args.workspace } : {}),
            ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
          },
          'Antigravity MCP Agent',
        );
        return textResult(res.payload || res, !res.ok);
      }

      case 'remote_handoff_session': {
        const rawTarget = String(args.targetPeer ?? args.targetPeerId ?? '').trim();
        let targetPeerId = '';
        if (rawTarget) {
          const resolved = await resolvePeerTarget(client, rawTarget);
          if (!resolved.ok) return textResult({ ok: false, error: resolved.error }, true);
          targetPeerId = resolved.peerId;
        }
        const res = await client.callRpc(
          'session.handoff',
          {
            sourceConversationId: args.sourceConversationId || '',
            targetPeerId,
            ...(args.targetWorkspace ? { targetWorkspace: args.targetWorkspace } : {}),
            ...(args.includeSummary !== undefined ? { includeSummary: Boolean(args.includeSummary) } : {}),
            ...(Array.isArray(args.artifactFileNames) ? { artifactFileNames: args.artifactFileNames } : {}),
            ...(args.includeGitPatch !== undefined ? { includeGitPatch: Boolean(args.includeGitPatch) } : {}),
            ...(Array.isArray(args.imagePaths) ? { imagePaths: args.imagePaths } : {}),
            ...(args.extraPrompt ? { extraPrompt: args.extraPrompt } : {}),
            ...(args.model ? { model: args.model } : {}),
            turbo: args.turbo !== false,
          },
          'Antigravity MCP Agent',
        );
        return textResult(res.payload || res, !res.ok || res.payload?.ok === false);
      }

      default:
        return textResult({ error: `Unknown tool: ${name}` }, true);
    }
  }

  return async function handleJsonRpc(req) {
    if (!req || typeof req !== 'object') return null;
    const { id, method, params } = req;

    // Notifications (no id) require no response
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null;
    }

    try {
      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        };
      }
      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }
      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
      }
      if (method === 'tools/call') {
        const result = await handleToolCall(params?.name, params?.arguments || {});
        return { jsonrpc: '2.0', id, result };
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: err?.message || String(err) },
      };
    }
  };
}

async function runStdioServer() {
  const bridgeModulePath = existsSync(bundledBridge) ? bundledBridge : devBridge;
  const { startOrAttachBridge } = await import(pathToFileURL(bridgeModulePath).href);

  let cachedHandle = null;
  const getClient = async () => {
    if (cachedHandle) {
      try {
        await cachedHandle.client.getControlStatus();
        return cachedHandle.client;
      } catch {
        cachedHandle = null;
      }
    }
    cachedHandle = await startOrAttachBridge({
      ...(process.env.ANTIGRAVITY_REMOTE_STATE_DIR
        ? { stateDir: process.env.ANTIGRAVITY_REMOTE_STATE_DIR }
        : {}),
    });
    return cachedHandle.client;
  };

  const handleJsonRpc = createMcpServerHandler(getClient);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('{')) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    void handleJsonRpc(parsed).then((resp) => {
      if (resp && resp.id !== undefined) {
        process.stdout.write(`${JSON.stringify(resp)}\n`);
      }
    });
  });

  rl.on('close', async () => {
    try {
      await cachedHandle?.server?.stop?.();
    } catch {}
    process.exit(0);
  });
}

const isMain =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  void runStdioServer();
}
