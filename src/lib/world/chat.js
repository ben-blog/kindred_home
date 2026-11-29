import { applyReplyToContent, normalizeReply } from '../chat-reply.js';
import { CONTINUE_PROMPT, createContinueLimiter } from '../chat-continue.js';
import { chatMedia } from '../chat-media.js';
import { CHAT_MAX_MESSAGES, CHAT_MAX_TEXT, clampChatText } from '../chat-compose.js';
import { upstreamTokens, clientAddress, createLimiter, sameOrigin } from '../proxy.js';
import { requireLeader } from './auth.js';
import { httpsOrigin, worldConfig } from './env.js';
import { corsHeaders, guard, json, readJson } from './http.js';
import { parseTrace } from './memory.js';
import { resolveExpression } from './mood.js';
import { perceiveChat } from './perception.js';
import { createWorldStore } from './store.js';

export const CHAT_BODY_LIMIT = 2_500_000;
export const CHAT_RATE_LIMIT = 20;
export const CHAT_RATE_WINDOW_MS = 60_000;
export const CHAT_TIMEOUT_MS = 55_000;
const MAX_PLAN = 4000;
const SESSION = /^[a-zA-Z0-9-]{1,64}$/;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TOKEN = /^[\x21-\x7E]{1,4096}$/;
const CHAT_PATH = /^\/api\/[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:[_-][a-z0-9]+)*)+$/;

const sharedContinueLimiter = createContinueLimiter();
const sharedLimiter = createLimiter({ limit: CHAT_RATE_LIMIT, windowMs: CHAT_RATE_WINDOW_MS });

export function chatRoutes(characters) {
  const routes = new Map();
  for (const character of Array.isArray(characters) ? characters : []) {
    const route = routeFrom(character);
    if (!route || routes.has(route.slug)) continue;
    routes.set(route.slug, route);
  }
  return routes;
}

export function handleWorldChat(request, options = {}) {
  return guard(() => dispatch(request, options));
}

