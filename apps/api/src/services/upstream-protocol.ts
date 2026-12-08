export interface ResponsesStreamChunk {
  delta?: string;
  reasoning?: string;
  promptTokens?: number;
  completionTokens?: number;
  error?: string;
}

export interface ExtractedResponsesPayload {
  content: string;
  reasoning: string;
  promptTokens: number;
  completionTokens: number;
  error: string;
}

function formatErrorValue(err: unknown): string {
  if (!err) return '';
  if (typeof err === 'string') return err;
  if (typeof err === 'object') {
    const obj = err as Record<string, any>;
    if (typeof obj.message === 'string' && obj.message.trim()) return obj.message;
    if (typeof obj.error === 'string' && obj.error.trim()) return obj.error;
    if (obj.error && typeof obj.error === 'object' && typeof obj.error.message === 'string') {
      return obj.error.message;
    }
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

/**
 * Determines whether a channel should use the OpenAI Responses API (/v1/responses).
 */
export function isResponsesChannel(
  channelType?: string | null,
  baseUrl?: string | null,
  configJson?: string | null
): boolean {
  const normalizedType = (channelType || '').trim().toLowerCase();
  if (normalizedType === 'openai_responses' || normalizedType === 'responses') {
    return true;
  }

  if (configJson) {
    try {
      const parsed = JSON.parse(configJson) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        const override = [parsed.api_type, parsed.api_format, parsed.wire_api]
          .find((v) => typeof v === 'string')
          ?.toString()
          .trim()
          .toLowerCase();
        if (override === 'responses' || override === 'openai_responses') {
          return true;
        }
      }
    } catch {
      // Ignore invalid config_json
    }
  }

  const cleanBase = (baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
  if (cleanBase.endsWith('/responses')) {
    return true;
  }

  return false;
}

export function getChatUrlCandidates(baseUrl: string): string[] {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (clean.endsWith('/chat/completions')) return [clean];
  if (clean.endsWith('/v1')) return [`${clean}/chat/completions`];
  return [`${clean}/v1/chat/completions`, `${clean}/chat/completions`];
}

export function getResponsesUrlCandidates(baseUrl: string): string[] {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (clean.endsWith('/responses')) return [clean];
  if (clean.endsWith('/chat/completions')) {
    const root = clean.slice(0, -'/chat/completions'.length);
    return [`${root}/responses`];
  }
  if (clean.endsWith('/v1')) return [`${clean}/responses`];
  return [`${clean}/v1/responses`, `${clean}/responses`];
}

export function getModelsUrlCandidates(baseUrl: string): string[] {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (clean.endsWith('/models')) return [clean];

  let root = clean;
  if (root.endsWith('/chat/completions')) {
    root = root.slice(0, -'/chat/completions'.length);
  } else if (root.endsWith('/responses')) {
    root = root.slice(0, -'/responses'.length);
  }

  if (root.endsWith('/v1')) {
    return [`${root}/models`];
  }
  return [`${root}/models`, `${root}/v1/models`];
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part: any) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function mapUserParts(content: unknown): Array<Record<string, any>> {
  if (typeof content === 'string') {
    return [{ type: 'input_text', text: content }];
  }
  if (!Array.isArray(content)) {
    return [{ type: 'input_text', text: content == null ? '' : String(content) }];
  }

  const parts: Array<Record<string, any>> = [];
  for (const part of content) {
    if (typeof part === 'string') {
      if (part) parts.push({ type: 'input_text', text: part });
      continue;
    }
    if (!part || typeof part !== 'object') continue;

    if (part.type === 'text' || part.type === 'input_text' || part.type === 'output_text') {
      if (typeof part.text === 'string') {
        parts.push({ type: 'input_text', text: part.text });
      }
      continue;
    }

    if (part.type === 'image_url' || part.type === 'input_image') {
      const imageUrl = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      if (typeof imageUrl === 'string' && imageUrl) {
        parts.push({ type: 'input_image', image_url: imageUrl });
      }
    }
  }

  if (parts.length === 0) {
    parts.push({ type: 'input_text', text: '' });
  }
  return parts;
}

/**
 * Builds a strict Codex-compatible OpenAI Responses API payload.
 * System/developer messages are hoisted to `instructions`, assistant turns use `output_text`,
 * user turns use `input_text` / `input_image`, `store` defaults to false, and unsupported
 * sampling/token parameters are omitted.
 */
export function buildResponsesRequestPayload(options: {
  model: string;
  messages: Array<{ role: string; content: any }>;
  stream: boolean;
  store?: boolean;
}): Record<string, any> {
  const instructionParts: string[] = [];
  const input: Array<Record<string, any>> = [];

  for (const msg of options.messages) {
    const role = (msg.role || '').trim().toLowerCase();
    if (role === 'system' || role === 'developer') {
      const text = extractTextFromContent(msg.content).trim();
      if (text) instructionParts.push(text);
      continue;
    }

    if (role === 'assistant') {
      const text = extractTextFromContent(msg.content);
      if (!text) continue;
      input.push({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text }],
      });
      continue;
    }

    input.push({
      type: 'message',
      role: 'user',
      content: mapUserParts(msg.content),
    });
  }

  const instructions = instructionParts.join('\n\n').trim();
  const payload: Record<string, any> = {
    model: options.model,
    input,
    stream: options.stream,
    store: options.store ?? false,
  };

  if (instructions) {
    payload.instructions = instructions;
  }

  return payload;
}

