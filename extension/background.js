// Firefox loads these dependencies before this script through its manifest.
if (typeof importScripts === 'function') importScripts('ai-models.js', 'host-access.js', 'review-providers.js', 'site-grouping.js', 'auto-close.js');

const isFirefox = chrome.runtime.getURL('').startsWith('moz-extension:');
const ollamaOrigins = isFirefox ? 'moz-extension://*' : 'chrome-extension://*';

const PR_GROUP_TITLE = 'PRs';
const CLOSED_GROUP_TITLE = 'Closed';
const ALWAYS_PRESERVED_GROUP_NAMES = ['BOOKMARKS', 'PRS'];
const RESERVED_GITHUB_LABEL_GROUP_NAMES = new Set(['BOOKMARKS', 'PRS', 'CLOSED', 'MISC']);
const GITHUB_API_VERSION = '2022-11-28';

const CHROME_TAB_GROUP_COLORS = Object.freeze([
  'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange', 'grey'
]);
const CHROME_TAB_GROUP_COLOR_SET = new Set(CHROME_TAB_GROUP_COLORS);
const DEFAULT_GITHUB_LABEL_GROUP_COLORS = Object.freeze([
  'red', 'green', 'purple', 'cyan', 'orange', 'pink', 'yellow', 'blue', 'grey'
]);

function normalizeTabGroupColor(value, fallback = null) {
  return typeof value === 'string' && CHROME_TAB_GROUP_COLOR_SET.has(value)
    ? value
    : fallback;
}

if (typeof chrome.storage.local.setAccessLevel === 'function') {
  chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(error => {
    console.warn('Could not restrict extension storage access:', error);
  });
}

/** Extract a complete bracketed slice starting at `start` (handles strings/escapes). */
function extractBracketedSlice(text, start) {
  if (start < 0 || start >= text.length || text[start] !== '[') return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  let stringChar = null;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (inString) {
      if (c === '\\') escape = true;
      else if (c === stringChar) inString = false;
      continue;
    }
    if (c === '"' || c === "'") {
      inString = true;
      stringChar = c;
      continue;
    }
    if (c === '[') depth++;
    else if (c === ']') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

async function resolveTargetWindowId(windowId) {
  if (Number.isInteger(windowId) && windowId >= 0) return windowId;
  return (await chrome.windows.getCurrent()).id;
}

function tabQueryForWindow(windowId) {
  return Number.isInteger(windowId) && windowId >= 0
    ? { windowId }
    : { currentWindow: true };
}

function normalizeGitHubLabelName(name) {
  return typeof name === 'string' ? name.trim().toLowerCase() : '';
}

function normalizeGitHubLabelGroupNames(value) {
  const rawNames = Array.isArray(value) ? value : [];
  const seen = new Set();
  const names = [];

  for (const rawName of rawNames) {
    if (typeof rawName !== 'string') continue;
    const name = rawName.trim();
    const key = normalizeGitHubLabelName(name);
    if (!key || seen.has(key) || RESERVED_GITHUB_LABEL_GROUP_NAMES.has(key.toUpperCase())) continue;
    seen.add(key);
    names.push(name);
  }

  return names;
}

function normalizeGitHubLabelGroupColors(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return Object.create(null);

  const colors = Object.create(null);
  for (const [name, valueColor] of Object.entries(value)) {
    const key = normalizeGitHubLabelName(name);
    const color = normalizeTabGroupColor(valueColor);
    if (!key || !color || RESERVED_GITHUB_LABEL_GROUP_NAMES.has(key.toUpperCase())) continue;
    colors[key] = color;
  }
  return colors;
}

function resolveGitHubLabelGroupColors(settings = {}) {
  const labelNames = normalizeGitHubLabelGroupNames(settings.githubLabelGroupNames);
  const configuredColors = normalizeGitHubLabelGroupColors(settings.githubLabelGroupColors);
  const resolvedColors = new Map();
  const reservedColors = new Set([
    normalizeTabGroupColor(settings.bookmarksGroupColor, 'yellow'),
    normalizeTabGroupColor(settings.prGroupColor, 'blue'),
    'grey',
  ]);
  const defaultColors = DEFAULT_GITHUB_LABEL_GROUP_COLORS.filter(color => !reservedColors.has(color));
  const usedColors = new Set(reservedColors);

  for (const name of labelNames) {
    const key = normalizeGitHubLabelName(name);
    const configuredColor = configuredColors[key];
    if (!configuredColor) continue;
    resolvedColors.set(key, configuredColor);
    usedColors.add(configuredColor);
  }

  for (const [index, name] of labelNames.entries()) {
    const key = normalizeGitHubLabelName(name);
    if (resolvedColors.has(key)) continue;

    const unusedColor = defaultColors.find(color => !usedColors.has(color));
    const color = unusedColor || defaultColors[index % defaultColors.length];
    resolvedColors.set(key, color);
    usedColors.add(color);
  }

  return resolvedColors;
}

function getManagedTabGroupDescriptors(settings = {}, options = {}) {
  const includeLabelGroups = options.includeLabelGroups
    ?? (settings.githubLabelGroupsEnabled === true);
  const includeClosedGroup = options.includeClosedGroup
    ?? (settings.closedIssueGroupEnabled === true);
  const labelNames = includeLabelGroups
    ? normalizeGitHubLabelGroupNames(settings.githubLabelGroupNames)
    : [];
  const labelColors = resolveGitHubLabelGroupColors(settings);
  const descriptors = [
    {
      title: 'BOOKMARKS',
      color: normalizeTabGroupColor(settings.bookmarksGroupColor, 'yellow'),
    },
    {
      title: PR_GROUP_TITLE,
      color: normalizeTabGroupColor(settings.prGroupColor, 'blue'),
    },
    ...labelNames.map(title => ({
      title,
      color: labelColors.get(normalizeGitHubLabelName(title)),
    })),
  ];
  if (includeClosedGroup) descriptors.push({ title: CLOSED_GROUP_TITLE, color: 'grey' });
  return descriptors;
}

async function reconcileManagedTabGroupsUnlocked(windowId, options) {
  const [settings, tabs, groups] = await Promise.all([
    chrome.storage.local.get([
      'bookmarksGroupColor', 'prGroupColor', 'closedIssueGroupEnabled',
      'githubLabelGroupsEnabled', 'githubLabelGroupNames', 'githubLabelGroupColors'
    ]),
    chrome.tabs.query({ windowId }),
    chrome.tabGroups.query({ windowId }),
  ]);
  if (groups.length === 0) return { orderedGroupCount: 0 };

  const firstTabIndexByGroup = new Map();
  for (const tab of tabs) {
    if (!Number.isInteger(tab.groupId) || tab.groupId < 0) continue;
    const currentIndex = firstTabIndexByGroup.get(tab.groupId);
    if (currentIndex === undefined || tab.index < currentIndex) {
      firstTabIndexByGroup.set(tab.groupId, tab.index);
    }
  }

  const groupsByName = new Map();
  const orderedGroups = groups.slice().sort((a, b) => (
    (firstTabIndexByGroup.get(a.id) ?? Number.MAX_SAFE_INTEGER)
    - (firstTabIndexByGroup.get(b.id) ?? Number.MAX_SAFE_INTEGER)
  ));
  for (const group of orderedGroups) {
    const key = normalizeGitHubLabelName(group.title || '');
    if (key && !groupsByName.has(key)) groupsByName.set(key, group);
  }

  const managedGroups = [];
  for (const descriptor of getManagedTabGroupDescriptors(settings, options)) {
    const group = groupsByName.get(normalizeGitHubLabelName(descriptor.title));
    if (!group) continue;

    const updates = {};
    if (group.title !== descriptor.title) updates.title = descriptor.title;
    if (group.color !== descriptor.color) updates.color = descriptor.color;
    if (Object.keys(updates).length > 0) {
      await chrome.tabGroups.update(group.id, updates);
      Object.assign(group, updates);
    }
    managedGroups.push(group);
  }

  if (typeof chrome.tabGroups.move === 'function' && managedGroups.length > 0) {
    const unpinnedTabs = tabs
      .filter(tab => !tab.pinned)
      .sort((a, b) => a.index - b.index);
    let tabIndex = 0;
    const alreadyOrdered = managedGroups.every(group => {
      if (unpinnedTabs[tabIndex]?.groupId !== group.id) return false;
      while (unpinnedTabs[tabIndex]?.groupId === group.id) tabIndex++;
      return true;
    });

    if (!alreadyOrdered) {
      const firstUnpinnedIndex = tabs.filter(tab => tab.pinned).length;
      for (let index = managedGroups.length - 1; index >= 0; index--) {
        await chrome.tabGroups.move(managedGroups[index].id, { index: firstUnpinnedIndex });
      }
    }
  }

  return { orderedGroupCount: managedGroups.length };
}

const managedGroupReconcilePromises = new Map();
async function reconcileManagedTabGroups(windowId, options = {}) {
  const targetWindowId = await resolveTargetWindowId(windowId);
  const previousReconcile = managedGroupReconcilePromises.get(targetWindowId) || Promise.resolve();
  const currentReconcile = previousReconcile
    .catch(() => {})
    .then(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          return await reconcileManagedTabGroupsUnlocked(targetWindowId, options);
        } catch (error) {
          const retryable = /tabs cannot be edited|no group with id|cannot move|invalid value for bounds/i.test(
            error?.message || ''
          );
          if (!retryable || attempt === 1) throw error;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
      }
      return { orderedGroupCount: 0 };
    });
  managedGroupReconcilePromises.set(targetWindowId, currentReconcile);

  try {
    return await currentReconcile;
  } finally {
    if (managedGroupReconcilePromises.get(targetWindowId) === currentReconcile) {
      managedGroupReconcilePromises.delete(targetWindowId);
    }
  }
}

async function reconcileManagedTabGroupsSafely(windowId, options = {}) {
  try {
    return await reconcileManagedTabGroups(windowId, options);
  } catch (error) {
    console.warn('Could not update managed tab-group colors or order:', error);
    return { orderedGroupCount: 0, warning: error?.message || String(error) };
  }
}

function getManagedGitHubLabelGroupNames(settings, windowId) {
  const byWindow = settings?.githubManagedLabelGroupNamesByWindow;
  let scopedNames = [];
  if (byWindow && typeof byWindow === 'object' && !Array.isArray(byWindow)) {
    if (Number.isInteger(windowId)) {
      scopedNames = normalizeGitHubLabelGroupNames(byWindow[String(windowId)]);
    } else {
      scopedNames = normalizeGitHubLabelGroupNames(Object.values(byWindow).flat());
    }
  }
  return scopedNames;
}

let githubManagedLabelHistoryWrite = Promise.resolve();
async function setManagedGitHubLabelGroupNames(windowId, names) {
  const normalizedNames = normalizeGitHubLabelGroupNames(names);
  const write = githubManagedLabelHistoryWrite
    .catch(() => {})
    .then(async () => {
      const stored = await chrome.storage.local.get(['githubManagedLabelGroupNamesByWindow']);
      const current = stored.githubManagedLabelGroupNamesByWindow;
      const byWindow = current && typeof current === 'object' && !Array.isArray(current)
        ? { ...current }
        : {};
      if (normalizedNames.length > 0) byWindow[String(windowId)] = normalizedNames;
      else delete byWindow[String(windowId)];
      await chrome.storage.local.set({ githubManagedLabelGroupNamesByWindow: byWindow });
    });
  githubManagedLabelHistoryWrite = write;
  return write;
}

function getAlwaysPreservedGroupNames(settings = {}, windowId) {
  const names = new Set(ALWAYS_PRESERVED_GROUP_NAMES);
  if (settings.closedIssueGroupEnabled === true) names.add(CLOSED_GROUP_TITLE.toUpperCase());
  if (settings.githubLabelGroupsEnabled === true) {
    const labelNames = normalizeGitHubLabelGroupNames([
      ...normalizeGitHubLabelGroupNames(settings.githubLabelGroupNames),
      ...getManagedGitHubLabelGroupNames(settings, windowId),
    ]);
    for (const name of labelNames) names.add(name.toUpperCase());
  }
  return names;
}

/** Parse a min-group-size setting: any non-negative integer is valid (0 included), default 1. */
function parseMinTabs(value) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : 1;
}

function getWindowGroupLimit({ limitGroupsPerWindow, maxGroupsPerWindow }) {
  if (limitGroupsPerWindow !== true) return null;
  return Number.isSafeInteger(maxGroupsPerWindow) && maxGroupsPerWindow > 0 ? maxGroupsPerWindow : 16;
}

function normalizeTabIndices(indices) {
  if (!Array.isArray(indices)) return [];
  return indices
    .map((idx) => (typeof idx === 'string' ? parseInt(idx, 10) : idx))
    .filter((idx) => Number.isInteger(idx) && idx > 0);
}

function normalizeAiGroupsArray(value) {
  if (!Array.isArray(value)) return [];

  const groups = [];
  for (const group of value) {
    if (
      !group ||
      typeof group !== 'object' ||
      typeof group.groupName !== 'string' ||
      !group.groupName.trim() ||
      !Array.isArray(group.tabIndices)
    ) {
      continue;
    }

    const tabIndices = normalizeTabIndices(group.tabIndices);
    if (tabIndices.length === 0) continue;
    groups.push({ groupName: group.groupName, tabIndices });
  }
  return groups;
}

/** Parse AI tab-grouping response; ignores non-JSON bracketed text like [domain.com]. */
function parseAiGroupsResponse(content) {
  const candidates = [];

  const fenceMatch = content.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) candidates.push(fenceMatch[1].trim());

  const trimmed = content.trim();
  if (trimmed.startsWith('[')) candidates.push(trimmed);

  let pos = 0;
  while ((pos = content.indexOf('[', pos)) !== -1) {
    const slice = extractBracketedSlice(content, pos);
    if (slice) {
      candidates.push(slice);
      pos += slice.length;
    } else {
      pos++;
    }
  }

  const seen = new Set();
  const unique = candidates.filter((c) => {
    if (seen.has(c)) return false;
    seen.add(c);
    return true;
  });

  unique.sort((a, b) => {
    const aScore = a.startsWith('[{') ? 0 : 1;
    const bScore = b.startsWith('[{') ? 0 : 1;
    return aScore - bScore || b.length - a.length;
  });

  for (const jsonStr of unique) {
    try {
      let parsed = JSON.parse(jsonStr);
      if (!Array.isArray(parsed) && parsed && typeof parsed === 'object' && parsed.groupName) {
        parsed = [parsed];
      }
      // A constrained model can still append an empty placeholder group. Keep the
      // usable groups; tabs omitted with a discarded group are added to Misc later.
      const groups = normalizeAiGroupsArray(parsed);
      if (groups.length === 0) continue;
      return groups;
    } catch (_) {
      // try next candidate
    }
  }
  return null;
}

// ---- AI provider error handling --------------------------------------------------------------
const PROVIDER_LABELS = {
  domain: 'Group by domain',
  openai: 'OpenAI',
  claude: 'Claude',
  gemini: 'Gemini',
  'chrome-ai': 'Chrome built-in AI',
  local: 'Loopback model server',
  'custom-openai': 'OpenAI Compatible API Host'
};
// Providers that the extension contacts only on this computer.
const LOCAL_PROVIDERS = ['chrome-ai', 'local'];

function preferredAiProvider(settings) {
  const preferred = settings.aiProvider || (isFirefox ? 'local' : 'openai');
  return isFirefox && preferred === 'chrome-ai' ? 'local' : preferred;
}

function isLocalProvider(provider) {
  return LOCAL_PROVIDERS.includes(provider);
}

function providerLabel(provider) {
  return PROVIDER_LABELS[provider] || provider;
}

/**
 * Ask Chrome for one origin, turning the API's rejection (an unsupported match
 * pattern, for example) into a message the options page can show.
 */
async function requestOriginPermission(originPattern, provider) {
  let granted;
  try {
    granted = await chrome.permissions.request({ origins: [originPattern] });
  } catch (error) {
    throw new AiProviderError({
      provider,
      message: `Chrome refused host access for ${originPattern}: ${error?.message || String(error)}`
    });
  }
  if (!granted) {
    throw new Error(`Permission for ${originPattern} was not granted.`);
  }
}

async function hasOriginPermission(originPattern) {
  try {
    return await chrome.permissions.contains({ origins: [originPattern] });
  } catch {
    return false; // Chrome rejected the pattern, so treat it as not granted.
  }
}

function insecureHttpMessage(provider, subject) {
  return new AiProviderError({
    provider,
    message: `${subject} must use HTTPS. ${globalThis.HostAccess.ALLOWED_HTTP_HOSTS_HINT}`
  });
}

async function ensureCustomOpenAIHostPermission(baseUrl, requestPermission = false) {
  let urlObj;
  try {
    urlObj = new URL(baseUrl);
  } catch {
    throw new AiProviderError({
      provider: 'custom-openai',
      message: 'Enter a valid OpenAI-compatible base URL.'
    });
  }

  if (globalThis.HostAccess.isStaticallyAllowedUrl(urlObj)) {
    return;
  }

  // HTTPS anywhere; plain HTTP only to a machine on the user's own network.
  if (urlObj.protocol !== 'https:' && !globalThis.HostAccess.allowsPlainHttpUrl(urlObj)) {
    throw insecureHttpMessage('custom-openai', 'Remote OpenAI-compatible hosts');
  }

  const originPattern = globalThis.HostAccess.originPattern(urlObj);
  if (await hasOriginPermission(originPattern)) {
    return;
  }

  if (!requestPermission) {
    throw new AiProviderError({
      provider: 'custom-openai',
      message: `Host permission missing for ${originPattern}. Open Options and click "Fetch models" for this host to grant access.`
    });
  }

  await requestOriginPermission(originPattern, 'custom-openai');
}

async function customOpenAIHostAccessStatus(rawBaseUrl) {
  const baseRaw = (rawBaseUrl || '').trim();
  if (!baseRaw) return { status: 'missing-base-url' };

  let baseUrl;
  try {
    baseUrl = normalizeCustomOpenAIBaseUrl(baseRaw);
  } catch {
    return { status: 'invalid-base-url' };
  }

  let urlObj;
  try {
    urlObj = new URL(baseUrl);
  } catch {
    return { status: 'invalid-base-url' };
  }

  if (globalThis.HostAccess.isStaticallyAllowedUrl(urlObj)) {
    return { status: 'ready', baseUrl };
  }

  if (urlObj.protocol !== 'https:' && !globalThis.HostAccess.allowsPlainHttpUrl(urlObj)) {
    return { status: 'insecure-http-url', baseUrl };
  }

  const originPattern = globalThis.HostAccess.originPattern(urlObj);
  if (!(await hasOriginPermission(originPattern))) {
    return { status: 'missing-host-permission', baseUrl, originPattern };
  }
  return { status: 'ready', baseUrl, originPattern };
}

class AiProviderError extends Error {
  constructor({ provider, status, message, rawBody, cause, unavailable = false }) {
    super(message || 'AI provider error');
    this.name = 'AiProviderError';
    this.provider = provider;
    this.status = status || null;
    this.rawBody = rawBody;
    this.unavailable = unavailable;
    if (cause) this.cause = cause;
  }
}

/** Try multiple known paths to pull a useful error message out of an API JSON body. */
function extractProviderErrorMessage(body) {
  if (!body) return '';
  if (typeof body === 'string') return body;
  if (typeof body.message === 'string') return body.message;
  if (body.error) {
    if (typeof body.error === 'string') return body.error;
    if (typeof body.error.message === 'string') return body.error.message;
    if (Array.isArray(body.error) && body.error[0]?.message) return body.error[0].message;
  }
  if (Array.isArray(body.errors) && body.errors[0]?.message) return body.errors[0].message;
  try {
    return JSON.stringify(body);
  } catch (_) {
    return String(body);
  }
}

async function readErrorResponseBody(response) {
  const text = await response.text().catch(() => '');
  const bodyText = typeof text === 'string' ? text.trim() : '';
  if (!bodyText) return null;
  try {
    return JSON.parse(bodyText);
  } catch (_) {
    return bodyText;
  }
}

/** Translate any thrown error from a provider call into a user-friendly classification. */
function classifyAiError(err) {
  const provider = err?.provider;
  const status = err?.status || null;
  const baseMsg = err?.message || String(err) || '';
  const lower = baseMsg.toLowerCase();
  const label = provider ? providerLabel(provider) : 'AI provider';

  if (err?.unavailable) {
    return { type: 'unavailable', provider, summary: baseMsg, detail: baseMsg, hint: '' };
  }
  if (lower.includes('cors')) {
    return {
      type: 'cors',
      provider,
      summary: `${label} blocked browser access (CORS).`,
      detail: baseMsg,
      hint: `Your ${label} organization has disabled direct browser access. Use a different key or switch provider.`,
    };
  }
  if (status === 401 || /invalid api key|authentication|unauthorized/.test(lower)) {
    return {
      type: 'auth',
      provider,
      summary: `${label} rejected the API key (HTTP 401).`,
      detail: baseMsg,
      hint: `Update the ${label} API key in Smart Tab Organiser settings.`,
    };
  }
  if (status === 403 || /forbidden|permission denied|not allowed/.test(lower)) {
    const hint = provider === 'local'
      ? `Allow extension requests in the local server. For Ollama, restart it with OLLAMA_ORIGINS="${ollamaOrigins}"; for LM Studio, enable CORS.`
      : `Your ${label} key may not have access to the selected model.`;
    return {
      type: 'forbidden',
      provider,
      summary: `${label} denied the request (HTTP 403).`,
      detail: baseMsg,
      hint,
    };
  }
  if (status === 429 || /rate limit|quota|too many requests/.test(lower)) {
    return {
      type: 'rateLimit',
      provider,
      summary: `${label} rate limit hit (HTTP 429).`,
      detail: baseMsg,
      hint: `Wait a moment, switch ${label} model, or enable fallback providers.`,
    };
  }
  if (status === 404 || /model.*not found|no such model/.test(lower)) {
    return {
      type: 'modelMissing',
      provider,
      summary: `${label} model not available.`,
      detail: baseMsg,
      hint: `Pick a different ${label} model in settings.`,
    };
  }
  if (status && status >= 500) {
    return {
      type: 'server',
      provider,
      summary: `${label} server error (HTTP ${status}).`,
      detail: baseMsg,
      hint: `${label} is having issues. Try again or enable fallback providers.`,
    };
  }
  if (/failed to fetch|network|could not reach|load failed/.test(lower)) {
    return {
      type: 'network',
      provider,
      summary: `${label} network error.`,
      detail: baseMsg,
      hint: 'Check your internet connection or try a different provider.',
    };
  }
  if (/timed out|timeout|aborted/.test(lower)) {
    return {
      type: 'timeout',
      provider,
      summary: `${label} timed out.`,
      detail: baseMsg,
      hint: 'Try again, reduce the number of tabs, or use a different provider.',
    };
  }
  if (/used all .* tokens on hidden reasoning|reasoning model .* produced no output/.test(lower)) {
    return {
      type: 'reasoningExhausted',
      provider,
      summary: `${label} reasoning model spent all tokens on hidden reasoning.`,
      detail: baseMsg,
      hint: `Switch to a non-reasoning ${label} model (e.g. GPT-4.1 / gpt-4o) in settings.`,
    };
  }
  if (/finish_reason=length|response was cut off/.test(lower)) {
    return {
      type: 'truncated',
      provider,
      summary: `${label} response was cut off (output too long).`,
      detail: baseMsg,
      hint: `Reduce the number of tabs, or switch to a model with a larger output budget.`,
    };
  }
  if (/no response from|invalid response format|returned no content|isn't a json array|isn’t a json array/.test(lower)) {
    return {
      type: 'badResponse',
      provider,
      summary: `${label} returned an unexpected response.`,
      detail: baseMsg,
      hint: `Try again, switch ${label} model, or use a different provider.`,
    };
  }
  if (/api key not configured/.test(lower)) {
    return {
      type: 'missingKey',
      provider,
      summary: `${label} API key not configured.`,
      detail: baseMsg,
      hint: `Add a ${label} API key in Smart Tab Organiser settings.`,
    };
  }
  return {
    type: 'unknown',
    provider,
    summary: status ? `${label} error (HTTP ${status}).` : `${label} error.`,
    detail: baseMsg,
    hint: '',
  };
}

const AI_AVAILABILITY_FAILURES = new Set([
  'unavailable', 'cors', 'auth', 'forbidden', 'rateLimit', 'modelMissing', 'server', 'network', 'timeout', 'missingKey'
]);

/** Single-line short summary suitable for the cramped Chrome notification body. */
function shortFailureLabel(classification) {
  // Strip leading "<Provider> " from the summary so we can prefix with provider label ourselves
  const label = classification.provider ? providerLabel(classification.provider) : '';
  const summary = classification.summary || '';
  const stripped = label && summary.startsWith(label + ' ') ? summary.slice(label.length + 1) : summary;
  // Drop trailing period for tighter list rendering
  return stripped.replace(/\.$/, '');
}

/** Compose a single message describing all provider failures for extension UI. */
function buildMultiProviderErrorMessage(failures) {
  if (!failures || failures.length === 0) return 'AI organization failed.';
  if (failures.length === 1) {
    const c = failures[0].classification;
    const rawDetail = typeof c.detail === 'string' ? c.detail.trim() : '';
    const conciseDetail = rawDetail.length > 240 ? `${rawDetail.slice(0, 237)}...` : rawDetail;
    const detail = c.type === 'unknown' && conciseDetail && conciseDetail !== c.summary
      ? ` ${conciseDetail}`
      : '';
    const hint = c.hint ? ` ${c.hint}` : '';
    return `${c.summary}${detail}${hint}`;
  }
  const lines = failures.map((f) => `• ${providerLabel(f.provider)}: ${shortFailureLabel(f.classification)}`);
  // For multi-failure notifications, keep it tight: list providers + one shared next step.
  return `${lines.join('\n')}\nOpen extension options for details and fixes.`;
}

// ---- end AI provider error handling ----------------------------------------------------------

// Initialize default settings on install
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    console.log('Extension installed');
    chrome.storage.local.set({
      ignoreQuery: true,
      ignoreHash: true,
      reloadTabs: false
    });
  } else if (details.reason === 'update') {
    console.log('Extension updated');
  }
  // Context menu: right-click extension icon
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'dedupe-and-organize',
      title: 'Organize tabs',
      contexts: ['action']
    });
    chrome.contextMenus.create({
      id: 'reorganize-window',
      title: 'Reorganize this window',
      contexts: ['action']
    });
    chrome.contextMenus.create({
      id: 'reload-all-tabs',
      title: 'Reload all tabs',
      contexts: ['action']
    });
    chrome.contextMenus.create({
      id: 'collapse-all-groups',
      title: 'Collapse all tab groups',
      contexts: ['action']
    });
    chrome.contextMenus.create({
      id: 'expand-all-groups',
      title: 'Expand all tab groups',
      contexts: ['action']
    });
    chrome.contextMenus.create({
      id: 'edit-extension-options',
      title: 'Edit extension options',
      contexts: ['action']
    });
  });
  // Update badge and context menu state on install/update
  updateBadge();
});

