const searchToggle = document.querySelector('.search-toggle');
const searchPanel = document.querySelector('#search-panel');
const searchInput = document.querySelector('#news-search');
const clearSearch = document.querySelector('#clear-search');
const searchStatus = document.querySelector('#search-status');
const searchResults = document.querySelector('#search-results');
const searchResultsStatus = document.querySelector('#search-results-status');
const searchResultsList = document.querySelector('#search-results-list');
const menuToggle = document.querySelector('.menu-toggle');
const primaryNav = document.querySelector('#primary-nav');
const liveHeadlines = document.querySelector('#live-headlines');
const liveStatus = document.querySelector('#live-status');
const feedNotice = document.querySelector('#feed-notice');
const feedNoticeTitle = document.querySelector('#feed-notice-title');
const feedNoticeMessage = document.querySelector('#feed-notice-message');
const breakingHeadline = document.querySelector('#breaking-headline');
const LATEST_ARTICLE_COUNT = 12;
const CATEGORY_ARTICLE_COUNT = 10;
const TOP_HEADLINE_COUNT = 10;
const configuredApiBaseUrl = typeof window.PULSENEWS_API_BASE_URL === 'string'
  ? window.PULSENEWS_API_BASE_URL.trim().replace(/\/+$/, '')
  : '';
const localServerMode = ['localhost', '127.0.0.1'].includes(window.location.hostname);
const apiBaseUrl = localServerMode ? '' : configuredApiBaseUrl;
const directFileMode = window.location.protocol === 'file:' && !apiBaseUrl;
const refreshEveryMs = 60_000;
let requestInProgress = false;
let searchTimeoutId = null;
let searchController = null;
let searchRequestId = 0;

fetch(apiBaseUrl ? `${apiBaseUrl}/api/analytics` : '/api/analytics', {
  method: 'POST',
  credentials: 'include',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ event: 'page_view', path: '/' })
}).catch(() => {});

function getNewsApiUrl() {
  if (apiBaseUrl) return `${apiBaseUrl}/api/news`;
  if (window.location.protocol === 'file:') {
    throw new Error('Deploy PulseNews on Render, then set its service URL in config.js to load live news from this file.');
  }
  return '/api/news';
}

function getSearchApiUrl() {
  if (apiBaseUrl) return `${apiBaseUrl}/api/search`;
  if (window.location.protocol === 'file:') {
    throw new Error('Deploy PulseNews on Render, then set its service URL in config.js to search news.');
  }
  return '/api/search';
}

function setSearchOpen(open) {
  searchToggle.setAttribute('aria-expanded', String(open));
  searchToggle.setAttribute('aria-label', open ? 'Close search' : 'Open search');
  searchPanel.hidden = !open;
  if (open) searchInput.focus();
}

searchToggle.addEventListener('click', () => {
  setSearchOpen(searchToggle.getAttribute('aria-expanded') !== 'true');
});

function normalizeSearchText(value) {
  return value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

function isCloseSearchWord(queryWord, textWord) {
  if (queryWord.length < 3) return false;
  if (textWord.includes(queryWord) || queryWord.includes(textWord)) return true;
  if (Math.abs(queryWord.length - textWord.length) > 1) return false;
  if (queryWord.length === textWord.length) {
    for (let index = 0; index < queryWord.length - 1; index += 1) {
      if (queryWord[index] === textWord[index + 1] &&
        queryWord[index + 1] === textWord[index]) {
        const swapped = textWord.slice(0, index) + textWord[index + 1] +
          textWord[index] + textWord.slice(index + 2);
        if (swapped === queryWord) return true;
      }
    }
  }

  let differences = 0;
  let left = 0;
  let right = 0;
  while (left < queryWord.length && right < textWord.length) {
    if (queryWord[left] === textWord[right]) {
      left += 1;
      right += 1;
    } else {
      differences += 1;
      if (queryWord.length === textWord.length) {
        left += 1;
        right += 1;
      } else if (queryWord.length > textWord.length) {
        left += 1;
      } else {
        right += 1;
      }
    }
    if (differences > 1) return false;
  }
  differences += (queryWord.length - left) + (textWord.length - right);
  return differences <= 1;
}

function matchesSearchQuery(searchableText, query) {
  const normalizedText = normalizeSearchText(searchableText);
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery) return true;
  if (normalizedText.includes(normalizedQuery)) return true;

  const textWords = normalizedText.split(' ');
  return normalizedQuery.split(' ').every((queryWord) =>
    textWords.some((textWord) => isCloseSearchWord(queryWord, textWord)));
}

