import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isResponsesChannel,
  getChatUrlCandidates,
  getResponsesUrlCandidates,
  getModelsUrlCandidates,
  buildResponsesRequestPayload,
  extractResponsesPayload,
  createResponsesStreamParser,
  readResponsesText,
} from './upstream-protocol.js';

test('isResponsesChannel detects explicit type, config_json override, and /responses base_url', () => {
  assert.equal(isResponsesChannel('openai_responses', 'https://api.openai.com/v1', '{}'), true);
  assert.equal(isResponsesChannel('responses', 'https://relay.example.com', '{}'), true);
  assert.equal(isResponsesChannel('openai', 'https://relay.example.com/v1/responses/', '{}'), true);
  assert.equal(isResponsesChannel('openai', 'https://relay.example.com/v1', '{"wire_api":"responses"}'), true);
  assert.equal(isResponsesChannel('openai', 'https://relay.example.com/v1', '{"api_type":"openai_responses"}'), true);
  assert.equal(isResponsesChannel('openai', 'https://api.openai.com/v1', '{}'), false);
  assert.equal(isResponsesChannel('anthropic', 'https://api.anthropic.com/v1', '{}'), false);
});

test('URL candidate resolvers normalize bare domains, /v1, /responses, and /chat/completions', () => {
  assert.deepEqual(getChatUrlCandidates('https://relay.example.com/'), [
    'https://relay.example.com/v1/chat/completions',
    'https://relay.example.com/chat/completions',
  ]);
  assert.deepEqual(getChatUrlCandidates('https://relay.example.com/v1/'), [
    'https://relay.example.com/v1/chat/completions',
  ]);

  assert.deepEqual(getResponsesUrlCandidates('https://relay.example.com/'), [
    'https://relay.example.com/v1/responses',
    'https://relay.example.com/responses',
  ]);
  assert.deepEqual(getResponsesUrlCandidates('https://relay.example.com/v1/'), [
    'https://relay.example.com/v1/responses',
  ]);
  assert.deepEqual(getResponsesUrlCandidates('https://relay.example.com/v1/responses/'), [
    'https://relay.example.com/v1/responses',
  ]);
  assert.deepEqual(getResponsesUrlCandidates('https://relay.example.com/v1/chat/completions'), [
    'https://relay.example.com/v1/responses',
  ]);

  assert.deepEqual(getModelsUrlCandidates('https://relay.example.com/v1/responses/'), [
    'https://relay.example.com/v1/models',
  ]);
  assert.deepEqual(getModelsUrlCandidates('https://relay.example.com/v1/chat/completions'), [
    'https://relay.example.com/v1/models',
  ]);
  assert.deepEqual(getModelsUrlCandidates('https://relay.example.com/'), [
    'https://relay.example.com/models',
    'https://relay.example.com/v1/models',
  ]);
});

test('buildResponsesRequestPayload formats Codex-compatible instructions, input, vision, and omits temperature', () => {
  const payload = buildResponsesRequestPayload({
    model: 'gpt-5-codex',
    stream: true,
    messages: [
      { role: 'system', content: 'You are helpful.' },
      { role: 'developer', content: 'Be concise.' },
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: '' },
      { role: 'assistant', content: 'Hello!' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Describe this image' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,abc123' } },
        ],
      },
    ],
  });

  assert.equal(payload.model, 'gpt-5-codex');
  assert.equal(payload.stream, true);
  assert.equal(payload.store, false);
  assert.equal(payload.instructions, 'You are helpful.\n\nBe concise.');
  assert.equal('temperature' in payload, false);
  assert.equal('max_tokens' in payload, false);
  assert.equal('max_output_tokens' in payload, false);

  assert.deepEqual(payload.input, [
    {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'Hi' }],
    },
    {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'Hello!' }],
    },
    {
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: 'Describe this image' },
        { type: 'input_image', image_url: 'data:image/png;base64,abc123' },
      ],
    },
  ]);
});