async function dispatch(request, options) {
  const env = options.env ?? process.env;
  const config = worldConfig(env);
  if (!config) return json(503, { error: 'unavailable' });
  const canon = options.canon;
  if (!canon?.world?.id || !Array.isArray(canon.characters)) {
    return json(503, { error: 'unavailable' });
  }
  const cors = corsHeaders(request, sameOrigin);

  if (request.method === 'OPTIONS') {
    if (!sameOrigin(request)) return json(403, { error: 'forbidden' });
    return new Response(null, {
      status: 204,
      headers: {
        ...cors,
        'access-control-allow-methods': 'POST',
        'access-control-allow-headers': 'content-type',
        'access-control-max-age': '600',
        'cache-control': 'no-store',
      },
    });
  }
  if (request.method !== 'POST') {
    return json(405, { error: 'method not allowed' }, { allow: 'POST', ...cors });
  }
  if (!sameOrigin(request)) return json(403, { error: 'forbidden' });

  const limiter = options.limiter ?? sharedLimiter;
  const now = options.now ?? Date.now;
  const ip = clientAddress(request);
  if (!limiter.allow(ip, now())) {
    return json(429, { error: 'too many requests' }, { 'retry-after': '60', ...cors });
  }

  const leader = await requireLeader(request, config, options);
  if (!leader.ok) {
    return json(leader.status, { error: leader.error }, cors, leader.cookies ?? []);
  }

  const slug = typeof options.slug === 'string' ? options.slug : '';
  if (!SLUG.test(slug)) return json(404, { error: 'not found' }, cors, leader.cookies);
  const route = chatRoutes(canon.characters).get(slug);
  if (!route) return json(404, { error: 'not found' }, cors, leader.cookies);

  const origin = httpsOrigin(env[route.upstream]);
  const token = env[route.token];
  if (!origin || typeof token !== 'string' || !TOKEN.test(token)) {
    return json(503, { error: 'unavailable' }, cors, leader.cookies);
  }

  const read = await readJson(request, CHAT_BODY_LIMIT);
  if (read.error) return json(read.status, { error: read.error }, cors, leader.cookies);
  const parsed = normalizeChat(read.value);
  if (!parsed) return json(400, { error: 'bad request' }, cors, leader.cookies);

  const continueLimiter = options.continueLimiter ?? sharedContinueLimiter;
  if (!continueLimiter.allow(parsed.sessionId || ip, parsed.continue, now())) {
    return json(
      429,
      { error: 'too many requests' },
      { 'retry-after': '60', ...cors },
      leader.cookies
    );
  }

  const payload = { messages: parsed.messages };
  if (parsed.continue) payload.continue = true;
  if (allowLeaderAdultMode({ slug, isLeader: true, requested: parsed.leaderAdultMode })) {
    payload.leaderAdultMode = true;
  }
  if (parsed.sessionId) payload.sessionId = parsed.sessionId;
  if (route.chatUser) payload.userId = route.chatUser;
  if (parsed.plan) payload.currentPlan = parsed.plan;
  if (parsed.forceWebSearch) payload.forceWebSearch = true;

  const fetchImpl = options.fetch ?? globalThis.fetch;
  // Leader session only, checked above. Numbers and one bool for the agent.
  // A failed warmth queue does not stop the reply. See perceiveChat.
  const perceived = await perceiveChat({
    store: options.store ?? createWorldStore(config, fetchImpl),
    canon,
    slug,
    now: new Date(now()),
    leader: true,
  });
  if (perceived.worldState) payload.world_state = perceived.worldState;
  const vitals = options.vitals ? numbersOf(options.vitals) : perceived.vitals;
  const headers = new Headers();
  headers.set('content-type', 'application/json; charset=utf-8');
  headers.set('accept', 'text/event-stream');
  headers.set('authorization', `Bearer ${token}`);
  headers.set('x-admin-key', token);
  headers.set('x-trace', '1');

  let upstream;
  try {
    upstream = await fetchImpl(`${origin}${route.path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(options.timeoutMs ?? CHAT_TIMEOUT_MS),
      redirect: 'manual',
      cache: 'no-store',
    });
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError';
    return json(timedOut ? 504 : 502, { error: 'unavailable' }, cors, leader.cookies);
  }

  const type = upstream.headers.get('content-type') || '';
  if (!upstream.ok || !upstream.body || !type.includes('text/event-stream')) {
    await upstream.body?.cancel().catch(() => {});
    return json(502, { error: 'unavailable' }, cors, leader.cookies);
  }

  const responseHeaders = new Headers({
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    'x-accel-buffering': 'no',
    'x-content-type-options': 'nosniff',
    ...cors,
  });
  for (const cookie of leader.cookies ?? []) responseHeaders.append('set-cookie', cookie);
  return new Response(rewriteSse(upstream.body, vitals), { status: 200, headers: responseHeaders });
}

function routeFrom(character) {
  if (!character || (character.status !== 'active' && character.status !== 'archived')) return null;
  const agent = character.agent;
  if (!agent || typeof agent.chat !== 'string' || !CHAT_PATH.test(agent.chat)) return null;
  if (!Object.hasOwn(upstreamTokens, agent.upstream)) return null;
  if (typeof character.slug !== 'string' || !SLUG.test(character.slug)) return null;
  if (!agent.chat.startsWith(`/api/${character.slug}/`)) return null;
  const chatUser = typeof agent.chatUser === 'string' ? agent.chatUser : '';
  return {
    slug: character.slug,
    upstream: agent.upstream,
    token: upstreamTokens[agent.upstream],
    path: agent.chat,
    memory: memoryPath(character.slug, agent.memory),
    chatUser,
  };
}

function memoryPath(slug, value) {
  if (typeof value !== 'string' || !CHAT_PATH.test(value)) return '';
  if (!value.startsWith(`/api/${slug}/`)) return '';
  return value;
}

function messageShape(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return null;
  if (Object.keys(message).some((key) => key !== 'role' && key !== 'content')) return null;
  if (message.role !== 'user' && message.role !== 'assistant') return null;
  if (typeof message.content === 'string') return message;
  if (!Array.isArray(message.content) || message.content.length < 1 || message.content.length > 2)
    return null;
  let texts = 0;
  let images = 0;
  for (const part of message.content) {
    if (!part || typeof part !== 'object' || Array.isArray(part)) return null;
    if (part.type === 'text') {
      if (
        ++texts > 1 ||
        Object.keys(part).some((k) => !['type', 'text'].includes(k)) ||
        typeof part.text !== 'string' ||
        part.text.length > CHAT_MAX_TEXT
      )
        return null;
    } else if (part.type === 'image') {
      const source = part.source;
      if (
        message.role !== 'user' ||
        ++images > 1 ||
        Object.keys(part).some((k) => !['type', 'source'].includes(k)) ||
        !source ||
        typeof source !== 'object' ||
        Array.isArray(source) ||
        Object.keys(source).some((k) => !['type', 'media_type', 'data'].includes(k)) ||
        source.type !== 'base64' ||
        !['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(source.media_type) ||
        typeof source.data !== 'string' ||
        !source.data.length ||
        source.data.length > 1_900_000 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(source.data)
      )
        return null;
    } else return null;
  }
  if (!images && !message.content.some((part) => part.text?.trim())) return null;
  return message;
}

export function allowLeaderAdultMode({ slug, isLeader, requested }) {
  return slug === 'dred' && isLeader === true && requested === true;
}

function normalizeChat(body) {
  const keys = Object.keys(body);
  if (
    !keys.includes('messages') ||
    keys.some(
      (key) =>
        ![
          'messages',
          'sessionId',
          'plan',
          'forceWebSearch',
          'reply_to',
          'continue',
          'leaderAdultMode',
        ].includes(key)
    )
  ) {
    return null;
  }
  if (Object.hasOwn(body, 'continue') && typeof body.continue !== 'boolean') return null;
  const continuing = body.continue === true;
  if (!Array.isArray(body.messages) || body.messages.length === 0) return null;
  let imageCount = 0;
  for (const message of body.messages) {
    if (!messageShape(message)) return null;
    if (Array.isArray(message.content))
      imageCount += message.content.filter((part) => part.type === 'image').length;
  }
  if (imageCount > 4) return null;
  const window = body.messages.slice(-CHAT_MAX_MESSAGES);
  const messages = [];
  for (let index = 0; index < window.length; index += 1) {
    const message = messageShape(window[index]);
    if (!message) return null;
    const last = index === window.length - 1;
    if (Array.isArray(message.content)) {
      if (last && message.role !== (continuing ? 'assistant' : 'user')) return null;
      messages.push({
        role: message.role,
        content: message.content.filter((part) => part.type !== 'text' || part.text.trim()),
      });
      continue;
    }
    const content = message.content.trim();
    if (last) {
      if (message.role !== (continuing ? 'assistant' : 'user') || !content) return null;
      if (!continuing && content.length > CHAT_MAX_TEXT) return null;
      messages.push({ role: message.role, content: clampChatText(content, CHAT_MAX_TEXT) });
      continue;
    }
    if (!content) continue;
    messages.push({ role: message.role, content: clampChatText(content, CHAT_MAX_TEXT) });
  }
  if (!messages.length) return null;
  if (continuing) messages.push({ role: 'user', content: CONTINUE_PROMPT });
  let forceWebSearch = false;
  if (body.forceWebSearch != null) {
    if (typeof body.forceWebSearch !== 'boolean') return null;
    forceWebSearch = body.forceWebSearch;
  }
  let sessionId = '';
  if (body.sessionId != null) {
    if (typeof body.sessionId !== 'string' || !SESSION.test(body.sessionId)) return null;
    sessionId = body.sessionId;
  }
  let plan;
  if (body.plan != null) {
    if (!body.plan || typeof body.plan !== 'object' || Array.isArray(body.plan)) return null;
    let encoded;
    try {
      encoded = JSON.stringify(body.plan);
    } catch {
      return null;
    }
    if (encoded.length > MAX_PLAN) return null;
    plan = JSON.parse(encoded);
  }
  if (Object.hasOwn(body, 'reply_to')) {
    const reply = normalizeReply(body.reply_to);
    if (reply === null) return null;
    if (continuing) return null;
    messages.at(-1).content = applyReplyToContent(messages.at(-1).content, reply);
  }
  let leaderAdultMode = false;
  if (Object.hasOwn(body, 'leaderAdultMode')) {
    if (typeof body.leaderAdultMode !== 'boolean') return null;
    leaderAdultMode = body.leaderAdultMode;
  }
  return { messages, sessionId, plan, forceWebSearch, continue: continuing, leaderAdultMode };
}

function numbersOf(value) {
  if (!value || typeof value !== 'object') return {};
  const out = {};
  if (typeof value.energy === 'number' && Number.isFinite(value.energy)) out.energy = value.energy;
  if (typeof value.mood === 'number' && Number.isFinite(value.mood)) out.mood = value.mood;
  return out;
}

export function rewriteSse(body, vitals = {}) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  const state = { reply: '', ...numbersOf(vitals) };
  return new ReadableStream({
    async start(controller) {
      const reader = body.getReader();
      const write = (block) => {
        const encoded = renderBlock(block, state);
        if (encoded) controller.enqueue(encoder.encode(encoded));
      };
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
          const parts = buffer.split('\n\n');
          buffer = parts.pop() ?? '';
          for (const part of parts) write(part);
        }
        buffer += decoder.decode();
        if (buffer.trim()) write(buffer);
      } catch {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ type: 'error', message: 'unavailable' })}\n\n`)
        );
      } finally {
        controller.close();
      }
    },
  });
}

