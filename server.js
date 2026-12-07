require('dotenv').config();

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const nodemailer = require('nodemailer');

const HOST = '0.0.0.0';
const PORT = Number(process.env.PORT) || 3000;
const NEWS_REFRESH_INTERVAL_MS = Number(process.env.NEWS_REFRESH_INTERVAL_MS) || 900_000;
const DEFAULT_FRONTEND_ORIGINS = [
  'null',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5500',
  'http://127.0.0.1:5500'
];
const FRONTEND_ORIGINS = new Set(
  (process.env.FRONTEND_ORIGINS
    ? process.env.FRONTEND_ORIGINS.split(',')
    : DEFAULT_FRONTEND_ORIGINS)
    .map((origin) => origin.trim())
    .filter(Boolean)
);
const REQUEST_TIMEOUT_MS = 12_000;
const MAX_RESPONSE_BYTES = 3_000_000;
const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const DATA_FILE = path.join(DATA_DIR, 'app-data.json');
const SESSION_COOKIE = 'pn_session';
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;
const scrypt = promisify(crypto.scrypt);
const USE_GNEWS = process.env.NEWS_PROVIDER?.trim().toLowerCase() === 'gnews';
const API_KEY = [
  process.env.GNEWS_API_KEY,
  process.env.GNews_API_KEY,
  process.env.gnews_api_key,
  process.env.Gnews_api_key
].find((value) => typeof value === 'string' && value.trim())?.trim();
const categories = [
  { id: 'ghana', label: 'Ghana', query: 'Ghana news', rssQuery: 'Ghana news', country: 'gh' },
  { id: 'world', label: 'World', query: 'international news', rssQuery: 'world news', bingQuery: 'global news' },
  { id: 'business', label: 'Business', query: 'business Ghana', rssQuery: 'Ghana business', country: 'gh' },
  { id: 'sports', label: 'Sports', query: 'sports Ghana football', rssQuery: 'Ghana sports', country: 'gh' },
  { id: 'technology', label: 'Technology', query: 'technology Ghana', rssQuery: 'Ghana technology', country: 'gh' }
];

let cachedNews = null;
let lastFetchAt = 0;
let refreshInProgress = null;
let appData = {
  users: [],
  sessions: [],
  supportMessages: [],
  donations: [],
  passwordResetTokens: [],
  emailVerificationTokens: [],
  analytics: []
};
let saveAppDataInProgress = Promise.resolve();
let appDataLoaded = false;
let appDataLoading = null;
let supportEmailTransport = null;
const searchCache = new Map();
const searchInProgress = new Map();
const SEARCH_CACHE_TTL_MS = 5 * 60_000;
const SEARCH_CACHE_LIMIT = 50;
const rateLimitWindows = new Map();
const RATE_LIMIT_WINDOW_MS = 60_000;

function applySecurityHeaders(response) {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  response.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
}

function isRateLimited(request, scope, limit) {
  const ip = getRequestIp(request);
  const key = `${scope}:${ip}`;
  const now = Date.now();
  const window = rateLimitWindows.get(key);
  if (!window || window.expiresAt <= now) {
    rateLimitWindows.set(key, { count: 1, expiresAt: now + RATE_LIMIT_WINDOW_MS });
    return false;
  }
  window.count += 1;
  return window.count > limit;
}

function getSupportEmailConfig() {
  const user = process.env.GMAIL_USER?.trim().toLowerCase();
  const password = process.env.GMAIL_APP_PASSWORD?.replace(/\s/g, '');
  const recipient = (process.env.SUPPORT_EMAIL_TO || user || '').trim();
  if (!user || !password || !recipient ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(user) ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
    const error = new Error('Email delivery is not configured. Set Google Apps Script delivery variables or Gmail SMTP credentials in the server environment.');
    error.statusCode = 503;
    throw error;
  }
  return { user, password, recipient };
}

async function sendViaGoogleAppsScript(ticket, endpoint, secret) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ ...ticket, secret }),
    signal: AbortSignal.timeout(15_000)
  });
  const responseBody = await response.text();
  if (Buffer.byteLength(responseBody, 'utf8') > 10_000) {
    throw new Error('Google Apps Script returned an oversized response.');
  }
  let result;
  try {
    result = JSON.parse(responseBody);
  } catch {
    throw new Error('Google Apps Script returned an unreadable response.');
  }
  if (!response.ok || !result || typeof result !== 'object' || result.ok !== true) {
    throw new Error(result && typeof result.error === 'string'
      ? result.error
      : `Google Apps Script returned HTTP ${response.status}.`);
  }
}

async function sendSupportEmail(ticket) {
  const scriptUrl = process.env.GOOGLE_APPS_SCRIPT_URL?.trim();
  const scriptSecret = process.env.GOOGLE_APPS_SCRIPT_SECRET?.trim();
  if (scriptUrl || scriptSecret) {
    if (!scriptUrl || !scriptSecret) {
      const error = new Error('Set both GOOGLE_APPS_SCRIPT_URL and GOOGLE_APPS_SCRIPT_SECRET to enable Gmail Apps Script delivery.');
      error.statusCode = 503;
      throw error;
    }
    let endpoint;
    try {
      endpoint = new URL(scriptUrl);
    } catch {
      const error = new Error('GOOGLE_APPS_SCRIPT_URL must be a valid Google Apps Script web app URL.');
      error.statusCode = 503;
      throw error;
    }
    if (endpoint.protocol !== 'https:' || endpoint.hostname !== 'script.google.com' ||
      !endpoint.pathname.startsWith('/macros/s/')) {
      const error = new Error('GOOGLE_APPS_SCRIPT_URL must be an HTTPS Google Apps Script web app URL.');
      error.statusCode = 503;
      throw error;
    }
    await sendViaGoogleAppsScript(ticket, endpoint.href, scriptSecret);
    return;
  }

  const { user, password, recipient } = getSupportEmailConfig();
  if (!supportEmailTransport) {
    supportEmailTransport = nodemailer.createTransport({
      service: 'gmail',
      auth: { user, pass: password },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000
    });
  }
  await supportEmailTransport.sendMail({
    from: `PulseNews Support <${user}>`,
    to: recipient,
    replyTo: { name: ticket.name, address: ticket.email },
    subject: `PulseNews support: ${ticket.subject}`,
    text: [
      `Name: ${ticket.name}`,
      `Email: ${ticket.email}`,
      `Subject: ${ticket.subject}`,
      `Reference: ${ticket.id}`,
      `Received: ${ticket.createdAt}`,
      '',
      ticket.message
    ].join('\n')
  });
}