let isOrganizing = false;
let loadingSpinnerInterval = null;
let toolbarActionInProgress = false;
let toolbarFeedbackTimer = null;

// Update badge when extension starts
updateBadge();

// Circle quadrant spinner – visible, symmetrical, well-centered in badge
const SPINNER_CHARS = ['◐', '◓', '◑', '◒'];
let spinnerIndex = 0;

// Animated loading spinner badge
function startLoadingSpinner() {
  chrome.action.setBadgeBackgroundColor({ color: '#2196F3' });
  const tick = () => {
    chrome.action.setBadgeText({ text: SPINNER_CHARS[spinnerIndex] });
    spinnerIndex = (spinnerIndex + 1) % SPINNER_CHARS.length;
  };
  tick(); // show first frame immediately
  loadingSpinnerInterval = setInterval(tick, 80); // ~3 rotations/sec with 4 frames
}

function stopLoadingSpinner() {
  if (loadingSpinnerInterval) {
    clearInterval(loadingSpinnerInterval);
    loadingSpinnerInterval = null;
  }
  chrome.action.setBadgeText({ text: '' });
}

// Run organize with badge + notification feedback (for icon/context menu/command)
async function runOrganizeWithFeedback(windowId, options = {}) {
  if (isOrganizing) return;
  isOrganizing = true;

  // Show animated spinner badge
  startLoadingSpinner();
  chrome.action.setTitle({ title: 'Organizing tabs...' });
  chrome.contextMenus.update('dedupe-and-organize', { enabled: false }).catch(() => {});

  try {
    const targetWindowId = await resolveTargetWindowId(windowId);
    const settings = await chrome.storage.local.get([
      'ignoreQuery', 'ignoreHash', 'reloadTabs',
      'customInstructionsOptions', 'preserveGroups', 'preserveGroupsMinTabs', 'mergeIntoExisting'
    ]);
    // Refresh PRs first so dedupe keeps the managed PR copy. Refresh issue groups after dedupe.
    const githubPrSync = await syncEnabledReviewAndIssueGroups(targetWindowId, {
      includePr: true,
      includeIssues: false,
      includeLabelGroups: options.includeLabelGroups !== false,
    }).catch(() => ({ stopRemainingSyncs: false }));
    const ignoreQuery = settings.ignoreQuery !== false;
    const ignoreHash = settings.ignoreHash !== false;
    const reloadTabs = settings.reloadTabs === true;
    const dedupeResult = await closeDuplicates(ignoreQuery, ignoreHash, reloadTabs, targetWindowId);
    if (!dedupeResult.success) throw new Error(dedupeResult.error || 'Duplicate removal failed');
    await dedupeAndTidyPinned(ignoreQuery, ignoreHash, targetWindowId);
    const githubIssueSync = await syncEnabledReviewAndIssueGroups(targetWindowId, {
      includePr: false,
      includeIssues: true,
      includeLabelGroups: options.includeLabelGroups !== false,
      blockedByEarlierSync: githubPrSync.stopRemainingSyncs,
    }).catch(() => ({ preservedTabIds: [] }));

    const preserveGroups = settings.preserveGroups !== false;
    const preserveGroupsMinTabs = parseMinTabs(settings.preserveGroupsMinTabs);
    const mergeIntoExisting = settings.mergeIntoExisting === true;
    const customInstructions = settings.customInstructionsOptions || '';

    await notifyDesktop('organize-progress', {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: 'Organizing tabs',
      message: 'Grouping tabs in this window...'
    });

    const result = await organizeTabs(
      preserveGroups,
      mergeIntoExisting,
      customInstructions,
      preserveGroupsMinTabs,
      targetWindowId,
      githubIssueSync.preservedTabIds,
      { refineOnce: options.refineOnce }
    );
    chrome.notifications.clear('organize-progress');
    if (!result.success) {
      const failures = result.failures || [];
      const title = failures.length > 1
        ? `AI organization failed (tried ${failures.length} providers)`
        : failures.length === 1
          ? `AI organization failed — ${failures[0].providerLabel}`
          : 'AI organization failed';
      await notifyDesktop(undefined, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title,
        message: result.error || 'An error occurred'
      });
      return result;
    }
    await reconcileManagedTabGroupsSafely(targetWindowId, {
      includeLabelGroups: options.includeLabelGroups === false ? false : undefined,
    });
    const fb = result.fallbackInfo;
    const titleSuccess = result.providerUsed === 'domain'
      ? 'Tabs grouped by domain'
      : fb ? `Tabs organized (used ${providerLabel(fb.providerUsed)} fallback)` : 'Tabs organized';
    let message = result.refined
      ? `Moved ${result.movedCount} tab(s); created ${result.groupCount} group(s).`
      : `Grouped ${result.groupedCount} tab(s); created ${result.groupCount} group(s).`;
    if (result.mergedGroupCount > 0) {
      message += ` Merged ${result.mergedGroupCount} duplicate group(s).`;
    }
    if (result.groupLimitReached) {
      message += ` Reached the limit of ${result.groupLimitReached} groups per window.`;
    }
    if (fb) {
      message += `\n${fb.primaryFailedLabel} failed: ${fb.primaryFailedSummary}`;
    } else if (result.domainFallback) {
      message += ' Grouped by site because no AI model was available.';
    }
    await notifyDesktop(undefined, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: titleSuccess,
      message
    });
    return { ...result, message };
  } catch (err) {
    chrome.notifications.clear('organize-progress');
    await notifyDesktop(undefined, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: 'Organization failed',
      message: err.message || 'An error occurred'
    });
    return { success: false, error: err.message || 'Organization failed' };
  } finally {
    isOrganizing = false;
    stopLoadingSpinner();
    chrome.action.setTitle({ title: 'Tidy pinned tabs (left-click)' }).catch(() => {});
    chrome.contextMenus.update('dedupe-and-organize', { enabled: true }).catch(() => {});
    updateBadge(); // Restore duplicate-count badge

    // Check if any windows have pending auto-organize runs
    for (const [windowId, isPending] of autoOrganizePending) {
      if (isPending) {
        autoOrganizePending.delete(windowId);
        // Retry the auto-organize for this window
        scheduleAutoOrganize(windowId);
      }
    }
  }
}

// Notification failures must never change the result of a tab operation.
let notificationGeneration = 0;
async function notifyDesktop(id, options) {
  const generation = notificationGeneration;
  try {
    const { showNotifications } = await chrome.storage.local.get('showNotifications');
    if (showNotifications !== true || generation !== notificationGeneration) return;
    const created = id
      ? await chrome.notifications.create(id, options)
      : await chrome.notifications.create(options);
    if (generation !== notificationGeneration) await chrome.notifications.clear(created);
  } catch (error) {
    console.warn('Desktop notification unavailable:', error);
  }
}

// Deduplicate then tidy pinned tabs (unpin non-matching, pin & order matching)
async function runDedupeAndTidyPinned(windowId, options = {}) {
  try {
    const targetWindowId = await resolveTargetWindowId(windowId);
    const settings = await chrome.storage.local.get([
      'ignoreQuery', 'ignoreHash', 'reloadTabs'
    ]);
    const githubPrSync = await syncEnabledReviewAndIssueGroups(targetWindowId, {
      includePr: true,
      includeIssues: false,
      includeLabelGroups: options.includeLabelGroups !== false,
    }).catch(() => ({ stopRemainingSyncs: false }));
    const ignoreQuery = settings.ignoreQuery !== false;
    const ignoreHash = settings.ignoreHash !== false;
    const reloadTabs = settings.reloadTabs === true;
    const dedupeResult = await closeDuplicates(ignoreQuery, ignoreHash, reloadTabs, targetWindowId);
    if (!dedupeResult.success) {
      throw new Error(dedupeResult.error || 'Duplicate removal failed');
    }
    const result = await dedupeAndTidyPinned(ignoreQuery, ignoreHash, targetWindowId);
    await syncEnabledReviewAndIssueGroups(targetWindowId, {
      includePr: false,
      includeIssues: true,
      includeLabelGroups: options.includeLabelGroups !== false,
      blockedByEarlierSync: githubPrSync.stopRemainingSyncs,
    }).catch(() => {});
    await reconcileManagedTabGroupsSafely(targetWindowId, {
      includeLabelGroups: options.includeLabelGroups === false ? false : undefined,
    });
    const message = [dedupeResult.closedCount > 0 ? dedupeResult.message : '', result.message]
      .filter(Boolean).join('. ');
    if (result.success) {
      await notifyDesktop(undefined, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title: 'Pinned tabs tidied',
        message: message || 'Pinned tabs updated.'
      });
    } else {
      await notifyDesktop(undefined, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title: 'Tidy pinned tabs failed',
        message: result.error || 'An error occurred'
      });
    }
    updateBadge();
    return { ...result, message };
  } catch (error) {
    console.error('Error in runDedupeAndTidyPinned:', error);
    await notifyDesktop(undefined, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: 'Tidy pinned tabs failed',
      message: error.message || 'An error occurred'
    });
    updateBadge();
    return { success: false, error: error.message || 'Tidy pinned tabs failed' };
  }
}

// Auto-organize: per-window timers and pending state
const autoOrganizeTimers = new Map(); // windowId -> timeout handle
const autoOrganizeAlarms = new Set(); // windowIds using chrome.alarms
const autoOrganizePending = new Map(); // windowId -> boolean (whether a run is queued)
const ALARM_THRESHOLD_SECONDS = 30;
const autoOrganizeGenerations = new Map(); // windowId -> generation; invalidates stale async scheduling
const AUTO_ORGANIZE_ALARM_PREFIX = 'autoOrganize_';

// Schedule auto-organize for a specific window
function scheduleAutoOrganize(windowId) {
  // Cancel existing timer/alarm immediately before any async work (P1 issue #2)
  const existingTimer = autoOrganizeTimers.get(windowId);
  if (existingTimer) {
    clearTimeout(existingTimer);
    autoOrganizeTimers.delete(windowId);
  }
  chrome.alarms.clear(`autoOrganize_${windowId}`);
  autoOrganizeAlarms.delete(windowId);

  // Invalidate in-flight scheduling for this window only
  const generation = (autoOrganizeGenerations.get(windowId) || 0) + 1;
  autoOrganizeGenerations.set(windowId, generation);

  (async () => {
    try {
      // Get current settings
      const settings = await chrome.storage.local.get(['autoOrganizeEnabled', 'autoOrganizeDelay']);

      // Check if this scheduling was invalidated by a newer call (P1 issue #2)
      if (generation !== autoOrganizeGenerations.get(windowId)) {
        return;
      }

      const enabled = settings.autoOrganizeEnabled === true;
      const delaySeconds = Number(settings.autoOrganizeDelay) || 5;

      // If disabled, clear any pending work for this window
      if (!enabled) {
        autoOrganizePending.delete(windowId);
        return;
      }

      // Check at execution time instead of scheduling time (P2 issue #3)
      // This handles tabs with pendingUrl that haven't committed yet

      // For delays >=30s, use chrome.alarms API (service worker safe) (P2 issue #4)
      if (delaySeconds >= ALARM_THRESHOLD_SECONDS) {
        chrome.alarms.create(`autoOrganize_${windowId}`, {
          delayInMinutes: delaySeconds / 60
        });
        autoOrganizeAlarms.add(windowId);
      } else {
        // For delays <30s, use setTimeout
        const timer = setTimeout(() => {
          executeAutoOrganize(windowId);
          autoOrganizeTimers.delete(windowId);
        }, delaySeconds * 1000);
        autoOrganizeTimers.set(windowId, timer);
      }
    } catch (error) {
      console.error('Error scheduling auto-organize:', error);
    }
  })();
}

// Execute auto-organize for a window
async function executeAutoOrganize(windowId) {
  try {
    // Remove from alarms tracking set
    autoOrganizeAlarms.delete(windowId);

    // Re-check settings at execution time (user may have disabled it during delay)
    const settings = await chrome.storage.local.get(['autoOrganizeEnabled']);
    if (settings.autoOrganizeEnabled !== true) {
      autoOrganizePending.delete(windowId);
      return; // User disabled it while timer was pending
    }

    // Check if there are any organizable tabs at execution time (P2 issue #3)
    // This handles tabs that had pendingUrl at creation time
    const validTabs = await getOrganizableTabs(windowId);
    if (validTabs.length === 0) {
      autoOrganizePending.delete(windowId);
      return; // No valid tabs to organize
    }

    // If already organizing, mark as pending and retry after current run
    if (isOrganizing) {
      autoOrganizePending.set(windowId, true);
      return;
    }

    // Clear pending flag and run organization
    autoOrganizePending.delete(windowId);
    await runOrganizeWithFeedback(windowId, { silent: true });
  } catch (error) {
    console.error('Error executing auto-organize:', error);
    autoOrganizePending.delete(windowId);
  }
}

// Listen for chrome.alarms for delays >30s
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name.startsWith(AUTO_CLOSE_ALARM_PREFIX)) {
    const tabId = Number(alarm.name.slice(AUTO_CLOSE_ALARM_PREFIX.length));
    if (Number.isInteger(tabId)) closeAutoCloseTab(tabId);
    return;
  }
  if (alarm.name.startsWith('autoOrganize_')) {
    const windowId = Number(alarm.name.replace('autoOrganize_', ''));
    if (!isNaN(windowId)) {
      executeAutoOrganize(windowId);
    }
  }
});

// Listen for new tabs and schedule auto-organize for that window
chrome.tabs.onCreated.addListener((tab) => {
  if (tab.windowId) {
    scheduleAutoOrganize(tab.windowId);
  }
  scheduleAutoClose(tab);
});

// ---- Auto-close tabs matching URL patterns ----------------------------------------------------
// For launcher pages (Teams, Zoom, ...) that hand a link to a desktop app and leave the tab behind.
const AUTO_CLOSE_ALARM_PREFIX = 'autoCloseTab_';
const AUTO_CLOSE_SETTING_KEYS = ['autoCloseEnabled', 'autoCloseUrls', 'autoCloseDelay'];
const autoCloseTimers = new Map(); // tabId -> setTimeout handle
const autoCloseAlarms = new Set(); // tabIds using chrome.alarms

async function loadAutoCloseRules() {
  const settings = await chrome.storage.local.get(AUTO_CLOSE_SETTING_KEYS);
  if (settings.autoCloseEnabled !== true) return null;
  const { patterns } = globalThis.parseAutoCloseUrlPatterns(settings.autoCloseUrls);
  if (patterns.length === 0) return null;
  return { patterns, delaySeconds: globalThis.normalizeAutoCloseDelay(settings.autoCloseDelay) };
}

function cancelAutoClose(tabId) {
  clearTimeout(autoCloseTimers.get(tabId));
  autoCloseTimers.delete(tabId);
  if (autoCloseAlarms.delete(tabId)) chrome.alarms.clear(`${AUTO_CLOSE_ALARM_PREFIX}${tabId}`);
}

function cancelAllAutoCloses() {
  for (const tabId of [...autoCloseTimers.keys(), ...autoCloseAlarms]) cancelAutoClose(tabId);
  // Alarms outlive the service worker, so also clear ones scheduled before a restart.
  Promise.resolve(chrome.alarms.getAll())
    .then((alarms) => {
      for (const alarm of alarms || []) {
        if (alarm.name.startsWith(AUTO_CLOSE_ALARM_PREFIX)) chrome.alarms.clear(alarm.name);
      }
    })
    .catch(() => {});
}

/** Close the tab if it still matches the current rules. Never closes a window's last tab or a pinned tab. */
async function closeAutoCloseTab(tabId) {
  cancelAutoClose(tabId);
  try {
    const rules = await loadAutoCloseRules();
    if (!rules) return;
    const tab = await chrome.tabs.get(tabId);
    if (!tab || tab.pinned || !globalThis.urlMatchesAutoClose(tab.url, rules.patterns)) return;
    const siblings = await chrome.tabs.query({ windowId: tab.windowId });
    if (siblings.length <= 1) return;
    await chrome.tabs.remove(tabId);
  } catch (error) {
    if (!isStaleTabError(error)) console.warn('Could not auto-close a tab:', error);
  }
}

async function scheduleAutoClose(tab) {
  const tabId = tab?.id;
  const url = tab?.url || tab?.pendingUrl;
  if (!Number.isInteger(tabId) || !url) return;
  if (autoCloseTimers.has(tabId) || autoCloseAlarms.has(tabId)) return;
  const rules = await loadAutoCloseRules();
  if (!rules || !globalThis.urlMatchesAutoClose(url, rules.patterns)) return;
  if (autoCloseTimers.has(tabId) || autoCloseAlarms.has(tabId)) return;
  if (rules.delaySeconds >= ALARM_THRESHOLD_SECONDS) {
    // Alarms survive service-worker shutdown; timers do not.
    chrome.alarms.create(`${AUTO_CLOSE_ALARM_PREFIX}${tabId}`, { delayInMinutes: rules.delaySeconds / 60 });
    autoCloseAlarms.add(tabId);
  } else {
    autoCloseTimers.set(tabId, setTimeout(() => closeAutoCloseTab(tabId), rules.delaySeconds * 1000));
  }
}

chrome.tabs.onRemoved.addListener(cancelAutoClose);
// ---- end auto-close ---------------------------------------------------------------------------

// Listen for storage changes to handle opt-out during pending timer
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.showNotifications && changes.showNotifications.newValue !== true) {
    notificationGeneration++;
    chrome.notifications.getAll()
      .then(active => Promise.all(Object.keys(active).map(id => chrome.notifications.clear(id))))
      .catch(error => console.warn('Could not dismiss desktop notifications:', error));
  }
  if (area === 'local' && changes.autoCloseEnabled && changes.autoCloseEnabled.newValue !== true) {
    cancelAllAutoCloses();
  }
  if (area === 'local' && changes.autoOrganizeEnabled) {
    // If user disabled auto-organize, clear all pending timers and alarms (P1 issue #1)
    if (changes.autoOrganizeEnabled.newValue !== true) {
      // Clear setTimeout timers
      for (const [windowId, timer] of autoOrganizeTimers) {
        clearTimeout(timer);
      }
      autoOrganizeTimers.clear();

      // Clear chrome.alarms for all tracked alarm windows
      for (const windowId of autoOrganizeAlarms) {
        chrome.alarms.clear(`${AUTO_ORGANIZE_ALARM_PREFIX}${windowId}`);
      }
      autoOrganizeAlarms.clear();
      // Alarms outlive the service worker, so also clear ones scheduled before a restart.
      Promise.resolve(chrome.alarms.getAll())
        .then((alarms) => {
          for (const alarm of alarms || []) {
            if (alarm.name.startsWith(AUTO_ORGANIZE_ALARM_PREFIX)) chrome.alarms.clear(alarm.name);
          }
        })
        .catch(() => {});

      autoOrganizePending.clear();

      // Invalidate any in-flight scheduling for every window
      for (const [windowId, generation] of autoOrganizeGenerations) {
        autoOrganizeGenerations.set(windowId, generation + 1);
      }
    }
  }
});

function showToolbarResult(result) {
  const message = result.success ? result.message || 'Tab action finished.' : result.error || 'Tab action failed.';
  chrome.action.setTitle({ title: message }).catch(() => {});
  if (isOrganizing) return;
  chrome.action.setBadgeBackgroundColor({ color: result.success ? '#17634f' : '#B3261E' }).catch(() => {});
  chrome.action.setBadgeText({ text: result.success ? '✓' : '!' }).catch(() => {});
  toolbarFeedbackTimer = setTimeout(() => {
    toolbarFeedbackTimer = null;
    updateBadge();
  }, 8000);
}

// Keep the result visible even when the operating system hides notifications.
chrome.action.onClicked.addListener(async (tab) => {
  if (toolbarActionInProgress || isOrganizing) return;
  toolbarActionInProgress = true;
  clearTimeout(toolbarFeedbackTimer);
  toolbarFeedbackTimer = null;
  chrome.action.setBadgeBackgroundColor({ color: '#17634f' }).catch(() => {});
  chrome.action.setBadgeText({ text: '…' }).catch(() => {});
  chrome.action.setTitle({ title: 'Checking tabs…' }).catch(() => {});
  try {
    const { organizeOnClick, githubLabelGroupsOnClick } = await chrome.storage.local.get([
      'organizeOnClick', 'githubLabelGroupsOnClick'
    ]);
    const options = { includeLabelGroups: githubLabelGroupsOnClick !== false };
    const result = organizeOnClick === true
      ? await runOrganizeFromUserGesture(tab?.windowId, options)
      : await runDedupeAndTidyPinned(tab?.windowId, options);
    if (result) showToolbarResult(result);
  } catch (error) {
    console.error('Error on extension icon click:', error);
    showToolbarResult({ success: false, error: error.message });
  } finally {
    toolbarActionInProgress = false;
    if (toolbarFeedbackTimer === null) updateBadge();
  }
});

// Right-click extension icon -> context menu
async function collapseAllTabGroups() {
  try {
    const window = await chrome.windows.getLastFocused();
    if (!window?.id) return;
    const groups = await chrome.tabGroups.query({ windowId: window.id });
    await Promise.all(groups.map(g => chrome.tabGroups.update(g.id, { collapsed: true })));
  } catch (err) {
    console.error('Error collapsing tab groups:', err);
  }
}

async function expandAllTabGroups() {
  try {
    const window = await chrome.windows.getLastFocused();
    if (!window?.id) return;
    const groups = await chrome.tabGroups.query({ windowId: window.id });
    await Promise.all(groups.map(g => chrome.tabGroups.update(g.id, { collapsed: false })));
  } catch (err) {
    console.error('Error expanding tab groups:', err);
  }
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'dedupe-and-organize') {
    runOrganizeFromUserGesture(tab?.windowId);
  } else if (info.menuItemId === 'reorganize-window') {
    return runOrganizeFromUserGesture(tab?.windowId, { refineOnce: true });
  } else if (info.menuItemId === 'reload-all-tabs') {
    reloadAllTabs(tab?.windowId);
  } else if (info.menuItemId === 'collapse-all-groups') {
    collapseAllTabGroups();
  } else if (info.menuItemId === 'expand-all-groups') {
    expandAllTabGroups();
  } else if (info.menuItemId === 'edit-extension-options') {
    return chrome.runtime.openOptionsPage().catch(error => {
      console.error('[Smart Tab Organiser] Could not open settings:', error);
    });
  }
});

// User-assigned keyboard shortcut.
chrome.commands.onCommand.addListener((command) => {
  if (command === 'organize-tabs') {
    runOrganizeFromUserGesture();
  }
});

// Count duplicate tabs
async function countDuplicates() {
  try {
    const settings = await chrome.storage.local.get(['ignoreQuery', 'ignoreHash']);
    const ignoreQuery = settings.ignoreQuery !== false; // default to true
    const ignoreHash = settings.ignoreHash !== false; // default to true
    
    // Get all tabs in the current window with URLs loaded (handles suspended tabs)
    let tabs = await getAllTabsWithUrls();
    tabs = await refreshTabsForDedupe(tabs);
    
    if (tabs.length <= 1) {
      return 0;
    }
    
    // Group tabs by normalized URL
    const tabGroups = new Map();
    
    tabs.forEach(tab => {
      // Skip invalid or special URLs
      if (!isValidUrl(tab.url)) {
        return;
      }
      
      const normalizedUrl = normalizeUrl(tab.url, ignoreQuery, ignoreHash);
      
      // Skip invalid normalized URLs (they won't match anything anyway)
      if (normalizedUrl.startsWith('__invalid__') || normalizedUrl.startsWith('__error__')) {
        return;
      }
      
      if (!tabGroups.has(normalizedUrl)) {
        tabGroups.set(normalizedUrl, []);
      }
      
      tabGroups.get(normalizedUrl).push(tab);
    });
    
    // Count duplicates (tabs that would be closed)
    let duplicateCount = 0;
    
    tabGroups.forEach((groupTabs) => {
      if (groupTabs.length > 1) {
        // All but one are duplicates
        duplicateCount += groupTabs.length - 1;
      }
    });
    
    return duplicateCount;
  } catch (error) {
    console.error('Error counting duplicates:', error);
    return 0;
  }
}

// Update the badge text and context menu enabled state
async function updateBadge() {
  if (isOrganizing || toolbarActionInProgress || toolbarFeedbackTimer !== null) return;
  const duplicateCount = await countDuplicates();
  if (isOrganizing || toolbarActionInProgress || toolbarFeedbackTimer !== null) return;

  if (duplicateCount > 0) {
    chrome.action.setBadgeText({ text: duplicateCount.toString() });
    chrome.action.setBadgeBackgroundColor({ color: '#FF4444' });
  } else {
    chrome.action.setBadgeText({ text: '' });
  }
}

// Tab events fire in bursts (onUpdated fires several times per page load) and each
// badge update queries every tab, so coalesce them.
let updateBadgeTimer = null;
function scheduleBadgeUpdate() {
  if (updateBadgeTimer) clearTimeout(updateBadgeTimer);
  updateBadgeTimer = setTimeout(() => {
    updateBadgeTimer = null;
    updateBadge();
  }, 300);
}

// Update badge when tabs are created, updated, or removed.
chrome.tabs.onCreated.addListener(scheduleBadgeUpdate);

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  scheduleBadgeUpdate();
  if (typeof changeInfo?.url === 'string') {
    scheduleAutoClose({ ...tab, id: tabId, url: changeInfo.url });
    removeNavigatedTabFromManagedGitHubGroup(tabId, changeInfo.url, tab).catch(error => {
      if (!isStaleTabError(error)) console.warn('Could not update a navigated GitHub issue tab:', error);
    });
  }
});

chrome.tabs.onRemoved.addListener(scheduleBadgeUpdate);

chrome.tabs.onActivated.addListener(scheduleBadgeUpdate);

// Also update badge when window focus changes (user switches windows).
chrome.windows.onFocusChanged.addListener(scheduleBadgeUpdate);

chrome.windows.onRemoved.addListener((windowId) => {
  setManagedGitHubLabelGroupNames(windowId, []).catch(error => {
    console.warn('Could not remove GitHub label-group history for a closed window:', error);
  });
});

// Check if URL is valid and processable
function isValidUrl(url) {
  if (!url || typeof url !== 'string' || url.trim() === '') {
    return false;
  }
  
  // Skip special Chrome URLs
  if (url.startsWith('chrome://') || 
      url.startsWith('chrome-extension://') ||
      url.startsWith('about:') ||
      url.startsWith('edge://')) {
    return false;
  }
  
  // Check if it's a valid URL format
  try {
    new URL(url);
    return true;
  } catch (e) {
    return false;
  }
}