function renderSearchResults(articles) {
  searchResultsList.replaceChildren();
  articles.forEach((article) => {
    const result = document.createElement('article');
    result.className = 'search-result';

    const category = document.createElement('p');
    category.className = 'article-category';
    category.textContent = `${article.categoryLabel || 'News'} · ${article.source || 'News source'}`;

    const heading = document.createElement('h3');
    const link = document.createElement('a');
    link.href = safeExternalUrl(article.url) || '#latest';
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = article.title;
    heading.append(link);
    result.append(category, heading);

    if (article.description) {
      const description = document.createElement('p');
      description.textContent = article.description;
      result.append(description);
    }

    if (article.publishedAt) {
      const published = document.createElement('span');
      published.className = 'article-time';
      published.textContent = formatPublishedAt(article.publishedAt);
      result.append(published);
    }
    searchResultsList.append(result);
  });
}

function searchNews(queryValue) {
  window.clearTimeout(searchTimeoutId);
  if (searchController) searchController.abort();
  searchController = null;
  const requestId = ++searchRequestId;
  const query = queryValue.trim().replace(/\s+/g, ' ');

  if (!query) {
    searchResults.hidden = true;
    searchResultsStatus.textContent = '';
    searchResultsList.replaceChildren();
    return;
  }

  searchResults.hidden = false;
  searchResultsList.replaceChildren();
  if (query.length < 2) {
    searchResultsStatus.textContent = 'Enter at least 2 characters to search all news sources.';
    return;
  }
  searchResultsStatus.textContent = 'Searching all available news sources…';

  searchTimeoutId = window.setTimeout(async () => {
    const controller = new AbortController();
    searchController = controller;
    try {
      const response = await fetch(`${getSearchApiUrl()}?q=${encodeURIComponent(query)}`, {
        signal: controller.signal,
        cache: 'no-store'
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || `Search failed (${response.status}).`);
      if (requestId !== searchRequestId) return;

      renderSearchResults(result.articles || []);
      const count = (result.articles || []).length;
      searchResultsStatus.textContent = count
        ? `${count} results from ${result.provider || 'news sources'}.`
        : 'No results found. Try different keywords.';
    } catch (error) {
      if (requestId !== searchRequestId || error.name === 'AbortError') return;
      searchResultsStatus.textContent = error.message || 'News search is temporarily unavailable.';
    } finally {
      if (requestId === searchRequestId) searchController = null;
    }
  }, 450);
}

function filterStories() {
  const query = searchInput.value.trim().toLowerCase();
  const stories = [...document.querySelectorAll('.story')];
  const visibleArticleIds = new Set();

  stories.forEach((story) => {
    const searchableText = `${story.textContent} ${story.dataset.search || ''}`.toLowerCase();
    const matches = matchesSearchQuery(searchableText, query);
    story.hidden = !matches;
    if (matches) visibleArticleIds.add(story.dataset.articleId || searchableText);
  });
  const visibleCount = visibleArticleIds.size;

  searchStatus.hidden = !query;
  if (!query) {
    searchStatus.textContent = '';
  } else if (visibleCount === 0) {
    searchStatus.textContent = `No current headlines match “${searchInput.value.trim()}”. Searching all available news…`;
  } else {
    const noun = visibleCount === 1 ? 'headline' : 'headlines';
    searchStatus.textContent = `${visibleCount} current ${noun} match “${searchInput.value.trim()}”.`;
  }

  const url = new URL(window.location.href);
  if (query) {
    url.searchParams.set('q', searchInput.value.trim());
  } else {
    url.searchParams.delete('q');
  }
  window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
}

function safeExternalUrl(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function isPublishableArticle(article) {
  return Boolean(article && typeof article.title === 'string' && article.title.trim() &&
    typeof article.description === 'string' && article.description.trim() &&
    getValidImageUrl(article.image) && safeExternalUrl(article.url));
}

function getValidImageUrl(value) {
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol)) return null;
    url.protocol = 'https:';
    return url.href;
  } catch {
    return null;
  }
}

function formatPublishedAt(value) {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return 'Publication time unavailable';
  return date.toLocaleString('en-GH', {
    timeZone: 'Africa/Accra',
    dateStyle: 'medium',
    timeStyle: 'short'
  }) + ' GMT';
}

