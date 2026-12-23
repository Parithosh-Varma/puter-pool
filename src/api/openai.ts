import { Router, Request, Response } from 'express';
import fetch from 'node-fetch';
import { v4 as uuidv4 } from 'uuid';
import { RequestScheduler } from '../scheduler/RequestScheduler.js';
import { getLogger } from '../logger/index.js';
import { ChatMessage } from '../types.js';
import { contentToPromptText, formatInvokeXml, formatToolsPrompt, parseInvokeBlocks, ParsedToolUse } from './xmlTools.js';

interface OpenAIToolCall {
  id?: string;
  type?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
}

interface OpenAIMessage {
  role?: string;
  content?: unknown;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
}

interface OpenAITool {
  type?: string;
  function?: {
    name?: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

interface NativeToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part: unknown) => {
        if (typeof part === 'string') return part;
        if (!part || typeof part !== 'object') return '';
        const p = part as { type?: string; text?: unknown };
        return p.type === 'text' && typeof p.text === 'string' ? p.text : '';
      })
      .join('');
  }
  return String(content ?? '');
}

function normalizeTools(tools: unknown): unknown {
  if (!Array.isArray(tools)) return [];
  return tools
    .map((t: unknown) => {
      if (!t || typeof t !== 'object') return null;
      const tool = t as OpenAITool;
      if (!tool.function?.name) return null;
      return {
        name: tool.function.name,
        description: tool.function.description,
        input_schema: tool.function.parameters,
      };
    })
    .filter(Boolean);
}

function toChatMessages(openaiMessages: OpenAIMessage[], system: unknown, tools?: unknown): ChatMessage[] {
  const out: ChatMessage[] = [];
  const sysText = contentToText(system) + formatToolsPrompt(normalizeTools(tools));
  if (sysText.trim()) out.push({ role: 'system', content: sysText.trim() });

  for (const m of openaiMessages || []) {
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    let text = contentToText(m.content);
    if (m.role === 'tool') {
      text = `\n<function_results>\n<result>${contentToPromptText(m.content)}</result>\n</function_results>\n`;
    }
    if (Array.isArray(m.tool_calls)) {
      for (const call of m.tool_calls) {
        const name = call?.function?.name;
        if (!name) continue;
        let input: Record<string, unknown> = {};
        if (typeof call.function?.arguments === 'string') {
          try {
            const parsed = JSON.parse(call.function.arguments) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              input = parsed as Record<string, unknown>;
            }
          } catch {
            input = {};
          }
        }
        text += formatInvokeXml(name, input);
      }
    }
    out.push({ role, content: text });
  }
  return out;
}

function toNativeToolCalls(toolUses: ParsedToolUse[]): NativeToolCall[] {
  return toolUses.map(tu => ({
    id: `call_${uuidv4().replace(/-/g, '').slice(0, 24)}`,
    type: 'function',
    function: { name: tu.name, arguments: JSON.stringify(tu.input) },
  }));
}

export function createOpenAIRouter(
  requestScheduler: RequestScheduler,
): Router {
  const router = Router();
  const log = getLogger();

  router.get('/models', async (_req: Request, res: Response) => {
    try {
      const response = await fetch('https://api.puter.com/puterai/chat/models/details', {
        signal: AbortSignal.timeout(8000),
      });

      if (!response.ok) {
        res.json({ object: 'list', data: [] });
        return;
      }

      const data = await response.json() as { models?: Array<{ id: string; name?: string; provider?: string }> };
      const models = (data?.models || []).map(m => ({
        id: m.id,
        object: 'model',
        created: Math.floor(Date.now() / 1000),
        owned_by: m.provider || 'puter',
      }));

      res.json({ object: 'list', data: models });
    } catch {
      res.json({ object: 'list', data: [] });
    }
  });

  router.post('/chat/completions', async (req: Request, res: Response) => {
    try {
      const { model, messages, stream, max_tokens, temperature, tools, system } = req.body ?? {};

      if (!messages || !Array.isArray(messages) || messages.length === 0) {
        res.status(400).json({
          error: { message: 'messages is required and must be a non-empty array', type: 'invalid_request_error' },
        });
        return;
      }

      const modelId = model || 'gpt-4o-mini';
      const chatMessages = toChatMessages(messages as OpenAIMessage[], system, tools);
      const prompt = chatMessages.map(m => `${m.role}: ${m.content}`).join('\n');

      const result = await requestScheduler.submitRequest({
        model: modelId,
        prompt,
        messages: chatMessages,
        maxTokens: max_tokens,
        temperature,
      });

      const completionId = `chatcmpl-${uuidv4().replace(/-/g, '')}`;
      const created = Math.floor(Date.now() / 1000);

      if (!result.success) {
        res.status(502).json({
          id: completionId,
          object: 'chat.completion',
          created,
          model: modelId,
          choices: [{
            index: 0,
            message: { role: 'assistant', content: '' },
            finish_reason: 'error',
          }],
          error: {
            message: result.error || 'Request failed',
            type: 'server_error',
          },
          usage: {
            prompt_tokens: 0,
            completion_tokens: 0,
            total_tokens: 0,
          },
        });
        return;
      }

      const rawContent = result.response || '';
      const { cleanText, toolUses } = parseInvokeBlocks(rawContent);
      const toolCalls = toNativeToolCalls(toolUses);
      const finishReason = toolCalls.length > 0 ? 'tool_calls' : 'stop';

      if (stream) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');

        const writeChunk = (delta: Record<string, unknown>, reason: string | null = null): void => {
          res.write(`data: ${JSON.stringify({
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model: modelId,
            choices: [{ index: 0, delta, finish_reason: reason }],
          })}\n\n`);
        };

        if (cleanText || toolCalls.length === 0) {
          for (const word of cleanText.split(/(\s+)/)) {
            if (!word) continue;
            writeChunk({ content: word });
          }
        }

        for (let i = 0; i < toolCalls.length; i++) {
          const call = toolCalls[i];
          writeChunk({
            tool_calls: [{
              index: i,
              id: call.id,
              type: 'function',
              function: { name: call.function.name, arguments: '' },
            }],
          });
          writeChunk({
            tool_calls: [{
              index: i,
              function: { arguments: call.function.arguments },
            }],
          });
        }

        writeChunk({}, finishReason);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      res.json({
        id: completionId,
        object: 'chat.completion',
        created,
        model: modelId,
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: cleanText || null,
            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          },
          finish_reason: finishReason,
        }],
        usage: {
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0,
        },
      });
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      log.error('OpenAI', 'Chat completion failed', { error: errorMsg });
      res.status(500).json({
        error: { message: errorMsg, type: 'server_error' },
      });
    }
  });

  return router;
}