function isStaleTabError(e) {
  const msg = e?.message || String(e);
  return msg.includes('No tab with id');
}

// Ensure tab has a URL loaded (handles suspended/inactive tabs in Arc)
async function ensureTabUrl(tab) {
  // If tab already has a valid URL, return it
  if (tab.url && isValidUrl(tab.url)) {
    return tab.url;
  }

  // Tab may have been closed between query and get (common during badge updates)
  try {
    const fullTab = await chrome.tabs.get(tab.id);
    if (fullTab.url && isValidUrl(fullTab.url)) {
      return fullTab.url;
    }
  } catch (e) {
    if (isStaleTabError(e)) {
      return null;
    }
    console.warn(`Could not load URL for tab ${tab.id}:`, e);
  }

  return tab.url || '';
}

// HTTP(S) tabs suitable for AI organization (after URLs are resolved)
function isOrganizableHttpTab(tab) {
  const url = tab.url || '';
  return !url.startsWith('chrome://') &&
    !url.startsWith('chrome-extension://') &&
    !url.startsWith('edge://') &&
    !url.startsWith('about:') &&
    url.startsWith('http');
}

/** Lowercase a hostname and drop terminal dots, which are DNS-equivalent to the bare name. */
function normalizeExcludedHostname(hostname) {
  return String(hostname || '').trim().toLowerCase().replace(/\.+$/, '');
}

/** Convert Unicode hostnames to the same punycode form used by URL.hostname. */
function canonicalizeExcludedHostname(hostname) {
  const normalized = normalizeExcludedHostname(hostname);
  if (!normalized) return '';
  try {
    return normalizeExcludedHostname(new URL(`http://${normalized}`).hostname);
  } catch (_) {
    return normalized;
  }
}

/**
 * Parse the "Never organize these domains" setting. One domain per line; blank lines and
 * `#` comments are ignored; full URLs and a leading `*.` are accepted.
 */
function parseExcludedDomains(value) {
  const lines = Array.isArray(value) ? value : String(value || '').split(/\r?\n/);
  const domains = new Set();
  for (const rawLine of lines) {
    let line = String(rawLine || '').replace(/#.*$/, '').trim().toLowerCase();
    if (!line) continue;
    if (line.includes('://')) {
      try {
        line = new URL(line).hostname;
      } catch (_) {
        continue;
      }
    } else {
      line = line.split(/[/?#:]/)[0];
    }
    line = canonicalizeExcludedHostname(line.replace(/^\*\./, '').replace(/^\.+/, ''));
    if (line && /^[a-z0-9.-]+$/.test(line)) domains.add(line);
  }
  return Array.from(domains);
}

/** True when a URL's host is an excluded domain or one of its subdomains. */
function urlMatchesExcludedDomain(rawUrl, excludedDomains) {
  if (!rawUrl) return false;
  let hostname;
  try {
    hostname = canonicalizeExcludedHostname(new URL(rawUrl).hostname);
  } catch (_) {
    return false;
  }
  if (!hostname) return false;
  return excludedDomains.some(domain => hostname === domain || hostname.endsWith(`.${domain}`));
}

/**
 * True when either the committed or the pending URL is excluded. Chrome reports both while a
 * navigation is in flight, so checking only `url || pendingUrl` would let a non-excluded current
 * URL mask an excluded destination.
 */
function isExcludedTab(tab, excludedDomains) {
  if (!excludedDomains || excludedDomains.length === 0) return false;
  return urlMatchesExcludedDomain(tab.url, excludedDomains) ||
    urlMatchesExcludedDomain(tab.pendingUrl, excludedDomains);
}

/** Recompute excluded tab ids from live tab state, for use right before moving tabs. */
async function collectExcludedTabIds(windowId, excludedDomains) {
  if (!excludedDomains || excludedDomains.length === 0) return new Set();
  const tabs = await chrome.tabs.query(tabQueryForWindow(windowId));
  return new Set(tabs.filter(tab => isExcludedTab(tab, excludedDomains)).map(tab => tab.id));
}

/**
 * One eligibility rule for every tab the AI prompt may mention: pinned, split-view,
 * excluded-domain, explicitly preserved, and extension-managed tabs never reach the model,
 * whether they appear in the numbered list or as an existing-group sample.
 */
function isTabEligibleForAi(tab, { excludedDomains, additionalPreservedTabIdSet, alwaysPreservedGroupIds }) {
  if (tab.pinned) return false;
  if (isInSplitView(tab)) return false;
  if (additionalPreservedTabIdSet.has(tab.id)) return false;
  if (alwaysPreservedGroupIds.has(tab.groupId)) return false;
  return !isExcludedTab(tab, excludedDomains);
}

async function getOrganizableTabs(windowId) {
  const tabs = await getAllTabsWithUrls(windowId);
  return tabs.filter(isOrganizableHttpTab);
}

/** Keep only tabs that still match the snapshot sent to the AI provider. */
async function filterUnchangedTabIds(tabIds, snapshotsById, windowId, excludedDomains = null) {
  const unchanged = await Promise.all(
    tabIds.map(async (id) => {
      const snapshot = snapshotsById.get(id);
      if (!snapshot) return null;

      try {
        const tab = await chrome.tabs.get(id);
        const currentUrl = tab.url || '';
        const snapshotUrl = snapshot.url || '';
        const snapshotWasNavigating = snapshot.pendingUrl && snapshot.pendingUrl !== snapshotUrl;
        const tabIsNavigating = tab.pendingUrl && tab.pendingUrl !== currentUrl;
        if (snapshotWasNavigating || tabIsNavigating) return null;
        if (tab.windowId !== windowId || tab.pinned || isInSplitView(tab)) return null;
        // A tab may have committed to an excluded domain while the provider was answering.
        if (excludedDomains && isExcludedTab(tab, excludedDomains)) return null;
        if (tab.groupId !== snapshot.groupId || currentUrl !== snapshotUrl) return null;
        return id;
      } catch (error) {
        return isStaleTabError(error) ? null : Promise.reject(error);
      }
    })
  );
  return unchanged.filter((id) => id !== null);
}

/** Ungroup eligible tabs only after the AI returns a usable plan. */
async function ungroupReorganizableTabs(snapshots, windowId, excludedDomains, retainedTabIds) {
  const tabIdsByGroup = new Map();
  for (const tab of snapshots.values()) {
    if (!(tab.groupId >= 0) || retainedTabIds?.has(tab.id)) continue;
    if (!tabIdsByGroup.has(tab.groupId)) tabIdsByGroup.set(tab.groupId, []);
    tabIdsByGroup.get(tab.groupId).push(tab.id);
  }

  for (const [groupId, tabIds] of tabIdsByGroup) {
    const groupTabs = await chrome.tabs.query({ groupId });
    if (groupTabs.some(isInSplitView)) continue;
    const unchanged = await filterUnchangedTabIds(tabIds, snapshots, windowId, excludedDomains);
    if (!unchanged.length) continue;
    await chrome.tabs.ungroup(unchanged);
    for (const id of unchanged) {
      snapshots.set(id, { ...snapshots.get(id), groupId: -1 });
    }
  }
}

// Get all tabs with their URLs loaded (handles suspended tabs)
async function getAllTabsWithUrls(windowId) {
  const tabs = await chrome.tabs.query(tabQueryForWindow(windowId));
  
  // For tabs without URLs, try to load them
  // This is especially important for Arc browser which suspends inactive tabs
  const tabsWithUrls = await Promise.all(
    tabs.map(async (tab) => {
      const url = await ensureTabUrl(tab);
      if (url === null) return null;
      return { ...tab, url };
    })
  );

  return tabsWithUrls.filter(Boolean);
}

// Normalize URL for comparison
function normalizeUrl(url, ignoreQuery, ignoreHash) {
  // Validate URL first
  if (!isValidUrl(url)) {
    // Return a unique identifier for invalid URLs so they don't match anything
    return `__invalid__${url}`;
  }
  
  try {
    const urlObj = new URL(url);
    
    // Normalize hostname to lowercase (domains are case-insensitive)
    urlObj.hostname = urlObj.hostname.toLowerCase();
    
    // Normalize pathname to lowercase (most web servers treat paths as case-insensitive)
    // This handles cases like GitHub where repository names are case-insensitive
    urlObj.pathname = urlObj.pathname.toLowerCase();
    
    // Remove hash if ignoring it
    if (ignoreHash) {
      urlObj.hash = '';
    }
    
    // Remove query if ignoring it
    if (ignoreQuery) {
      urlObj.search = '';
    }
    
    // Normalize default index files
    const pathname = urlObj.pathname
      .replace(/\/index\.(html|htm|xhtml|php|cgi|aspx)$/i, '/');
    
    urlObj.pathname = pathname;
    
    return urlObj.toString();
  } catch (e) {
    // Fallback for any unexpected errors
    console.error('Error normalizing URL:', e, url);
    return `__error__${url}`;
  }
}

// Extract number from anchor/hash
function extractAnchorNumber(url) {
  // Validate URL first
  if (!isValidUrl(url)) {
    return 0;
  }
  
  try {
    const urlObj = new URL(url);
    const hash = urlObj.hash;
    
    if (!hash) {
      return 0; // No anchor, treat as base (lowest priority)
    }
    
    // Extract all numbers from the hash
    const numbers = hash.match(/\d+/g);
    if (!numbers || numbers.length === 0) {
      return 0;
    }
    
    // Get the largest number found in the hash
    // For GitHub: #issuecomment-3595795518 -> 3595795518
    const maxNumber = Math.max(...numbers.map(n => parseInt(n, 10)));
    return maxNumber;
  } catch (e) {
    return 0;
  }
}

// Chrome 140+ Split View: closing or moving a split tab unsplits the pair.
const SPLIT_VIEW_NONE = typeof chrome.tabs?.SPLIT_VIEW_ID_NONE === 'number'
  ? chrome.tabs.SPLIT_VIEW_ID_NONE
  : -1;

function isInSplitView(tab) {
  const id = tab?.splitViewId;
  return typeof id === 'number' && id !== SPLIT_VIEW_NONE;
}

/** Prefer keeping split-view tabs over non-split duplicates (overrides recency). */
function compareSplitViewPreference(tab1, tab2) {
  const t1Split = isInSplitView(tab1);
  const t2Split = isInSplitView(tab2);
  if (t1Split && !t2Split) return -1;
  if (!t1Split && t2Split) return 1;
  return 0;
}

function compareTabsByRecency(tab1, tab2) {
  const num1 = extractAnchorNumber(tab1.url);
  const num2 = extractAnchorNumber(tab2.url);

  if (num1 > num2) return -1;
  if (num2 > num1) return 1;
  return (tab2.lastAccessed || 0) - (tab1.lastAccessed || 0);
}

/** Prefer keeping pinned tabs over unpinned duplicates. */
function comparePinnedPreference(tab1, tab2) {
  if (tab1.pinned && !tab2.pinned) return -1;
  if (!tab1.pinned && tab2.pinned) return 1;
  return 0;
}

// Split view > pinned > PR group > highest anchor / most recent
function compareTabsWithPrGroup(tab1, tab2, prGroupId) {
  const splitPref = compareSplitViewPreference(tab1, tab2);
  if (splitPref !== 0) return splitPref;
  const pinnedPref = comparePinnedPreference(tab1, tab2);
  if (pinnedPref !== 0) return pinnedPref;
  if (prGroupId != null) {
    const t1InPr = tab1.groupId === prGroupId;
    const t2InPr = tab2.groupId === prGroupId;
    if (t1InPr && !t2InPr) return -1;
    if (!t1InPr && t2InPr) return 1;
  }
  return compareTabsByRecency(tab1, tab2);
}

async function refreshTabsForDedupe(tabs) {
  return Promise.all(
    tabs.map(async (tab) => {
      try {
        const fresh = await chrome.tabs.get(tab.id);
        return {
          ...tab,
          url: tab.url,
          splitViewId: fresh.splitViewId,
          lastAccessed: fresh.lastAccessed,
          groupId: fresh.groupId,
        };
      } catch {
        return tab;
      }
    })
  );
}

// Close duplicate tabs
async function closeDuplicates(ignoreQuery, ignoreHash, reloadTabs, windowId) {
  try {
    const { closeDuplicateTabs } = await chrome.storage.local.get(['closeDuplicateTabs']);
    if (closeDuplicateTabs === false) {
      return { success: true, closedCount: 0, message: 'Duplicate tabs kept open' };
    }

    // Get all tabs in the target window with URLs loaded (handles suspended tabs)
    let tabs = await getAllTabsWithUrls(windowId);
    tabs = await refreshTabsForDedupe(tabs);

    if (tabs.length <= 1) {
      return {
        success: true,
        closedCount: 0,
        keptCount: tabs.length,
        message: 'No duplicate tabs found'
      };
    }

    // Resolve PR group id when feature is enabled (prefer tab in PR group when deduping)
    let prGroupId = null;
    const prSettings = await chrome.storage.local.get(['prGroupEnabled']);
    if (prSettings.prGroupEnabled === true && tabs[0].windowId) {
      const groups = await chrome.tabGroups.query({ windowId: tabs[0].windowId });
      const prGroup = groups.find(g => (g.title || '').trim() === PR_GROUP_TITLE);
      if (prGroup) prGroupId = prGroup.id;
    }
    
    // Group tabs by normalized URL
    const tabGroups = new Map();
    
    tabs.forEach(tab => {
      // Skip invalid or special URLs
      if (!isValidUrl(tab.url)) {
        return;
      }
      
      const normalizedUrl = normalizeUrl(tab.url, ignoreQuery, ignoreHash);
      
      // Skip invalid normalized URLs (they won't match anything anyway)
      if (normalizedUrl.startsWith('__invalid__') || normalizedUrl.startsWith('__error__')) {
        return;
      }
      
      if (!tabGroups.has(normalizedUrl)) {
        tabGroups.set(normalizedUrl, []);
      }
      
      tabGroups.get(normalizedUrl).push(tab);
    });
    
    // Find tabs to close
    const tabsToClose = [];
    const tabsToKeep = [];
    
    tabGroups.forEach((groupTabs) => {
      if (groupTabs.length <= 1) {
        // No duplicates in this group
        tabsToKeep.push(...groupTabs);
        return;
      }
      
      // Sort to find the best tab to keep: split view > in PR group > highest anchor / most recent
      groupTabs.sort((a, b) => compareTabsWithPrGroup(a, b, prGroupId));
      
      // Keep the first one (highest anchor number or most recent)
      const tabToKeep = groupTabs[0];
      tabsToKeep.push(tabToKeep);
      
      // Mark the rest for closing
      for (let i = 1; i < groupTabs.length; i++) {
        tabsToClose.push(groupTabs[i].id);
      }
    });
    
    // Close duplicate tabs
    let closedCount = 0;
    if (tabsToClose.length > 0) {
      await Promise.all(tabsToClose.map(tabId => chrome.tabs.remove(tabId)));
      closedCount = tabsToClose.length;
    }
    
    // Reload remaining tabs if requested (skip split-view tabs — reload can unsplit)
    if (reloadTabs && tabsToKeep.length > 0) {
      const reloadPromises = tabsToKeep
        .filter((tab) => !isInSplitView(tab))
        .map((tab) =>
          chrome.tabs.reload(tab.id).catch((err) => {
            console.error(`Failed to reload tab ${tab.id}:`, err);
          })
        );
      await Promise.all(reloadPromises);
    }
    
    // Update badge after closing duplicates
    updateBadge();
    
    return {
      success: true,
      closedCount,
      keptCount: tabsToKeep.length,
      message: `Closed ${closedCount} duplicate tab(s)`
    };
  } catch (error) {
    console.error('Error closing duplicates:', error);
    return {
      success: false,
      error: error.message
    };
  }
}

// Reload all tabs
async function reloadAllTabs(windowId) {
  try {
    const tabs = await chrome.tabs.query(tabQueryForWindow(windowId));
    const reloadPromises = tabs.map(tab => 
      chrome.tabs.reload(tab.id).catch(err => {
        console.error(`Failed to reload tab ${tab.id}:`, err);
        return null;
      })
    );
    
    const results = await Promise.all(reloadPromises);
    const reloadedCount = results.filter(r => r !== null).length;
    
    return {
      success: true,
      reloadedCount,
      message: `Reloaded ${reloadedCount} tab(s)`
    };
  } catch (error) {
    console.error('Error reloading tabs:', error);
    return {
      success: false,
      error: error.message
    };
  }
}

// Get normalized pinned URL entries from storage (uses current ignoreQuery/ignoreHash).
// - * prefix = hard prefix match (create tab if missing when pinning).
// - ~ prefix = soft: only pin when a matching tab already exists; never create a tab.
// - ~* = soft prefix (e.g. ~*https://app.slack.com/). Plain ~https://... = soft exact.
// Each entry has rawUrl (for creating tabs) and soft (true = do not create tab).
function getPinnedEntries(list, ignoreQuery, ignoreHash) {
  const lines = Array.isArray(list) ? list : [];
  const entries = [];
  const exactSet = new Set();
  for (const line of lines) {
    let rest = line.trim();
    const soft = rest.startsWith('~');
    if (soft) rest = rest.slice(1).trim();
    const isPrefix = rest.startsWith('*');
    const urlPart = (isPrefix ? rest.slice(1).trim() : rest).trim();
    if (!urlPart) continue;
    const normalized = normalizeUrl(urlPart, ignoreQuery, ignoreHash);
    if (normalized.startsWith('__invalid__') || normalized.startsWith('__error__')) continue;
    entries.push({ type: isPrefix ? 'prefix' : 'exact', pattern: normalized, rawUrl: urlPart, soft: !!soft });
    if (!isPrefix) exactSet.add(normalized);
  }
  const prefixPatterns = entries.filter(e => e.type === 'prefix').map(e => e.pattern);
  return { entries, exactSet, prefixPatterns };
}

function tabMatchesPinnedList(tabNorm, { exactSet, prefixPatterns }) {
  return exactSet.has(tabNorm) || prefixPatterns.some(p => tabNorm.startsWith(p));
}

function getPinnedOrderIndex(tabNorm, entries) {
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.type === 'exact' && tabNorm === e.pattern) return i;
    if (e.type === 'prefix' && tabNorm.startsWith(e.pattern)) return i;
  }
  return entries.length;
}

async function getPinnedUrlSetAndOrder(ignoreQuery, ignoreHash) {
  const stored = await chrome.storage.local.get(['pinnedUrls']);
  const raw = stored.pinnedUrls;
  return getPinnedEntries(raw || [], ignoreQuery, ignoreHash);
}

// Ensure tabs from the pinned URL list are Chrome-pinned in the window.
// Creates new tabs for hard entries not already open; pins and orders them.
// Returns { pinned: true } if any tabs were pinned, { pinned: false } otherwise.
async function ensurePinnedTabsExist(windowId, ignoreQuery, ignoreHash) {
  const { entries } = await getPinnedUrlSetAndOrder(ignoreQuery, ignoreHash);
  if (entries.length === 0) {
    return { pinned: false };
  }

  const allTabs = await chrome.tabs.query({ windowId });
  const tabsWithUrls = (await Promise.all(
    allTabs.map(async (tab) => {
      const url = await ensureTabUrl(tab);
      if (url === null) return null;
      return { ...tab, url };
    })
  )).filter(Boolean);

  const usedTabIds = new Set();
  const tabIdsInOrder = [];

  for (const entry of entries) {
    const norm = entry.pattern;
    const isPrefix = entry.type === 'prefix';

    const existingTab = tabsWithUrls.find(t => {
      if (!t.url || !isValidUrl(t.url) || usedTabIds.has(t.id) || isInSplitView(t)) return false;
      const tNorm = normalizeUrl(t.url, ignoreQuery, ignoreHash);
      if (tNorm.startsWith('__invalid__') || tNorm.startsWith('__error__')) return false;
      if (isPrefix) return tNorm.startsWith(norm);
      return tNorm === norm;
    });

    if (existingTab) {
      usedTabIds.add(existingTab.id);
      tabIdsInOrder.push(existingTab.id);
      continue;
    }

    if (entry.soft) continue;

    const newTab = await chrome.tabs.create({ url: entry.rawUrl, windowId });
    tabIdsInOrder.push(newTab.id);
    usedTabIds.add(newTab.id);
  }

  if (tabIdsInOrder.length === 0) {
    return { pinned: false };
  }

  for (const tabId of tabIdsInOrder) {
    await chrome.tabs.update(tabId, { pinned: true });
  }
  for (let i = 0; i < tabIdsInOrder.length; i++) {
    await chrome.tabs.move(tabIdsInOrder[i], { index: i });
  }
  return { pinned: true };
}


// Deduplicate then tidy pinned tabs: unpin tabs not in the pinned URL list, pin & order matching ones.
async function dedupeAndTidyPinned(ignoreQuery, ignoreHash, windowId) {
  try {
    const tabs = await chrome.tabs.query(tabQueryForWindow(windowId));
    if (!tabs.length) {
      return { success: false, error: 'No tabs in window' };
    }
    const targetWindowId = tabs[0].windowId;
    const { entries, exactSet, prefixPatterns } = await getPinnedUrlSetAndOrder(ignoreQuery, ignoreHash);

    // Apply BOOKMARKS group colour if that group exists
    const colorSettings = await chrome.storage.local.get(['bookmarksGroupColor']);
    const bookmarksColor = normalizeTabGroupColor(colorSettings.bookmarksGroupColor, 'yellow');
    const groups = await chrome.tabGroups.query({ windowId: targetWindowId });
    const bookmarksGroup = groups.find(g => (g.title || '').trim().toUpperCase() === 'BOOKMARKS');
    if (bookmarksGroup) {
      await chrome.tabGroups.update(bookmarksGroup.id, { color: bookmarksColor });
    }

    const currentlyPinned = tabs.filter(t => t.pinned);

    if (entries.length === 0 && currentlyPinned.length === 0) {
      return { success: true, message: 'No pinned URLs configured and no pinned tabs; nothing to tidy.' };
    }

    if (entries.length === 0) {
      return { success: true, message: 'No pinned URLs configured; pinned tabs unchanged.' };
    }

    // If no tabs are currently pinned, ensure they exist from the list
    if (currentlyPinned.length === 0) {
      const result = await ensurePinnedTabsExist(targetWindowId, ignoreQuery, ignoreHash);
      if (result.pinned) {
        return { success: true, message: 'Pinned tabs created from your list.' };
      }
      return { success: true, message: 'No matching tabs to pin.' };
    }

    // Unpin tabs that don't match the pinned URL list (never touch split-view tabs)
    const toUnpin = [];
    const toKeep = [];
    for (const tab of currentlyPinned) {
      if (isInSplitView(tab)) {
        toKeep.push(tab);
        continue;
      }
      const url = tab.url || '';
      if (!isValidUrl(url)) {
        toKeep.push(tab);
        continue;
      }
      const norm = normalizeUrl(url, ignoreQuery, ignoreHash);
      if (tabMatchesPinnedList(norm, { exactSet, prefixPatterns })) {
        toKeep.push(tab);
      } else {
        toUnpin.push(tab);
      }
    }

    for (const tab of toUnpin) {
      await chrome.tabs.update(tab.id, { pinned: false });
    }

    // Pin any unpinned tabs that match the list
    const allTabsNow = await chrome.tabs.query({ windowId: targetWindowId });
    const tabsWithUrls = (await Promise.all(
      allTabsNow.map(async (tab) => {
        const url = await ensureTabUrl(tab);
        if (url === null) return null;
        return { ...tab, url };
      })
    )).filter(Boolean);
    const alreadyPinnedIds = new Set(toKeep.map(t => t.id));

    for (const entry of entries) {
      const norm = entry.pattern;
      const isPrefix = entry.type === 'prefix';
      const alreadyHave = toKeep.some(t => {
        const tNorm = normalizeUrl(t.url || '', ignoreQuery, ignoreHash);
        return isPrefix ? tNorm.startsWith(norm) : tNorm === norm;
      });
      if (alreadyHave) continue;

      const matchingTab = tabsWithUrls.find(t => {
        if (!t.url || !isValidUrl(t.url) || alreadyPinnedIds.has(t.id) || isInSplitView(t)) return false;
        const tNorm = normalizeUrl(t.url, ignoreQuery, ignoreHash);
        if (tNorm.startsWith('__invalid__') || tNorm.startsWith('__error__')) return false;
        return isPrefix ? tNorm.startsWith(norm) : tNorm === norm;
      });

      if (matchingTab) {
        await chrome.tabs.update(matchingTab.id, { pinned: true });
        alreadyPinnedIds.add(matchingTab.id);
        toKeep.push(matchingTab);
      } else if (!entry.soft) {
        const newTab = await chrome.tabs.create({ url: entry.rawUrl, windowId: targetWindowId, pinned: true });
        alreadyPinnedIds.add(newTab.id);
        toKeep.push(newTab);
      }
    }

    // Order pinned tabs to match the list (split-view tabs stay put — moving them unsplits)
    const toReorder = toKeep.filter((t) => !isInSplitView(t));
    toReorder.sort((a, b) => {
      const na = normalizeUrl(a.url || '', ignoreQuery, ignoreHash);
      const nb = normalizeUrl(b.url || '', ignoreQuery, ignoreHash);
      return getPinnedOrderIndex(na, entries) - getPinnedOrderIndex(nb, entries);
    });
    const splitPinnedCount = toKeep.length - toReorder.length;
    for (let i = 0; i < toReorder.length; i++) {
      await chrome.tabs.move(toReorder[i].id, { index: splitPinnedCount + i });
    }

    const unpinned = toUnpin.length;
    return {
      success: true,
      message: unpinned > 0
        ? `Unpinned ${unpinned} tab(s) and reordered pinned tabs.`
        : 'Reordered pinned tabs to match your list.'
    };
  } catch (error) {
    console.error('Error in dedupeAndTidyPinned:', error);
    const msg = error.message || String(error);
    if (msg.includes('Tabs cannot be edited')) {
      return { success: false, error: 'Please try again in a moment. Release any tab you\'re dragging and don\'t move tabs while the extension is running.' };
    }
    if (msg.includes('No tab with id')) {
      return { success: false, error: 'A tab was closed or changed during the operation. Please try again.' };
    }
    return { success: false, error: msg };
  }
}

function githubApiHeaders(githubToken) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${githubToken.trim()}`,
    'X-GitHub-Api-Version': GITHUB_API_VERSION
  };
}

function isGitHubRateLimitResponse(response, data) {
  return response.status === 429 || (
    response.status === 403 && (
      response.headers.get('x-ratelimit-remaining') === '0' ||
      /rate limit/i.test(data.message || '')
    )
  );
}

// Fetch open PR URLs from GitHub (authored by user or review-requested)
async function fetchOpenPrUrls(githubToken) {
  if (!githubToken || !githubToken.trim()) {
    return { prUrls: [], error: 'GitHub token not set' };
  }
  const headers = githubApiHeaders(githubToken);
  try {
    const userRes = await fetch('https://api.github.com/user', { headers });
    if (!userRes.ok) {
      const err = await userRes.json().catch(() => ({}));
      if (userRes.status === 401) return { prUrls: [], error: 'Invalid or expired GitHub token' };
      if (isGitHubRateLimitResponse(userRes, err)) return { prUrls: [], error: 'GitHub rate limit exceeded' };
      return { prUrls: [], error: err.message || `GitHub API error: ${userRes.status}` };
    }
    const user = await userRes.json();
    const login = user.login;
    if (!login) return { prUrls: [], error: 'Could not get GitHub username' };

    const prUrls = new Set();
    const addFromSearch = async (q) => {
      const res = await fetch(`https://api.github.com/search/issues?per_page=100&q=${encodeURIComponent(q)}`, { headers });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        if (isGitHubRateLimitResponse(res, err)) return { rateLimited: true };
        // A failed search must abort the sync: an empty result here would be
        // indistinguishable from "no open PRs" and the PR group would be cleared.
        return { error: err.message || `GitHub search error: ${res.status}` };
      }
      const data = await res.json();
      if (!Array.isArray(data?.items)) return { error: 'GitHub returned an unexpected review list.' };
      for (const item of data.items) {
        const repo = item.repository_url && item.repository_url.replace(/^https:\/\/api\.github\.com\/repos\//, '');
        if (repo && item.number) {
          const url = `https://github.com/${repo}/pull/${item.number}`;
          prUrls.add(url);
        }
      }
      return {};
    };

    const authorQ = `is:pr is:open author:${login}`;
    const reviewQ = `is:pr is:open review-requested:${login}`;
    let err1 = await addFromSearch(authorQ);
    if (err1.rateLimited) return { prUrls: [], error: 'GitHub rate limit exceeded' };
    if (err1.error) return { prUrls: [], error: err1.error };
    let err2 = await addFromSearch(reviewQ);
    if (err2.rateLimited) return { prUrls: [], error: 'GitHub rate limit exceeded' };
    if (err2.error) return { prUrls: [], error: err2.error };

    return { prUrls: Array.from(prUrls) };
  } catch (e) {
    console.error('fetchOpenPrUrls error:', e);
    return { prUrls: [], error: e.message || 'Failed to fetch PRs' };
  }
}

