const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_BACKEND_CANDIDATES = [
  'http://127.0.0.1:3001',
  'http://localhost:3001',
  'http://127.0.0.1:3000',
  'http://localhost:3000',
];
const BACKEND_STORAGE_KEY = 'mindmirror_backend_url';

const originalFetch = typeof window !== 'undefined' ? window.fetch.bind(window) : null;

let backendBase: string | null = null;
let discovery: Promise<string | null> | null = null;

export function isStaticDeployment(): boolean {
  if (typeof window === 'undefined') return false;
  return /\.github\.io$/i.test(window.location.hostname);
}

function readConfiguredBackend(): string {
  try {
    return (localStorage.getItem(BACKEND_STORAGE_KEY) || '').trim().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function getBackendBase(): string | null {
  return backendBase || readConfiguredBackend() || DEFAULT_BACKEND_CANDIDATES[0] || null;
}

export function apiAsset(path: string): string {
  if (!isStaticDeployment()) return path;
  const base = getBackendBase();
  if (!base) return path;
  return base + (path.startsWith('/') ? path : `/${path}`);
}

async function probeBackend(base: string): Promise<boolean> {
  if (!originalFetch) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await originalFetch(`${base}/api/health`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function discoverBackend(): Promise<string | null> {
  if (discovery) return discovery;
  discovery = (async () => {
    const configured = readConfiguredBackend();
    const candidates = configured ? [configured, ...DEFAULT_BACKEND_CANDIDATES] : DEFAULT_BACKEND_CANDIDATES;
    for (const candidate of Array.from(new Set(candidates))) {
      if (await probeBackend(candidate)) {
        backendBase = candidate;
        return candidate;
      }
    }
    return null;
  })();
  return discovery;
}

function resolveRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function toApiPath(url: string): string | null {
  try {
    const parsed = new URL(url, window.location.href);
    if (parsed.origin !== window.location.origin) return null;
    if (!parsed.pathname.startsWith('/api/')) return null;
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

async function readJsonBody(init?: RequestInit): Promise<any> {
  if (!init?.body) return {};
  if (typeof init.body === 'string') {
    try {
      return JSON.parse(init.body);
    } catch {
      return {};
    }
  }
  return {};
}

const storedKey = (): string => {
  try {
    return (localStorage.getItem('mindmirror_apiKey') || '').trim();
  } catch {
    return '';
  }
};

const pickKey = (raw?: unknown): string =>
  typeof raw === 'string' && raw.trim() && raw !== 'undefined' ? raw.trim() : storedKey();

const DEFAULT_MODELS = ['gemini-3-flash-preview', 'gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-flash-latest'];

function normalizeModel(model?: string): string {
  const clean = String(model || DEFAULT_MODELS[0]).replace(/^models\//, '').trim();
  return clean || DEFAULT_MODELS[0];
}

function contentText(candidates: any[] | undefined): string {
  return (candidates?.[0]?.content?.parts || [])
    .map((part: any) => part?.text || '')
    .filter(Boolean)
    .join('');
}

function toRestPayload(params: any) {
  const config = params?.config || {};
  const body: any = {
    contents: params?.contents ?? [{ role: 'user', parts: [{ text: String(params?.contents || '') }] }],
  };
  if (config.systemInstruction) {
    body.systemInstruction =
      typeof config.systemInstruction === 'string'
        ? { parts: [{ text: config.systemInstruction }] }
        : config.systemInstruction;
  }
  const generationConfig: any = {};
  for (const key of [
    'temperature',
    'topP',
    'topK',
    'maxOutputTokens',
    'candidateCount',
    'stopSequences',
    'presencePenalty',
    'frequencyPenalty',
    'responseMimeType',
    'responseSchema',
    'responseModalities',
    'thinkingConfig',
    'speechConfig',
    'imageConfig',
  ]) {
    if (config[key] !== undefined) generationConfig[key] = config[key];
  }
  if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig;
  if (config.tools) body.tools = config.tools;
  if (config.toolConfig) body.toolConfig = config.toolConfig;
  if (config.safetySettings) body.safetySettings = config.safetySettings;
  return body;
}

async function callGemini(params: any, apiKey: string, stream: boolean): Promise<Response> {
  const model = normalizeModel(params?.model);
  const suffix = stream ? 'streamGenerateContent?alt=sse&' : 'generateContent?';
  const url = `${GEMINI_BASE}/models/${encodeURIComponent(model)}:${suffix}key=${encodeURIComponent(apiKey)}`;
  return originalFetch!(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(toRestPayload(params)),
  });
}

async function generateOnce(params: any, apiKey: string, stream: boolean): Promise<Response> {
  const candidates = Array.from(new Set([normalizeModel(params?.model), ...DEFAULT_MODELS]));
  let lastResponse: Response | null = null;
  for (const model of candidates) {
    const response = await callGemini({ ...params, model }, apiKey, stream);
    if (response.ok) return response;
    lastResponse = response;
    if (![400, 404, 429].includes(response.status)) break;
  }
  return lastResponse!;
}

async function handleGenerate(body: any, stream: boolean): Promise<Response> {
  const key = pickKey(body?.apiKey);
  if (!key) {
    return jsonResponse(
      { error: 'أدخل مفتاح Gemini من إعدادات المنصة أولاً.', code: 'missing_api_key' },
      401,
    );
  }
  const params = body?.params || body;
  const response = await generateOnce(params, key, stream);
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    let message = text;
    try {
      message = JSON.parse(text)?.error?.message || text;
    } catch {
      // keep raw text
    }
    return jsonResponse({ error: message || `Gemini error ${response.status}` }, response.status);
  }
  if (!stream) {
    const data = await response.json();
    return jsonResponse({
      ...data,
      text: contentText(data.candidates),
      data: data.candidates?.[0]?.content?.parts?.find((p: any) => p.inlineData)?.inlineData?.data,
    });
  }
  const reader = response.body?.getReader();
  if (!reader) return jsonResponse({ error: 'Gemini stream unavailable' }, 502);
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  const streamBody = new ReadableStream({
    async start(controller) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            controller.enqueue(encoder.encode(`${line}\n\n`));
          }
        }
        if (buffer.startsWith('data: ')) controller.enqueue(encoder.encode(`${buffer}\n\n`));
      } catch (error: any) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ error: error?.message || 'Stream failed' })}\n\n`),
        );
      } finally {
        controller.close();
      }
    },
    cancel() {
      reader.cancel().catch(() => {});
    },
  });
  return new Response(streamBody, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
  });
}

async function handleModels(body: any): Promise<Response> {
  const key = pickKey(body?.apiKey);
  if (!key) return jsonResponse({ models: DEFAULT_MODELS });
  const response = await originalFetch!(`${GEMINI_BASE}/models?key=${encodeURIComponent(key)}`);
  if (!response.ok) return jsonResponse({ models: DEFAULT_MODELS });
  const data = await response.json().catch(() => ({}));
  const models = (data.models || [])
    .map((model: any) => String(model?.name || '').replace(/^models\//, ''))
    .filter(Boolean);
  return jsonResponse({ models: Array.from(new Set([...models, ...DEFAULT_MODELS])).sort() });
}

function savedImages(): any[] {
  try {
    const raw = localStorage.getItem('mindmirror_static_saved_images');
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeSavedImages(images: any[]) {
  try {
    localStorage.setItem('mindmirror_static_saved_images', JSON.stringify(images));
  } catch {
    // ignore storage quota errors
  }
}

async function handleSavedImages(path: string, init?: RequestInit): Promise<Response> {
  const images = savedImages();
  if (path === '/api/saved-images' && (!init?.method || init.method === 'GET')) {
    return jsonResponse({ savedImages: images });
  }
  if (path === '/api/saved-images' && init?.method === 'POST') {
    const body = await readJsonBody(init);
    const record = {
      id: `static-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      title: body.title || 'صورة محفوظة',
      imageUrl: body.imageUrl,
      sourceDomain: body.sourceDomain || 'أرشيف شخصي',
      sourceUri: body.sourceUri || body.imageUrl,
      description: body.description || '',
      category: body.category || 'ويب',
      savedAt: new Date().toISOString(),
    };
    const next = [record, ...images].slice(0, 120);
    writeSavedImages(next);
    return jsonResponse({ savedImages: next });
  }
  if (path.startsWith('/api/saved-images/') && init?.method === 'DELETE') {
    const id = decodeURIComponent(path.split('/').pop() || '');
    const next = images.filter((item) => item.id !== id);
    writeSavedImages(next);
    return jsonResponse({ savedImages: next });
  }
  return jsonResponse({ savedImages: images });
}