export function extractResponsesPayload(responseObj: any): ExtractedResponsesPayload {
  if (!responseObj || typeof responseObj !== 'object') {
    return {
      content: '',
      reasoning: '',
      promptTokens: 0,
      completionTokens: 0,
      error: '',
    };
  }

  let error = '';
  if (responseObj.error) {
    error = formatErrorValue(responseObj.error);
  } else if (responseObj.status === 'failed') {
    error =
      formatErrorValue(responseObj.incomplete_details) ||
      formatErrorValue(responseObj.message) ||
      'Responses API 请求失败';
  }

  const usage = responseObj.usage;
  const promptTokens = Number(usage?.input_tokens ?? usage?.prompt_tokens ?? 0) || 0;
  const completionTokens = Number(usage?.output_tokens ?? usage?.completion_tokens ?? 0) || 0;

  let content = '';
  let reasoning = '';

  if (Array.isArray(responseObj.output)) {
    for (const item of responseObj.output) {
      if (!item || typeof item !== 'object') continue;

      if (item.type === 'reasoning') {
        if (Array.isArray(item.summary)) {
          for (const s of item.summary) {
            if (typeof s?.text === 'string' && s.text) {
              reasoning += s.text;
            }
          }
        }
        if (Array.isArray(item.content)) {
          for (const c of item.content) {
            if (typeof c?.text === 'string' && c.text) {
              reasoning += c.text;
            }
          }
        }
        continue;
      }

      if (item.type === 'message' || item.role === 'assistant') {
        if (typeof item.content === 'string') {
          content += item.content;
        } else if (Array.isArray(item.content)) {
          for (const part of item.content) {
            if (!part || typeof part !== 'object') continue;
            if ((part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string') {
              content += part.text;
            } else if (part.type === 'refusal' && typeof part.refusal === 'string') {
              content += part.refusal;
            }
          }
        }
      }
    }
  }

  if (!content && typeof responseObj.output_text === 'string') {
    content = responseObj.output_text;
  }

  return {
    content,
    reasoning,
    promptTokens,
    completionTokens,
    error,
  };
}

export function createResponsesStreamParser() {
  let currentEventType = '';
  let hasSeenSseData = false;
  let hasSeenTextDelta = false;
  let hasEmittedFallbackText = false;
  let hasSeenReasoningDelta = false;
  let hasEmittedFallbackReasoning = false;
  const rawNonSseLines: string[] = [];

  function feedLine(line: string): ResponsesStreamChunk {
    const trimmed = line.trim();

    if (!trimmed) {
      currentEventType = '';
      return {};
    }

    if (trimmed.startsWith(':')) {
      return {};
    }

    if (trimmed.startsWith('event:')) {
      currentEventType = trimmed.slice(6).trim();
      return {};
    }

    if (!trimmed.startsWith('data:')) {
      if (!hasSeenSseData) {
        rawNonSseLines.push(line);
      }
      return {};
    }

    hasSeenSseData = true;
    const dataPayload = trimmed.slice(5).trim();
    if (!dataPayload || dataPayload === '[DONE]') {
      return {};
    }

    let json: any;
    try {
      json = JSON.parse(dataPayload);
    } catch {
      return {};
    }

    const eventType = String(json.type || currentEventType || '');
    const chunk: ResponsesStreamChunk = {};

    if (eventType === 'response.output_text.delta' || eventType === 'response.refusal.delta') {
      if (typeof json.delta === 'string' && json.delta) {
        hasSeenTextDelta = true;
        chunk.delta = json.delta;
      }
      return chunk;
    }

    if (eventType === 'response.output_text.done') {
      if (!hasSeenTextDelta && !hasEmittedFallbackText && typeof json.text === 'string' && json.text) {
        hasEmittedFallbackText = true;
        chunk.delta = json.text;
      }
      return chunk;
    }

    if (eventType === 'response.refusal.done') {
      if (!hasSeenTextDelta && !hasEmittedFallbackText && typeof json.refusal === 'string' && json.refusal) {
        hasEmittedFallbackText = true;
        chunk.delta = json.refusal;
      }
      return chunk;
    }

    if (
      eventType === 'response.reasoning_summary_text.delta' ||
      eventType === 'response.reasoning_text.delta' ||
      eventType === 'response.reasoning.delta'
    ) {
      if (typeof json.delta === 'string' && json.delta) {
        hasSeenReasoningDelta = true;
        chunk.reasoning = json.delta;
      }
      return chunk;
    }

    if (
      eventType === 'response.reasoning_summary_text.done' ||
      eventType === 'response.reasoning_text.done'
    ) {
      if (!hasSeenReasoningDelta && !hasEmittedFallbackReasoning && typeof json.text === 'string' && json.text) {
        hasEmittedFallbackReasoning = true;
        chunk.reasoning = json.text;
      }
      return chunk;
    }

    if (
      eventType === 'response.completed' ||
      eventType === 'response.incomplete' ||
      eventType === 'response.done'
    ) {
      const extracted = extractResponsesPayload(json.response || json);
      if (extracted.promptTokens) chunk.promptTokens = extracted.promptTokens;
      if (extracted.completionTokens) chunk.completionTokens = extracted.completionTokens;
      if (extracted.error) chunk.error = extracted.error;
      if (!hasSeenTextDelta && !hasEmittedFallbackText && extracted.content) {
        hasEmittedFallbackText = true;
        chunk.delta = extracted.content;
      }
      if (!hasSeenReasoningDelta && !hasEmittedFallbackReasoning && extracted.reasoning) {
        hasEmittedFallbackReasoning = true;
        chunk.reasoning = extracted.reasoning;
      }
      return chunk;
    }

    if (eventType === 'response.failed' || eventType === 'error') {
      const errMsg =
        formatErrorValue(json.response?.error) ||
        formatErrorValue(json.error) ||
        formatErrorValue(json.message) ||
        'Responses API 执行失败';
      chunk.error = errMsg;
      return chunk;
    }

    // Fallback: Chat Completions SSE chunk returned by a relay
    const chatDelta = json.choices?.[0]?.delta;
    if (chatDelta) {
      if (typeof chatDelta.reasoning_content === 'string' && chatDelta.reasoning_content) {
        hasSeenReasoningDelta = true;
        chunk.reasoning = chatDelta.reasoning_content;
      } else if (typeof chatDelta.reasoning === 'string' && chatDelta.reasoning) {
        hasSeenReasoningDelta = true;
        chunk.reasoning = chatDelta.reasoning;
      }
      if (typeof chatDelta.content === 'string' && chatDelta.content) {
        hasSeenTextDelta = true;
        chunk.delta = chatDelta.content;
      }
    }

    if (json.usage) {
      chunk.promptTokens = Number(json.usage.input_tokens ?? json.usage.prompt_tokens ?? 0) || 0;
      chunk.completionTokens = Number(json.usage.output_tokens ?? json.usage.completion_tokens ?? 0) || 0;
    }

    if (json.error) {
      chunk.error = formatErrorValue(json.error);
    }

    return chunk;
  }

  function flush(): ResponsesStreamChunk {
    if (!hasSeenSseData && rawNonSseLines.length > 0) {
      const joined = rawNonSseLines.join('\n').trim();
      if (joined) {
        try {
          const json = JSON.parse(joined);
          const extracted = extractResponsesPayload(json.response || json);
          const chunk: ResponsesStreamChunk = {};
          if (!hasSeenTextDelta && !hasEmittedFallbackText && extracted.content) {
            hasEmittedFallbackText = true;
            chunk.delta = extracted.content;
          }
          if (!hasSeenReasoningDelta && !hasEmittedFallbackReasoning && extracted.reasoning) {
            hasEmittedFallbackReasoning = true;
            chunk.reasoning = extracted.reasoning;
          }
          if (extracted.promptTokens) chunk.promptTokens = extracted.promptTokens;
          if (extracted.completionTokens) chunk.completionTokens = extracted.completionTokens;
          if (extracted.error) chunk.error = extracted.error;
          return chunk;
        } catch {
          // Not valid JSON
        }
      }
    }
    return {};
  }

  return { feedLine, flush };
}

export async function readResponsesText(res: Response): Promise<string> {
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('application/json')) {
    const json = await res.json();
    const extracted = extractResponsesPayload((json as any)?.response || json);
    return extracted.content || extracted.reasoning || '';
  }

  const rawText = await res.text();
  const parser = createResponsesStreamParser();
  let content = '';
  let reasoning = '';

  const applyChunk = (chunk: ResponsesStreamChunk) => {
    if (chunk.delta) content += chunk.delta;
    if (chunk.reasoning) reasoning += chunk.reasoning;
  };

  for (const line of rawText.split('\n')) {
    applyChunk(parser.feedLine(line));
  }
  applyChunk(parser.flush());

  return content || reasoning;
}
