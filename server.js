const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const { createClient } = require('@supabase/supabase-js');
const twitterService = require('./twitterService');

// Only load .env in development
if (process.env.NODE_ENV !== 'production') {
  require('dotenv').config();
}

const app = express();
const PORT = process.env.PORT || 3001;
// Shared constellation footer: a verbatim copy of packages/constellation-nav/fragment.html,
// refreshed by that package's sync.py. Read once at startup, appended to every article page.
// Publisher = BLKOUT's Organization node on blkoutuk.com (same @id), so every site joins one entity.
// The full node (descriptor, sameAs) is in public/index.html's JSON-LD.
const PUBLISHER = { '@type': 'Organization', '@id': 'https://blkoutuk.com/#org', name: 'BLKOUT UK', url: 'https://blkoutuk.com', logo: 'https://blkoutuk.com/blkout-logo.png' };
const CONSTELLATION = require('fs').readFileSync(require('path').join(__dirname, 'constellation-nav.html'), 'utf8').trim();

// Middleware
// Canonical host (14 Sep 2026): voices.blkoutuk.cloud answers this app too. Page and feed
// requests on the alias 301 to the canonical host; /api stays reachable on every host.
// GET/HEAD only — a 301 would turn a POST into a GET.
const CANONICAL_HOST = 'voices.blkoutuk.com';
const HOST_ALIASES = new Set(['voices.blkoutuk.cloud']);
app.use((req, res, next) => {
  const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
  if (HOST_ALIASES.has(host) && (req.method === 'GET' || req.method === 'HEAD') && !req.path.startsWith('/api/')) {
    return res.redirect(301, `https://${CANONICAL_HOST}${req.originalUrl}`);
  }
  next();
});

// Page-visit log (10 Nov 2026), same as news and events: one row per page view in
// public.site_visits, read through metrics.site_traffic. Page, utm tags, referring domain and a
// bot flag: no IP, no user agent. Fire-and-forget; a logging failure never touches the page.
// Bot filter (29 Nov 2026): classify on arrival, store only a flag and a short reason, never the
// user agent. Crawlers had swamped the log (news peaked 01-05 UK time across many articles).
const BOT_UA = /(googlebot|bingbot|chatgpt|oai-search|meta-external|mistral|cohere|bot|crawl|spider|slurp|bingpreview|facebookexternalhit|embedly|preview|headless|phantomjs|lighthouse|pingdom|uptime|monitor|statuscake|python|curl|wget|httpclient|go-http|axios|node-fetch|undici|okhttp|java\/|libwww|scrapy|ahrefs|semrush|mj12|petalbot|bytespider|gptbot|claude|ccbot|perplexity|amazonbot|applebot|yandex|baidu|duckduck|seoagent)/i;
function botReason(req) {
  const ua = String(req.headers['user-agent'] || '');
  if (!ua) return 'no-ua';
  const m = ua.match(BOT_UA);
  if (m) return 'ua:' + m[1].toLowerCase().slice(0, 30);
  if (!req.headers['accept-language']) return 'no-lang';
  return null;
}
app.use((req, _res, next) => {
  next();
  const url = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!url || !key || req.method !== 'GET' || req.path.startsWith('/api/') || /\.[a-z0-9]+$/i.test(req.path)) return;
  if (!String(req.headers.accept || '').includes('text/html')) return;
  let referrer_host = null;
  try { referrer_host = req.headers.referer ? new URL(String(req.headers.referer)).hostname : null; } catch {}
  const cut = (v) => (typeof v === 'string' && v ? v.slice(0, 120) : null);
  const bot = botReason(req);
  fetch(`${url}/rest/v1/site_visits`, {
    method: 'POST',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
    body: JSON.stringify({ site: 'voices', path: req.path.slice(0, 300), utm_source: cut(req.query.utm_source), utm_medium: cut(req.query.utm_medium), utm_campaign: cut(req.query.utm_campaign), referrer_host, is_bot: bot !== null, bot_reason: bot }),
  }).catch((e) => console.error('[visits] log failed:', e?.message || e));
});

