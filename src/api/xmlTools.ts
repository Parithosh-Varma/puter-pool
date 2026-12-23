import { v4 as uuidv4 } from 'uuid';

interface AnthropicContentBlock {
  type?: string;
  text?: unknown;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
}

interface AnthropicTool {
  name?: string;
  description?: string;
  input_schema?: Record<string, unknown>;
}

export interface ParsedToolUse {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export function formatInvokeXml(name: string, input: Record<string, unknown>): string {
  const params = Object.entries(input)
    .map(([k, v]) => `<parameter name="${k}">${typeof v === 'string' ? v : JSON.stringify(v)}</parameter>`)
    .join('\n');
  return `\n<invoke name="${name}">\n${params}\n</invoke>\n`;
}

export function contentToPromptText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b: unknown) => {
        if (typeof b === 'string') return b;
        if (!b || typeof b !== 'object') return '';
        const block = b as AnthropicContentBlock;
        if (block.type === 'text' && typeof block.text === 'string') return block.text;
        if (block.type === 'image') return '[image]';
        if (block.type === 'tool_use' && block.name) {
          return formatInvokeXml(block.name, block.input ?? {});
        }
        if (block.type === 'tool_result') {
          return `\n<function_results>\n<result>${contentToPromptText(block.content)}</result>\n</function_results>\n`;
        }
        return '';
      })
      .join('');
  }
  return String(content ?? '');
}

export function formatToolsPrompt(tools: unknown): string {
  if (!Array.isArray(tools) || tools.length === 0) return '';
  const list = tools
    .map((t: unknown) => {
      if (!t || typeof t !== 'object') return '';
      const tool = t as AnthropicTool;
      if (!tool.name) return '';
      const schema = tool.input_schema ? JSON.stringify(tool.input_schema) : '{}';
      return `- ${tool.name}: ${tool.description ?? ''} | schema: ${schema}`;
    })
    .filter(Boolean)
    .join('\n');
  return list ? `\n\nAvailable tools (call using <invoke name="TOOL_NAME"><parameter name="KEY">VALUE</parameter></invoke>):\n${list}` : '';
}

function parseParameterValue(rawVal: string): unknown {
  if (
    (rawVal.startsWith('{') && rawVal.endsWith('}')) ||
    (rawVal.startsWith('[') && rawVal.endsWith(']')) ||
    rawVal === 'true' ||
    rawVal === 'false' ||
    (rawVal !== '' && !Number.isNaN(Number(rawVal)) && !/^0\d+/.test(rawVal))
  ) {
    try {
      return JSON.parse(rawVal) as unknown;
    } catch {
      return rawVal;
    }
  }
  return rawVal;
}

export function parseInvokeBlocks(rawText: string): { cleanText: string; toolUses: ParsedToolUse[] } {
  const toolUses: ParsedToolUse[] = [];
  const invokeRegex = /<(?:antml:)?invoke\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/(?:antml:)?invoke>/gi;
  const paramRegex = /<(?:antml:)?parameter\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/(?:antml:)?parameter>/gi;

  const cleanText = rawText
    .replace(invokeRegex, (_match, toolName: string, innerXml: string) => {
      const input: Record<string, unknown> = {};
      let pMatch: RegExpExecArray | null;
      paramRegex.lastIndex = 0;

      while ((pMatch = paramRegex.exec(innerXml)) !== null) {
        input[pMatch[1]] = parseParameterValue(pMatch[2].trim());
      }

      toolUses.push({
        id: `toolu_${uuidv4().replace(/-/g, '').slice(0, 24)}`,
        name: toolName.trim(),
        input,
      });
      return '';
    })
    .replace(/<\/?(?:antml:)?function_calls>/gi, '')
    .trim();

  return { cleanText, toolUses };
}