async function sendAccountEmail(to, subject, text) {
  const { user, password, recipient } = getSupportEmailConfig();
  if (!supportEmailTransport) {
    supportEmailTransport = nodemailer.createTransport({
      service: 'gmail',
      auth: { user, pass: password },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000
    });
  }
  await supportEmailTransport.sendMail({
    from: `PulseNews <${user}>`,
    to,
    subject,
    text
  });
}

async function loadAppData() {
  if (appDataLoaded) return;
  if (!appDataLoading) {
    appDataLoading = (async () => {
      try {
        const savedData = JSON.parse(await fs.promises.readFile(DATA_FILE, 'utf8'));
        appData = {
          users: Array.isArray(savedData.users) ? savedData.users : [],
          sessions: Array.isArray(savedData.sessions) ? savedData.sessions : [],
          supportMessages: Array.isArray(savedData.supportMessages) ? savedData.supportMessages : [],
          donations: Array.isArray(savedData.donations) ? savedData.donations : [],
          passwordResetTokens: Array.isArray(savedData.passwordResetTokens) ? savedData.passwordResetTokens : [],
          emailVerificationTokens: Array.isArray(savedData.emailVerificationTokens) ? savedData.emailVerificationTokens : [],
          analytics: Array.isArray(savedData.analytics) ? savedData.analytics : []
        };
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        await fs.promises.mkdir(DATA_DIR, { recursive: true });
      }
      appDataLoaded = true;
    })().catch((error) => {
      appDataLoading = null;
      throw error;
    });
  }
  await appDataLoading;
}

function saveAppData() {
  const snapshot = JSON.stringify(appData);
  saveAppDataInProgress = saveAppDataInProgress.then(async () => {
    await fs.promises.mkdir(DATA_DIR, { recursive: true });
    const temporaryFile = `${DATA_FILE}.${process.pid}.tmp`;
    await fs.promises.writeFile(temporaryFile, snapshot, { mode: 0o600 });
    await fs.promises.rename(temporaryFile, DATA_FILE);
  });
  return saveAppDataInProgress;
}

function getRequestIp(request) {
  return request.socket.remoteAddress || 'unknown';
}

function setSessionCookie(response, request, token) {
  const secure = request.socket.encrypted || request.headers['x-forwarded-proto'] === 'https';
  response.setHeader('Set-Cookie',
    `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}${secure ? '; Secure' : ''}`);
}

function clearSessionCookie(response, request) {
  response.setHeader('Set-Cookie',
    `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${request.socket.encrypted || request.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`);
}

function getSessionToken(request) {
  const cookie = request.headers.cookie || '';
  const match = cookie.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(`${SESSION_COOKIE}=`));
  return match ? match.slice(SESSION_COOKIE.length + 1) : '';
}

function publicUser(user) {
  return { id: user.id, name: user.name, email: user.email, emailVerified: Boolean(user.emailVerified) };
}

function findSessionUser(request) {
  const token = getSessionToken(request);
  if (!token) return null;
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const session = appData.sessions.find((item) => item.tokenHash === tokenHash && item.expiresAt > Date.now());
  return session ? appData.users.find((user) => user.id === session.userId) || null : null;
}

async function createSession(response, request, user) {
  const token = crypto.randomBytes(32).toString('base64url');
  appData.sessions = appData.sessions.filter((session) => session.expiresAt > Date.now());
  appData.sessions.push({
    tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
    userId: user.id,
    expiresAt: Date.now() + SESSION_MAX_AGE_SECONDS * 1000
  });
  await saveAppData();
  setSessionCookie(response, request, token);
}

async function readJsonBody(request, maxBytes = 10_000) {
  const chunks = [];
  let byteLength = 0;
  for await (const chunk of request) {
    byteLength += chunk.length;
    if (byteLength > maxBytes) {
      const error = new Error('Request body is too large.');
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('Request body must be a JSON object.');
    }
    return body;
  } catch {
    const error = new Error('Request body must be a valid JSON object.');
    error.statusCode = 400;
    throw error;
  }
}

