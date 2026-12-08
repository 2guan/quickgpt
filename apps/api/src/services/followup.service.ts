import { getModelByIdOrModelId, getPublicModels } from './model.service.js';
import {
  isResponsesChannel,
  getChatUrlCandidates,
  getResponsesUrlCandidates,
  buildResponsesRequestPayload,
  readResponsesText,
} from './upstream-protocol.js';

export async function generateFollowUpSuggestions(
  contextQuestion: string,
  contextAnswer: string,
  modelId?: string
): Promise<string[]> {
  try {
    let targetModel = modelId ? getModelByIdOrModelId(modelId) : undefined;
    if (!targetModel) {
      const publicModels = getPublicModels();
      const textModel = publicModels.find(m => m.capabilities_json.includes('text') && !m.capabilities_json.includes('reasoning'));
      if (textModel) {
        targetModel = getModelByIdOrModelId(textModel.model_id);
      } else if (publicModels[0]) {
        targetModel = getModelByIdOrModelId(publicModels[0].model_id);
      }
    }

    if (!targetModel || !targetModel.channel_base_url || !targetModel.channel_api_key) {
      return [];
    }

    const cleanBaseUrl = targetModel.channel_base_url.replace(/\/+$/, '');
    const useResponsesApi = isResponsesChannel(
      targetModel.channel_type,
      cleanBaseUrl,
      targetModel.channel_config_json
    );
    const upstreamUrls = useResponsesApi
      ? getResponsesUrlCandidates(cleanBaseUrl)
      : getChatUrlCandidates(cleanBaseUrl);
    const apiKey = targetModel.channel_api_key;
    const modelName = targetModel.real_model_id || targetModel.model_id;

    const prompt = `根据用户提问和助手的回答，请直接生成 3 个用户最可能接着提问的简短追问选项。
要求：
1. 每个追问在一行，不带序号、不要多余前缀，无需长篇解释。
2. 简短精炼，不超过 25 个字。
3. 严格输出 3 行。

【用户提问】：${contextQuestion.slice(0, 300)}
【助手回答】：${contextAnswer.slice(0, 500)}`;

    const requestBody = useResponsesApi
      ? buildResponsesRequestPayload({
          model: modelName,
          messages: [
            {
              role: 'system',
              content: '你是一个高效的追问建议生成助手，请严格按要求输出 3 行简短追问。',
            },
            { role: 'user', content: prompt },
          ],
          stream: true,
          store: false,
        })
      : {
          model: modelName,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.6,
          max_tokens: 1000,
        };

    const requestHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      'api-key': apiKey,
      Authorization: `Bearer ${apiKey}`,
    };
    if (useResponsesApi) {
      requestHeaders['Accept'] = 'text/event-stream, application/json';
    }

    let upstreamRes: Response | null = null;

    for (const url of upstreamUrls) {
      try {
        upstreamRes = await fetch(url, {
          method: 'POST',
          headers: requestHeaders,
          body: JSON.stringify(requestBody),
          signal: AbortSignal.timeout(30000), // 30s timeout for deep thinking models
        });

        if (upstreamRes.ok) {
          break;
        }
      } catch {
        // try next candidate url
      }
    }

    if (!upstreamRes || !upstreamRes.ok) return [];

    let rawContent = '';
    if (useResponsesApi) {
      rawContent = await readResponsesText(upstreamRes);
    } else {
      const json = (await upstreamRes.json()) as any;
      rawContent = json.choices?.[0]?.message?.content || json.choices?.[0]?.message?.reasoning_content || '';
    }
    
    const lines = rawContent
      .split('\n')
      .map(l => l.replace(/^[0-9]+[\.、\s\-\*]+/, '').trim())
      .filter(l => l.length > 2 && l.length <= 50);

    return lines.slice(0, 3);
  } catch (err: any) {
    console.warn(`[FollowUp] Suggestion generation failed: ${err.message}`);
    return [];
  }
}
