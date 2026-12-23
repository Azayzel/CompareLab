'use strict';
const { usageTurn } = require('../metrics/usage');

/**
 * Opt-in, dependency-free chat runners. Never stores or logs API keys.
 * Responses are normalized to the comparison engine's variant shape.
 */
const DEFAULT_ENDPOINTS = Object.freeze({
  ollama: 'http://127.0.0.1:11434',
  openai: 'https://api.openai.com/v1'
});
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 180000;

function normalizedEndpoint(provider, supplied) {
  if (!Object.hasOwn(DEFAULT_ENDPOINTS, provider)) throw new Error('Choose Ollama or OpenAI-compatible');
  const raw = String(supplied || DEFAULT_ENDPOINTS[provider]).trim();
  let url;
  try { url = new URL(raw); } catch { throw new Error('Invalid model endpoint URL'); }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('Endpoint URL must not contain credentials, query parameters, or fragments');
  }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname.toLowerCase());
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('Use HTTPS for remote endpoints (HTTP is allowed only on localhost)');
  }
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  return url.toString().replace(/\/$/, '');
}

function intOpt(value, label) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(label + ' must be a positive integer');
  return n;
}

function tempOpt(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 2) throw new Error('Temperature must be between 0 and 2');
  return n;
}

async function readBounded(response) {
  const reader = response.body?.getReader?.();
  if (!reader) throw new Error('Model server returned no response body');
  let bytes = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new Error('Model response exceeded the 2 MiB safety limit');
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return text + decoder.decode();
}

function serverError(status) {
  const hints = {
    400: 'Check the model ID and supported generation settings.',
    401: 'Check the API key for this endpoint.',
    403: 'Check access to the selected model.',
    404: 'Check the endpoint base URL and model ID.',
    413: 'Reduce the prompt or evidence size.',
    429: 'Check your quota or wait before retrying. Disable simultaneous models to reduce request bursts.'
  };
  const hint = hints[status] || (status >= 500 ? 'Check provider availability before retrying.' : '');
  return new Error('Model request failed (HTTP ' + status + ')' + (hint ? ': ' + hint : ''));
}

function getContent(message) {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) {
    return message.content.filter(p => p?.type === 'text' && typeof p.text === 'string')
      .map(p => p.text).join('\n');
  }
  return '';
}

function validateModelInput(input) {
  const provider = String(input.provider || '');
  const endpoint = normalizedEndpoint(provider, input.endpoint);
  const model = String(input.model || '').trim();
  const prompt = String(input.prompt || '');
  const systemPrompt = String(input.systemPrompt || '');
  if (!model) throw new Error('Enter a model ID before running');
  if (!prompt.trim()) throw new Error('Enter a prompt before running');
  if (prompt.length + systemPrompt.length > 150000) throw new Error('Prompt exceeds the 150,000-character limit');
  const context = intOpt(input.contextWindowTokens, 'Context window');
  const maxOutput = intOpt(input.maxOutputTokens, 'Output cap');
  const temperature = tempOpt(input.temperature);
  return { provider, endpoint, model, prompt, systemPrompt, context, maxOutput, temperature };
}