async function handleAuthRequest(request, response, pathname) {
  await loadAppData();
  if (pathname === '/api/auth/forgot' && request.method === 'POST') {
    if (isRateLimited(request, 'auth-forgot', 5)) {
      sendJson(response, 429, { error: 'Too many password reset requests. Please try again later.' });
      return true;
    }
    const body = await readJsonBody(request);
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const user = appData.users.find((item) => item.email === email);
    if (user) {
      const token = crypto.randomBytes(32).toString('base64url');
      appData.passwordResetTokens = appData.passwordResetTokens
        .filter((item) => item.expiresAt > Date.now())
        .filter((item) => item.userId !== user.id)
        .slice(-200);
      appData.passwordResetTokens.push({
        tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
        userId: user.id,
        expiresAt: Date.now() + 60 * 60 * 1000
      });
      await saveAppData();
      const publicOrigin = process.env.PUBLIC_APP_URL?.trim().replace(/\/+$/, '') ||
        'https://pulsenews-phwt.onrender.com';
      try {
        await sendAccountEmail(
          email,
          'Reset your PulseNews password',
          `Reset your password using this link:\n\n${publicOrigin}/reset?token=${encodeURIComponent(token)}\n\nThis link expires in one hour.`
        );
      } catch (error) {
        console.error(`Password reset email failed: ${error.message}`);
      }
    }
    sendJson(response, 200, { requested: true });
    return true;
  }
  if (pathname === '/api/auth/reset' && request.method === 'POST') {
    if (isRateLimited(request, 'auth-reset', 10)) {
      sendJson(response, 429, { error: 'Too many reset attempts. Please try again later.' });
      return true;
    }
    const body = await readJsonBody(request);
    const token = typeof body.token === 'string' ? body.token.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!token || password.length < 8 || password.length > 128) {
      sendJson(response, 400, { error: 'Enter a valid reset link and a password between 8 and 128 characters.' });
      return true;
    }
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const reset = appData.passwordResetTokens.find((item) =>
      item.tokenHash === tokenHash && item.expiresAt > Date.now());
    if (!reset) {
      sendJson(response, 400, { error: 'This password reset link is invalid or has expired.' });
      return true;
    }
    const user = appData.users.find((item) => item.id === reset.userId);
    if (!user) {
      sendJson(response, 400, { error: 'This password reset link is invalid.' });
      return true;
    }
    const salt = crypto.randomBytes(16);
    const passwordHash = await scrypt(password, salt, 64);
    user.passwordSalt = salt.toString('hex');
    user.passwordHash = passwordHash.toString('hex');
    appData.passwordResetTokens = appData.passwordResetTokens.filter((item) => item.tokenHash !== tokenHash);
    appData.sessions = appData.sessions.filter((session) => session.userId !== user.id);
    await saveAppData();
    sendJson(response, 200, { reset: true });
    return true;
  }
  if (pathname === '/api/auth/verify' && request.method === 'POST') {
    if (isRateLimited(request, 'auth-verify', 10)) {
      sendJson(response, 429, { error: 'Too many verification attempts. Please try again later.' });
      return true;
    }
    const body = await readJsonBody(request);
    const token = typeof body.token === 'string' ? body.token.trim() : '';
    if (!token) {
      sendJson(response, 400, { error: 'Enter a valid verification link.' });
      return true;
    }
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const verification = appData.emailVerificationTokens.find((item) =>
      item.tokenHash === tokenHash && item.expiresAt > Date.now());
    if (!verification) {
      sendJson(response, 400, { error: 'This verification link is invalid or has expired.' });
      return true;
    }
    const user = appData.users.find((item) => item.id === verification.userId);
    if (!user) {
      sendJson(response, 400, { error: 'This verification link is invalid.' });
      return true;
    }
    user.emailVerified = true;
    appData.emailVerificationTokens = appData.emailVerificationTokens.filter((item) => item.tokenHash !== tokenHash);
    await saveAppData();
    sendJson(response, 200, { verified: true });
    return true;
  }
  if (pathname === '/api/auth/me' && request.method === 'GET') {
    const user = findSessionUser(request);
    sendJson(response, 200, { user: user ? publicUser(user) : null });
    return true;
  }
  if (pathname === '/api/auth/logout' && request.method === 'POST') {
    const token = getSessionToken(request);
    if (token) {
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
      appData.sessions = appData.sessions.filter((session) => session.tokenHash !== tokenHash);
    }
    await saveAppData();
    clearSessionCookie(response, request);
    sendJson(response, 200, { user: null });
    return true;
  }
  if (!['/api/auth/signup', '/api/auth/login'].includes(pathname) || request.method !== 'POST') return false;
  if (isRateLimited(request, pathname.endsWith('/signup') ? 'auth-signup' : 'auth-login', pathname.endsWith('/signup') ? 10 : 20)) {
    sendJson(response, 429, { error: 'Too many attempts. Please wait a minute and try again.' });
    return true;
  }

  const body = await readJsonBody(request);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    sendJson(response, 400, { error: 'Enter a valid email address.' });
    return true;
  }
  if (password.length < 8 || password.length > 128) {
    sendJson(response, 400, { error: 'Password must be between 8 and 128 characters.' });
    return true;
  }
  if (pathname.endsWith('/signup')) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 80) {
      sendJson(response, 400, { error: 'Name must be between 1 and 80 characters.' });
      return true;
    }
    if (password.length < 8 || password.length > 128) {
      sendJson(response, 400, { error: 'Password must be between 8 and 128 characters.' });
      return true;
    }
    if (appData.users.some((user) => user.email === email)) {
      sendJson(response, 409, { error: 'An account with that email already exists. Please sign in.' });
      return true;
    }
    const salt = crypto.randomBytes(16);
    const passwordHash = await scrypt(password, salt, 64);
    if (appData.users.some((existingUser) => existingUser.email === email)) {
      sendJson(response, 409, { error: 'An account with that email already exists. Please sign in.' });
      return true;
    }
    const user = {
      id: crypto.randomUUID(),
      name,
      email,
      passwordSalt: salt.toString('hex'),
      passwordHash: passwordHash.toString('hex'),
      emailVerified: false,
      createdAt: new Date().toISOString()
    };
    appData.users.push(user);
    const verificationToken = crypto.randomBytes(32).toString('base64url');
    appData.emailVerificationTokens = appData.emailVerificationTokens
      .filter((item) => item.expiresAt > Date.now())
      .slice(-500);
    appData.emailVerificationTokens.push({
      tokenHash: crypto.createHash('sha256').update(verificationToken).digest('hex'),
      userId: user.id,
      expiresAt: Date.now() + 24 * 60 * 60 * 1000
    });
    await createSession(response, request, user);
    const publicOrigin = process.env.PUBLIC_APP_URL?.trim().replace(/\/+$/, '') ||
      'https://pulsenews-phwt.onrender.com';
    try {
      await sendAccountEmail(
        email,
        'Verify your PulseNews account',
        `Verify your PulseNews account using this link:\n\n${publicOrigin}/verify?token=${encodeURIComponent(verificationToken)}\n\nThis link expires in 24 hours.`
      );
    } catch (error) {
      console.error(`Account verification email failed: ${error.message}`);
    }
    sendJson(response, 201, { user: publicUser(user) });
    return true;
  }

  const user = appData.users.find((item) => item.email === email);
  const salt = user ? Buffer.from(user.passwordSalt, 'hex') : Buffer.alloc(16);
  const expectedHash = user ? Buffer.from(user.passwordHash, 'hex') : Buffer.alloc(64);
  const passwordHash = await scrypt(password, salt, 64);
  if (!user || passwordHash.length !== expectedHash.length ||
    !crypto.timingSafeEqual(passwordHash, expectedHash)) {
    sendJson(response, 401, { error: 'Email or password is incorrect.' });
    return true;
  }
  await createSession(response, request, user);
  sendJson(response, 200, { user: publicUser(user) });
  return true;
}