const localHandlers: Record<string, (path: string, init?: RequestInit) => Promise<Response>> = {
  '/api/health': async () =>
    jsonResponse({
      status: 'healthy',
      service: 'MindMirror Static',
      version: 'static',
      environment: 'static',
      uptimeSeconds: 0,
      timestamp: new Date().toISOString(),
      pwa: {
        active: true,
        manifest: `${import.meta.env.BASE_URL}manifest.json`,
        serviceWorker: `${import.meta.env.BASE_URL}sw.js`,
      },
    }),
  '/api/key-pool-status': async () =>
    jsonResponse({
      hasEnvironmentKey: false,
      systemKeysCount: 0,
      activeKeysInPool: storedKey() ? 1 : 0,
      keysInCooldown: 0,
      defaultModel: DEFAULT_MODELS[0],
    }),
  '/api/app-build-version': async () => jsonResponse({ version: 'static', buildTime: 'static' }),
  '/api/models': async (_path, init) => handleModels(await readJsonBody(init)),
  '/api/generate': async (_path, init) => handleGenerate(await readJsonBody(init), false),
  '/api/generate-stream': async (_path, init) => handleGenerate(await readJsonBody(init), true),
  '/api/saved-images': async (path, init) => handleSavedImages(path, init),
};

async function handleLocal(path: string, init?: RequestInit): Promise<Response> {
  const clean = path.split('?')[0];
  const handler = localHandlers[clean];
  if (handler) return handler(path, init);
  if (clean.startsWith('/api/saved-images/')) return handleSavedImages(clean, init);
  return jsonResponse(
    {
      error: 'هذه الميزة تحتاج إلى تشغيل الخادم المحلي للمنصة على المنفذ 3001.',
      code: 'backend_required',
      hint: 'شغّل start-all-3001-3004.sh ثم أعد تحميل الصفحة.',
    },
    503,
  );
}

