import { RequestError } from '@agentclientprotocol/sdk';
import type {
  ContentBlock,
  PermissionOption,
  PermissionOptionKind,
  SessionUpdate,
  ToolCallContent,
  ToolKind,
} from '@agentclientprotocol/sdk';
import {
  IMAGE_MEDIA_TYPES,
  type ApprovalScope,
  type ImageMediaType,
  type SessionHostApproval,
  type SessionMcpServer,
  type SessionEvent,
  type ToolResult,
} from '@unagent/contracts';

export interface AcpImageInput {
  mediaType: ImageMediaType;
  data: string;
  name?: string;
}

export interface AcpPromptInput {
  text: string;
  images: AcpImageInput[];
}

function invalidParams(message: string): never {
  throw RequestError.invalidParams(undefined, message);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const requireString = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || value === '') invalidParams('"' + field + '" must be a non-empty string');
  return value;
};

const stringArray = (value: unknown, field: string): string[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    invalidParams('"' + field + '" must be an array of strings');
  }
  return value as string[];
};

const envRecord = (value: unknown, field: string): Record<string, string> => {
  if (value === undefined) return {};
  if (!Array.isArray(value)) invalidParams('"' + field + '" must be an array of {name,value}');
  const result: Record<string, string> = {};
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.name !== 'string' || entry.name === '' || typeof entry.value !== 'string') {
      invalidParams('each "' + field + '" entry must have string name and value');
    }
    result[entry.name] = entry.value;
  }
  return result;
};

const headersRecord = (value: unknown, field: string): Record<string, string> => envRecord(value, field);

/** Converts ACP array-form MCP environment/header maps to unAgent records. */
export const mcpServersFromAcp = (value: unknown): SessionMcpServer[] => {
  if (!Array.isArray(value)) invalidParams('"mcpServers" must be an array');
  return value.map((entry, index): SessionMcpServer => {
    if (!isRecord(entry)) invalidParams('mcpServers[' + index + '] must be an object');
    const name = requireString(entry.name, 'mcpServers[' + index + '].name');
    const type = entry.type === undefined
      ? (typeof entry.command === 'string' ? 'stdio' : typeof entry.url === 'string' ? 'http' : undefined)
      : entry.type;
    if (type === 'stdio' || (type === undefined && typeof entry.command === 'string')) {
      return {
        name,
        config: {
          type: 'stdio',
          command: requireString(entry.command, 'mcpServers[' + index + '].command'),
          args: stringArray(entry.args, 'mcpServers[' + index + '].args'),
          env: envRecord(entry.env, 'mcpServers[' + index + '].env'),
        },
      };
    }
    if (type === 'http') {
      return {
        name,
        config: {
          type: 'http',
          url: requireString(entry.url, 'mcpServers[' + index + '].url'),
          headers: headersRecord(entry.headers, 'mcpServers[' + index + '].headers'),
        },
      };
    }
    if (type === 'sse') {
      invalidParams('unAgent supports stdio and Streamable HTTP MCP servers, not SSE');
    }
    invalidParams('mcpServers[' + index + '].type must be "stdio" or "http"');
  });
};

const approvalMode = (value: unknown): SessionHostApproval['mode'] => {
  if (value === 'ask' || value === 'read-only' || value === 'allow-all') return value;
  invalidParams('approval.mode must be ask, read-only or allow-all');
};

const optionalStringList = (value: unknown, field: string): string[] | undefined => {
  if (value === undefined) return undefined;
  return stringArray(value, field);
};

/**
 * ACP stable session/new has no approval field. Accept the unAgent extension
 * under _meta.approval (and a defensive top-level value for raw clients).
 */
export const approvalFromAcp = (value: unknown): SessionHostApproval | undefined => {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) invalidParams('"approval" must be an object');
  const mode = approvalMode(value.mode);
  const allowTools = optionalStringList(value.allowTools, 'approval.allowTools');
  const denyTools = optionalStringList(value.denyTools, 'approval.denyTools');
  const sandbox = value.sandbox;
  const fsScope = value.fsScope;
  if (sandbox !== undefined && sandbox !== 'on' && sandbox !== 'off') invalidParams('approval.sandbox must be on or off');
  if (fsScope !== undefined && fsScope !== 'workspace' && fsScope !== 'full') invalidParams('approval.fsScope must be workspace or full');
  return {
    mode,
    ...(allowTools === undefined ? {} : { allowTools }),
    ...(denyTools === undefined ? {} : { denyTools }),
    ...(sandbox === undefined ? {} : { sandbox }),
    ...(fsScope === undefined ? {} : { fsScope }),
  };
};

export const readApprovalMeta = (meta: unknown): SessionHostApproval | undefined => {
  if (!isRecord(meta)) return undefined;
  return approvalFromAcp(meta.approval ?? meta.unagentApproval);
};

const isImageMediaType = (value: unknown): value is ImageMediaType =>
  typeof value === 'string' && (IMAGE_MEDIA_TYPES as readonly string[]).includes(value);