app.use(cors());
app.use(bodyParser.json());
// Home: the page is built by JavaScript, so a crawler saw no article links at all.
// Inject the published article index into #app; the client script replaces it on load.
// Registered before express.static so / is ours; any failure falls through to the static file.
app.get('/', async (req, res, next) => {
  try {
    const { data, error } = await supabase
      .from('voices_articles')
      .select('title, slug, excerpt, author, published_at')
      .eq('published', true)
      .order('published_at', { ascending: false })
      .limit(100);
    if (error) throw error;
    const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const items = (data || []).map((a) =>
      `<li><a href="/articles/${esc(a.slug)}">${esc(a.title)}</a>${a.author ? ` <span>— ${esc(a.author)}</span>` : ''}${a.excerpt ? `<p>${esc(String(a.excerpt).slice(0, 220))}</p>` : ''}</li>`).join('\n');
    const index = `<nav id="article-index" aria-label="Articles"><h2>Latest from BLKOUT Voices</h2><ul>${items}</ul></nav>`;
    const html = require('fs').readFileSync(require('path').join(__dirname, 'public', 'index.html'), 'utf8');
    if (!html.includes('<div id="app">')) throw new Error('index.html has no <div id="app"> anchor');
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.send(html.replace('<div id="app">', `<div id="app">${index}`));
  } catch (error) {
    console.error('HOME INDEX INJECTION FAILED — serving static index.html:', error);
    next();
  }
});

// redirect:false — public/videos/ is a folder of clips; without it /videos would 301 to the folder
// instead of reaching the Films page below.
app.use(express.static('public', { redirect: false }));

// Supabase client with service role key
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!supabaseUrl || !supabaseKey) {
  console.error('❌ Missing Supabase credentials!');
  console.error('SUPABASE_URL:', supabaseUrl ? 'SET' : 'MISSING');
  console.error('SUPABASE_SERVICE_ROLE_KEY:', supabaseKey ? 'SET' : 'MISSING');
}

const supabase = createClient(supabaseUrl, supabaseKey);

// Helper function to generate slug
function generateSlug(title) {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .substring(0, 100) + '-' + Date.now().toString(36);
}

// API Routes