function createApiUrl(feed) {
  const url = new URL('https://gnews.io/api/v4/search');
  url.searchParams.set('q', feed.query);
  url.searchParams.set('lang', 'en');
  url.searchParams.set('max', '10');
  url.searchParams.set('sortby', 'publishedAt');
  if (feed.country) url.searchParams.set('country', feed.country);
  url.searchParams.set('apikey', API_KEY);
  return url;
}

function createRssUrl(feed) {
  const countryCode = feed.country === 'gh' ? 'GH' : 'US';
  const language = feed.country === 'gh' ? 'en-GH' : 'en';
  const url = new URL('https://news.google.com/rss/search');
  url.searchParams.set('q', feed.rssQuery);
  url.searchParams.set('hl', language);
  url.searchParams.set('gl', countryCode);
  url.searchParams.set('ceid', `${countryCode}:${language.split('-')[0]}`);
  return url;
}

function createBingRssUrl(feed) {
  const url = new URL('https://www.bing.com/news/search');
  url.searchParams.set('q', feed.bingQuery || feed.rssQuery);
  url.searchParams.set('format', 'rss');
  return url;
}

function extractRssTag(item, tagName) {
  const match = item.match(new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}\\s*>`, 'i'));
  if (!match) return '';
  return decodeHtmlAttribute(match[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]*>/g, '').trim());
}

function extractRssAttribute(item, tagName, attributeName) {
  const tag = item.match(new RegExp(`<${tagName}\\b([^>]*)>`, 'i'));
  if (!tag) return '';
  const attribute = tag[1].match(new RegExp(`\\b${attributeName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return attribute ? decodeHtmlAttribute(attribute[1] ?? attribute[2] ?? attribute[3] ?? '') : '';
}

function extractDescriptionImage(item) {
  const description = item.match(/<description\b[^>]*>([\s\S]*?)<\/description\s*>/i)?.[1] || '';
  const unwrappedDescription = description.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  const image = unwrappedDescription.match(/<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
  return decodeHtmlAttribute(image?.[1] ?? image?.[2] ?? image?.[3] ?? '');
}

function parseRssArticles(xml, feed) {
  const items = [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item\s*>/gi)].slice(0, 12);
  return items.map((match) => {
    const item = match[1];
    let url = unwrapBingNewsUrl(extractRssTag(item, 'link'));
    try {
      const articleUrl = new URL(url);
      if (articleUrl.protocol === 'http:' && articleUrl.hostname === 'www.bing.com') {
        articleUrl.protocol = 'https:';
        url = articleUrl.href;
      }
    } catch {
      url = '';
    }
    const title = extractRssTag(item, 'title');
    const publishedAt = extractRssTag(item, 'pubDate');
    const source = extractRssTag(item, 'source') || extractRssTag(item, 'News:Source');
    const rssDescription = extractRssTag(item, 'description');
    const description = /<a\b[^>]*\bhref\s*=/i.test(rssDescription)
      ? ''
      : rssDescription.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    const image = extractRssTag(item, 'News:Image') ||
      extractRssAttribute(item, 'media:content', 'url') ||
      extractRssAttribute(item, 'media:thumbnail', 'url') ||
      extractRssAttribute(item, 'enclosure', 'url') ||
      extractDescriptionImage(item);
    return normalizeArticle({
      title,
      description,
      image,
      source: source || (() => {
        try {
          return new URL(url).hostname.replace(/^www\./, '');
        } catch {
          return 'News source';
        }
      })(),
      url,
      publishedAt
    }, feed);
  }).filter(Boolean);
}

async function fetchRssArticles(url, feed, provider) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      Accept: 'application/rss+xml, application/xml, text/xml',
      'User-Agent': 'Mozilla/5.0 (compatible; PulseNews/1.0)'
    }
  });
  if (!response.ok) throw new Error(`${provider} returned HTTP ${response.status}`);

  const xml = await response.text();
  if (Buffer.byteLength(xml, 'utf8') > MAX_RESPONSE_BYTES) {
    throw new Error(`${provider} response exceeded the allowed size.`);
  }
  const articles = parseRssArticles(xml, feed);
  if (!articles.length) throw new Error(`${provider} returned no usable articles.`);
  return { articles, provider };
}