function showEmptyNewsMessage(container, asListItem = false) {
  const message = document.createElement(asListItem ? 'li' : 'p');
  message.className = 'live-placeholder';
  message.textContent = 'No stories are available right now.';
  container.replaceChildren(message);
}

function removeArticleEverywhere(articleId) {
  document.querySelectorAll('[data-article-id]').forEach((element) => {
    if (element.dataset.articleId === articleId) element.remove();
  });
  filterStories();
}

function watchImageLoad(image, articleId) {
  const loadingTimeout = image.loading === 'eager'
    ? window.setTimeout(() => {
      if (!image.complete || image.naturalWidth === 0) removeArticleEverywhere(articleId);
    }, 15_000)
    : null;

  image.addEventListener('load', () => {
    if (loadingTimeout) window.clearTimeout(loadingTimeout);
  });
  image.addEventListener('error', () => {
    if (loadingTimeout) window.clearTimeout(loadingTimeout);
    removeArticleEverywhere(articleId);
  });
}

function addArticleImage(container, article, className) {
  const source = getValidImageUrl(article.image);
  if (!source) return false;

  const imageLink = document.createElement('a');
  imageLink.className = className;
  imageLink.href = safeExternalUrl(article.url);
  if (!imageLink.href) return;
  imageLink.target = '_blank';
  imageLink.rel = 'noopener noreferrer';

  const image = document.createElement('img');
  image.src = source;
  image.alt = article.title;
  image.loading = className.includes('lead-image') ? 'eager' : 'lazy';
  image.decoding = 'async';
  if (className.includes('lead-image')) image.fetchPriority = 'high';
  image.referrerPolicy = 'strict-origin-when-cross-origin';
  watchImageLoad(image, article.id);
  imageLink.append(image);
  container.append(imageLink);
  return true;
}

function addArticleCategory(container, article) {
  const category = document.createElement('p');
  category.className = 'article-category';
  category.append(document.createTextNode(article.categoryLabel || 'News'));
  const rule = document.createElement('span');
  rule.className = 'category-rule';
  category.append(rule, document.createTextNode(article.source || 'News source'));
  container.append(category);
}

function createArticleCard(article) {
  if (!isPublishableArticle(article)) return null;
  const story = document.createElement('article');
  story.className = 'topic-story story news-card';
  story.dataset.articleId = article.id;
  story.dataset.search = `${article.categoryLabel} ${article.title} ${article.description} ${article.source}`;

  if (!addArticleImage(story, article, 'topic-image image-link')) {
    story.classList.add('text-only-story');
  }

  const content = document.createElement('div');
  content.className = 'topic-copy';
  addArticleCategory(content, article);

  const heading = document.createElement('h3');
  const titleLink = document.createElement('a');
  titleLink.href = safeExternalUrl(article.url) || '#latest';
  titleLink.target = '_blank';
  titleLink.rel = 'noopener noreferrer';
  titleLink.textContent = article.title;
  heading.append(titleLink);
  content.append(heading);

  if (article.description) {
    const description = document.createElement('p');
    description.textContent = article.description;
    content.append(description);
  }

  const details = document.createElement('div');
  details.className = 'article-details';
  const published = document.createElement('span');
  published.className = 'article-time';
  published.textContent = formatPublishedAt(article.publishedAt);
  const readLink = document.createElement('a');
  readLink.className = 'read-story';
  readLink.href = safeExternalUrl(article.url) || '#latest';
  readLink.target = '_blank';
  readLink.rel = 'noopener noreferrer';
  readLink.textContent = 'Read story →';
  details.append(published, readLink);
  content.append(details);
  story.append(content);
  return story;
}

function createLeadStory(article) {
  if (!isPublishableArticle(article)) return null;
  const lead = document.createElement('article');
  lead.className = 'lead-story story';
  lead.dataset.articleId = article.id;
  lead.dataset.search = `${article.categoryLabel} ${article.title} ${article.description} ${article.source}`;
  if (!addArticleImage(lead, article, 'lead-image image-link')) {
    lead.classList.add('text-only-story');
  }

  const content = document.createElement('div');
  content.className = 'lead-copy';
  addArticleCategory(content, article);

  const heading = document.createElement('h1');
  const titleLink = document.createElement('a');
  titleLink.href = safeExternalUrl(article.url) || '#live-news';
  titleLink.target = '_blank';
  titleLink.rel = 'noopener noreferrer';
  titleLink.textContent = article.title;
  heading.append(titleLink);
  content.append(heading);

  if (article.description) {
    const description = document.createElement('p');
    description.className = 'lead-summary';
    description.textContent = article.description;
    content.append(description);
  }

  const details = document.createElement('div');
  details.className = 'article-byline';
  const publisher = document.createElement('span');
  publisher.textContent = article.source || 'News source';
  const published = document.createElement('span');
  published.textContent = formatPublishedAt(article.publishedAt);
  details.append(publisher, published);
  content.append(details);

  const readLink = document.createElement('a');
  readLink.className = 'read-link';
  readLink.href = safeExternalUrl(article.url) || '#live-news';
  readLink.target = '_blank';
  readLink.rel = 'noopener noreferrer';
  readLink.append(document.createTextNode('Read the story '));
  const arrow = document.createElement('span');
  arrow.textContent = '→';
  readLink.append(arrow);
  content.append(readLink);
  lead.append(content);
  return lead;
}