function renderBlock(block, state) {
  const lines = block
    .split('\n')
    .map((item) => item.trim())
    .filter(Boolean);
  const eventName =
    lines
      .find((item) => item.startsWith('event:'))
      ?.slice(6)
      .trim() || '';
  const line = lines.find((item) => item.startsWith('data:'));
  if (!line) {
    const commentLines = lines.filter((item) => item.startsWith(':'));
    return commentLines.length ? `${commentLines.join('\n')}\n\n` : '';
  }
  let data;
  try {
    data = JSON.parse(line.slice(line.indexOf(':') + 1).trim());
  } catch {
    return '';
  }
  if (!data || typeof data !== 'object') return '';
  if (data.type === 'token' && typeof data.text === 'string') {
    state.reply += data.text;
    return `data: ${JSON.stringify({ type: 'token', text: data.text })}\n\n`;
  }
  if (data.type === 'done') {
    const agentLabel = data.mood || data.emotion || '';
    const expression = resolveExpression({
      text: state.reply,
      agentLabel,
      energy: state.energy,
      mood: state.mood,
    });
    const done = { type: 'done', expression };
    const media = chatMedia(data.media);
    if (media) done.media = media;
    if (state.mood != null || state.energy != null) {
      done.world = {};
      if (state.mood != null) done.world.mood = state.mood;
      if (state.energy != null) done.world.energy = state.energy;
    }
    if (typeof data.sessionId === 'string' && SESSION.test(data.sessionId))
      done.sessionId = data.sessionId;
    if (data.plan && typeof data.plan === 'object' && !Array.isArray(data.plan)) {
      const encoded = JSON.stringify(data.plan);
      if (encoded.length <= MAX_PLAN) done.plan = JSON.parse(encoded);
    }
    return `data: ${JSON.stringify(done)}\n\n`;
  }
  if (data.type === 'error') {
    return `data: ${JSON.stringify({ type: 'error', message: 'unavailable' })}\n\n`;
  }
  if (eventName === 'trace' || data.type === 'trace' || data.stage) {
    const trace = parseTrace(data);
    if (!trace) return '';
    return `data: ${JSON.stringify(trace)}\n\n`;
  }
  return '';
}
