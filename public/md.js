// 결재 양식에 쓰인 마크다운만 처리하는 작은 렌더러 (표, 제목, 목록, 인용/콜아웃, 굵게, 코드, <br>, ![[이미지]])
(function (global) {
  'use strict';
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  function splitRow(line) {
    let t = line.trim();
    if (t.startsWith('|')) t = t.slice(1);
    if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1);
    return t.split(/(?<!\\)\|/).map((c) => c.trim());
  }
  const isSep = (cells) => cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));

  function inline(text, tok) {
    const slots = [];
    const slot = (html) => { slots.push(html); return `\u0000${slots.length - 1}\u0000`; };
    let t = String(text)
      .replace(/\{\{([A-Z]+)(?::([^}]*))?\}\}/g, (_, type, arg) => slot(tok(type, arg || '')))
      .replace(/!\[\[([^\]|\\]+)(?:\\?\|[^\]]*)?\]\]/g, (_, f) => slot(`<img class="sig" src="/files/${encodeURIComponent(f.trim())}" alt="서명">`))
      .replace(/\[\[([^\]|]+)\]\]/g, (_, f) => slot(`<span class="wikilink">${esc(f)}</span>`));
    let h = esc(t);
    h = h.replace(/&lt;br\s*\/?&gt;/gi, '<br>')
      .replace(/&lt;code&gt;(.*?)&lt;\/code&gt;/g, '<code>$1</code>')
      .replace(/&amp;(nbsp|emsp|ensp|lt|gt|amp|quot);/g, '&$1;')
      .replace(/\\\|/g, '|')
      .replace(/\*\*([^*]+?)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');
    return h.replace(/\u0000(\d+)\u0000/g, (_, i) => slots[+i]);
  }

  function table(rows, tok) {
    let align = [];
    let html = '<table class="form">';
    let start = 0;
    if (rows.length > 1 && isSep(rows[1])) {
      align = rows[1].map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : 'left'));
      html += '<thead><tr>' + rows[0].map((c, j) => `<th style="text-align:${align[j] || 'left'}">${inline(c, tok)}</th>`).join('') + '</tr></thead>';
      start = 2;
    }
    html += '<tbody>';
    for (let r = start; r < rows.length; r++) {
      if (isSep(rows[r])) continue;
      html += '<tr>' + rows[r].map((c, j) => `<td style="text-align:${align[j] || 'left'}">${inline(c, tok)}</td>`).join('') + '</tr>';
    }
    return html + '</tbody></table>';
  }

  function render(md, tok = () => '') {
    const lines = String(md).replace(/\r/g, '').split('\n');
    let html = '';
    let para = [];
    let i = 0;
    const flush = () => {
      if (!para.length) return;
      const indent = /^\s{2,}/.test(para[0]);
      html += `<p${indent ? ' class="indent"' : ''}>` + para.map((l) => inline(l.trim(), tok)).join('<br>') + '</p>';
      para = [];
    };
    while (i < lines.length) {
      const line = lines[i];
      const t = line.trim();
      let m;
      if (!t) { flush(); i++; continue; }
      if (t === '{{APPROVAL}}') { flush(); html += tok('APPROVAL', ''); i++; continue; }
      if (t.startsWith('<table')) {
        // 서버가 만든 결재란 HTML 표만 그대로 통과시킵니다 (스크립트·이벤트 속성 제거).
        flush();
        const block = [];
        while (i < lines.length) { block.push(lines[i]); if (lines[i].includes('</table>')) { i++; break; } i++; }
        html += '<div class="approval-wrap">' + block.join('\n')
          .replace(/<\/?(script|iframe|object|embed|style|link)[^>]*>/gi, '')
          .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
          .replace(/(href|src)\s*=\s*"(?!data:image\/png;base64,)[^"]*"/gi, '') + '</div>';
        continue;
      }
      if ((m = t.match(/^<h([1-6])(?:\s+style="text-align:\s*center;?")?\s*>(.*)<\/h\1>$/))) {
        flush();
        html += `<h${m[1]} class="center">${inline(m[2], tok)}</h${m[1]}>`;
        i++; continue;
      }
      if ((m = t.match(/^(#{1,6})\s+(.*)$/))) {
        flush();
        html += `<h${m[1].length}>${inline(m[2], tok)}</h${m[1].length}>`;
        i++; continue;
      }
      if (/^(-{3,}|\*{3,})$/.test(t)) { flush(); html += '<hr>'; i++; continue; }
      if (t.startsWith('|')) {
        flush();
        const rows = [];
        while (i < lines.length && lines[i].trim().startsWith('|')) rows.push(splitRow(lines[i++]));
        html += table(rows, tok);
        continue;
      }
      if (t.startsWith('>')) {
        flush();
        const q = [];
        while (i < lines.length && lines[i].trim().startsWith('>')) q.push(lines[i++].trim().replace(/^>\s?/, ''));
        let cls = 'quote';
        let title = '';
        const cm = q[0].match(/^\[!(\w+)\]\s*(.*)$/);
        if (cm) { cls = `callout callout-${cm[1].toLowerCase()}`; title = cm[2]; q.shift(); }
        html += `<div class="${cls}">` + (title ? `<div class="callout-title">${inline(title, tok)}</div>` : '') +
          q.map((l) => `<div>${inline(l, tok)}</div>`).join('') + '</div>';
        continue;
      }
      if (/^(\s*)([-*]|\d+\.)\s+/.test(line)) {
        flush();
        while (i < lines.length && (m = lines[i].match(/^(\s*)([-*]|\d+\.)\s+(.*)$/))) {
          const marker = /\d/.test(m[2]) ? esc(m[2]) : '•';
          html += `<div class="li" style="padding-left:${0.4 + m[1].length * 0.5}em"><span class="mk">${marker}</span>${inline(m[3], tok)}</div>`;
          i++;
        }
        continue;
      }
      para.push(line);
      i++;
    }
    flush();
    return html;
  }

  global.MD = { render, esc };
})(window);