function renderTopHeadlines(articles) {
  const list = document.querySelector('#top-headlines');
  list.replaceChildren();
  const publishableArticles = articles.filter(isPublishableArticle);
  publishableArticles.slice(0, TOP_HEADLINE_COUNT).forEach((article, index) => {
    const item = document.createElement('li');
    item.className = 'story';
    item.dataset.articleId = article.id;
    item.dataset.search = `${article.categoryLabel} ${article.title} ${article.source}`;
    const ranking = document.createElement('span');
    ranking.className = 'ranking';
    ranking.textContent = String(index + 1).padStart(2, '0');
    const content = document.createElement('div');
    addArticleCategory(content, article);
    const heading = document.createElement('h3');
    const link = document.createElement('a');
    link.href = safeExternalUrl(article.url) || '#live-news';
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = article.title;
    heading.append(link);
    const time = document.createElement('span');
    time.className = 'article-time';
    time.textContent = formatPublishedAt(article.publishedAt);
    content.append(heading, time);
    item.append(ranking, content);
    list.append(item);
  });
  if (!publishableArticles.length) showEmptyNewsMessage(list, true);
}

function renderNews(news) {
  const articles = (news.articles || []).filter(isPublishableArticle);
  const categories = news.categories || {};
  const lead = articles[0];

  if (lead) {
    document.querySelector('#lead-story').replaceChildren(createLeadStory(lead));
    const breakingLink = document.createElement('a');
    breakingLink.dataset.articleId = lead.id;
    breakingLink.href = safeExternalUrl(lead.url) || '#live-news';
    breakingLink.target = '_blank';
    breakingLink.rel = 'noopener noreferrer';
    breakingLink.textContent = lead.title;
    breakingHeadline.replaceChildren(breakingLink);
  } else {
    showEmptyNewsMessage(document.querySelector('#lead-story'));
    breakingHeadline.textContent = 'No stories are available right now.';
  }

  liveHeadlines.replaceChildren();
  const latest = [...articles]
    .sort((a, b) => Date.parse(b.publishedAt || 0) - Date.parse(a.publishedAt || 0))
    .slice(0, LATEST_ARTICLE_COUNT);
  if (latest.length) {
    latest.forEach((article) => liveHeadlines.append(createArticleCard(article)));
  } else {
    showEmptyNewsMessage(liveHeadlines);
  }

  const ranked = [...articles]
    .sort((a, b) => Date.parse(b.publishedAt || 0) - Date.parse(a.publishedAt || 0));
  renderTopHeadlines(ranked);

  ['ghana', 'world', 'business', 'sports', 'technology'].forEach((category) => {
    const grid = document.querySelector(`#category-${category}`);
    const categoryArticles = (categories[category]?.articles || []).filter(isPublishableArticle);
    grid.replaceChildren();
    if (categoryArticles.length) {
      categoryArticles.slice(0, CATEGORY_ARTICLE_COUNT).forEach((article) => grid.append(createArticleCard(article)));
    } else {
      const empty = document.createElement('p');
      empty.className = 'live-placeholder';
      const error = news.categoryErrors?.[category];
      const provider = news.provider || 'news feeds';
      empty.textContent = error
        ? /request limit|quota|too many requests/i.test(error)
          ? `${provider} has reached its request limit for ${category} news. Headlines should return when the provider quota resets.`
          : `${category} news could not be refreshed. Please try again later.`
        : `No ${category} stories are available right now.`;
      grid.append(empty);
    }
  });
  filterStories();
}

