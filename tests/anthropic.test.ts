import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import http from 'http';
import fetch from 'node-fetch';
import { createAnthropicRouter } from '../src/api/anthropic.js';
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
  app.use('/anthropic/v1', createAnthropicRouter(scheduler));

  const server = await new Promise<http.Server>(resolve => {
    const s = app.listen(0, () => resolve(s));
  });
  const addr = server.address();
  const baseUrl = `http://localhost:${(addr as { port: number }).port}/anthropic/v1`;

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

describe('Anthropic compatibility router', () => {
  let srv: TestServer | null = null;

  afterEach(async () => {
    if (srv) {
      await srv.close();
      srv = null;
    }
  });

  it('parses XML invoke blocks into native tool_use blocks', async () => {
    srv = await startServer();
    srv.setResponse('Checking agents\n<invoke name="subagent"><parameter name="agent">explorer</parameter><parameter name="count">2</parameter></invoke>');

    const res = await fetch(`${srv.baseUrl}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        max_tokens: 256,
        messages: [{ role: 'user', content: 'Ping explorer' }],
      }),
    });
    const body = await res.json() as {
      stop_reason: string;
      content: Array<{ type: string; text?: string; name?: string; input?: Record<string, unknown>; id?: string }>;
    };

    expect(res.status).toBe(200);
    expect(body.stop_reason).toBe('tool_use');
    expect(body.content[0]).toMatchObject({ type: 'text', text: 'Checking agents' });
    expect(body.content[1]).toMatchObject({
      type: 'tool_use',
      name: 'subagent',
      input: { agent: 'explorer', count: 2 },
    });
    expect(body.content[1].id).toMatch(/^toolu_/);
  });

  it('includes tool definitions in the forwarded system prompt', async () => {
    srv = await startServer();
    srv.setResponse('hello');

    await fetch(`${srv.baseUrl}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        max_tokens: 64,
        system: 'You are helpful.',
        tools: [{ name: 'subagent', description: 'Run a subagent', input_schema: { type: 'object', properties: { agent: { type: 'string' } } } }],
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    const input = srv.lastInput as unknown as AIRequestInput | null;
    expect(input).not.toBeNull();
    expect(input?.messages?.[0]).toMatchObject({ role: 'system' });
    expect(input?.messages?.[0].content).toContain('subagent');
    expect(input?.messages?.[0].content).toContain('<invoke');
  });

  it('preserves tool_use and tool_result history as XML', async () => {
    srv = await startServer();
    srv.setResponse('done');

    await fetch(`${srv.baseUrl}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        max_tokens: 64,
        messages: [
          { role: 'user', content: 'ping' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'subagent', input: { agent: 'explorer' } }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'OK explorer' }] },
        ],
      }),
    });

    const input = srv.lastInput as unknown as AIRequestInput | null;
    const contents = (input?.messages ?? []).map(m => m.content);
    expect(contents.some(c => c.includes('<invoke name="subagent">') && c.includes('<parameter name="agent">explorer</parameter>'))).toBe(true);
    expect(contents.some(c => c.includes('<function_results>') && c.includes('OK explorer'))).toBe(true);
  });

  it('parses antml-prefixed invoke blocks with JSON parameters', async () => {
    srv = await startServer();
    srv.setResponse('<antml:function_calls><antml:invoke name="subagent"><antml:parameter name="agent">fixer</antml:parameter><antml:parameter name="options">{"retry":true,"tags":["a","b"]}</antml:parameter></antml:invoke></antml:function_calls>');

    const res = await fetch(`${srv.baseUrl}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    const body = await res.json() as {
      stop_reason: string;
      content: Array<{ type: string; name?: string; input?: Record<string, unknown> }>;
    };

    expect(body.stop_reason).toBe('tool_use');
    expect(body.content).toHaveLength(1);
    expect(body.content[0]).toMatchObject({
      type: 'tool_use',
      name: 'subagent',
      input: { agent: 'fixer', options: { retry: true, tags: ['a', 'b'] } },
    });
  });

  it('returns 502 JSON when the upstream fails in stream mode', async () => {
    srv = await startServer();
    srv.setResponse(null, false, 'upstream down');

    const res = await fetch(`${srv.baseUrl}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    const body = await res.json() as { error?: { message?: string } };

    expect(res.status).toBe(502);
    expect(body.error?.message).toBe('upstream down');
  });

  it('emits tool_use events in SSE streams', async () => {
    srv = await startServer();
    srv.setResponse('<invoke name="subagent"><parameter name="agent">oracle</parameter></invoke>');

    const res = await fetch(`${srv.baseUrl}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'Ping oracle' }],
      }),
    });
    const sse = await res.text();

    expect(res.status).toBe(200);
    expect(sse).toContain('"type":"tool_use"');
    expect(sse).toContain('"type":"input_json_delta"');
    expect(sse).toContain('"stop_reason":"tool_use"');
    expect(sse).toContain('"type":"message_stop"');
  });
});