function extractOpenGraphImage(html) {
  const metaTags = [...html.matchAll(/<meta\b[^>]*>/gi)];
  for (const [tag] of metaTags) {
    const property = tag.match(/\b(?:property|name)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i)?.slice(1).find(Boolean);
    if (!/^(?:og:image|og:image:url|twitter:image|twitter:image:src)$/i.test(property || '')) continue;
    const content = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i)?.slice(1).find(Boolean);
    if (content) return decodeHtmlAttribute(content.trim());
  }
  const imageLink = html.match(/<link\b[^>]*\brel\s*=\s*(?:"[^"]*\bimage_src\b[^"]*"|'[^']*\bimage_src\b[^']*'|[^\s>]*image_src[^\s>]*)[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  if (imageLink) return decodeHtmlAttribute(imageLink[1] ?? imageLink[2] ?? imageLink[3] ?? '');
  return '';
}

async function resolvePublisherImage(article) {
  if (article.image) return article.image;
  try {
    const response = await fetch(article.url, {
      signal: AbortSignal.timeout(8_000),
      redirect: 'follow',
      headers: {
        Accept: 'text/html',
        'User-Agent': 'Mozilla/5.0 (compatible; PulseNews/1.0)'
      }
    });
    if (!response.ok) return null;
    const html = await response.text();
    const image = extractOpenGraphImage(html);
    try {
      return normalizeImageUrl(image ? new URL(image, response.url).href : '');
    } catch {
      return null;
    }
  } catch {
    return null;
  }
}

function isTransientTimeout(error) {
  return error?.name === 'TimeoutError' ||
    ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'].includes(error?.cause?.code) ||
    /timed out|timeout/i.test(error instanceof Error ? error.message : '');
}

async function fetchRssArticlesWithRetry(url, feed, provider) {
  try {
    return await fetchRssArticles(url, feed, provider);
  } catch (error) {
    if (!isTransientTimeout(error)) throw error;
    console.warn(`${provider} timed out (${feed.label}); retrying once.`);
    await new Promise((resolve) => setTimeout(resolve, 500));
    return fetchRssArticles(url, feed, provider);
  }
}

async function fetchRssCategory(feed) {
  try {
    const result = await fetchRssArticlesWithRetry(createBingRssUrl(feed), feed, 'Bing News RSS');
    const articles = await Promise.all(result.articles.slice(0, 10).map(async (article) => ({
      ...article,
      image: await resolvePublisherImage(article)
    })));
    const publishableArticles = articles.filter((article) => article.image && article.description.trim());
    if (!publishableArticles.length) throw new Error('Bing News RSS returned no stories with usable summaries and photos.');
    return {
      ...result,
      articles: publishableArticles
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown Bing News RSS error';
    console.warn(`Bing News RSS request failed (${feed.label}); falling back to Google News RSS: ${message}`);
    const result = await fetchRssArticlesWithRetry(createRssUrl(feed), feed, 'Google News RSS');
    const articles = await Promise.all(result.articles.slice(0, 10).map(async (article) => ({
      ...article,
      image: await resolvePublisherImage(article)
    })));
    return {
      ...result,
      articles: articles.filter((article) => article.image && article.description)
    };
  }
}

async function fetchCategoryWithFallback(feed) {
  if (USE_GNEWS && API_KEY) {
    try {
      const articles = await fetchCategory(feed);
      if (!articles.length) throw new Error('GNews returned no articles.');
      return {
        articles: articles.filter((article) => article.image && article.description),
        provider: 'GNews'
      };
    } catch (error) {
      const message = redactApiKey(error instanceof Error ? error.message : 'Unknown GNews error');
      console.warn(`GNews request failed (${feed.label}); falling back to free RSS: ${message}`);
    }
  }
  return fetchRssCategory(feed);
}

function normalizeStoryUrl(value) {
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol)) return '';
    url.hash = '';
    const pathname = url.pathname.replace(/\/+$/, '');
    return `${url.hostname.replace(/^www\./, '')}${pathname}${url.search}`.toLowerCase();
  } catch {
    return '';
  }
}

function decodeHtmlAttribute(value) {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#x([0-9a-f]+);?/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&#(\d+);?/g, (_, code) => String.fromCodePoint(Number(code)));
}

function unwrapBingNewsUrl(value) {
  try {
    const redirectUrl = new URL(value);
    const publisherUrl = redirectUrl.hostname === 'www.bing.com'
      ? redirectUrl.searchParams.get('url')
      : null;
    return publisherUrl || value;
  } catch {
    return value;
  }
}

function normalizeImageUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const imageUrl = new URL(value.trim());
    if (!['https:', 'http:'].includes(imageUrl.protocol)) return null;
    imageUrl.protocol = 'https:';
    return imageUrl.href;
  } catch {
    return null;
  }
}

function normalizeArticle(article, feed) {
  if (!article || typeof article.title !== 'string' || typeof article.url !== 'string') return null;

  let link;
  try {
    const url = new URL(article.url);
    if (!['https:', 'http:'].includes(url.protocol)) return null;
    link = url.href;
  } catch {
    return null;
  }

  const image = normalizeImageUrl(article.image);

  const publishedDate = article.publishedAt ? new Date(article.publishedAt) : null;
  return {
    id: link,
    title: article.title.slice(0, 400),
    description: typeof article.description === 'string' ? article.description.slice(0, 1000) : '',
    image,
    source: typeof article.source === 'string'
      ? article.source.slice(0, 120)
      : typeof article.source?.name === 'string'
        ? article.source.name.slice(0, 120)
        : 'News source',
    url: link,
    publishedAt: publishedDate && !Number.isNaN(publishedDate.getTime())
      ? publishedDate.toISOString()
      : null,
    category: feed.id,
    categoryLabel: feed.label
  };
}

function redactApiKey(value) {
  if (!API_KEY) return String(value);
  return String(value)
    .replaceAll(API_KEY, '[redacted]')
    .replaceAll(encodeURIComponent(API_KEY), '[redacted]');
}

function getProviderError(body, status) {
  const providerMessage = typeof body?.error === 'string'
    ? body.error
    : Array.isArray(body?.errors)
      ? body.errors.filter((error) => typeof error === 'string').join('; ')
      : '';
  const safeMessage = redactApiKey(providerMessage);

  if (/invalid api key|api key.*invalid|unauthorized|authentication/i.test(safeMessage) ||
    status === 401 || status === 403) {
    return 'GNews rejected the API key. Add a valid GNews API key as GNEWS_API_KEY in .env or your hosting environment, then restart or redeploy the server.';
  }
  if (/limit|quota|too many requests|run out of searches/i.test(safeMessage) || status === 429) {
    return 'GNews request limit reached. Check your GNews account quota and plan.';
  }
  if (safeMessage) return `GNews error: ${safeMessage.slice(0, 400)}`;
  return `GNews returned HTTP ${status}. Check your API key, account quota, and request parameters.`;
}