test('createResponsesStreamParser avoids duplicate text across delta, done, and completed events', () => {
  const parser = createResponsesStreamParser();
  const lines = [
    'event: response.reasoning_summary_text.delta',
    'data: {"type":"response.reasoning_summary_text.delta","delta":"Thinking..."}',
    '',
    'event: response.reasoning_summary_text.done',
    'data: {"type":"response.reasoning_summary_text.done","text":"Thinking..."}',
    '',
    'event: response.output_text.delta',
    'data: {"type":"response.output_text.delta","delta":"Hello "}',
    '',
    'event: response.output_text.delta',
    'data: {"type":"response.output_text.delta","delta":"world!"}',
    '',
    'event: response.output_text.done',
    'data: {"type":"response.output_text.done","text":"Hello world!"}',
    '',
    'event: response.completed',
    'data: {"type":"response.completed","response":{"output":[{"type":"reasoning","summary":[{"text":"Thinking..."}]},{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Hello world!"}]}],"usage":{"input_tokens":12,"output_tokens":4}}}',
    '',
    'data: [DONE]',
  ];

  let content = '';
  let reasoning = '';
  let promptTokens = 0;
  let completionTokens = 0;

  for (const line of lines) {
    const chunk = parser.feedLine(line);
    if (chunk.delta) content += chunk.delta;
    if (chunk.reasoning) reasoning += chunk.reasoning;
    if (chunk.promptTokens) promptTokens = chunk.promptTokens;
    if (chunk.completionTokens) completionTokens = chunk.completionTokens;
  }
  const tail = parser.flush();
  if (tail.delta) content += tail.delta;

  assert.equal(content, 'Hello world!');
  assert.equal(reasoning, 'Thinking...');
  assert.equal(promptTokens, 12);
  assert.equal(completionTokens, 4);
});

test('createResponsesStreamParser handles event-header-only events, completed-only streams, errors, and JSON fallback', () => {
  // 1. event: header without json.type + completed-only fallback
  const p1 = createResponsesStreamParser();
  const c1 = p1.feedLine('event: response.completed');
  assert.deepEqual(c1, {});
  const c2 = p1.feedLine(
    'data: {"response":{"output":[{"type":"message","content":[{"type":"output_text","text":"Buffered answer"}]}],"usage":{"input_tokens":5,"output_tokens":2}}}'
  );
  assert.equal(c2.delta, 'Buffered answer');
  assert.equal(c2.promptTokens, 5);
  assert.equal(c2.completionTokens, 2);

  // 2. response.failed & error event
  const p2 = createResponsesStreamParser();
  const errChunk = p2.feedLine(
    'data: {"type":"response.failed","response":{"error":{"message":"Quota exceeded"}}}'
  );
  assert.equal(errChunk.error, 'Quota exceeded');

  const p3 = createResponsesStreamParser();
  const errEvent = p3.feedLine('data: {"type":"error","error":"Invalid model"}');
  assert.equal(errEvent.error, 'Invalid model');

  // 3. Non-SSE plain JSON fallback via flush()
  const p4 = createResponsesStreamParser();
  p4.feedLine('{"output_text":"Plain JSON reply","usage":{"input_tokens":3,"output_tokens":4}}');
  const flushed = p4.flush();
  assert.equal(flushed.delta, 'Plain JSON reply');
  assert.equal(flushed.promptTokens, 3);
  assert.equal(flushed.completionTokens, 4);
});

test('extractResponsesPayload handles output items, output_text fallback, and errors', () => {
  const fromOutput = extractResponsesPayload({
    output: [
      { type: 'reasoning', summary: [{ text: 'Step 1. ' }], content: [{ text: 'Step 2.' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Final answer' }] },
    ],
    usage: { input_tokens: 10, output_tokens: 20 },
  });
  assert.deepEqual(fromOutput, {
    content: 'Final answer',
    reasoning: 'Step 1. Step 2.',
    promptTokens: 10,
    completionTokens: 20,
    error: '',
  });

  const fromFallback = extractResponsesPayload({
    output_text: 'Top-level text',
    status: 'failed',
    incomplete_details: { reason: 'max_output_tokens' },
  });
  assert.equal(fromFallback.content, 'Top-level text');
  assert.equal(fromFallback.error, '{"reason":"max_output_tokens"}');
});

test('readResponsesText reads both application/json and SSE responses', async () => {
  const jsonRes = new Response(
    JSON.stringify({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'Line 1\nLine 2' }] }] }),
    { headers: { 'Content-Type': 'application/json' } }
  );
  assert.equal(await readResponsesText(jsonRes), 'Line 1\nLine 2');

  const sseRes = new Response(
    [
      'data: {"type":"response.output_text.delta","delta":"A\\n"}',
      'data: {"type":"response.output_text.delta","delta":"B"}',
      'data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"A\\nB"}]}]}}',
    ].join('\n'),
    { headers: { 'Content-Type': 'text/event-stream' } }
  );
  assert.equal(await readResponsesText(sseRes), 'A\nB');
});