function rewriteToBackend(url: string, protocol: 'http' | 'ws'): string {
  const base = getBackendBase();
  if (!base) return url;
  try {
    const parsed = new URL(url, window.location.href);
    if (parsed.origin === window.location.origin && (parsed.pathname.startsWith('/api/') || parsed.pathname === '/live')) {
      const target = new URL(base);
      const scheme = protocol === 'ws' ? (target.protocol === 'https:' ? 'wss:' : 'ws:') : target.protocol;
      return `${scheme}//${target.host}${parsed.pathname}${parsed.search}`;
    }
  } catch {
    // ignore
  }
  return url;
}

function patchRealtime() {
  if (typeof window === 'undefined') return;
  const NativeEventSource = window.EventSource;
  if (NativeEventSource) {
    const Wrapped = function (this: any, url: string, options?: EventSourceInit) {
      return new NativeEventSource(rewriteToBackend(url, 'http'), options);
    } as any;
    Wrapped.prototype = NativeEventSource.prototype;
    (window as any).EventSource = Wrapped;
  }

  const NativeWebSocket = window.WebSocket;
  if (NativeWebSocket) {
    const Wrapped = function (this: any, url: string | URL, protocols?: string | string[]) {
      return new NativeWebSocket(rewriteToBackend(String(url), 'ws'), protocols);
    } as any;
    Wrapped.prototype = NativeWebSocket.prototype;
    Wrapped.CONNECTING = 0;
    Wrapped.OPEN = 1;
    Wrapped.CLOSING = 2;
    Wrapped.CLOSED = 3;
    (window as any).WebSocket = Wrapped;
  }
}

export function installStaticBridge(): void {
  if (!isStaticDeployment() || !originalFetch) return;

  patchRealtime();
  discoverBackend().catch(() => {});

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = resolveRequestUrl(input);
    const apiPath = toApiPath(url);

    if (!apiPath) {
      return originalFetch(input, init);
    }

    if (!backendBase) await discoverBackend();
    if (backendBase) {
      try {
        return await originalFetch(`${backendBase}${apiPath}`, init);
      } catch {
        backendBase = null;
      }
    }

    try {
      return await handleLocal(apiPath, init);
    } catch (error: any) {
      return jsonResponse({ error: error?.message || 'فشل الاتصال بالمحرك الذكي.' }, 500);
    }
  };
}
