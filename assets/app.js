/* OpenWA Cloud Docs — Theme, Copy Buttons, Tabs, Scroll-Spy TOC & Mermaid Renderer */
(() => {
  const STORAGE_KEY = 'openwa-docs-theme';

  // ---- Theme ----
  function currentTheme() {
    return document.documentElement.getAttribute('data-theme') || 'dark';
  }
  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem(STORAGE_KEY, theme);
    const btn = document.getElementById('theme-toggle');
    if (btn) btn.textContent = theme === 'dark' ? '☀️ Light' : '🌙 Dark';
    if (window.__renderOpenWAMermaid) window.__renderOpenWAMermaid(theme);
  }
  const saved = localStorage.getItem(STORAGE_KEY);
  if (saved === 'light' || saved === 'dark') {
    document.documentElement.setAttribute('data-theme', saved);
  }

  // ---- Shared Shell Helpers ----
  window.initOpenWADocs = () => {
    const themeBtn = document.getElementById('theme-toggle');
    if (themeBtn) {
      themeBtn.textContent = currentTheme() === 'dark' ? '☀️ Light' : '🌙 Dark';
      themeBtn.addEventListener('click', () => {
        applyTheme(currentTheme() === 'dark' ? 'light' : 'dark');
      });
    }

    const menuBtn = document.getElementById('menu-toggle');
    const sidebar = document.querySelector('.sidebar');
    if (menuBtn && sidebar) {
      menuBtn.addEventListener('click', () => sidebar.classList.toggle('open'));
      sidebar.querySelectorAll('a').forEach(a =>
        a.addEventListener('click', () => sidebar.classList.remove('open')),
      );
    }

    // Highlight active nav links
    const path = location.pathname.split('/').pop() || 'index.html';
    document.querySelectorAll('.sidebar a, .topbar-nav a').forEach(a => {
      const href = (a.getAttribute('href') || '').split('#')[0];
      if (href === path || (path === '' && href === 'index.html')) {
        a.classList.add('active');
      }
    });

    // Wire language tabs
    document.querySelectorAll('.tabs').forEach(group => {
      const buttons = group.querySelectorAll('.tab-btn');
      const panels = group.querySelectorAll('.tab-panel');
      buttons.forEach((btn, idx) => {
        btn.addEventListener('click', () => {
          buttons.forEach(b => b.classList.remove('active'));
          panels.forEach(p => p.classList.remove('active'));
          btn.classList.add('active');
          if (panels[idx]) panels[idx].classList.add('active');
        });
      });
    });

    // Wire copy buttons
    document.querySelectorAll('.code-wrap').forEach(wrap => {
      const btn = wrap.querySelector('.copy-btn');
      const code = wrap.querySelector('pre');
      if (!btn || !code) return;
      btn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(code.innerText.trim());
          const orig = btn.textContent;
          btn.textContent = 'Copied ✓';
          setTimeout(() => (btn.textContent = orig), 1400);
        } catch {
          btn.textContent = 'Failed';
        }
      });
    });

    buildToc();
  };

  function slugify(str) {
    return (str || '')
      .toLowerCase()
      .replace(/[^\w\s-]/g, '')
      .trim()
      .replace(/\s+/g, '-');
  }

  function buildToc() {
    const toc = document.getElementById('toc-links');
    const content = document.querySelector('.content');
    if (!toc || !content) return;
    const headings = [...content.querySelectorAll('h2, h3')].filter(h => h.textContent.trim().length > 0);
    toc.innerHTML = '';
    headings.forEach(h => {
      if (!h.id) h.id = slugify(h.textContent);
      const a = document.createElement('a');
      a.href = `#${h.id}`;
      a.textContent = h.textContent.trim();
      if (h.tagName === 'H3') a.classList.add('h3');
      toc.appendChild(a);
    });

    const links = [...toc.querySelectorAll('a')];
    if (!links.length) return;
    const obs = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            links.forEach(l => l.classList.remove('active'));
            const active = toc.querySelector(`a[href="#${CSS.escape(entry.target.id)}"]`);
            if (active) active.classList.add('active');
            break;
          }
        }
      },
      { rootMargin: '-80px 0px -70% 0px', threshold: 0 },
    );
    headings.forEach(h => obs.observe(h));
  }

  window.rebuildOpenWAToc = buildToc;

  // ---- Mermaid Auto-Loader & Theme Sync ----
  let mermaidMod = null;
  const originalSources = new WeakMap();

  async function renderMermaid(theme = currentTheme()) {
    const nodes = [...document.querySelectorAll('.mermaid, pre code.language-mermaid')];
    if (!nodes.length) return;

    if (!mermaidMod) {
      mermaidMod = (await import('https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs')).default;
    }

    mermaidMod.initialize({
      startOnLoad: false,
      theme: theme === 'dark' ? 'dark' : 'default',
      themeVariables:
        theme === 'dark'
          ? {
              darkMode: true,
              background: 'transparent',
              primaryColor: '#0f2922',
              primaryBorderColor: '#10b981',
              primaryTextColor: '#ecfdf5',
              secondaryColor: '#0c201b',
              tertiaryColor: '#102b24',
              lineColor: '#34d399',
              textColor: '#d1fae5',
            }
          : {
              primaryColor: '#ecfdf5',
              primaryBorderColor: '#059669',
              primaryTextColor: '#06211a',
              lineColor: '#059669',
            },
      fontFamily: 'Inter, sans-serif',
      securityLevel: 'loose',
    });

    // Convert <pre><code class="language-mermaid"> to <div class="mermaid-card"><div class="mermaid">
    for (const el of [...document.querySelectorAll('pre code.language-mermaid')]) {
      const pre = el.closest('pre');
      if (!pre) continue;
      const src = el.textContent || '';
      const card = document.createElement('div');
      card.className = 'mermaid-card';
      const div = document.createElement('div');
      div.className = 'mermaid';
      div.textContent = src;
      originalSources.set(div, src);
      card.appendChild(div);
      pre.replaceWith(card);
    }

    const targets = [...document.querySelectorAll('.mermaid')];
    let i = 0;
    for (const div of targets) {
      const src = originalSources.get(div) || div.textContent.trim();
      originalSources.set(div, src);
      try {
        const { svg } = await mermaidMod.render(`owa-mmd-${Date.now()}-${i++}`, src);
        div.innerHTML = svg;
      } catch (err) {
        console.warn('Mermaid render error:', err);
      }
    }
  }

  window.__renderOpenWAMermaid = renderMermaid;

  document.addEventListener('DOMContentLoaded', () => {
    window.initOpenWADocs();
    void renderMermaid(currentTheme());
  });
})();