async function loadLiveNews() {
  if (requestInProgress) return;
  requestInProgress = true;
  liveStatus.textContent = 'Checking for news updates…';

  try {
    const response = await fetch(getNewsApiUrl(), { cache: 'no-store' });
    const news = await response.json();
    if (!response.ok) throw new Error(news.error || `News service returned ${response.status}`);

    renderNews(news);
    const updated = new Date(news.updatedAt);
    const updatedTime = Number.isNaN(updated.getTime())
      ? 'time unavailable'
      : updated.toLocaleString('en-GH', {
        timeZone: 'Africa/Accra',
        dateStyle: 'medium',
        timeStyle: 'short'
      }) + ' GMT';
    const refreshMinutes = Math.round((news.nextRefreshMs || 10_800_000) / 60_000);
    liveStatus.textContent = `Live ${news.provider || 'news'} · updated ${updatedTime} · refreshes every ${refreshMinutes} min`;
    feedNotice.hidden = !news.warning;
    feedNoticeTitle.textContent = news.warning ? 'Some sections could not be updated' : '';
    feedNoticeMessage.textContent = news.warning || '';
  } catch (error) {
    liveStatus.textContent = 'News is unavailable';
    feedNotice.hidden = false;
    feedNoticeTitle.textContent = 'Live news is temporarily unavailable';
    feedNoticeMessage.textContent = error.message;
    breakingHeadline.textContent = 'Live headlines are unavailable. See the news section below for details.';
    if (!liveHeadlines.querySelector('.story')) {
      const message = document.createElement('p');
      message.className = 'live-placeholder';
      if (window.location.protocol === 'file:') {
        message.textContent = apiBaseUrl
          ? `Could not reach the Render news service: ${error.message}`
          : error.message;
      } else {
        message.textContent = 'Start the PulseNews backend with npm start to load live news.';
      }
      liveHeadlines.replaceChildren(message);
      document.querySelector('#lead-story').replaceChildren(message.cloneNode(true));
      const topHeadlinesMessage = document.createElement('li');
      topHeadlinesMessage.className = 'loading-item';
      topHeadlinesMessage.textContent = 'News could not be loaded.';
      document.querySelector('#top-headlines').replaceChildren(topHeadlinesMessage);
      ['ghana', 'world', 'business', 'sports', 'technology'].forEach((category) => {
        document.querySelector(`#category-${category}`).replaceChildren(message.cloneNode(true));
      });
    }
  } finally {
    requestInProgress = false;
  }
}

searchInput.addEventListener('input', () => {
  filterStories();
  searchNews(searchInput.value);
});
clearSearch.addEventListener('click', () => {
  searchInput.value = '';
  filterStories();
  searchNews('');
  searchInput.focus();
});

document.addEventListener('keydown', (event) => {
  const target = event.target;
  if (event.key === '/' &&
    !event.metaKey && !event.ctrlKey && !event.altKey &&
    !(target instanceof HTMLInputElement) &&
    !(target instanceof HTMLTextAreaElement)) {
    event.preventDefault();
    setSearchOpen(true);
  }
});

menuToggle.addEventListener('click', () => {
  const open = menuToggle.getAttribute('aria-expanded') !== 'true';
  menuToggle.setAttribute('aria-expanded', String(open));
  menuToggle.setAttribute('aria-label', open ? 'Close navigation' : 'Open navigation');
  primaryNav.classList.toggle('open', open);
});

primaryNav.addEventListener('click', (event) => {
  if (event.target.closest('a')) {
    primaryNav.classList.remove('open');
    menuToggle.setAttribute('aria-expanded', 'false');
    menuToggle.setAttribute('aria-label', 'Open navigation');
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (searchToggle.getAttribute('aria-expanded') === 'true') {
      setSearchOpen(false);
      searchToggle.focus();
    }
    primaryNav.classList.remove('open');
    menuToggle.setAttribute('aria-expanded', 'false');
    menuToggle.setAttribute('aria-label', 'Open navigation');
  }
});

const initialSearchQuery = new URL(window.location.href).searchParams.get('q');
if (initialSearchQuery) {
  searchInput.value = initialSearchQuery;
  setSearchOpen(true);
  filterStories();
  searchNews(initialSearchQuery);
}

document.querySelector('#today-date').textContent = new Intl.DateTimeFormat('en-GH', {
  dateStyle: 'full',
  timeZone: 'Africa/Accra'
}).format(new Date());
document.querySelector('#year').textContent = new Date().getFullYear();
loadLiveNews();
window.setInterval(loadLiveNews, refreshEveryMs);