async function runModel(input, { apiKey, fetchImpl = globalThis.fetch, signal, conversation, tools } = {}) {
  const { provider, endpoint, model, prompt, systemPrompt, context, maxOutput, temperature } = validateModelInput(input);
  const toolNames = provider === 'ollama' && conversation ? new Map() : null;
  const messages = conversation ? conversation.map(message => {
    const turn = { role: message.role, content: message.content };
    if (message.role === 'tool') {
      if (toolNames) {
        turn.tool_name = toolNames.get(message.toolCallId);
        if (!turn.tool_name) throw new Error('Tool result has no matching Ollama tool call');
        toolNames.delete(message.toolCallId);
      } else turn.tool_call_id = message.toolCallId;
    } else toolNames?.clear();
    if (message.toolCalls) {
      turn.tool_calls = message.toolCalls.map(call => {
        toolNames?.set(call.callId, call.name);
        return { id: call.callId, type: 'function',
          function: { name: call.name, arguments: provider === 'ollama' ? call.input : JSON.stringify(call.input) } };
      });
    }
    return turn;
  }) : [...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []), { role: 'user', content: prompt }];
  const headers = { 'Content-Type': 'application/json' };
  let target, body;
  if (provider === 'ollama') {
    target = endpoint + '/api/chat';
    const options = {};
    if (context !== null) options.num_ctx = context;
    if (maxOutput !== null) options.num_predict = maxOutput;
    if (temperature !== null) options.temperature = temperature;
    body = { model, messages, stream: false };
    if (Object.keys(options).length) body.options = options;
  } else {
    target = endpoint + '/chat/completions';
    body = { model, messages, stream: false };
    if (maxOutput !== null) {
      const field = input.tokenLimitField === 'max_tokens' ? 'max_tokens' : 'max_completion_tokens';
      body[field] = maxOutput;
    }
    if (temperature !== null) body.temperature = temperature;
    if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
  }
  if (tools?.length) body.tools = tools.map(tool => ({ type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.inputSchema || { type: 'object', properties: {} } } }));
  const start = Date.now();
  const controller = new AbortController();
  const cancel = () => controller.abort(new DOMException('Model request cancelled', 'AbortError'));
  if (signal?.aborted) cancel();
  else signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException('Model request timed out', 'TimeoutError')), REQUEST_TIMEOUT_MS);
  let res;
  let text;
  try {
    controller.signal.throwIfAborted();
    res = await fetchImpl(target, {
      method: 'POST', headers, body: JSON.stringify(body),
      redirect: 'error', signal: controller.signal
    });
    if (!res.ok) throw serverError(res.status);
    text = await readBounded(res);
    controller.signal.throwIfAborted();
  } catch (error) {
    if (signal?.aborted) throw new DOMException('Model request cancelled', 'AbortError');
    if (controller.signal.reason?.name === 'TimeoutError' || error?.name === 'TimeoutError') throw new Error('Model request timed out after 180 seconds');
    if (!res) throw new Error('Could not contact model endpoint: ' + (error?.message || 'connection failed'));
    // The reader has released its lock. Keep the original diagnostic if cleanup also fails.
    try { await res.body?.cancel(); }
    catch { throw new Error(error.message + ' The response stream could not be cancelled.'); }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('Model endpoint returned invalid JSON'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Model endpoint returned an invalid response object');
  if (data.error) throw new Error('Model endpoint reported an error. Check the selected model and provider logs.');
  if (provider === 'ollama' && data.done !== undefined && data.done !== true) {
    throw new Error('Ollama returned an incomplete response. Check that the endpoint supports non-streaming chat.');
  }
  if (provider === 'openai' && !Array.isArray(data.choices)) throw new Error('Model endpoint returned invalid response choices');
  const choice = provider === 'openai' ? data.choices[0] : undefined;
  if (choice?.finish_reason === 'content_filter') {
    throw new Error('The provider filtered this completion. Partial text cannot be compared.');
  }
  if (choice?.message?.refusal) throw new Error('Model refused the request. Partial text cannot be compared.');
  const message = provider === 'ollama' ? data.message : choice?.message;
  const response = getContent(message);
  if (message?.tool_calls != null && !Array.isArray(message.tool_calls)) throw new Error('Model returned an invalid tool call list');
  const toolCalls = tools?.length ? (message?.tool_calls || []).map((call, index) => {
    if (!call || typeof call.function?.name !== 'string' || (provider !== 'ollama' && (typeof call.id !== 'string' || !call.id))) {
      throw new Error('Model returned an invalid tool call');
    }
    let args = call.function?.arguments;
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch { throw new Error('Model returned invalid JSON in tool arguments'); }
    }
    return { callId: call.id || 'call-' + (conversation?.length || 0) + '-' + index, name: call.function?.name, input: args };
  }) : [];
  if (!response.trim() && !toolCalls.length) {
    throw new Error('Model returned no visible text (possibly a tool-only or reasoning-only completion)');
  }
  if (!toolCalls.length && (message?.tool_calls?.length || choice?.finish_reason === 'tool_calls')) {
    throw new Error('Model requested a tool call instead of returning a final response.');
  }
  const counts = provider === 'ollama'
    ? { input: data.prompt_eval_count, output: data.eval_count }
    : { input: data.usage?.prompt_tokens, output: data.usage?.completion_tokens };
  const inputTokens = Number.isSafeInteger(counts.input) && counts.input >= 0 ? counts.input : null;
  const outputTokens = Number.isSafeInteger(counts.output) && counts.output >= 0 ? counts.output : null;
  return {
    provider, model, reportedModel: typeof data.model === 'string' ? data.model : null,
    prompt, response,
    ...(tools ? { toolCalls, requestMessages: conversation } : {}),
    ...(systemPrompt ? { systemPrompt } : {}),
    contextWindowTokens: context,
    contextWindowSource: provider === 'ollama' && context ? 'configured' : (input.contextWindowSource || 'unverified'),
    inputTokens, outputTokens, maxOutputTokens: maxOutput,
    usageTurns: [usageTurn({ model, reportedModel: typeof data.model === 'string' ? data.model : null, inputTokens, outputTokens })],
    finishReason: provider === 'ollama' ? (data.done_reason || null) : (choice?.finish_reason || null),
    temperature, runId: typeof data.id === 'string' ? data.id : null,
    elapsedMs: Date.now() - start
  };
}

module.exports = { runModel, validateModelInput, normalizedEndpoint, DEFAULT_ENDPOINTS };