function normalizedPrUrl(rawUrl, ignoreQuery, ignoreHash) {
  const url = globalThis.ReviewProviders.canonicalUrl(rawUrl);
  return url ? normalizeUrl(url.href, ignoreQuery !== false, ignoreHash !== false) : null;
}

const prSyncsByWindow = new Map();
const reviewChecksInProgress = new Map();

async function fetchReviewUrls(provider, settings) {
  const check = Symbol();
  reviewChecksInProgress.set(provider.id, check);
  try {
    const result = await lookupReviewUrls(provider, settings);
    try {
      const fingerprint = result.error ? null : await ReviewProviders.connectionFingerprint(provider, settings);
      if (reviewChecksInProgress.get(provider.id) === check) {
        const record = fingerprint ? { fingerprint, updatedAt: Date.now() } : null;
        await chrome.storage.local.set({ [ReviewProviders.checkKey(provider)]: record });
      }
    } catch (error) {
      console.warn('Could not save review connection status:', error);
    }
    return result;
  } finally {
    if (reviewChecksInProgress.get(provider.id) === check) reviewChecksInProgress.delete(provider.id);
  }
}

async function lookupReviewUrls(provider, settings) {
  if (provider.permission && !await hasOriginPermission(provider.permission)) {
    return { error: 'Select Test connection or Refresh PR group in Code reviews to grant access to ' + provider.name + '.' };
  }
  return provider.id === 'github'
    ? fetchOpenPrUrls(settings.githubToken)
    : ReviewProviders.listUrls(provider, settings);
}

async function testReviewConnection(providerId) {
  const provider = ReviewProviders.getProvider(providerId);
  const settings = await chrome.storage.local.get(provider.fields);
  const { error } = await fetchReviewUrls(provider, settings);
  return error ? { success: false, error } : { success: true, message: `Connected to ${provider.name}.` };
}

async function syncPrTabGroup(windowId, presentationOptions = {}) {
  const targetWindowId = await resolveTargetWindowId(windowId);
  const pending = prSyncsByWindow.get(targetWindowId);
  const sync = Promise.resolve(pending).catch(() => {}).then(() =>
    syncPrTabs(targetWindowId, presentationOptions)
  );
  prSyncsByWindow.set(targetWindowId, sync);
  try {
    return await sync;
  } finally {
    if (prSyncsByWindow.get(targetWindowId) === sync) prSyncsByWindow.delete(targetWindowId);
  }
}

async function syncPrTabs(windowId, presentationOptions) {
  const settings = await chrome.storage.local.get([
    'prProvider', 'githubToken', 'gitlabToken', 'azureDevOpsToken', 'azureDevOpsOrganization',
    'azureDevOpsProject', 'prGroupColor', 'ignoreQuery', 'ignoreHash'
  ]);
  const provider = globalThis.ReviewProviders.getProvider(settings.prProvider);
  const prGroupColor = normalizeTabGroupColor(settings.prGroupColor, 'blue');
  const { prUrls, error: fetchError } = await fetchReviewUrls(provider, settings);
  if (fetchError) return { success: false, error: fetchError };
  const current = await chrome.storage.local.get(['prProvider']);
  if (globalThis.ReviewProviders.getProvider(current.prProvider).id !== provider.id) {
    return { success: false, error: 'Review provider changed. Refresh the PR group again.' };
  }
  const win = await chrome.windows.get(windowId);
  if (prUrls.length === 0) {
    // Clear the managed group without closing the user's tabs.
    const groups = await chrome.tabGroups.query({ windowId: win.id });
    const prGroup = groups.find(g => normalizeGitHubLabelName(g.title) === normalizeGitHubLabelName(PR_GROUP_TITLE));
    let ungroupedCount = 0;
    if (prGroup) {
      const existingTabs = await chrome.tabs.query({ groupId: prGroup.id });
      const existingTabIds = existingTabs
        .filter(tab => !isInSplitView(tab))
        .filter(tab => normalizedPrUrl(tab.pendingUrl || tab.url || '', true, true))
        .map(tab => tab.id);
      if (existingTabIds.length > 0) {
        await chrome.tabs.ungroup(existingTabIds);
        ungroupedCount = existingTabIds.length;
      }
    }
    await reconcileManagedTabGroupsSafely(win.id, presentationOptions);
    return {
      success: true,
      message: ungroupedCount > 0
        ? `No open PRs; removed ${ungroupedCount} tab(s) from the PRs group without closing them.`
        : 'No open PRs; the PRs group is empty.'
    };
  }

  const ignoreQuery = settings.ignoreQuery !== false;
  const ignoreHash = settings.ignoreHash !== false;
  const targetNorm = new Set(prUrls.map(u => normalizedPrUrl(u, ignoreQuery, ignoreHash)).filter(Boolean));

  const allTabs = await chrome.tabs.query({ windowId: win.id });
  const tabsWithUrls = (await Promise.all(
    allTabs.map(async (tab) => {
      const url = await ensureTabUrl(tab);
      if (url === null) return null;
      return { ...tab, url };
    })
  )).filter(Boolean);

  let prGroupId = null;
  const groups = await chrome.tabGroups.query({ windowId: win.id });
  const prGroup = groups.find(g => normalizeGitHubLabelName(g.title) === normalizeGitHubLabelName(PR_GROUP_TITLE));
  if (prGroup && (prGroup.title !== PR_GROUP_TITLE || prGroup.color !== prGroupColor)) {
    await chrome.tabGroups.update(prGroup.id, { title: PR_GROUP_TITLE, color: prGroupColor });
  }

  // Tabs already in PR group that match a current PR URL (normalized)
  const inPrGroupByNorm = new Map();
  if (prGroup) {
    prGroupId = prGroup.id;
    const inPr = await chrome.tabs.query({ groupId: prGroup.id });
    for (const tab of inPr) {
      const u = tab.pendingUrl || tab.url || '';
      if (!isValidUrl(u)) continue;
      const norm = normalizedPrUrl(u, ignoreQuery, ignoreHash);
      if (norm && targetNorm.has(norm)) inPrGroupByNorm.set(norm, tab);
    }
  }

  // For each PR URL, ensure one tab in the window is in the PR group (reuse existing or create)
  const usedTabIds = new Set();
  const orderPrUrls = prUrls.slice();
  orderPrUrls.sort((a, b) => a.localeCompare(b));

  for (const prUrl of orderPrUrls) {
    const norm = normalizedPrUrl(prUrl, ignoreQuery, ignoreHash);
    if (!norm) continue;
    const existing = inPrGroupByNorm.get(norm);
    if (existing) {
      usedTabIds.add(existing.id);
      continue;
    }
    // Prefer a tab elsewhere in the window with this URL (never pull from a split view)
    const sameUrlTab = tabsWithUrls.find(t => {
      if (!t.url || !isValidUrl(t.url) || t.pinned || isInSplitView(t)) return false;
      const tNorm = normalizedPrUrl(t.url, ignoreQuery, ignoreHash);
      return tNorm === norm && !usedTabIds.has(t.id);
    });
    if (sameUrlTab) {
      usedTabIds.add(sameUrlTab.id);
      if (prGroupId == null) {
        prGroupId = await chrome.tabs.group({
          tabIds: [sameUrlTab.id],
          createProperties: { windowId: win.id }
        });
        await chrome.tabGroups.update(prGroupId, { title: PR_GROUP_TITLE, color: prGroupColor });
      } else {
        await chrome.tabs.group({ groupId: prGroupId, tabIds: [sameUrlTab.id] });
      }
      inPrGroupByNorm.set(norm, sameUrlTab);
      continue;
    }
    // Create new tab
    const newTab = await chrome.tabs.create({ url: prUrl, windowId: win.id, active: false });
    if (prGroupId == null) {
      prGroupId = await chrome.tabs.group({
        tabIds: [newTab.id],
        createProperties: { windowId: win.id }
      });
      await chrome.tabGroups.update(prGroupId, { title: PR_GROUP_TITLE, color: prGroupColor });
    } else {
      await chrome.tabs.group({ groupId: prGroupId, tabIds: [newTab.id] });
    }
    inPrGroupByNorm.set(norm, newTab);
    usedTabIds.add(newTab.id);
  }

  // Ungroup tabs that no longer match an open PR. Never close a tab during PR sync.
  // Tabs placed there by this sync are always kept: a freshly created tab may only
  // have pendingUrl, and must not be treated as a stale PR tab.
  if (prGroupId != null) {
    const inPr = await chrome.tabs.query({ groupId: prGroupId });
    const staleTabIds = [];
    for (const tab of inPr) {
      if (usedTabIds.has(tab.id) || isInSplitView(tab)) continue;
      const norm = normalizedPrUrl(tab.pendingUrl || tab.url || '', ignoreQuery, ignoreHash);
      if (norm && !targetNorm.has(norm)) {
        staleTabIds.push(tab.id);
      }
    }
    if (staleTabIds.length > 0) {
      await chrome.tabs.ungroup(staleTabIds);
    }
  }

  await reconcileManagedTabGroupsSafely(win.id, presentationOptions);
  return { success: true, message: `PR group updated with ${prUrls.length} PR(s).` };
}

function parseGitHubIssueUrl(rawUrl) {
  if (!isValidUrl(rawUrl)) return null;

  try {
    const url = new URL(rawUrl);
    const hostname = url.hostname.toLowerCase();
    if (hostname !== 'github.com' && hostname !== 'www.github.com') return null;

    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length < 4 || parts[2].toLowerCase() !== 'issues' || !/^\d+$/.test(parts[3])) {
      return null;
    }

    const owner = decodeURIComponent(parts[0]);
    const repo = decodeURIComponent(parts[1]);
    const issueNumber = Number(parts[3]);
    const validName = /^[a-z0-9_.-]+$/i;
    if (!validName.test(owner) || !validName.test(repo) || !Number.isSafeInteger(issueNumber) || issueNumber < 1) {
      return null;
    }

    return {
      owner,
      repo,
      issueNumber,
      key: `${owner.toLowerCase()}/${repo.toLowerCase()}#${issueNumber}`
    };
  } catch (_) {
    return null;
  }
}

async function fetchGitHubIssueMetadata(githubToken, issue) {
  const owner = encodeURIComponent(issue.owner);
  const repo = encodeURIComponent(issue.repo);
  const endpoint = `https://api.github.com/repos/${owner}/${repo}/issues/${issue.issueNumber}`;

  try {
    const response = await fetch(endpoint, { headers: githubApiHeaders(githubToken) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 401) {
        return { issue, error: 'Invalid or expired GitHub token', globalError: true };
      }
      if (isGitHubRateLimitResponse(response, data)) {
        return { issue, error: 'GitHub rate limit exceeded', globalError: true };
      }
      if (response.status === 404) {
        return { issue, error: 'A GitHub issue was not found, or the token cannot access it' };
      }
      return { issue, error: data.message || `GitHub API error: ${response.status}` };
    }

    if (data.pull_request) {
      return { issue, isPullRequest: true, labels: [] };
    }
    if (data.state !== 'open' && data.state !== 'closed') {
      return { issue, error: 'GitHub returned an unknown issue state' };
    }

    const labels = Array.isArray(data.labels)
      ? data.labels
        .map(label => typeof label === 'string' ? label : label?.name)
        .filter(label => typeof label === 'string' && label.trim())
      : [];
    return { issue, state: data.state, labels };
  } catch (error) {
    return { issue, error: error.message || 'Failed to fetch GitHub issue details' };
  }
}

async function getGitHubIssueTabs(windowId) {
  const tabs = await chrome.tabs.query({ windowId });
  const issueTabs = [];

  for (const tab of tabs) {
    const pendingUrl = isValidUrl(tab.pendingUrl) ? tab.pendingUrl : null;
    const url = pendingUrl || await ensureTabUrl(tab);
    if (url === null) continue;
    const issue = parseGitHubIssueUrl(url);
    if (issue) issueTabs.push({ tab: { ...tab, url }, issue });
  }

  return issueTabs;
}

async function removeNavigatedTabFromManagedGitHubGroup(tabId, destinationUrl, eventTab) {
  if (parseGitHubIssueUrl(destinationUrl)) return false;

  const initialTab = eventTab?.id === tabId ? eventTab : await chrome.tabs.get(tabId);
  if (initialTab.pinned || isInSplitView(initialTab) || !Number.isInteger(initialTab.groupId) || initialTab.groupId < 0) {
    return false;
  }

  const settings = await chrome.storage.local.get([
    'closedIssueGroupEnabled', 'githubLabelGroupsEnabled',
    'githubLabelGroupNames', 'githubManagedLabelGroupNamesByWindow'
  ]);
  const managedNames = new Set();
  if (settings.closedIssueGroupEnabled === true) {
    managedNames.add(normalizeGitHubLabelName(CLOSED_GROUP_TITLE));
  }
  if (settings.githubLabelGroupsEnabled === true) {
    for (const name of normalizeGitHubLabelGroupNames([
      ...normalizeGitHubLabelGroupNames(settings.githubLabelGroupNames),
      ...getManagedGitHubLabelGroupNames(settings, initialTab.windowId),
    ])) {
      managedNames.add(normalizeGitHubLabelName(name));
    }
  }
  if (managedNames.size === 0) return false;

  const groups = await chrome.tabGroups.query({ windowId: initialTab.windowId });
  const currentGroup = groups.find(group => group.id === initialTab.groupId);
  if (!currentGroup || !managedNames.has(normalizeGitHubLabelName(currentGroup.title || ''))) return false;

  // Re-read the tab after storage and group queries so a later navigation or manual move wins.
  const currentTab = await chrome.tabs.get(tabId);
  const currentUrl = isValidUrl(currentTab.pendingUrl) ? currentTab.pendingUrl : await ensureTabUrl(currentTab);
  if (parseGitHubIssueUrl(currentUrl)) return false;
  if (currentTab.groupId !== initialTab.groupId || currentTab.pinned || isInSplitView(currentTab)) return false;

  await chrome.tabs.ungroup([tabId]);
  return true;
}

async function fetchGitHubIssueMetadataForTabs(githubToken, issueTabs) {
  const issuesByKey = new Map(issueTabs.map(({ issue }) => [issue.key, issue]));
  const uniqueIssues = Array.from(issuesByKey.values());
  const results = [];

  // Small batches avoid a burst of requests when a window contains many issue tabs.
  for (let i = 0; i < uniqueIssues.length; i += 5) {
    const batch = uniqueIssues.slice(i, i + 5);
    const batchResults = await Promise.all(
      batch.map(issue => fetchGitHubIssueMetadata(githubToken, issue))
    );
    results.push(...batchResults);
    if (batchResults.some(result => result.globalError)) break;
  }

  const successfulResults = results.filter(result => !result.error);
  const failedResults = results.filter(result => result.error);
  return {
    successfulResults,
    failedResults,
    failedCount: uniqueIssues.length - successfulResults.length,
    metadataByKey: new Map(successfulResults.map(result => [result.issue.key, result])),
  };
}

function selectGitHubIssueGroup(metadata, configuredLabelNames, closedIssueGroupEnabled) {
  if (!metadata || metadata.error || metadata.isPullRequest) return null;
  if (closedIssueGroupEnabled === true && metadata.state === 'closed') {
    return { title: CLOSED_GROUP_TITLE };
  }

  const issueLabelKeys = new Set(
    (Array.isArray(metadata.labels) ? metadata.labels : [])
      .map(label => typeof label === 'string' ? label : label?.name)
      .map(normalizeGitHubLabelName)
      .filter(Boolean)
  );
  const matchedConfigured = configuredLabelNames.find(name => issueLabelKeys.has(normalizeGitHubLabelName(name)));
  return matchedConfigured ? { title: matchedConfigured } : null;
}

async function filterUnchangedGitHubIssueTabs(candidates) {
  const safeIds = await Promise.all(candidates.map(async ({ tab, issue }) => {
    try {
      const currentTab = await chrome.tabs.get(tab.id);
      const currentUrl = isValidUrl(currentTab.pendingUrl)
        ? currentTab.pendingUrl
        : await ensureTabUrl(currentTab);
      const currentIssue = parseGitHubIssueUrl(currentUrl);
      if (!currentIssue || currentIssue.key !== issue.key) return null;
      if (currentTab.windowId !== tab.windowId || currentTab.groupId !== tab.groupId) return null;
      if (currentTab.pinned || isInSplitView(currentTab)) return null;
      return currentTab.id;
    } catch (_) {
      return null;
    }
  }));
  return safeIds.filter(Number.isInteger);
}

async function validateGroupedGitHubIssueTabs(candidates, groupId) {
  const candidateById = new Map(candidates.map(candidate => [candidate.tab.id, candidate]));
  const validIds = [];
  const invalidIds = [];

  for (const [tabId, candidate] of candidateById) {
    try {
      const currentTab = await chrome.tabs.get(tabId);
      if (currentTab.groupId !== groupId) continue;
      const currentUrl = isValidUrl(currentTab.pendingUrl)
        ? currentTab.pendingUrl
        : await ensureTabUrl(currentTab);
      const currentIssue = parseGitHubIssueUrl(currentUrl);
      if (
        currentIssue &&
        currentIssue.key === candidate.issue.key &&
        !currentTab.pinned &&
        !isInSplitView(currentTab)
      ) {
        validIds.push(tabId);
      } else {
        invalidIds.push(tabId);
      }
    } catch (_) {
      // A closed tab needs no cleanup.
    }
  }

  if (invalidIds.length > 0) await chrome.tabs.ungroup(invalidIds);
  return validIds;
}

const githubIssueSyncPromises = new Map();

async function syncGitHubIssueTabGroups(windowId, overrides = {}) {
  const targetWindowId = await resolveTargetWindowId(windowId);
  const previousSync = githubIssueSyncPromises.get(targetWindowId) || Promise.resolve();
  const currentSync = previousSync
    .catch(() => {})
    .then(async () => {
      const result = await syncGitHubIssueTabGroupsUnlocked(targetWindowId, overrides);
      await reconcileManagedTabGroupsSafely(targetWindowId, {
        includeLabelGroups: overrides.githubLabelGroupsEnabled,
        includeClosedGroup: overrides.closedIssueGroupEnabled,
      });
      return result;
    });
  githubIssueSyncPromises.set(targetWindowId, currentSync);

  try {
    return await currentSync;
  } finally {
    if (githubIssueSyncPromises.get(targetWindowId) === currentSync) {
      githubIssueSyncPromises.delete(targetWindowId);
    }
  }
}

async function syncGitHubIssueTabGroupsUnlocked(windowId, overrides = {}) {
  const settings = await chrome.storage.local.get([
    'githubToken', 'closedIssueGroupEnabled', 'githubLabelGroupsEnabled',
    'githubLabelGroupNames', 'githubLabelGroupColors', 'githubManagedLabelGroupNamesByWindow',
    'bookmarksGroupColor', 'prGroupColor'
  ]);
  const closedIssueGroupEnabled = overrides.closedIssueGroupEnabled ?? (settings.closedIssueGroupEnabled === true);
  const githubLabelGroupsEnabled = overrides.githubLabelGroupsEnabled ?? (settings.githubLabelGroupsEnabled === true);
  const configuredLabelNames = normalizeGitHubLabelGroupNames(settings.githubLabelGroupNames);
  const configuredLabelColors = resolveGitHubLabelGroupColors(settings);
  const managedLabelNames = normalizeGitHubLabelGroupNames([
    ...getManagedGitHubLabelGroupNames(settings, windowId),
    ...configuredLabelNames,
  ]);

  if (!closedIssueGroupEnabled && !githubLabelGroupsEnabled) {
    return { success: true, checkedCount: 0, movedCount: 0, message: 'No GitHub issue group feature is enabled.' };
  }
  if (!closedIssueGroupEnabled && configuredLabelNames.length === 0 && managedLabelNames.length === 0) {
    return { success: true, checkedCount: 0, movedCount: 0, message: 'No GitHub label groups are configured.' };
  }

  const win = await chrome.windows.get(windowId);
  const issueTabs = await getGitHubIssueTabs(win.id);
  if (issueTabs.length === 0) {
    if (githubLabelGroupsEnabled && getManagedGitHubLabelGroupNames(settings, windowId).length > 0) {
      await setManagedGitHubLabelGroupNames(windowId, []);
    }
    return { success: true, checkedCount: 0, movedCount: 0, preservedTabIds: [], message: 'No GitHub issue tabs found in this window.' };
  }

  const githubToken = settings.githubToken?.trim();
  if (!githubToken) {
    return {
      success: false,
      error: 'GitHub token not set',
      preservedTabIds: issueTabs.map(({ tab }) => tab.id),
    };
  }

  const metadata = await fetchGitHubIssueMetadataForTabs(githubToken, issueTabs);
  if (metadata.successfulResults.length === 0 && metadata.failedCount > 0) {
    return {
      success: false,
      error: metadata.failedResults[0]?.error || 'Could not read GitHub issue details',
      failedCount: metadata.failedCount,
      preservedTabIds: issueTabs.map(({ tab }) => tab.id),
    };
  }

  // Re-read tabs after the API requests so navigated or closed tabs are not moved.
  const currentIssueTabs = await getGitHubIssueTabs(win.id);
  const groups = await chrome.tabGroups.query({ windowId: win.id });
  const groupsById = new Map(groups.map(group => [group.id, group]));
  const groupsByName = new Map();
  for (const group of groups) {
    const key = normalizeGitHubLabelName(group.title || '');
    if (key && !groupsByName.has(key)) groupsByName.set(key, group);
  }

  const managedLabelKeys = new Set(managedLabelNames.map(normalizeGitHubLabelName));
  const desiredGroupsByName = new Map();
  const tabsByTarget = new Map();
  const staleCandidates = [];
  const activeManagedLabelNames = new Set();
  const preservedTabIds = new Set();
  const currentIssueTabIds = new Set(currentIssueTabs.map(({ tab }) => tab.id));
  for (const { tab } of issueTabs) {
    if (!currentIssueTabIds.has(tab.id)) preservedTabIds.add(tab.id);
  }
  let checkedCount = 0;
  let closedCount = 0;
  let labelMatchedCount = 0;
  let alreadyGroupedCount = 0;
  let skippedPinnedCount = 0;
  let skippedSplitViewCount = 0;

  for (const candidate of currentIssueTabs) {
    const { tab, issue } = candidate;
    const currentGroup = groupsById.get(tab.groupId);
    const currentGroupKey = normalizeGitHubLabelName(currentGroup?.title || '');
    const isManagedLabelGroup = githubLabelGroupsEnabled && managedLabelKeys.has(currentGroupKey);
    const issueMetadata = metadata.metadataByKey.get(issue.key);
    if (!issueMetadata) {
      preservedTabIds.add(tab.id);
      if (isManagedLabelGroup && currentGroup?.title) activeManagedLabelNames.add(currentGroup.title);
      continue;
    }
    if (!issueMetadata.isPullRequest) checkedCount++;

    const target = selectGitHubIssueGroup(
      issueMetadata,
      githubLabelGroupsEnabled ? configuredLabelNames : [],
      closedIssueGroupEnabled
    );
    if (target && target.title === CLOSED_GROUP_TITLE) closedCount++;
    else if (target) labelMatchedCount++;

    if (tab.pinned) {
      skippedPinnedCount++;
      if (isManagedLabelGroup && currentGroup?.title) activeManagedLabelNames.add(currentGroup.title);
      continue;
    }
    if (isInSplitView(tab)) {
      skippedSplitViewCount++;
      if (isManagedLabelGroup && currentGroup?.title) activeManagedLabelNames.add(currentGroup.title);
      continue;
    }

    if (target) {
      const targetKey = normalizeGitHubLabelName(target.title);
      const color = target.title === CLOSED_GROUP_TITLE
        ? 'grey'
        : configuredLabelColors.get(targetKey);
      if (!desiredGroupsByName.has(targetKey)) {
        desiredGroupsByName.set(targetKey, { title: target.title, color });
      }

      if (currentGroupKey === targetKey) {
        alreadyGroupedCount++;
        if (target.title !== CLOSED_GROUP_TITLE) activeManagedLabelNames.add(target.title);
        continue;
      }
      if (!tabsByTarget.has(targetKey)) tabsByTarget.set(targetKey, []);
      tabsByTarget.get(targetKey).push(candidate);
      continue;
    }

    const isManagedClosedGroup = closedIssueGroupEnabled && currentGroupKey === normalizeGitHubLabelName(CLOSED_GROUP_TITLE);
    if (isManagedLabelGroup || isManagedClosedGroup) staleCandidates.push(candidate);
  }

  for (const [targetKey, desiredGroup] of desiredGroupsByName) {
    const existingGroup = groupsByName.get(targetKey);
    if (!existingGroup) continue;

    const updates = {};
    if (existingGroup.title !== desiredGroup.title) updates.title = desiredGroup.title;
    if (desiredGroup.color && existingGroup.color !== desiredGroup.color) updates.color = desiredGroup.color;
    if (Object.keys(updates).length === 0) continue;

    await chrome.tabGroups.update(existingGroup.id, updates);
    Object.assign(existingGroup, updates);
  }

  let movedCount = 0;
  for (const [targetKey, candidates] of tabsByTarget) {
    const target = desiredGroupsByName.get(targetKey);
    if (!target) continue;

    const safeTabIds = await filterUnchangedGitHubIssueTabs(candidates);
    if (safeTabIds.length === 0) continue;
    const safeTabIdSet = new Set(safeTabIds);
    const safeCandidates = candidates.filter(candidate => safeTabIdSet.has(candidate.tab.id));

    const existingGroup = groupsByName.get(targetKey);
    let targetGroupId;
    if (existingGroup) {
      targetGroupId = existingGroup.id;
      await chrome.tabs.group({ groupId: targetGroupId, tabIds: safeTabIds });
    } else {
      targetGroupId = await chrome.tabs.group({
        tabIds: safeTabIds,
        createProperties: { windowId: win.id },
      });
      const updates = { title: target.title };
      if (target.color) updates.color = target.color;
      await chrome.tabGroups.update(targetGroupId, updates);
      const newGroup = { id: targetGroupId, title: target.title, color: target.color };
      groupsById.set(targetGroupId, newGroup);
      groupsByName.set(targetKey, newGroup);
    }

    const validGroupedTabIds = await validateGroupedGitHubIssueTabs(safeCandidates, targetGroupId);
    if (validGroupedTabIds.length > 0 && target.title !== CLOSED_GROUP_TITLE) {
      activeManagedLabelNames.add(target.title);
    }
    movedCount += validGroupedTabIds.length;
  }

  const liveStaleTabIds = await filterUnchangedGitHubIssueTabs(staleCandidates);
  if (liveStaleTabIds.length > 0) {
    await chrome.tabs.ungroup(liveStaleTabIds);
  }

  if (githubLabelGroupsEnabled) {
    const previousManagedLabelNames = getManagedGitHubLabelGroupNames(settings, windowId);
    const nextManagedLabelNames = normalizeGitHubLabelGroupNames(Array.from(activeManagedLabelNames));
    if (JSON.stringify(nextManagedLabelNames) !== JSON.stringify(previousManagedLabelNames)) {
      await setManagedGitHubLabelGroupNames(windowId, nextManagedLabelNames);
    }
  }

  let message = `Checked ${checkedCount} GitHub issue(s).`;
  if (movedCount > 0) message += ` Moved ${movedCount} tab(s) into managed groups.`;
  if (alreadyGroupedCount > 0) message += ` ${alreadyGroupedCount} tab(s) were already grouped.`;
  if (liveStaleTabIds.length > 0) message += ` Removed ${liveStaleTabIds.length} stale group assignment(s).`;
  if (closedCount === 0 && labelMatchedCount === 0) message += ' No matching issue groups were found.';
  const skippedCount = skippedPinnedCount + skippedSplitViewCount;
  if (skippedCount > 0) message += ` Skipped ${skippedCount} pinned or split-view tab(s).`;
  if (metadata.failedCount > 0) message += ` Could not read ${metadata.failedCount} issue(s).`;

  return {
    success: true,
    checkedCount,
    closedCount,
    labelMatchedCount,
    movedCount,
    ungroupedCount: liveStaleTabIds.length,
    alreadyGroupedCount,
    skippedPinnedCount,
    skippedSplitViewCount,
    failedCount: metadata.failedCount,
    preservedTabIds: Array.from(preservedTabIds),
    warning: metadata.failedCount > 0 ? `Could not read ${metadata.failedCount} GitHub issue(s).` : null,
    message,
  };
}