async function fetchCategory(feed) {
  const response = await fetch(createApiUrl(feed), {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { Accept: 'application/json', 'User-Agent': 'PulseNews/1.0' }
  });
  if (!response.ok) {
    const errorBody = await response.text();
    if (Buffer.byteLength(errorBody, 'utf8') > MAX_RESPONSE_BYTES) {
      throw new Error(`GNews returned HTTP ${response.status} with an oversized error response.`);
    }
    let parsedError;
    try {
      parsedError = JSON.parse(errorBody);
    } catch {
      parsedError = null;
    }
    throw new Error(getProviderError(parsedError, response.status));
  }

  const body = await response.text();
  if (Buffer.byteLength(body, 'utf8') > MAX_RESPONSE_BYTES) {
    throw new Error('GNews response exceeded the allowed size.');
  }
  let result;
  try {
    result = JSON.parse(body);
  } catch {
    throw new Error('GNews returned an unreadable response.');
  }

  if (result.status === 'error' || typeof result.error === 'string' || Array.isArray(result.errors)) {
    throw new Error(getProviderError(result, response.status));
  }
  if (!Array.isArray(result.articles)) {
    throw new Error('GNews response did not contain an articles list.');
  }
  return result.articles.map((article) => normalizeArticle({
    title: article.title,
    description: article.description || '',
    image: article.image,
    source: article.source,
    url: article.url,
    publishedAt: article.publishedAt
  }, feed)).filter(Boolean);
}

async function refreshNews() {
  const results = await Promise.allSettled(categories.map(fetchCategoryWithFallback));
  const nextCategories = { ...(cachedNews?.categories || {}) };
  const errors = [];
  const categoryErrors = {};
  const providers = new Set();

  results.forEach((result, index) => {
    const feed = categories[index];
    if (result.status === 'fulfilled') {
      nextCategories[feed.id] = {
        updatedAt: new Date().toISOString(),
        provider: result.value.provider,
        articles: result.value.articles
          .filter((article) => article.image && article.description.trim())
          .slice(0, 10)
      };
      providers.add(result.value.provider);
      return;
    }

    const message = redactApiKey(result.reason instanceof Error ? result.reason.message : 'Unknown news feed error');
    console.error(`News request failed (${feed.label}): ${message}`);
    categoryErrors[feed.id] = message;
    errors.push(`${feed.label}: ${message}`);
  });

  categories.forEach((feed) => {
    if (nextCategories[feed.id]?.provider) providers.add(nextCategories[feed.id].provider);
  });
  const articles = categories
    .flatMap((feed) => nextCategories[feed.id]?.articles || [])
    .sort((a, b) => Date.parse(b.publishedAt || 0) - Date.parse(a.publishedAt || 0));
  if (!articles.length && errors.length) {
    throw new Error(errors[0] || 'News feeds returned no news. Try again later.');
  }

  cachedNews = {
    updatedAt: new Date().toISOString(),
    nextRefreshMs: NEWS_REFRESH_INTERVAL_MS,
    provider: [...providers].join(' + ') || 'News feeds',
    warning: errors.length ? `Some categories could not be refreshed: ${errors.join('; ')}` : '',
    categoryErrors,
    categories: nextCategories,
    articles
  };
  return cachedNews;
}

async function getNews() {
  if (cachedNews && Date.now() - lastFetchAt < NEWS_REFRESH_INTERVAL_MS) return cachedNews;
  if (refreshInProgress) return refreshInProgress;

  lastFetchAt = Date.now();
  refreshInProgress = refreshNews()
    .catch((error) => {
      lastFetchAt = Date.now() - NEWS_REFRESH_INTERVAL_MS + 60_000;
      if (cachedNews?.articles.length) {
        return {
          ...cachedNews,
          warning: `${error.message} Showing the last successful update.`
        };
      }
      throw error;
    })
    .finally(() => {
      refreshInProgress = null;
    });
  return refreshInProgress;
}

async function searchNews(query) {
  const cacheKey = query.toLowerCase();
  const cachedResult = searchCache.get(cacheKey);
  if (cachedResult && cachedResult.expiresAt > Date.now()) return cachedResult.data;
  if (searchInProgress.has(cacheKey)) return searchInProgress.get(cacheKey);

  const feed = { id: 'search', label: 'Search', rssQuery: query, bingQuery: query, country: 'gh' };
  const searchRequest = (async () => {
    let result;
    try {
      result = await fetchRssArticlesWithRetry(createBingRssUrl(feed), feed, 'Bing News RSS');
    } catch (error) {
      console.warn(`Bing News search failed; trying Google News RSS: ${error.message}`);
      result = await fetchRssArticlesWithRetry(createRssUrl(feed), feed, 'Google News RSS');
    }

    const data = {
      provider: result.provider,
      articles: result.articles.slice(0, 10)
    };
    if (searchCache.size >= SEARCH_CACHE_LIMIT) {
      searchCache.delete(searchCache.keys().next().value);
    }
    searchCache.set(cacheKey, { data, expiresAt: Date.now() + SEARCH_CACHE_TTL_MS });
    return data;
  })().finally(() => searchInProgress.delete(cacheKey));
  searchInProgress.set(cacheKey, searchRequest);
  return searchRequest;
}

const publicFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/donate', ['donate.html', 'text/html; charset=utf-8']],
  ['/donate.html', ['donate.html', 'text/html; charset=utf-8']],
  ['/support', ['support.html', 'text/html; charset=utf-8']],
  ['/support.html', ['support.html', 'text/html; charset=utf-8']],
  ['/account', ['account.html', 'text/html; charset=utf-8']],
  ['/account.html', ['account.html', 'text/html; charset=utf-8']],
  ['/reset', ['reset.html', 'text/html; charset=utf-8']],
  ['/reset.html', ['reset.html', 'text/html; charset=utf-8']],
  ['/verify', ['verify.html', 'text/html; charset=utf-8']],
  ['/verify.html', ['verify.html', 'text/html; charset=utf-8']],
  ['/about', ['policy.html', 'text/html; charset=utf-8']],
  ['/privacy', ['policy.html', 'text/html; charset=utf-8']],
  ['/editorial-policy', ['policy.html', 'text/html; charset=utf-8']],
  ['/corrections', ['policy.html', 'text/html; charset=utf-8']],
  ['/terms', ['policy.html', 'text/html; charset=utf-8']],
  ['/robots.txt', ['robots.txt', 'text/plain; charset=utf-8']],
  ['/sitemap.xml', ['sitemap.xml', 'application/xml; charset=utf-8']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/account.js', ['account.js', 'text/javascript; charset=utf-8']],
  ['/config.js', ['config.js', 'text/javascript; charset=utf-8']],
  ['/script.js', ['script.js', 'text/javascript; charset=utf-8']]
]);

function sendJson(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  response.end(JSON.stringify(body));
}

