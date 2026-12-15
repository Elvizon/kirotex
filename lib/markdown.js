// 轻量 Markdown 渲染（零依赖，供 CMS 文章正文使用）
// 先整体转义 HTML，再解析常见 Markdown 语法，避免 XSS。
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
}

export function renderMarkdown(md) {
  const src = String(md || '').replace(/\r\n/g, '\n');
  const codeBlocks = [];
  // 1) 先抽出围栏代码块（避免内部被当作 Markdown 解析）
  let text = src.replace(/```([\w-]*)\n([\s\S]*?)```/g, (m, lang, code) => {
    codeBlocks.push({ lang, code });
    return `\u0000CB${codeBlocks.length - 1}\u0000`;
  });
  // 2) 转义
  text = escapeHtml(text);
  // 3) 行内语法
  text = text.replace(/`([^`\n]+)`/g, (m, c) => `<code>${c}</code>`);
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+|\/[^\s)]*)\)/g, (m, label, href) => {
    const ext = /^https?:/.test(href) ? ' target="_blank" rel="noopener"' : '';
    return `<a href="${href}"${ext}>${label}</a>`;
  });
  // 4) 块级语法
  const lines = text.split('\n');
  const out = [];
  let para = [];
  let listType = null;
  const flushPara = () => {
    if (para.length) {
      out.push(`<p>${para.join(' ')}</p>`);
      para = [];
    }
  };
  const closeList = () => {
    if (listType) {
      out.push(listType === 'ul' ? '</ul>' : '</ol>');
      listType = null;
    }
  };
  for (const line of lines) {
    const codeRef = line.match(/^\u0000CB(\d+)\u0000$/);
    if (codeRef) {
      flushPara();
      closeList();
      const b = codeBlocks[+codeRef[1]];
      out.push(`<pre><code${b.lang ? ` class="lang-${escapeHtml(b.lang)}"` : ''}>${escapeHtml(b.code)}</code></pre>`);
      continue;
    }
    if (!line.trim()) {
      flushPara();
      closeList();
      continue;
    }
    let m;
    if ((m = line.match(/^(#{1,4})\s+(.*)$/))) {
      flushPara();
      closeList();
      const lv = m[1].length;
      out.push(`<h${lv}>${m[2]}</h${lv}>`);
      continue;
    }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      flushPara();
      closeList();
      out.push('<hr>');
      continue;
    }
    if ((m = line.match(/^&gt;\s?(.*)$/))) {
      flushPara();
      closeList();
      out.push(`<blockquote>${m[1]}</blockquote>`);
      continue;
    }
    if ((m = line.match(/^\s*[-*]\s+(.*)$/))) {
      flushPara();
      if (listType !== 'ul') {
        closeList();
        out.push('<ul>');
        listType = 'ul';
      }
      out.push(`<li>${m[1]}</li>`);
      continue;
    }
    if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) {
      flushPara();
      if (listType !== 'ol') {
        closeList();
        out.push('<ol>');
        listType = 'ol';
      }
      out.push(`<li>${m[1]}</li>`);
      continue;
    }
    para.push(line);
  }
  flushPara();
  closeList();
  // 5) 兜底：段落内残留的代码块占位符
  return out.join('\n').replace(/\u0000CB(\d+)\u0000/g, (m, i) => {
    const b = codeBlocks[+i];
    return `<pre><code>${escapeHtml(b.code)}</code></pre>`;
  });
}

// 纯文本摘要（去 Markdown 符号），用于列表卡片
export function makeExcerpt(md, max = 140) {
  const plain = String(md || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*`_\-\[\]()!]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > max ? plain.slice(0, max) + '…' : plain;
}
