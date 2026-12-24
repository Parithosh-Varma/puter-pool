import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import http from 'http';
import fetch from 'node-fetch';
import { createOpenAIRouter } from '../src/api/openai.js';
import { RequestScheduler } from '../src/scheduler/RequestScheduler.js';
import { AIRequestInput, AIRequestResult } from '../src/types.js';
import { resetLogger } from '../src/logger/index.js';

process.env.LOG_LEVEL = 'silent';

interface TestServer {
  baseUrl: string;
  close: () => Promise<void>;
  readonly lastInput: AIRequestInput | null;
  setResponse: (response: string | null, success?: boolean, error?: string) => void;
}

async function startServer(): Promise<TestServer> {
  resetLogger();
  let lastInput: AIRequestInput | null = null;
  let nextResponse: string | null = 'hello';
  let nextSuccess = true;
  let nextError: string | null = null;

  const scheduler = {
    submitRequest: async (input: AIRequestInput): Promise<AIRequestResult> => {
      lastInput = input;
      return {
        success: nextSuccess,
        response: nextResponse,
        accountId: 'acc-1',
        latency: 1,
        retryCount: 0,
        statusCode: nextSuccess ? 200 : 502,
        error: nextError,
      };
    },
  } as unknown as RequestScheduler;

  const app = express();
  app.use(express.json());
  app.use('/v1', createOpenAIRouter(scheduler));

  const server = await new Promise<http.Server>(resolve => {
    const s = app.listen(0, () => resolve(s));
  });
  const addr = server.address();
  const baseUrl = `http://localhost:${(addr as { port: number }).port}/v1`;

  return {
    baseUrl,
    get lastInput() { return lastInput; },
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
    setResponse: (response, success = true, error = null) => {
      nextResponse = response;
      nextSuccess = success;
      nextError = error;
    },
  };
}

describe('OpenAI compatibility router', () => {
  let srv: TestServer | null = null;

  afterEach(async () => {
    if (srv) {
      await srv.close();
      srv = null;
    }
  });

  it('parses XML invoke blocks into native tool_calls', async () => {
    srv = await startServer();
    srv.setResponse('Checking agents\n<invoke name="subagent"><parameter name="agent">explorer</parameter><parameter name="count">2</parameter></invoke>');

    const res = await fetch(`${srv.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        messages: [{ role: 'user', content: 'Ping explorer' }],
      }),
    });
    const body = await res.json() as {
      choices: Array<{
        finish_reason: string;
        message: {
          content: string | null;
          tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
        };
      }>;
    };

    expect(res.status).toBe(200);
    expect(body.choices[0].finish_reason).toBe('tool_calls');
    expect(body.choices[0].message.content).toBe('Checking agents');
    expect(body.choices[0].message.tool_calls).toHaveLength(1);
    expect(body.choices[0].message.tool_calls?.[0]).toMatchObject({
      type: 'function',
      function: { name: 'subagent', arguments: JSON.stringify({ agent: 'explorer', count: 2 }) },
    });
    expect(body.choices[0].message.tool_calls?.[0].id).toMatch(/^call_/);
  });

  it('includes tool definitions in the forwarded system prompt', async () => {
    srv = await startServer();
    srv.setResponse('hello');

    await fetch(`${srv.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        system: 'You are helpful.',
        tools: [{
          type: 'function',
          function: {
            name: 'subagent',
            description: 'Run a subagent',
            parameters: { type: 'object', properties: { agent: { type: 'string' } } },
          },
        }],
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    const input = srv.lastInput;
    expect(input).not.toBeNull();
    const systemMsg = input?.messages?.find(m => m.role === 'system');
    expect(systemMsg?.content).toContain('subagent');
    expect(systemMsg?.content).toContain('<invoke');
  });

  it('preserves assistant tool_calls and tool results as XML', async () => {
    srv = await startServer();
    srv.setResponse('done');

    await fetch(`${srv.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        messages: [
          { role: 'user', content: 'ping' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: 'call_1',
              type: 'function',
              function: { name: 'subagent', arguments: JSON.stringify({ agent: 'explorer' }) },
            }],
          },
          { role: 'tool', tool_call_id: 'call_1', content: 'OK explorer' },
        ],
      }),
    });

    const contents = (srv.lastInput?.messages ?? []).map(m => m.content);
    expect(contents.some(c => c.includes('<invoke name="subagent">') && c.includes('<parameter name="agent">explorer</parameter>'))).toBe(true);
    expect(contents.some(c => c.includes('<function_results>') && c.includes('OK explorer'))).toBe(true);
  });

  it('emits tool_calls deltas in SSE streams', async () => {
    srv = await startServer();
    srv.setResponse('<invoke name="subagent"><parameter name="agent">oracle</parameter></invoke>');

    const res = await fetch(`${srv.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        stream: true,
        messages: [{ role: 'user', content: 'Ping oracle' }],
      }),
    });
    const sse = await res.text();

    expect(res.status).toBe(200);
    expect(sse).toContain('"tool_calls"');
    expect(sse).toContain('"name":"subagent"');
    expect(sse).toContain('"finish_reason":"tool_calls"');
    expect(sse).toContain('data: [DONE]');
  });

  it('returns 502 JSON when the upstream fails in stream mode', async () => {
    srv = await startServer();
    srv.setResponse(null, false, 'upstream down');

    const res = await fetch(`${srv.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    const body = await res.json() as { error?: { message?: string } };

    expect(res.status).toBe(502);
    expect(body.error?.message).toBe('upstream down');
  });
});