function applyApiCors(request, response) {
  const origin = request.headers.origin;
  response.setHeader('Vary', 'Origin');
  if (typeof origin === 'string' && FRONTEND_ORIGINS.has(origin)) {
    response.setHeader('Access-Control-Allow-Origin', origin);
    response.setHeader('Access-Control-Allow-Credentials', 'true');
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
}

const server = http.createServer(async (request, response) => {
  applySecurityHeaders(response);
  const url = new URL(request.url, `http://${HOST}:${PORT}`);
  if (url.pathname.startsWith('/api/')) {
    applyApiCors(request, response);
    if (request.method === 'OPTIONS') {
      if (request.headers.origin && !FRONTEND_ORIGINS.has(request.headers.origin)) {
        response.writeHead(403);
        response.end();
        return;
      }
      response.writeHead(204, {
        Allow: 'GET, POST, OPTIONS',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
      });
      response.end();
      return;
    }
  }

  if (url.pathname === '/healthz' && request.method === 'GET') {
    sendJson(response, 200, {
      status: 'ok',
      timestamp: new Date().toISOString(),
      newsCacheAgeSeconds: lastFetchAt ? Math.round((Date.now() - lastFetchAt) / 1000) : null,
      newsAvailable: Boolean(cachedNews?.articles?.length)
    });
    return;
  }
  if (url.pathname === '/readyz' && request.method === 'GET') {
    sendJson(response, cachedNews ? 200 : 503, {
      status: cachedNews ? 'ready' : 'warming',
      newsAvailable: Boolean(cachedNews?.articles?.length)
    });
    return;
  }

  try {
    if (url.pathname.startsWith('/api/auth/')) {
      if (await handleAuthRequest(request, response, url.pathname)) return;
      response.writeHead(405, { Allow: url.pathname.endsWith('/me') ? 'GET' : 'POST' });
      response.end('Method not allowed');
      return;
    }

    if (url.pathname === '/api/support' && request.method === 'POST') {
      if (isRateLimited(request, 'support', 5)) {
        sendJson(response, 429, { error: 'Too many support requests. Please try again later.' });
        return;
      }
      await loadAppData();
      const body = await readJsonBody(request);
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const message = typeof body.message === 'string' ? body.message.trim() : '';
      const subject = typeof body.subject === 'string' ? body.subject.trim() : 'General support';
      if (!name || /[\r\n]/.test(name) || name.length > 80 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 ||
        !message || message.length > 5000 || !subject || /[\r\n]/.test(subject) || subject.length > 120) {
        sendJson(response, 400, { error: 'Please provide a name, valid email, subject, and message under 5,000 characters.' });
        return;
      }
      const ticket = {
        id: crypto.randomUUID(),
        name,
        email,
        subject,
        message,
        createdAt: new Date().toISOString()
      };
      appData.supportMessages.push(ticket);
      appData.supportMessages = appData.supportMessages.slice(-5000);
      await saveAppData();
      try {
        await sendSupportEmail(ticket);
      } catch (error) {
        console.error(`Support email delivery failed for ticket ${ticket.id}: ${error.message}`);
        const statusCode = Number.isInteger(error.statusCode) ? error.statusCode : 502;
        sendJson(response, statusCode, {
          error: `Your request was saved as ticket ${ticket.id}, but could not be emailed. Please try again later.`
        });
        return;
      }
      sendJson(response, 201, { received: true, ticketId: ticket.id, emailed: true });
      return;
    }
    if (url.pathname === '/api/support') {
      response.writeHead(405, { Allow: 'POST' });
      response.end('Method not allowed');
      return;
    }
    if (url.pathname === '/api/donation' && request.method === 'GET') {
      const publicKey = process.env.FLUTTERWAVE_PUBLIC_KEY?.trim() || '';
      const mtnNumber = process.env.DONATION_MTN_NUMBER?.trim() || '';
      sendJson(response, 200, {
        publicKey,
        enabled: Boolean(publicKey && process.env.FLUTTERWAVE_SECRET_KEY?.trim()),
        mtnNumber
      });
      return;
    }
    if (url.pathname === '/api/donation/init' && request.method === 'POST') {
      if (isRateLimited(request, 'donation', 10)) {
        sendJson(response, 429, { error: 'Too many payment attempts. Please try again later.' });
        return;
      }
      await loadAppData();
      const body = await readJsonBody(request);
      const amount = Number(body.amount);
      const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : '';
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase().slice(0, 254) : '';
      if (!Number.isFinite(amount) || amount < 1 || amount > 100000) {
        sendJson(response, 400, { error: 'Enter a donation amount from GHS 1 to GHS 100,000.' });
        return;
      }
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        sendJson(response, 400, { error: 'Enter a valid email address.' });
        return;
      }
      const publicKey = process.env.FLUTTERWAVE_PUBLIC_KEY?.trim();
      const secretKey = process.env.FLUTTERWAVE_SECRET_KEY?.trim();
      if (!publicKey || !secretKey) {
        sendJson(response, 503, { error: 'Mobile Money payments are not configured yet.' });
        return;
      }
      const txRef = `PN-${crypto.randomUUID()}`;
      appData.donations.push({
        txRef,
        amount: Math.round(amount * 100) / 100,
        name,
        email,
        status: 'pending',
        createdAt: new Date().toISOString()
      });
      appData.donations = appData.donations.slice(-5000);
      await saveAppData();
      sendJson(response, 201, { txRef, amount: Math.round(amount * 100) / 100, publicKey });
      return;
    }
    if (url.pathname === '/api/donation/verify' && request.method === 'POST') {
      await loadAppData();
      const body = await readJsonBody(request);
      const transactionId = typeof body.transactionId === 'number' ? body.transactionId : Number(body.transactionId);
      const txRef = typeof body.txRef === 'string' ? body.txRef.trim() : '';
      const secretKey = process.env.FLUTTERWAVE_SECRET_KEY?.trim();
      if (!secretKey || !Number.isInteger(transactionId) || !txRef) {
        sendJson(response, 400, { error: 'Invalid donation verification details.' });
        return;
      }
      const donation = appData.donations.find((item) => item.txRef === txRef && item.status !== 'failed');
      if (!donation) {
        sendJson(response, 404, { error: 'Donation transaction was not found.' });
        return;
      }
      let verification;
      try {
        const responseFromProvider = await fetch(`https://api.flutterwave.com/v3/transactions/${transactionId}/verify`, {
          headers: { Authorization: `Bearer ${secretKey}` },
          signal: AbortSignal.timeout(15_000)
        });
        verification = await responseFromProvider.json();
      } catch {
        sendJson(response, 502, { error: 'The payment result could not be verified. Please try again.' });
        return;
      }
      const data = verification?.data;
      const verified = verification?.status === 'success' &&
        data?.status === 'successful' &&
        data?.tx_ref === txRef &&
        data?.currency === 'GHS' &&
        Number(data?.amount) === Number(donation.amount);
      if (!verified) {
        donation.status = 'failed';
        await saveAppData();
        sendJson(response, 400, { error: 'Payment was not successful or could not be verified.' });
        return;
      }
      donation.status = 'successful';
      donation.transactionId = transactionId;
      donation.verifiedAt = new Date().toISOString();
      await saveAppData();
      sendJson(response, 200, { verified: true, amount: donation.amount, txRef });
      return;
    }
  } catch (error) {
    const statusCode = Number.isInteger(error.statusCode) ? error.statusCode : 500;
    if (statusCode === 500) console.error(`Request failed (${url.pathname}): ${error.message}`);
    sendJson(response, statusCode, {
      error: statusCode === 500 ? 'The request could not be completed. Please try again later.' : error.message
    });
    return;
  }

  if (request.method !== 'GET') {
    if (url.pathname === '/api/analytics' && request.method === 'POST') {
      if (isRateLimited(request, 'analytics', 60)) {
        sendJson(response, 429, { error: 'Too many analytics events.' });
        return;
      }
      await loadAppData();
      const body = await readJsonBody(request, 2_000);
      const eventName = typeof body.event === 'string' ? body.event.trim().slice(0, 40) : '';
      if (!['page_view', 'search', 'newsletter'].includes(eventName)) {
        sendJson(response, 400, { error: 'Unknown analytics event.' });
        return;
      }
      appData.analytics.push({
        event: eventName,
        path: typeof body.path === 'string' ? body.path.slice(0, 200) : '',
        createdAt: new Date().toISOString()
      });
      appData.analytics = appData.analytics.slice(-5000);
      await saveAppData();
      sendJson(response, 200, { received: true });
      return;
    }
    response.writeHead(405, { Allow: 'GET' });
    response.end('Method not allowed');
    return;
  }

  if (url.pathname === '/api/search') {
    const query = (url.searchParams.get('q') || '').trim().replace(/\s+/g, ' ');
    if (query.length < 2 || query.length > 100) {
      sendJson(response, 400, { error: 'Search terms must be between 2 and 100 characters.' });
      return;
    }
    try {
      sendJson(response, 200, await searchNews(query));
    } catch (error) {
      console.error(`News search failed: ${error.message}`);
      sendJson(response, 503, { error: 'News search is temporarily unavailable. Please try again.' });
    }
    return;
  }

  if (url.pathname === '/api/news') {
    const categoryId = url.searchParams.get('category');
    if (categoryId && !categories.some((feed) => feed.id === categoryId)) {
      sendJson(response, 400, { error: 'Unknown news category.' });
      return;
    }
    try {
      const news = await getNews();
      if (categoryId) {
        sendJson(response, 200, {
          ...news,
          articles: news.categories[categoryId]?.articles || []
        });
        return;
      }
      sendJson(response, 200, news);
    } catch (error) {
      console.error(`News request failed: ${error.message}`);
      sendJson(response, 503, { error: error.message });
    }
    return;
  }

  if (url.pathname === '/favicon.ico') {
    response.writeHead(204);
    response.end();
    return;
  }

  const file = publicFiles.get(url.pathname);
  if (!file) {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Not found');
    return;
  }

  fs.readFile(path.join(ROOT, file[0]), (error, content) => {
    if (error) {
      console.error(`Could not read ${file[0]}: ${error.message}`);
      response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('The requested page could not be loaded.');
      return;
    }
    response.writeHead(200, {
      'Content-Type': file[1],
      'X-Content-Type-Options': 'nosniff'
    });
    response.end(content);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`PulseNews is listening on ${HOST}:${PORT}`);
  console.log(`News feed cache interval: ${NEWS_REFRESH_INTERVAL_MS}ms`);
});