const appendContentBlock = (
  blockValue: unknown,
  textParts: string[],
  images: AcpImageInput[],
): void => {
  if (!isRecord(blockValue)) invalidParams('each prompt content block must be an object');
  const block = blockValue as ContentBlock;
  if (block.type === 'text') {
    textParts.push(block.text);
    return;
  }
  if (block.type === 'image') {
    const mimeType = block.mimeType as string;
    if (!isImageMediaType(mimeType)) invalidParams('unsupported image media type ' + mimeType);
    if (typeof block.data !== 'string' || block.data === '') invalidParams('image content requires base64 data');
    images.push({
      mediaType: mimeType,
      data: block.data,
      ...(typeof block.uri === 'string' && block.uri !== '' ? { name: block.uri } : {}),
    });
    return;
  }
  if (block.type === 'resource_link') {
    textParts.push(block.uri);
    return;
  }
  if (block.type === 'resource') {
    const resource = block.resource;
    if ('text' in resource && typeof resource.text === 'string') textParts.push(resource.text);
    else invalidParams('binary embedded resources are not supported in session/prompt');
    return;
  }
  invalidParams('unsupported prompt content type ' + block.type);
};

/** Flattens ACP prompt blocks into unAgent text plus validated image inputs. */
export const promptFromAcpBlocks = (blocks: unknown): AcpPromptInput => {
  if (!Array.isArray(blocks) || blocks.length === 0) invalidParams('"prompt" must contain at least one content block');
  const textParts: string[] = [];
  const images: AcpImageInput[] = [];
  for (const block of blocks) appendContentBlock(block, textParts, images);
  return { text: textParts.join('\n'), images };
};

export const toolKindForName = (name: string): ToolKind => {
  const lower = name.toLowerCase();
  if (/fetch|web/.test(lower)) return 'fetch';
  if (/read|view|cat|search|grep|glob|list|ls/.test(lower)) return 'read';
  if (/write|edit|patch|replace|create|append/.test(lower)) return 'edit';
  if (/delete|remove|rm|unlink/.test(lower)) return 'delete';
  if (/move|rename|mv/.test(lower)) return 'move';
  if (/exec|shell|bash|run|command|terminal|process/.test(lower)) return 'execute';
  if (/think|reason|plan/.test(lower)) return 'think';
  if (/switch.*mode|set_mode/.test(lower)) return 'switch_mode';
  return 'other';
};

const firstString = (args: unknown, keys: readonly string[]): string | undefined => {
  if (!isRecord(args)) return undefined;
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  return undefined;
};

export const toolTitle = (name: string, args: unknown): string => {
  const command = firstString(args, ['command', 'cmd', 'script']);
  const path = firstString(args, ['path', 'filePath', 'file_path', 'filename', 'file']);
  const pattern = firstString(args, ['pattern', 'query', 'url']);
  const lower = name.toLowerCase();
  if (command !== undefined && /exec|shell|bash|run|command|process/.test(lower)) return 'Run ' + command;
  if (path !== undefined && /read|view|cat/.test(lower)) return 'Read ' + path;
  if (path !== undefined && /write|edit|patch|replace|create|append/.test(lower)) return 'Edit ' + path;
  if (path !== undefined && /delete|remove|rm|unlink/.test(lower)) return 'Delete ' + path;
  if (pattern !== undefined && /search|grep|glob/.test(lower)) return 'Search ' + pattern;
  if (pattern !== undefined && /fetch|web/.test(lower)) return 'Fetch ' + pattern;
  return name;
};

const asText = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
};

export const toolResultContent = (result: ToolResult): ToolCallContent[] => {
  if (result.status === 'ok') {
    const text = asText(result.output);
    if (text === '') return [];
    return [{ type: 'content', content: { type: 'text', text } }];
  }
  return [{ type: 'content', content: { type: 'text', text: result.code + ': ' + result.message } }];
};

export const toolStatusFromResult = (result: ToolResult): 'completed' | 'failed' =>
  result.status === 'ok' ? 'completed' : 'failed';

export const approvalOptions = (): PermissionOption[] => {
  const option = (optionId: string, name: string, kind: PermissionOptionKind): PermissionOption => ({ optionId, name, kind });
  return [
    option('allow_once', 'Allow once', 'allow_once'),
    option('allow_always', 'Allow for this session', 'allow_always'),
    option('reject_once', 'Reject once', 'reject_once'),
    option('reject_always', 'Reject for this session', 'reject_always'),
  ];
};

export const decisionFromOptionId = (optionId: string): { decision: 'allow' | 'deny'; scope: ApprovalScope } | undefined => {
  switch (optionId) {
    case 'allow_once':
      return { decision: 'allow', scope: 'once' };
    case 'allow_always':
      return { decision: 'allow', scope: 'session' };
    case 'reject_once':
      return { decision: 'deny', scope: 'once' };
    case 'reject_always':
      return { decision: 'deny', scope: 'session' };
    default:
      return undefined;
  }
};

export const usageUpdate = (
  usage: { input: number; output: number },
  contextLimit?: number,
): SessionUpdate => ({
  sessionUpdate: 'usage_update',
  used: usage.input + usage.output,
  size: contextLimit && contextLimit > 0 ? contextLimit : usage.input + usage.output,
});

export const normalizeTitle = (value: unknown): string => {
  if (typeof value !== 'string') invalidParams('"title" must be a string');
  const title = value.replace(/\s+/g, ' ').trim();
  if (title === '') invalidParams('"title" must not be empty');
  return title.slice(0, 200);
};

export const safeSessionId = (value: string): string => {
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(value)) invalidParams('invalid session id');
  return value;
};

export const sessionInfoUpdate = (sessionId: string, title: string): SessionUpdate => ({
  sessionUpdate: 'session_info_update',
  title,
});

export type { SessionEvent };