async function syncClosedIssueTabGroup(windowId) {
  return syncGitHubIssueTabGroups(windowId, {
    closedIssueGroupEnabled: true,
    githubLabelGroupsEnabled: false,
  });
}

async function syncGitHubLabelTabGroups(windowId) {
  return syncGitHubIssueTabGroups(windowId, { githubLabelGroupsEnabled: true });
}

async function dedupeAndSyncGitHubLabelTabGroups(windowId) {
  const targetWindowId = await resolveTargetWindowId(windowId);
  const settings = await chrome.storage.local.get(['ignoreQuery', 'ignoreHash', 'reloadTabs']);
  const dedupeResult = await closeDuplicates(
    settings.ignoreQuery !== false,
    settings.ignoreHash !== false,
    settings.reloadTabs === true,
    targetWindowId
  );
  if (!dedupeResult.success) return dedupeResult;

  const syncResult = await syncGitHubLabelTabGroups(targetWindowId);
  if (!syncResult.success) return syncResult;
  return {
    ...syncResult,
    duplicateClosedCount: dedupeResult.closedCount,
    message: `${dedupeResult.message}. ${syncResult.message}`,
  };
}

async function syncEnabledReviewAndIssueGroups(windowId, stages = {}) {
  const includePr = stages.includePr !== false;
  const includeIssues = stages.includeIssues !== false;
  const includeLabelGroups = stages.includeLabelGroups !== false;
  const settings = await chrome.storage.local.get([
    'githubToken', 'prProvider', 'prGroupEnabled', 'closedIssueGroupEnabled', 'githubLabelGroupsEnabled',
    'githubLabelGroupNames', 'githubManagedLabelGroupNamesByWindow'
  ]);
  const targetWindowId = await resolveTargetWindowId(windowId);
  const hasManagedLabels = normalizeGitHubLabelGroupNames([
    ...normalizeGitHubLabelGroupNames(settings.githubLabelGroupNames),
    ...getManagedGitHubLabelGroupNames(settings, targetWindowId),
  ]).length > 0;
  const prEnabled = includePr && settings.prGroupEnabled === true;
  const presentLabelGroups = includeLabelGroups && settings.githubLabelGroupsEnabled === true;
  const closedIssuesEnabled = includeIssues && settings.closedIssueGroupEnabled === true;
  const labelGroupsEnabled = includeIssues
    && includeLabelGroups
    && settings.githubLabelGroupsEnabled === true
    && hasManagedLabels;
  const issuesEnabled = closedIssuesEnabled || labelGroupsEnabled;
  if (!prEnabled && !issuesEnabled) {
    return { warnings: [], stopRemainingSyncs: false, preservedTabIds: [] };
  }

  const warnings = [];
  const preservedTabIds = new Set();
  let stopRemainingSyncs = false;
  const preserveCurrentIssueTabs = async () => {
    const issueTabs = await getGitHubIssueTabs(targetWindowId);
    for (const { tab } of issueTabs) preservedTabIds.add(tab.id);
  };

  if (issuesEnabled && stages.blockedByEarlierSync === true) {
    await preserveCurrentIssueTabs();
    return { warnings: [], stopRemainingSyncs: true, preservedTabIds: Array.from(preservedTabIds) };
  }

  const runSync = async (label, sync) => {
    try {
      const result = await sync();
      for (const tabId of result?.preservedTabIds || []) preservedTabIds.add(tabId);
      if (result?.success === false) {
        const error = result.error || 'refresh failed';
        warnings.push(`${label}: ${error}`);
        return /github token|rate limit|github api error: 429|failed to fetch/i.test(error);
      }
      if (result?.warning) warnings.push(`${label}: ${result.warning}`);
      return false;
    } catch (error) {
      const message = error.message || 'refresh failed';
      warnings.push(`${label}: ${message}`);
      return /authentication|unauthorized|rate limit|failed to fetch/i.test(message);
    }
  };

  if (prEnabled) {
    const prFailed = await runSync(PR_GROUP_TITLE, () => syncPrTabGroup(targetWindowId, {
      includeLabelGroups: presentLabelGroups,
    }));
    stopRemainingSyncs = prFailed && globalThis.ReviewProviders.getProvider(settings.prProvider).id === 'github';
  }
  if (issuesEnabled && !stopRemainingSyncs) {
    if (!settings.githubToken?.trim()) {
      warnings.push('Add a GitHub token to refresh issue groups.');
      stopRemainingSyncs = true;
      await preserveCurrentIssueTabs();
    } else {
      stopRemainingSyncs = await runSync('GitHub issues', () => syncGitHubIssueTabGroups(targetWindowId, {
        closedIssueGroupEnabled: closedIssuesEnabled,
        githubLabelGroupsEnabled: labelGroupsEnabled,
      }));
    }
  }

  if (warnings.length > 0) {
    const uniqueWarnings = Array.from(new Set(warnings));
    console.warn('Code review and issue group refresh warnings:', uniqueWarnings);
    await notifyDesktop('github-sync-warning', {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: 'Code reviews or issue groups not fully refreshed',
      message: uniqueWarnings.join('\n')
    });
    return {
      warnings: uniqueWarnings,
      stopRemainingSyncs,
      preservedTabIds: Array.from(preservedTabIds),
    };
  }

  return { warnings: [], stopRemainingSyncs, preservedTabIds: Array.from(preservedTabIds) };
}

function formatExistingGroupsForPrompt(existingGroups) {
  if (!existingGroups || existingGroups.length === 0) return '';
  const lines = existingGroups.map((group) => {
    // Quote names exactly as stored so a model repeating the prompt value matches the real title.
    if (!Array.isArray(group.tabs)) return `Existing Group ${JSON.stringify(group.title)}`;
    const samples = group.tabs.slice(0, 5).map(t =>
      JSON.stringify(t.title || 'Untitled')
    );
    const more = group.tabs.length > 5 ? ` (+${group.tabs.length - 5} more)` : '';
    const sampleList = samples.length > 0 ? samples.join(', ') : '(no eligible tabs)';
    return `Existing Group ${JSON.stringify(group.title)}: ${group.tabs.length} tab(s) — ${sampleList}${more}`;
  }).join('\n');
  return `\n\nExisting Groups (merge ungrouped tabs from the list above into these groups when appropriate):
${lines}

IMPORTANT: Only assign tabs from the numbered list above. Tabs already in existing groups are not listed and must stay where they are. When merging, use the EXACT group name from an existing group. Do not create a new group that duplicates or closely matches an existing group's subject (for example the same subject worded differently); use the existing group's exact name instead. You can also create new groups for tabs that don't fit.`;
}

const GROUPING_GUIDELINES = `GROUPING GUIDELINES:
- Group by what the user is doing or researching (a project, task, trip, purchase, or subject), not just by website. Tabs on different sites that serve the same purpose belong together; use titles and URL paths, not only the domain.
- One site often hosts unrelated subjects (YouTube, Google Docs, GitHub, search results). Split those by subject instead of grouping by domain.
- Use at most 12 groups in total, counting existing groups. Fewer is better when subjects overlap: prefer a few meaningful groups over many tiny ones or one huge one. Split a group that mixes unrelated subjects. Merge groups that overlap.
- For SharePoint, OneDrive, and Microsoft 365 files (Word, Excel, PowerPoint, OneNote, Loop), Azure DevOps (boards, repos, pipelines, pull requests), and Databricks (notebooks, jobs, clusters, SQL), group by the project, team, client, or work item the tab serves. Look for it in the title and URL path (site, folder, organization/project, repository, workspace). Ignore file extensions and app suffixes such as " - Excel". Never group by file type or tool (no "Docs", "Sheets", "Slides", "Azure DevOps", or "Databricks" groups) unless the tabs are about the tool itself.
- Name each group after its shared subject in 1-3 words, e.g. "Japan Trip", "Tax Filing", "React Docs". Do not name groups after a website, and do not use vague names like "Websites", "Links", or "Research".
- Use "Misc" only for tabs that clearly fit nowhere.`;

const REFINE_NAMING_GUIDELINE = '- Name a new group after its shared subject or task in 1-3 words (e.g. "Japan Trip"), not after a website.';

/**
 * Build the refine prompt: grouped tabs are listed with their current group so the model
 * can keep correct members in place and move only tabs that clearly belong elsewhere.
 */
function buildRefinePrompt(tabs, customInstructions, existingGroups, minGroupSize, { partialBatch }) {
  const tabList = tabs.map((tab, index) => {
    const title = (tab.title || 'Untitled').replace(/"/g, "'");
    const url = tab.url || '';
    const current = tab.currentGroup ? tab.currentGroup.replace(/[[\]]/g, '') : 'ungrouped';
    return `${index + 1}. [${current}] "${title}" - ${url}`;
  }).join('\n');
  const groupNames = (existingGroups || [])
    .map(group => (group.title || '').trim())
    .filter(Boolean);
  const groupList = groupNames.length > 0
    ? groupNames.map(name => `- ${JSON.stringify(name)}`).join('\n')
    : '- (none)';
  const threshold = Math.max(1, minGroupSize);

  return `You are a helpful assistant that tidies browser tab groups. Each tab below shows its current group in square brackets, or [ungrouped]. Return ONLY a JSON array where each object has:
- "groupName": the group the tab should be in. A NEW group name is limited to 20 characters; an EXISTING group is named exactly as listed, even when it is longer than 20 characters.
- "tabIndices": an array of 1-based indices of tabs that belong to this group

Tabs:
${tabList}

Existing groups:
${groupList}

IMPORTANT RULES:
- Keep every grouped tab in its current group unless it clearly belongs somewhere else. When unsure, keep it where it is.
- Move a grouped tab only when it clearly belongs to another existing group or to a clearly better new group. Put a grouped tab that fits no group in "Misc".
- Ungrouped tabs may join an existing group, form a new group, or go to "Misc".
${REFINE_NAMING_GUIDELINE}
- To use an existing group, repeat its EXACT name. Never rename existing groups. Do not create a new group that duplicates or closely matches an existing group's subject.
${partialBatch ? BATCH_TOPIC_RULE : `- A new group other than "Misc" must contain MORE than ${threshold} tab(s).
- Assign tabs that would form a smaller new group to "Misc". The browser leaves a lone tab where it is if there is no existing "Misc" group.`}
- NEVER assign tabs to groups named "BOOKMARKS" or "PRs".
- Pinned and split-view tabs are never included in this list. Do not reference or create groups for them.

${customInstructions ? `Additional instructions: ${customInstructions}\n` : ''}
Return ONLY a JSON array of objects (no markdown, no prose, no domain shorthand like [domain.com]). Include every tab, including tabs that stay in their current group.`
    + TAB_GROUPS_EXAMPLE;
}

const TAB_GROUPS_EXAMPLE = ` Example:
[{"groupName": "Japan Trip", "tabIndices": [1, 3, 5]}, {"groupName": "Tax Filing", "tabIndices": [2, 4]}, {"groupName": "Misc", "tabIndices": [6, 7]}]`;
const BATCH_TOPIC_RULE = '- Name each topic, including topics with only one tab in this batch. The browser combines matching topics before applying the minimum group size.';

/** Build the tab-categorization prompt shared by every AI provider. */
function buildOrganizePrompt(tabs, customInstructions, existingGroups = null, minGroupSize = 1, {
  partialBatch = false,
} = {}) {
  if (tabs.some(tab => typeof tab.currentGroup === 'string')) {
    return buildRefinePrompt(tabs, customInstructions, existingGroups, minGroupSize, { partialBatch });
  }
  const tabList = tabs.map((tab, index) => {
    const title = tab.title || 'Untitled';
    const url = tab.url || '';
    return `${index + 1}. "${title}" - ${url}`;
  }).join('\n');

  let basePrompt = `You are an expert at organizing browser tabs. Group the tabs below into meaningful groups. Return ONLY a JSON array where each object has:
- "groupName": a short subject name for the group (max 20 characters for a new group; to merge, repeat an existing group's exact name)
- "tabIndices": an array of 1-based indices of tabs that belong to this group

Tabs:
${tabList}`;

  basePrompt += formatExistingGroupsForPrompt(existingGroups);


  const threshold = Math.max(1, minGroupSize);
  basePrompt += `\n\n${GROUPING_GUIDELINES}

IMPORTANT RULES:
- Assign each listed tab to exactly one group.
${partialBatch ? BATCH_TOPIC_RULE : `- New groups other than "Misc" must contain MORE than ${threshold} tab(s).
- Assign tabs that don't fit or would form a smaller group to "Misc". The browser leaves a lone tab ungrouped if there is no existing "Misc" group to merge into.`}
- NEVER add or remove any tabs to groups named "BOOKMARKS" or "PRs". Leave these groups exactly as they are.
- Pinned and split-view tabs are never included in this list. Do not reference or create groups for them.

${customInstructions ? `Additional instructions: ${customInstructions}\n` : ''}

Return ONLY a JSON array of objects (no markdown, no prose, no domain shorthand like [domain.com]). Each object must have "groupName" (string) and "tabIndices" (array of numbers).`;

  return basePrompt + TAB_GROUPS_EXAMPLE;
}

function takeSseLine(buffer, atEnd) {
  for (let i = 0; i < buffer.length; i++) {
    const character = buffer[i];
    if (character === '\n') {
      return { line: buffer.slice(0, i), rest: buffer.slice(i + 1) };
    }
    if (character === '\r') {
      if (i + 1 === buffer.length && !atEnd) return null;
      const nextIndex = buffer[i + 1] === '\n' ? i + 2 : i + 1;
      return { line: buffer.slice(0, i), rest: buffer.slice(nextIndex) };
    }
  }
  if (atEnd && buffer) return { line: buffer, rest: '' };
  return null;
}

/** Consume JSON server-sent events, including multiline data fields and every valid SSE line ending. */
async function readSseJsonEvents(response, onEvent) {
  if (!response.body?.getReader) {
    throw new Error('The AI provider returned an unreadable streaming response.');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffered = '';
  let dataLines = [];

  const dispatchEvent = () => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join('\n');
    dataLines = [];
    if (!payload || payload === '[DONE]') return;
    try {
      onEvent(JSON.parse(payload));
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error('The AI provider returned invalid streaming JSON.');
      }
      throw error;
    }
  };

  const consumeLine = (line) => {
    if (line === '') {
      dispatchEvent();
      return;
    }
    if (line.startsWith(':')) return;
    const separator = line.indexOf(':');
    const field = separator === -1 ? line : line.slice(0, separator);
    if (field !== 'data') return;
    let value = separator === -1 ? '' : line.slice(separator + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    dataLines.push(value);
  };

  while (true) {
    const { value, done } = await reader.read();
    buffered += decoder.decode(value || new Uint8Array(), { stream: !done });
    while (true) {
      const parsedLine = takeSseLine(buffered, done);
      if (!parsedLine) break;
      buffered = parsedLine.rest;
      consumeLine(parsedLine.line);
    }
    if (done) break;
  }
  dispatchEvent();
}

async function readOpenAiCompatibleChatResponse(response) {
  const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
  if (!contentType.includes('text/event-stream')) {
    const data = await response.json();
    if (data.error) throw new Error(extractProviderErrorMessage(data) || 'The AI provider returned an error.');
    const choice = data.choices?.[0];
    return { content: openAiCompatibleContentText(choice?.message?.content).trim(), finishReason: choice?.finish_reason };
  }

  let content = '';
  let finishReason;
  await readSseJsonEvents(response, event => {
    if (event.error) throw new Error(extractProviderErrorMessage(event) || 'The AI provider returned an error.');
    const choice = event.choices?.[0];
    content += openAiCompatibleContentText(choice?.delta?.content ?? choice?.message?.content);
    finishReason = choice?.finish_reason ?? finishReason;
  });
  return { content: content.trim(), finishReason };
}

async function readClaudeMessageResponse(response) {
  const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
  if (!contentType.includes('text/event-stream')) {
    const data = await response.json();
    if (data.error) throw new Error(extractProviderErrorMessage(data) || 'Claude returned an error.');
    return (data.content || []).map(block => block?.text || '').join('').trim();
  }

  let content = '';
  await readSseJsonEvents(response, event => {
    if (event.type === 'error' || event.error) {
      throw new Error(extractProviderErrorMessage(event) || 'Claude returned a streaming error.');
    }
    if (event.type === 'content_block_start' && event.content_block?.type === 'text') {
      content += event.content_block.text || '';
    }
    if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
      content += event.delta.text || '';
    }
  });
  return content.trim();
}

function geminiResponseText(data) {
  return (data.candidates?.[0]?.content?.parts || [])
    .map(part => typeof part?.text === 'string' ? part.text : '')
    .join('');
}

async function readGeminiResponse(response) {
  const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
  if (!contentType.includes('text/event-stream')) {
    const data = await response.json();
    if (data.error) throw new Error(extractProviderErrorMessage(data) || 'Gemini returned an error.');
    return geminiResponseText(data).trim();
  }

  let content = '';
  await readSseJsonEvents(response, event => {
    if (event.error) throw new Error(extractProviderErrorMessage(event) || 'Gemini returned a streaming error.');
    content += geminiResponseText(event);
  });
  return content.trim();
}

// Call OpenAI API to categorize tabs
async function callOpenAI(apiKey, model, tabs, customInstructions, existingGroups = null, minGroupSize = 1) {
  const basePrompt = buildOrganizePrompt(tabs, customInstructions, existingGroups, minGroupSize);

  const resolvedModel = model || globalThis.getRecommendedModelId('openai');
  const reasoningModel = isOpenAiReasoningModel(resolvedModel);
  const requestBody = {
    model: resolvedModel,
    messages: [
      {
        role: 'user',
        content: basePrompt
      }
    ],
    // Reasoning models share this budget between hidden reasoning + visible output, so be generous
    max_completion_tokens: reasoningModel ? 16000 : 5000,
    stream: true,
  };
  if (reasoningModel) {
    // Tab grouping is a structured but low-difficulty task; cap reasoning so the output budget isn't starved
    requestBody.reasoning_effort = 'low';
  }

  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body: JSON.stringify(requestBody)
  });

  if (!response.ok) {
    const errorBody = await response.json().catch(() => null);
    const message = extractProviderErrorMessage(errorBody) || `OpenAI API error: ${response.status}`;
    console.error('[Smart Tab Organiser] OpenAI API error:', response.status, message, errorBody);
    throw new AiProviderError({ provider: 'openai', status: response.status, message, rawBody: errorBody });
  }

  const { content } = await readOpenAiCompatibleChatResponse(response);
  if (!content) {
    throw new AiProviderError({ provider: 'openai', message: `OpenAI returned no content (model=${resolvedModel}).` });
  }

  const groups = parseAiGroupsResponse(content);
  if (!groups) {
    console.warn('[Smart Tab Organiser] OpenAI: invalid format (no valid groups JSON). Content preview:', content.slice(0, 200));
    throw new AiProviderError({ provider: 'openai', message: `OpenAI returned text that isn't a JSON array of groups (model=${resolvedModel}).` });
  }

  return groups;
}

/** OpenAI reasoning models share max_completion_tokens between hidden reasoning + output and accept `reasoning_effort`. */
function isOpenAiReasoningModel(modelId) {
  if (!modelId) return false;
  const id = modelId.toLowerCase();
  // o-series and gpt-5+ are reasoning-capable; gpt-4.x and gpt-4o are not
  if (/^o\d/.test(id)) return true; // o1, o3, o4 …
  const gptVersion = /^gpt-(\d+)/.exec(id);
  if (gptVersion && Number(gptVersion[1]) >= 5) return true;
  return false;
}

// Call Claude API to categorize tabs
async function callClaude(apiKey, model, tabs, customInstructions, existingGroups = null, minGroupSize = 1) {
  const basePrompt = buildOrganizePrompt(tabs, customInstructions, existingGroups, minGroupSize);

  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true'
    },
    body: JSON.stringify({
      model: model || globalThis.getRecommendedModelId('claude'),
      max_tokens: 5000,
      stream: true,
      messages: [
        {
          role: 'user',
          content: basePrompt
        }
      ]
    })
  });

  if (!response.ok) {
    const errorBody = await response.json().catch(() => null);
    const message = extractProviderErrorMessage(errorBody) || `Claude API error: ${response.status}`;
    console.error('[Smart Tab Organiser] Claude API error:', response.status, message, errorBody);
    throw new AiProviderError({ provider: 'claude', status: response.status, message, rawBody: errorBody });
  }

  const content = await readClaudeMessageResponse(response);
  if (!content) {
    throw new AiProviderError({ provider: 'claude', message: 'No response from Claude' });
  }

  const groups = parseAiGroupsResponse(content);
  if (!groups) {
    console.warn('[Smart Tab Organiser] Claude: invalid format (no valid groups JSON). Content preview:', content.slice(0, 200));
    throw new AiProviderError({ provider: 'claude', message: 'Invalid response format from Claude' });
  }

  return groups;
}

