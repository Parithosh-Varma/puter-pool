import { Router, Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { RequestScheduler } from '../scheduler/RequestScheduler.js';
import { getLogger } from '../logger/index.js';
import { ChatMessage } from '../types.js';
import { contentToPromptText, formatToolsPrompt, parseInvokeBlocks } from './xmlTools.js';

interface AnthropicMessage {
  role?: string;
  content?: unknown;
}

function toChatMessages(anthropicMessages: AnthropicMessage[], system: unknown, tools?: unknown): ChatMessage[] {
  const out: ChatMessage[] = [];
  const sysText = contentToPromptText(system) + formatToolsPrompt(tools);
  if (sysText.trim()) out.push({ role: 'system', content: sysText.trim() });
  for (const m of anthropicMessages || []) {
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    out.push({ role, content: contentToPromptText(m.content) });
  }
  return out;
}

function writeSse(res: Response, event: string, data: unknown): void {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

export function createAnthropicRouter(requestScheduler: RequestScheduler): Router {
  const router = Router();
  const log = getLogger();

  router.post('/messages', async (req: Request, res: Response) => {
    try {
      const {
        model,
        messages,
        system,
        tools,
        max_tokens,
        maxTokens,
        temperature,
        stream,
        stop_sequences,
      } = req.body ?? {};

      if (!messages || !Array.isArray(messages) || messages.length === 0) {
        res.status(400).json({
          type: 'error',
          error: { type: 'invalid_request_error', message: 'messages is required and must be a non-empty array' },
        });
        return;
      }

      const modelId = model || 'claude-sonnet-5';
      const chatMessages = toChatMessages(messages, system, tools);
      const prompt = chatMessages.map(m => `${m.role}: ${m.content}`).join('\n');
      const maxTok = max_tokens ?? maxTokens;

      const result = await requestScheduler.submitRequest({
        model: modelId,
        prompt,
        messages: chatMessages,
        maxTokens: maxTok,
        temperature,
      });

      if (!result.success) {
        res.status(502).json({
          type: 'error',
          error: { type: 'api_error', message: result.error || 'Request failed' },
        });
        return;
      }

      const rawContent = result.response || '';
      const { cleanText, toolUses } = parseInvokeBlocks(rawContent);
      const msgId = `msg_${uuidv4().replace(/-/g, '')}`;
      const stopReason = toolUses.length > 0 ? 'tool_use' : 'end_turn';
      const outputTokens = Math.ceil(rawContent.length / 4);

      if (stream) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');

        writeSse(res, 'message_start', {
          type: 'message_start',
          message: {
            id: msgId,
            type: 'message',
            role: 'assistant',
            content: [],
            model: modelId,
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        });

        let blockIndex = 0;

        if (cleanText || toolUses.length === 0) {
          writeSse(res, 'content_block_start', {
            type: 'content_block_start',
            index: blockIndex,
            content_block: { type: 'text', text: '' },
          });

          for (const w of cleanText.split(/(\s+)/)) {
            if (!w) continue;
            writeSse(res, 'content_block_delta', {
              type: 'content_block_delta',
              index: blockIndex,
              delta: { type: 'text_delta', text: w },
            });
          }

          writeSse(res, 'content_block_stop', {
            type: 'content_block_stop',
            index: blockIndex,
          });
          blockIndex++;
        }

        for (const tu of toolUses) {
          writeSse(res, 'content_block_start', {
            type: 'content_block_start',
            index: blockIndex,
            content_block: { type: 'tool_use', id: tu.id, name: tu.name, input: {} },
          });
          writeSse(res, 'content_block_delta', {
            type: 'content_block_delta',
            index: blockIndex,
            delta: { type: 'input_json_delta', partial_json: JSON.stringify(tu.input) },
          });
          writeSse(res, 'content_block_stop', {
            type: 'content_block_stop',
            index: blockIndex,
          });
          blockIndex++;
        }

        writeSse(res, 'message_delta', {
          type: 'message_delta',
          delta: { stop_reason: stopReason, stop_sequence: stop_sequences?.[0] ?? null },
          usage: { output_tokens: outputTokens },
        });
        writeSse(res, 'message_stop', { type: 'message_stop' });
        res.end();
        return;
      }

      const contentBlocks: Array<Record<string, unknown>> = [];
      if (cleanText || toolUses.length === 0) {
        contentBlocks.push({ type: 'text', text: cleanText });
      }
      for (const tu of toolUses) {
        contentBlocks.push({ type: 'tool_use', id: tu.id, name: tu.name, input: tu.input });
      }

      res.json({
        id: msgId,
        type: 'message',
        role: 'assistant',
        content: contentBlocks,
        model: modelId,
        stop_reason: stopReason,
        stop_sequence: null,
        usage: {
          input_tokens: 0,
          output_tokens: outputTokens,
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('Anthropic', 'messages failed', { error: msg });
      res.status(500).json({ type: 'error', error: { type: 'api_error', message: msg } });
    }
  });

  router.post('/complete', async (req: Request, res: Response) => {
    try {
      const { model, prompt, max_tokens_to_sample, temperature, stream } = req.body ?? {};
      if (!prompt || typeof prompt !== 'string') {
        res.status(400).json({ type: 'error', error: { type: 'invalid_request_error', message: 'prompt is required' } });
        return;
      }
      const modelId = model || 'claude-sonnet-5';
      const result = await requestScheduler.submitRequest({
        model: modelId,
        prompt,
        messages: [{ role: 'user', content: prompt }],
        maxTokens: max_tokens_to_sample,
        temperature,
        stream: !!stream,
      });
      if (!result.success) {
        res.status(502).json({ type: 'error', error: { type: 'api_error', message: result.error || 'failed' } });
        return;
      }
      res.json({
        id: `cmpl_${uuidv4().replace(/-/g, '')}`,
        type: 'completion',
        completion: result.response || '',
        stop_reason: 'stop_sequence',
        model: modelId,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('Anthropic', 'complete failed', { error: msg });
      res.status(500).json({ type: 'error', error: { type: 'api_error', message: msg } });
    }
  });

  return router;
}
