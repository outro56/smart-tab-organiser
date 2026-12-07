/**
 * On-device site grouping used when no AI model is available.
 * Groups tabs by site (registrable domain), merges well-known sites into shared topics,
 * attaches stray tabs to the group they were opened from, and collects the rest in "Other".
 */
(function (g) {
  'use strict';

  var MIN_TOPIC_TABS = 2;
  var MIN_OTHER_TABS = 2;
  var OTHER_GROUP = 'Other';

  // Public suffixes with two labels that the "last two labels" rule would get wrong.
  var TWO_LABEL_SUFFIXES = new Set([
    'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
    'co.nz', 'co.jp', 'ne.jp', 'or.jp', 'co.in', 'co.za', 'co.kr', 'com.br', 'com.cn',
    'com.mx', 'com.sg', 'com.hk', 'com.tw', 'com.tr', 'com.ar',
  ]);

  var TOPIC_SITES = {
    Code: [
      'github.com', 'gitlab.com', 'bitbucket.org', 'dev.azure.com', 'visualstudio.com', 'stackoverflow.com',
      'stackexchange.com', 'developer.mozilla.org', 'npmjs.com', 'pypi.org', 'crates.io', 'docker.com',
      'hub.docker.com', 'codepen.io', 'jsfiddle.net', 'replit.com', 'leetcode.com', 'hackerrank.com',
      'dev.to', 'readthedocs.io', 'kubernetes.io', 'rust-lang.org', 'python.org', 'nodejs.org', 'golang.org',
    ],
    Video: [
      'youtube.com', 'youtu.be', 'netflix.com', 'twitch.tv', 'vimeo.com', 'disneyplus.com', 'hulu.com',
      'primevideo.com', 'dailymotion.com', 'max.com',
    ],
    Music: ['spotify.com', 'soundcloud.com', 'music.apple.com', 'bandcamp.com', 'deezer.com'],
    Social: [
      'twitter.com', 'x.com', 'facebook.com', 'instagram.com', 'linkedin.com', 'reddit.com', 'tiktok.com',
      'pinterest.com', 'tumblr.com', 'threads.net', 'mastodon.social', 'bsky.app', 'discord.com', 'whatsapp.com',
    ],
    Shopping: [
      'amazon.com', 'amazon.co.uk', 'ebay.com', 'etsy.com', 'walmart.com', 'target.com', 'bestbuy.com',
      'aliexpress.com', 'shopify.com', 'costco.com', 'ikea.com', 'newegg.com',
    ],
    News: [
      'nytimes.com', 'bbc.com', 'bbc.co.uk', 'cnn.com', 'theguardian.com', 'reuters.com', 'bloomberg.com',
      'washingtonpost.com', 'wsj.com', 'apnews.com', 'news.ycombinator.com', 'theverge.com', 'techcrunch.com',
      'arstechnica.com', 'wired.com',
    ],
    Work: [
      'slack.com', 'notion.so', 'atlassian.net', 'atlassian.com', 'trello.com', 'asana.com', 'monday.com',
      'figma.com', 'miro.com', 'zoom.us', 'office.com', 'microsoft.com', 'sharepoint.com', 'live.com',
      'outlook.com', 'teams.microsoft.com', 'docs.google.com', 'drive.google.com', 'calendar.google.com',
      'mail.google.com', 'dropbox.com', 'box.com', 'airtable.com', 'linear.app', 'clickup.com',
    ],
    Reference: [
      'wikipedia.org', 'wikimedia.org', 'britannica.com', 'merriam-webster.com', 'dictionary.com',
      'imdb.com', 'goodreads.com',
    ],
    Learning: [
      'coursera.org', 'udemy.com', 'edx.org', 'khanacademy.org', 'pluralsight.com', 'freecodecamp.org',
      'medium.com', 'substack.com',
    ],
    Cloud: [
      'console.aws.amazon.com', 'aws.amazon.com', 'portal.azure.com', 'azure.com', 'console.cloud.google.com',
      'cloud.google.com', 'cloudflare.com', 'vercel.com', 'netlify.com', 'heroku.com', 'digitalocean.com',
    ],
  };

  var TOPIC_BY_SITE = new Map();
  Object.keys(TOPIC_SITES).forEach(function (topic) {
    TOPIC_SITES[topic].forEach(function (site) { TOPIC_BY_SITE.set(site, topic); });
  });

  function isIpAddress(host) {
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
  }

  /** Registrable domain for a hostname, e.g. docs.example.co.uk -> example.co.uk. */
  function registrableDomain(host) {
    if (!host || isIpAddress(host) || !host.includes('.')) return host;
    var labels = host.split('.');
    var keep = labels.length > 2 && TWO_LABEL_SUFFIXES.has(labels.slice(-2).join('.')) ? 3 : 2;
    return labels.slice(-keep).join('.');
  }

  /** Most specific known topic: the full host first, then each parent domain. */
  function topicForHost(host) {
    var labels = host.split('.');
    for (var i = 0; i < labels.length - 1; i++) {
      var topic = TOPIC_BY_SITE.get(labels.slice(i).join('.'));
      if (topic) return topic;
    }
    return null;
  }

  function siteOf(tab) {
    var url;
    try { url = new URL(tab.url); } catch (_) { return null; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    var host = url.hostname.toLowerCase().replace(/\.+$/, '').replace(/^www\.(?=.+\.)/, '');
    if (!host) return null;
    return { host: host, site: registrableDomain(host), topic: topicForHost(host) };
  }

  /**
   * @param {Array<{id?: number, url: string, openerTabId?: number}>} tabs
   * @returns {Array<{ groupName: string, tabIndices: number[] }>} 1-based tab indices
   */
  g.groupTabsBySite = function (tabs) {
    var entries = [];
    tabs.forEach(function (tab, index) {
      var info = siteOf(tab);
      if (info) entries.push({ tab: tab, number: index + 1, info: info, name: info.site });
    });

    // A topic is only worth a group when it brings at least two tabs together.
    var topicCounts = new Map();
    entries.forEach(function (entry) {
      if (entry.info.topic) topicCounts.set(entry.info.topic, (topicCounts.get(entry.info.topic) || 0) + 1);
    });
    entries.forEach(function (entry) {
      if (entry.info.topic && topicCounts.get(entry.info.topic) >= MIN_TOPIC_TABS) entry.name = entry.info.topic;
    });

    function sizes() {
      var counts = new Map();
      entries.forEach(function (entry) { counts.set(entry.name, (counts.get(entry.name) || 0) + 1); });
      return counts;
    }

    // Single tabs follow the tab they were opened from.
    var byTabId = new Map();
    entries.forEach(function (entry) { if (entry.tab.id != null) byTabId.set(entry.tab.id, entry); });
    var counts = sizes();
    entries.forEach(function (entry) {
      if (counts.get(entry.name) !== 1) return;
      var opener = byTabId.get(entry.tab.openerTabId);
      if (opener && opener !== entry && counts.get(opener.name) > 1) entry.name = opener.name;
    });

    // Whatever is still alone joins "Other" when that gathers at least two tabs.
    counts = sizes();
    var lone = entries.filter(function (entry) { return counts.get(entry.name) === 1; });
    if (lone.length >= MIN_OTHER_TABS) lone.forEach(function (entry) { entry.name = OTHER_GROUP; });

    var groups = new Map();
    entries.forEach(function (entry) {
      if (!groups.has(entry.name)) groups.set(entry.name, { groupName: entry.name, tabIndices: [] });
      groups.get(entry.name).tabIndices.push(entry.number);
    });
    return Array.from(groups.values());
  };
})(globalThis);