// Call Gemini API to categorize tabs
async function callGemini(apiKey, model, tabs, customInstructions, existingGroups = null, minGroupSize = 1) {
  const basePrompt = buildOrganizePrompt(tabs, customInstructions, existingGroups, minGroupSize);

  const modelId = model || globalThis.getRecommendedModelId('gemini');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:streamGenerateContent?alt=sse`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text: basePrompt }] }],
      generationConfig: {
        maxOutputTokens: 5000
      }
    })
  });

  if (!response.ok) {
    const errorBody = await response.json().catch(() => null);
    const message = extractProviderErrorMessage(errorBody) || `Gemini API error: ${response.status}`;
    console.error('[Smart Tab Organiser] Gemini API error:', response.status, message, errorBody);
    throw new AiProviderError({ provider: 'gemini', status: response.status, message, rawBody: errorBody });
  }

  const content = await readGeminiResponse(response);
  if (!content) {
    throw new AiProviderError({ provider: 'gemini', message: 'No response from Gemini' });
  }

  const groups = parseAiGroupsResponse(content);
  if (!groups) {
    console.warn('[Smart Tab Organiser] Gemini: invalid format (no valid groups JSON). Content preview:', content.slice(0, 200));
    throw new AiProviderError({ provider: 'gemini', message: 'Invalid response format from Gemini' });
  }

  return groups;
}

// ---------------------------------------------------------------------------
// Local models: Ollama (and other OpenAI-compatible local servers)
// ---------------------------------------------------------------------------

// Local models are slow (a 35B model takes ~50s for a dozen tabs), but this must stay
// under the ~5 minute cap Chrome puts on a single service worker event.
const OLLAMA_TIMEOUT_MS = 180000;

function normalizeLocalBaseUrl(rawUrl) {
  return globalThis.resolveLocalModelSettings({ localBaseUrl: rawUrl }, isFirefox).baseUrl;
}

/**
 * A local model server is either loopback or another machine on the user's own
 * network. Public hosts belong to the OpenAI Compatible provider instead, which
 * has its own key and host-permission handling.
 */
function isAllowedLocalModelUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const protocol = String(parsed.protocol || '').toLowerCase();
  if (protocol === 'http:') {
    return globalThis.HostAccess.allowsPlainHttpUrl(parsed);
  }
  if (protocol === 'https:') {
    return globalThis.HostAccess.isLoopbackHostname(parsed.hostname)
      || globalThis.HostAccess.isPrivateNetworkHostname(parsed.hostname);
  }
  return false;
}

function requireAllowedLocalModelUrl(baseUrl) {
  if (!isAllowedLocalModelUrl(baseUrl)) {
    throw new Error(
      'Local model address must be a server on this computer or your local network. '
      + globalThis.HostAccess.ALLOWED_HTTP_HOSTS_HINT
    );
  }
}

/**
 * Loopback origins are permitted by the manifest. A server elsewhere on the
 * network needs an origin permission. `requestIfMissing` only belongs on paths
 * reached from a real user gesture: chrome.permissions.request needs activation,
 * and automatic organization must stay check-only.
 */
async function requireLocalModelHostPermission(baseUrl, requestIfMissing = false) {
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return; // requireAllowedLocalModelUrl already reported the bad address.
  }
  if (globalThis.HostAccess.isStaticallyAllowedUrl(parsed)) return;

  const originPattern = globalThis.HostAccess.originPattern(parsed);
  if (await hasOriginPermission(originPattern)) return;

  if (requestIfMissing) {
    await requestOriginPermission(originPattern, 'local');
    return;
  }

  throw new Error(
    `Host permission missing for ${originPattern}. Open Options and click "Test connection" `
    + 'for the local model server, or start organization from the toolbar, to grant access to that host.'
  );
}

/**
 * Ask for the local model server's origin from a user-gesture entry point
 * (toolbar click, context menu, keyboard shortcut). The gesture is why this is
 * here rather than inside the organizer: automatic organization and alarms have
 * no activation, so they call the check-only path and report the missing grant.
 * Returns whether access is available; a denial never stops organization.
 */
async function grantLocalModelHostPermissionForUserGesture(settings) {
  const { baseUrl, model } = globalThis.resolveLocalModelSettings(settings, isFirefox);
  const preferred = preferredAiProvider(settings);
  const localCanJoin = model
    && (preferred === 'local'
      || (preferred === 'chrome-ai' && settings.aiFallbackEnabled === true));
  if (!localCanJoin) return false;

  if (!isAllowedLocalModelUrl(baseUrl)) return false; // The provider reports this when it runs.

  try {
    await requireLocalModelHostPermission(baseUrl, true);
    return true;
  } catch (error) {
    console.warn('[Smart Tab Organiser] Local model host access was not granted:', error?.message || error);
    return false;
  }
}

/**
 * The same gesture-time prompt for a custom OpenAI-compatible host. Only asked
 * when that provider can actually run in this chain, so a configured-but-unused
 * host never triggers a dialog.
 */
async function grantCustomOpenAIHostPermissionForUserGesture(settings) {
  if (!settings.customOpenaiBaseUrl?.trim() || !settings.customOpenaiModel?.trim()) return false;
  const preferred = preferredAiProvider(settings);
  const isPrimary = preferred === 'custom-openai';
  const isFallback = isLocalProvider(preferred)
    && settings.aiFallbackEnabled === true
    && settings.aiAllowCloudFallback === true;
  if (!isPrimary && !isFallback) return false;

  try {
    const baseUrl = normalizeCustomOpenAIBaseUrl(settings.customOpenaiBaseUrl);
    await ensureCustomOpenAIHostPermission(baseUrl, true);
    return true;
  } catch (error) {
    console.warn('[Smart Tab Organiser] Custom host access was not granted:', error?.message || error);
    return false;
  }
}

/** Every prompt a click-started run may need, before any tab work begins. */
async function grantHostAccessForUserGesture(settings) {
  const local = await grantLocalModelHostPermissionForUserGesture(settings);
  const custom = await grantCustomOpenAIHostPermissionForUserGesture(settings);
  return local || custom;
}

/**
 * Organize from a click or shortcut. Reads the settings the permission prompt
 * needs first, so the request still belongs to the gesture, then runs the same
 * flow as before.
 */
async function runOrganizeFromUserGesture(windowId, options = {}) {
  const settings = await chrome.storage.local.get([
    'aiProvider', 'aiFallbackEnabled', 'aiAllowCloudFallback',
    'localModel', 'localBaseUrl', 'customOpenaiBaseUrl', 'customOpenaiModel'
  ]);
  await grantHostAccessForUserGesture(settings);
  return runOrganizeWithFeedback(windowId, options);
}

/** Turn a fetch failure against a local server into an actionable message. */
function localServerError(error, baseUrl) {
  if (error.name === 'AbortError') {
    return new Error(`Local model timed out after ${Math.round(OLLAMA_TIMEOUT_MS / 1000)}s. Try a smaller model, or organize fewer tabs.`);
  }
  if (error instanceof TypeError) {
    if (!isAllowedLocalModelUrl(baseUrl)) {
      return new Error(
        `Could not reach ${baseUrl}. The local model provider only talks to this computer or your local network, `
        + 'so a server at that address is blocked.'
      );
    }
    if (globalThis.HostAccess.isStaticallyAllowedUrl(new URL(baseUrl))) {
      return new Error(
        `Could not reach the local model server at ${baseUrl}. Check that it is running, and that it allows requests from extensions ` +
        `(for Ollama, start it with OLLAMA_ORIGINS="${ollamaOrigins}").`
      );
    }
    return new Error(
      `Could not reach the local model server at ${baseUrl}. Check that the machine is online and the server is running, `
      + `and that host access is still granted in Options. For Ollama, start it with OLLAMA_ORIGINS="${ollamaOrigins}".`
    );
  }
  return error;
}

/** List installed models without loading models or changing server settings. */
async function listLocalModels(rawBaseUrl) {
  const baseUrl = normalizeLocalBaseUrl(rawBaseUrl);
  requireAllowedLocalModelUrl(baseUrl);
  await requireLocalModelHostPermission(baseUrl);

  const deadline = Date.now() + 15000;
  const timeoutError = () => Object.assign(
    new Error('Local model discovery timed out after 15s. Check that the server is responding.'),
    { name: 'AbortError' }
  );
  const fetchJson = async (url, timeoutMs = 15000) => {
    const remainingMs = Math.min(timeoutMs, deadline - Date.now());
    if (remainingMs <= 0) throw timeoutError();
    const controller = new AbortController();
    let timer;
    try {
      // Bound body parsing too, not just receipt of the response headers.
      return await Promise.race([
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(timeoutError());
          }, remainingMs);
        }),
        (async () => {
          const response = await fetch(url, { method: 'GET', redirect: 'error', signal: controller.signal });
          if (!response.ok) {
            throw new Error(`Local model server returned ${response.status} for ${url}`);
          }
          return response.json();
        })(),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const parseModels = (data, native = false) => {
    const catalog = native ? data?.models : (data?.data ?? data?.models);
    if (!Array.isArray(catalog)) {
      throw new Error('Local model server returned a malformed model list: expected an array of models.');
    }
    const details = new Map();
    for (const model of catalog) {
      const id = model && typeof model === 'object' && (native ? model.name || model.model : model.id || model.name);
      if (typeof id !== 'string' || !id.trim()) {
        throw new Error('Local model server returned a malformed model list: each model must have a nonempty string ID or name.');
      }
      const entry = { id: id.trim() };
      if (native) {
        if (Number.isFinite(model.size) && model.size >= 0) entry.sizeBytes = model.size;
        if (typeof model.details?.parameter_size === 'string' && model.details.parameter_size.trim()) {
          entry.parameterSize = model.details.parameter_size.trim();
        }
        if (typeof model.details?.quantization_level === 'string' && model.details.quantization_level.trim()) {
          entry.quantization = model.details.quantization_level.trim();
        }
      }
      if (!details.has(entry.id)) details.set(entry.id, entry);
    }
    return [...details.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  };

  try {
    let version;
    // Do not escape a custom reverse-proxy prefix to probe the host's root.
    const parsed = new URL(baseUrl);
    if (parsed.pathname === '/v1') {
      try {
        const data = await fetchJson(`${parsed.origin}/api/version`, 2000);
        if (typeof data?.version === 'string' && data.version.trim()) version = data.version.trim();
      } catch { /* Native discovery is optional for compatible servers. */ }
    }
    let modelDetails;
    let runningModels = [];
    if (version) {
      try {
        modelDetails = parseModels(await fetchJson(`${parsed.origin}/api/tags`), true);
      } catch (error) {
        if (Date.now() >= deadline) throw error;
        // Some proxies expose the version endpoint but not the native catalog.
      }
    }
    if (!modelDetails) modelDetails = parseModels(await fetchJson(`${baseUrl}/models`));
    if (version) {
      try {
        runningModels = parseModels(await fetchJson(`${parsed.origin}/api/ps`, 2000), true).map(model => model.id);
      } catch { /* Loaded models are optional and do not change the installed list. */ }
    }
    return {
      baseUrl,
      models: modelDetails.map(model => model.id),
      serverType: version ? 'ollama' : 'openai-compatible',
      ...(version ? { version } : {}),
      modelDetails,
      runningModels,
    };
  } catch (error) {
    if (error.name === 'AbortError') throw timeoutError();
    throw localServerError(error, baseUrl);
  }
}

function openAiCompatibleContentText(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.map(part => {
    if (typeof part === 'string') return part;
    return typeof part?.text === 'string' ? part.text : '';
  }).join('');
}

/** Constrain oMLX to the supplied tab indices and keep existing group names available. */
function omlxTabGroupsSchema(tabCount, existingGroups) {
  const maxNameLength = Math.max(40, ...(existingGroups || []).map(group => (group.title || '').length));
  return {
    ...TAB_GROUPS_SCHEMA,
    maxItems: tabCount,
    items: {
      ...TAB_GROUPS_SCHEMA.items,
      properties: {
        groupName: { type: 'string', minLength: 1, maxLength: maxNameLength },
        tabIndices: {
          type: 'array',
          minItems: 1,
          maxItems: tabCount,
          items: { type: 'integer', enum: Array.from({ length: tabCount }, (_, index) => index + 1) },
        },
      },
    },
  };
}

async function localContextWindow(baseUrl, model) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const response = await fetch(`${baseUrl}/models`, { redirect: 'error', signal: controller.signal });
    if (!response.ok) return null;
    const catalog = (await response.json()).data;
    if (!Array.isArray(catalog)) return null;
    const limit = catalog.find(entry => entry?.id === model)?.max_model_len;
    return Number.isSafeInteger(limit) && limit > 0 ? limit : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function localBatchBudget(contextWindow, prompt, tabCount, shortReply) {
  const expectedReply = Math.min(5000, 128 + 24 * tabCount);
  // Estimate input tokens and leave room for chat formatting and the stricter retry.
  const inputBudget = Math.ceil(new TextEncoder().encode(prompt).length / 3) + 256;
  const available = contextWindow ? contextWindow - inputBudget : 5000;
  // A single tab cannot be split. Give it a usable reply budget and let the
  // server check its actual prompt length instead of rejecting the estimate.
  const replyRoom = tabCount === 1 ? Math.max(available, expectedReply) : available;
  const outputLimit = Math.max(1, Math.min(5000, contextWindow ?? 5000, replyRoom));
  const compactMaxTokens = Math.min(outputLimit, expectedReply);
  return {
    fits: available >= expectedReply,
    maxTokens: shortReply ? compactMaxTokens : outputLimit,
    compactMaxTokens,
  };
}

function splitLocalBatch(pending, batch) {
  const { start, tabs } = batch;
  const middle = Math.ceil(tabs.length / 2);
  pending.push(
    { ...batch, start: start + middle, tabs: tabs.slice(middle) },
    { ...batch, tabs: tabs.slice(0, middle) }
  );
}

function recoverLocalBatch(pending, batch, error, { maxTokens, compactMaxTokens }) {
  const inputRejected = isLocalModelInputSizeError(error);
  if (!inputRejected && !(error instanceof LocalOutputLimitError)) throw error;

  const retry = inputRejected ? { ...batch, compactReply: true } : batch;
  if (batch.tabs.length > 1) {
    splitLocalBatch(pending, retry);
  } else if (inputRejected && maxTokens > compactMaxTokens) {
    pending.push(retry);
  } else {
    throw error;
  }
}

async function resolveLocalGroupingOptions(rawBaseUrl, model) {
  const { baseUrl, isOmlx, model: defaultModel } = globalThis.resolveLocalModelSettings({ localBaseUrl: rawBaseUrl }, isFirefox);
  requireAllowedLocalModelUrl(baseUrl);
  await requireLocalModelHostPermission(baseUrl);
  const useOmlxSchema = isFirefox && isOmlx;
  return {
    baseUrl,
    useOmlxSchema,
    shortReply: useOmlxSchema && model === defaultModel,
    contextWindow: await localContextWindow(baseUrl, model) ?? (isOmlx ? 8192 : null),
  };
}

/**
 * Call a local OpenAI-compatible server (Ollama, LM Studio, llama.cpp, vLLM) to categorize tabs.
 * Streaming makes response headers arrive before Chrome's 30-second service-worker fetch limit.
 * Local models are less reliable at emitting bare JSON, so one stricter retry is attempted.
 */
async function callLocalModel(rawBaseUrl, model, tabs, customInstructions, existingGroups = null, minGroupSize = 1) {
  const { baseUrl, useOmlxSchema, shortReply, contextWindow } = await resolveLocalGroupingOptions(rawBaseUrl, model);
  const deadline = Date.now() + OLLAMA_TIMEOUT_MS;
  const pending = [{ start: 0, tabs }];
  const results = [];
  while (pending.length) {
    const batch = pending.pop();
    const tabCount = batch.tabs.length;
    const partialBatch = tabCount < tabs.length;
    const basePrompt = buildOrganizePrompt(batch.tabs, customInstructions, existingGroups, minGroupSize, { partialBatch });
    const budget = localBatchBudget(contextWindow, basePrompt, tabCount, shortReply || batch.compactReply);
    if (tabCount > 1 && !budget.fits) {
      splitLocalBatch(pending, batch);
      continue;
    }

    const schema = useOmlxSchema ? omlxTabGroupsSchema(tabCount, existingGroups) : null;
    try {
      const groups = await requestLocalModelGroups(baseUrl, {
        model, basePrompt, tabCount, start: batch.start, partialBatch, schema, maxTokens: budget.maxTokens,
      }, deadline);
      results.push(groups);
    } catch (error) {
      recoverLocalBatch(pending, batch, error, budget);
    }
  }
  if (results.length === 1) return results[0];
  console.info(`[Smart Tab Organiser] Local model processed ${tabs.length} tabs in ${results.length} batches.`);
  return mergeGroupBatches(results);
}

class LocalOutputLimitError extends Error {
  constructor(maxTokens) {
    super(`Local model response was cut off at its ${maxTokens}-token output limit.`);
  }
}

function isLocalModelInputSizeError(error) {
  if (!(error instanceof AiProviderError)) return false;
  if (error.status === 413) return true;
  if (error.status === 500) return /^context size has been exceeded\.?$/i.test(error.message.trim());
  if (![400, 422].includes(error.status)) return false;

  const details = error.rawBody?.error ?? error.rawBody;
  const contextCodes = ['context_length_exceeded', 'exceed_context_size_error'];
  return contextCodes.includes(details?.code) || contextCodes.includes(details?.type)
    || /context (?:length|window|size)|(?:input|prompt).*(?:too long|token limit)/i.test(error.message);
}

async function fetchLocalModelReply(baseUrl, { model, schema, maxTokens }, prompt, remainingMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), remainingMs);
  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxTokens,
        temperature: 0.2,
        ...(schema ? { response_format: {
          type: 'json_schema',
          json_schema: { name: 'tab_groups', schema, strict: true },
        } } : {}),
        stream: true,
      }),
    });
    if (!response.ok) {
      const errorBody = await readErrorResponseBody(response);
      const message = extractProviderErrorMessage(errorBody) || `Local model server returned HTTP ${response.status}`;
      throw new AiProviderError({ provider: 'local', status: response.status, message, rawBody: errorBody });
    }
    return await readOpenAiCompatibleChatResponse(response);
  } catch (error) {
    throw localServerError(error, baseUrl);
  } finally {
    clearTimeout(timer);
  }
}

async function requestLocalModelGroups(baseUrl, request, deadline) {
  const { model, basePrompt, maxTokens } = request;
  const retryReminder = '\n\nYour previous reply was not valid JSON. Reply with ONLY the JSON array: start with [ and end with ]. No explanation, no markdown code fences.';

  let lastError = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    const prompt = attempt === 0 ? basePrompt : basePrompt + retryReminder;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(`Local model timed out after ${Math.round(OLLAMA_TIMEOUT_MS / 1000)}s. Try a smaller model, or organize fewer tabs.`);
    }
    const { content, finishReason } = await fetchLocalModelReply(baseUrl, request, prompt, remainingMs);
    if (finishReason === 'length') throw new LocalOutputLimitError(maxTokens);

    if (!content) {
      lastError = new Error(`No response from local model "${model}"`);
      continue;
    }

    const groups = parseLocalBatchGroups(content, request);
    if (groups) return groups;
    console.warn('[Smart Tab Organiser] Local model returned invalid tab-group JSON.');
    lastError = new Error(`Invalid response format from local model "${model}"`);
  }

  throw lastError;
}

function parseLocalBatchGroups(content, { partialBatch, start, tabCount }) {
  const parsed = partialBatch ? parseBatchAiGroupsResponse(content, { salvageMalformedGroups: true }) : parseAiGroupsResponse(content);
  if (!parsed) return null;
  const groups = offsetGroupIndices(parsed, start, tabCount);
  return parsed.length && !groups.length ? null : groups;
}

// ---------------------------------------------------------------------------
// OpenAI-compatible API host (any remote provider)
// ---------------------------------------------------------------------------

const CUSTOM_OPENAI_TIMEOUT_MS = 180000;

/**
 * Normalize a user-entered OpenAI-compatible host address into a base URL.
 * Accepts "https://host", "host/v1", "https://host/v1/", and explicit API base paths.
 * For origin-only input, defaults to "/v1".
 */
function normalizeCustomOpenAIBaseUrl(rawUrl) {
  let url = (rawUrl || '').trim();
  if (!url) return '';
  if (!/^https?:\/\//i.test(url)) {
    url = `https://${url}`;
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('Enter a valid OpenAI-compatible base URL.');
  }

  const pathname = (parsed.pathname || '/').replace(/\/+$/, '');
  const hasExplicitPath = pathname !== '' && pathname !== '/';
  const lowerPath = pathname.toLowerCase();
  const strippedPath = lowerPath.endsWith('/chat/completions')
    ? pathname.slice(0, -'/chat/completions'.length)
    : pathname;

  parsed.pathname = hasExplicitPath
    ? (strippedPath || '/')
    : '/v1';

  if (parsed.pathname.length > 1) {
    parsed.pathname = parsed.pathname.replace(/\/+$/, '');
  }

  return parsed.toString();
}

function buildCustomOpenAIEndpoint(baseUrl, endpointPath) {
  const parsed = new URL(baseUrl);
  const basePath = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = `${basePath}${endpointPath}`;
  return parsed.toString();
}

/** List the models an OpenAI-compatible host currently has available (for the Test connection button). */
async function listCustomOpenAIModels(rawBaseUrl, apiKey, options = {}) {
  const requestPermission = options.requestPermission === true;
  const baseUrl = normalizeCustomOpenAIBaseUrl(rawBaseUrl);
  if (!baseUrl) throw new Error('Enter a base URL for the OpenAI-compatible host first.');
  await ensureCustomOpenAIHostPermission(baseUrl, requestPermission);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
  try {
    const response = await fetch(buildCustomOpenAIEndpoint(baseUrl, '/models'), { headers, signal: controller.signal });
    if (!response.ok) {
      const errorBody = await readErrorResponseBody(response);
      const message = extractProviderErrorMessage(errorBody) || `OpenAI-compatible host returned ${response.status} for ${baseUrl}/models`;
      throw new AiProviderError({ provider: 'custom-openai', status: response.status, message, rawBody: errorBody });
    }
    const data = await response.json();
    const catalog = Array.isArray(data)
      ? data
      : (Array.isArray(data?.data) ? data.data : (Array.isArray(data?.models) ? data.models : []));
    const models = catalog
      .map((entry) => {
        if (typeof entry === 'string') return entry;
        if (entry && typeof entry === 'object') return entry.id || entry.name || '';
        return '';
      })
      .filter(Boolean)
      .sort();
    return { baseUrl, models };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Call any OpenAI-compatible host (OpenRouter, Together AI, a self-hosted server, …) to
 * categorize tabs. Streaming makes response headers arrive before Chrome's 30-second
 * service-worker fetch limit. The API key is optional — some hosts need none.
 * Less reliable at emitting bare JSON, so one stricter retry is attempted.
 */
async function callCustomOpenAI(rawBaseUrl, apiKey, model, tabs, customInstructions, existingGroups = null, minGroupSize = 1) {
  const baseUrl = normalizeCustomOpenAIBaseUrl(rawBaseUrl);
  if (!baseUrl) throw new Error('No OpenAI-compatible base URL configured.');
  if (!model?.trim()) throw new Error('No model name configured for the OpenAI-compatible host.');
  await ensureCustomOpenAIHostPermission(baseUrl, false);
  const basePrompt = buildOrganizePrompt(tabs, customInstructions, existingGroups, minGroupSize);
  const retryReminder = '\n\nYour previous reply was not valid JSON. Reply with ONLY the JSON array: start with [ and end with ]. No explanation, no markdown code fences.';

  let lastError = null;
  const deadline = Date.now() + CUSTOM_OPENAI_TIMEOUT_MS;

  for (let attempt = 0; attempt < 2; attempt++) {
    const prompt = attempt === 0 ? basePrompt : basePrompt + retryReminder;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(`OpenAI-compatible host timed out after ${Math.round(CUSTOM_OPENAI_TIMEOUT_MS / 1000)}s.`);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remainingMs);

    let content;
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
      const response = await fetch(buildCustomOpenAIEndpoint(baseUrl, '/chat/completions'), {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: prompt }],
          max_tokens: 5000,
          temperature: 0.2,
          stream: true
        })
      });
      if (!response.ok) {
        const errorBody = await readErrorResponseBody(response);
        const message = extractProviderErrorMessage(errorBody) || `OpenAI-compatible host returned ${response.status}`;
        console.error('[Smart Tab Organiser] OpenAI-compatible host error:', response.status, message, errorBody);
        throw new AiProviderError({ provider: 'custom-openai', status: response.status, message, rawBody: errorBody });
      }
      ({ content } = await readOpenAiCompatibleChatResponse(response));
    } catch (error) {
      if (error.name === 'AbortError') {
        throw new AiProviderError({
          provider: 'custom-openai',
          message: `OpenAI-compatible host timed out after ${Math.round(CUSTOM_OPENAI_TIMEOUT_MS / 1000)}s.`
        });
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }

    if (!content) {
      lastError = new AiProviderError({ provider: 'custom-openai', message: `No response from OpenAI-compatible host model "${model}"` });
      continue;
    }

    const groups = parseAiGroupsResponse(content);
    if (!groups) {
      console.warn('[Smart Tab Organiser] OpenAI-compatible host: invalid format. Content preview:', content.slice(0, 200));
      lastError = new AiProviderError({ provider: 'custom-openai', message: `Invalid response format from OpenAI-compatible host model "${model}"` });
      continue;
    }
    return groups;
  }

  throw lastError || new AiProviderError({ provider: 'custom-openai', message: 'OpenAI-compatible host produced no usable response' });
}

// ---------------------------------------------------------------------------
// Chrome built-in AI (Gemini Nano, on-device via the Prompt API)
// ---------------------------------------------------------------------------

// Gemini Nano has a small context window, so tabs are organized in batches and merged.
const CHROME_AI_TABS_PER_BATCH = 20;

const TAB_GROUPS_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      groupName: { type: 'string' },
      tabIndices: { type: 'array', items: { type: 'integer' } }
    },
    required: ['groupName', 'tabIndices'],
    additionalProperties: false
  }
};

/** Report whether the on-device model is usable, and whether it still needs downloading. */
async function checkChromeAiAvailability() {
  if (typeof LanguageModel === 'undefined') {
    return {
      available: false,
      state: 'unsupported',
      message: 'Chrome built-in AI is not available in this browser. It needs Chrome 138 or later on a supported desktop platform.'
    };
  }
  let state;
  try {
    state = await LanguageModel.availability();
  } catch (error) {
    return { available: false, state: 'unsupported', message: `Chrome built-in AI is unavailable: ${error.message}` };
  }
  if (state === 'unavailable') {
    return {
      available: false,
      state,
      message: 'Chrome built-in AI is unsupported on this device. It requires ~22 GB free disk space, more than 4 GB of VRAM, or 16 GB of RAM and at least 4 CPU cores.'
    };
  }
  if (state === 'downloadable') {
    return { available: true, state, message: 'Ready to use. Gemini Nano will download (a few GB) the first time you organize tabs.' };
  }
  if (state === 'downloading') {
    return { available: true, state, message: 'Gemini Nano is downloading. Organizing tabs will work once the download finishes.' };
  }
  return { available: true, state, message: 'Gemini Nano is downloaded and ready to use on this device.' };
}

/** Verify the on-device model can be used, warning once if it still has to download. */
async function ensureChromeAiReady() {
  const status = await checkChromeAiAvailability();
  if (!status.available) {
    throw new AiProviderError({ provider: 'chrome-ai', message: status.message, unavailable: true });
  }
  if (status.state === 'downloadable' || status.state === 'downloading') {
    await notifyDesktop(undefined, {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: 'Downloading on-device model',
      message: 'Chrome is downloading Gemini Nano (a few GB). Tab organisation will start once it is ready.'
    });
  }
}

/** Create an on-device session. Assumes ensureChromeAiReady() has already passed. */
async function createChromeAiSession() {
  try {
    return await LanguageModel.create({
      monitor(m) {
        m.addEventListener('downloadprogress', (e) => {
          console.log(`[Smart Tab Organiser] Gemini Nano download: ${Math.round((e.loaded || 0) * 100)}%`);
        });
      }
    });
  } catch (error) {
    // Chrome can require a user gesture to start the initial model download, which a
    // service worker doesn't have. The options page has a button that does have one.
    const needsGesture = error.name === 'NotAllowedError' || /user (gesture|activation)/i.test(error.message);
    const message = needsGesture
      ? 'Chrome needs permission to download Gemini Nano first. Open this extension\'s options page and click "Download model".'
      : `Could not start Chrome built-in AI: ${error.message}`;
    throw new AiProviderError({ provider: 'chrome-ai', message, cause: error, unavailable: true });
  }
}

