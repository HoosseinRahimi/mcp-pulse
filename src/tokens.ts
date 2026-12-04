/**
 * Context-token estimation for MCP tool schemas.
 *
 * A raw `JSON.stringify(...).length / 4` over the whole `tools/list` response also
 * counts JSON punctuation, escaping and protocol envelopes, which never reach the
 * model. This module only measures the fields an LLM actually pays for:
 * tool names, descriptions and input schemas.
 */

export const DEFAULT_CHARS_PER_TOKEN = 4;

interface MaybeTool {
  name?: unknown;
  description?: unknown;
  inputSchema?: unknown;
  input_schema?: unknown;
}

interface MaybeToolList {
  tools?: unknown;
  result?: { tools?: unknown };
}

function safeParse(raw: string): MaybeToolList | null {
  try {
    return JSON.parse(raw) as MaybeToolList;
  } catch {
    return null;
  }
}

/**
 * Estimates the token footprint of a cached `tools/list` result.
 * Falls back to a whole-payload estimate when the payload is not a tool list.
 */
export function estimateSchemaTokens(
  toolsListJson: string,
  charsPerToken: number = DEFAULT_CHARS_PER_TOKEN
): number {
  const perToken = Number.isFinite(charsPerToken) && charsPerToken > 0
    ? charsPerToken
    : DEFAULT_CHARS_PER_TOKEN;
  const parsed = safeParse(toolsListJson);
  const tools = Array.isArray(parsed?.tools) ? parsed.tools : parsed?.result?.tools;

  if (!Array.isArray(tools)) {
    return Math.ceil(toolsListJson.length / perToken);
  }

  let chars = 0;
  for (const raw of tools) {
    if (!raw || typeof raw !== 'object') continue;
    const tool = raw as MaybeTool;
    if (typeof tool.name === 'string') chars += tool.name.length;
    if (typeof tool.description === 'string') chars += tool.description.length;
    const schema = tool.inputSchema ?? tool.input_schema;
    if (schema !== undefined) {
      try {
        chars += JSON.stringify(schema).length;
      } catch {
        // Ignore unserializable schemas
      }
    }
  }
  return Math.ceil(chars / perToken);
}