// Get all published articles
app.get('/api/articles', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('voices_articles')
      .select('*')
      .eq('published', true)
      .order('published_at', { ascending: false });

    if (error) throw error;
    res.json({ success: true, data });
  } catch (error) {
    console.error('Error fetching articles:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Serve article HTML with OpenGraph meta tags for social sharing (Twitter, LinkedIn, Facebook)
// This route serves an HTML page when crawlers or browsers request /articles/:slug
app.get('/articles/:slug', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('voices_articles')
      .select('*')
      .eq('slug', req.params.slug)
      .eq('published', true)
      .single();

    if (error || !data) {
      return res.redirect('/');
    }

    const siteUrl = process.env.SITE_URL || 'https://voices.blkoutuk.com';
    const title = data.title || 'BLKOUT Voices';
    const description = (data.excerpt || data.content?.substring(0, 200) || '').replace(/[<>"]/g, '');
    const image = data.hero_image || `${siteUrl}/blkoutlogo-white-transparent.png`;
    const author = data.author || 'BLKOUT UK';
    const url = `${siteUrl}/articles/${data.slug}`;

    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${title} | BLKOUT Voices</title>
<meta name="description" content="${description}">
<meta name="author" content="${author}">
<link rel="canonical" href="${url}">
<script type="application/ld+json">${JSON.stringify({
  '@context': 'https://schema.org',
  '@type': 'Article',
  headline: title,
  description,
  image,
  author: { '@type': author === 'BLKOUT UK' ? 'Organization' : 'Person', name: author },
  publisher: PUBLISHER,
  datePublished: data.published_at || undefined,
  dateModified: data.updated_at || data.published_at || undefined,
  mainEntityOfPage: url,
  ...(data.category ? { articleSection: data.category } : {}),
}).replace(/</g, '\\u003c')}</script>

<!-- OpenGraph -->
<meta property="og:type" content="article">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<meta property="og:image" content="${image}">
<meta property="og:url" content="${url}">
<meta property="og:site_name" content="BLKOUT Voices">

<!-- Twitter Card -->
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:site" content="@BlkOutUK">
<meta name="twitter:title" content="${title}">
<meta name="twitter:description" content="${description}">
<meta name="twitter:image" content="${image}">

<style>
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #0a0a0a; color: #e0e0e0; margin: 0; padding: 0; line-height: 1.8; }
  .header { background: #000; border-bottom: 3px solid #FFD700; padding: 20px; text-align: center; }
  .header img { height: 50px; }
  .header .brand { display: inline-flex; align-items: center; gap: 10px; text-decoration: none; }
  .header a.wordmark { font-family: 'Work Sans', system-ui, sans-serif; font-weight: 900; font-size: 26px; letter-spacing: -0.04em; color: #f5f1e8; text-transform: uppercase; }
  .header .wordmark span { color: #00a86b; }
  .header a { color: #FFD700; text-decoration: none; font-size: 14px; }
  .hero-image { width: 100%; max-height: 400px; object-fit: cover; display: block; }
  .container { max-width: 700px; margin: 0 auto; padding: 40px 20px; }
  h1 { font-size: 36px; line-height: 1.2; color: #fff; margin-bottom: 10px; }
  .meta { color: #999; font-size: 14px; margin-bottom: 30px; }
  .content { font-size: 17px; line-height: 1.9; color: #ccc; }
  .content h2 { color: #FFD700; margin-top: 40px; }
  .content a { color: #FFD700; }
  .content strong { color: #fff; }
  .content blockquote, .content .pull-quote { border-left: 3px solid #FFD700; padding-left: 20px; margin: 30px 0; color: #fff; font-size: 19px; }
  .standfirst { font-family: 'Fraunces', Georgia, serif; font-style: italic; font-size: 25px; line-height: 1.5; color: #fff; border-left: 3px solid #FFD700; padding-left: 20px; margin-bottom: 36px; }
  @media (max-width: 600px) { .standfirst { font-size: 21px; } }
  .content em { font-style: italic; color: #aaa; }
  .content figure { margin: 30px 0; }
  .content figure img { width: 100%; height: auto; display: block; }
  .content figcaption { color: #999; font-size: 14px; margin-top: 8px; line-height: 1.5; }
  .content ul { padding-left: 20px; }
  .content li { margin-bottom: 8px; }
  .content .player { position: relative; aspect-ratio: 16 / 9; background: #111; overflow: hidden; border: 1px solid #222; margin: 30px 0; }
  .content .player img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .content .player iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; }
  .content .player button { position: absolute; inset: 0; width: 100%; height: 100%; background: linear-gradient(transparent 55%, rgba(0,0,0,.55)); border: 0; cursor: pointer; }
  .content .player button span { display: inline-flex; align-items: center; justify-content: center; width: 72px; height: 72px; border-radius: 50%; background: #FFD700; color: #000; font-size: 28px; padding-left: 5px; box-shadow: 0 6px 24px rgba(0,0,0,.5); transition: transform .2s; }
  .content .player button:hover span, .content .player button:focus-visible span { transform: scale(1.08); }
  .author-bio { margin-top: 48px; padding-top: 24px; border-top: 1px solid #333; font-family: 'Fraunces', Georgia, serif; font-style: italic; font-size: 17px; line-height: 1.6; color: #bbb; }
  .author-bio a { color: #FFD700; }
  .footer { text-align: center; padding: 40px 20px; border-top: 1px solid #222; margin-top: 40px; }
  .footer a { color: #FFD700; text-decoration: none; }
  .footer p { color: #666; font-size: 13px; }
</style>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Fraunces:ital,opsz,wght@1,9..144,400&family=Work+Sans:wght@900&display=swap" rel="stylesheet">
<script defer data-domain="voices.blkoutuk.com" src="https://analytics.blkoutuk.cloud/js/script.js"></script>
</head>
<body>
  <div class="header">
    <div class="brand"><a href="https://blkoutuk.com"><img src="https://comms.blkoutuk.cloud/images/blkoutlogo_wht_transparent.png" alt="BLKOUT"></a><a class="wordmark" href="https://blkoutuk.com">BLKOUT<span>.</span></a></div>
    <div style="margin-top:8px;"><a href="${siteUrl}">BLKOUT Voices</a></div>
  </div>
  ${data.hero_image ? `<img class="hero-image" src="${data.hero_image}" alt="${data.hero_image_alt || title}">` : ''}
  <div class="container">
    <h1>${title}</h1>
    <div class="meta">By ${author} · ${data.published_at ? new Date(data.published_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : ''}</div>
    ${data.excerpt ? `<div class="standfirst">${data.excerpt}</div>` : ''}
    <div class="content">${(() => {
      // A YouTube link alone on its own line becomes a click-to-play player (same as /videos).
      // Inline links in a sentence stay links. Placeholders keep video ids clear of the regex chain.
      const films = [];
      const body = (data.content || '').replace(
        /^[ \t]*<?https?:\/\/(?:www\.)?(?:youtube\.com\/watch\?v=|youtu\.be\/)([\w-]{11})[^\s>]*>?[ \t]*$/gm,
        (m, id) => `%%FILM${films.push(id) - 1}%%`);
      return body
      .replace(/\n\n/g, '</p><p>')
      .replace(/\n/g, '<br>')
      .replace(/^/, '<p>')
      .replace(/$/, '</p>')
      .replace(/## (.*?)(<br>|<\/p>)/g, '</p><h2>$1</h2><p>')
      .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
      .replace(/\*([^*<]+?)\*/g, '<em>$1</em>')
      .replace(/!\[(.*?)\]\((.*?)\)/g, '</p><figure><img src="$2" alt="$1"><figcaption>$1</figcaption></figure><p>')
      .replace(/\[(.*?)\]\((.*?)\)/g, '<a href="$2">$1</a>')
      .replace(/_([^_<>"]+?)_/g, '<em>$1</em>')
      .replace(/<br>\* (.*?)(?=<br>|<\/p>)/g, '</p><ul><li>$1</li></ul><p>')
      .replace(/<p>&gt; (.*?)<\/p>|<p>> (.*?)<\/p>/g, (m, a, b) => `<blockquote>${a || b}</blockquote>`)
      .replace(/(?:<p>)?%%FILM(\d+)%%(?:<\/p>)?/g, (m, i) => `<figure class="player" data-id="${films[i]}"><img src="https://i.ytimg.com/vi/${films[i]}/hqdefault.jpg" alt="" loading="lazy"><button type="button" aria-label="Play film: ${title}"><span>&#9654;</span></button></figure>`);
    })()}</div>
    ${data.author_bio ? `<div class="author-bio">${String(data.author_bio)
      .replace(/^\*+|\*+$/g, '')
      .replace(/\[(.*?)\]\((.*?)\)/g, '<a href="$2">$1</a>')}</div>` : ''}
  </div>
  <div class="footer">
    <a href="https://blkoutuk.com">blkoutuk.com</a>
    <p>BLKOUT Creative Ltd · Community Benefit Society RS009639</p>
  </div>
${CONSTELLATION}
<script>
  document.querySelectorAll('.content .player').forEach(function (p) {
    p.querySelector('button').addEventListener('click', function () {
      var f = document.createElement('iframe');
      f.src = 'https://www.youtube-nocookie.com/embed/' + p.getAttribute('data-id') + '?autoplay=1&rel=0';
      f.title = document.querySelector('h1').textContent;
      f.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture';
      f.allowFullscreen = true;
      p.innerHTML = ''; p.appendChild(f);
    });
  });
</script>
</body>
</html>`);
  } catch (error) {
    console.error('Error serving article HTML:', error);
    res.redirect('/');
  }
});

// Get single article by slug (JSON API)
app.get('/api/articles/:slug', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('voices_articles')
      .select('*')
      .eq('slug', req.params.slug)
      .eq('published', true)
      .single();

    if (error) throw error;
    res.json({ success: true, data });
  } catch (error) {
    console.error('Error fetching article:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Admin authentication
app.post('/api/admin/login', async (req, res) => {
  try {
    const { password } = req.body;
    const adminPassword = process.env.ADMIN_PASSWORD || 'blkout2024';

    if (password === adminPassword) {
      res.json({ success: true, message: 'Authenticated' });
    } else {
      res.status(401).json({ success: false, error: 'Invalid password' });
    }
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Create new article (admin)
app.post('/api/articles', async (req, res) => {
  // Check admin password
  const adminPassword = process.env.ADMIN_PASSWORD || 'blkout2024';
  const providedPassword = req.headers['x-admin-password'];

  if (providedPassword !== adminPassword) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  try {
    const {
      title,
      content,
      excerpt,
      author,
      author_bio,
      category,
      tags = [],
      featured = false,
      published = true,
      hero_image,
      hero_image_alt,
      thumbnail_image,
      thumbnail_alt
    } = req.body;

    // Validate required fields
    if (!title || !content || !author || !category) {
      return res.status(400).json({
        success: false,
        error: 'Missing required fields: title, content, author, category'
      });
    }

    const slug = generateSlug(title);
    const articleExcerpt = excerpt || content.substring(0, 200) + '...';

    const articleData = {
      title,
      content,
      excerpt: articleExcerpt,
      author,
      author_bio: author_bio || '',
      category,
      slug,
      published,
      published_at: published ? new Date().toISOString() : null,
      featured,
      tags,
      hero_image,
      hero_image_alt,
      thumbnail_image,
      thumbnail_alt
    };

    const { data, error } = await supabase
      .from('voices_articles')
      .insert([articleData])
      .select();

    if (error) throw error;

    const createdArticle = data[0];

    // Post to Twitter if article is published
    if (published) {
      twitterService.postArticle(createdArticle).catch(err => {
        console.error('Twitter posting failed (non-blocking):', err.message);
      });
    }

    res.json({
      success: true,
      message: 'Article created successfully',
      data: createdArticle
    });
  } catch (error) {
    console.error('Error creating article:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Update article
app.put('/api/articles/:id', async (req, res) => {
  // Check admin password
  const adminPassword = process.env.ADMIN_PASSWORD || 'blkout2024';
  const providedPassword = req.headers['x-admin-password'];

  if (providedPassword !== adminPassword) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }

  try {
    const { id } = req.params;
    const updates = req.body;

    const { data, error } = await supabase
      .from('voices_articles')
      .update(updates)
      .eq('id', id)
      .select();

    if (error) throw error;

    res.json({
      success: true,
      message: 'Article updated successfully',
      data: data[0]
    });
  } catch (error) {
    console.error('Error updating article:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Delete article
app.delete('/api/articles/:id', async (req, res) => {
  // Check admin password
  const adminPassword = process.env.ADMIN_PASSWORD || 'blkout2024';
  const providedPassword = req.headers['x-admin-password'];

  if (providedPassword !== adminPassword) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }

  try {
    const { id } = req.params;

    const { error } = await supabase
      .from('voices_articles')
      .delete()
      .eq('id', id);

    if (error) throw error;

    res.json({
      success: true,
      message: 'Article deleted successfully'
    });
  } catch (error) {
    console.error('Error deleting article:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Submit article pitch (public)
app.post('/api/pitches', async (req, res) => {
  try {
    const {
      title,
      pitch,
      author_name,
      author_email,
      author_bio,
      category
    } = req.body;

    // Validate required fields
    if (!title || !pitch || !author_name || !author_email) {
      return res.status(400).json({
        success: false,
        error: 'Missing required fields: title, pitch, author_name, author_email'
      });
    }

    const pitchData = {
      title,
      pitch,
      author_name,
      author_email,
      author_bio: author_bio || '',
      category: category || 'opinion',
      status: 'pending',
      submitted_at: new Date().toISOString()
    };

    const { data, error } = await supabase
      .from('voices_pitches')
      .insert([pitchData])
      .select();

    if (error) throw error;

    res.json({
      success: true,
      message: 'Pitch submitted successfully! We\'ll review it and get back to you.',
      data: data[0]
    });
  } catch (error) {
    console.error('Error submitting pitch:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get all pitches (admin)
app.get('/api/pitches', async (req, res) => {
  // Check admin password
  const adminPassword = process.env.ADMIN_PASSWORD || 'blkout2024';
  const providedPassword = req.headers['x-admin-password'];

  if (providedPassword !== adminPassword) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }

  try {
    const { data, error } = await supabase
      .from('voices_pitches')
      .select('*')
      .order('submitted_at', { ascending: false });

    if (error) throw error;
    res.json({ success: true, data });
  } catch (error) {
    console.error('Error fetching pitches:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Update pitch status (admin)
app.put('/api/pitches/:id', async (req, res) => {
  // Check admin password
  const adminPassword = process.env.ADMIN_PASSWORD || 'blkout2024';
  const providedPassword = req.headers['x-admin-password'];

  if (providedPassword !== adminPassword) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }

  try {
    const { id } = req.params;
    const { status, admin_notes } = req.body;

    const { data, error } = await supabase
      .from('voices_pitches')
      .update({ status, admin_notes, reviewed_at: new Date().toISOString() })
      .eq('id', id)
      .select();

    if (error) throw error;

    res.json({
      success: true,
      message: 'Pitch updated successfully',
      data: data[0]
    });
  } catch (error) {
    console.error('Error updating pitch:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// RSS Feed
app.get('/feed', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('voices_articles')
      .select('title, slug, excerpt, content, author, category, published_at, hero_image')
      .eq('published', true)
      .order('published_at', { ascending: false })
      .limit(20);

    if (error) throw error;

    const siteUrl = process.env.SITE_URL || 'https://voices.blkoutuk.com';
    const items = (data || []).map(article => {
      const pubDate = new Date(article.published_at).toUTCString();
      const link = `${siteUrl}/articles/${article.slug}`;
      const description = article.excerpt || article.content.substring(0, 300) + '...';
      const imageTag = article.hero_image
        ? `<enclosure url="${article.hero_image}" type="image/jpeg" />`
        : '';
      return `    <item>
      <title><![CDATA[${article.title}]]></title>
      <link>${link}</link>
      <guid isPermaLink="true">${link}</guid>
      <description><![CDATA[${description}]]></description>
      <author>${article.author}</author>
      <category>${article.category}</category>
      <pubDate>${pubDate}</pubDate>
      ${imageTag}
    </item>`;
    }).join('\n');

    const feed = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/1999/xhtml">
  <channel>
    <title>BLKOUT Voices</title>
    <link>${siteUrl}</link>
    <description>Liberation narratives, views, perspectives and new writing from our community.</description>
    <language>en-gb</language>
    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
    <atom:link href="${siteUrl}/feed" rel="self" type="application/rss+xml" />
${items}
  </channel>
</rss>`;

    res.set('Content-Type', 'application/rss+xml; charset=utf-8');
    res.send(feed);
  } catch (error) {
    console.error('Error generating RSS feed:', error);
    res.status(500).send('Error generating feed');
  }
});

// Alias common feed paths
app.get('/rss', (req, res) => res.redirect(301, '/feed'));
app.get('/rss.xml', (req, res) => res.redirect(301, '/feed'));
app.get('/feed.xml', (req, res) => res.redirect(301, '/feed'));

// /videos — the companion films that go alongside Voices pieces, in one place (Rob, 12 Oct 2026).
// films.json lists them (YouTube id + the article slug); add a line when a new film ships. Each film
// loads YouTube's privacy-enhanced player only when someone presses play; until then it is a
// thumbnail and a link, so the page is light and crawlable. VideoObject markup lists every film.
app.get('/videos', async (req, res) => {
  try {
    const films = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, 'films.json'), 'utf8'));
    const { data, error } = await supabase
      .from('voices_articles')
      .select('slug, title, excerpt, published_at')
      .eq('published', true)
      .in('slug', films.map((f) => f.article));
    if (error) throw error;
    const bySlug = Object.fromEntries((data || []).map((a) => [a.slug, a]));
    const siteUrl = process.env.SITE_URL || 'https://voices.blkoutuk.com';
    const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const mins = (d) => { const m = /PT(?:(\d+)M)?(?:(\d+)S)?/.exec(d || '') || []; return `${m[1] || 0}:${String(m[2] || 0).padStart(2, '0')}`; };
    const shown = films.filter((f) => bySlug[f.article]);
    const cards = shown.map((f) => {
      const a = bySlug[f.article];
      return `<article class="film">
    <div class="player" data-id="${esc(f.youtube)}">
      <img src="https://i.ytimg.com/vi/${esc(f.youtube)}/hqdefault.jpg" alt="" loading="lazy" width="480" height="360">
      <button type="button" aria-label="Play the film: ${esc(a.title)}"><span>▶</span></button>
      <span class="len">${mins(f.duration)}</span>
    </div>
    <h2>${esc(a.title)}</h2>
    ${a.excerpt ? `<p>${esc(String(a.excerpt).slice(0, 220))}${String(a.excerpt).length > 220 ? '…' : ''}</p>` : ''}
    <p class="links"><a href="/articles/${esc(a.slug)}">Read the essay →</a> · <a href="https://www.youtube.com/watch?v=${esc(f.youtube)}">Watch on YouTube</a></p>
  </article>`;
    }).join('\n');
    const ld = {
      '@context': 'https://schema.org',
      '@type': 'ItemList',
      name: 'BLKOUT Voices films',
      itemListElement: shown.map((f, i) => {
        const a = bySlug[f.article];
        return {
          '@type': 'ListItem', position: i + 1,
          item: {
            '@type': 'VideoObject', name: a.title,
            description: String(a.excerpt || a.title).slice(0, 300),
            thumbnailUrl: `https://i.ytimg.com/vi/${f.youtube}/hqdefault.jpg`,
            uploadDate: f.uploaded, duration: f.duration,
            embedUrl: `https://www.youtube-nocookie.com/embed/${f.youtube}`,
            contentUrl: `https://www.youtube.com/watch?v=${f.youtube}`,
            publisher: PUBLISHER,
          },
        };
      }),
    };
    const description = 'Short films from BLKOUT that go alongside our essays and long reads, all in one place.';
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Films | BLKOUT Voices</title>
<meta name="description" content="${description}">
<link rel="canonical" href="${siteUrl}/videos">
<meta property="og:type" content="website">
<meta property="og:site_name" content="BLKOUT Voices">
<meta property="og:title" content="Films | BLKOUT Voices">
<meta property="og:description" content="${description}">
<meta property="og:url" content="${siteUrl}/videos">
${shown[0] ? `<meta property="og:image" content="https://i.ytimg.com/vi/${esc(shown[0].youtube)}/hqdefault.jpg">` : ''}
<meta name="twitter:card" content="summary_large_image">
<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>
<script defer data-domain="voices.blkoutuk.com" src="https://analytics.blkoutuk.cloud/js/script.js"></script>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Fraunces:ital,opsz,wght@1,9..144,400&family=Work+Sans:wght@900&display=swap" rel="stylesheet">
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #0a0a0a; color: #e0e0e0; margin: 0; line-height: 1.6; }
  .header { background: #000; border-bottom: 3px solid #FFD700; padding: 20px; text-align: center; }
  .header img { height: 50px; }
  .header .brand { display: inline-flex; align-items: center; gap: 10px; text-decoration: none; }
  .header a.wordmark { font-family: 'Work Sans', system-ui, sans-serif; font-weight: 900; font-size: 26px; letter-spacing: -0.04em; color: #f5f1e8; text-transform: uppercase; }
  .header .wordmark span { color: #00a86b; }
  .container { max-width: 1100px; margin: 0 auto; padding: 40px 20px 60px; }
  h1 { font-size: 40px; line-height: 1.1; color: #fff; margin: 0 0 8px; }
  .standfirst { font-family: 'Fraunces', Georgia, serif; font-style: italic; font-size: 22px; color: #fff; border-left: 3px solid #FFD700; padding-left: 18px; margin: 0 0 40px; max-width: 46ch; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 36px 28px; }
  .player { position: relative; aspect-ratio: 16 / 9; background: #111; overflow: hidden; border: 1px solid #222; }
  .player img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .player iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; }
  .player button { position: absolute; inset: 0; width: 100%; height: 100%; background: linear-gradient(transparent 55%, rgba(0,0,0,.55)); border: 0; cursor: pointer; }
  .player button span { display: inline-flex; align-items: center; justify-content: center; width: 72px; height: 72px; border-radius: 50%; background: #FFD700; color: #000; font-size: 28px; padding-left: 5px; box-shadow: 0 6px 24px rgba(0,0,0,.5); transition: transform .2s; }
  .player button:hover span, .player button:focus-visible span { transform: scale(1.08); }
  .player .len { position: absolute; right: 10px; bottom: 10px; background: rgba(0,0,0,.8); color: #fff; font-size: 13px; padding: 2px 8px; pointer-events: none; }
  .film h2 { color: #fff; font-size: 22px; line-height: 1.25; margin: 16px 0 6px; }
  .film p { color: #bbb; font-size: 15px; margin: 0 0 8px; }
  .film .links a { color: #FFD700; text-decoration: none; font-weight: 600; }
  .film .links a:hover { text-decoration: underline; }
  .footer { text-align: center; padding: 40px 20px; border-top: 1px solid #222; }
  .footer a { color: #FFD700; text-decoration: none; }
  .footer p { color: #666; font-size: 13px; }
</style>
</head>
<body>
  <div class="header">
    <div class="brand"><a href="/"><img src="https://comms.blkoutuk.cloud/images/blkoutlogo_wht_transparent.png" alt="BLKOUT Voices"></a><a class="wordmark" href="/">BLKOUT<span>.</span></a></div>
  </div>
  <main class="container">
    <h1>Films</h1>
    <p class="standfirst">Short films that go alongside our essays. Watch here, then read the piece.</p>
    <div class="grid">
${cards || '<p>No films yet.</p>'}
    </div>
  </main>
  <div class="footer">
    <a href="/">BLKOUT Voices</a> · <a href="https://blkoutuk.com">blkoutuk.com</a>
    <p>BLKOUT Creative Ltd · Community Benefit Society RS009639</p>
  </div>
${CONSTELLATION}
<script>
  document.querySelectorAll('.player').forEach(function (p) {
    p.querySelector('button').addEventListener('click', function () {
      var f = document.createElement('iframe');
      f.src = 'https://www.youtube-nocookie.com/embed/' + p.getAttribute('data-id') + '?autoplay=1&rel=0';
      f.title = p.parentNode.querySelector('h2').textContent;
      f.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture';
      f.allowFullscreen = true;
      p.innerHTML = ''; p.appendChild(f);
    });
  });
</script>
</body>
</html>`);
  } catch (error) {
    console.error('Error serving /videos:', error);
    res.status(500).send('Films are unavailable right now.');
  }
});

// XML sitemap: home + every published article, generated from the same table as the feed
app.get('/sitemap.xml', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('voices_articles')
      .select('slug, published_at')
      .eq('published', true)
      .order('published_at', { ascending: false });

    if (error) throw error;

    const siteUrl = process.env.SITE_URL || 'https://voices.blkoutuk.com';
    const urls = [`  <url><loc>${siteUrl}/</loc><changefreq>weekly</changefreq></url>`, `  <url><loc>${siteUrl}/videos</loc><changefreq>monthly</changefreq></url>`].concat(
      (data || []).map(a => {
        const lastmod = a.published_at ? `<lastmod>${new Date(a.published_at).toISOString().slice(0, 10)}</lastmod>` : '';
        return `  <url><loc>${siteUrl}/articles/${a.slug}</loc>${lastmod}</url>`;
      })
    );

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join('\n')}
</urlset>`;

    res.set('Content-Type', 'application/xml; charset=utf-8');
    res.send(xml);
  } catch (error) {
    console.error('Error generating sitemap:', error);
    res.status(500).send('Error generating sitemap');
  }
});

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Graceful shutdown. node runs as PID 1 in the container with no wrapper, and without a
// SIGTERM listener it never exits, so Coolify's rolling update waits the full 30 s stop
// grace while Traefik round-robins between the old and new containers. Same fix as comms PR #37.
const server = app.listen(PORT, () => {
  console.log(`🏴‍☠️ BLKOUT Blog API running on port ${PORT}`);
});
const shutdown = (signal) => {
  console.log(`${signal} received — closing`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