/**
 * Marks a batch result that parsed successfully but contains no groups.
 * organizeTabs() rejects empty provider results in general, so this lets a valid empty
 * on-device response fall through to the remaining-tabs-to-Misc path instead.
 */
const VALID_EMPTY_GROUPS = Symbol('validEmptyGroups');

/** Merge per-batch group lists into one, combining groups that share a name. */
function mergeGroupBatches(batches, normalizeName = name => name.trim()) {
  const merged = new Map();
  for (const groups of batches) {
    for (const group of groups) {
      const name = normalizeName(group.groupName || '');
      if (!name) continue;
      const key = name.toLowerCase();
      const existing = merged.get(key);
      const indices = (group.tabIndices || []).filter(idx => Number.isInteger(idx));
      if (existing) {
        existing.tabIndices.push(...indices);
      } else {
        merged.set(key, { groupName: name, tabIndices: [...indices] });
      }
    }
  }
  // Keep catch-all assignments behind topic groups, even if only a later
  // batch introduces a topic that also appears in Misc.
  const misc = merged.get('misc');
  merged.delete('misc');
  const groups = misc ? [...merged.values(), misc] : [...merged.values()];
  if (groups.length === 0) Object.defineProperty(groups, VALID_EMPTY_GROUPS, { value: true });
  return groups;
}

function offsetGroupIndices(groups, start, size) {
  return groups.map(group => ({
    groupName: group.groupName,
    tabIndices: group.tabIndices
      .filter(idx => Number.isInteger(idx) && idx >= 1 && idx <= size)
      .map(idx => idx + start)
  })).filter(group => group.tabIndices.length > 0);
}

/**
 * Parse a batch response. A constrained model can return an
 * empty array or groups without usable indices; the shared parser rejects the whole
 * response in those cases, so keep the valid groups and drop only the empty ones.
 */
function parseBatchAiGroupsResponse(content, { salvageMalformedGroups = false } = {}) {
  const text = (content || '').trim();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (_) {
    return parseAiGroupsResponse(text);
  }
  if (!Array.isArray(parsed)) return parseAiGroupsResponse(text);
  // A group without a tabIndices array is malformed, not an empty group: only an
  // explicit [] may feed the valid-empty path, so a broken response can still fail
  // over to another provider instead of silently sending every tab to Misc.
  if (!parsed.every(group =>
    group &&
    typeof group === 'object' &&
    typeof group.groupName === 'string' &&
    group.groupName.trim() &&
    Array.isArray(group.tabIndices)
  )) {
    return salvageMalformedGroups ? parseAiGroupsResponse(text) : null;
  }
  const groups = normalizeAiGroupsArray(parsed);
  if (salvageMalformedGroups && groups.length === 0 && parsed.some(group => group.tabIndices.length > 0)) {
    return null;
  }
  return groups;
}

/**
 * Categorize tabs with Chrome's on-device model. Nothing leaves the machine.
 * Tabs are batched to fit the small context window; batch results are merged by group name.
 */
async function callChromeAI(tabs, customInstructions, existingGroups = null, minGroupSize = 1) {
  await ensureChromeAiReady();

  const batches = [];
  for (let start = 0; start < tabs.length; start += CHROME_AI_TABS_PER_BATCH) {
    batches.push({ start, tabs: tabs.slice(start, start + CHROME_AI_TABS_PER_BATCH) });
  }

  const results = [];
  for (const batch of batches) {
    const prompt = buildOrganizePrompt(batch.tabs, customInstructions, existingGroups, minGroupSize);

    const session = await createChromeAiSession();
    let content;
    try {
      content = await session.prompt(prompt, { responseConstraint: TAB_GROUPS_SCHEMA });
    } catch (error) {
      throw new Error(`Chrome built-in AI failed: ${error.message}`);
    } finally {
      session.destroy();
    }

    const groups = parseBatchAiGroupsResponse(content);
    if (!groups) {
      console.warn('[Smart Tab Organiser] Chrome AI: invalid format. Content preview:', (content || '').slice(0, 200));
      throw new Error('Invalid response format from Chrome built-in AI');
    }

    // Shift batch-local indices back to global 1-based tab indices.
    results.push(offsetGroupIndices(groups, batch.start, batch.tabs.length));
  }

  return mergeGroupBatches(results);
}
// Organize tabs using AI
function tabTitleForSort(tab) {
  return (tab.title || '').trim() || 'Untitled';
}

/** Reorder tabs inside each group A–Z by page title (skips managed groups and groups holding excluded tabs). */
async function sortTabsWithinGroupsByTitle(windowId, alwaysPreservedGroupNames, excludedTabIds = null) {
  const groups = await chrome.tabGroups.query({ windowId });
  const reservedKeys = new Set([...alwaysPreservedGroupNames].map(groupTitleKey));
  for (const group of groups) {
    const name = (group.title || '').trim().toUpperCase();
    if (alwaysPreservedGroupNames.has(name) || reservedKeys.has(groupTitleKey(group.title))) continue;

    const tabs = await chrome.tabs.query({ groupId: group.id });
    if (tabs.length <= 1) continue;
    if (tabs.some((t) => isInSplitView(t))) continue;
    // Excluded tabs must never move, so their group keeps its current order.
    if (excludedTabIds && tabs.some((t) => excludedTabIds.has(t.id))) continue;

    const sorted = [...tabs].sort((a, b) =>
      tabTitleForSort(a).localeCompare(tabTitleForSort(b), undefined, { sensitivity: 'base', numeric: true })
    );
    const anchorIndex = Math.min(...tabs.map((t) => t.index));
    for (let i = 0; i < sorted.length; i++) {
      await chrome.tabs.move(sorted[i].id, { index: anchorIndex + i });
    }
  }
}

/**
 * Remove URL components that usually contain tracking values, tokens, or private state.
 * A fragment that only routes inside a web app (Databricks `#notebook/42`) is kept because it
 * identifies the page. Key-value fragments such as `#access_token=...&state=...` are dropped.
 */
function sanitizeUrlForAi(rawUrl) {
  try {
    const url = new URL(rawUrl);
    url.username = '';
    url.password = '';
    url.search = '';
    if (/[=&]/.test(url.hash) || url.hash.length > 200) url.hash = '';
    return url.toString();
  } catch {
    return '';
  }
}

function sanitizeTabsForAi(tabs) {
  return tabs.map(tab => ({
    ...tab,
    url: sanitizeUrlForAi(tab.url || '')
  }));
}

/** Dispatch to the right provider-specific call. Wraps non-AiProviderError throws so we always get structured errors. */
async function callProvider(provider, settings, tabs, instructions, existingGroupsForAI, minTabs) {
  try {
    const promptTabs = sanitizeTabsForAi(tabs);
    if (provider === 'openai') {
      const key = settings.openaiKey?.trim();
      if (!key) throw new AiProviderError({ provider, message: 'OpenAI API key not configured' });
      const model = globalThis.resolveStoredModel('openai', settings.openaiModel);
      return await callOpenAI(key, model, promptTabs, instructions, existingGroupsForAI, minTabs);
    }
    if (provider === 'claude') {
      const key = settings.claudeKey?.trim();
      if (!key) throw new AiProviderError({ provider, message: 'Claude API key not configured' });
      const model = globalThis.resolveStoredModel('claude', settings.claudeModel);
      return await callClaude(key, model, promptTabs, instructions, existingGroupsForAI, minTabs);
    }
    if (provider === 'gemini') {
      const key = settings.geminiKey?.trim();
      if (!key) throw new AiProviderError({ provider, message: 'Gemini API key not configured' });
      const model = globalThis.resolveStoredModel('gemini', settings.geminiModel);
      return await callGemini(key, model, promptTabs, instructions, existingGroupsForAI, minTabs);
    }
    if (provider === 'chrome-ai') {
      // On-device: no key, nothing leaves the machine.
      return await callChromeAI(promptTabs, instructions, existingGroupsForAI, minTabs);
    }
    if (provider === 'local') {
      const { baseUrl, model } = globalThis.resolveLocalModelSettings(settings, isFirefox);
      if (!model) throw new AiProviderError({ provider, message: 'No local model name configured' });
      return await callLocalModel(baseUrl, model, promptTabs, instructions, existingGroupsForAI, minTabs);
    }
    if (provider === 'custom-openai') {
      const baseUrl = settings.customOpenaiBaseUrl?.trim();
      if (!baseUrl) throw new AiProviderError({ provider, message: 'No OpenAI-compatible base URL configured' });
      const model = settings.customOpenaiModel?.trim();
      if (!model) throw new AiProviderError({ provider, message: 'No model name configured for the OpenAI-compatible host' });
      const key = settings.customOpenaiKey?.trim();
      return await callCustomOpenAI(baseUrl, key, model, promptTabs, instructions, existingGroupsForAI, minTabs);
    }
    throw new AiProviderError({ provider, message: `Unknown AI provider: ${provider}` });
  } catch (err) {
    if (err instanceof AiProviderError) throw err;
    throw new AiProviderError({ provider, message: err?.message || String(err), cause: err });
  }
}

function providerHasKey(provider, settings) {
  if (provider === 'openai') return !!settings.openaiKey?.trim();
  if (provider === 'claude') return !!settings.claudeKey?.trim();
  if (provider === 'gemini') return !!settings.geminiKey?.trim();
  if (provider === 'custom-openai') return true; // key is optional
  return false;
}

/**
 * Host access status for the local model server. Loopback is always ready; a
 * server elsewhere on the network needs the permission "Test connection" grants.
 * An address the provider refuses (malformed, public, or shared address space)
 * is 'blocked-host' and stays out of the usable chain, so no tab is touched
 * before the error names the address.
 */
async function localModelHostAccessStatus(baseUrl) {
  if (!isAllowedLocalModelUrl(baseUrl)) return 'blocked-host';
  const parsed = new URL(baseUrl);
  if (globalThis.HostAccess.isStaticallyAllowedUrl(parsed)) return 'ready';
  const granted = await hasOriginPermission(globalThis.HostAccess.originPattern(parsed));
  return granted ? 'ready' : 'missing-host-permission';
}

async function providerConfigurationStatus(provider, settings) {
  if (provider === 'chrome-ai') return 'ready'; // Availability is checked when the provider runs.
  if (provider === 'custom-openai') {
    if (!settings.customOpenaiBaseUrl?.trim()) return 'missing-base-url';
    if (!settings.customOpenaiModel?.trim()) return 'missing-model-name';
    const hostStatus = await customOpenAIHostAccessStatus(settings.customOpenaiBaseUrl);
    return hostStatus.status;
  }
  if (provider === 'local') {
    const { baseUrl, model } = globalThis.resolveLocalModelSettings(settings, isFirefox);
    if (!model) return 'no-model-name';
    return await localModelHostAccessStatus(baseUrl);
  }
  return providerHasKey(provider, settings) ? 'ready' : 'no-key';
}

function providerStatusFixMessage(provider, status) {
  if (provider === 'custom-openai') {
    if (status === 'missing-base-url') return 'Set the OpenAI Compatible base URL in Smart Tab Organiser settings.';
    if (status === 'missing-model-name') return 'Set the OpenAI Compatible model name in Smart Tab Organiser settings.';
    if (status === 'invalid-base-url') return 'Enter a valid OpenAI Compatible base URL in Smart Tab Organiser settings.';
    if (status === 'insecure-http-url') return 'Use HTTPS for remote OpenAI Compatible hosts. ' + globalThis.HostAccess.ALLOWED_HTTP_HOSTS_HINT;
    if (status === 'missing-host-permission') return 'Open Options and click "Fetch models" for this host to grant access.';
  }
  if (provider === 'local') {
    if (status === 'blocked-host') {
      return 'Set the local model server to an address on this computer or your local network, '
        + 'for example "http://localhost:11434". ' + globalThis.HostAccess.ALLOWED_HTTP_HOSTS_HINT;
    }
    if (status === 'missing-host-permission') {
      return 'Open Options and click "Test connection" for the local model server, '
        + 'or start organization from the toolbar, to grant access to that host.';
    }
    return 'Set a model name in Smart Tab Organiser settings (for example, "llama3.1:8b").';
  }
  return 'Add an API key in Smart Tab Organiser settings, or configure another provider as fallback.';
}

// The user's preferred fallback order (Options → Fallback order). Unknown entries are
// dropped and missing providers appended, so old or partial saved values stay valid.
const DEFAULT_FALLBACK_ORDER = ['chrome-ai', 'local', 'openai', 'claude', 'gemini', 'custom-openai'];

function normalizeFallbackOrder(saved) {
  const seen = new Set();
  const order = [];
  for (const p of (Array.isArray(saved) ? saved : [])) {
    if (DEFAULT_FALLBACK_ORDER.includes(p) && !seen.has(p)) {
      seen.add(p);
      order.push(p);
    }
  }
  for (const p of DEFAULT_FALLBACK_ORDER) {
    if (!seen.has(p)) order.push(p);
  }
  return order;
}

/**
 * Walk the user's fallback order and work out, for every provider, whether it would join
 * the chain — and if not, why. The chain itself falls out of the walk: primary first,
 * then each eligible provider in order.
 *
 * Eligibility encodes the privacy boundary of the primary choice:
 * - A cloud primary falls back to other configured cloud providers. It never switches
 *   to a local provider because that can add latency or trigger a model download.
 * - A local primary falls back to the other local provider. The local model server
 *   needs a model name and host access, and Chrome built-in AI joins only after
 *   its model is downloaded.
 * - Cloud providers join a local chain only with the explicit aiAllowCloudFallback opt-in.
 *   Within the eligible set, the user's order wins.
 *
 * Statuses: 'primary' | 'ready' (in the chain) | 'disabled' | 'no-key' |
 * 'not-downloaded' | 'no-model-name' | 'cloud-opt-in-off' | 'not-after-cloud' |
 * 'missing-base-url' | 'missing-model-name' | 'invalid-base-url' |
 * 'insecure-http-url' | 'missing-host-permission'.
 * The options page renders these directly, so the UI can never drift from this logic.
 */
async function describeProviderChain(settings) {
  const primary = preferredAiProvider(settings);
  if (primary === 'domain') {
    return { primary, order: [], chain: [], entries: [], fallbackEnabled: false, localPrimary: false };
  }
  const order = normalizeFallbackOrder(settings.aiFallbackOrder).filter(provider => !isFirefox || provider !== 'chrome-ai');
  const fallbackEnabled = settings.aiFallbackEnabled === true;
  const localPrimary = isLocalProvider(primary);

  // Only probe Nano availability when it could actually join the chain.
  let chromeAiReady = false;
  if (!isFirefox && fallbackEnabled && localPrimary && primary !== 'chrome-ai') {
    const status = await checkChromeAiAvailability();
    chromeAiReady = status.state === 'available';
  }

  const chain = [primary];
  const entries = [];
  for (const p of order) {
    if (p === primary) {
      entries.push({ provider: p, status: 'primary' });
      continue;
    }
    if (!fallbackEnabled) {
      entries.push({ provider: p, status: 'disabled' });
      continue;
    }
    if (localPrimary) {
      if (p === 'local') {
        const configStatus = await providerConfigurationStatus('local', settings);
        if (configStatus !== 'ready') {
          entries.push({ provider: p, status: configStatus });
          continue;
        }
      } else if (p === 'chrome-ai') {
        if (!chromeAiReady) {
          entries.push({ provider: p, status: 'not-downloaded' });
          continue;
        }
      } else {
        if (settings.aiAllowCloudFallback !== true) {
          entries.push({ provider: p, status: 'cloud-opt-in-off' });
          continue;
        }
        const configStatus = await providerConfigurationStatus(p, settings);
        if (configStatus !== 'ready') {
          entries.push({ provider: p, status: configStatus });
          continue;
        }
      }
    } else {
      if (isLocalProvider(p)) {
        entries.push({ provider: p, status: 'not-after-cloud' });
        continue;
      }
      const configStatus = await providerConfigurationStatus(p, settings);
      if (configStatus !== 'ready') {
        entries.push({ provider: p, status: configStatus });
        continue;
      }
    }
    chain.push(p);
    entries.push({ provider: p, status: 'ready' });
  }

  return { primary, order, chain, entries, fallbackEnabled, localPrimary };
}

/** Ordered list of providers to attempt: primary first, then eligible fallbacks in the user's order. */
async function buildProviderChain(settings) {
  return (await describeProviderChain(settings)).chain;
}

async function computeProviderStatuses(providerChain, settings) {
  return Promise.all(
    providerChain.map(async (provider) => ({
      provider,
      status: await providerConfigurationStatus(provider, settings),
    }))
  );
}

function normalizeGroupTitle(title) {
  return (title || '').normalize('NFC').trim().replace(/\s+/g, ' ');
}

function groupTitleKey(title) {
  return normalizeGroupTitle(title).toLowerCase();
}

/** Use the hostname with a leading www. treated as an alias for the bare domain. */
function groupTabsByDomain(tabs) {
  const domains = new Map();
  tabs.forEach((tab, index) => {
    let url;
    try {
      url = new URL(tab.url);
    } catch {
      return;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
    const host = normalizeExcludedHostname(url.hostname);
    const groupName = host.replace(/^www\.(?=.+\.)/, '');
    if (!groupName) return;
    if (!domains.has(groupName)) domains.set(groupName, { groupName, tabIndices: [] });
    domains.get(groupName).tabIndices.push(index + 1);
  });
  return [...domains.values()];
}

function groupPositions(tabs) {
  const positions = new Map();
  for (const tab of tabs) {
    if (tab.groupId < 0) continue;
    positions.set(tab.groupId, Math.min(tab.index, positions.get(tab.groupId) ?? Infinity));
  }
  return positions;
}

function compareGroupPositions(a, b, positions) {
  const left = positions.get(a.id) ?? Number.MAX_SAFE_INTEGER;
  const right = positions.get(b.id) ?? Number.MAX_SAFE_INTEGER;
  return left - right || a.id - b.id;
}

/** Prefer the leftmost group with a given name, regardless of its browser-assigned ID. */
function indexNamedGroups(groups, protectedIds, reservedKeys, positions) {
  const byName = new Map();
  for (const group of [...groups].sort((a, b) => compareGroupPositions(a, b, positions))) {
    const key = groupTitleKey(group.title);
    if (!key || protectedIds.has(group.id) || reservedKeys.has(key)) continue;
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(group);
  }
  return byName;
}

function allocateGroupTitle(name, takenKeys) {
  let title = name.slice(0, 20).trimEnd();
  // The full titles were matched before shortening. A collision here is a different topic.
  if (takenKeys && groupTitleKey(title) !== groupTitleKey(name)) {
    let number = 2;
    while (takenKeys.has(groupTitleKey(title))) {
      const suffix = ` (${number++})`;
      title = name.slice(0, 20 - suffix.length).trimEnd() + suffix;
    }
  }
  takenKeys?.add(groupTitleKey(title));
  return title;
}

function matchedGroupTabs(groups, tabs, titlesById) {
  const assigned = new Set();
  const retained = new Set();
  for (const group of groups) {
    const key = groupTitleKey(group.groupName);
    for (const index of group.tabIndices) {
      const tab = tabs[index - 1];
      if (!tab || assigned.has(tab.id)) continue;
      assigned.add(tab.id);
      if (groupTitleKey(titlesById.get(tab.groupId)) === key) retained.add(tab.id);
    }
  }
  return retained;
}

/** Move whole groups so a duplicate with a tab the extension cannot move stays intact. */
async function mergeDuplicateGroups(windowId, reservedKeys, aiEligibility, aiSnapshots) {
  const [groups, windowTabs] = await Promise.all([
    chrome.tabGroups.query({ windowId }),
    chrome.tabs.query({ windowId }),
  ]);
  const byName = indexNamedGroups(groups, aiEligibility.alwaysPreservedGroupIds, reservedKeys, groupPositions(windowTabs));
  let mergedGroupCount = 0;
  for (const [key, [destination, ...duplicates]] of byName) {
    for (const source of duplicates) {
      const tabs = await chrome.tabs.query({ windowId, groupId: source.id });
      if (tabs.some(tab => !isTabEligibleForAi(tab, aiEligibility))) continue;
      const snapshots = new Map(tabs.map(tab => [tab.id, tab]));
      const tabIds = await filterUnchangedTabIds([...snapshots.keys()], snapshots, windowId, aiEligibility.excludedDomains);
      if (tabIds.length === 0 || tabIds.length !== tabs.length) continue;
      const liveGroups = await chrome.tabGroups.query({ windowId });
      const liveMatches = liveGroups.filter(group => groupTitleKey(group.title) === key);
      if (!liveMatches.some(group => group.id === destination.id) || !liveMatches.some(group => group.id === source.id)) continue;
      await chrome.tabs.group({ groupId: destination.id, tabIds });
      // When merging before AI assignments, account for our own moves in the stale-tab check.
      for (const id of tabIds) {
        const snapshot = aiSnapshots?.get(id);
        if (snapshot?.groupId === source.id) aiSnapshots.set(id, { ...snapshot, groupId: destination.id });
      }
      const remaining = await chrome.tabs.query({ windowId, groupId: source.id });
      if (remaining.length === 0) mergedGroupCount++;
    }
  }
  return mergedGroupCount;
}

function buildPreservedGroupContext(groupFamilies, tabs, minTabs, includeSamples, aiEligibility) {
  const tabsByGroupId = new Map();
  for (const tab of tabs) {
    if (!(tab.groupId >= 0)) continue;
    if (!tabsByGroupId.has(tab.groupId)) tabsByGroupId.set(tab.groupId, []);
    tabsByGroupId.get(tab.groupId).push(tab);
  }

  const preservedIds = new Set(aiEligibility.alwaysPreservedGroupIds);
  const groupsForPrompt = [];
  for (const family of groupFamilies) {
    const members = family.flatMap(group => tabsByGroupId.get(group.id) || []);
    if (members.length <= minTabs) continue;
    family.forEach(group => preservedIds.add(group.id));
    if (includeSamples) {
      groupsForPrompt.push({
        title: family[0].title,
        tabs: members.filter(tab => isTabEligibleForAi(tab, aiEligibility)),
      });
    }
  }
  return { preservedIds, groupsForPrompt };
}

const MAX_PROMPT_GROUP_NAMES = 25;

/**
 * Tell the model about existing groups it has no tab samples for, so it reuses their names instead of
 * inventing near-duplicates. Same-named groups are merged afterwards, so reuse is safe only when
 * the run merges into existing groups or unique names are on.
 */
function withExistingGroupNames(groupsForPrompt, groupFamilies, canReuseNames) {
  if (!canReuseNames) return groupsForPrompt;
  const listed = new Set(groupsForPrompt.map(group => groupTitleKey(group.title)));
  const extra = [];
  for (const family of groupFamilies) {
    const title = normalizeGroupTitle(family[0].title);
    const key = groupTitleKey(title);
    if (!key || listed.has(key)) continue;
    listed.add(key);
    extra.push({ title });
  }
  return [...groupsForPrompt, ...extra].slice(0, MAX_PROMPT_GROUP_NAMES);
}

function buildRefineContext(groupFamilies, tabs) {
  const titlesById = new Map();
  const groupsForPrompt = [];
  for (const family of groupFamilies) {
    const title = (family[0].title || '').trim();
    if (!title) continue;
    family.forEach(group => titlesById.set(group.id, title));
    groupsForPrompt.push({ title });
  }
  return {
    tabsForPrompt: tabs.map(tab => ({ ...tab, currentGroup: titlesById.get(tab.groupId) || '' })),
    groupsForPrompt,
  };
}

/**
 * Apply refine-mode AI assignments tab by tab. Tabs already in their assigned group and
 * tabs the model omitted are left alone. Existing groups are reused by title.
 * AI assignments can collect undersized groups in Misc. Domain assignments keep them separate.
 */
async function applyRefinedGroups({
  groups, tabsForAI, snapshots, windowId, groupTitleById, groupDetailsById, minTabs, excludedDomains, takenKeys,
  protectedIds, reservedKeys, liveGroups, positions, createGroup, domainGrouping
}) {
  const titleKey = takenKeys ? groupTitleKey : title => (title || '').trim().toLowerCase();
  const miscKey = domainGrouping ? null : 'misc';
  const targetByTabId = new Map();
  const targetNames = new Map();
  for (const group of groups) {
    // Existing group names are matched in full.
    const name = (group.groupName || '').trim();
    if (!name || !Array.isArray(group.tabIndices)) continue;
    const key = titleKey(name);
    if (!targetNames.has(key)) targetNames.set(key, name);
    for (const idx of group.tabIndices) {
      const tab = Number.isInteger(idx) ? tabsForAI[idx - 1] : null;
      if (tab && !targetByTabId.has(tab.id)) targetByTabId.set(tab.id, key);
    }
  }

  const existingGroupIdByName = new Map();
  const existingGroupDetailsByName = new Map();
  for (const [id, title] of groupTitleById) {
    const key = titleKey(title);
    if (title && !existingGroupIdByName.has(key)) {
      existingGroupIdByName.set(key, id);
      existingGroupDetailsByName.set(key, groupDetailsById?.get(id) || {title, color: 'grey'});
    }
  }
  if (takenKeys) {
    for (const [key, [group]] of indexNamedGroups(liveGroups, protectedIds, reservedKeys, positions)) {
      existingGroupIdByName.set(key, group.id);
      existingGroupDetailsByName.set(key, group);
    }
  }

  const movesByTarget = new Map();
  for (const tab of tabsForAI) {
    const target = targetByTabId.get(tab.id);
    if (!target) continue;
    const current = titleKey(groupTitleById.get(tab.groupId));
    if (target === current) continue;
    if (!movesByTarget.has(target)) movesByTarget.set(target, []);
    movesByTarget.get(target).push(tab.id);
  }

  // Drop stale tabs before applying the minimum-size rule, so a group is judged by the
  // tabs that will actually move rather than by the assignment the model proposed.
  const threshold = Math.max(1, minTabs);
  const miscTabIds = [...(movesByTarget.get(miscKey) || [])];
  movesByTarget.delete(miscKey);
  for (const [target, tabIds] of [...movesByTarget]) {
    const liveTabIds = await filterUnchangedTabIds(tabIds, snapshots, windowId, excludedDomains);
    if (liveTabIds.length === 0) {
      movesByTarget.delete(target);
      continue;
    }
    if (!existingGroupIdByName.has(target) && liveTabIds.length <= threshold) {
      if (miscKey) miscTabIds.push(...liveTabIds);
      movesByTarget.delete(target);
      continue;
    }
    movesByTarget.set(target, liveTabIds);
  }
  if (miscKey) movesByTarget.set(miscKey, miscTabIds);

  const usedColors = new Set(liveGroups.map(group => group.color).filter(Boolean));
  let movedCount = 0;
  let createdGroupCount = 0;
  for (const [target, tabIds] of movesByTarget) {
    if (reservedKeys.has(target)) continue;
    // Re-check: a tab can still navigate or change group while the earlier moves run.
    const liveTabIds = await filterUnchangedTabIds(tabIds, snapshots, windowId, excludedDomains);
    if (liveTabIds.length === 0) continue;
    let existingGroupId = existingGroupIdByName.get(target);
    // Moving the last tab out of a group can make Chrome delete that group. Resolve the
    // destination against live groups so cyclic moves do not use a stale cached ID.
    if (existingGroupId !== undefined) {
      const liveGroups = await chrome.tabGroups.query({ windowId });
      const liveGroup = liveGroups
        .filter(group => !protectedIds.has(group.id) && titleKey(group.title) === target)
        .sort((a, b) => compareGroupPositions(a, b, positions))[0];
      if (liveGroup) {
        existingGroupId = liveGroup.id;
        existingGroupIdByName.set(target, liveGroup.id);
      } else {
        if (target === miscKey && liveTabIds.length < 2) continue;
        if (domainGrouping && liveTabIds.length <= threshold) continue;
        // Recreate an emptied original group with its original title and colour.
        const details = existingGroupDetailsByName.get(target) || {title: target, color: 'grey'};
        const recreatedId = await createGroup(liveTabIds, {
          title: details.title,
          color: details.color || 'grey'
        });
        if (recreatedId === null) continue;
        existingGroupIdByName.set(target, recreatedId);
        movedCount += liveTabIds.length;
        continue;
      }
    }
    // A tab can drop out between the two checks, so reapply the new-group threshold here.
    if (existingGroupId === undefined && target === miscKey && liveTabIds.length < 2) continue;
    if (existingGroupId === undefined && target !== miscKey && liveTabIds.length <= threshold) {
      if (miscKey) miscTabIds.push(...liveTabIds);
      continue;
    }
    if (existingGroupId !== undefined) {
      await chrome.tabs.group({ groupId: existingGroupId, tabIds: liveTabIds });
    } else {
      let color = 'grey';
      if (target !== miscKey) {
        const available = CHROME_TAB_GROUP_COLORS.filter(c => !usedColors.has(c));
        color = available.length > 0
          ? available[0]
          : CHROME_TAB_GROUP_COLORS[createdGroupCount % CHROME_TAB_GROUP_COLORS.length];
      }
      const name = target === miscKey ? 'Misc' : targetNames.get(target);
      const title = domainGrouping ? name : allocateGroupTitle(name, takenKeys);
      const groupId = await createGroup(liveTabIds, { title, color });
      if (groupId === null) continue;
      usedColors.add(color);
      existingGroupIdByName.set(target, groupId);
      createdGroupCount++;
    }
    movedCount += liveTabIds.length;
  }
  return { movedCount, createdGroupCount };
}

function routeReservedAssignments(groups, reservedKeys) {
  const allowed = [];
  const leftover = [];
  for (const group of groups) {
    if (reservedKeys.has(groupTitleKey(group.groupName))) leftover.push(...group.tabIndices);
    else allowed.push(group);
  }
  if (leftover.length) allowed.push({ groupName: 'Misc', tabIndices: leftover });
  return allowed;
}

async function applyOrganizedGroups({
  groups, tabsForAI, snapshots, windowId, minTabs, excludedDomains, takenKeys,
  liveGroups, protectedIds, reservedKeys, groupTitleById, mergeIntoExisting, preservedIds, positions, createGroup, domainGrouping
}) {
  const retainedTabIds = takenKeys ? matchedGroupTabs(groups, tabsForAI, groupTitleById) : null;
  await ungroupReorganizableTabs(snapshots, windowId, excludedDomains, retainedTabIds);
  const remainingGroups = await chrome.tabGroups.query({ windowId });
  const destinationGroups = takenKeys
    ? remainingGroups
    : remainingGroups.filter(group => mergeIntoExisting && preservedIds.has(group.id));
  const destinations = indexNamedGroups(destinationGroups, protectedIds, reservedKeys, positions);
  const usedColors = new Set(liveGroups.map(group => group.color).filter(Boolean));
  const usedTabIds = new Set();
  const miscTabIds = [];
  let groupedCount = 0;
  let groupCount = 0;

  for (const group of groups) {
    const key = groupTitleKey(group.groupName);
    const tabIds = [...new Set(group.tabIndices.map(index => tabsForAI[index - 1]?.id))]
      .filter(id => id !== undefined && !usedTabIds.has(id));
    const liveTabIds = await filterUnchangedTabIds(tabIds, snapshots, windowId, excludedDomains);
    if (liveTabIds.length === 0) continue;
    liveTabIds.forEach(id => usedTabIds.add(id));
    const destination = destinations.get(key)?.[0];
    if ((!domainGrouping && key === 'misc') || (!destination && liveTabIds.length <= Math.max(1, minTabs))) {
      if (!domainGrouping) miscTabIds.push(...liveTabIds);
    } else if (destination) {
      groupedCount += await addTabsToExistingGroup(destination.id, liveTabIds, snapshots);
    } else {
      const title = domainGrouping ? group.groupName.trim() : allocateGroupTitle(group.groupName.trim(), takenKeys);
      const color = CHROME_TAB_GROUP_COLORS.find(value => !usedColors.has(value))
        || CHROME_TAB_GROUP_COLORS[groupCount % CHROME_TAB_GROUP_COLORS.length];
      if (await createGroup(liveTabIds, { title, color }) === null) continue;
      usedColors.add(color);
      groupedCount += liveTabIds.length;
      groupCount++;
    }
  }

  if (domainGrouping) return { groupedCount, groupCount };

  for (const tab of tabsForAI) {
    if (tab.groupId < 0 && !usedTabIds.has(tab.id)) miscTabIds.push(tab.id);
  }
  const misc = reservedKeys.has('misc') ? [] : await filterUnchangedTabIds(miscTabIds, snapshots, windowId, excludedDomains);
  const existingMisc = destinations.get('misc')?.[0];
  if (existingMisc) {
    groupedCount += await addTabsToExistingGroup(existingMisc.id, misc, snapshots);
  } else if (misc.length >= 2 && await createGroup(misc, { title: 'Misc', color: 'grey' }) !== null) {
    groupedCount += misc.length;
    groupCount++;
  }
  return { groupedCount, groupCount };
}

async function addTabsToExistingGroup(groupId, tabIds, snapshots) {
  const newTabIds = tabIds.filter(id => snapshots.get(id).groupId !== groupId);
  if (newTabIds.length > 0) await chrome.tabs.group({ groupId, tabIds: newTabIds });
  return newTabIds.length;
}

async function createTabGroup(windowId, tabIds, details) {
  const id = await chrome.tabs.group({ tabIds, createProperties: { windowId } });
  await chrome.tabGroups.update(id, details);
  return id;
}

async function organizeTabs(
  preserveGroups,
  mergeIntoExisting,
  customInstructions,
  preserveGroupsMinTabs = 1,
  windowId,
  additionalPreservedTabIds = [],
  { refineOnce = false } = {}
) {
  try {
    const minTabs = parseMinTabs(preserveGroupsMinTabs);

    // Get AI settings
    const settings = await chrome.storage.local.get([
      'openaiKey', 'claudeKey', 'geminiKey', 'aiProvider', 'aiFallbackEnabled', 'aiAllowCloudFallback',
      'aiFallbackOrder', 'openaiModel', 'claudeModel', 'geminiModel', 'customInstructionsOptions',
      'localBaseUrl', 'localModel', 'customOpenaiBaseUrl', 'customOpenaiKey', 'customOpenaiModel',
      'closedIssueGroupEnabled', 'githubLabelGroupsEnabled',
      'githubLabelGroupNames', 'githubManagedLabelGroupNamesByWindow',
      'excludedDomains', 'refineExistingGroups', 'uniqueGroupNames', 'limitGroupsPerWindow', 'maxGroupsPerWindow',
      'domainFallbackEnabled'
    ]);
    const excludedDomains = parseExcludedDomains(settings.excludedDomains);
    const refine = refineOnce || settings.refineExistingGroups === true;
    const mergeDuplicateNames = settings.uniqueGroupNames !== false;
    const maxGroups = getWindowGroupLimit(settings);

    // Use custom instructions from the action, or fall back to the saved settings.
    let instructions = customInstructions || settings.customInstructionsOptions || '';
    const managedIssueGroupNames = [];
    if (settings.closedIssueGroupEnabled === true) managedIssueGroupNames.push(CLOSED_GROUP_TITLE);
    if (settings.githubLabelGroupsEnabled === true) {
      managedIssueGroupNames.push(...normalizeGitHubLabelGroupNames(settings.githubLabelGroupNames));
    }
    if (managedIssueGroupNames.length > 0) {
      const managedGroupInstruction = `These groups are managed by the extension: ${managedIssueGroupNames.map(name => JSON.stringify(name)).join(', ')}. Do not assign other tabs to them.`;
      instructions = [instructions, managedGroupInstruction].filter(Boolean).join('\n');
    }

    // Resolve URLs for suspended tabs (e.g. Arc) before filtering
    const currentWindowId = await resolveTargetWindowId(windowId);
    const windowTabs = await getAllTabsWithUrls(currentWindowId);
    const tabs = windowTabs.filter(isOrganizableHttpTab);
    // Tabs on excluded domains are never ungrouped, sent to AI, or regrouped. Every check reads
    // live tab state, so a tab that navigates mid-run is caught too.
    const additionalPreservedTabIdSet = new Set(
      (Array.isArray(additionalPreservedTabIds) ? additionalPreservedTabIds : [])
        .filter(Number.isInteger)
    );

    // Never change extension-managed groups, regardless of the preservation setting.
    // Preserve a full group when it contains a tab whose GitHub details could not be read.
    // Pinned tabs (Chrome-native) are excluded separately via tab.pinned.
    const allGroups = await chrome.tabGroups.query({ windowId: currentWindowId });
    const alwaysPreservedGroupNames = getAlwaysPreservedGroupNames(settings, currentWindowId);
    const additionalPreservedGroupIds = new Set(
      windowTabs
        .filter(tab => additionalPreservedTabIdSet.has(tab.id) && Number.isInteger(tab.groupId) && tab.groupId >= 0)
        .map(tab => tab.groupId)
    );
    for (const group of allGroups) {
      if (additionalPreservedGroupIds.has(group.id) && group.title?.trim()) {
        alwaysPreservedGroupNames.add(group.title.trim().toUpperCase());
      }
    }
    const reservedKeys = new Set([...alwaysPreservedGroupNames].map(groupTitleKey));
    const alwaysPreservedGroupIds = new Set([
      ...allGroups
        .filter(group => reservedKeys.has(groupTitleKey(group.title))
          || alwaysPreservedGroupNames.has((group.title || '').trim().toUpperCase()))
        .map(g => g.id),
      ...additionalPreservedGroupIds,
    ]);
    const userGroups = allGroups.filter(group => !alwaysPreservedGroupIds.has(group.id));
    const positions = groupPositions(windowTabs);
    const groupFamilies = mergeDuplicateNames ? [
      ...indexNamedGroups(userGroups, alwaysPreservedGroupIds, reservedKeys, positions).values(),
      ...userGroups.filter(group => !groupTitleKey(group.title)).map(group => [group]),
    ] : userGroups.map(group => [group]);
    const aiEligibility = {
      excludedDomains,
      additionalPreservedTabIdSet,
      alwaysPreservedGroupIds,
    };
    const mergeMatchingGroups = snapshots => mergeDuplicateNames
      ? mergeDuplicateGroups(currentWindowId, reservedKeys, aiEligibility, snapshots)
      : 0;
    const preserved = preserveGroups && !refine
      ? buildPreservedGroupContext(groupFamilies, windowTabs, minTabs, mergeIntoExisting, aiEligibility)
      : { preservedIds: alwaysPreservedGroupIds, groupsForPrompt: [] };

    const groupTitleById = new Map(userGroups.map(group => [group.id, (group.title || '').trim()]));
    const groupDetailsById = new Map(userGroups.map(group => [group.id, {
      title: (group.title || '').trim(),
      color: group.color,
    }]));

    const tabsForAI = tabs.filter(tab =>
      isTabEligibleForAi(tab, aiEligibility)
      && (refine ? tab.groupId < 0 || groupTitleById.get(tab.groupId) : !preserved.preservedIds.has(tab.groupId))
    );
    const tabsForAISnapshots = new Map(tabsForAI.map(tab => [tab.id, tab]));

    if (tabsForAI.length === 0) {
      const mergedGroupCount = await mergeMatchingGroups();
      if (mergedGroupCount > 0) return { success: true, groupedCount: 0, groupCount: 0, mergedGroupCount };
    }

    // Host access is checked here. User-gesture handlers own permission requests.
    const providerChain = await buildProviderChain(settings);
    const providerStatuses = await computeProviderStatuses(providerChain, settings);
    const primary = preferredAiProvider(settings);
    const domainPrimary = primary === 'domain';
    const allowDomainFallback = settings.domainFallbackEnabled !== false;
    const usableChain = providerStatuses.filter(entry => entry.status === 'ready').map(entry => entry.provider);
    if (!domainPrimary && !allowDomainFallback && usableChain.length === 0) {
      const status = providerStatuses.find(entry => entry.provider === primary)?.status || 'no-key';
      return { success: false, error: `${providerLabel(primary)} is not configured. ${providerStatusFixMessage(primary, status)}` };
    }

    if (tabsForAI.length === 0) {
      if (tabs.length === 0) {
        return { success: false, error: 'No valid tabs to organize (only http/https pages can be grouped)' };
      }
      const hint = (preserveGroups || mergeIntoExisting) && !refine
        ? ' All organizable tabs are already in preserved groups — disable "Preserve existing groups" or ungroup some tabs first.'
        : '';
      return {
        success: false,
        error: `No tabs to organize.${hint}`
      };
    }

    let groups = null;
    let providerUsed = null;
    const failures = [];
    const { tabsForPrompt, groupsForPrompt } = refine
      ? buildRefineContext(groupFamilies, tabsForAI)
      : {
        tabsForPrompt: tabsForAI,
        groupsForPrompt: withExistingGroupNames(
          preserved.groupsForPrompt, groupFamilies, mergeIntoExisting || mergeDuplicateNames
        ),
      };

    for (const provider of usableChain) {
      try {
        const result = await callProvider(provider, settings, tabsForPrompt, instructions, groupsForPrompt, minTabs);
        if (!Array.isArray(result) || (result.length === 0 && result[VALID_EMPTY_GROUPS] !== true)) {
          throw new AiProviderError({ provider, message: `Invalid response from ${providerLabel(provider)}: expected array of groups` });
        }
        groups = result;
        providerUsed = provider;
        break;
      } catch (err) {
        const aiErr = err instanceof AiProviderError
          ? err
          : new AiProviderError({ provider, message: err?.message || String(err), cause: err });
        const classification = classifyAiError(aiErr);
        console.warn(`[Smart Tab Organiser] Provider ${provider} failed:`, classification.summary, aiErr);
        failures.push({ provider, classification, raw: aiErr.message });
      }
    }

    const domainFallback = !domainPrimary && !groups && allowDomainFallback
      && failures.every(failure => AI_AVAILABILITY_FAILURES.has(failure.classification.type));
    const domainGrouping = domainPrimary || domainFallback;
    if (domainGrouping) {
      groups = domainFallback ? globalThis.groupTabsBySite(tabsForAI) : groupTabsByDomain(tabsForAI);
      providerUsed = 'domain';
    }

    if (!groups) {
      return {
        success: false,
        error: buildMultiProviderErrorMessage(failures),
        failures: failures.map((f) => ({
          provider: f.provider,
          providerLabel: providerLabel(f.provider),
          type: f.classification.type,
          summary: f.classification.summary,
          detail: f.classification.detail,
          hint: f.classification.hint,
        })),
      };
    }

    const fallbackInfo = failures.length > 0
      ? {
        providerUsed,
        primaryFailed: failures[0].provider,
        primaryFailedLabel: providerLabel(failures[0].provider),
        primaryFailedSummary: failures[0].classification.summary,
        attempts: failures.length + 1,
      }
      : null;

    const mergedBeforeAssignments = maxGroups === null ? 0 : await mergeMatchingGroups(tabsForAISnapshots);
    const liveGroups = await chrome.tabGroups.query({ windowId: currentWindowId });
    groups = domainGrouping
      ? groups.filter(group => !reservedKeys.has(groupTitleKey(group.groupName)))
      : routeReservedAssignments(groups, reservedKeys);
    if (mergeDuplicateNames) groups = mergeGroupBatches([groups], normalizeGroupTitle);
    const takenKeys = mergeDuplicateNames ? new Set([
      ...reservedKeys, 'misc',
      ...liveGroups.map(group => groupTitleKey(group.title)),
      ...groups.map(group => groupTitleKey(group.groupName)),
    ]) : null;

    let groupLimitReached = null;
    const createGroup = async (tabIds, details) => {
      if (maxGroups !== null) {
        const groupsInWindow = await chrome.tabGroups.query({ windowId: currentWindowId });
        if (groupsInWindow.length >= maxGroups) {
          groupLimitReached = maxGroups;
          return null;
        }
        const unchanged = await filterUnchangedTabIds(tabIds, tabsForAISnapshots, currentWindowId, excludedDomains);
        if (unchanged.length !== tabIds.length) return null;
      }
      return createTabGroup(currentWindowId, tabIds, details);
    };
    const assignments = {
      groups, tabsForAI, snapshots: tabsForAISnapshots, windowId: currentWindowId, minTabs,
      excludedDomains, takenKeys, liveGroups, protectedIds: alwaysPreservedGroupIds, reservedKeys, positions, createGroup,
      domainGrouping
    };
    const result = refine
      ? await applyRefinedGroups({ ...assignments, groupTitleById, groupDetailsById })
      : await applyOrganizedGroups({ ...assignments, groupTitleById, mergeIntoExisting, preservedIds: preserved.preservedIds });

    const mergedGroupCount = maxGroups === null ? await mergeMatchingGroups() : mergedBeforeAssignments;
    const sortSettings = await chrome.storage.local.get(['sortTabsWithinGroupsByTitle']);
    if (sortSettings.sortTabsWithinGroupsByTitle === true) {
      const liveExcludedTabIds = await collectExcludedTabIds(currentWindowId, excludedDomains);
      await sortTabsWithinGroupsByTitle(currentWindowId, alwaysPreservedGroupNames, liveExcludedTabIds);
    }

    return {
      success: true,
      ...(refine ? {
        groupedCount: result.movedCount,
        groupCount: result.createdGroupCount,
        movedCount: result.movedCount,
        refined: true,
      } : result),
      mergedGroupCount,
      groupLimitReached,
      domainFallback,
      providerUsed,
      providerUsedLabel: providerUsed ? providerLabel(providerUsed) : null,
      fallbackInfo
    };
  } catch (error) {
    console.error('Error organizing tabs:', error);
    const msg = error.message || String(error);
    if (msg.includes('No tab with id')) {
      return {
        success: false,
        error: 'One or more tabs were closed during organization. Please try again.'
      };
    }
    if (msg.includes('Tabs cannot be edited')) {
      return {
        success: false,
        error: 'Please try again in a moment. Release any tab you\'re dragging and don\'t move tabs while the extension is running.'
      };
    }
    return {
      success: false,
      error: msg
    };
  }
}

// Ungroup all tabs (always skips extension-managed groups; pinned tabs are unaffected)
async function ungroupTabs() {
  try {
    const tabs = await chrome.tabs.query({ currentWindow: true });
    if (tabs.length === 0) {
      return {
        success: false,
        error: 'No tabs found'
      };
    }

    // Get all groups in the current window; never ungroup enabled extension-managed groups.
    const groups = await chrome.tabGroups.query({ windowId: tabs[0].windowId });
    const managedGroupSettings = await chrome.storage.local.get([
      'closedIssueGroupEnabled', 'githubLabelGroupsEnabled',
      'githubLabelGroupNames', 'githubManagedLabelGroupNamesByWindow'
    ]);
    const alwaysPreservedGroupNames = getAlwaysPreservedGroupNames(managedGroupSettings, tabs[0].windowId);
    const alwaysPreservedIds = new Set(
      groups
        .filter(g => alwaysPreservedGroupNames.has((g.title || '').trim().toUpperCase()))
        .map(g => g.id)
    );

    let ungroupedCount = 0;
    for (const group of groups) {
      if (alwaysPreservedIds.has(group.id)) continue;
      const groupTabs = await chrome.tabs.query({ groupId: group.id });
      if (groupTabs.length > 0) {
        await chrome.tabs.ungroup(groupTabs.map(t => t.id));
        ungroupedCount += groupTabs.length;
      }
    }

    return {
      success: true,
      ungroupedCount
    };
  } catch (error) {
    console.error('Error ungrouping tabs:', error);
    return {
      success: false,
      error: error.message
    };
  }
}

// Handle messages from extension pages.
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'reloadAllTabs') {
    reloadAllTabs(request.windowId)
      .then(result => sendResponse(result))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true; // Keep the message channel open for async response
  }
  
  if (request.action === 'updateBadge') {
    updateBadge().then(() => sendResponse({ success: true }));
    return true; // Keep the message channel open for async response
  }
  
  if (request.action === 'getDuplicateCount') {
    countDuplicates()
      .then(count => sendResponse({ success: true, count }))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true; // Keep the message channel open for async response
  }
  
  if (request.action === 'organizeTabs') {
    (async () => {
      // Check for concurrent organization
      if (isOrganizing) {
        return { success: false, error: 'Organization already in progress' };
      }
      isOrganizing = true;

      try {
        const targetWindowId = await resolveTargetWindowId(request.windowId ?? sender?.tab?.windowId);
        const githubPrSync = await syncEnabledReviewAndIssueGroups(targetWindowId, {
          includePr: true,
          includeIssues: false,
        }).catch(() => ({ stopRemainingSyncs: false }));
        const dedupeSettings = await chrome.storage.local.get([
          'ignoreQuery', 'ignoreHash', 'reloadTabs', 'preserveGroupsMinTabs'
        ]);
        const dedupeResult = await closeDuplicates(
          dedupeSettings.ignoreQuery !== false,
          dedupeSettings.ignoreHash !== false,
          dedupeSettings.reloadTabs === true,
          targetWindowId
        );
        if (!dedupeResult.success) return dedupeResult;
        const githubIssueSync = await syncEnabledReviewAndIssueGroups(targetWindowId, {
          includePr: false,
          includeIssues: true,
          blockedByEarlierSync: githubPrSync.stopRemainingSyncs,
        }).catch(() => ({ preservedTabIds: [] }));

        // A caller can omit preserveGroupsMinTabs. Use the saved value instead of 1.
        const minTabsRaw = request.preserveGroupsMinTabs ?? dedupeSettings.preserveGroupsMinTabs;
        const result = await organizeTabs(
          request.preserveGroups,
          request.mergeIntoExisting || false,
          request.customInstructions,
          parseMinTabs(minTabsRaw),
          targetWindowId,
          githubIssueSync.preservedTabIds,
          { refineOnce: request.refineOnce === true }
        );
        await reconcileManagedTabGroupsSafely(targetWindowId);
        return result;
      } finally {
        isOrganizing = false;
        // Refresh badge after organization completes (P3 issue #5)
        updateBadge();
        // Check for pending auto-organize runs
        for (const [windowId, isPending] of autoOrganizePending) {
          if (isPending) {
            autoOrganizePending.delete(windowId);
            scheduleAutoOrganize(windowId);
          }
        }
      }
    })()
      .then(result => sendResponse(result))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true; // Keep the message channel open for async response
  }
  
  if (request.action === 'ungroupTabs') {
    ungroupTabs()
      .then(result => sendResponse(result))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true; // Keep the message channel open for async response
  }
  
  if (request.action === 'dedupeAndTidyPinned') {
    (async () => {
      const targetWindowId = await resolveTargetWindowId(request.windowId);
      const githubPrSync = await syncEnabledReviewAndIssueGroups(targetWindowId, {
        includePr: true,
        includeIssues: false,
      }).catch(() => ({ stopRemainingSyncs: false }));
      const settings = await chrome.storage.local.get(['ignoreQuery', 'ignoreHash', 'reloadTabs']);
      const ignoreQuery = settings.ignoreQuery !== false;
      const ignoreHash = settings.ignoreHash !== false;
      const reloadTabs = settings.reloadTabs === true;
      const dedupeResult = await closeDuplicates(ignoreQuery, ignoreHash, reloadTabs, targetWindowId);
      if (!dedupeResult.success) return dedupeResult;
      const result = await dedupeAndTidyPinned(ignoreQuery, ignoreHash, targetWindowId);
      await syncEnabledReviewAndIssueGroups(targetWindowId, {
        includePr: false,
        includeIssues: true,
        blockedByEarlierSync: githubPrSync.stopRemainingSyncs,
      }).catch(() => {});
      await reconcileManagedTabGroupsSafely(targetWindowId);
      return result;
    })()
      .then(result => sendResponse(result))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (request.action === 'syncPrTabGroup') {
    syncPrTabGroup(request.windowId)
      .then(result => sendResponse(result))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (request.action === 'testReviewConnection') {
    testReviewConnection(request.provider)
      .then(result => sendResponse(result))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (request.action === 'syncClosedIssueTabGroup') {
    syncClosedIssueTabGroup(request.windowId)
      .then(result => sendResponse(result))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (request.action === 'syncGitHubLabelTabGroups') {
    dedupeAndSyncGitHubLabelTabGroups(request.windowId)
      .then(result => sendResponse(result))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  // Checked from the options page so the result reflects the service worker,
  // which is where tab organisation actually runs.
  if (request.action === 'checkChromeAI') {
    checkChromeAiAvailability()
      .then(status => sendResponse({ success: true, ...status }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (request.action === 'listLocalModels') {
    listLocalModels(request.baseUrl)
      .then(result => sendResponse({ success: true, ...result }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (request.action === 'testCustomOpenAI') {
    listCustomOpenAIModels(request.baseUrl, request.apiKey || '', { requestPermission: true })
      .then(result => sendResponse({ success: true, ...result }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  // The options page renders the fallback order and hint from this, so what the user
  // sees is exactly the chain organizeTabs would run — one source of truth.
  if (request.action === 'describeProviderChain') {
    (async () => {
      const settings = await chrome.storage.local.get([
        'openaiKey', 'claudeKey', 'geminiKey', 'aiProvider', 'aiFallbackEnabled',
        'aiAllowCloudFallback', 'aiFallbackOrder', 'localModel', 'localBaseUrl',
        'customOpenaiBaseUrl', 'customOpenaiKey', 'customOpenaiModel'
      ]);
      return describeProviderChain(settings);
    })()
      .then(desc => sendResponse({ success: true, ...desc }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }
});
